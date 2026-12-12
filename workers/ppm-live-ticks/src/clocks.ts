/**
 * Strict separation between monotonic elapsed clocks (`MonotonicClock.nowNs()`) and wall-clock
 * event timestamps (`WallClock.nowMs()`), plus lazy Web Crypto entropy (NEVER invoked at module
 * evaluation time — Cloudflare Workers forbid `crypto.getRandomValues` in global scope).
 *
 * @file workers/ppm-live-ticks/src/clocks.ts
 */

export interface MonotonicClock {
  /** Monotonic nanoseconds for durations, heartbeat deadlines, and backoff intervals only. */
  nowNs(): bigint;
}

export interface WallClock {
  /** Wall-clock Unix epoch milliseconds for event `ts_ms`, data windows, and publish timestamps. */
  nowMs(): number;
}

export const defaultMonotonicClock: MonotonicClock = {
  nowNs(): bigint {
    // `performance.now()` is monotonic in both Cloudflare Workers and Bun, and never touches I/O.
    return BigInt(Math.round(performance.now() * 1_000_000));
  },
};

export const defaultWallClock: WallClock = {
  nowMs(): number {
    return Date.now();
  },
};

export function elapsedMsFromNs(startNs: bigint, endNs: bigint): number {
  const diff = endNs - startNs;
  return diff <= 0n ? 0 : Number(diff) / 1_000_000;
}

export function deskDateUtc(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

/** Cron period for the ppm-live-ticks watchdog trigger (every 5 minutes). */
export const CRON_PERIOD_MS = 300_000;
/** A watchdog stamp older than this is `dead` (6 missed periods). */
export const CRON_DEAD_MS = 1_800_000;

export type CronFreshness = "never_run" | "future" | "fresh" | "stale" | "dead";

/**
 * Classifies the last watchdog (`scheduled()`) run stamp for observability:
 * `fresh` within two cron periods, `stale` until `CRON_DEAD_MS`, `dead`
 * beyond it. A null stamp is `never_run` (unknown ≠ healthy) and a future
 * stamp is `future` (clock skew), never silently fresh.
 */
/**
 * Maps a raw `collector_meta` stamp row (or a thunk fetching one) to a
 * numeric stamp or `null`. Every degenerate shape — no row, null row,
 * non-numeric value, throwing source, a `.one()` that throws on empty —
 * is `null`, which `cronFreshness` reads as `never_run`. This is the
 * whole fresh-DO decision in one pure, testable place: `getStatus()`
 * must never throw on an absent stamp.
 */
export function parseCronStamp(
  rowOrThunk: { readonly v: string } | null | undefined | (() => unknown),
): number | null {
  try {
    const row = typeof rowOrThunk === "function" ? rowOrThunk() : rowOrThunk;
    if (row === null || row === undefined || typeof row !== "object") {
      return null;
    }
    const raw = (row as { readonly v?: unknown }).v;
    if (typeof raw !== "string") return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    // ignore: a throwing stamp source reads as never-stamped, not a 500
    return null;
  }
}

export function cronFreshness(
  lastCronMs: number | null,
  nowMs: number,
): CronFreshness {
  if (lastCronMs === null || !Number.isFinite(lastCronMs)) return "never_run";
  const ageMs = nowMs - lastCronMs;
  if (ageMs < 0) return "future";
  if (ageMs >= CRON_DEAD_MS) return "dead";
  if (ageMs > CRON_PERIOD_MS * 2) return "stale";
  return "fresh";
}

/**
 * Lazy runtime entropy helper — ONLY call inside request/DO/alarm handlers, never at module load.
 */
export function lazyRandomHex(byteLength = 8): string {
  const len = Math.max(1, Math.min(64, Math.trunc(byteLength)));
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < buf.length; i += 1) {
    out += buf[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Lazy cryptographic unit uniform in `[0, 1)` using `crypto.getRandomValues`.
 */
export function lazyRandomUnit(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0]! / 0x1_0000_0000;
}

/**
 * Bounded exponential backoff with full jitter using lazy Web Crypto randomness.
 */
export function computeReconnectBackoffMs(
  attempt: number,
  baseMs = 1_000,
  maxMs = 30_000,
  unitRng: () => number = lazyRandomUnit,
): number {
  const safeAttempt = Math.max(0, Math.min(16, Math.trunc(attempt)));
  const ceiling = Math.min(maxMs, baseMs * 2 ** safeAttempt);
  const jitter = Math.floor(
    Math.max(0, Math.min(0.999999, unitRng())) * (ceiling * 0.25),
  );
  return Math.min(maxMs, ceiling + jitter);
}

/**
 * Whether the DO isolate must be recycled because the deployed Worker
 * version changed since the stamp persisted in KV. The collector DO's
 * pinned isolate (live WebSocket + 15s alarm) otherwise never evicts, so
 * new code would only land on a chance turnover. First sighting (stored
 * null) and missing current version never recycle.
 */
export function shouldRecycleForVersion(
  storedVersion: string | null,
  currentVersion: string | null | undefined,
): boolean {
  return (
    storedVersion !== null &&
    storedVersion !== "" &&
    currentVersion != null &&
    currentVersion !== "" &&
    storedVersion !== currentVersion
  );
}

const UTF8_ENCODER = new TextEncoder();

/**
 * Constant-time bearer token check using SHA-256 digests so token length differences never leak.
 * Uses `crypto.subtle.timingSafeEqual` when available (Cloudflare Workers) with XOR fallback.
 */
export async function timingSafeBearerMatch(
  authorizationHeader: string | null,
  expectedSecret: string | undefined,
): Promise<boolean> {
  if (!expectedSecret || expectedSecret.trim() === "") return false;
  if (!authorizationHeader) return false;
  const trimmed = authorizationHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return false;
  const presented = trimmed.slice(7).trim();
  if (presented === "") return false;

  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(presented)),
    crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(expectedSecret.trim())),
  ]);
  const a = new Uint8Array(aHash);
  const b = new Uint8Array(bHash);

  const subtleWithTiming = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (
      left: ArrayBufferView | ArrayBuffer,
      right: ArrayBufferView | ArrayBuffer,
    ) => boolean;
  };
  if (typeof subtleWithTiming.timingSafeEqual === "function") {
    return subtleWithTiming.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}
