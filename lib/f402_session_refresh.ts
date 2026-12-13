/**
 * @file f402_session_refresh.ts
 * @description Decide whether the cached F402 session file needs re-minting, and (via the runner)
 * spawn `session:login --from-keychain` when it does. A bearer session's `expiresAtIso` is the
 * server JWT's `exp` minus a small margin (see `sessionFromAuth`), so this decision tracks the
 * real 21-minute window; cookie-only sessions fall back to the client TTL. The runner exists
 * because of 2026-11-04 (session minted 06:03 UTC, expired 06:33 UTC, every bridge rollup after
 * that failed for 14+ hours — see `scratch/bridge-rollup-cron.jsonl`).
 *
 * The decision logic lives here, in a pure function that takes a session + now + grace and
 * returns a `RefreshDecision`. The runner (`scripts/f402_session_refresh.ts`) drives it on a
 * schedule (launchd, Bun.cron, or a future `sched_f402_session_refresh` entry in the reporting
 * scheduler) so the "what to do" can be unit-tested without I/O.
 *
 * Nothing in this module reads, writes, or logs a cookie value, the session header, or the
 * password. It only sees the session's `expiresAtIso` timestamp and derived metadata.
 */

import { decodeF402BearerWindow, type F402TokenWindow } from "./f402_jwt.ts";
import type { F402Session } from "./f402_session.ts";

/** How close to expiry triggers a refresh. 5 min default; about a quarter of the 21-min window. */
export const DEFAULT_REFRESH_GRACE_MS = 5 * 60 * 1000;

/**
 * Upper bound on one `session:login` child. A credential login drives a real browser and normally
 * finishes in tens of seconds; the cap only exists so a wedged browser cannot pin the agent
 * forever. A chrome helper can also inherit the child's stderr pipe and outlive it, so the runner
 * must not wait for pipe EOF either way.
 */
export const DEFAULT_MINT_TIMEOUT_MS = 180_000;

/**
 * Client-side TTL cap passed to the mint. For a bearer session the file expiry is derived from
 * the JWT `exp` (see `sessionFromAuth`), so this value only bounds cookie-only sessions and a
 * deliberately shorter caller TTL. The 21-minute window is observational, not an input.
 */
export const DEFAULT_REFRESH_TTL_MINUTES = 1440;

export type RefreshReason =
  "missing" | "unparseable-expiry" | "expired" | "expiring-soon" | "fresh";

export interface RefreshDecision {
  /** True when the runner should re-mint. */
  readonly shouldRefresh: boolean;
  /** Why the decision was made; always safe to log. */
  readonly reason: RefreshReason;
  /** Milliseconds until the current session expires, or null when unknown. */
  readonly msUntilExpiry: number | null;
}

/**
 * Pure decision: should we refresh?
 *
 *   null            → missing; refresh.
 *   expiry unparseable → unparseable-expiry; refresh (treat as a broken file).
 *   expiry <= now   → expired; refresh.
 *   expiry < now + grace → expiring-soon; refresh.
 *   expiry > now + grace → fresh; no action.
 */
export function decideRefresh(
  session: F402Session | null,
  nowMs: number,
  graceMs: number = DEFAULT_REFRESH_GRACE_MS,
): RefreshDecision {
  if (session === null) {
    return { shouldRefresh: true, reason: "missing", msUntilExpiry: null };
  }
  const expiresAtMs = Date.parse(session.expiresAtIso);
  if (!Number.isFinite(expiresAtMs)) {
    return {
      shouldRefresh: true,
      reason: "unparseable-expiry",
      msUntilExpiry: null,
    };
  }
  const msUntilExpiry = expiresAtMs - nowMs;
  if (msUntilExpiry <= 0) {
    return { shouldRefresh: true, reason: "expired", msUntilExpiry };
  }
  if (msUntilExpiry < graceMs) {
    return { shouldRefresh: true, reason: "expiring-soon", msUntilExpiry };
  }
  return { shouldRefresh: false, reason: "fresh", msUntilExpiry };
}

/** What the runner did on one tick. The shape every journal/log entry takes. */
export interface RefreshOutcome {
  readonly observedAtMs: number;
  readonly decision: RefreshDecision;
  /** True when a mint was attempted (shouldRefresh && the runner invoked the login). */
  readonly attempted: boolean;
  /** True when the mint succeeded (child exit 0 and the new session file is readable). */
  readonly ok: boolean;
  /**
   * Short error reason when attempted && !ok. Never includes stderr, the password, or the cookie:
   * only the exit code and a stable classifier string ("exit-nonzero", "post-read-missing",
   * "post-read-stale", "spawn-error").
   */
  readonly error?: string;
  /** Duration of the mint attempt in ms; 0 when no mint was attempted. */
  readonly mintDurationMs: number;
  /**
   * Bearer window read back after a successful mint. Absent when no mint ran or the token is
   * opaque. Never contains the token itself.
   */
  readonly tokenWindow?: TokenWindow;
  /**
   * Which mechanism moved the window: `renew-token` (browser-free `renewToken`) or `login`
   * (the `session:login --from-keychain` child). Absent on no-op ticks.
   */
  readonly method?: "renew-token" | "login";
  /**
   * Classifier for a failed `renewToken` attempt before falling back to a login, e.g.
   * `http-error`, `expired`, `invalid-token`. Never includes the response body or token.
   */
  readonly renewError?: string;
  /**
   * Why the login child failed, when it did: a {@link MintFailureKind} derived from its stderr.
   * The stderr text itself is never kept.
   */
  readonly mintFailure?: MintFailureKind;
  /** Exit status of the login child, when it exited rather than being killed. */
  readonly exitCode?: number;
  /** Signal that killed the login child, e.g. `SIGSEGV`; null when it exited normally. */
  readonly signal?: string | null;
}

export type RefreshErrorKind =
  | "exit-nonzero"
  | "mint-timeout"
  | "post-read-missing"
  | "post-read-stale"
  | "spawn-error";

/**
 * Why the `session:login` child failed, reduced to a fixed vocabulary. The child's stderr is
 * read for classification only: no text is logged, journalled, or returned, and the classifier
 * cannot echo input. This exists because `error: "exit-nonzero"` alone could not tell a missing
 * browser from a rejected credential (observed 2026-11-28: every 5-minute tick failed for 40+
 * minutes with no diagnosis).
 */
export type MintFailureKind =
  | "credentials-unavailable"
  | "chrome-unavailable"
  | "navigation-failed"
  | "auth-rejected"
  | "redirected-to-login"
  | "login-incomplete"
  | "cookies-unscoped"
  | "timeout"
  | "unknown";

const MINT_FAILURE_PATTERNS: ReadonlyArray<readonly [MintFailureKind, RegExp]> =
  [
    ["timeout", /\btime(?:d)?\s*out\b|\btimeout\b|ETIMEDOUT/i],
    [
      "auth-rejected",
      /cloudflare|cf_clearance|just a moment|attention required|\b40[13]\b|unauthori[sz]ed|forbidden/i,
    ],
    ["redirected-to-login", /redirectlogin|session (?:has )?expired/i],
    [
      "credentials-unavailable",
      /keychain|not found in keychain|1password|parseToken|DecodeSACredentials|OP_SERVICE_ACCOUNT_TOKEN/i,
    ],
    [
      "chrome-unavailable",
      /chrome(?: process)? closed the pipe|chrome.*not (?:found|available)|no such file.*chrome|webview|headless chrome/i,
    ],
    // `authenticateWithWebView` submits the form up to three times and gives up with this
    // message when the password field is still on the page. It names no HTTP status, so it
    // used to classify as `unknown` — the one outcome that says nothing.
    [
      "login-incomplete",
      /login did not complete|password field is still present/i,
    ],
    // The login submitted but the resulting jar is scoped to another host: a stale
    // `F402_BASE_URL`, or a portal that moved domains.
    ["cookies-unscoped", /no session cookies were scoped|cookie domains seen/i],
    // Last: the login child's stderr now carries Chrome's own output (`stderr: "inherit"`), and
    // a routine `net::ERR_*` from a blocked subresource must not outrank the login's message.
    ["navigation-failed", /navigation to .* failed|net::ERR|ERR_[A-Z]{2,}/],
  ];

/** Classify a failed login child's stderr into {@link MintFailureKind}; never echoes the text. */
export function classifyMintStderr(stderr: string): MintFailureKind {
  if (stderr.trim() === "") return "unknown";
  for (const [kind, pattern] of MINT_FAILURE_PATTERNS) {
    if (pattern.test(stderr)) return kind;
  }
  return "unknown";
}

/**
 * Observed F402 bearer window (`exp - nbf`), measured 2026-11-17: 21 minutes. This is an
 * observability threshold for the alert below, not the expiry input: `sessionFromAuth` derives
 * `expiresAtIso` from the token's own `exp`.
 */
export const EXPECTED_TOKEN_WINDOW_MINUTES = 21;

/** Deviation beyond this many minutes appends a `f402-token-window-alert` journal line. */
export const TOKEN_WINDOW_TOLERANCE_MINUTES = 2;

/** Bearer validity window, decoded without exposing the token. */
export type TokenWindow = F402TokenWindow;

/**
 * Decode the bearer JWT's `nbf`/`exp` claims. Returns null for an opaque token, a missing header,
 * or an unparseable payload — never throws, and never returns the token.
 */
export function tokenWindowFromSession(
  session: F402Session | null,
): TokenWindow | null {
  if (session === null) return null;
  return decodeF402BearerWindow(session.authorizationHeader);
}

/** Build a stable JSONL line for the runner's journal. No cookie, password, or stderr leaks. */
/** Cooldown after N consecutive failed refresh attempts; index = streak length - 1. */
export const REFRESH_BACKOFF_SCHEDULE_MS: readonly number[] = [
  0, // 1st failure: the next 5-minute tick retries normally
  30 * 60_000, // 2nd
  60 * 60_000, // 3rd
  2 * 60 * 60_000, // 4th
  6 * 60 * 60_000, // 5th and beyond: cap
];

export interface RefreshFailureTick {
  readonly ok: boolean | null;
  readonly attempted?: boolean | null;
  readonly observedAtMs: number | null;
  readonly mintFailure?: string | null;
  /** The tick's decision reason, such as `fresh` or `expiring-soon`. */
  readonly reason?: string | null;
}

/**
 * Trailing ticks with `ok === false`, counting backwards until a tick that is not a failure.
 * Unlike {@link computeRefreshBackoff}, this counts backoff ticks too, so it is the same number
 * the doctor prints. Use it for reporting; use `computeRefreshBackoff` for the schedule.
 */
export function trailingFailedTicks(
  ticks: readonly RefreshFailureTick[],
): number {
  let count = 0;
  for (let i = ticks.length - 1; i >= 0; i--) {
    if (ticks[i]?.ok !== false) break;
    count += 1;
  }
  return count;
}

export interface RefreshBackoffState {
  /** Trailing failed attempts (successful attempts reset the streak; no-op ticks are skipped). */
  readonly failures: number;
  readonly skip: boolean;
  readonly lastFailureAtMs: number | null;
  readonly nextAttemptAtMs: number | null;
}

/**
 * Trailing failed attempts → cooldown. A failed attempt at the portal is a write attempt; after
 * 2026-11-28's IP rate-limit (a session expiry retried a browser login every 5 minutes for ~50
 * minutes) the runner must not treat 5 minutes as a safe retry interval forever.
 *
 * A successful attempt, or any tick that reports the session healthy, ends the streak — a
 * session can recover without this runner (a manual login, another process's renewal), and a
 * stale streak must not block the next refresh. A `backoff` wait (`attempted:false, ok:false`)
 * neither extends nor resets it. An `auth-rejected` failure (401/403 or a Cloudflare challenge)
 * jumps to the 30-minute rung immediately: the portal said no, so retrying promptly is the
 * behaviour that earned the ban.
 */
export function computeRefreshBackoff(
  ticks: readonly RefreshFailureTick[],
  nowMs: number,
): RefreshBackoffState {
  let consecutive = 0;
  let lastFailureAtMs: number | null = null;
  let rejected = false;
  for (let i = ticks.length - 1; i >= 0; i--) {
    const tick = ticks[i];
    if (tick === undefined) continue;
    if (tick.ok === true) {
      // A successful attempt ends the run, and so does a `fresh` tick: the session can recover
      // without this runner, and a stale streak must not block the next refresh (measured
      // 2026-12-07: four `fresh` ticks after an external recovery, then a 4-failure streak from
      // 25 minutes earlier skipped the renewal and the session expired at 04:33).
      if (tick.attempted === true || tick.reason === "fresh") break;
      // A `--dry-run` tick also reports ok:true without attempting. It is a simulation and must
      // not clear a real cooldown.
      continue;
    }
    // A backoff wait carries no information either way.
    if (tick.attempted === false) continue;
    if (tick.ok !== false) break;
    consecutive++;
    lastFailureAtMs ??= tick.observedAtMs;
    if (tick.mintFailure === "auth-rejected") rejected = true;
  }
  if (consecutive === 0) {
    return {
      failures: 0,
      skip: false,
      lastFailureAtMs: null,
      nextAttemptAtMs: null,
    };
  }
  const rung = Math.min(consecutive, REFRESH_BACKOFF_SCHEDULE_MS.length);
  let cooldown = REFRESH_BACKOFF_SCHEDULE_MS[rung - 1] ?? 0;
  if (rejected)
    cooldown = Math.max(cooldown, REFRESH_BACKOFF_SCHEDULE_MS[1] ?? 0);
  const nextAttemptAtMs =
    lastFailureAtMs === null ? null : lastFailureAtMs + cooldown;
  return {
    failures: consecutive,
    skip: nextAttemptAtMs !== null && nowMs < nextAttemptAtMs,
    lastFailureAtMs,
    nextAttemptAtMs,
  };
}

export function journalLine(outcome: RefreshOutcome): string {
  const payload = {
    kind: "f402-session-refresh",
    observedAtMs: outcome.observedAtMs,
    reason: outcome.decision.reason,
    msUntilExpiry: outcome.decision.msUntilExpiry,
    attempted: outcome.attempted,
    ok: outcome.ok,
    mintDurationMs: outcome.mintDurationMs,
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
    ...(outcome.method === undefined ? {} : { method: outcome.method }),
    ...(outcome.renewError === undefined
      ? {}
      : { renewError: outcome.renewError }),
    ...(outcome.mintFailure === undefined
      ? {}
      : { mintFailure: outcome.mintFailure }),
    ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
    ...(outcome.signal == null ? {} : { signal: outcome.signal }),
    ...(outcome.tokenWindow === undefined
      ? {}
      : {
          tokenNbfIso: outcome.tokenWindow.nbfIso,
          tokenExpIso: outcome.tokenWindow.expIso,
          tokenWindowMin: outcome.tokenWindow.windowMinutes,
        }),
  } as const;
  return `${JSON.stringify(payload)}\n`;
}

/** Exit-code vocabulary for the runner (symmetric with `lib/r2_staleness.ts`). */
export const REFRESH_EXIT = {
  /** No action needed, or mint succeeded. */
  ok: 0,
  /** Runner itself broke (keychain unreadable, spawn failed). */
  runnerError: 1,
  /** Refresh attempted and failed (spawn returned non-zero, or post-read still bad). */
  refreshFailed: 2,
} as const;
export type RefreshExit = (typeof REFRESH_EXIT)[keyof typeof REFRESH_EXIT];

export interface BuildMintCommandOptions {
  readonly execPath?: string;
  readonly loginScriptPath?: string;
  /**
   * Pass `--from-keychain` for pre-`op run` installs without env credentials (default `true`).
   * Pass `false` when `op run` / parent env already supplies `F402_AGENT_ID` + `F402_PASSWORD`
   * so argv honestly reflects the credential source.
   */
  readonly fromKeychain?: boolean;
}

/** True when `F402_AGENT_ID` and `F402_PASSWORD` are both non-blank in the environment. */
export function hasEnvLoginCredentials(
  env: Record<string, string | undefined>,
): boolean {
  return (
    (env.F402_AGENT_ID ?? "").trim() !== "" &&
    (env.F402_PASSWORD ?? "").trim() !== ""
  );
}

/**
 * Build the child argv that re-mints the F402 session file.
 *
 * Uses `execPath` (`process.execPath` in the runner) instead of bare `"bun"` so minimal launchd
 * `PATH` environments never fail with ENOENT, passes `--no-orphans` + `--no-env-file` BEFORE `run`
 * (Bun does not inherit `--no-env-file` across `Bun.spawn`, and repo `.env` is a 1Password FIFO
 * that hangs when Desktop is locked), and invokes `scripts/session_login.ts` directly rather than
 * the `package.json` `"session:login"` script (which would spawn a second bare `bun` without
 * `--no-env-file`).
 */
export function buildMintCommand(
  ttlMinutes: number,
  options?: BuildMintCommandOptions,
): string[] {
  const execPath = options?.execPath ?? process.execPath;
  const loginScriptPath =
    options?.loginScriptPath ?? "scripts/session_login.ts";
  const fromKeychain = options?.fromKeychain ?? true;
  return [
    execPath,
    "--no-orphans",
    "--no-env-file",
    "run",
    loginScriptPath,
    ...(fromKeychain ? ["--from-keychain"] : []),
    "--ttl-min",
    String(ttlMinutes),
  ];
}
