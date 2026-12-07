/**
 * @file lib/book_walk_fees.ts
 * @description Display-only, read-only fee-aware order-book walk helpers.
 *
 * Extracted from `lib/execution_decision.ts` so the execution decision engine stays
 * untouched. Supports both legacy `PolymarketLevel[]` walks (wrapping `walkBook`)
 * and normalized `LiquidityBookSlice` walks with venue-aware parabolic taker fees.
 *
 * Parabolic fee formula:
 *   `rawFeeUsd = (takerRateBps * multiplierBps / 1e8) * C * P * (1 - P)`
 * where `C` is contracts filled at price `P = priceCents / 100`.
 *
 * Documented rounding schedules:
 *  - `kalshi_centicent`: Kalshi Fee Schedule (effective 2026-07-07,
 *    https://kalshi.com/docs/kalshi-fee-schedule.pdf) — direct member accounts round
 *    `fee + positionCost` up to a centicent ($0.0001). For integer-cent prices and
 *    integer contracts, `positionCost` is already whole cents, so this equals ceiling
 *    the fee up to $0.0001.
 *  - `kalshi_cent`: Kalshi Fee Schedule (effective 2026-07-07,
 *    https://kalshi.com/docs/kalshi-fee-schedule.pdf, General Trading Fees Table /
 *    FCM-cleared accounts) — rounds up to the next whole cent ($0.01).
 *  - `polymarket_us_half_even`: Polymarket US Fee Schedule (QCX LLC, effective
 *    2026-11-25, https://docs.polymarket.us/fees; CFTC filing PMX-2026-63) — rounds
 *    to the nearest cent ($0.01) using half-to-even (banker's rounding).
 *  - `ceil_cent`: Approximation for venues without a verified rounding specification —
 *    conservatively rounds up to the next whole cent ($0.01).
 */

import { walkBook, type BookWalk } from "./execution_decision.ts";
import type { PolymarketLevel } from "./polymarket_quote.ts";
import {
  BOOK_SIDE,
  SOA_VENUE_ID,
  type LiquidityBookSlice,
} from "./venue_book_soa.ts";

export type ParabolicFeeRoundingMode =
  "kalshi_centicent" | "kalshi_cent" | "polymarket_us_half_even" | "ceil_cent";

export const FEE_ROUNDING_SOURCES: Readonly<
  Record<ParabolicFeeRoundingMode, string>
> = Object.freeze({
  kalshi_centicent:
    "Kalshi Fee Schedule (effective 2026-07-07, https://kalshi.com/docs/kalshi-fee-schedule.pdf): direct-member accounts round fee + positionCost up to $0.0001 (centicent).",
  kalshi_cent:
    "Kalshi Fee Schedule (effective 2026-07-07, https://kalshi.com/docs/kalshi-fee-schedule.pdf, General Trading Fees Table / FCM accounts): rounds up to $0.01 (whole cent).",
  polymarket_us_half_even:
    "Polymarket US Fee Schedule (QCX LLC, effective 2026-11-25, https://docs.polymarket.us/fees; CFTC PMX-2026-63): rounds to nearest $0.01 using half-to-even (banker's rounding).",
  ceil_cent:
    "Approximation (no documented venue rounding schedule): conservative ceiling to next whole cent ($0.01).",
});

export function defaultRoundingForVenueId(
  venueId: number,
): ParabolicFeeRoundingMode {
  if (venueId === SOA_VENUE_ID.KALSHI) return "kalshi_centicent";
  if (venueId === SOA_VENUE_ID.POLYMARKET_US) return "polymarket_us_half_even";
  return "ceil_cent";
}

const TEN_POW_8 = 100_000_000n;
const TEN_POW_10 = 10_000_000_000n;

function roundHalfEvenDiv(numerator: bigint, divisor: bigint): bigint {
  const q = numerator / divisor;
  const r = numerator % divisor;
  const twiceR = r * 2n;
  if (twiceR > divisor) return q + 1n;
  if (twiceR < divisor) return q;
  return q % 2n === 1n ? q + 1n : q;
}

/**
 * Compute parabolic taker fee in USD for `contracts` filled at `priceCents` (`1..99`):
 *   `raw = (takerRateBps * multiplierBps / 1e8) * C * P * (1 - P)`
 *
 * Uses exact `bigint` integer arithmetic for integer contract counts to eliminate
 * IEEE-754 boundary drift (e.g. `0.07 * 1 * 0.50 * 0.50` stays exact `$0.0175`).
 */
export function computeParabolicFeeUsd(
  contracts: number,
  priceCents: number,
  takerRateBps: number,
  multiplierBps: number,
  rounding: ParabolicFeeRoundingMode,
): number {
  if (
    !Number.isFinite(contracts) ||
    contracts <= 0 ||
    !Number.isFinite(priceCents) ||
    priceCents <= 0 ||
    priceCents >= 100 ||
    !Number.isFinite(takerRateBps) ||
    takerRateBps <= 0 ||
    !Number.isFinite(multiplierBps) ||
    multiplierBps <= 0
  ) {
    return 0;
  }

  if (
    Number.isInteger(contracts) &&
    Number.isInteger(priceCents) &&
    Number.isInteger(takerRateBps) &&
    Number.isInteger(multiplierBps)
  ) {
    // Exact numerator scaled by 10^12:
    // (takerRateBps / 1e4) * (multiplierBps / 1e4) * C * (p / 100) * ((100 - p) / 100)
    const num =
      BigInt(takerRateBps) *
      BigInt(multiplierBps) *
      BigInt(contracts) *
      BigInt(priceCents) *
      BigInt(100 - priceCents);
    if (num === 0n) return 0;

    switch (rounding) {
      case "kalshi_centicent": {
        const centicents = (num + TEN_POW_8 - 1n) / TEN_POW_8;
        return Number(centicents) / 10_000;
      }
      case "kalshi_cent":
      case "ceil_cent": {
        const cents = (num + TEN_POW_10 - 1n) / TEN_POW_10;
        return Number(cents) / 100;
      }
      case "polymarket_us_half_even": {
        const cents = roundHalfEvenDiv(num, TEN_POW_10);
        return Number(cents) / 100;
      }
    }
  }

  const p = priceCents / 100;
  const rawUsd =
    ((takerRateBps * multiplierBps) / 1e8) * contracts * p * (1 - p);
  switch (rounding) {
    case "kalshi_centicent":
      return Math.ceil((rawUsd - 1e-12) * 10_000) / 10_000;
    case "kalshi_cent":
    case "ceil_cent":
      return Math.ceil((rawUsd - 1e-12) * 100) / 100;
    case "polymarket_us_half_even": {
      const scaled = rawUsd * 100;
      const floored = Math.floor(scaled);
      const frac = scaled - floored;
      if (Math.abs(frac - 0.5) < 1e-12) {
        return (floored % 2 === 0 ? floored : floored + 1) / 100;
      }
      return Math.round(scaled) / 100;
    }
  }
}

export interface BookWalkFeeOptions {
  /** Flat taker fee in basis points applied to gross notional cost (`costUsd * takerFeeBps / 10_000`). */
  readonly takerFeeBps?: number;
  /** Exchange commission in basis points applied to potential net winnings (`max(0, contracts - costUsd) * commissionBps / 10_000`). */
  readonly commissionBps?: number;
}

export interface BookWalkWithFees {
  readonly gross: BookWalk;
  readonly filledSize: number;
  readonly vwap: number | null;
  readonly effectiveVwap: number | null;
  readonly grossCostUsd: number;
  readonly takerFeeUsd: number;
  readonly expectedWinCommissionUsd: number;
  readonly totalCostUsd: number;
  readonly totalFeesUsd: number;
  readonly takerFeeBps: number;
  readonly commissionBps: number;
}

export interface SoaBookWalkOptions {
  /** Override rounding mode; defaults per level using `defaultRoundingForVenueId(b_venueId)`. */
  readonly rounding?: ParabolicFeeRoundingMode;
  /** Optional commission in bps applied to potential net winnings (`max(0, filledContracts - grossCostUsd)`). */
  readonly commissionBps?: number;
  /** Interpret `size` as contract count (`"contracts"`, default) or dollar budget (`"usd"`). */
  readonly sizeUnit?: "contracts" | "usd";
  /** Restrict walk to ASK levels (`b_side === 1`, default `true`). */
  readonly requireAskSide?: boolean;
  /** When set, report staleness against in-play (500ms) vs pregame (2000ms) threshold. */
  readonly inPlay?: boolean;
}

export interface SoaBookWalkWithFees {
  readonly filledContracts: number;
  readonly filledSize: number;
  readonly depthContracts: number;
  readonly grossCostUsd: number;
  readonly vwap: number | null;
  readonly effectiveVwap: number | null;
  readonly parabolicTakerFeeUsd: number;
  readonly perContractFeeUsd: number | null;
  readonly expectedWinCommissionUsd: number;
  readonly totalCostUsd: number;
  readonly totalFeesUsd: number;
  readonly bestPriceCents: number | null;
  readonly lastPriceCents: number | null;
  readonly staleLevelsEncountered: number;
  readonly roundingModes: readonly ParabolicFeeRoundingMode[];
  readonly feeRoundingSources: readonly string[];
}

function isLiquidityBookSlice(
  book: readonly PolymarketLevel[] | LiquidityBookSlice,
): book is LiquidityBookSlice {
  return !Array.isArray(book);
}

function walkPolymarketLevelsWithFees(
  asks: readonly PolymarketLevel[],
  budgetUsd: number,
  options: BookWalkFeeOptions = {},
): BookWalkWithFees {
  const gross = walkBook(asks, budgetUsd);
  const takerFeeBps =
    typeof options.takerFeeBps === "number" &&
    Number.isFinite(options.takerFeeBps) &&
    options.takerFeeBps > 0
      ? options.takerFeeBps
      : 0;
  const commissionBps =
    typeof options.commissionBps === "number" &&
    Number.isFinite(options.commissionBps) &&
    options.commissionBps > 0
      ? options.commissionBps
      : 0;

  const grossCostUsd = gross.costUsd;
  const takerFeeUsd = (grossCostUsd * takerFeeBps) / 10_000;
  const potentialNetWinUsd = Math.max(0, gross.contracts - grossCostUsd);
  const expectedWinCommissionUsd =
    (potentialNetWinUsd * commissionBps) / 10_000;
  const totalCostUsd = grossCostUsd + takerFeeUsd;
  const totalFeesUsd = takerFeeUsd + expectedWinCommissionUsd;

  return {
    gross,
    filledSize: gross.contracts,
    vwap: gross.avgPrice,
    effectiveVwap: gross.contracts > 0 ? totalCostUsd / gross.contracts : null,
    grossCostUsd,
    takerFeeUsd,
    expectedWinCommissionUsd,
    totalCostUsd,
    totalFeesUsd,
    takerFeeBps,
    commissionBps,
  };
}

function walkSoaSliceWithFees(
  slice: LiquidityBookSlice,
  size: number,
  options: SoaBookWalkOptions = {},
): SoaBookWalkWithFees {
  const { book, indices, count } = slice;
  const n = Math.min(count, indices.length);
  const requireAsk = options.requireAskSide !== false;
  const sizeUnit = options.sizeUnit ?? "contracts";
  const inPlay = options.inPlay ?? false;
  const commissionBps =
    typeof options.commissionBps === "number" &&
    Number.isFinite(options.commissionBps) &&
    options.commissionBps > 0
      ? options.commissionBps
      : 0;

  // Gather eligible level indices and sort ascending by priceCents (needed when a slice spans >1 venue).
  const eligible: number[] = [];
  let depthContracts = 0;
  for (let i = 0; i < n; i++) {
    const row = indices[i]!;
    if (row < 0 || row >= book.length) continue;
    if (requireAsk && book.b_side[row] !== BOOK_SIDE.ASK) continue;
    const contracts = book.b_contracts[row]!;
    if (contracts <= 0) continue;
    eligible.push(row);
    depthContracts += contracts;
  }
  eligible.sort(
    (a, b) => book.b_priceCents[a]! - book.b_priceCents[b]! || a - b,
  );

  const bestPriceCents =
    eligible.length > 0 ? book.b_priceCents[eligible[0]!]! : null;

  if (!Number.isFinite(size) || size <= 0 || eligible.length === 0) {
    return {
      filledContracts: 0,
      filledSize: 0,
      depthContracts,
      grossCostUsd: 0,
      vwap: null,
      effectiveVwap: null,
      parabolicTakerFeeUsd: 0,
      perContractFeeUsd: null,
      expectedWinCommissionUsd: 0,
      totalCostUsd: 0,
      totalFeesUsd: 0,
      bestPriceCents,
      lastPriceCents: null,
      staleLevelsEncountered: 0,
      roundingModes: [],
      feeRoundingSources: [],
    };
  }

  let remaining = size;
  let filledContracts = 0;
  let grossCostUsd = 0;
  let parabolicTakerFeeUsd = 0;
  let lastPriceCents: number | null = null;
  let staleLevelsEncountered = 0;
  const roundingModeList: ParabolicFeeRoundingMode[] = [];
  const sourceList: string[] = [];

  for (let i = 0; i < eligible.length; i++) {
    if (remaining <= 0) break;
    const row = eligible[i]!;
    const priceCents = book.b_priceCents[row]!;
    const priceUsd = priceCents / 100;
    const avail = book.b_contracts[row]!;
    const take =
      sizeUnit === "contracts"
        ? Math.min(avail, remaining)
        : Math.min(avail, remaining / priceUsd);
    if (take <= 0) continue;

    if (book.isStale(row, inPlay)) staleLevelsEncountered++;

    const rounding =
      options.rounding ?? defaultRoundingForVenueId(book.b_venueId[row]!);
    if (!roundingModeList.includes(rounding)) {
      roundingModeList.push(rounding);
      sourceList.push(FEE_ROUNDING_SOURCES[rounding]);
    }

    const levelCostUsd = take * priceUsd;
    const levelFeeUsd = computeParabolicFeeUsd(
      take,
      priceCents,
      book.b_takerRateBps[row]!,
      book.b_multiplierBps[row]!,
      rounding,
    );

    filledContracts += take;
    grossCostUsd += levelCostUsd;
    parabolicTakerFeeUsd += levelFeeUsd;
    lastPriceCents = priceCents;
    remaining -= sizeUnit === "contracts" ? take : levelCostUsd;
  }

  const potentialNetWinUsd = Math.max(0, filledContracts - grossCostUsd);
  const expectedWinCommissionUsd =
    (potentialNetWinUsd * commissionBps) / 10_000;
  const totalCostUsd = grossCostUsd + parabolicTakerFeeUsd;
  const totalFeesUsd = parabolicTakerFeeUsd + expectedWinCommissionUsd;

  return {
    filledContracts,
    filledSize: filledContracts,
    depthContracts,
    grossCostUsd,
    vwap: filledContracts > 0 ? grossCostUsd / filledContracts : null,
    effectiveVwap: filledContracts > 0 ? totalCostUsd / filledContracts : null,
    parabolicTakerFeeUsd,
    perContractFeeUsd:
      filledContracts > 0 ? parabolicTakerFeeUsd / filledContracts : null,
    expectedWinCommissionUsd,
    totalCostUsd,
    totalFeesUsd,
    bestPriceCents,
    lastPriceCents,
    staleLevelsEncountered,
    roundingModes: roundingModeList,
    feeRoundingSources: sourceList,
  };
}

/**
 * Display-only fee-aware ask-side book walk.
 *
 * - Given `readonly PolymarketLevel[]`, wraps `walkBook` with flat `takerFeeBps` / `commissionBps`.
 * - Given a `LiquidityBookSlice` from `LiquidityBookSoA`, walks levels in ascending price order
 *   and computes venue-aware parabolic taker fees `ceil(takerRateBps * multiplierBps / 1e8 * C * P * (1-P))`
 *   using each venue's documented rounding rule.
 */
export function walkBookWithFees(
  asks: readonly PolymarketLevel[],
  budgetUsd: number,
  options?: BookWalkFeeOptions,
): BookWalkWithFees;
export function walkBookWithFees(
  slice: LiquidityBookSlice,
  size: number,
  options?: SoaBookWalkOptions,
): SoaBookWalkWithFees;
export function walkBookWithFees(
  book: readonly PolymarketLevel[] | LiquidityBookSlice,
  size: number,
  options?: BookWalkFeeOptions | SoaBookWalkOptions,
): BookWalkWithFees | SoaBookWalkWithFees {
  if (isLiquidityBookSlice(book)) {
    return walkSoaSliceWithFees(book, size, options as SoaBookWalkOptions);
  }
  return walkPolymarketLevelsWithFees(
    book,
    size,
    options as BookWalkFeeOptions,
  );
}
