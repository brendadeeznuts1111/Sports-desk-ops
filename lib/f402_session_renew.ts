/**
 * @file lib/f402_session_renew.ts
 * @description Browser-free renewal of the cached F402 bearer via
 * `POST /cloud/api/System/renewToken` — the call the portal itself makes every five minutes
 * (`client/auth/auth.js` `refreshNow`, `CONFIG.REFRESH_MS`, and the manager JS refresh loop).
 *
 * Wire (recorded in `lib/f402_probe.ts` as the `renewToken` operation, and in the portal's refresh
 * loop): form body `operation=renewToken` plus `agentID`/`agentOwner` (the portal's jQuery
 * prefilter appends both to every `/cloud/api` call for an agent session); the request carries the
 * current session's `Cookie` and `Authorization: Bearer …`; the response is `{ code: "<fresh JWT>" }`
 * and the portal stores `code` as the next bearer. A 401 means the session is gone.
 *
 * Renewal only slides a live window forward. It cannot revive a missing or expired token — that
 * still needs `session:login` — so this module reports `expired` / `missing-session` instead of
 * attempting the POST.
 *
 * The call deliberately builds its transport with `remintOn401: false`: the transport's default
 * 401 path opens a WebView, which is exactly what this module exists to avoid. Neither the cookie
 * nor the token is ever logged or returned; only the new expiry and the bearer's window are.
 */
import { decodeF402BearerWindow } from "./f402_jwt.ts";
import { PROBE_HOST } from "./f402_hierarchy_config.ts";
import { createF402ReplayTransport } from "./f402_replay_transport.ts";
import {
  readF402Session,
  resolveF402SessionPath,
  sessionFromAuth,
  writeF402Session,
  type F402Session,
} from "./f402_session.ts";

export const RENEW_TOKEN_PATH = "/cloud/api/System/renewToken" as const;
export const RENEW_TOKEN_OPERATION = "renewToken" as const;

export type RenewFailureReason =
  | "missing-session"
  | "no-bearer"
  | "expired"
  | "agent-required"
  | "http-error"
  | "invalid-response"
  | "invalid-token";

export type RenewOutcome =
  | {
      readonly ok: true;
      /** Derived expiry written to the session file (`JWT exp - 2 min`). */
      readonly expiresAtIso: string;
      /** The fresh bearer's `exp - nbf` window in minutes. */
      readonly windowMinutes: number;
      readonly status: number;
    }
  | {
      readonly ok: false;
      readonly reason: RenewFailureReason;
      /** Present for `http-error`. */
      readonly status?: number;
    };

export interface RenewF402SessionOptions {
  /** Snapshot to renew; defaults to reading the configured session file. */
  readonly session?: F402Session | null;
  readonly readSession?: () => F402Session | null;
  readonly writeSession?: (session: F402Session) => string;
  readonly nowMs?: number;
  /** Agent id for the body (same value the portal prefilter adds). Required. */
  readonly agentID: string;
  readonly agentOwner?: string;
  readonly baseUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly ttlMinutes?: number;
  /** Test seam: replace the Bun FetchSession wire call. */
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

/** Cheap preflight for callers that want to skip a doomed renew attempt. */
export function canRenewSession(
  session: F402Session | null,
  nowMs: number,
): boolean {
  if (session === null) return false;
  if ((session.authorizationHeader ?? "").trim() === "") return false;
  const expiresAtMs = Date.parse(session.expiresAtIso);
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

/** The portal's parameter order: `operation` first, then the prefilter's agent fields. */
export function buildRenewTokenFormBody(
  agentID: string,
  agentOwner: string,
): string {
  const params = new URLSearchParams();
  params.set("operation", RENEW_TOKEN_OPERATION);
  params.set("agentID", agentID.trim());
  params.set("agentOwner", agentOwner.trim());
  return params.toString();
}

/** `{ code: "<jwt>" }` → the JWT, or null when the envelope or value is unusable. */
export function parseRenewTokenCode(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const code = (raw as Record<string, unknown>).code;
  if (typeof code !== "string") return null;
  const trimmed = code.trim();
  if (trimmed === "" || trimmed.length > 8192) return null;
  if (/[\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}

async function classifyFailureForSession(
  session: F402Session | null,
  nowMs: number,
  agentID: string,
): Promise<RenewFailureReason | null> {
  if (session === null) return "missing-session";
  const expiresAtMs = Date.parse(session.expiresAtIso);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return "expired";
  if ((session.authorizationHeader ?? "").trim() === "") return "no-bearer";
  if (agentID.trim() === "") return "agent-required";
  return null;
}

/**
 * Renew the session's bearer and (unless a `writeSession` seam is supplied) persist the rotated
 * session file — same cookies, new bearer, expiry derived from the fresh JWT.
 */
export async function renewF402Session(
  options: RenewF402SessionOptions,
): Promise<RenewOutcome> {
  const env = options.env ?? Bun.env;
  const nowMs = options.nowMs ?? Date.now();
  const readSession = options.readSession ?? readF402Session;
  const session =
    options.session === undefined ? readSession() : options.session;

  const preflight = await classifyFailureForSession(
    session,
    nowMs,
    options.agentID,
  );
  if (preflight !== null) return { ok: false, reason: preflight };
  if (session === null) return { ok: false, reason: "missing-session" };

  const agentID = options.agentID.trim();
  const agentOwner = (options.agentOwner ?? agentID).trim() || agentID;
  const baseUrl = (options.baseUrl ?? PROBE_HOST).replace(/\/$/, "");

  const transport = await createF402ReplayTransport({
    env,
    readSession: () => session,
    remintOn401: false,
    ...(options.fetchImpl === undefined
      ? {}
      : { fetchImpl: options.fetchImpl }),
  });

  try {
    const response = await transport.fetch(`${baseUrl}${RENEW_TOKEN_PATH}`, {
      method: "POST",
      headers: {
        accept: "application/json, text/plain, */*",
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
      },
      body: buildRenewTokenFormBody(agentID, agentOwner),
      redirect: "manual",
    });
    const text = await response.text();
    if (!response.ok) {
      return { ok: false, reason: "http-error", status: response.status };
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { ok: false, reason: "invalid-response" };
    }
    const code = parseRenewTokenCode(raw);
    if (code === null) return { ok: false, reason: "invalid-response" };

    const authorizationHeader = `Bearer ${code}`;
    const window = decodeF402BearerWindow(authorizationHeader);
    if (window === null || window.expMs <= nowMs) {
      return { ok: false, reason: "invalid-token" };
    }

    const next = sessionFromAuth(
      {
        cookieHeader: session.cookieHeader,
        cookieNames: session.cookieNames,
        authorizationHeader,
      },
      {
        now: nowMs,
        ...(options.ttlMinutes === undefined
          ? {}
          : { ttlMinutes: options.ttlMinutes }),
      },
    );

    if (options.writeSession !== undefined) {
      options.writeSession(next);
    } else {
      writeF402Session(next, { path: resolveF402SessionPath(env) });
    }

    return {
      ok: true,
      expiresAtIso: next.expiresAtIso,
      windowMinutes: window.windowMinutes,
      status: response.status,
    };
  } finally {
    await transport.close();
  }
}
