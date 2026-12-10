/**
 * @file lib/number_math.ts
 * @description Small pure numeric helpers shared by desk modules instead of local copies.
 * Each keeps the exact semantics of the copies it replaced: `Math.round` rounding (half
 * toward +Infinity, binary floating point as-is), a `null` median for an empty list, and no
 * string or bigint coercion in `finiteNumberOrNull`.
 */

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Median of `values`; an even count averages the two middle values. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** `value` when it is a finite `number`, otherwise `null`. */
export function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** `Math.round` to `digits` decimal places (default 4). */
export function roundTo(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** A number as-is, anything else through `Number()`; `NaN` unless the result is finite. */
export function toFiniteNumberOrNaN(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}
