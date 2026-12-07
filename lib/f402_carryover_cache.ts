/**
 * @file lib/f402_carryover_cache.ts
 * @description Local cache for `getInfoPlayer` carryover values.
 *
 * `getInfoPlayer` is a POST and the carryover split needs it once per account; a watchlist sweep
 * therefore costs one write per account on every run even though `CarryOverAmount` changes at
 * most once per figure week. This cache turns a repeated sweep into cache hits, and
 * {@link planCarryOverFetches} refuses an over-cap sweep *before* the first request — the guard in
 * `f402_portal_guard.ts` paces what is sent, this decides what needs sending at all.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const CARRYOVER_CACHE_VERSION = 1 as const;
export const DEFAULT_CARRYOVER_CACHE_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_CARRYOVER_CACHE_FILE = "scratch/f402-carryover-cache.json";
export const DEFAULT_MAX_CARRYOVER_FETCHES = 40;

export interface CarryOverCacheEntry {
  readonly carryOverCents: number;
  readonly previousBalanceUsd: number | null;
  readonly fetchedAtIso: string;
}

export interface CarryOverCacheFile {
  readonly version: typeof CARRYOVER_CACHE_VERSION;
  readonly entries: Readonly<Record<string, CarryOverCacheEntry>>;
}

export interface CarryOverPlan {
  readonly hits: readonly string[];
  readonly fetches: readonly string[];
  readonly overCap: boolean;
}

export function emptyCarryOverCache(): CarryOverCacheFile {
  return { version: CARRYOVER_CACHE_VERSION, entries: {} };
}

export function carryOverCacheKey(
  agentID: string,
  agentOwner: string,
  account: string,
): string {
  return `${agentID}\u0000${agentOwner}\u0000${account}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readCarryOverCache(path: string): CarryOverCacheFile {
  if (!existsSync(path)) return emptyCarryOverCache();
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(raw) || !isRecord(raw.entries)) return emptyCarryOverCache();
    const entries: Record<string, CarryOverCacheEntry> = {};
    for (const [key, value] of Object.entries(raw.entries)) {
      if (!isRecord(value)) continue;
      if (typeof value.carryOverCents !== "number") continue;
      entries[key] = {
        carryOverCents: value.carryOverCents,
        previousBalanceUsd:
          typeof value.previousBalanceUsd === "number"
            ? value.previousBalanceUsd
            : null,
        fetchedAtIso:
          typeof value.fetchedAtIso === "string" ? value.fetchedAtIso : "",
      };
    }
    return { version: CARRYOVER_CACHE_VERSION, entries };
  } catch (err) {
    console.warn(
      "[f402_carryover_cache] carryover cache unreadable or corrupt; falling back to empty cache:",
      err instanceof Error ? err.message : String(err),
    );
    return emptyCarryOverCache();
  }
}

export function writeCarryOverCache(
  path: string,
  file: CarryOverCacheFile,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
}

/** A hit only if the entry is within the TTL; an unparsable timestamp is stale. */
export function freshCarryOverEntry(
  file: CarryOverCacheFile,
  key: string,
  nowMs: number,
  ttlMs: number,
): CarryOverCacheEntry | null {
  const entry = file.entries[key];
  if (entry === undefined) return null;
  const fetchedAtMs = Date.parse(entry.fetchedAtIso);
  if (!Number.isFinite(fetchedAtMs)) return null;
  // ttl 0 is the --refresh-carryover path: never a hit, even at the same instant.
  if (!(ttlMs > 0)) return null;
  return nowMs - fetchedAtMs <= ttlMs ? entry : null;
}

export function withCarryOverEntry(
  file: CarryOverCacheFile,
  key: string,
  entry: CarryOverCacheEntry,
): CarryOverCacheFile {
  return {
    version: CARRYOVER_CACHE_VERSION,
    entries: { ...file.entries, [key]: entry },
  };
}

/**
 * Split the requested accounts into cache hits and fetches, and flag a fetch count above the
 * per-run cap. The cap exists so an accidental large watchlist cannot become N immediate
 * `getInfoPlayer` POSTs; `maxFetches` of 0 disables the cap (an explicit operator choice).
 */
export function planCarryOverFetches(
  accounts: readonly string[],
  file: CarryOverCacheFile,
  keyOf: (account: string) => string,
  nowMs: number,
  ttlMs: number,
  maxFetches = DEFAULT_MAX_CARRYOVER_FETCHES,
): CarryOverPlan {
  const hits: string[] = [];
  const fetches: string[] = [];
  for (const account of accounts) {
    const entry = freshCarryOverEntry(file, keyOf(account), nowMs, ttlMs);
    if (entry === null) fetches.push(account);
    else hits.push(account);
  }
  return {
    hits,
    fetches,
    overCap: maxFetches > 0 && fetches.length > maxFetches,
  };
}
