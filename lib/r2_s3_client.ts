/**
 * @file r2_s3_client.ts
 * @description One Bun.S3Client adapter for R2/S3: credential resolution, metadata
 * uploads, and the full object verb set used by the blob gateway and the docs publisher.
 * `Bun.S3Client` supplies upload/download/list/presign; this module adds the env
 * contract and the `x-amz-meta-*` PUT path Bun's writer does not expose.
 */

import type {
  S3File,
  S3FilePresignOptions,
  S3ListObjectsOptions,
  S3ListObjectsResponse,
  S3Stats,
} from "bun";
import type { BunSecretSetOptions } from "../types/bun-api.ts";
import {
  fetchWithProxyPolicy,
  type R2Proxy,
  R2ProxyTunnelError,
  resolveR2Proxy,
} from "./desk_fetch_proxy.ts";
import { getSecretBounded, KeychainTimeoutError } from "./secrets.ts";
import { assertNoSecretLeak } from "./inspect_redactor.ts";

export type R2S3Env = Readonly<Record<string, string | undefined>>;

/** Bun's S3 error codes (bun.com/docs/runtime/s3#error-codes). */
export const S3_ERROR_CODES = [
  "ERR_S3_MISSING_CREDENTIALS",
  "ERR_S3_INVALID_METHOD",
  "ERR_S3_INVALID_PATH",
  "ERR_S3_INVALID_ENDPOINT",
  "ERR_S3_INVALID_SIGNATURE",
  "ERR_S3_INVALID_SESSION_TOKEN",
] as const;

export type S3ErrorCode = (typeof S3_ERROR_CODES)[number];

export interface S3LikeError extends Error {
  readonly name: "S3Error" | string;
  readonly code?: S3ErrorCode;
}

export function isS3ErrorCode(value: unknown): value is S3ErrorCode {
  return (
    typeof value === "string" &&
    (S3_ERROR_CODES as readonly string[]).includes(value)
  );
}

/** True for Bun's S3Error and for the six documented ERR_S3_* codes. */
export function isS3Error(error: unknown): error is S3LikeError {
  return (
    error instanceof Error &&
    (error.name === "S3Error" ||
      isS3ErrorCode((error as { code?: unknown }).code))
  );
}

type InspectOptions = NonNullable<Parameters<typeof Bun.inspect>[1]>;

export interface R2S3Options {
  readonly bucket: string;
  readonly endpoint: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly region?: string;
  readonly publicBase: string;
  /** Proxy for the signed PUT/HEAD fetches; caller-supplied only, default direct. */
  readonly proxy?: R2Proxy;
  /** Per-request timeout for the signed PUT/HEAD fetches (default {@link DEFAULT_R2_FETCH_TIMEOUT_MS}). */
  readonly timeoutMs?: number;
}

/** The subset of Bun.S3Client this adapter delegates to (fake-able in tests). */
export interface R2S3ClientBackend {
  file(path: string, options?: Bun.S3Options): S3File;
  write(
    path: string,
    data: Uint8Array | string,
    options?: Bun.S3Options,
  ): Promise<number | undefined>;
  presign(path: string, options?: S3FilePresignOptions): string;
  stat(path: string, options?: Bun.S3Options): Promise<S3Stats>;
  exists(path: string, options?: Bun.S3Options): Promise<boolean>;
  size(path: string, options?: Bun.S3Options): Promise<number>;
  list(
    input?: S3ListObjectsOptions | null,
    options?: Bun.S3Options,
  ): Promise<S3ListObjectsResponse>;
  delete(path: string, options?: Bun.S3Options): Promise<void>;
  unlink(path: string, options?: Bun.S3Options): Promise<void>;
}

const DEFAULT_PUBLIC_BASE =
  "https://pub-d061f943df0e4477ba7ff200721eddb1.r2.dev";

function firstDefined(
  env: R2S3Env,
  names: readonly string[],
): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

export const R2_SECRETS_SERVICE = "com.bookdeskops.sportsdesk";
export const R2_SECRETS_LEGACY_SERVICE = "sportsdesk-ops";
export const R2_SECRET_NAMES = [
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "R2_BUCKET_NAME",
  "BLOB_API_TOKEN",
  "BLOB_TICKET_SECRET",
  "CLOUDFLARE_R2_TOKEN_ID",
  "CLOUDFLARE_R2_API_TOKEN",
] as const;

export interface BunSecretsReader {
  get(options: {
    readonly service: string;
    readonly name: string;
  }): Promise<string | null>;
}

export async function resolveSecretBackedEnv(
  env: R2S3Env = Bun.env,
  secrets: BunSecretsReader | null = Bun.secrets,
): Promise<R2S3Env> {
  const merged: Record<string, string | undefined> = { ...env };
  if (secrets === null) return merged;
  for (const name of R2_SECRET_NAMES) {
    if (merged[name] !== undefined && merged[name] !== "") continue;
    try {
      const canonical = await getSecretBounded(secrets, {
        service: R2_SECRETS_SERVICE,
        name,
      });
      if (canonical !== null && canonical !== "") {
        merged[name] = canonical;
        continue;
      }
      const legacy = await getSecretBounded(secrets, {
        service: R2_SECRETS_LEGACY_SERVICE,
        name,
      });
      if (legacy !== null && legacy !== "") merged[name] = legacy;
    } catch (err) {
      // Keychain unavailable/locked/timed-out: keep the env-only contract.
      if (err instanceof KeychainTimeoutError) break;
    }
  }
  return merged;
}

export const MAX_SECRET_FIELD_CHARS = 255;
export const MAX_SECRET_VALUE_BYTES = 2048;

/** Bun.secrets service/name guard: non-empty printable ASCII, shorter than 256 chars. */
export function assertSecretField(value: string, label: string): void {
  if (
    value.length === 0 ||
    value.length > MAX_SECRET_FIELD_CHARS ||
    !/^[\x20-\x7E]+$/.test(value)
  ) {
    throw new Error(
      `${label} must be 1..${MAX_SECRET_FIELD_CHARS} printable ASCII characters`,
    );
  }
}

export function assertSecretValue(value: string): void {
  const bytes = new TextEncoder().encode(value).byteLength;
  if (bytes === 0 || bytes > MAX_SECRET_VALUE_BYTES) {
    throw new Error(
      `secret value must be 1..${MAX_SECRET_VALUE_BYTES} UTF-8 bytes`,
    );
  }
}

/** Options for Bun.secrets.set: validates bounds and always persists locally. */
export function secretSetOptions(
  service: string,
  name: string,
  value: string,
): BunSecretSetOptions {
  assertSecretField(service, "service");
  assertSecretField(name, "name");
  assertSecretValue(value);
  return { service, name, value, persist: "local" };
}

export function sha256Hex(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

export async function resolveR2CredentialsAsync(
  env: R2S3Env = Bun.env,
  secrets: BunSecretsReader | null = Bun.secrets,
): Promise<R2S3Options | null> {
  return resolveR2S3Options(await resolveSecretBackedEnv(env, secrets));
}

/**
 * Resolve credentials in this order: R2_*, S3_*, AWS_*, then a Cloudflare R2 API
 * token pair (`CLOUDFLARE_R2_TOKEN_ID` becomes the access-key id; the secret is the
 * SHA-256 hex of `CLOUDFLARE_R2_API_TOKEN`).
 */
function credentialPair(
  access: string | undefined,
  secret: string | undefined,
): { readonly accessKeyId: string; readonly secretAccessKey: string } | null {
  return access === undefined || secret === undefined
    ? null
    : { accessKeyId: access, secretAccessKey: secret };
}

export function resolveR2S3Options(env: R2S3Env = Bun.env): R2S3Options | null {
  // Explicit precedence: R2_* → Cloudflare token pair → S3_* → AWS_*.
  const candidates = [
    credentialPair(
      firstDefined(env, ["R2_ACCESS_KEY_ID"]),
      firstDefined(env, ["R2_SECRET_ACCESS_KEY"]),
    ),
    (() => {
      const tokenId = firstDefined(env, ["CLOUDFLARE_R2_TOKEN_ID"]);
      const tokenValue = firstDefined(env, ["CLOUDFLARE_R2_API_TOKEN"]);
      return tokenId === undefined || tokenValue === undefined
        ? null
        : { accessKeyId: tokenId, secretAccessKey: sha256Hex(tokenValue) };
    })(),
    credentialPair(
      firstDefined(env, ["S3_ACCESS_KEY_ID"]),
      firstDefined(env, ["S3_SECRET_ACCESS_KEY"]),
    ),
    credentialPair(
      firstDefined(env, ["AWS_ACCESS_KEY_ID"]),
      firstDefined(env, ["AWS_SECRET_ACCESS_KEY"]),
    ),
  ];
  const credentials = candidates.find((candidate) => candidate !== null);
  if (credentials === null || credentials === undefined) return null;

  const bucket = firstDefined(env, [
    "R2_BUCKET_NAME",
    "S3_BUCKET",
    "AWS_BUCKET",
  ]);
  const accountId =
    firstDefined(env, ["CLOUDFLARE_ACCOUNT_ID", "R2_ACCOUNT_ID"]) ?? "";
  const endpoint =
    firstDefined(env, ["S3_ENDPOINT", "AWS_ENDPOINT", "AWS_ENDPOINT_URL_S3"]) ??
    (accountId === ""
      ? undefined
      : `https://${accountId}.r2.cloudflarestorage.com`);
  if (bucket === undefined || endpoint === undefined) return null;

  const sessionToken = firstDefined(env, [
    "S3_SESSION_TOKEN",
    "AWS_SESSION_TOKEN",
  ]);
  const region = firstDefined(env, ["S3_REGION", "AWS_REGION"]);
  return {
    bucket,
    endpoint,
    ...credentials,
    ...(sessionToken === undefined ? {} : { sessionToken }),
    ...(region === undefined ? {} : { region }),
    publicBase: firstDefined(env, ["R2_PUBLIC_URL"]) ?? DEFAULT_PUBLIC_BASE,
  };
}

function byteLength(data: Uint8Array | string): number {
  return typeof data === "string"
    ? new TextEncoder().encode(data).byteLength
    : data.byteLength;
}

export type R2S3Auth = Pick<
  R2S3Options,
  "endpoint" | "accessKeyId" | "secretAccessKey" | "sessionToken" | "region"
>;

const textEncoder = new TextEncoder();

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

async function hmacSha256(
  key: Uint8Array | string,
  data: string,
): Promise<Uint8Array> {
  const keyBytes = typeof key === "string" ? textEncoder.encode(key) : key;
  const keyData = Uint8Array.from(keyBytes);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, textEncoder.encode(data)),
  );
}

async function signingKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
): Promise<Uint8Array> {
  const date = await hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const regional = await hmacSha256(date, region);
  const service = await hmacSha256(regional, "s3");
  return hmacSha256(service, "aws4_request");
}

/**
 * Bun's presign cannot sign arbitrary `x-amz-meta-*` headers, so a metadata PUT
 * needs SigV4 over the exact header set. This stays in Web Crypto (no node:crypto)
 * and is used only when metadata is non-empty; plain writes still go through
 * Bun.S3Client.write and downloads still use its presigner.
 *
 * Matches `s3file.writer({ retry: 3 })` in `docs/runtime/s3.mdx` by retrying
 * transient network errors and HTTP 408/429/5xx responses up to `retry` times.
 */
export const DEFAULT_METADATA_PUT_RETRIES = 3;
export const DEFAULT_METADATA_PUT_RETRY_DELAY_MS = 150;
export const DEFAULT_R2_FETCH_TIMEOUT_MS = 30_000;

/** Connect-failure `.code`s on Bun's fetch `TypeError` that a PUT may retry. */
export const R2_TRANSIENT_NETWORK_CODES = [
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNABORTED",
  "EAI_AGAIN",
] as const;

export type R2SignedMethod = "PUT" | "HEAD" | "GET";

/**
 * Sent and signed on every signed R2 request, with `decompress: false`, so no hop may
 * answer with a compressed representation whose ETag differs from the stored object's.
 */
export const R2_IDENTITY_ENCODING_HEADERS = {
  "accept-encoding": "identity",
} as const;

/**
 * Headers Bun's fetch appends on its own after ours. They stay out of SignedHeaders
 * (SigV4 tolerates unsigned extras); every header this module sets is signed.
 */
export const R2_BUN_ADDED_UNSIGNED_HEADERS = [
  "connection",
  "user-agent",
  "accept",
] as const;

export class R2WeakETagError extends Error {
  readonly code = "ERR_R2_WEAK_ETAG" as const;
  readonly exitCode = 74 as const;
  readonly key: string;
  readonly etag: string;
  /** Set when a signed read returned the weak tag despite `accept-encoding: identity`. */
  readonly method: R2SignedMethod | null;
  constructor(key: string, etag: string, method?: R2SignedMethod) {
    super(
      method === undefined
        ? `ERR_R2_WEAK_ETAG: ${etag} for ${key} is weak; If-Match compares strong ETags only`
        : `ERR_R2_WEAK_ETAG: R2 ${method} ${key} returned a weak ETag ${etag} despite identity encoding; refusing unsafe CAS`,
    );
    this.name = "R2WeakETagError";
    this.key = key;
    this.etag = etag;
    this.method = method ?? null;
  }
}

export class R2EncodedETagError extends Error {
  readonly code = "ERR_R2_ENCODED_ETAG" as const;
  readonly exitCode = 74 as const;
  readonly key: string;
  readonly method: R2SignedMethod;
  readonly etag: string;
  constructor(key: string, method: R2SignedMethod, etag: string) {
    super(
      `ERR_R2_ENCODED_ETAG: R2 ${method} ${key} returned ETag ${etag} for a content-encoded representation, not the stored object`,
    );
    this.name = "R2EncodedETagError";
    this.key = key;
    this.method = method;
    this.etag = etag;
  }
}

const WEAK_ETAG_PREFIX = /^W\//i;
const ENCODED_ETAG_SUFFIX = /[-+;](?:x-)?(?:gzip|br|deflate|zstd|compress)"?$/i;

export function isWeakETag(etag: string): boolean {
  return WEAK_ETAG_PREFIX.test(etag.trim());
}

/** The trimmed ETag, or {@link R2WeakETagError} when it is weak and so unusable for If-Match. */
export function assertStrongETag(key: string, etag: string): string {
  const trimmed = etag.trim();
  if (isWeakETag(trimmed)) throw new R2WeakETagError(key, trimmed);
  return trimmed;
}

/**
 * A response ETag, trimmed, or null when absent. A content-coding tag such as
 * `"…-gzip"` / `"…+gzip"` names a transformed body; feeding it to If-Match would 412
 * forever, so it is refused with {@link R2EncodedETagError}. Weak ETags pass through
 * and are refused where they would be used for CAS.
 */
export function parseR2ETag(
  raw: string | null | undefined,
  key: string,
  method: R2SignedMethod,
): string | null {
  const etag = raw?.trim() ?? "";
  if (etag === "") return null;
  if (ENCODED_ETAG_SUFFIX.test(etag)) {
    throw new R2EncodedETagError(key, method, etag);
  }
  return etag;
}

export class R2TimeoutError extends Error {
  readonly code = "ERR_R2_TIMEOUT" as const;
  readonly key: string;
  readonly method: R2SignedMethod;
  readonly ms: number;
  constructor(
    key: string,
    method: R2SignedMethod,
    ms: number,
    options: { readonly cause: unknown },
  ) {
    super(`R2 ${method} ${key} timed out after ${ms}ms`, {
      cause: options.cause,
    });
    this.name = "R2TimeoutError";
    this.key = key;
    this.method = method;
    this.ms = ms;
  }
}

export class R2NetworkError extends Error {
  readonly key: string;
  readonly method: R2SignedMethod;
  /** The fetch error's `.code` (e.g. `ECONNREFUSED`), or null when it had none. */
  readonly code: string | null;
  readonly transient: boolean;
  constructor(
    key: string,
    method: R2SignedMethod,
    code: string | null,
    options: { readonly cause: unknown },
  ) {
    super(`R2 ${method} ${key} network error (${code ?? "no code"})`, {
      cause: options.cause,
    });
    this.name = "R2NetworkError";
    this.key = key;
    this.method = method;
    this.code = code;
    this.transient =
      code !== null &&
      (R2_TRANSIENT_NETWORK_CODES as readonly string[]).includes(code);
  }
}

export function resolveR2TimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return DEFAULT_R2_FETCH_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("R2 timeoutMs must be a positive finite number");
  }
  return Math.ceil(timeoutMs);
}

function errorCode(error: unknown): string | null {
  const code =
    typeof error === "object" && error !== null
      ? (error as { readonly code?: unknown }).code
      : undefined;
  return typeof code === "string" && code !== "" ? code : null;
}

export interface R2SignedFetchOptions {
  readonly fetchImpl: typeof fetch;
  readonly url: string;
  readonly init: BunFetchRequestInit;
  readonly proxy: R2Proxy | undefined;
  readonly key: string;
  readonly method: R2SignedMethod;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/**
 * One signed fetch under the proxy policy with `AbortSignal.any([timeout, caller])`.
 * Rejects with {@link R2TimeoutError} on our timeout, the caller's abort reason on
 * theirs, {@link R2ProxyTunnelError} on a refused tunnel, else {@link R2NetworkError}.
 */
export async function fetchSignedR2(
  options: R2SignedFetchOptions,
): Promise<Response> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal =
    options.signal === undefined
      ? timeout
      : AbortSignal.any([timeout, options.signal]);
  try {
    return await fetchWithProxyPolicy(
      options.fetchImpl,
      options.url,
      { ...options.init, decompress: false, signal },
      options.proxy,
    );
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
    if (timeout.aborted) {
      throw new R2TimeoutError(options.key, options.method, options.timeoutMs, {
        cause: error,
      });
    }
    if (error instanceof R2ProxyTunnelError) throw error;
    throw new R2NetworkError(options.key, options.method, errorCode(error), {
      cause: error,
    });
  }
}

function isTransientPutStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export class R2PreconditionFailedError extends Error {
  readonly status = 412 as const;
  readonly key: string;
  constructor(key: string) {
    super(`R2 PUT ${key} precondition failed (412)`);
    this.name = "R2PreconditionFailedError";
    this.key = key;
  }
}

async function buildSignedR2Headers(options: {
  readonly auth: R2S3Auth;
  readonly method: R2SignedMethod;
  readonly path: string;
  readonly host: string;
  readonly payloadHash: string;
  readonly headers: Readonly<Record<string, string>>;
}): Promise<Headers> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.[0-9]{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = options.auth.region ?? "auto";
  const signingHeaders: Record<string, string> = {
    ...options.headers,
    host: options.host,
    "x-amz-content-sha256": options.payloadHash,
    "x-amz-date": amzDate,
  };
  if (options.auth.sessionToken !== undefined) {
    signingHeaders["x-amz-security-token"] = options.auth.sessionToken;
  }
  const signedHeaderNames = Object.keys(signingHeaders).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${signingHeaders[name]}\n`)
    .join("");
  const signedHeaders = signedHeaderNames.join(";");
  const canonicalRequest = [
    options.method,
    options.path,
    "",
    canonicalHeaders,
    signedHeaders,
    options.payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    new Bun.CryptoHasher("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const signing = await signingKey(
    options.auth.secretAccessKey,
    dateStamp,
    region,
  );
  const signature = Buffer.from(
    await hmacSha256(signing, stringToSign),
  ).toString("hex");
  const requestHeaders = new Headers();
  for (const [name, value] of Object.entries(signingHeaders)) {
    if (name !== "host") requestHeaders.set(name, value);
  }
  requestHeaders.set(
    "authorization",
    `AWS4-HMAC-SHA256 Credential=${options.auth.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
  return requestHeaders;
}

async function putObjectWithMetadata(
  auth: R2S3Auth,
  bucket: string,
  key: string,
  payload: Uint8Array,
  type: string,
  metadata: Readonly<Record<string, string>>,
  retryOptions: {
    readonly ifMatch?: string;
    readonly ifNoneMatch?: string;
    readonly retry?: number;
    readonly retryDelayMs?: number;
    readonly fetchImpl?: typeof fetch;
    readonly proxy?: R2Proxy;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<string | null> {
  if (
    retryOptions.ifMatch !== undefined &&
    retryOptions.ifNoneMatch !== undefined
  ) {
    throw new Error("R2 PUT: ifMatch and ifNoneMatch are mutually exclusive");
  }
  const endpoint = new URL(auth.endpoint);
  const host = endpoint.host;
  const path = r2ObjectPath(bucket, key);
  const payloadHash = new Bun.CryptoHasher("sha256")
    .update(payload)
    .digest("hex");
  const maxRetries = Math.max(0, Math.trunc(retryOptions.retry ?? 0));
  const baseDelayMs = Math.max(
    0,
    Math.trunc(
      retryOptions.retryDelayMs ?? DEFAULT_METADATA_PUT_RETRY_DELAY_MS,
    ),
  );
  const doFetch = retryOptions.fetchImpl ?? fetch;
  resolveR2Proxy(retryOptions.proxy);
  const timeoutMs = resolveR2TimeoutMs(retryOptions.timeoutMs);
  const ifMatch =
    retryOptions.ifMatch === undefined
      ? undefined
      : assertStrongETag(key, retryOptions.ifMatch.replace(/[\r\n]+/g, " "));
  const conditional =
    retryOptions.ifMatch !== undefined ||
    retryOptions.ifNoneMatch !== undefined;

  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0 && baseDelayMs > 0) {
      await Bun.sleep(baseDelayMs * attempt);
    }
    const headers: Record<string, string> = {
      ...R2_IDENTITY_ENCODING_HEADERS,
      "content-length": String(payload.byteLength),
      "content-type": type,
    };
    if (ifMatch !== undefined) headers["if-match"] = ifMatch;
    if (retryOptions.ifNoneMatch !== undefined) {
      headers["if-none-match"] = retryOptions.ifNoneMatch
        .replace(/[\r\n]+/g, " ")
        .trim();
    }
    for (const [name, value] of Object.entries(metadata)) {
      headers[`x-amz-meta-${name.toLowerCase()}`] = value
        .replace(/[\r\n]+/g, " ")
        .trim();
    }
    const requestHeaders = await buildSignedR2Headers({
      auth,
      method: "PUT",
      path,
      host,
      payloadHash,
      headers,
    });
    let response: Response;
    try {
      response = await fetchSignedR2({
        fetchImpl: doFetch,
        url: `${endpoint.origin}${path}`,
        init: { method: "PUT", headers: requestHeaders, body: payload },
        proxy: retryOptions.proxy,
        key,
        method: "PUT",
        timeoutMs,
        ...(retryOptions.signal === undefined
          ? {}
          : { signal: retryOptions.signal }),
      });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (
        attempt < maxRetries &&
        isRetryablePutFailure(lastError, conditional)
      ) {
        continue;
      }
      throw lastError;
    }
    if (response.ok)
      return parseR2ETag(response.headers.get("etag"), key, "PUT");
    if (response.status === 412) {
      throw new R2PreconditionFailedError(key);
    }
    lastError = new Error(`R2 PUT ${key} failed (${response.status})`);
    if (!isTransientPutStatus(response.status) || attempt === maxRetries) {
      throw lastError;
    }
  }
  throw lastError ?? new Error(`R2 PUT ${key} failed`);
}

/**
 * A conditional (If-Match / If-None-Match) PUT never retries a timeout or connect
 * failure: the write may have landed, so the caller re-reads the generation instead.
 */
function isRetryablePutFailure(error: Error, conditional: boolean): boolean {
  if (error instanceof R2ProxyTunnelError) {
    return error.status !== null && isTransientPutStatus(error.status);
  }
  if (conditional) return false;
  if (error instanceof R2TimeoutError) return true;
  return error instanceof R2NetworkError && error.transient;
}

export interface R2WriteWithMetadataOptions {
  readonly type?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly ifMatch?: string;
  readonly ifNoneMatch?: string;
  readonly retry?: number;
  readonly retryDelayMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface R2WriteResult {
  readonly bytes: number;
  readonly etag: string | null;
}

function encodeBucket(bucket: string): string {
  return encodeRfc3986(bucket);
}

function r2ObjectPath(bucket: string, key: string): string {
  return `/${encodeBucket(bucket)}/${key.split("/").map(encodeRfc3986).join("/")}`;
}

export interface R2SignedReadOptions {
  readonly auth: R2S3Auth;
  readonly bucket: string;
  readonly key: string;
  readonly method: "GET" | "HEAD";
  readonly fetchImpl?: typeof fetch;
  readonly proxy?: R2Proxy;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * The one signed GET/HEAD path: signs {@link R2_IDENTITY_ENCODING_HEADERS}, sends
 * `decompress: false`, and refuses a content-encoded ETag before the caller sees it.
 */
export async function fetchSignedR2Read(
  options: R2SignedReadOptions,
): Promise<Response> {
  const endpoint = new URL(options.auth.endpoint);
  const path = r2ObjectPath(options.bucket, options.key);
  const headers = await buildSignedR2Headers({
    auth: options.auth,
    method: options.method,
    path,
    host: endpoint.host,
    payloadHash: EMPTY_SHA256,
    headers: R2_IDENTITY_ENCODING_HEADERS,
  });
  const response = await fetchSignedR2({
    fetchImpl: options.fetchImpl ?? fetch,
    url: `${endpoint.origin}${path}`,
    init: { method: options.method, headers },
    proxy: options.proxy ?? false,
    key: options.key,
    method: options.method,
    timeoutMs: resolveR2TimeoutMs(options.timeoutMs),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  try {
    parseR2ETag(response.headers.get("etag"), options.key, options.method);
  } catch (error) {
    await response.body?.cancel();
    throw error;
  }
  return response;
}

export class R2S3Client {
  constructor(
    readonly client: R2S3ClientBackend,
    readonly bucket: string,
    readonly publicBase: string,
    private readonly auth?: R2S3Auth,
    private readonly proxy: R2Proxy = false,
    private readonly timeoutMs: number = DEFAULT_R2_FETCH_TIMEOUT_MS,
  ) {
    resolveR2Proxy(proxy);
    resolveR2TimeoutMs(timeoutMs);
  }

  static fromOptions(
    options: R2S3Options,
    client?: R2S3ClientBackend,
  ): R2S3Client {
    const credentials: Bun.S3Options = {
      bucket: options.bucket,
      endpoint: options.endpoint,
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      ...(options.sessionToken === undefined
        ? {}
        : { sessionToken: options.sessionToken }),
      ...(options.region === undefined ? {} : { region: options.region }),
    };
    const backend = client ?? new Bun.S3Client(credentials);
    return new R2S3Client(
      backend,
      options.bucket,
      options.publicBase,
      options,
      options.proxy ?? false,
      resolveR2TimeoutMs(options.timeoutMs),
    );
  }

  static fromEnv(env: R2S3Env = Bun.env): R2S3Client | null {
    const options = resolveR2S3Options(env);
    return options === null ? null : R2S3Client.fromOptions(options);
  }

  /** Env precedence first, then Bun.secrets fallback for the missing names. */
  static async fromEnvOrSecrets(
    env: R2S3Env = Bun.env,
    secrets: BunSecretsReader | null = Bun.secrets,
  ): Promise<R2S3Client | null> {
    const resolved = await resolveSecretBackedEnv(env, secrets);
    const options = resolveR2S3Options(resolved);
    return options === null ? null : R2S3Client.fromOptions(options);
  }

  /**
   * Safe view for logs and `Bun.inspect`: the backend already redacts its own
   * key fields, but the wrapper's runtime `auth` property (and the public
   * backend) would otherwise expose the raw access key and secret to
   * `{ showHidden: true }`.
   */
  toJSON(): {
    readonly bucket: string;
    readonly publicBase: string;
    readonly endpointHost: string | null;
    readonly credentials: "[REDACTED]";
  } {
    let endpointHost: string | null = null;
    if (this.auth !== undefined) {
      try {
        endpointHost = new URL(this.auth.endpoint).host;
      } catch {
        endpointHost = null;
      }
    }
    return {
      bucket: this.bucket,
      publicBase: this.publicBase,
      endpointHost,
      credentials: "[REDACTED]",
    };
  }

  [Bun.inspect.custom](depth: number, options: InspectOptions): string {
    if (depth < 0) return `[R2S3Client ${this.bucket}]`;
    const rendered = Bun.inspect(this.toJSON(), options);
    assertNoSecretLeak(rendered);
    return rendered;
  }

  file(key: string, options?: Bun.S3Options): S3File {
    return this.client.file(key, options);
  }

  async write(
    key: string,
    data: Uint8Array | string,
    options: { readonly type?: string } = {},
  ): Promise<number> {
    const type = options.type ?? "application/octet-stream";
    const written = await this.client.write(key, data, { type });
    return written ?? byteLength(data);
  }

  /**
   * Synchronous 302 presigned redirect backed by the lazy S3File (`new Response(s3file)`),
   * per `docs/runtime/s3.mdx#new-response-s3file`.
   */
  redirectResponse(key: string): Response {
    return new Response(this.client.file(key));
  }

  /**
   * A 200 streaming body response backed by `s3file.stream()` (`docs/runtime/s3.mdx#reading-files-from-s3`).
   */
  streamResponse(
    key: string,
    options: { readonly type?: string } = {},
  ): Response {
    return new Response(
      this.client.file(key).stream(),
      options.type === undefined
        ? undefined
        : { headers: { "content-type": options.type } },
    );
  }

  /**
   * Columnar snapshot ingest: stream the object body into one `ArrayBuffer` without a string hop.
   * Uses `S3File.stream()` (`docs/runtime/s3.mdx#reading-files-from-s3`).
   */
  async readArrayBufferFromStream(key: string): Promise<ArrayBuffer> {
    return Bun.readableStreamToArrayBuffer(this.client.file(key).stream());
  }

  /**
   * Upload with `x-amz-meta-*` headers. Bun's writer has no metadata option and its
   * presigner cannot sign custom headers, so this signs the exact metadata PUT with
   * Web Crypto (SigV4); plain writes still go through `Bun.S3Client.write`.
   */
  async writeWithMetadata(
    key: string,
    data: Uint8Array | string,
    options: R2WriteWithMetadataOptions = {},
  ): Promise<number> {
    return (await this.writeWithMetadataResult(key, data, options)).bytes;
  }

  /**
   * {@link writeWithMetadata} plus the ETag from the PUT response, so a caller never
   * needs a follow-up HEAD that a racing writer could answer. `etag` is null when the
   * write went through `Bun.S3Client.write` or the response carried no ETag.
   */
  async writeWithMetadataResult(
    key: string,
    data: Uint8Array | string,
    options: R2WriteWithMetadataOptions = {},
  ): Promise<R2WriteResult> {
    const type = options.type ?? "application/octet-stream";
    const metadata = options.metadata ?? {};
    if (
      Object.keys(metadata).length === 0 &&
      options.ifMatch === undefined &&
      options.ifNoneMatch === undefined &&
      options.retry === undefined &&
      options.fetchImpl === undefined
    ) {
      return { bytes: await this.write(key, data, { type }), etag: null };
    }
    if (this.auth === undefined) {
      throw new Error("R2S3Client: metadata upload requires auth options");
    }
    const payload = typeof data === "string" ? textEncoder.encode(data) : data;
    const etag = await putObjectWithMetadata(
      this.auth,
      this.bucket,
      key,
      payload,
      type,
      metadata,
      {
        ...(options.ifMatch === undefined ? {} : { ifMatch: options.ifMatch }),
        ...(options.ifNoneMatch === undefined
          ? {}
          : { ifNoneMatch: options.ifNoneMatch }),
        ...(options.retry === undefined ? {} : { retry: options.retry }),
        ...(options.retryDelayMs === undefined
          ? {}
          : { retryDelayMs: options.retryDelayMs }),
        ...(options.fetchImpl === undefined
          ? {}
          : { fetchImpl: options.fetchImpl }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        proxy: this.proxy,
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
      },
    );
    return { bytes: byteLength(data), etag };
  }

  /**
   * Read object ETag (returns null if the key does not exist) through
   * {@link fetchSignedR2Read}, so it is the stored object's; a content-encoded ETag
   * such as `"…+gzip"` throws {@link R2EncodedETagError}. On the signed path a weak
   * (`W/`) tag throws {@link R2WeakETagError}: the request asked for the identity
   * representation, so a weak answer is never safe for If-Match.
   */
  async headEtag(
    key: string,
    options: {
      readonly fetchImpl?: typeof fetch;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<string | null> {
    if (this.auth === undefined) {
      if (!(await this.client.exists(key))) return null;
      const stat = await this.client.stat(key);
      return parseR2ETag(stat.etag, key, "HEAD");
    }
    const response = await fetchSignedR2Read({
      auth: this.auth,
      bucket: this.bucket,
      key,
      method: "HEAD",
      proxy: this.proxy,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      ...(options.fetchImpl === undefined
        ? {}
        : { fetchImpl: options.fetchImpl }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`R2 HEAD ${key} failed (${response.status})`);
    }
    const etag = parseR2ETag(response.headers.get("etag"), key, "HEAD");
    // fetchSignedR2Read signs accept-encoding: identity, so a W/ tag here means a hop
    // re-encoded the object anyway; its weakness marker is never stripped for CAS.
    if (etag !== null && isWeakETag(etag)) {
      throw new R2WeakETagError(key, etag, "HEAD");
    }
    return etag;
  }

  /** Back-compat alias for callers written before the writeWithMetadata rename. */
  async putWithMetadata(
    key: string,
    data: Uint8Array | string,
    options: {
      readonly type?: string;
      readonly metadata?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<number> {
    return this.writeWithMetadata(key, data, options);
  }

  async sliceBytes(
    key: string,
    start: number,
    end?: number,
  ): Promise<Uint8Array> {
    const sliced = this.client.file(key).slice(start, end);
    return new Uint8Array(await sliced.arrayBuffer());
  }

  /**
   * Bun's HEAD on R2 metadata objects can omit Content-Length, yielding size 0 even
   * though a GET returns the body. Keep the stat contract but recover the real size
   * with a body read when the HEAD says zero.
   */
  private async bodySize(key: string): Promise<number> {
    try {
      return (await this.client.file(key).arrayBuffer()).byteLength;
    } catch {
      return 0;
    }
  }

  async stat(key: string): Promise<S3Stats> {
    const stat = await this.client.stat(key);
    return stat.size > 0 ? stat : { ...stat, size: await this.bodySize(key) };
  }

  exists(key: string): Promise<boolean> {
    return this.client.exists(key);
  }

  async size(key: string): Promise<number> {
    const size = await this.client.size(key);
    return size > 0 ? size : this.bodySize(key);
  }

  list(input?: S3ListObjectsOptions | null): Promise<S3ListObjectsResponse> {
    return this.client.list(input);
  }

  presign(key: string, options?: S3FilePresignOptions): string {
    return this.client.presign(key, options);
  }

  delete(key: string): Promise<void> {
    return this.client.delete(key);
  }

  unlink(key: string): Promise<void> {
    return this.client.unlink(key);
  }
}
