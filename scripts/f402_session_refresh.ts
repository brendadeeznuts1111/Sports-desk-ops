#!/usr/bin/env bun
/**
 * @file f402_session_refresh.ts
 * @description Thin runner for `lib/f402_session_refresh.ts`: read the current F402 session file,
 * ask the library whether a refresh is needed, and spawn `bun run session:login --from-keychain
 * --ttl-min 1440` when it is. The TTL is an upper cap: a bearer session's file expiry is the JWT
 * `exp` minus 2 minutes, so `decideRefresh()` tracks the real 21-minute window. Designed to be driven on a short interval by launchd (a user
 * `LaunchAgent` with `StartInterval` is the lightest supervision surface on macOS and does not
 * require a running webview daemon) or by the reporting scheduler as a future shellJob entry.
 *
 * Writes one JSONL line per tick to `scratch/f402-session-refresh.jsonl` (matching the bridge
 * rollup and r2 staleness journals), so one `jq` reads the whole operator cron surface. Never
 * logs a cookie, password, or stderr from the child; only the `error` classifier string and the
 * timing.
 *
 * Exit contract (deliberately distinct from "did we mint"):
 *   0 — no action needed (session was fresh), OR mint succeeded.
 *   1 — runner itself broke (keychain unreadable, Bun.spawn threw).
 *   2 — refresh attempted and the post-read is still missing/stale.
 *
 * Usage:
 *   bun run scripts/f402_session_refresh.ts
 *   bun run scripts/f402_session_refresh.ts --dry-run    # decide, don't spawn
 *   F402_REFRESH_GRACE_MS=600000 bun run scripts/f402_session_refresh.ts
 */

import { readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { dirname, resolve } from "node:path";

import { readF402Session } from "../lib/f402_session.ts";
import {
  writeF402RefreshState,
  type F402RefreshState,
} from "../lib/f402_refresh_state.ts";
import {
  canRenewSession,
  renewF402Session,
  type RenewOutcome,
} from "../lib/f402_session_renew.ts";
import {
  F402_KEYCHAIN_NAMES,
  readSecretCanonicalThenLegacy,
} from "../lib/secrets.ts";
import {
  DEFAULT_MINT_TIMEOUT_MS,
  DEFAULT_REFRESH_GRACE_MS,
  DEFAULT_REFRESH_TTL_MINUTES,
  EXPECTED_TOKEN_WINDOW_MINUTES,
  REFRESH_EXIT,
  TOKEN_WINDOW_TOLERANCE_MINUTES,
  buildMintCommand,
  classifyMintStderr,
  computeRefreshBackoff,
  decideRefresh,
  hasEnvLoginCredentials,
  journalLine,
  tokenWindowFromSession,
  trailingFailedTicks,
  type MintFailureKind,
  type RefreshErrorKind,
  type RefreshFailureTick,
  type RefreshExit,
  type RefreshOutcome,
} from "../lib/f402_session_refresh.ts";

interface RunnerOptions {
  readonly dryRun: boolean;
  readonly graceMs: number;
  readonly ttlMinutes: number;
  readonly mintTimeoutMs: number;
  readonly journalPath: string;
}

function parseArgs(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): RunnerOptions {
  const graceEnv = (env.F402_REFRESH_GRACE_MS ?? "").trim();
  const graceParsed = Number(graceEnv);
  const graceMs =
    graceEnv !== "" && Number.isFinite(graceParsed) && graceParsed > 0
      ? graceParsed
      : DEFAULT_REFRESH_GRACE_MS;
  const ttlEnv = (env.F402_REFRESH_TTL_MIN ?? "").trim();
  const ttlParsed = Number(ttlEnv);
  const ttlMinutes =
    ttlEnv !== "" && Number.isFinite(ttlParsed) && ttlParsed > 0
      ? ttlParsed
      : DEFAULT_REFRESH_TTL_MINUTES;
  const mintTimeoutEnv = (env.F402_MINT_TIMEOUT_MS ?? "").trim();
  const mintTimeoutParsed = Number(mintTimeoutEnv);
  const mintTimeoutMs =
    mintTimeoutEnv !== "" &&
    Number.isFinite(mintTimeoutParsed) &&
    mintTimeoutParsed > 0
      ? mintTimeoutParsed
      : DEFAULT_MINT_TIMEOUT_MS;
  const journalDefault = resolve(
    import.meta.dir,
    "..",
    "scratch",
    "f402-session-refresh.jsonl",
  );
  return {
    dryRun: argv.includes("--dry-run"),
    graceMs,
    ttlMinutes,
    mintTimeoutMs,
    journalPath: (env.F402_REFRESH_JOURNAL ?? "").trim() || journalDefault,
  };
}

/** Signal number or name → name, e.g. 11 → `SIGSEGV`. Bun may report either. */
const SIGNAL_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(osConstants.signals).map(([name, num]) => [num, name]),
);

function signalName(code: number | string | null | undefined): string | null {
  if (code === null || code === undefined) return null;
  if (typeof code === "string") return code;
  return SIGNAL_NAMES.get(code) ?? `SIG${code}`;
}

/**
 * Publish the tick at a per-user path so the daemon's `/health` can see whether auto-mint is
 * actually working, not just that credentials exist. Best-effort: a read-only HOME must not
 * fail the refresh.
 */
async function publishRefreshState(
  tick: Omit<F402RefreshState, "schemaVersion">,
): Promise<void> {
  try {
    await writeF402RefreshState({ schemaVersion: 1, ...tick });
  } catch (error) {
    // Observability only; the journal still records the tick. Say so, because /health would
    // otherwise report "has not reported" — which reads as a dead agent, not an unwritable dir.
    process.stderr.write(
      `[f402-session-refresh] could not publish state: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

/** The tick as the daemon reads it: `ok` is whether the session was healthy at the end. */
function refreshStateFrom(
  outcome: RefreshOutcome,
  consecutiveFailures: number,
  sessionHealthy: boolean,
): Omit<F402RefreshState, "schemaVersion"> {
  return {
    observedAtMs: outcome.observedAtMs,
    ok: sessionHealthy,
    attempted: outcome.attempted,
    reason: outcome.decision.reason,
    error: outcome.error ?? null,
    mintFailure: outcome.mintFailure ?? null,
    exitCode: outcome.exitCode ?? null,
    signal: outcome.signal ?? null,
    consecutiveFailures,
  };
}

/** Spawn `bun run session:login --from-keychain --ttl-min <N>` with `F402_LIVE_LOGIN=1`. */
async function spawnMint(
  ttlMinutes: number,
  timeoutMs: number,
): Promise<{
  readonly ok: boolean;
  readonly error?: RefreshErrorKind;
  readonly durationMs: number;
  readonly failure?: MintFailureKind;
  readonly exitCode?: number;
  readonly signal?: string | null;
}> {
  const startedNs = Bun.nanoseconds();
  const STDERR_CAP = 65_536;
  try {
    const proc = Bun.spawn({
      cmd: buildMintCommand(ttlMinutes, {
        execPath: process.execPath,
        loginScriptPath: resolve(import.meta.dir, "session_login.ts"),
        fromKeychain: !hasEnvLoginCredentials(
          Bun.env as Record<string, string | undefined>,
        ),
      }),
      env: { ...Bun.env, F402_LIVE_LOGIN: "1" },
      // The child's stdout stays discarded: `session:login` prints the cookie-name list and the
      // expiry, and this process must not relay them. stderr is read only to classify the
      // failure into a fixed enum (`classifyMintStderr`); no text is kept or logged.
      stdout: "ignore",
      stderr: "pipe",
      stdin: "ignore",
    });

    // Read stderr ourselves instead of `proc.stderr.text()`: a Chrome helper started by the login
    // can inherit this pipe and outlive the Bun child, so waiting for EOF would never resolve.
    // Cap the buffer, then stop reading shortly after the child exits.
    const reader = proc.stderr.getReader();
    const chunks: Uint8Array[] = [];
    let captured = 0;
    const readTask = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const room = STDERR_CAP - captured;
          if (room <= 0) continue;
          const slice = value.length <= room ? value : value.subarray(0, room);
          chunks.push(slice);
          captured += slice.length;
        }
      } catch {
        // ignore: stderr pipe may close or cancel after child exit; classification continues
      }
    })();

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);
    const exitCode = await proc.exited;
    const signal = signalName(proc.signalCode);
    clearTimeout(timer);

    // Give a real EOF a moment, then drop the reader so an inherited pipe cannot pin the tick.
    await Promise.race([readTask, Bun.sleep(200)]);
    try {
      await reader.cancel();
    } catch {
      // ignore: stderr reader may already be closed
    }
    await readTask;

    const durationMs = Math.round((Bun.nanoseconds() - startedNs) / 1e6);
    if (timedOut) {
      return {
        ok: false,
        error: "mint-timeout",
        durationMs,
        failure: "timeout",
      };
    }
    if (exitCode !== 0) {
      const stderrText = new TextDecoder().decode(
        chunks.length === 1 ? chunks[0] : concatChunks(chunks),
      );
      return {
        ok: false,
        error: "exit-nonzero",
        durationMs,
        failure: classifyMintStderr(stderrText),
        exitCode,
        signal,
      };
    }
    return { ok: true, durationMs };
  } catch (err) {
    const durationMs = Math.round((Bun.nanoseconds() - startedNs) / 1e6);
    // `err` is caught so the classifier stays stable; the message (which could hold a path or
    // argv echo) does not land in the journal.
    void err;
    return { ok: false, error: "spawn-error", durationMs };
  }
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * The agent id the `renewToken` body needs: `F402_AGENT_ID`, else the same keychain entry
 * `session:login --from-keychain` reads. A null result means renewal is skipped and the login
 * fallback runs (which needs the same credentials anyway).
 */
async function resolveRenewAgentId(): Promise<string | null> {
  const envAgent = (Bun.env.F402_AGENT_ID ?? "").trim();
  if (envAgent !== "") return envAgent;
  try {
    const keychainAgent =
      (
        await readSecretCanonicalThenLegacy(F402_KEYCHAIN_NAMES.agentId)
      )?.trim() ?? "";
    return keychainAgent === "" ? null : keychainAgent;
  } catch {
    // ignore: locked or unavailable keychain returns null agentId
    return null;
  }
}

async function appendJournal(path: string, line: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, line, { mode: 0o600 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Newest journal ticks (oldest first); tolerant of missing files and corrupt lines. */
function readJournalTicksTail(path: string, limit = 32): RefreshFailureTick[] {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    // ignore: missing session refresh history log returns empty list
    return [];
  }
  const ticks: RefreshFailureTick[] = [];
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0 && ticks.length < limit; i--) {
    const line = lines[i]?.trim();
    if (line === undefined || line === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      // ignore: skip malformed JSONL line in refresh history log
      continue;
    }
    if (!isRecord(raw) || raw.kind !== "f402-session-refresh") continue;
    ticks.push({
      ok: typeof raw.ok === "boolean" ? raw.ok : null,
      attempted: typeof raw.attempted === "boolean" ? raw.attempted : null,
      observedAtMs:
        typeof raw.observedAtMs === "number" ? raw.observedAtMs : null,
      mintFailure: typeof raw.mintFailure === "string" ? raw.mintFailure : null,
      reason: typeof raw.reason === "string" ? raw.reason : null,
    });
  }
  return ticks.reverse();
}

async function main(): Promise<RefreshExit> {
  const options = parseArgs(
    Bun.argv.slice(2),
    Bun.env as Record<string, string | undefined>,
  );
  const nowMs = Date.now();

  let session: Awaited<ReturnType<typeof readF402Session>> | null = null;
  try {
    session = readF402Session();
  } catch (err) {
    console.warn(
      "[f402_session_refresh] readF402Session threw unexpectedly; treating session as missing:",
      err instanceof Error ? err.message : String(err),
    );
  }

  const decision = decideRefresh(session, nowMs, options.graceMs);

  if (!decision.shouldRefresh) {
    const outcome: RefreshOutcome = {
      observedAtMs: nowMs,
      decision,
      attempted: false,
      ok: true,
      mintDurationMs: 0,
    };
    await appendJournal(options.journalPath, journalLine(outcome));
    await publishRefreshState(refreshStateFrom(outcome, 0, true));
    return REFRESH_EXIT.ok;
  }

  // A failed attempt is a write against the portal. Stop retrying every 5 minutes once the
  // streak lengthens; a `backoff` tick is journalled so the watchdog and doctor can see the pause.
  const tailTicks = readJournalTicksTail(options.journalPath);
  const backoff = computeRefreshBackoff(tailTicks, nowMs);
  // Same number the doctor prints: every trailing failed tick, backoff waits included.
  const priorFailedTicks = trailingFailedTicks(tailTicks);
  if (backoff.skip) {
    const entry = {
      kind: "f402-session-refresh",
      observedAtMs: nowMs,
      reason: "backoff",
      attempted: false,
      ok: false,
      mintDurationMs: 0,
      consecutiveFailures: backoff.failures,
      nextAttemptAtMs: backoff.nextAttemptAtMs,
    };
    await appendJournal(options.journalPath, `${JSON.stringify(entry)}\n`);
    await publishRefreshState({
      observedAtMs: nowMs,
      ok: false,
      attempted: false,
      reason: "backoff",
      error: null,
      mintFailure: null,
      exitCode: null,
      signal: null,
      consecutiveFailures: priorFailedTicks + 1,
    });
    process.stderr.write(
      `[f402-session-refresh] backing off after ${backoff.failures} failed attempt(s); next attempt ${
        backoff.nextAttemptAtMs === null
          ? "unknown"
          : new Date(backoff.nextAttemptAtMs).toISOString()
      }\n`,
    );
    return REFRESH_EXIT.ok;
  }

  if (options.dryRun) {
    const outcome: RefreshOutcome = {
      observedAtMs: nowMs,
      decision,
      attempted: false,
      ok: true,
      mintDurationMs: 0,
    };
    await appendJournal(options.journalPath, journalLine(outcome));
    // A dry run publishes nothing: it is a simulation, and writing it would make /health
    // report a tick the agent never took.
    process.stdout.write(
      `dry-run: would refresh (${decision.reason}); renew-eligible=${canRenewSession(session, nowMs)}; grace=${options.graceMs}ms, ttl=${options.ttlMinutes}min\n`,
    );
    return REFRESH_EXIT.ok;
  }

  // Renewal-first: the browser-free `renewToken` call moves a live bearer forward and avoids
  // spawning Chrome. It is only possible while the current token is still valid; anything else
  // (missing/expired/no bearer/no agent id) falls back to the keychain login exactly as before.
  const renewAgentId = await resolveRenewAgentId();
  let renew: RenewOutcome | null = null;
  let renewError: string | undefined;
  if (renewAgentId !== null && canRenewSession(session, nowMs)) {
    renew = await renewF402Session({
      session,
      nowMs,
      agentID: renewAgentId,
      env: Bun.env,
    });
    if (!renew.ok) renewError = renew.reason;
  } else if (session !== null && canRenewSession(session, nowMs)) {
    renewError = "agent-required";
  }

  const renewed = renew?.ok === true;
  const method: "renew-token" | "login" = renewed ? "renew-token" : "login";
  const mint: {
    readonly ok: boolean;
    readonly error?: RefreshErrorKind;
    readonly durationMs: number;
    readonly failure?: MintFailureKind;
    readonly exitCode?: number;
    readonly signal?: string | null;
  } = renewed
    ? { ok: true, durationMs: 0 }
    : await spawnMint(options.ttlMinutes, options.mintTimeoutMs);

  const postRead = readF402Session();
  const postDecision = decideRefresh(postRead, Date.now(), options.graceMs);
  const postWindow = tokenWindowFromSession(postRead);
  const ok = mint.ok && !postDecision.shouldRefresh;

  let outcome: RefreshOutcome;
  let exit: RefreshExit;

  if (ok) {
    outcome = {
      observedAtMs: nowMs,
      decision,
      attempted: true,
      ok: true,
      mintDurationMs: mint.durationMs,
      method,
      ...(renewError === undefined ? {} : { renewError }),
      ...(postWindow === null ? {} : { tokenWindow: postWindow }),
    };
    exit = REFRESH_EXIT.ok;
  } else {
    const error: RefreshErrorKind = mint.ok
      ? postRead === null
        ? "post-read-missing"
        : "post-read-stale"
      : (mint.error ?? "spawn-error");
    outcome = {
      observedAtMs: nowMs,
      decision,
      attempted: true,
      ok: false,
      mintDurationMs: mint.durationMs,
      method,
      ...(renewError === undefined ? {} : { renewError }),
      ...(mint.failure === undefined ? {} : { mintFailure: mint.failure }),
      ...(mint.exitCode === undefined ? {} : { exitCode: mint.exitCode }),
      ...(mint.signal == null ? {} : { signal: mint.signal }),
      error,
    };
    exit = REFRESH_EXIT.refreshFailed;
  }

  if (
    postWindow !== null &&
    Math.abs(postWindow.windowMinutes - EXPECTED_TOKEN_WINDOW_MINUTES) >
      TOKEN_WINDOW_TOLERANCE_MINUTES
  ) {
    await appendJournal(
      options.journalPath,
      `${JSON.stringify({
        kind: "f402-token-window-alert",
        observedAtMs: nowMs,
        expectedMin: EXPECTED_TOKEN_WINDOW_MINUTES,
        observedMin: postWindow.windowMinutes,
        nbfIso: postWindow.nbfIso,
        expIso: postWindow.expIso,
      })}\n`,
    );
    console.error(
      `[f402-session-refresh] bearer window ${postWindow.windowMinutes} min deviates from expected ${EXPECTED_TOKEN_WINDOW_MINUTES} min (exp ${postWindow.expIso})`,
    );
  }

  await appendJournal(options.journalPath, journalLine(outcome));
  await publishRefreshState(
    refreshStateFrom(
      outcome,
      outcome.ok ? 0 : priorFailedTicks + 1,
      outcome.ok,
    ),
  );
  return exit;
}

if (import.meta.main) {
  try {
    const exitCode = await main();
    process.exit(exitCode);
  } catch {
    // A throw out of main is a runner bug; classify as 1 (runner-error) not 2 (refresh-failed)
    // so an alerter can distinguish "my supervision broke" from "the thing I supervise broke".
    process.exit(REFRESH_EXIT.runnerError);
  }
}
