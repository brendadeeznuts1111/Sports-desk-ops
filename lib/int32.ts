/**
 * @file lib/int32.ts
 * @description Bun's `int32` module type (`import type { int32 } from "bun"`) plus the one place that
 * narrows plain numbers to it. `int32` is a whole number from -2147483648 to 2147483647: to
 * TypeScript, and under `bun run`, it is a `number`; with `--aot` it takes four bytes and arithmetic
 * on it skips the fraction checks. `| 0` turns any number into an `int32`.
 *
 * `| 0` wraps silently (`0x80000000 | 0 === -0x80000000`), which is wrong for a length read from
 * untrusted bytes: a declared `uint32` size of 4 GiB - 1 would become `-1` and walk straight past a
 * bounds check. {@link Int32.checked} is therefore the fail-closed narrowing for parsed values, and
 * {@link Int32.of} is for results already proven to fit (a `.length`, a masked field, a sum of
 * values that are each bounded well below 2^31).
 *
 * The brand comes from `types/bun-int32.d.ts` until `@types/bun` exports it (1.4.5 does not).
 */
import type { int32 } from "bun";

export type { int32 };

/** Static helpers for the `int32` type; never instantiated. */
export class Int32 {
  /** Smallest `int32`: -2147483648. */
  static readonly MIN: int32 = -0x8000_0000 | 0;
  /** Largest `int32`: 2147483647. */
  static readonly MAX: int32 = 0x7fff_ffff;

  /** Wrapping narrow, exactly `value | 0`: fractions truncate, overflow wraps, `NaN`/`±Infinity` → 0. */
  static of(value: number): int32 {
    return value | 0;
  }

  /** True for a finite whole number inside the `int32` range (so `of(value) === value`). */
  static is(value: unknown): value is int32 {
    return (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= Int32.MIN &&
      value <= Int32.MAX
    );
  }

  /**
   * Saturating narrow for a caller-supplied size: truncates toward zero, clamps to `MIN..MAX`
   * instead of wrapping (so `Infinity` is `MAX`, not 0), and maps `NaN` to 0.
   */
  static clamp(value: number): int32 {
    if (Number.isNaN(value)) return 0;
    if (value >= Int32.MAX) return Int32.MAX;
    if (value <= Int32.MIN) return Int32.MIN;
    return value | 0;
  }

  /** Fail-closed narrow: returns `value` unchanged when it is an `int32`, else throws `RangeError`. */
  static checked(value: number, what = "value"): int32 {
    if (!Int32.is(value)) {
      throw new RangeError(`${what} ${String(value)} is not an int32`);
    }
    return value | 0;
  }

  /** Wrapping sum, `(a + b) | 0`. Use only where both operands are bounded far below 2^31. */
  static add(a: int32, b: int32): int32 {
    return (a + b) | 0;
  }

  /** Wrapping difference, `(a - b) | 0`. Use only where both operands are bounded far below 2^31. */
  static sub(a: int32, b: int32): int32 {
    return (a - b) | 0;
  }

  /**
   * Exact product as a double. Two `int32` can need 62 bits, so the result is a plain `number`,
   * never an `int32`; it is exact while the product stays under 2^53 (a WebP canvas is at most
   * 2^24 x 2^24).
   */
  static product(a: int32, b: int32): number {
    return Number(a) * Number(b);
  }
}
