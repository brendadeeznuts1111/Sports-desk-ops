/**
 * @file lib/venue_book_soa.ts
 * @description Read-only normalized Structure-of-Arrays (SoA) column stores for cross-venue
 * exposure and order-book depth.
 *
 * Keeps contiguous TypedArray columns for both:
 *  1. House-banked sportsbook ticket exposure (`SportsbookExposureSoA`: `riskCents`,
 *     `openExposureCents`, `ticketCount`, `gameKeyId`, `marketKeyId`, `venueType`, `venueId`)
 *  2. Exchange L2 book levels (`ExchangeBookLevelsSoA`: `priceCents`, `size`, `side`,
 *     `marketKeyId`, `venueType`, `venueId`)
 *
 * Aggregation paths allocate zero `Map`/`Set`/`boolean[]` collections.
 */

import {
  contractCount,
  contractPriceCents,
  contractPriceCentsFromDollars,
  type ContractCount,
  type ContractPriceCents,
} from "./brand.ts";
import {
  VENUE_REGISTRY,
  type VenueId,
  type VenueType,
} from "./domain_venue_registry.ts";
import type { KalshiOrderbook } from "./kalshi_client.ts";
import type {
  ParsedPolymarketBook,
  PolymarketLevel,
} from "./polymarket_quote.ts";
import type { BetVenueBreakdown } from "./bet_venue_breakdown.ts";

const VENUE_ID_BY_CODE: readonly VenueId[] = Object.freeze([
  "f402",
  "gslive_partner118",
  "polymarket",
  "kalshi",
  "desk",
  "lakehouse",
]);

const VENUE_ID_CODE: Readonly<Record<VenueId, number>> = Object.freeze({
  f402: 0,
  gslive_partner118: 1,
  polymarket: 2,
  kalshi: 3,
  desk: 4,
  lakehouse: 5,
});

const VENUE_TYPE_BY_CODE: readonly VenueType[] = Object.freeze([
  "house_banked_sportsbook",
  "clob_prediction_market",
  "p2p_exchange",
  "broker_aggregator",
  "internal",
]);

const VENUE_TYPE_CODE: Readonly<Record<VenueType, number>> = Object.freeze({
  house_banked_sportsbook: 0,
  clob_prediction_market: 1,
  p2p_exchange: 2,
  broker_aggregator: 3,
  internal: 4,
});

export type ExchangeBookSide = "bid" | "ask" | "back" | "lay";

const BOOK_SIDE_BY_CODE: readonly ExchangeBookSide[] = Object.freeze([
  "bid",
  "ask",
  "back",
  "lay",
]);

const BOOK_SIDE_CODE: Readonly<Record<ExchangeBookSide, number>> =
  Object.freeze({
    bid: 0,
    ask: 1,
    back: 2,
    lay: 3,
  });

export interface SportsbookExposureRowInput {
  readonly venueId: VenueId;
  readonly venueType?: VenueType;
  readonly gameKey: string;
  readonly marketKey: string;
  readonly riskCents: bigint;
  readonly openExposureCents: bigint;
  readonly ticketCount: number;
}

export interface SportsbookExposureRowView {
  readonly venueId: VenueId;
  readonly venueType: VenueType;
  readonly gameKey: string;
  readonly marketKey: string;
  readonly riskCents: bigint;
  readonly openExposureCents: bigint;
  readonly ticketCount: number;
}

export interface GsliveTallyCellLike {
  readonly channel: string;
  readonly riskCents: bigint;
  readonly openExposureCents?: bigint;
  readonly ticketCount: number;
  readonly gameKey?: string;
  readonly marketKey?: string;
}

/**
 * Contiguous TypedArray arena holding house-banked sportsbook ticket exposure rows
 * grouped by game and market.
 */
export class SportsbookExposureSoA {
  public readonly capacity: number;
  public length = 0;
  public readonly venueIdCode: Uint8Array;
  public readonly venueTypeCode: Uint8Array;
  public readonly gameKeyId: Uint32Array;
  public readonly marketKeyId: Uint32Array;
  public readonly riskCents: BigInt64Array;
  public readonly openExposureCents: BigInt64Array;
  public readonly ticketCount: Uint32Array;

  private readonly gameKeys: string[] = [];
  private readonly marketKeys: string[] = [];

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(
        `SportsbookExposureSoA capacity must be a positive integer (got ${String(capacity)})`,
      );
    }
    this.capacity = capacity;
    this.venueIdCode = new Uint8Array(capacity);
    this.venueTypeCode = new Uint8Array(capacity);
    this.gameKeyId = new Uint32Array(capacity);
    this.marketKeyId = new Uint32Array(capacity);
    this.riskCents = new BigInt64Array(capacity);
    this.openExposureCents = new BigInt64Array(capacity);
    this.ticketCount = new Uint32Array(capacity);
  }

  private intern(table: string[], key: string): number {
    const existing = table.indexOf(key);
    if (existing !== -1) return existing;
    const idx = table.length;
    table.push(key);
    return idx;
  }

  public appendRow(row: SportsbookExposureRowInput): number {
    if (this.length >= this.capacity) {
      throw new RangeError(
        `SportsbookExposureSoA capacity exceeded (${this.capacity})`,
      );
    }
    const idx = this.length;
    const venueType = row.venueType ?? VENUE_REGISTRY[row.venueId].venueType;
    this.venueIdCode[idx] = VENUE_ID_CODE[row.venueId];
    this.venueTypeCode[idx] = VENUE_TYPE_CODE[venueType];
    this.gameKeyId[idx] = this.intern(this.gameKeys, row.gameKey);
    this.marketKeyId[idx] = this.intern(this.marketKeys, row.marketKey);
    this.riskCents[idx] = row.riskCents;
    this.openExposureCents[idx] = row.openExposureCents;
    this.ticketCount[idx] = Math.max(0, Math.trunc(row.ticketCount));
    this.length = idx + 1;
    return idx;
  }

  /** Read-only adapter from GSLive tally rollup cells (`lib/gslive_tally_rollup.ts`). */
  public appendFromGsliveTallyCells(
    cells: readonly GsliveTallyCellLike[],
  ): number {
    let added = 0;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]!;
      this.appendRow({
        venueId: "gslive_partner118",
        venueType: "house_banked_sportsbook",
        gameKey: cell.gameKey ?? cell.channel,
        marketKey: cell.marketKey ?? cell.channel,
        riskCents: cell.riskCents,
        openExposureCents: cell.openExposureCents ?? cell.riskCents,
        ticketCount: cell.ticketCount,
      });
      added++;
    }
    return added;
  }

  public rowAt(index: number): SportsbookExposureRowView {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) {
      throw new RangeError(
        `SportsbookExposureSoA index out of range: ${index}`,
      );
    }
    return {
      venueId: VENUE_ID_BY_CODE[this.venueIdCode[index]!]!,
      venueType: VENUE_TYPE_BY_CODE[this.venueTypeCode[index]!]!,
      gameKey: this.gameKeys[this.gameKeyId[index]!]!,
      marketKey: this.marketKeys[this.marketKeyId[index]!]!,
      riskCents: this.riskCents[index]!,
      openExposureCents: this.openExposureCents[index]!,
      ticketCount: this.ticketCount[index]!,
    };
  }

  public totalRiskCents(venueType?: VenueType): bigint {
    const targetCode =
      venueType === undefined ? -1 : VENUE_TYPE_CODE[venueType];
    let total = 0n;
    for (let i = 0; i < this.length; i++) {
      if (targetCode !== -1 && this.venueTypeCode[i] !== targetCode) continue;
      total += this.riskCents[i]!;
    }
    return total;
  }

  public totalOpenExposureCents(venueType?: VenueType): bigint {
    const targetCode =
      venueType === undefined ? -1 : VENUE_TYPE_CODE[venueType];
    let total = 0n;
    for (let i = 0; i < this.length; i++) {
      if (targetCode !== -1 && this.venueTypeCode[i] !== targetCode) continue;
      total += this.openExposureCents[i]!;
    }
    return total;
  }

  public totalTickets(venueId?: VenueId): number {
    const targetCode = venueId === undefined ? -1 : VENUE_ID_CODE[venueId];
    let total = 0;
    for (let i = 0; i < this.length; i++) {
      if (targetCode !== -1 && this.venueIdCode[i] !== targetCode) continue;
      total += this.ticketCount[i]!;
    }
    return total;
  }
}

export interface ExchangeBookLevelInput {
  readonly venueId: VenueId;
  readonly venueType?: VenueType;
  readonly marketKey: string;
  readonly priceCents: ContractPriceCents | number;
  readonly size: ContractCount | number;
  readonly side: ExchangeBookSide;
}

export interface ExchangeBookLevelView {
  readonly venueId: VenueId;
  readonly venueType: VenueType;
  readonly marketKey: string;
  readonly priceCents: ContractPriceCents;
  readonly size: ContractCount;
  readonly side: ExchangeBookSide;
}

/**
 * Contiguous TypedArray arena holding normalized exchange order-book depth levels
 * (`priceCents` in `1..99`, non-negative `size`, `side`, `venueType`, `venueId`).
 */
export class ExchangeBookLevelsSoA {
  public readonly capacity: number;
  public length = 0;
  public readonly venueIdCode: Uint8Array;
  public readonly venueTypeCode: Uint8Array;
  public readonly marketKeyId: Uint32Array;
  public readonly priceCents: Uint8Array;
  public readonly size: Float64Array;
  public readonly sideCode: Uint8Array;

  private readonly marketKeys: string[] = [];

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(
        `ExchangeBookLevelsSoA capacity must be a positive integer (got ${String(capacity)})`,
      );
    }
    this.capacity = capacity;
    this.venueIdCode = new Uint8Array(capacity);
    this.venueTypeCode = new Uint8Array(capacity);
    this.marketKeyId = new Uint32Array(capacity);
    this.priceCents = new Uint8Array(capacity);
    this.size = new Float64Array(capacity);
    this.sideCode = new Uint8Array(capacity);
  }

  private internMarket(key: string): number {
    const existing = this.marketKeys.indexOf(key);
    if (existing !== -1) return existing;
    const idx = this.marketKeys.length;
    this.marketKeys.push(key);
    return idx;
  }

  public appendLevel(level: ExchangeBookLevelInput): number {
    if (this.length >= this.capacity) {
      throw new RangeError(
        `ExchangeBookLevelsSoA capacity exceeded (${this.capacity})`,
      );
    }
    const validatedPrice = contractPriceCents(level.priceCents);
    const validatedSize = contractCount(level.size);
    const venueType =
      level.venueType ?? VENUE_REGISTRY[level.venueId].venueType;
    const idx = this.length;
    this.venueIdCode[idx] = VENUE_ID_CODE[level.venueId];
    this.venueTypeCode[idx] = VENUE_TYPE_CODE[venueType];
    this.marketKeyId[idx] = this.internMarket(level.marketKey);
    this.priceCents[idx] = validatedPrice;
    this.size[idx] = validatedSize;
    this.sideCode[idx] = BOOK_SIDE_CODE[level.side];
    this.length = idx + 1;
    return idx;
  }

  /** Read-only adapter from a parsed Polymarket CLOB book (`lib/polymarket_quote.ts`). */
  public appendPolymarketBook(
    marketKey: string,
    book: ParsedPolymarketBook,
  ): number {
    let added = 0;
    for (let i = 0; i < book.bids.length; i++) {
      const level = book.bids[i]!;
      const priceCents = contractPriceCentsFromDollars(level.price);
      if (priceCents === null) continue;
      this.appendLevel({
        venueId: "polymarket",
        marketKey,
        priceCents,
        size: level.size,
        side: "bid",
      });
      added++;
    }
    for (let i = 0; i < book.asks.length; i++) {
      const level = book.asks[i]!;
      const priceCents = contractPriceCentsFromDollars(level.price);
      if (priceCents === null) continue;
      this.appendLevel({
        venueId: "polymarket",
        marketKey,
        priceCents,
        size: level.size,
        side: "ask",
      });
      added++;
    }
    return added;
  }

  /**
   * Read-only adapter from a Kalshi public order book (`lib/kalshi_client.ts`).
   * Resting `yes` bids stay bids; resting `no` bids map to implied YES asks at `100 - noBidCents`.
   */
  public appendKalshiOrderbook(
    marketKey: string,
    book: KalshiOrderbook,
  ): number {
    let added = 0;
    for (let i = 0; i < book.yes.length; i++) {
      const level = book.yes[i]!;
      const priceCents = contractPriceCentsFromDollars(level.price);
      if (priceCents === null) continue;
      this.appendLevel({
        venueId: "kalshi",
        marketKey,
        priceCents,
        size: level.size,
        side: "bid",
      });
      added++;
    }
    for (let i = 0; i < book.no.length; i++) {
      const level = book.no[i]!;
      const noBidCents = contractPriceCentsFromDollars(level.price);
      if (noBidCents === null) continue;
      const askCents = 100 - noBidCents;
      if (askCents < 1 || askCents > 99) continue;
      this.appendLevel({
        venueId: "kalshi",
        marketKey,
        priceCents: contractPriceCents(askCents),
        size: level.size,
        side: "ask",
      });
      added++;
    }
    return added;
  }

  /** Read-only adapter from a `BetVenueBreakdown` Kalshi book snapshot (`lib/bet_venue_breakdown.ts`). */
  public appendBetVenueBreakdown(breakdown: BetVenueBreakdown): number {
    const kalshiBook = breakdown.kalshi.book;
    if (kalshiBook === null) return 0;
    const marketKey = breakdown.kalshi.marketTicker ?? breakdown.betKey;
    return this.appendKalshiOrderbook(marketKey, kalshiBook);
  }

  public levelAt(index: number): ExchangeBookLevelView {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) {
      throw new RangeError(
        `ExchangeBookLevelsSoA index out of range: ${index}`,
      );
    }
    return {
      venueId: VENUE_ID_BY_CODE[this.venueIdCode[index]!]!,
      venueType: VENUE_TYPE_BY_CODE[this.venueTypeCode[index]!]!,
      marketKey: this.marketKeys[this.marketKeyId[index]!]!,
      priceCents: contractPriceCents(this.priceCents[index]!),
      size: contractCount(this.size[index]!),
      side: BOOK_SIDE_BY_CODE[this.sideCode[index]!]!,
    };
  }

  /** Total contract count across stored levels, optionally filtered by side and/or venueType. */
  public totalContracts(
    side?: ExchangeBookSide,
    venueType?: VenueType,
  ): number {
    const sideTarget = side === undefined ? -1 : BOOK_SIDE_CODE[side];
    const typeTarget =
      venueType === undefined ? -1 : VENUE_TYPE_CODE[venueType];
    let total = 0;
    for (let i = 0; i < this.length; i++) {
      if (sideTarget !== -1 && this.sideCode[i] !== sideTarget) continue;
      if (typeTarget !== -1 && this.venueTypeCode[i] !== typeTarget) continue;
      total += this.size[i]!;
    }
    return total;
  }

  /** Total notional USD (`sum((priceCents / 100) * size)`) across matching levels. */
  public totalNotionalUsd(
    side?: ExchangeBookSide,
    venueType?: VenueType,
  ): number {
    const sideTarget = side === undefined ? -1 : BOOK_SIDE_CODE[side];
    const typeTarget =
      venueType === undefined ? -1 : VENUE_TYPE_CODE[venueType];
    let total = 0;
    for (let i = 0; i < this.length; i++) {
      if (sideTarget !== -1 && this.sideCode[i] !== sideTarget) continue;
      if (typeTarget !== -1 && this.venueTypeCode[i] !== typeTarget) continue;
      total += (this.priceCents[i]! / 100) * this.size[i]!;
    }
    return total;
  }

  /** Export ask levels sorted ascending by price (in dollars) for `walkBook` / `walkBookWithFees`. */
  public toAskLevelsForWalk(marketKey?: string): PolymarketLevel[] {
    const targetMarketId =
      marketKey === undefined ? -1 : this.marketKeys.indexOf(marketKey);
    if (marketKey !== undefined && targetMarketId === -1) return [];
    const askCode = BOOK_SIDE_CODE.ask;
    const out: PolymarketLevel[] = [];
    for (let i = 0; i < this.length; i++) {
      if (this.sideCode[i] !== askCode) continue;
      if (targetMarketId !== -1 && this.marketKeyId[i] !== targetMarketId)
        continue;
      out.push({
        price: this.priceCents[i]! / 100,
        size: this.size[i]!,
      });
    }
    out.sort((a, b) => a.price - b.price);
    return out;
  }
}
