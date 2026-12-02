/**
 * @file lib/clv_bit_planes.ts
 * @description Packed `Uint32Array` signal bit-planes, the packed per-row `u32`
 * attribute mask, and SWAR population-count algebra for the CLV arena slab
 * (`lib/clv_slab_view.ts`).
 *
 * Bit `i` of a plane lives in word `i >>> 5` at bit `i & 31`. A plane over
 * `capacity` rows has `ceil(capacity / 32)` words. Every counting routine takes
 * the live bit length and masks the last word, so trailing bits past the
 * length (left by a shrink, a stale buffer, or a hostile peer) never reach a
 * count.
 *
 * Plain integer arithmetic only: no allocation inside any counting loop.
 */

/** Plane index: |CLV| at or above the spike threshold. */
export const PLANE_SPIKE = 0 as const;
/** Plane index: taken price beat the closing price (CLV > 0). */
export const PLANE_BEAT_CLOSE = 1 as const;
/** Plane index: the market moved toward the selection and the bet was ahead of the close. */
export const PLANE_STEAM_ALIGN = 2 as const;
/** Plane index: the line moved onto or through a key number between taken and close. */
export const PLANE_KEY_CROSS = 3 as const;
/** Number of signal planes stored in a slab. */
export const CLV_PLANE_COUNT = 4 as const;

export type ClvPlaneIndex =
  | typeof PLANE_SPIKE
  | typeof PLANE_BEAT_CLOSE
  | typeof PLANE_STEAM_ALIGN
  | typeof PLANE_KEY_CROSS;

/** Unpacked per-row attribute fields. Each field is clamped into its bit width on pack. */
export interface RowAttrFields {
  /** 4 bits, 0..15. */
  readonly sport: number;
  /** 4 bits, 0..15. */
  readonly market: number;
  /** 8 bits, 0..255. */
  readonly book: number;
  /** 2 bits, 0..3. */
  readonly side: number;
  /** 10 caller-owned flag bits, 0..1023. */
  readonly flags: number;
  /** 4 derived signal bits (one per plane), written by the kernel. 0..15. */
  readonly signals: number;
}

/**
 * Bit layout of the packed row attribute word (LSB first):
 * `sport:4 | market:4 | book:8 | side:2 | flags:10 | signals:4` = 32 bits.
 */
export class RowAttrMask {
  static readonly SPORT_SHIFT = 0 as const;
  static readonly SPORT_MAX = 0xf as const;
  static readonly MARKET_SHIFT = 4 as const;
  static readonly MARKET_MAX = 0xf as const;
  static readonly BOOK_SHIFT = 8 as const;
  static readonly BOOK_MAX = 0xff as const;
  static readonly SIDE_SHIFT = 16 as const;
  static readonly SIDE_MAX = 0x3 as const;
  static readonly FLAGS_SHIFT = 18 as const;
  static readonly FLAGS_MAX = 0x3ff as const;
  static readonly SIGNALS_SHIFT = 28 as const;
  static readonly SIGNALS_MAX = 0xf as const;
  /** Every bit except the kernel-owned signal nibble. */
  static readonly CALLER_BITS_MASK = 0x0fffffff as const;

  /** Clamp to `[0, max]`; non-finite and negative inputs clamp to 0, fractions truncate. */
  static clamp(value: number, max: number): number {
    if (!(value > 0)) return 0;
    if (value >= max) return max;
    return Math.trunc(value);
  }

  static pack(fields: RowAttrFields): number {
    const c = RowAttrMask.clamp;
    return (
      ((c(fields.sport, RowAttrMask.SPORT_MAX) << RowAttrMask.SPORT_SHIFT) |
        (c(fields.market, RowAttrMask.MARKET_MAX) << RowAttrMask.MARKET_SHIFT) |
        (c(fields.book, RowAttrMask.BOOK_MAX) << RowAttrMask.BOOK_SHIFT) |
        (c(fields.side, RowAttrMask.SIDE_MAX) << RowAttrMask.SIDE_SHIFT) |
        (c(fields.flags, RowAttrMask.FLAGS_MAX) << RowAttrMask.FLAGS_SHIFT) |
        (c(fields.signals, RowAttrMask.SIGNALS_MAX) <<
          RowAttrMask.SIGNALS_SHIFT)) >>>
      0
    );
  }

  static sport(mask: number): number {
    return (mask >>> RowAttrMask.SPORT_SHIFT) & RowAttrMask.SPORT_MAX;
  }
  static market(mask: number): number {
    return (mask >>> RowAttrMask.MARKET_SHIFT) & RowAttrMask.MARKET_MAX;
  }
  static book(mask: number): number {
    return (mask >>> RowAttrMask.BOOK_SHIFT) & RowAttrMask.BOOK_MAX;
  }
  static side(mask: number): number {
    return (mask >>> RowAttrMask.SIDE_SHIFT) & RowAttrMask.SIDE_MAX;
  }
  static flags(mask: number): number {
    return (mask >>> RowAttrMask.FLAGS_SHIFT) & RowAttrMask.FLAGS_MAX;
  }
  static signals(mask: number): number {
    return (mask >>> RowAttrMask.SIGNALS_SHIFT) & RowAttrMask.SIGNALS_MAX;
  }

  /** Replace the signal nibble, keeping every caller-owned bit. */
  static withSignals(mask: number, signals: number): number {
    return (
      ((mask & RowAttrMask.CALLER_BITS_MASK) |
        ((signals & RowAttrMask.SIGNALS_MAX) << RowAttrMask.SIGNALS_SHIFT)) >>>
      0
    );
  }

  static unpack(mask: number): RowAttrFields {
    return {
      sport: RowAttrMask.sport(mask),
      market: RowAttrMask.market(mask),
      book: RowAttrMask.book(mask),
      side: RowAttrMask.side(mask),
      flags: RowAttrMask.flags(mask),
      signals: RowAttrMask.signals(mask),
    };
  }
}

/** Single-bit and counting operations over packed `Uint32Array` planes. */
export class BitPlanes {
  /** Words needed for `bitLength` bits: `ceil(bitLength / 32)`. */
  static wordCount(bitLength: number): number {
    return Math.ceil(bitLength / 32);
  }

  /** Mask of the live bits in the final word of a `bitLength`-bit plane (all ones when aligned). */
  static tailMask(bitLength: number): number {
    const rem = bitLength & 31;
    return rem === 0 ? 0xffffffff : ((1 << rem) - 1) >>> 0;
  }

  /** SWAR population count of the low 32 bits of `word`. */
  static popcnt32(word: number): number {
    let x = word - ((word >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    x = (x + (x >>> 4)) & 0x0f0f0f0f;
    return Math.imul(x, 0x01010101) >>> 24;
  }

  static setBit(plane: Uint32Array, bit: number): void {
    const w = bit >>> 5;
    plane[w] = (plane[w]! | (1 << (bit & 31))) >>> 0;
  }

  static clearBit(plane: Uint32Array, bit: number): void {
    const w = bit >>> 5;
    plane[w] = (plane[w]! & ~(1 << (bit & 31))) >>> 0;
  }

  static testBit(plane: Uint32Array, bit: number): boolean {
    return ((plane[bit >>> 5]! >>> (bit & 31)) & 1) === 1;
  }

  /** Validate that every plane holds at least `ceil(bitLength / 32)` words. */
  static assertSpan(bitLength: number, ...planes: Uint32Array[]): number {
    if (!Number.isInteger(bitLength) || bitLength < 0) {
      throw new RangeError(
        `BitPlanes: bitLength must be a non-negative integer, got ${bitLength}`,
      );
    }
    const words = BitPlanes.wordCount(bitLength);
    for (const p of planes) {
      if (p.length < words) {
        throw new RangeError(
          `BitPlanes: plane has ${p.length} words, ${words} needed for ${bitLength} bits`,
        );
      }
    }
    return words;
  }

  /** Population count of the first `bitLength` bits of `a`. */
  static count(a: Uint32Array, bitLength: number): number {
    const words = BitPlanes.assertSpan(bitLength, a);
    if (words === 0) return 0;
    const last = words - 1;
    let n = 0;
    for (let i = 0; i < last; i++) n += BitPlanes.popcnt32(a[i]!);
    return n + BitPlanes.popcnt32(a[last]! & BitPlanes.tailMask(bitLength));
  }

  /** `popcount(a & ~b)` over the first `bitLength` bits. */
  static andNotCount(
    a: Uint32Array,
    b: Uint32Array,
    bitLength: number,
  ): number {
    const words = BitPlanes.assertSpan(bitLength, a, b);
    if (words === 0) return 0;
    const last = words - 1;
    let n = 0;
    for (let i = 0; i < last; i++) n += BitPlanes.popcnt32(a[i]! & ~b[i]!);
    return (
      n +
      BitPlanes.popcnt32(a[last]! & ~b[last]! & BitPlanes.tailMask(bitLength))
    );
  }

  /** `popcount(a & b & ~c)` over the first `bitLength` bits. */
  static and3NotCount(
    a: Uint32Array,
    b: Uint32Array,
    c: Uint32Array,
    bitLength: number,
  ): number {
    const words = BitPlanes.assertSpan(bitLength, a, b, c);
    if (words === 0) return 0;
    const last = words - 1;
    let n = 0;
    for (let i = 0; i < last; i++) {
      n += BitPlanes.popcnt32(a[i]! & b[i]! & ~c[i]!);
    }
    return (
      n +
      BitPlanes.popcnt32(
        a[last]! & b[last]! & ~c[last]! & BitPlanes.tailMask(bitLength),
      )
    );
  }
}

/** Named alias of {@link BitPlanes.popcnt32}. */
export const popcnt32: (word: number) => number = BitPlanes.popcnt32;
/** Named alias of {@link BitPlanes.andNotCount}: `popcount(a & ~b)`. */
export const bitPlaneAndNotCount: (
  a: Uint32Array,
  b: Uint32Array,
  bitLength: number,
) => number = BitPlanes.andNotCount;
/** Named alias of {@link BitPlanes.and3NotCount}: `popcount(a & b & ~c)`. */
export const bitPlaneAnd3NotCount: (
  a: Uint32Array,
  b: Uint32Array,
  c: Uint32Array,
  bitLength: number,
) => number = BitPlanes.and3NotCount;
/** Named alias of {@link RowAttrMask.pack}. */
export const packRowAttrMask: (fields: RowAttrFields) => number =
  RowAttrMask.pack;
/** Named alias of {@link RowAttrMask.unpack}. */
export const unpackRowAttrMask: (mask: number) => RowAttrFields =
  RowAttrMask.unpack;
