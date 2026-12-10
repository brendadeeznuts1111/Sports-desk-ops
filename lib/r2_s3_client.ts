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
import { assertSignedHeadersMatchSent } from "./http/typed_body.ts";
import {
  CANONICAL_SECRETS_SERVICE,
  KeychainTimeoutError,
  LEGACY_SECRETS_SERVICE,
  SecretsService,
} from "./secrets.ts";
import { assertNoSecretLeak } from "./inspect_redactor.ts";
import { sha256Hex } from "./shared_primitives.ts";
export { sha256Hex };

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
}

/**
 * Config-time rejection for an endpoint `Bun.S3Client` would otherwise accept
 * at construction (measured on 1.4.5: `new Bun.S3Client({ endpoint: "not-a-url" })`
 * does not throw, so the failure surfaces later as an opaque fetch error).
 * Carries Bun's documented `ERR_S3_INVALID_ENDPOINT` code so `isS3Error` callers
 * handle it like the runtime's own pre-flight rejection.
 */
export class R2S3EndpointError extends Error {
  readonly code = "ERR_S3_INVALID_ENDPOINT" as const;

  constructor(endpoint: string, reason: string) {
    super(`ERR_S3_INVALID_ENDPOINT: ${reason}: ${JSON.stringify(endpoint)}`);
    this.name = "R2S3EndpointError";
  }
}

/** Validate an R2/S3 endpoint the way `new URL()` does, before a client is built. */
export function assertR2S3Endpoint(endpoint: string): void {
  if (endpoint.length === 0 || endpoint.trim() !== endpoint) {
    throw new R2S3EndpointError(
      endpoint,
      "endpoint must be a non-empty, unpadded URL",
    );
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new R2S3EndpointError(endpoint, "endpoint is not a URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new R2S3EndpointError(endpoint, "endpoint must be http(s)");
  }
  if (url.username !== "" || url.password !== "") {
    throw new R2S3EndpointError(
      endpoint,
      "credentials belong in the dedicated fields",
    );
  }
  if (url.search !== "" || url.hash !== "") {
    throw new R2S3EndpointError(
      endpoint,
      "endpoint must not carry a query or fragment",
    );
  }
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

/** Back-compat aliases of the shared policy in `lib/secrets.ts` (`SecretsService`). */
export const R2_SECRETS_SERVICE = CANONICAL_SECRETS_SERVICE;
export const R2_SECRETS_LEGACY_SERVICE = LEGACY_SECRETS_SERVICE;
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
      // Canonical first, then the read-only legacy fallback (see SecretsService).
      const stored = await SecretsService.get(secrets, name);
      if (stored !== null) merged[name] = stored;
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

type R2S3Auth = Pick<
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

export function assertNoProxyEnvVars(env: R2S3Env = Bun.env): void {
  if (env.R2_ALLOW_PROXY === "1") return;
  const proxyKeys = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ] as const;
  const present = proxyKeys.filter((k) => {
    const v = env[k];
    return typeof v === "string" && v.trim().length > 0;
  });
  if (present.length > 0) {
    throw new Error(
      `R2 writer entrypoint blocked: ambient proxy env var(s) set (${present.join(", ")}). Unset them or pass R2_ALLOW_PROXY=1.`,
    );
  }
}

export function createBulkR2FetchSession(
  idleTimeoutSeconds = 30,
): Bun.FetchSession {
  // `idleTimeout` is accepted by Bun.FetchSession at runtime but omitted from @types/bun@1.4.5 FetchSessionInit
  return new Bun.FetchSession({
    proxy: false,
    idleTimeout: idleTimeoutSeconds,
  } as Bun.FetchSessionInit);
}

export async function buildSignedR2Headers(options: {
  readonly auth: R2S3Auth;
  readonly method: "PUT" | "HEAD" | "GET";
  readonly path: string;
  readonly host: string;
  readonly payloadHash: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly now?: Date;
}): Promise<Headers> {
  const now = options.now ?? new Date();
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

export const DEFAULT_METADATA_PUT_CACHE_CONTROL = "no-store";

async function putObjectWithMetadata(
  auth: R2S3Auth,
  bucket: string,
  key: string,
  payload: Uint8Array,
  type: string,
  metadata: Readonly<Record<string, string>>,
  retryOptions: {
    readonly cacheControl?: string;
    readonly ifMatch?: string;
    readonly ifNoneMatch?: string;
    readonly retry?: number;
    readonly retryDelayMs?: number;
    readonly fetchImpl?: typeof fetch;
  } = {},
): Promise<void> {
  if (
    retryOptions.ifMatch !== undefined &&
    retryOptions.ifNoneMatch !== undefined
  ) {
    throw new Error("R2 PUT: ifMatch and ifNoneMatch are mutually exclusive");
  }
  const endpoint = new URL(auth.endpoint);
  const host = endpoint.host;
  const path = `/${encodeBucket(bucket)}/${key.split("/").map(encodeRfc3986).join("/")}`;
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
  const cacheControl = (
    retryOptions.cacheControl ?? DEFAULT_METADATA_PUT_CACHE_CONTROL
  )
    .replace(/[\r\n]+/g, " ")
    .trim();
  const hasWriteId = Object.keys(metadata).some(
    (name) => name.toLowerCase() === "write-id",
  );
  const autoWriteId = hasWriteId ? null : crypto.randomUUID();

  let lastError: Error | undefined;
  let resignRetried = false;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0 && baseDelayMs > 0) {
      await Bun.sleep(baseDelayMs * attempt);
    }
    const headers: Record<string, string> = {
      "content-length": String(payload.byteLength),
      "content-type": type,
    };
    if (cacheControl !== "") {
      headers["cache-control"] = cacheControl;
    }
    if (retryOptions.ifMatch !== undefined) {
      headers["if-match"] = retryOptions.ifMatch
        .replace(/[\r\n]+/g, " ")
        .trim();
    }
    if (retryOptions.ifNoneMatch !== undefined) {
      headers["if-none-match"] = retryOptions.ifNoneMatch
        .replace(/[\r\n]+/g, " ")
        .trim();
    }
    if (autoWriteId !== null) {
      headers["x-amz-meta-write-id"] = autoWriteId;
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
    assertSignedHeadersMatchSent(headers, requestHeaders);
    let response: Response;
    try {
      response = await doFetch(`${endpoint.origin}${path}`, {
        method: "PUT",
        headers: requestHeaders,
        body: payload,
        proxy: false,
        keepalive: false,
      });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < maxRetries) continue;
      throw lastError;
    }
    if (response.ok) return;
    if (response.status === 412) {
      throw new R2PreconditionFailedError(key);
    }
    if (response.status === 403 && !resignRetried) {
      const errBody = await response.text().catch(() => "");
      if (
        errBody.includes("SignatureDoesNotMatch") ||
        errBody.includes("RequestTimeTooSkewed")
      ) {
        resignRetried = true;
        continue;
      }
    }
    lastError = new Error(`R2 PUT ${key} failed (${response.status})`);
    if (!isTransientPutStatus(response.status) || attempt === maxRetries) {
      throw lastError;
    }
  }
  throw lastError ?? new Error(`R2 PUT ${key} failed`);
}

/** `getObject` asks for identity bytes; a coded body is not the object readers can parse. */
export class R2EncodedResponseError extends Error {
  readonly code = "ERR_R2_ENCODED_RESPONSE" as const;
  readonly exitCode = 74 as const;
  readonly key: string;
  readonly contentEncoding: string;
  constructor(key: string, contentEncoding: string) {
    super(
      `ERR_R2_ENCODED_RESPONSE: GET ${key} returned Content-Encoding ${contentEncoding} for an identity request`,
    );
    this.name = "R2EncodedResponseError";
    this.key = key;
    this.contentEncoding = contentEncoding;
  }
}

export const R2_IDENTITY_GET_HEADERS = {
  "accept-encoding": "identity",
} as const satisfies Readonly<Record<string, string>>;

export type R2GetObjectResult =
  | { readonly status: 404; readonly etag: null; readonly body: null }
  | {
      readonly status: 200;
      readonly etag: string | null;
      readonly body: Uint8Array;
    };

function encodeBucket(bucket: string): string {
  return encodeRfc3986(bucket);
}

export class R2S3Client {
  constructor(
    readonly client: R2S3ClientBackend,
    readonly bucket: string,
    readonly publicBase: string,
    private readonly auth?: R2S3Auth,
  ) {}

  static fromOptions(
    options: R2S3Options,
    client?: R2S3ClientBackend,
  ): R2S3Client {
    assertR2S3Endpoint(options.endpoint);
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
    return new R2S3Client(backend, options.bucket, options.publicBase, options);
  }

  static fromEnv(env: R2S3Env = Bun.env): R2S3Client | null {
    assertNoProxyEnvVars(env);
    const options = resolveR2S3Options(env);
    return options === null ? null : R2S3Client.fromOptions(options);
  }

  /** Env precedence first, then Bun.secrets fallback for the missing names. */
  static async fromEnvOrSecrets(
    env: R2S3Env = Bun.env,
    secrets: BunSecretsReader | null = Bun.secrets,
  ): Promise<R2S3Client | null> {
    assertNoProxyEnvVars(env);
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
    options: {
      readonly type?: string;
      readonly cacheControl?: string;
      readonly metadata?: Readonly<Record<string, string>>;
      readonly ifMatch?: string;
      readonly ifNoneMatch?: string;
      readonly retry?: number;
      readonly retryDelayMs?: number;
      readonly fetchImpl?: typeof fetch;
    } = {},
  ): Promise<number> {
    const type = options.type ?? "application/octet-stream";
    const metadata = options.metadata ?? {};
    if (
      Object.keys(metadata).length === 0 &&
      options.cacheControl === undefined &&
      options.ifMatch === undefined &&
      options.ifNoneMatch === undefined &&
      options.retry === undefined &&
      options.fetchImpl === undefined
    ) {
      return this.write(key, data, { type });
    }
    if (this.auth === undefined) {
      throw new Error("R2S3Client: metadata upload requires auth options");
    }
    const payload = typeof data === "string" ? textEncoder.encode(data) : data;
    await putObjectWithMetadata(
      this.auth,
      this.bucket,
      key,
      payload,
      type,
      metadata,
      {
        ...(options.cacheControl === undefined
          ? {}
          : { cacheControl: options.cacheControl }),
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
      },
    );
    return byteLength(data);
  }

  /** Read object ETag (returns null if the key does not exist). */
  async headEtag(
    key: string,
    options: { readonly fetchImpl?: typeof fetch } = {},
  ): Promise<string | null> {
    if (this.auth === undefined) {
      if (!(await this.client.exists(key))) return null;
      const stat = await this.client.stat(key);
      const etag = stat.etag.trim();
      return etag === "" ? null : etag;
    }
    const endpoint = new URL(this.auth.endpoint);
    const path = `/${encodeBucket(this.bucket)}/${key.split("/").map(encodeRfc3986).join("/")}`;
    const requestHeaders = await buildSignedR2Headers({
      auth: this.auth,
      method: "HEAD",
      path,
      host: endpoint.host,
      payloadHash: EMPTY_SHA256,
      headers: {},
    });
    // Compression can turn an object ETag into W/"...", which is never valid for
    // If-Match's strong comparison. Read the identity representation for CAS.
    requestHeaders.set("accept-encoding", "identity");
    const doFetch = options.fetchImpl ?? fetch;
    const response = await doFetch(`${endpoint.origin}${path}`, {
      method: "HEAD",
      headers: requestHeaders,
      proxy: false,
      keepalive: false,
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`R2 HEAD ${key} failed (${response.status})`);
    }
    const etag = response.headers.get("etag")?.trim() ?? "";
    if (etag.startsWith("W/")) {
      throw new Error(
        `R2 HEAD ${key} returned a weak ETag despite identity encoding; refusing unsafe CAS`,
      );
    }
    return etag === "" ? null : etag;
  }

  /**
   * One signed GET returning status, ETag and body together; 404 maps to `status: 404`.
   * `accept-encoding: identity` is signed and `decompress: false` keeps Bun from adding its own
   * list, so the body and ETag are the stored bytes. A non-identity Content-Encoding on the
   * response throws `R2EncodedResponseError` instead of handing back coded bytes.
   */
  async getObject(
    key: string,
    options: { readonly fetchImpl?: typeof fetch } = {},
  ): Promise<R2GetObjectResult> {
    if (this.auth === undefined) {
      throw new Error("R2S3Client: getObject requires auth options");
    }
    const endpoint = new URL(this.auth.endpoint);
    const path = `/${encodeBucket(this.bucket)}/${key.split("/").map(encodeRfc3986).join("/")}`;
    const requestHeaders = await buildSignedR2Headers({
      auth: this.auth,
      method: "GET",
      path,
      host: endpoint.host,
      payloadHash: EMPTY_SHA256,
      headers: R2_IDENTITY_GET_HEADERS,
    });
    const doFetch = options.fetchImpl ?? fetch;
    const response = await doFetch(`${endpoint.origin}${path}`, {
      method: "GET",
      headers: requestHeaders,
      decompress: false,
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return { status: 404, etag: null, body: null };
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`R2 GET ${key} failed (${response.status})`);
    }
    const contentEncoding =
      response.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
    if (contentEncoding !== "" && contentEncoding !== "identity") {
      await response.body?.cancel();
      throw new R2EncodedResponseError(key, contentEncoding);
    }
    const etag = response.headers.get("etag")?.trim() ?? "";
    return {
      status: 200,
      etag: etag === "" ? null : etag,
      body: await response.bytes(),
    };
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
    } catch (err) {
      console.warn(
        "[r2_s3_client] fallback bodySize read failed; returning 0:",
        err instanceof Error ? err.message : String(err),
      );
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
