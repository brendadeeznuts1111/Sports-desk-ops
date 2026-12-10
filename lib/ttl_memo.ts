/**
 * @file lib/ttl_memo.ts
 * @description Single-flight TTL memo for an async probe. Concurrent callers share one in-flight
 * load, a successful value is reused until `ttlMs` has passed, and a rejection is never cached.
 * Used by `/api/status` so a status poll does not make two Telegram API calls per request.
 */

export interface TtlMemo<T> {
  get(): Promise<T>;
  /** Drop the cached value; the next `get()` loads again. */
  clear(): void;
}

export function createTtlMemo<T>(
  ttlMs: number,
  load: () => Promise<T>,
  now: () => number = Date.now,
): TtlMemo<T> {
  let entry: { readonly at: number; readonly value: Promise<T> } | null = null;
  return {
    get(): Promise<T> {
      if (entry !== null && ttlMs > 0 && now() - entry.at < ttlMs) {
        return entry.value;
      }
      const value = load();
      const fresh = { at: now(), value };
      entry = fresh;
      value.catch(() => {
        if (entry === fresh) entry = null;
      });
      return value;
    },
    clear(): void {
      entry = null;
    },
  };
}

/** Parse a non-negative millisecond TTL from the environment; unset or invalid falls back. */
export function ttlMsFromEnv(
  raw: string | undefined,
  fallbackMs: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackMs;
}
