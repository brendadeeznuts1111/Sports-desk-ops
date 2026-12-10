/**
 * @file lib/venue_book_soa.ts
 * @description Hot-path Structure-of-Arrays (SoA) typed-array arenas for cross-venue
 * exposure positions (`t_*`) and order-book liquidity levels (`b_*`).
 *
 * Strictly hot-path numeric columns only:
 *  - Zero string columns, zero branding/asset imports, zero cold-registry imports.
 *  - Preallocated capacity with grow-by-doubling and zero per-row heap allocations on append/join.
 *
 * Byte budget per row (including `*_marketType` collision-fix column):
 *
 * 1. `ExposurePositionsSoA` (`t_*`) — 53 bytes/row (52 base + 1 `t_marketType`):
 *    - `t_marketHiKey`     Uint32Array   4 B  `(sportId << 16) | teamId`
 *    - `t_marketLoKey`     Uint32Array   4 B  `dateSec` (UTC event time in seconds)
 *    - `t_marketType`      Uint8Array    1 B  `0 ML | 1 SPREAD | 2 TOTAL | 3 TEAM_TOTAL | 4 PROP`
 *    - `t_vendorId`        Uint16Array   2 B  `1 FANTASY_402 | 2 PARTNER_118`
 *    - `t_vendorType`      Uint8Array    1 B  `0 PPH_PLATFORM | 1 ODDS_FEED | 2 BROKER_CLEARING | 3 RISK_SURVEILLANCE`
 *    - `t_venueId`         Uint16Array   2 B  numeric venue code
 *    - `t_venueType`       Uint8Array    1 B  `0 HOUSE_SPORTSBOOK | 1 PREDICTION_CLOB | 2 P2P_EXCHANGE | 3 AGGREGATOR`
 *    - `t_riskCents`       BigInt64Array 8 B  stake at risk in cents (`>= 0n`)
 *    - `t_winCents`        BigInt64Array 8 B  potential profit in cents (`>= 0n`)
 *    - `t_targetContracts` Int32Array    4 B  `round((winCents + riskCents) / 100)` (saturating Int32)
 *    - `t_breakevenBps`    Uint16Array   2 B  `riskCents * 10000 / (winCents + riskCents)` clamped `0..10000`
 *    - `t_lineHundredths`  Int32Array    4 B  spread or total * 100 (e.g. `-350` = `-3.5`)
 *    - `t_flags`           Uint32Array   4 B  bitset (`bit0 IS_LIVE`, `bit1 IS_PARLAY_LEG`, `bit2 SYNDICATE_RING`, `bit3 VENDOR_HALTED`)
 *    - `t_updatedMs`       BigInt64Array 8 B  epoch ms
 *    Sum: 4 + 4 + 1 + 2 + 1 + 2 + 1 + 8 + 8 + 4 + 2 + 4 + 4 + 8 = 53 bytes/row.
 *
 * 2. `LiquidityBookSoA` (`b_*`) — 31 bytes/level (30 base + 1 `b_marketType`):
 *    - `b_marketHiKey`     Uint32Array   4 B  join high key
 *    - `b_marketLoKey`     Uint32Array   4 B  join low key
 *    - `b_marketType`      Uint8Array    1 B  join market type (`0..4`, extensible)
 *    - `b_vendorId`        Uint16Array   2 B  numeric vendor code
 *    - `b_vendorType`      Uint8Array    1 B  `0 DIRECT_EXCHANGE_API | 1 ODDS_FEED | 2 BROKER_CLEARING`
 *    - `b_venueId`         Uint16Array   2 B  `10 KALSHI | 11 POLYMARKET_US | 12 NOVIG (reserved)`
 *    - `b_venueType`       Uint8Array    1 B  `1 PREDICTION_CLOB | 2 P2P_EXCHANGE | 3 AGGREGATOR`
 *    - `b_side`            Uint8Array    1 B  `0 BID | 1 ASK`
 *    - `b_priceCents`      Uint8Array    1 B  strictly `1..99`, sorted ascending per `(hiKey, loKey, marketType, venueId)`
 *    - `b_contracts`       Int32Array    4 B  available contracts at level
 *    - `b_takerRateBps`    Uint16Array   2 B  parabolic coefficient in bps (`700` Kalshi 0.07, `695` Polymarket US)
 *    - `b_makerRateBps`    Int16Array    2 B  signed bps (`+175` fee, `0` free, negative = rebate)
 *    - `b_multiplierBps`   Uint16Array   2 B  `10000 = 1.0x`
 *    - `b_bookAgeMs`       Uint32Array   4 B  age in ms (stale if `> 500` in-play or `> 2000` pregame)
 *    Sum: 4 + 4 + 1 + 2 + 1 + 2 + 1 + 1 + 1 + 4 + 2 + 2 + 2 + 4 = 31 bytes/level.
 */

import type { BetVenueBreakdown } from "./bet_venue_breakdown.ts";
import {
  contractPriceCents,
  contractPriceCentsFromDollars,
  type ContractPriceCents,
} from "./brand.ts";
import type { KalshiOrderbook } from "./kalshi_client.ts";
import type {
  ParsedPolymarketBook,
  PolymarketLevel,
} from "./polymarket_quote.ts";

/* -------------------------------------------------------------------------- */
/* Numeric enum codes (uint8 / uint16 / uint32 bitset)                        */
/* -------------------------------------------------------------------------- */

export const EXPOSURE_VENDOR_ID = Object.freeze({
  FANTASY_402: 1,
  PARTNER_118: 2,
} as const);

export const EXPOSURE_VENDOR_TYPE = Object.freeze({
  PPH_PLATFORM: 0,
  ODDS_FEED: 1,
  BROKER_CLEARING: 2,
  RISK_SURVEILLANCE: 3,
} as const);

export const LIQUIDITY_VENDOR_ID = Object.freeze({
  KALSHI_DIRECT: 10,
  POLYMARKET_US_DIRECT: 11,
} as const);

export const LIQUIDITY_VENDOR_TYPE = Object.freeze({
  DIRECT_EXCHANGE_API: 0,
  ODDS_FEED: 1,
  BROKER_CLEARING: 2,
} as const);

/**
 * Numeric uint16 venue identifiers for SoA columns (`t_venueId` / `b_venueId`).
 * `NOVIG = 12` is a reserved code constant only — no live registry entry and no adapter.
 */
export const SOA_VENUE_ID = Object.freeze({
  FANTASY_402: 1,
  PARTNER_118: 2,
  KALSHI: 10,
  POLYMARKET_US: 11,
  NOVIG: 12,
} as const);

export const SOA_VENUE_TYPE = Object.freeze({
  HOUSE_SPORTSBOOK: 0,
  PREDICTION_CLOB: 1,
  P2P_EXCHANGE: 2,
  AGGREGATOR: 3,
} as const);

export const BOOK_SIDE = Object.freeze({
  BID: 0,
  ASK: 1,
} as const);

export const MARKET_TYPE = Object.freeze({
  ML: 0,
  SPREAD: 1,
  TOTAL: 2,
  TEAM_TOTAL: 3,
  PROP: 4,
} as const);

export const EXPOSURE_FLAGS = Object.freeze({
  IS_LIVE: 1 << 0,
  IS_PARLAY_LEG: 1 << 1,
  SYNDICATE_RING: 1 << 2,
  VENDOR_HALTED: 1 << 3,
} as const);

export const STALE_IN_PLAY_MS = 500;
export const STALE_PREGAME_MS = 2000;

export const KALSHI_TAKER_RATE_BPS = 700;
export const POLYMARKET_US_TAKER_RATE_BPS = 695;
export const DEFAULT_MULTIPLIER_BPS = 10_000;

const INT32_MAX = 0x7fffffff;
const INT32_MAX_BIGINT = BigInt(INT32_MAX);

/* -------------------------------------------------------------------------- */
/* Byte-width constants derived from TypedArray BYTES_PER_ELEMENT             */
/* -------------------------------------------------------------------------- */

export const EXPOSURE_SOA_BYTES_PER_ROW: number =
  Uint32Array.BYTES_PER_ELEMENT + // t_marketHiKey
  Uint32Array.BYTES_PER_ELEMENT + // t_marketLoKey
  Uint8Array.BYTES_PER_ELEMENT + // t_marketType
  Uint16Array.BYTES_PER_ELEMENT + // t_vendorId
  Uint8Array.BYTES_PER_ELEMENT + // t_vendorType
  Uint16Array.BYTES_PER_ELEMENT + // t_venueId
  Uint8Array.BYTES_PER_ELEMENT + // t_venueType
  BigInt64Array.BYTES_PER_ELEMENT + // t_riskCents
  BigInt64Array.BYTES_PER_ELEMENT + // t_winCents
  Int32Array.BYTES_PER_ELEMENT + // t_targetContracts
  Uint16Array.BYTES_PER_ELEMENT + // t_breakevenBps
  Int32Array.BYTES_PER_ELEMENT + // t_lineHundredths
  Uint32Array.BYTES_PER_ELEMENT + // t_flags
  BigInt64Array.BYTES_PER_ELEMENT; // t_updatedMs

export const LIQUIDITY_SOA_BYTES_PER_ROW: number =
  Uint32Array.BYTES_PER_ELEMENT + // b_marketHiKey
  Uint32Array.BYTES_PER_ELEMENT + // b_marketLoKey
  Uint8Array.BYTES_PER_ELEMENT + // b_marketType
  Uint16Array.BYTES_PER_ELEMENT + // b_vendorId
  Uint8Array.BYTES_PER_ELEMENT + // b_vendorType
  Uint16Array.BYTES_PER_ELEMENT + // b_venueId
  Uint8Array.BYTES_PER_ELEMENT + // b_venueType
  Uint8Array.BYTES_PER_ELEMENT + // b_side
  Uint8Array.BYTES_PER_ELEMENT + // b_priceCents
  Int32Array.BYTES_PER_ELEMENT + // b_contracts
  Uint16Array.BYTES_PER_ELEMENT + // b_takerRateBps
  Int16Array.BYTES_PER_ELEMENT + // b_makerRateBps
  Uint16Array.BYTES_PER_ELEMENT + // b_multiplierBps
  Uint32Array.BYTES_PER_ELEMENT; // b_bookAgeMs

/* -------------------------------------------------------------------------- */
/* Key packing & exact bigint risk math                                       */
/* -------------------------------------------------------------------------- */

export function packMarketHiKey(sportId: number, teamId: number): number {
  if (!Number.isInteger(sportId) || sportId < 0 || sportId > 0xffff) {
    throw new RangeError(
      `sportId must be a uint16 integer 0..65535 (got ${String(sportId)})`,
    );
  }
  if (!Number.isInteger(teamId) || teamId < 0 || teamId > 0xffff) {
    throw new RangeError(
      `teamId must be a uint16 integer 0..65535 (got ${String(teamId)})`,
    );
  }
  return (((sportId & 0xffff) << 16) | (teamId & 0xffff)) >>> 0;
}

export function unpackMarketHiKeySportId(hiKey: number): number {
  return (hiKey >>> 16) & 0xffff;
}

export function unpackMarketHiKeyTeamId(hiKey: number): number {
  return hiKey & 0xffff;
}

/**
 * Exact integer bigint computation for `t_targetContracts = round((winCents + riskCents) / 100)`.
 * Uses half-up integer division `(payout + 50n) / 100n` and saturates at `INT32_MAX` (2,147,483,647)
 * so huge bigints never silently wrap negative inside `Int32Array`.
 */
export function computeTargetContracts(
  riskCents: bigint,
  winCents: bigint,
): number {
  if (riskCents < 0n || winCents < 0n) {
    throw new RangeError(
      `riskCents and winCents must be >= 0n (got risk=${riskCents}, win=${winCents})`,
    );
  }
  const payoutCents = winCents + riskCents;
  const rounded = (payoutCents + 50n) / 100n;
  if (rounded >= INT32_MAX_BIGINT) return INT32_MAX;
  return Number(rounded);
}

/**
 * Exact integer bigint computation for `t_breakevenBps = riskCents * 10000 / (winCents + riskCents)`,
 * clamped to `0..10000`. Uses pure bigint math with zero floating-point operations.
 */
export function computeBreakevenBps(
  riskCents: bigint,
  winCents: bigint,
): number {
  if (riskCents < 0n || winCents < 0n) {
    throw new RangeError(
      `riskCents and winCents must be >= 0n (got risk=${riskCents}, win=${winCents})`,
    );
  }
  const payoutCents = winCents + riskCents;
  if (payoutCents === 0n) return 0;
  const raw = (riskCents * 10_000n) / payoutCents;
  if (raw <= 0n) return 0;
  if (raw >= 10_000n) return 10_000;
  return Number(raw);
}

function growUint8(prev: Uint8Array, nextCap: number): Uint8Array {
  const next = new Uint8Array(nextCap);
  next.set(prev);
  return next;
}

function growUint16(prev: Uint16Array, nextCap: number): Uint16Array {
  const next = new Uint16Array(nextCap);
  next.set(prev);
  return next;
}

function growInt16(prev: Int16Array, nextCap: number): Int16Array {
  const next = new Int16Array(nextCap);
  next.set(prev);
  return next;
}

function growUint32(prev: Uint32Array, nextCap: number): Uint32Array {
  const next = new Uint32Array(nextCap);
  next.set(prev);
  return next;
}

function growInt32(prev: Int32Array, nextCap: number): Int32Array {
  const next = new Int32Array(nextCap);
  next.set(prev);
  return next;
}

function growBigInt64(prev: BigInt64Array, nextCap: number): BigInt64Array {
  const next = new BigInt64Array(nextCap);
  next.set(prev);
  return next;
}

/* -------------------------------------------------------------------------- */
/* 1. Exposure/Positions SoA (prefix t_) — 53 bytes/row                       */
/* -------------------------------------------------------------------------- */

export interface ExposureRowInput {
  readonly marketHiKey: number;
  readonly marketLoKey: number;
  readonly marketType: number;
  readonly vendorId: number;
  readonly vendorType: number;
  readonly venueId: number;
  readonly venueType: number;
  readonly riskCents: bigint;
  readonly winCents: bigint;
  readonly lineHundredths: number;
  readonly flags: number;
  readonly updatedMs: bigint;
}

export interface GsliveTallyCellLike {
  readonly riskCents: bigint;
  readonly winCents?: bigint;
  readonly openExposureCents?: bigint;
  readonly marketHiKey?: number;
  readonly marketLoKey?: number;
  readonly marketType?: number;
  readonly lineHundredths?: number;
  readonly flags?: number;
  readonly updatedMs?: bigint;
}

export interface GsliveTallyJoinContext {
  readonly marketHiKey: number;
  readonly marketLoKey: number;
  readonly marketType: number;
  readonly lineHundredths?: number;
  readonly flags?: number;
  readonly updatedMs: bigint;
}

export class ExposurePositionsSoA {
  public static readonly BYTES_PER_ROW = EXPOSURE_SOA_BYTES_PER_ROW;

  public capacity: number;
  public length = 0;

  public t_marketHiKey: Uint32Array;
  public t_marketLoKey: Uint32Array;
  public t_marketType: Uint8Array;
  public t_vendorId: Uint16Array;
  public t_vendorType: Uint8Array;
  public t_venueId: Uint16Array;
  public t_venueType: Uint8Array;
  public t_riskCents: BigInt64Array;
  public t_winCents: BigInt64Array;
  public t_targetContracts: Int32Array;
  public t_breakevenBps: Uint16Array;
  public t_lineHundredths: Int32Array;
  public t_flags: Uint32Array;
  public t_updatedMs: BigInt64Array;

  constructor(initialCapacity = 64) {
    if (!Number.isInteger(initialCapacity) || initialCapacity <= 0) {
      throw new RangeError(
        `ExposurePositionsSoA initialCapacity must be a positive integer (got ${String(initialCapacity)})`,
      );
    }
    this.capacity = initialCapacity;
    this.t_marketHiKey = new Uint32Array(initialCapacity);
    this.t_marketLoKey = new Uint32Array(initialCapacity);
    this.t_marketType = new Uint8Array(initialCapacity);
    this.t_vendorId = new Uint16Array(initialCapacity);
    this.t_vendorType = new Uint8Array(initialCapacity);
    this.t_venueId = new Uint16Array(initialCapacity);
    this.t_venueType = new Uint8Array(initialCapacity);
    this.t_riskCents = new BigInt64Array(initialCapacity);
    this.t_winCents = new BigInt64Array(initialCapacity);
    this.t_targetContracts = new Int32Array(initialCapacity);
    this.t_breakevenBps = new Uint16Array(initialCapacity);
    this.t_lineHundredths = new Int32Array(initialCapacity);
    this.t_flags = new Uint32Array(initialCapacity);
    this.t_updatedMs = new BigInt64Array(initialCapacity);
  }

  private ensureCapacity(required: number): void {
    if (required <= this.capacity) return;
    let nextCap = this.capacity;
    while (nextCap < required) nextCap *= 2;
    this.t_marketHiKey = growUint32(this.t_marketHiKey, nextCap);
    this.t_marketLoKey = growUint32(this.t_marketLoKey, nextCap);
    this.t_marketType = growUint8(this.t_marketType, nextCap);
    this.t_vendorId = growUint16(this.t_vendorId, nextCap);
    this.t_vendorType = growUint8(this.t_vendorType, nextCap);
    this.t_venueId = growUint16(this.t_venueId, nextCap);
    this.t_venueType = growUint8(this.t_venueType, nextCap);
    this.t_riskCents = growBigInt64(this.t_riskCents, nextCap);
    this.t_winCents = growBigInt64(this.t_winCents, nextCap);
    this.t_targetContracts = growInt32(this.t_targetContracts, nextCap);
    this.t_breakevenBps = growUint16(this.t_breakevenBps, nextCap);
    this.t_lineHundredths = growInt32(this.t_lineHundredths, nextCap);
    this.t_flags = growUint32(this.t_flags, nextCap);
    this.t_updatedMs = growBigInt64(this.t_updatedMs, nextCap);
    this.capacity = nextCap;
  }

  /** Zero-allocation hot-path append accepting raw scalar columns. */
  public appendRaw(
    marketHiKey: number,
    marketLoKey: number,
    marketType: number,
    vendorId: number,
    vendorType: number,
    venueId: number,
    venueType: number,
    riskCents: bigint,
    winCents: bigint,
    lineHundredths: number,
    flags: number,
    updatedMs: bigint,
  ): number {
    if (riskCents < 0n || winCents < 0n) {
      throw new RangeError(
        `ExposurePositionsSoA requires riskCents >= 0n and winCents >= 0n (got risk=${riskCents}, win=${winCents})`,
      );
    }
    if (!Number.isInteger(vendorType) || vendorType < 0 || vendorType > 3) {
      throw new RangeError(
        `t_vendorType must be 0..3 (got ${String(vendorType)})`,
      );
    }
    if (!Number.isInteger(venueType) || venueType < 0 || venueType > 3) {
      throw new RangeError(
        `t_venueType must be 0..3 (got ${String(venueType)})`,
      );
    }
    if (!Number.isInteger(marketType) || marketType < 0 || marketType > 255) {
      throw new RangeError(
        `t_marketType must be a uint8 0..255 (got ${String(marketType)})`,
      );
    }

    const idx = this.length;
    this.ensureCapacity(idx + 1);
    this.t_marketHiKey[idx] = marketHiKey >>> 0;
    this.t_marketLoKey[idx] = marketLoKey >>> 0;
    this.t_marketType[idx] = marketType;
    this.t_vendorId[idx] = vendorId & 0xffff;
    this.t_vendorType[idx] = vendorType;
    this.t_venueId[idx] = venueId & 0xffff;
    this.t_venueType[idx] = venueType;
    this.t_riskCents[idx] = riskCents;
    this.t_winCents[idx] = winCents;
    this.t_targetContracts[idx] = computeTargetContracts(riskCents, winCents);
    this.t_breakevenBps[idx] = computeBreakevenBps(riskCents, winCents);
    this.t_lineHundredths[idx] = lineHundredths | 0;
    this.t_flags[idx] = flags >>> 0;
    this.t_updatedMs[idx] = updatedMs;
    this.length = idx + 1;
    return idx;
  }

  public appendRow(row: ExposureRowInput): number {
    return this.appendRaw(
      row.marketHiKey,
      row.marketLoKey,
      row.marketType,
      row.vendorId,
      row.vendorType,
      row.venueId,
      row.venueType,
      row.riskCents,
      row.winCents,
      row.lineHundredths,
      row.flags,
      row.updatedMs,
    );
  }

  /** Read-only adapter from GSLive tally rollup cells (`lib/gslive_tally_rollup.ts`). */
  public appendFromGsliveTallyCells(
    cells: readonly GsliveTallyCellLike[],
    defaults: GsliveTallyJoinContext,
  ): number {
    let added = 0;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]!;
      const winCents =
        cell.winCents ??
        (cell.openExposureCents !== undefined &&
        cell.openExposureCents >= cell.riskCents
          ? cell.openExposureCents - cell.riskCents
          : cell.riskCents);
      this.appendRaw(
        cell.marketHiKey ?? defaults.marketHiKey,
        cell.marketLoKey ?? defaults.marketLoKey,
        cell.marketType ?? defaults.marketType,
        EXPOSURE_VENDOR_ID.PARTNER_118,
        EXPOSURE_VENDOR_TYPE.PPH_PLATFORM,
        SOA_VENUE_ID.PARTNER_118,
        SOA_VENUE_TYPE.HOUSE_SPORTSBOOK,
        cell.riskCents,
        winCents,
        cell.lineHundredths ?? defaults.lineHundredths ?? 0,
        cell.flags ?? defaults.flags ?? 0,
        cell.updatedMs ?? defaults.updatedMs,
      );
      added++;
    }
    return added;
  }

  public hasFlag(row: number, flagMask: number): boolean {
    if (!Number.isInteger(row) || row < 0 || row >= this.length) {
      throw new RangeError(`ExposurePositionsSoA row out of range: ${row}`);
    }
    return (this.t_flags[row]! & flagMask) >>> 0 === flagMask >>> 0;
  }

  public totalRiskCents(venueType?: number): bigint {
    const filter = venueType === undefined ? -1 : venueType;
    let total = 0n;
    for (let i = 0; i < this.length; i++) {
      if (filter !== -1 && this.t_venueType[i] !== filter) continue;
      total += this.t_riskCents[i]!;
    }
    return total;
  }

  public totalWinCents(venueType?: number): bigint {
    const filter = venueType === undefined ? -1 : venueType;
    let total = 0n;
    for (let i = 0; i < this.length; i++) {
      if (filter !== -1 && this.t_venueType[i] !== filter) continue;
      total += this.t_winCents[i]!;
    }
    return total;
  }
}

/* -------------------------------------------------------------------------- */
/* 2. Liquidity/Orderbook SoA (prefix b_) — 31 bytes/level                    */
/* -------------------------------------------------------------------------- */

export interface LiquidityLevelInput {
  readonly marketHiKey: number;
  readonly marketLoKey: number;
  readonly marketType: number;
  readonly vendorId: number;
  readonly vendorType: number;
  readonly venueId: number;
  readonly venueType: number;
  readonly side: number;
  readonly priceCents: ContractPriceCents | number;
  readonly contracts: number;
  readonly takerRateBps: number;
  readonly makerRateBps: number;
  readonly multiplierBps: number;
  readonly bookAgeMs: number;
}

export interface MarketBookAdapterContext {
  readonly marketHiKey: number;
  readonly marketLoKey: number;
  readonly marketType: number;
  readonly makerRateBps?: number;
  readonly multiplierBps?: number;
  readonly bookAgeMs?: number;
}

/**
 * Zero-copy slice handle referencing matching level indices inside a `LiquidityBookSoA`.
 * Can be passed directly to `walkBookWithFees`.
 */
export interface LiquidityBookSlice {
  readonly book: LiquidityBookSoA;
  readonly indices: Uint32Array;
  readonly count: number;
}

export class LiquidityBookSoA {
  public static readonly BYTES_PER_ROW = LIQUIDITY_SOA_BYTES_PER_ROW;

  public capacity: number;
  public length = 0;

  public b_marketHiKey: Uint32Array;
  public b_marketLoKey: Uint32Array;
  public b_marketType: Uint8Array;
  public b_vendorId: Uint16Array;
  public b_vendorType: Uint8Array;
  public b_venueId: Uint16Array;
  public b_venueType: Uint8Array;
  public b_side: Uint8Array;
  public b_priceCents: Uint8Array;
  public b_contracts: Int32Array;
  public b_takerRateBps: Uint16Array;
  public b_makerRateBps: Int16Array;
  public b_multiplierBps: Uint16Array;
  public b_bookAgeMs: Uint32Array;

  constructor(initialCapacity = 64) {
    if (!Number.isInteger(initialCapacity) || initialCapacity <= 0) {
      throw new RangeError(
        `LiquidityBookSoA initialCapacity must be a positive integer (got ${String(initialCapacity)})`,
      );
    }
    this.capacity = initialCapacity;
    this.b_marketHiKey = new Uint32Array(initialCapacity);
    this.b_marketLoKey = new Uint32Array(initialCapacity);
    this.b_marketType = new Uint8Array(initialCapacity);
    this.b_vendorId = new Uint16Array(initialCapacity);
    this.b_vendorType = new Uint8Array(initialCapacity);
    this.b_venueId = new Uint16Array(initialCapacity);
    this.b_venueType = new Uint8Array(initialCapacity);
    this.b_side = new Uint8Array(initialCapacity);
    this.b_priceCents = new Uint8Array(initialCapacity);
    this.b_contracts = new Int32Array(initialCapacity);
    this.b_takerRateBps = new Uint16Array(initialCapacity);
    this.b_makerRateBps = new Int16Array(initialCapacity);
    this.b_multiplierBps = new Uint16Array(initialCapacity);
    this.b_bookAgeMs = new Uint32Array(initialCapacity);
  }

  private ensureCapacity(required: number): void {
    if (required <= this.capacity) return;
    let nextCap = this.capacity;
    while (nextCap < required) nextCap *= 2;
    this.b_marketHiKey = growUint32(this.b_marketHiKey, nextCap);
    this.b_marketLoKey = growUint32(this.b_marketLoKey, nextCap);
    this.b_marketType = growUint8(this.b_marketType, nextCap);
    this.b_vendorId = growUint16(this.b_vendorId, nextCap);
    this.b_vendorType = growUint8(this.b_vendorType, nextCap);
    this.b_venueId = growUint16(this.b_venueId, nextCap);
    this.b_venueType = growUint8(this.b_venueType, nextCap);
    this.b_side = growUint8(this.b_side, nextCap);
    this.b_priceCents = growUint8(this.b_priceCents, nextCap);
    this.b_contracts = growInt32(this.b_contracts, nextCap);
    this.b_takerRateBps = growUint16(this.b_takerRateBps, nextCap);
    this.b_makerRateBps = growInt16(this.b_makerRateBps, nextCap);
    this.b_multiplierBps = growUint16(this.b_multiplierBps, nextCap);
    this.b_bookAgeMs = growUint32(this.b_bookAgeMs, nextCap);
    this.capacity = nextCap;
  }

  /**
   * Compare stored row `idx` against candidate sort key
   * `(hiKey, loKey, marketType, venueId, priceCents, side)`.
   * Guarantees `b_priceCents` is ascending per `(hiKey, loKey, marketType, venueId)`
   * and `(hiKey, loKey, marketType)` groups are contiguous for binary-search joins.
   */
  private compareRowToKey(
    idx: number,
    hiKey: number,
    loKey: number,
    marketType: number,
    venueId: number,
    priceCents: number,
    side: number,
  ): number {
    const dHi = this.b_marketHiKey[idx]! - hiKey;
    if (dHi !== 0) return dHi;
    const dLo = this.b_marketLoKey[idx]! - loKey;
    if (dLo !== 0) return dLo;
    const dMt = this.b_marketType[idx]! - marketType;
    if (dMt !== 0) return dMt;
    const dVenue = this.b_venueId[idx]! - venueId;
    if (dVenue !== 0) return dVenue;
    const dPrice = this.b_priceCents[idx]! - priceCents;
    if (dPrice !== 0) return dPrice;
    return this.b_side[idx]! - side;
  }

  /**
   * Zero-allocation hot-path insert maintaining ascending `b_priceCents` order per
   * `(b_marketHiKey, b_marketLoKey, b_marketType, b_venueId)` via in-place `copyWithin`.
   */
  public appendRaw(
    marketHiKey: number,
    marketLoKey: number,
    marketType: number,
    vendorId: number,
    vendorType: number,
    venueId: number,
    venueType: number,
    side: number,
    priceCents: ContractPriceCents | number,
    contracts: number,
    takerRateBps: number,
    makerRateBps: number,
    multiplierBps: number,
    bookAgeMs: number,
  ): number {
    const validatedPrice = contractPriceCents(priceCents);
    if (!Number.isInteger(vendorType) || vendorType < 0 || vendorType > 2) {
      throw new RangeError(
        `b_vendorType must be 0..2 (got ${String(vendorType)})`,
      );
    }
    if (!Number.isInteger(venueType) || venueType < 1 || venueType > 3) {
      throw new RangeError(
        `b_venueType must be 1..3 (got ${String(venueType)})`,
      );
    }
    if (side !== BOOK_SIDE.BID && side !== BOOK_SIDE.ASK) {
      throw new RangeError(
        `b_side must be 0 (BID) or 1 (ASK) (got ${String(side)})`,
      );
    }
    if (!Number.isInteger(marketType) || marketType < 0 || marketType > 255) {
      throw new RangeError(
        `b_marketType must be a uint8 0..255 (got ${String(marketType)})`,
      );
    }
    if (!Number.isFinite(contracts) || contracts < 0 || contracts > INT32_MAX) {
      throw new RangeError(
        `b_contracts must be in 0..${INT32_MAX} (got ${String(contracts)})`,
      );
    }
    if (!Number.isFinite(bookAgeMs) || bookAgeMs < 0) {
      throw new RangeError(
        `b_bookAgeMs must be >= 0 (got ${String(bookAgeMs)})`,
      );
    }

    const hi = marketHiKey >>> 0;
    const lo = marketLoKey >>> 0;
    const vId = venueId & 0xffff;
    const n = this.length;
    this.ensureCapacity(n + 1);

    let pos = n;
    if (
      n > 0 &&
      this.compareRowToKey(
        n - 1,
        hi,
        lo,
        marketType,
        vId,
        validatedPrice,
        side,
      ) > 0
    ) {
      let left = 0;
      let right = n;
      while (left < right) {
        const mid = (left + right) >>> 1;
        if (
          this.compareRowToKey(
            mid,
            hi,
            lo,
            marketType,
            vId,
            validatedPrice,
            side,
          ) <= 0
        ) {
          left = mid + 1;
        } else {
          right = mid;
        }
      }
      pos = left;
      this.b_marketHiKey.copyWithin(pos + 1, pos, n);
      this.b_marketLoKey.copyWithin(pos + 1, pos, n);
      this.b_marketType.copyWithin(pos + 1, pos, n);
      this.b_vendorId.copyWithin(pos + 1, pos, n);
      this.b_vendorType.copyWithin(pos + 1, pos, n);
      this.b_venueId.copyWithin(pos + 1, pos, n);
      this.b_venueType.copyWithin(pos + 1, pos, n);
      this.b_side.copyWithin(pos + 1, pos, n);
      this.b_priceCents.copyWithin(pos + 1, pos, n);
      this.b_contracts.copyWithin(pos + 1, pos, n);
      this.b_takerRateBps.copyWithin(pos + 1, pos, n);
      this.b_makerRateBps.copyWithin(pos + 1, pos, n);
      this.b_multiplierBps.copyWithin(pos + 1, pos, n);
      this.b_bookAgeMs.copyWithin(pos + 1, pos, n);
    }

    this.b_marketHiKey[pos] = hi;
    this.b_marketLoKey[pos] = lo;
    this.b_marketType[pos] = marketType;
    this.b_vendorId[pos] = vendorId & 0xffff;
    this.b_vendorType[pos] = vendorType;
    this.b_venueId[pos] = vId;
    this.b_venueType[pos] = venueType;
    this.b_side[pos] = side;
    this.b_priceCents[pos] = validatedPrice;
    this.b_contracts[pos] = Math.trunc(contracts);
    this.b_takerRateBps[pos] = takerRateBps & 0xffff;
    this.b_makerRateBps[pos] = Math.trunc(makerRateBps);
    this.b_multiplierBps[pos] = multiplierBps & 0xffff;
    this.b_bookAgeMs[pos] = Math.trunc(bookAgeMs) >>> 0;
    this.length = n + 1;
    return pos;
  }

  public appendLevel(level: LiquidityLevelInput): number {
    return this.appendRaw(
      level.marketHiKey,
      level.marketLoKey,
      level.marketType,
      level.vendorId,
      level.vendorType,
      level.venueId,
      level.venueType,
      level.side,
      level.priceCents,
      level.contracts,
      level.takerRateBps,
      level.makerRateBps,
      level.multiplierBps,
      level.bookAgeMs,
    );
  }

  /**
   * Read-only staleness check: stale if `b_bookAgeMs[row] > 500` in-play
   * or `b_bookAgeMs[row] > 2000` pregame.
   */
  public isStale(row: number, inPlay: boolean): boolean {
    if (!Number.isInteger(row) || row < 0 || row >= this.length) {
      throw new RangeError(`LiquidityBookSoA row out of range: ${row}`);
    }
    return (
      this.b_bookAgeMs[row]! > (inPlay ? STALE_IN_PLAY_MS : STALE_PREGAME_MS)
    );
  }

  /** Read-only adapter from a parsed Polymarket CLOB book (`lib/polymarket_quote.ts`). */
  public appendPolymarketBook(
    ctx: MarketBookAdapterContext,
    book: ParsedPolymarketBook,
  ): number {
    const makerRateBps = ctx.makerRateBps ?? 0;
    const multiplierBps = ctx.multiplierBps ?? DEFAULT_MULTIPLIER_BPS;
    const bookAgeMs = ctx.bookAgeMs ?? 0;
    let added = 0;
    for (let i = 0; i < book.bids.length; i++) {
      const level = book.bids[i]!;
      const priceCents = contractPriceCentsFromDollars(level.price);
      if (priceCents === null) continue;
      this.appendRaw(
        ctx.marketHiKey,
        ctx.marketLoKey,
        ctx.marketType,
        LIQUIDITY_VENDOR_ID.POLYMARKET_US_DIRECT,
        LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
        SOA_VENUE_ID.POLYMARKET_US,
        SOA_VENUE_TYPE.PREDICTION_CLOB,
        BOOK_SIDE.BID,
        priceCents,
        Math.floor(level.size),
        POLYMARKET_US_TAKER_RATE_BPS,
        makerRateBps,
        multiplierBps,
        bookAgeMs,
      );
      added++;
    }
    for (let i = 0; i < book.asks.length; i++) {
      const level = book.asks[i]!;
      const priceCents = contractPriceCentsFromDollars(level.price);
      if (priceCents === null) continue;
      this.appendRaw(
        ctx.marketHiKey,
        ctx.marketLoKey,
        ctx.marketType,
        LIQUIDITY_VENDOR_ID.POLYMARKET_US_DIRECT,
        LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
        SOA_VENUE_ID.POLYMARKET_US,
        SOA_VENUE_TYPE.PREDICTION_CLOB,
        BOOK_SIDE.ASK,
        priceCents,
        Math.floor(level.size),
        POLYMARKET_US_TAKER_RATE_BPS,
        makerRateBps,
        multiplierBps,
        bookAgeMs,
      );
      added++;
    }
    return added;
  }

  /**
   * Read-only adapter from a Kalshi public order book (`lib/kalshi_client.ts`).
   * Resting `yes` bids stay BIDs; resting `no` bids map to implied YES ASKs at `100 - noBidCents`.
   */
  public appendKalshiOrderbook(
    ctx: MarketBookAdapterContext,
    book: KalshiOrderbook,
  ): number {
    const makerRateBps = ctx.makerRateBps ?? 0;
    const multiplierBps = ctx.multiplierBps ?? DEFAULT_MULTIPLIER_BPS;
    const bookAgeMs = ctx.bookAgeMs ?? 0;
    let added = 0;
    for (let i = 0; i < book.yes.length; i++) {
      const level = book.yes[i]!;
      const priceCents = contractPriceCentsFromDollars(level.price);
      if (priceCents === null) continue;
      this.appendRaw(
        ctx.marketHiKey,
        ctx.marketLoKey,
        ctx.marketType,
        LIQUIDITY_VENDOR_ID.KALSHI_DIRECT,
        LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
        SOA_VENUE_ID.KALSHI,
        SOA_VENUE_TYPE.PREDICTION_CLOB,
        BOOK_SIDE.BID,
        priceCents,
        Math.floor(level.size),
        KALSHI_TAKER_RATE_BPS,
        makerRateBps,
        multiplierBps,
        bookAgeMs,
      );
      added++;
    }
    for (let i = 0; i < book.no.length; i++) {
      const level = book.no[i]!;
      const noBidCents = contractPriceCentsFromDollars(level.price);
      if (noBidCents === null) continue;
      const askCents = 100 - noBidCents;
      if (askCents < 1 || askCents > 99) continue;
      this.appendRaw(
        ctx.marketHiKey,
        ctx.marketLoKey,
        ctx.marketType,
        LIQUIDITY_VENDOR_ID.KALSHI_DIRECT,
        LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
        SOA_VENUE_ID.KALSHI,
        SOA_VENUE_TYPE.PREDICTION_CLOB,
        BOOK_SIDE.ASK,
        contractPriceCents(askCents),
        Math.floor(level.size),
        KALSHI_TAKER_RATE_BPS,
        makerRateBps,
        multiplierBps,
        bookAgeMs,
      );
      added++;
    }
    return added;
  }

  /** Read-only adapter from a `BetVenueBreakdown` Kalshi book snapshot (`lib/bet_venue_breakdown.ts`). */
  public appendBetVenueBreakdown(
    ctx: MarketBookAdapterContext,
    breakdown: BetVenueBreakdown,
  ): number {
    const kalshiBook = breakdown.kalshi.book;
    if (kalshiBook === null) return 0;
    return this.appendKalshiOrderbook(ctx, kalshiBook);
  }

  /**
   * Binary-search lower bound for `(hiKey, loKey, marketType)` in the sorted table.
   */
  private lowerBoundMarket(
    hiKey: number,
    loKey: number,
    marketType: number,
  ): number {
    const hi = hiKey >>> 0;
    const lo = loKey >>> 0;
    let left = 0;
    let right = this.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      const mHi = this.b_marketHiKey[mid]!;
      const mLo = this.b_marketLoKey[mid]!;
      const mType = this.b_marketType[mid]!;
      if (
        mHi < hi ||
        (mHi === hi && (mLo < lo || (mLo === lo && mType < marketType)))
      ) {
        left = mid + 1;
      } else {
        right = mid;
      }
    }
    return left;
  }

  /**
   * Read-only zero-allocation join: writes matching level indices for
   * `(hiKey, loKey, marketType)` into caller-owned `outIndices` and returns the count written.
   */
  public findMatchingLevelsInto(
    hiKey: number,
    loKey: number,
    marketType: number,
    outIndices: Uint32Array,
    sideFilter?: number,
    venueIdFilter?: number,
  ): number {
    const hi = hiKey >>> 0;
    const lo = loKey >>> 0;
    const start = this.lowerBoundMarket(hi, lo, marketType);
    const sideTarget = sideFilter === undefined ? -1 : sideFilter;
    const venueTarget = venueIdFilter === undefined ? -1 : venueIdFilter;
    let count = 0;
    for (let i = start; i < this.length; i++) {
      if (
        this.b_marketHiKey[i] !== hi ||
        this.b_marketLoKey[i] !== lo ||
        this.b_marketType[i] !== marketType
      ) {
        break;
      }
      if (sideTarget !== -1 && this.b_side[i] !== sideTarget) continue;
      if (venueTarget !== -1 && this.b_venueId[i] !== venueTarget) continue;
      if (count < outIndices.length) {
        outIndices[count] = i;
      }
      count++;
    }
    return count;
  }

  /**
   * Read-only zero-allocation join for an exposure row against this book on
   * `(t_marketHiKey, t_marketLoKey, t_marketType)`.
   */
  public joinExposureRowInto(
    exposure: ExposurePositionsSoA,
    exposureRow: number,
    outIndices: Uint32Array,
    sideFilter?: number,
    venueIdFilter?: number,
  ): number {
    if (
      !Number.isInteger(exposureRow) ||
      exposureRow < 0 ||
      exposureRow >= exposure.length
    ) {
      throw new RangeError(
        `ExposurePositionsSoA row out of range: ${exposureRow}`,
      );
    }
    return this.findMatchingLevelsInto(
      exposure.t_marketHiKey[exposureRow]!,
      exposure.t_marketLoKey[exposureRow]!,
      exposure.t_marketType[exposureRow]!,
      outIndices,
      sideFilter,
      venueIdFilter,
    );
  }

  /**
   * Convenience read-only join returning a `LiquidityBookSlice` ready for `walkBookWithFees`.
   */
  public joinExposureRowSlice(
    exposure: ExposurePositionsSoA,
    exposureRow: number,
    sideFilter?: number,
    venueIdFilter?: number,
  ): LiquidityBookSlice {
    if (
      !Number.isInteger(exposureRow) ||
      exposureRow < 0 ||
      exposureRow >= exposure.length
    ) {
      throw new RangeError(
        `ExposurePositionsSoA row out of range: ${exposureRow}`,
      );
    }
    const hi = exposure.t_marketHiKey[exposureRow]!;
    const lo = exposure.t_marketLoKey[exposureRow]!;
    const mt = exposure.t_marketType[exposureRow]!;
    const scratch = new Uint32Array(0);
    const total = this.findMatchingLevelsInto(
      hi,
      lo,
      mt,
      scratch,
      sideFilter,
      venueIdFilter,
    );
    const indices = new Uint32Array(total);
    this.findMatchingLevelsInto(hi, lo, mt, indices, sideFilter, venueIdFilter);
    return { book: this, indices, count: total };
  }

  /** Total contract count across stored levels, optionally filtered by side and/or venueType. */
  public totalContracts(side?: number, venueType?: number): number {
    const sideTarget = side === undefined ? -1 : side;
    const typeTarget = venueType === undefined ? -1 : venueType;
    let total = 0;
    for (let i = 0; i < this.length; i++) {
      if (sideTarget !== -1 && this.b_side[i] !== sideTarget) continue;
      if (typeTarget !== -1 && this.b_venueType[i] !== typeTarget) continue;
      total += this.b_contracts[i]!;
    }
    return total;
  }

  /** Export ask levels sorted ascending by price (in dollars) for `walkBook` / `walkBookWithFees`. */
  public toAskLevelsForWalk(
    hiKey?: number,
    loKey?: number,
    marketType?: number,
  ): PolymarketLevel[] {
    const out: PolymarketLevel[] = [];
    for (let i = 0; i < this.length; i++) {
      if (this.b_side[i] !== BOOK_SIDE.ASK) continue;
      if (hiKey !== undefined && this.b_marketHiKey[i] !== hiKey >>> 0) {
        continue;
      }
      if (loKey !== undefined && this.b_marketLoKey[i] !== loKey >>> 0) {
        continue;
      }
      if (marketType !== undefined && this.b_marketType[i] !== marketType) {
        continue;
      }
      out.push({
        price: this.b_priceCents[i]! / 100,
        size: this.b_contracts[i]!,
      });
    }
    out.sort((a, b) => a.price - b.price);
    return out;
  }
}
