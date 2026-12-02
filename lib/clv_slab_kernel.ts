/**
 * @file lib/clv_slab_kernel.ts
 * @description Single linear pass over a `ClvSlab`: derives `COL_CLV_BPS`,
 * rebuilds the four signal planes and the per-row signal nibble, and writes the
 * eight `BigInt64Array` rollups.
 *
 * The hot loop touches only typed arrays and numbers. Plane bits are gathered
 * in four local words and stored once per 32 rows. Sums accumulate in doubles
 * and spill into a `bigint` only when they pass 2^52, so they stay exact for
 * any capacity the slab can hold without a per-row allocation.
 *
 * Signals (thresholds are {@link ClvKernelOptions}):
 * - CLV (bps) = `(close - taken) * 10000 / taken`, truncated and clamped to
 *   ±`CLV_BPS_LIMIT`; 0 when `taken <= 0` or `close <= 0`.
 * - `PLANE_BEAT_CLOSE`: CLV > 0.
 * - `PLANE_SPIKE`: |CLV| >= `spikeBps`.
 * - `PLANE_STEAM_ALIGN`: `close - open >= steamPpm` and `taken < close`.
 * - `PLANE_KEY_CROSS`: the absolute line moved and the move spans a key number
 *   (3, 7, 10 points, stored x10).
 */

import {
  PLANE_BEAT_CLOSE,
  PLANE_KEY_CROSS,
  PLANE_SPIKE,
  PLANE_STEAM_ALIGN,
  RowAttrMask,
} from "./clv_bit_planes.ts";
import {
  COL_CLOSE_PROB_PPM,
  COL_CLV_BPS,
  COL_LINE_CLOSE_X10,
  COL_LINE_TAKEN_X10,
  COL_OPEN_PROB_PPM,
  COL_STAKE_CENTS,
  COL_TAKEN_PROB_PPM,
  ROLLUP_BEAT_CLOSE_COUNT,
  ROLLUP_KEY_CROSS_COUNT,
  ROLLUP_ROWS,
  ROLLUP_SPIKE_COUNT,
  ROLLUP_STEAM_ALIGN_COUNT,
  ROLLUP_SUM_CLV_BPS,
  ROLLUP_SUM_STAKE_CENTS,
  ROLLUP_SUM_STAKE_X_CLV,
  type ClvSlab,
} from "./clv_slab_view.ts";

export interface ClvKernelOptions {
  /** |CLV| at or above this many bps sets `PLANE_SPIKE`. Default 500. */
  readonly spikeBps?: number;
  /** Open-to-close move toward the selection (ppm) that counts as steam. Default 20000. */
  readonly steamPpm?: number;
}

/** Counts produced by one kernel pass (mirrors the count rollups). */
export interface ClvKernelResult {
  readonly rows: number;
  readonly spike: number;
  readonly beatClose: number;
  readonly steamAlign: number;
  readonly keyCross: number;
}

const SPILL = 2 ** 52;

export class ClvSlabKernel {
  static readonly DEFAULT_SPIKE_BPS = 500 as const;
  static readonly DEFAULT_STEAM_PPM = 20_000 as const;
  /** CLV clamp, so `stake * clv` stays below 2^53 for any int32 stake. */
  static readonly CLV_BPS_LIMIT = 1_000_000 as const;
  /** Key numbers x10: 3, 7, 10 points. */
  static readonly KEY_A = 30 as const;
  static readonly KEY_B = 70 as const;
  static readonly KEY_C = 100 as const;

  /** CLV in bps for one row (same arithmetic as the hot loop). */
  static clvBps(takenPpm: number, closePpm: number): number {
    if (takenPpm <= 0 || closePpm <= 0) return 0;
    const raw = Math.trunc(((closePpm - takenPpm) * 10_000) / takenPpm);
    const lim = ClvSlabKernel.CLV_BPS_LIMIT;
    return (raw > lim ? lim : raw < -lim ? -lim : raw) | 0;
  }

  /** True when the absolute line moved across or onto a key number. */
  static crossesKey(takenX10: number, closeX10: number): boolean {
    const a = takenX10 < 0 ? -takenX10 : takenX10;
    const b = closeX10 < 0 ? -closeX10 : closeX10;
    if (a === b) return false;
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    return (
      (lo <= ClvSlabKernel.KEY_A && ClvSlabKernel.KEY_A <= hi) ||
      (lo <= ClvSlabKernel.KEY_B && ClvSlabKernel.KEY_B <= hi) ||
      (lo <= ClvSlabKernel.KEY_C && ClvSlabKernel.KEY_C <= hi)
    );
  }

  static evaluate(
    slab: ClvSlab,
    options: ClvKernelOptions = {},
  ): ClvKernelResult {
    const spikeBps = options.spikeBps ?? ClvSlabKernel.DEFAULT_SPIKE_BPS;
    const steamPpm = options.steamPpm ?? ClvSlabKernel.DEFAULT_STEAM_PPM;
    const n = slab.length;
    const words = slab.layout.planeWords;
    const cols = slab.columns;
    const stake = cols[COL_STAKE_CENTS]!;
    const taken = cols[COL_TAKEN_PROB_PPM]!;
    const open = cols[COL_OPEN_PROB_PPM]!;
    const close = cols[COL_CLOSE_PROB_PPM]!;
    const lineTaken = cols[COL_LINE_TAKEN_X10]!;
    const lineClose = cols[COL_LINE_CLOSE_X10]!;
    const clvOut = cols[COL_CLV_BPS]!;
    const masks = slab.rowMasks;
    const planes = slab.planes;
    const spikeBase = PLANE_SPIKE * words;
    const beatBase = PLANE_BEAT_CLOSE * words;
    const steamBase = PLANE_STEAM_ALIGN * words;
    const keyBase = PLANE_KEY_CROSS * words;
    const lim = ClvSlabKernel.CLV_BPS_LIMIT;
    const kA = ClvSlabKernel.KEY_A;
    const kB = ClvSlabKernel.KEY_B;
    const kC = ClvSlabKernel.KEY_C;
    const callerBits = RowAttrMask.CALLER_BITS_MASK;
    const sigShift = RowAttrMask.SIGNALS_SHIFT;

    let spikeN = 0;
    let beatN = 0;
    let steamN = 0;
    let keyN = 0;
    let stakeAcc = 0;
    let clvAcc = 0;
    let wAcc = 0;
    let stakeBig = 0n;
    let clvBig = 0n;
    let wBig = 0n;
    let wSpike = 0;
    let wBeat = 0;
    let wSteam = 0;
    let wKey = 0;

    for (let i = 0; i < n; i++) {
      const t = taken[i]!;
      const c = close[i]!;
      let clv = 0;
      if (t > 0 && c > 0) {
        const raw = Math.trunc(((c - t) * 10_000) / t);
        clv = (raw > lim ? lim : raw < -lim ? -lim : raw) | 0;
      }
      clvOut[i] = clv;
      const s = stake[i]!;

      const beat = clv > 0 ? 1 : 0;
      const spike = (clv < 0 ? -clv : clv) >= spikeBps ? 1 : 0;
      const steam = c - open[i]! >= steamPpm && t < c ? 1 : 0;
      const la = lineTaken[i]!;
      const lb = lineClose[i]!;
      const a = la < 0 ? -la : la;
      const b = lb < 0 ? -lb : lb;
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const key =
        a !== b &&
        ((lo <= kA && kA <= hi) ||
          (lo <= kB && kB <= hi) ||
          (lo <= kC && kC <= hi))
          ? 1
          : 0;

      const bit = i & 31;
      wSpike |= spike << bit;
      wBeat |= beat << bit;
      wSteam |= steam << bit;
      wKey |= key << bit;
      spikeN += spike;
      beatN += beat;
      steamN += steam;
      keyN += key;
      masks[i] =
        ((masks[i]! & callerBits) |
          ((spike | (beat << 1) | (steam << 2) | (key << 3)) << sigShift)) >>>
        0;

      stakeAcc += s;
      clvAcc += clv;
      wAcc += s * clv;
      if (bit === 31) {
        const w = i >>> 5;
        planes[spikeBase + w] = wSpike;
        planes[beatBase + w] = wBeat;
        planes[steamBase + w] = wSteam;
        planes[keyBase + w] = wKey;
        wSpike = 0;
        wBeat = 0;
        wSteam = 0;
        wKey = 0;
        if (stakeAcc > SPILL || stakeAcc < -SPILL) {
          stakeBig += BigInt(stakeAcc);
          stakeAcc = 0;
        }
        if (clvAcc > SPILL || clvAcc < -SPILL) {
          clvBig += BigInt(clvAcc);
          clvAcc = 0;
        }
      }
      if (wAcc > SPILL || wAcc < -SPILL) {
        wBig += BigInt(wAcc);
        wAcc = 0;
      }
    }

    // Partial final word (bits past `n` stay zero), then clear stale words.
    let w = n >>> 5;
    if ((n & 31) !== 0) {
      planes[spikeBase + w] = wSpike;
      planes[beatBase + w] = wBeat;
      planes[steamBase + w] = wSteam;
      planes[keyBase + w] = wKey;
      w++;
    }
    for (; w < words; w++) {
      planes[spikeBase + w] = 0;
      planes[beatBase + w] = 0;
      planes[steamBase + w] = 0;
      planes[keyBase + w] = 0;
    }

    const r = slab.rollups;
    r[ROLLUP_ROWS] = BigInt(n);
    r[ROLLUP_SUM_STAKE_CENTS] = stakeBig + BigInt(stakeAcc);
    r[ROLLUP_SUM_CLV_BPS] = clvBig + BigInt(clvAcc);
    r[ROLLUP_SUM_STAKE_X_CLV] = wBig + BigInt(wAcc);
    r[ROLLUP_SPIKE_COUNT] = BigInt(spikeN);
    r[ROLLUP_BEAT_CLOSE_COUNT] = BigInt(beatN);
    r[ROLLUP_STEAM_ALIGN_COUNT] = BigInt(steamN);
    r[ROLLUP_KEY_CROSS_COUNT] = BigInt(keyN);
    return {
      rows: n,
      spike: spikeN,
      beatClose: beatN,
      steamAlign: steamN,
      keyCross: keyN,
    };
  }
}

/** Named alias of {@link ClvSlabKernel.evaluate}. */
export const evaluateClvSlabKernel: (
  slab: ClvSlab,
  options?: ClvKernelOptions,
) => ClvKernelResult = ClvSlabKernel.evaluate;
