/**
 * @file f402_refresh_state.ts
 * @description The refresher's last tick, published at a fixed per-user path.
 *
 * The refresh journal lives inside whichever checkout runs the launchd job, so a
 * process that did not spawn it — the daemon's `/health`, the doctor, an operator —
 * cannot reliably find it. This file is per-user instead, and carries only the
 * stable vocabulary (`mintFailure`, `exitCode`, `signal`) that is already safe to
 * log: never a cookie, password, or child stderr.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const F402_REFRESH_STATE_SCHEMA_VERSION = 1;

/**
 * How long a published tick stays evidence. Matches `DEFAULT_JOURNAL_STALE_MINUTES` (12) in
 * `lib/f402_session_doctor.ts`: the doctor and `/health` must agree about when the refresher has
 * gone silent, or one of them says "queued" while the other says "dead".
 */
export const F402_REFRESH_STATE_MAX_AGE_MS = 12 * 60_000;

export interface F402RefreshState {
  readonly schemaVersion: typeof F402_REFRESH_STATE_SCHEMA_VERSION;
  readonly observedAtMs: number;
  /** Whether the session was healthy at the end of the tick. */
  readonly ok: boolean;
  /** Whether this tick actually spawned a login (false for fresh, backoff, dry-run). */
  readonly attempted: boolean;
  /** Why the tick decided what it did: `fresh`, `expiring-soon`, `missing`, `backoff`, … */
  readonly reason: string | null;
  readonly error: string | null;
  readonly mintFailure: string | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** Consecutive failed ticks at the time of writing; 0 after a success. */
  readonly consecutiveFailures: number;
}

export function resolveF402RefreshStatePath(
  env: NodeJS.ProcessEnv = Bun.env,
): string {
  const explicit = env["F402_REFRESH_STATE"]?.trim();
  if (explicit) return explicit;
  const base =
    env["XDG_STATE_HOME"]?.trim() || join(homedir(), ".local", "state");
  return join(base, "sportsdesk", "f402-session-refresh.state.json");
}

export async function writeF402RefreshState(
  state: F402RefreshState,
  path: string = resolveF402RefreshStatePath(),
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Bun.nanoseconds()}`;
  await Bun.write(tmp, `${JSON.stringify(state)}\n`);
  await rename(tmp, path);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Read the published state. Returns null when the file is absent, unreadable, or
 * written by a schema this version does not know — callers must treat null as
 * "no evidence", never as "healthy".
 */
export function readF402RefreshState(
  path: string = resolveF402RefreshStatePath(),
): F402RefreshState | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // ignore: unreadable/malformed state file is "no evidence" (see doc comment above)
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const record = raw as Record<string, unknown>;
  if (record["schemaVersion"] !== F402_REFRESH_STATE_SCHEMA_VERSION)
    return null;
  const observedAtMs = optionalNumber(record["observedAtMs"]);
  const consecutiveFailures = optionalNumber(record["consecutiveFailures"]);
  if (observedAtMs === null || consecutiveFailures === null) return null;
  return {
    schemaVersion: F402_REFRESH_STATE_SCHEMA_VERSION,
    observedAtMs,
    ok: record["ok"] === true,
    attempted: record["attempted"] === true,
    reason: optionalString(record["reason"]),
    error: optionalString(record["error"]),
    mintFailure: optionalString(record["mintFailure"]),
    exitCode: optionalNumber(record["exitCode"]),
    signal: optionalString(record["signal"]),
    consecutiveFailures,
  };
}
