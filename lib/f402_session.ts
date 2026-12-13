/**
 * @file lib/f402_session.ts
 * @description F402 manager session cache for read-only ingestion.
 *
 * The cookie never leaves the process except into a 0600 cache file; logs may mention cookie
 * names, never values. The login step reuses the evidence-capture WebView flow, and only runs
 * when F402_LIVE_LOGIN=1 (plus credentials) is set.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { decodeF402BearerWindow } from "./f402_jwt.ts";
import { resolveF402Origin } from "./f402_origin.ts";

export interface F402Session {
  /** Raw Cookie header value. Never log this field. */
  readonly cookieHeader: string;
  /** Cookie names only, safe to log. */
  readonly cookieNames: readonly string[];
  /** Portal-issued bearer token, when the login exposes one. Never log. */
  readonly authorizationHeader?: string;
  readonly obtainedAtIso: string;
  readonly expiresAtIso: string;
}

export interface F402SessionFileOptions {
  readonly path?: string;
  readonly ttlMinutes?: number;
  readonly now?: number;
}

/**
 * Fallback lifetime for sessions with no bearer JWT (cookie-only), and an upper cap on a
 * caller-supplied TTL. A session with a bearer derives `expiresAtIso` from the token's `exp`
 * minus {@link F402_DERIVED_EXPIRY_MARGIN_MS}, so the file never claims a lifetime the server
 * does not grant (measured 2026-11-17: 21 minutes). The 24h fallback is kept for the
 * 2026-11-04 manual-login case; it is not an effective expiry for bearer sessions.
 * Override via `F402_SESSION_TTL_MIN`.
 */
const DEFAULT_TTL_MINUTES = 1440;

/** How far before the bearer's `exp` a derived session expiry sits. */
export const F402_DERIVED_EXPIRY_MARGIN_MS = 2 * 60 * 1000;

export function resolveF402SessionPath(
  env: NodeJS.ProcessEnv = Bun.env,
): string {
  const explicit = env["F402_SESSION_FILE"]?.trim();
  if (explicit) return explicit;
  return join(homedir(), ".cache", "sportsdesk", "f402-session.json");
}

/** Session TTL from `F402_SESSION_TTL_MIN` (minutes), falling back to the 24h default. */
export function f402SessionTtlMinutesFromEnv(
  env: NodeJS.ProcessEnv = Bun.env,
): number {
  const raw = Number(env["F402_SESSION_TTL_MIN"] ?? DEFAULT_TTL_MINUTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TTL_MINUTES;
}

function isExpired(session: F402Session, now: number): boolean {
  const expiresAt = Date.parse(session.expiresAtIso);
  return !Number.isFinite(expiresAt) || expiresAt <= now;
}

function modeIsPrivate(path: string): boolean {
  if (process.platform === "win32") return true;
  try {
    return (statSync(path).mode & 0o077) === 0;
  } catch {
    // ignore: missing or unstatable session file fails closed to insecure permissions
    return false;
  }
}

const AUTHORIZATION_HEADER = /^Bearer\s+\S+$/;

/**
 * Validates one parsed session object. JSON has no typed schema, so this is the boundary: any
 * shape a fresh login could not produce is rejected instead of being repaired into a half-session.
 */
function parseF402SessionValue(
  value: unknown,
  now: number,
): F402Session | null {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return null;
  const record = value as Record<string, unknown>;
  const cookieHeader = record["cookieHeader"];
  if (typeof cookieHeader !== "string") return null;
  const hasCookieHeader = cookieHeader.trim() !== "";
  if (
    hasCookieHeader &&
    (!cookieHeader.includes("=") ||
      // A cookie header is one header line; CR/LF here would be header injection.
      /[\r\n\0]/.test(cookieHeader))
  ) {
    return null;
  }

  const authorizationHeader = record["authorizationHeader"];
  let authorization: string | undefined;
  if (authorizationHeader !== undefined) {
    if (typeof authorizationHeader !== "string") return null;
    // Same one-header-line rule as the cookie header, before the shape check.
    if (/[\r\n\0]/.test(authorizationHeader)) return null;
    if (!AUTHORIZATION_HEADER.test(authorizationHeader)) return null;
    authorization = authorizationHeader;
  }

  // A portal that authenticates with a bearer in storage mints no cookies; one credential is
  // enough, as long as it is the one the transport will send.
  if (!hasCookieHeader && authorization === undefined) return null;

  const session: F402Session = {
    cookieHeader,
    cookieNames: Array.isArray(record["cookieNames"])
      ? record["cookieNames"].filter(
          (name): name is string => typeof name === "string",
        )
      : [],
    ...(authorization === undefined
      ? {}
      : { authorizationHeader: authorization }),
    obtainedAtIso:
      typeof record["obtainedAtIso"] === "string"
        ? record["obtainedAtIso"]
        : "",
    expiresAtIso:
      typeof record["expiresAtIso"] === "string" ? record["expiresAtIso"] : "",
  };
  return isExpired(session, now) ? null : session;
}

/** Reads a cached session; returns null when missing, expired, malformed, or group/world-readable. */
export function readF402Session(
  options?: F402SessionFileOptions,
): F402Session | null {
  const path = options?.path ?? resolveF402SessionPath();
  if (!existsSync(path) || !modeIsPrivate(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // ignore: missing or unreadable session file returns null
    return null;
  }
  return parseF402SessionValue(parsed, options?.now ?? Date.now());
}

/**
 * Writes the session with directory 0700 and file 0600, atomically: a same-directory `.tmp` is
 * written at 0600 and renamed over the target, so a reader never observes a partial JSON file.
 */
export function writeF402Session(
  session: F402Session,
  options?: F402SessionFileOptions,
): string {
  const path = options?.path ?? resolveF402SessionPath();
  const directory = dirname(path);
  const directoryExisted = existsSync(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!directoryExisted) chmodSync(directory, 0o700);
  const temp = `${path}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(session, null, 2)}\n`, {
      mode: 0o600,
    });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // ignore: temp file cleanup must not mask original atomic write failure
    }
    throw error;
  }
  return path;
}

/** Builds a session from an in-memory auth result; the raw cookie is not logged. */
export function sessionFromAuth(
  auth: {
    readonly cookieHeader: string;
    readonly cookieNames: readonly string[];
    readonly authorizationHeader?: string;
  },
  options?: { readonly ttlMinutes?: number; readonly now?: number },
): F402Session {
  const now = options?.now ?? Date.now();
  const ttlExpiresAtMs =
    now + (options?.ttlMinutes ?? DEFAULT_TTL_MINUTES) * 60_000;
  const tokenWindow = decodeF402BearerWindow(auth.authorizationHeader);
  const expiresAtMs =
    tokenWindow === null
      ? ttlExpiresAtMs
      : Math.min(
          ttlExpiresAtMs,
          tokenWindow.expMs - F402_DERIVED_EXPIRY_MARGIN_MS,
        );
  return {
    cookieHeader: auth.cookieHeader,
    cookieNames: auth.cookieNames,
    ...(auth.authorizationHeader === undefined
      ? {}
      : { authorizationHeader: auth.authorizationHeader }),
    obtainedAtIso: new Date(now).toISOString(),
    expiresAtIso: new Date(expiresAtMs).toISOString(),
  };
}

export interface RefreshF402SessionOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Login timeout for the WebView flow; unrelated to the session TTL. */
  readonly timeoutMs?: number;
  /** Session TTL in minutes; defaults to `F402_SESSION_TTL_MIN` then 1440 (24h; see `DEFAULT_TTL_MINUTES` above). */
  readonly ttlMinutes?: number;
}

/**
 * Logs in through the evidence-capture WebView. Requires F402_LIVE_LOGIN=1 and credentials;
 * returns a TTL-bounded session. The caller owns persistence.
 */
export async function refreshF402Session(
  options?: RefreshF402SessionOptions,
): Promise<F402Session> {
  const env = options?.env ?? Bun.env;
  if (env["F402_LIVE_LOGIN"]?.trim() !== "1") {
    throw new Error(
      "F402 live login disabled (set F402_LIVE_LOGIN=1 to allow one WebView login)",
    );
  }
  // Never default to a plausible host: a session minted for one origin and
  // used against the other 403s every poll (2026-12-13).
  const baseUrl = resolveF402Origin(env);
  const { authenticateWithWebView } =
    await import("../scripts/evidence_capture.ts");
  const { resolveLoginConfig } = await import("../scripts/capture/ops.ts");
  const auth = await authenticateWithWebView({
    env,
    baseUrl,
    login: resolveLoginConfig(env, baseUrl),
    timeoutMs: options?.timeoutMs ?? 60_000,
  });
  try {
    return sessionFromAuth(auth, {
      ttlMinutes: options?.ttlMinutes ?? f402SessionTtlMinutesFromEnv(env),
    });
  } finally {
    await auth.close();
  }
}

export interface EnsureF402SessionOptions extends RefreshF402SessionOptions {
  /**
   * When true, sets `F402_LIVE_LOGIN=1` for this refresh only (trusted automation callers).
   * Interactive CLIs still require the operator to set the env var explicitly.
   */
  readonly allowLiveLogin?: boolean;
  readonly now?: number;
}

/**
 * Read-through: return when a valid session file exists; otherwise mint once and persist.
 * Used by bridge rollup cron before bridge3a/bridge3b spawn.
 */
export async function ensureF402Session(
  options: EnsureF402SessionOptions = {},
): Promise<void> {
  const env = options.env ?? Bun.env;
  const now = options.now ?? Date.now();
  const existing = readF402Session({ now });
  if (existing !== null) return;

  const allow =
    options.allowLiveLogin === true || env["F402_LIVE_LOGIN"]?.trim() === "1";
  if (!allow) {
    throw new Error(
      "F402 session expired or missing and F402_LIVE_LOGIN=1 is not set. " +
        "Cron may pass allowLiveLogin; operators: F402_LIVE_LOGIN=1 bun run session:login --from-keychain",
    );
  }

  const refreshEnv: NodeJS.ProcessEnv = { ...env, F402_LIVE_LOGIN: "1" };
  const session = await refreshF402Session({ ...options, env: refreshEnv });
  writeF402Session(session, { now });
}

const EXPIRY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/**
 * Local-time rendering of an ISO instant with zone abbreviation
 * (`2026-12-10 01:14:05 CST`). Unparseable input falls back to the raw
 * string so a corrupt expiry is visible rather than silently blanked.
 */
function formatExpiryLocal(expiresAtIso: string): string {
  const ms = Date.parse(expiresAtIso);
  if (!Number.isFinite(ms)) return expiresAtIso;
  const date = new Date(ms);
  const zone =
    new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
      .formatToParts(date)
      .find((p) => p.type === "timeZoneName")?.value ?? "";
  return `${EXPIRY_FORMAT.format(date).replace(", ", " ")} ${zone}`.trim();
}

/** One-line, secret-free description for logs. Expiry renders in local time
 * with its zone abbreviation — never the raw UTC ISO bare, which reads as
 * local time shifted by the UTC offset. */
export function describeF402Session(session: F402Session | null): string {
  if (session === null) return "no cached session";
  return `session cookies=[${session.cookieNames.join(",")}] expires=${formatExpiryLocal(session.expiresAtIso)}`;
}
