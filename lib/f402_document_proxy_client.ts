/**
 * @file lib/f402_document_proxy_client.ts
 * @description Read-only client for `document-proxy`, the single Fantasy402 session/API gateway
 * (see `/workspace/architecture/unified-vision-registry.md`: host `doc-proxy.bookdeskops.com`,
 * loopback port 3100, env `DOCPROXY_*`).
 *
 * Contract, verified against document-proxy `src/server.ts` (747ec55):
 * - `GET /health` answers plain-text `OK`, no auth.
 * - `GET /api/f402/status` and every other `/api/f402/*` route are GET-only, loopback-peer only,
 *   and need `Authorization: Bearer <F402_API_TOKEN>`. Errors are `{ "error": CODE }`
 *   (401 UNAUTHORIZED, 403 FORBIDDEN, 503 F402_DISABLED / F402_SESSION_EXPIRED / NOT_READY,
 *   502 F402_*, 504 F402_TIMEOUT).
 *
 * Read-only by construction: GET only, `/api/f402/` paths only, and `insertTransaction`,
 * `deleteTransaction`, `changeCarry` and `/api/Log/` are refused before any request. Redirects
 * are never followed, so the bearer token cannot be replayed to another origin. The token lives
 * in a closure: it is never logged, put in a URL, echoed in an error, or visible to inspect/JSON.
 */

import { z } from "zod";

export const DOCPROXY_DEFAULT_BASE_URL = "http://127.0.0.1:3100";
export const DOCPROXY_PUBLIC_BASE_URL = "https://doc-proxy.bookdeskops.com";
export const DOCPROXY_DEFAULT_TIMEOUT_MS = 10_000;
export const DOCPROXY_MAX_TIMEOUT_MS = 120_000;
export const DOCPROXY_F402_PATH_PREFIX = "/api/f402/";

/** GET routes document-proxy serves under `/api/f402/` (src/server.ts route table). */
export const DOCPROXY_F402_READ_ROUTES = [
  "/api/f402/status",
  "/api/f402/ws/status",
  "/api/f402/messages",
  "/api/f402/weekly-figures",
  "/api/f402/analysis",
  "/api/f402/agent-performance",
  "/api/f402/pending",
  "/api/f402/ip-tracker",
  "/api/f402/deleted-wagers",
  "/api/f402/transactions",
  "/api/f402/hierarchy",
  "/api/f402/customers",
  "/api/f402/game-position",
  "/api/f402/bet-ticker",
  "/api/f402/ticket-reconcile",
  "/api/f402/dashboard",
] as const;

/** Lowercased fragments that mark a Fantasy402 write; refused anywhere in path or query. */
const F402_WRITE_MARKERS = [
  "inserttransaction",
  "deletetransaction",
  "changecarry",
  "/api/log/",
] as const;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
]);

const SERVER_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const TOKEN_CHARS = /^[\x21-\x7E]+$/u;

export class F402DocumentProxyError extends Error {
  /** HTTP status when the proxy answered, else `null`. */
  readonly status: number | null;
  /** document-proxy wire code (`F402_DISABLED`, …) when it sent a well-formed one. */
  readonly code: string | null;

  constructor(
    message: string,
    options: {
      status?: number | null;
      code?: string | null;
      cause?: unknown;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "F402DocumentProxyError";
    this.status = options.status ?? null;
    this.code = options.code ?? null;
  }
}

/** Bad base URL, timeout, or token shape; raised before any request. */
export class F402DocumentProxyConfigError extends F402DocumentProxyError {
  override name = "F402DocumentProxyConfigError";
}

/** No bearer token configured, or the proxy answered 401/403. */
export class F402DocumentProxyAuthError extends F402DocumentProxyError {
  override name = "F402DocumentProxyAuthError";
}

/** Proxy unreachable, or it answered 502/503/504 (lane disabled, session expired, upstream down). */
export class F402DocumentProxyUnavailableError extends F402DocumentProxyError {
  override name = "F402DocumentProxyUnavailableError";
}

/** The request (headers and body) did not finish within `timeoutMs`. */
export class F402DocumentProxyTimeoutError extends F402DocumentProxyError {
  override name = "F402DocumentProxyTimeoutError";
}

/** Unexpected status, redirect, content type, or body shape. */
export class F402DocumentProxyResponseError extends F402DocumentProxyError {
  override name = "F402DocumentProxyResponseError";
}

/** A non-GET method, a path outside `/api/f402/`, or a Fantasy402 write endpoint. */
export class F402DocumentProxyWriteForbiddenError extends F402DocumentProxyError {
  override name = "F402DocumentProxyWriteForbiddenError";
}

export type F402DocumentProxyFetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export type F402DocumentProxyEnv = Readonly<Record<string, string | undefined>>;

export interface F402DocumentProxyClientOptions {
  /** Wins over `DOCPROXY_BASE_URL`. */
  readonly baseUrl?: string | undefined;
  /** Wins over `DOCPROXY_API_TOKEN`, then `F402_API_TOKEN`. A leading `Bearer ` is stripped. */
  readonly apiToken?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** Env seam; defaults to `Bun.env`. Only `DOCPROXY_BASE_URL`, `DOCPROXY_API_TOKEN` and `F402_API_TOKEN` are read. */
  readonly env?: F402DocumentProxyEnv | undefined;
  readonly fetch?: F402DocumentProxyFetch | undefined;
}

export interface F402DocumentProxyConfig {
  /** Origin only, e.g. `http://127.0.0.1:3100`. */
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly hasToken: boolean;
  readonly tokenSource:
    "option" | "DOCPROXY_API_TOKEN" | "F402_API_TOKEN" | null;
}

export interface F402DocumentProxyHealth {
  readonly ok: true;
  readonly status: number;
}

const authStatusSchema = z.looseObject({
  hasToken: z.boolean(),
  cookieCount: z.number(),
  renewInFlight: z.boolean(),
  sessionExpired: z.boolean(),
  tokenExpiresAtWallMs: z.number().nullable(),
  msUntilExpiry: z.number().nullable(),
  lastRenewedWallMs: z.number().nullable(),
  msSinceLastRenew: z.number().nullable(),
  lastError: z.string().nullable(),
});

/** `GET /api/f402/status` body; unknown keys pass through for forward compatibility. */
export const f402DocumentProxyStatusSchema = z.looseObject({
  auth: authStatusSchema,
  dnsCache: z.unknown().optional(),
  server: z.looseObject({
    pendingRequests: z.number(),
    pendingWebSockets: z.number(),
    subscribers: z.unknown().optional(),
  }),
  ws: z.unknown().optional(),
});

export type F402DocumentProxyStatus = z.infer<
  typeof f402DocumentProxyStatusSchema
>;

export interface F402DocumentProxyReadOptions<T> {
  /** Only `GET` is accepted; anything else throws `F402DocumentProxyWriteForbiddenError`. */
  readonly method?: string | undefined;
  /** Validates the parsed JSON; throw to reject (wrapped as a response error). */
  readonly parse?: ((json: unknown) => T) | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface F402DocumentProxyClient {
  readonly config: F402DocumentProxyConfig;
  health(options?: { signal?: AbortSignal }): Promise<F402DocumentProxyHealth>;
  f402Status(options?: {
    signal?: AbortSignal;
  }): Promise<F402DocumentProxyStatus>;
  fetchF402ReadOnly<T = unknown>(
    path: string,
    options?: F402DocumentProxyReadOptions<T>,
  ): Promise<T>;
}

/** Origin of a vetted base URL: https anywhere, plain http only on loopback, no credentials. */
export function parseDocProxyBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new F402DocumentProxyConfigError(
      "DOCPROXY_BASE_URL is not a valid absolute URL",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new F402DocumentProxyConfigError(
      "DOCPROXY_BASE_URL must not embed credentials; use DOCPROXY_API_TOKEN",
    );
  }
  if (url.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(url.hostname)) {
      throw new F402DocumentProxyConfigError(
        `DOCPROXY_BASE_URL uses plain http for non-loopback host ${url.hostname}; use https`,
      );
    }
  } else if (url.protocol !== "https:") {
    throw new F402DocumentProxyConfigError(
      `DOCPROXY_BASE_URL protocol ${url.protocol} is not supported; use https (or http on loopback)`,
    );
  }
  if (
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new F402DocumentProxyConfigError(
      "DOCPROXY_BASE_URL must be an origin only (no path, query or fragment)",
    );
  }
  return url.origin;
}

function stripBearer(raw: string): string {
  return raw
    .trim()
    .replace(/^bearer\s+/iu, "")
    .trim();
}

interface ResolvedToken {
  readonly token: string | null;
  readonly source: F402DocumentProxyConfig["tokenSource"];
}

function resolveToken(
  explicit: string | undefined,
  env: F402DocumentProxyEnv,
): ResolvedToken {
  const candidates: readonly [string | undefined, ResolvedToken["source"]][] = [
    [explicit, "option"],
    [env["DOCPROXY_API_TOKEN"], "DOCPROXY_API_TOKEN"],
    [env["F402_API_TOKEN"], "F402_API_TOKEN"],
  ];
  for (const [raw, source] of candidates) {
    if (raw === undefined) continue;
    const token = stripBearer(raw);
    if (token === "") continue;
    if (!TOKEN_CHARS.test(token)) {
      throw new F402DocumentProxyConfigError(
        `${source === "option" ? "apiToken" : source} contains whitespace or control characters`,
      );
    }
    return { token, source };
  }
  return { token: null, source: null };
}

function resolveTimeout(raw: number | undefined): number {
  const timeoutMs = raw ?? DOCPROXY_DEFAULT_TIMEOUT_MS;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > DOCPROXY_MAX_TIMEOUT_MS
  ) {
    throw new F402DocumentProxyConfigError(
      `timeoutMs must be an integer in 1..${DOCPROXY_MAX_TIMEOUT_MS}`,
    );
  }
  return timeoutMs;
}

/**
 * Refuses anything that is not a GET of a `/api/f402/` path, and any Fantasy402 write marker in
 * the path or query (raw or percent-decoded). Returns the path unchanged when it is allowed.
 */
export function assertF402ReadOnlyRequest(
  path: string,
  method = "GET",
): string {
  if (method.toUpperCase() !== "GET") {
    throw new F402DocumentProxyWriteForbiddenError(
      `document-proxy F402 reads are GET-only; refused ${method.toUpperCase()}`,
    );
  }
  if (!path.startsWith(DOCPROXY_F402_PATH_PREFIX)) {
    throw new F402DocumentProxyWriteForbiddenError(
      `path must start with ${DOCPROXY_F402_PATH_PREFIX}`,
    );
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new F402DocumentProxyWriteForbiddenError(
      "path has malformed percent-encoding",
    );
  }
  if (decoded.includes("\\") || decoded.split(/[/?#]/u).includes("..")) {
    throw new F402DocumentProxyWriteForbiddenError(
      "path must not contain backslashes or .. segments",
    );
  }
  const haystacks = [path.toLowerCase(), decoded.toLowerCase()];
  for (const marker of F402_WRITE_MARKERS) {
    if (haystacks.some((h) => h.includes(marker))) {
      throw new F402DocumentProxyWriteForbiddenError(
        `Fantasy402 write endpoint refused (${marker})`,
      );
    }
  }
  return path;
}

async function readServerCode(response: Response): Promise<string | null> {
  try {
    const body: unknown = JSON.parse(await response.text());
    if (
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof body.error === "string" &&
      SERVER_ERROR_CODE.test(body.error)
    ) {
      return body.error;
    }
  } catch {
    // ignore: non-JSON proxy error body falls back to HTTP status classification
  }
  return null;
}

function isTimeoutReason(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

/** Builds a read-only document-proxy client. Config errors throw here, before any request. */
export function createF402DocumentProxyClient(
  options: F402DocumentProxyClientOptions = {},
): F402DocumentProxyClient {
  const env = options.env ?? Bun.env;
  const baseUrl = parseDocProxyBaseUrl(
    options.baseUrl ?? env["DOCPROXY_BASE_URL"] ?? DOCPROXY_DEFAULT_BASE_URL,
  );
  const timeoutMs = resolveTimeout(options.timeoutMs);
  const { token, source } = resolveToken(options.apiToken, env);
  const fetchImpl: F402DocumentProxyFetch = options.fetch ?? fetch;

  const config: F402DocumentProxyConfig = Object.freeze({
    baseUrl,
    timeoutMs,
    hasToken: token !== null,
    tokenSource: source,
  });

  async function send(
    path: string,
    auth: boolean,
    signal: AbortSignal | undefined,
    read: (response: Response) => Promise<unknown>,
  ): Promise<unknown> {
    const url = new URL(path, baseUrl);
    if (url.origin !== baseUrl) {
      throw new F402DocumentProxyWriteForbiddenError(
        "path must stay on the configured document-proxy origin",
      );
    }
    const headers: Record<string, string> = {
      accept: "application/json, text/plain",
    };
    if (auth) {
      if (token === null) {
        throw new F402DocumentProxyAuthError(
          "no document-proxy bearer token: set DOCPROXY_API_TOKEN (or F402_API_TOKEN)",
        );
      }
      headers["authorization"] = `Bearer ${token}`;
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined =
      signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    const label = `GET ${url.pathname}`;
    try {
      const response = await fetchImpl(url.href, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: combined,
      });
      if (response.status >= 200 && response.status < 300) {
        return await read(response);
      }
      const code = await readServerCode(response);
      const detail = `${label} -> ${response.status}${code === null ? "" : ` ${code}`}`;
      if (response.status === 401 || response.status === 403) {
        throw new F402DocumentProxyAuthError(
          response.status === 403
            ? `${detail} (bad scope, or the caller is not a loopback peer)`
            : detail,
          { status: response.status, code },
        );
      }
      if (
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504
      ) {
        throw new F402DocumentProxyUnavailableError(detail, {
          status: response.status,
          code,
        });
      }
      throw new F402DocumentProxyResponseError(
        `${detail} (unexpected status)`,
        {
          status: response.status,
          code,
        },
      );
    } catch (error) {
      if (error instanceof F402DocumentProxyError) throw error;
      if (timeout.aborted && isTimeoutReason(timeout.reason)) {
        throw new F402DocumentProxyTimeoutError(
          `${label} timed out after ${timeoutMs} ms`,
        );
      }
      if (signal?.aborted) throw signal.reason;
      throw new F402DocumentProxyUnavailableError(
        `${label} failed: document-proxy unreachable at ${baseUrl}`,
        { cause: error instanceof Error ? error.name : "unknown" },
      );
    }
  }

  async function readJson(response: Response, label: string): Promise<unknown> {
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      throw new F402DocumentProxyResponseError(
        `${label}: expected application/json, got ${contentType === "" ? "no content type" : contentType.split(";")[0]}`,
        { status: response.status },
      );
    }
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new F402DocumentProxyResponseError(
        `${label}: malformed JSON body`,
        {
          status: response.status,
        },
      );
    }
  }

  function validate<T>(
    label: string,
    json: unknown,
    parse: (json: unknown) => T,
  ): T {
    try {
      return parse(json);
    } catch (error) {
      throw new F402DocumentProxyResponseError(
        `${label}: response shape rejected (${error instanceof z.ZodError ? error.issues.map((i) => i.path.join(".") || "(root)").join(", ") : "parse failed"})`,
      );
    }
  }

  return Object.freeze({
    config,

    async health(opts: { signal?: AbortSignal } = {}) {
      const result = await send(
        "/health",
        false,
        opts.signal,
        async (response) => {
          const text = (await response.text()).trim();
          if (text !== "OK") {
            throw new F402DocumentProxyResponseError(
              "GET /health: expected plain-text OK",
              { status: response.status },
            );
          }
          return response.status;
        },
      );
      return { ok: true as const, status: result as number };
    },

    async f402Status(opts: { signal?: AbortSignal } = {}) {
      const path = "/api/f402/status";
      const json = await send(path, true, opts.signal, (r) =>
        readJson(r, `GET ${path}`),
      );
      return validate(`GET ${path}`, json, (v) =>
        f402DocumentProxyStatusSchema.parse(v),
      );
    },

    async fetchF402ReadOnly<T = unknown>(
      path: string,
      opts: F402DocumentProxyReadOptions<T> = {},
    ): Promise<T> {
      assertF402ReadOnlyRequest(path, opts.method ?? "GET");
      const label = `GET ${path.split("?")[0]}`;
      const json = await send(path, true, opts.signal, (r) =>
        readJson(r, label),
      );
      return opts.parse === undefined
        ? (json as T)
        : validate(label, json, opts.parse);
    },
  });
}
