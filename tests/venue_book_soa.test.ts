import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BetVenueBreakdown } from "../lib/bet_venue_breakdown.ts";
import {
  computeParabolicFeeUsd,
  defaultRoundingForVenueId,
  FEE_ROUNDING_SOURCES,
  walkBookWithFees,
} from "../lib/book_walk_fees.ts";
import { contractPriceCents } from "../lib/brand.ts";
import { walkBook } from "../lib/execution_decision.ts";
import {
  BOOK_SIDE,
  computeBreakevenBps,
  computeTargetContracts,
  DEFAULT_MULTIPLIER_BPS,
  EXPOSURE_FLAGS,
  EXPOSURE_SOA_BYTES_PER_ROW,
  EXPOSURE_VENDOR_ID,
  EXPOSURE_VENDOR_TYPE,
  ExposurePositionsSoA,
  KALSHI_TAKER_RATE_BPS,
  LIQUIDITY_SOA_BYTES_PER_ROW,
  LIQUIDITY_VENDOR_ID,
  LIQUIDITY_VENDOR_TYPE,
  LiquidityBookSoA,
  MARKET_TYPE,
  packMarketHiKey,
  POLYMARKET_US_TAKER_RATE_BPS,
  SOA_VENUE_ID,
  SOA_VENUE_TYPE,
  STALE_IN_PLAY_MS,
  STALE_PREGAME_MS,
  unpackMarketHiKeySportId,
  unpackMarketHiKeyTeamId,
} from "../lib/venue_book_soa.ts";

const FIXTURE_PATH = join(
  import.meta.dir,
  "fixtures",
  "venue_book_soa.fixture.json",
);

interface VenueBookFixture {
  readonly event: {
    readonly sportId: number;
    readonly teamId: number;
    readonly dateSec: number;
    readonly updatedMs: string;
  };
  readonly exposureRows: readonly {
    readonly marketType: number;
    readonly vendorId: number;
    readonly vendorType: number;
    readonly venueId: number;
    readonly venueType: number;
    readonly riskCents: string;
    readonly winCents: string;
    readonly lineHundredths: number;
    readonly flags: number;
  }[];
  readonly polymarketBook: {
    readonly bids: readonly { readonly price: number; readonly size: number }[];
    readonly asks: readonly { readonly price: number; readonly size: number }[];
  };
  readonly kalshiBook: {
    readonly yes: readonly { readonly price: number; readonly size: number }[];
    readonly no: readonly { readonly price: number; readonly size: number }[];
  };
}

function loadFixture(): VenueBookFixture {
  return JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as VenueBookFixture;
}

describe("SoA byte layout & column contract", () => {
  test("ExposurePositionsSoA has exact 53 BYTES_PER_ROW and exclusively TypedArray t_* columns", () => {
    const soa = new ExposurePositionsSoA(4);
    expect(EXPOSURE_SOA_BYTES_PER_ROW).toBe(53);
    expect(ExposurePositionsSoA.BYTES_PER_ROW).toBe(53);

    expect(soa.t_marketHiKey).toBeInstanceOf(Uint32Array);
    expect(soa.t_marketLoKey).toBeInstanceOf(Uint32Array);
    expect(soa.t_marketType).toBeInstanceOf(Uint8Array);
    expect(soa.t_vendorId).toBeInstanceOf(Uint16Array);
    expect(soa.t_vendorType).toBeInstanceOf(Uint8Array);
    expect(soa.t_venueId).toBeInstanceOf(Uint16Array);
    expect(soa.t_venueType).toBeInstanceOf(Uint8Array);
    expect(soa.t_riskCents).toBeInstanceOf(BigInt64Array);
    expect(soa.t_winCents).toBeInstanceOf(BigInt64Array);
    expect(soa.t_targetContracts).toBeInstanceOf(Int32Array);
    expect(soa.t_breakevenBps).toBeInstanceOf(Uint16Array);
    expect(soa.t_lineHundredths).toBeInstanceOf(Int32Array);
    expect(soa.t_flags).toBeInstanceOf(Uint32Array);
    expect(soa.t_updatedMs).toBeInstanceOf(BigInt64Array);

    const tEntries = Object.entries(soa).filter(([k]) => k.startsWith("t_"));
    expect(tEntries.length).toBe(14);
    let bytesPerRow = 0;
    for (const [, col] of tEntries) {
      expect(ArrayBuffer.isView(col)).toBe(true);
      bytesPerRow += (col as Uint8Array).BYTES_PER_ELEMENT;
    }
    expect(bytesPerRow).toBe(53);
    expect(bytesPerRow).toBe(ExposurePositionsSoA.BYTES_PER_ROW);
  });

  test("LiquidityBookSoA has exact 31 BYTES_PER_ROW and exclusively TypedArray b_* columns", () => {
    const book = new LiquidityBookSoA(4);
    expect(LIQUIDITY_SOA_BYTES_PER_ROW).toBe(31);
    expect(LiquidityBookSoA.BYTES_PER_ROW).toBe(31);

    expect(book.b_marketHiKey).toBeInstanceOf(Uint32Array);
    expect(book.b_marketLoKey).toBeInstanceOf(Uint32Array);
    expect(book.b_marketType).toBeInstanceOf(Uint8Array);
    expect(book.b_vendorId).toBeInstanceOf(Uint16Array);
    expect(book.b_vendorType).toBeInstanceOf(Uint8Array);
    expect(book.b_venueId).toBeInstanceOf(Uint16Array);
    expect(book.b_venueType).toBeInstanceOf(Uint8Array);
    expect(book.b_side).toBeInstanceOf(Uint8Array);
    expect(book.b_priceCents).toBeInstanceOf(Uint8Array);
    expect(book.b_contracts).toBeInstanceOf(Int32Array);
    expect(book.b_takerRateBps).toBeInstanceOf(Uint16Array);
    expect(book.b_makerRateBps).toBeInstanceOf(Int16Array);
    expect(book.b_multiplierBps).toBeInstanceOf(Uint16Array);
    expect(book.b_bookAgeMs).toBeInstanceOf(Uint32Array);

    const bEntries = Object.entries(book).filter(([k]) => k.startsWith("b_"));
    expect(bEntries.length).toBe(14);
    let bytesPerRow = 0;
    for (const [, col] of bEntries) {
      expect(ArrayBuffer.isView(col)).toBe(true);
      bytesPerRow += (col as Uint8Array).BYTES_PER_ELEMENT;
    }
    expect(bytesPerRow).toBe(31);
    expect(bytesPerRow).toBe(LiquidityBookSoA.BYTES_PER_ROW);
  });
});

describe("ExposurePositionsSoA", () => {
  test("key packing, bigint target-contracts/breakeven math, flags, and grow-by-doubling", () => {
    const fixture = loadFixture();
    const hiKey = packMarketHiKey(fixture.event.sportId, fixture.event.teamId);
    expect(unpackMarketHiKeySportId(hiKey)).toBe(fixture.event.sportId);
    expect(unpackMarketHiKeyTeamId(hiKey)).toBe(fixture.event.teamId);
    expect(() => packMarketHiKey(-1, 1)).toThrow(RangeError);
    expect(() => packMarketHiKey(1, 70_000)).toThrow(RangeError);

    const soa = new ExposurePositionsSoA(2);
    expect(soa.capacity).toBe(2);

    for (const row of fixture.exposureRows) {
      soa.appendRow({
        marketHiKey: hiKey,
        marketLoKey: fixture.event.dateSec,
        marketType: row.marketType,
        vendorId: row.vendorId,
        vendorType: row.vendorType,
        venueId: row.venueId,
        venueType: row.venueType,
        riskCents: BigInt(row.riskCents),
        winCents: BigInt(row.winCents),
        lineHundredths: row.lineHundredths,
        flags: row.flags,
        updatedMs: BigInt(fixture.event.updatedMs),
      });
    }

    expect(soa.length).toBe(2);
    expect(soa.capacity).toBe(2);

    // Row 0: -110 ML (risk=110000c, win=100000c -> payout=210000c -> 2100 contracts, breakeven=5238 bps)
    expect(soa.t_targetContracts[0]).toBe(2100);
    expect(soa.t_breakevenBps[0]).toBe(5238);
    expect(soa.t_lineHundredths[0]).toBe(0);
    expect(soa.hasFlag(0, EXPOSURE_FLAGS.IS_LIVE)).toBe(true);
    expect(soa.hasFlag(0, EXPOSURE_FLAGS.SYNDICATE_RING)).toBe(false);

    // Row 1: -3.5 spread with IS_LIVE | SYNDICATE_RING (flags=5)
    expect(soa.t_lineHundredths[1]).toBe(-350);
    expect(soa.hasFlag(1, EXPOSURE_FLAGS.IS_LIVE)).toBe(true);
    expect(soa.hasFlag(1, EXPOSURE_FLAGS.SYNDICATE_RING)).toBe(true);
    expect(soa.hasFlag(1, EXPOSURE_FLAGS.IS_PARLAY_LEG)).toBe(false);
    expect(soa.hasFlag(1, EXPOSURE_FLAGS.VENDOR_HALTED)).toBe(false);

    // Append 3 more rows to verify grow-by-doubling (2 -> 4 -> 8)
    for (let i = 0; i < 3; i++) {
      soa.appendRaw(
        hiKey,
        fixture.event.dateSec + i + 1,
        MARKET_TYPE.TOTAL,
        EXPOSURE_VENDOR_ID.FANTASY_402,
        EXPOSURE_VENDOR_TYPE.PPH_PLATFORM,
        SOA_VENUE_ID.FANTASY_402,
        SOA_VENUE_TYPE.HOUSE_SPORTSBOOK,
        10_000n,
        10_000n,
        22_450,
        EXPOSURE_FLAGS.IS_PARLAY_LEG | EXPOSURE_FLAGS.VENDOR_HALTED,
        BigInt(fixture.event.updatedMs),
      );
    }
    expect(soa.length).toBe(5);
    expect(soa.capacity).toBe(8);
    expect(soa.t_riskCents[0]).toBe(110_000n);
    expect(soa.hasFlag(4, EXPOSURE_FLAGS.IS_PARLAY_LEG)).toBe(true);
    expect(soa.hasFlag(4, EXPOSURE_FLAGS.VENDOR_HALTED)).toBe(true);
    expect(soa.totalRiskCents(SOA_VENUE_TYPE.HOUSE_SPORTSBOOK)).toBe(220_000n);
    expect(soa.totalWinCents(SOA_VENUE_TYPE.HOUSE_SPORTSBOOK)).toBe(202_727n);
    expect(soa.totalRiskCents(SOA_VENUE_TYPE.PREDICTION_CLOB)).toBe(0n);
  });

  test("target-contracts and breakeven bigint edge cases (0, boundaries, huge values, negatives)", () => {
    // Zero edge cases
    expect(computeTargetContracts(0n, 0n)).toBe(0);
    expect(computeBreakevenBps(0n, 0n)).toBe(0);
    expect(computeTargetContracts(0n, 10_000n)).toBe(100);
    expect(computeBreakevenBps(0n, 10_000n)).toBe(0);
    expect(computeTargetContracts(10_000n, 0n)).toBe(100);
    expect(computeBreakevenBps(10_000n, 0n)).toBe(10_000);

    // Half-up rounding boundary for target contracts
    expect(computeTargetContracts(49n, 0n)).toBe(0);
    expect(computeTargetContracts(50n, 0n)).toBe(1);
    expect(computeTargetContracts(74n, 75n)).toBe(1);
    expect(computeTargetContracts(75n, 75n)).toBe(2);

    // Huge bigint values beyond Number.MAX_SAFE_INTEGER (pure bigint, zero float precision loss)
    const hugeRisk = 10n ** 17n;
    const hugeWin = 3n * 10n ** 17n;
    expect(computeBreakevenBps(hugeRisk, hugeWin)).toBe(2500);
    // Target contracts saturates at INT32_MAX instead of wrapping negative
    expect(computeTargetContracts(hugeRisk, hugeWin)).toBe(2_147_483_647);

    // Near-100% breakeven without float precision drift
    expect(computeBreakevenBps(10n ** 16n - 1n, 1n)).toBe(9999);

    // Negative inputs fail closed
    expect(() => computeTargetContracts(-1n, 100n)).toThrow(RangeError);
    expect(() => computeBreakevenBps(100n, -1n)).toThrow(RangeError);
  });

  test("ingests GSLive tally rollup cells read-only into ExposurePositionsSoA", () => {
    const soa = new ExposurePositionsSoA(2);
    const hiKey = packMarketHiKey(2, 99);
    const added = soa.appendFromGsliveTallyCells(
      [
        { riskCents: 50_000n, winCents: 45_455n },
        { riskCents: 30_000n, openExposureCents: 90_000n, lineHundredths: 700 },
      ],
      {
        marketHiKey: hiKey,
        marketLoKey: 1_796_688_000,
        marketType: MARKET_TYPE.SPREAD,
        flags: EXPOSURE_FLAGS.IS_LIVE,
        updatedMs: 1_796_684_400_000n,
      },
    );
    expect(added).toBe(2);
    expect(soa.t_vendorId[0]).toBe(EXPOSURE_VENDOR_ID.PARTNER_118);
    expect(soa.t_venueId[0]).toBe(SOA_VENUE_ID.PARTNER_118);
    expect(soa.t_winCents[1]).toBe(60_000n);
    expect(soa.t_lineHundredths[1]).toBe(700);
  });
});

describe("LiquidityBookSoA, sorting, staleness, and marketType join", () => {
  test("maintains ascending b_priceCents per (hiKey, loKey, marketType, venueId), enforces price bounds, signed maker rates, and staleness", () => {
    const book = new LiquidityBookSoA(2);
    const hiKey = packMarketHiKey(1, 42);
    const loKey = 1_796_688_000;

    // Insert intentionally out-of-order prices (70, 52, 61) -> must land sorted ascending (52, 61, 70)
    book.appendRaw(
      hiKey,
      loKey,
      MARKET_TYPE.ML,
      LIQUIDITY_VENDOR_ID.KALSHI_DIRECT,
      LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
      SOA_VENUE_ID.KALSHI,
      SOA_VENUE_TYPE.PREDICTION_CLOB,
      BOOK_SIDE.ASK,
      contractPriceCents(70),
      100,
      KALSHI_TAKER_RATE_BPS,
      175,
      DEFAULT_MULTIPLIER_BPS,
      STALE_PREGAME_MS + 1,
    );
    book.appendRaw(
      hiKey,
      loKey,
      MARKET_TYPE.ML,
      LIQUIDITY_VENDOR_ID.KALSHI_DIRECT,
      LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
      SOA_VENUE_ID.KALSHI,
      SOA_VENUE_TYPE.PREDICTION_CLOB,
      BOOK_SIDE.ASK,
      contractPriceCents(52),
      200,
      KALSHI_TAKER_RATE_BPS,
      -50,
      DEFAULT_MULTIPLIER_BPS,
      STALE_IN_PLAY_MS,
    );
    book.appendRaw(
      hiKey,
      loKey,
      MARKET_TYPE.ML,
      LIQUIDITY_VENDOR_ID.KALSHI_DIRECT,
      LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
      SOA_VENUE_ID.KALSHI,
      SOA_VENUE_TYPE.PREDICTION_CLOB,
      BOOK_SIDE.ASK,
      contractPriceCents(61),
      150,
      KALSHI_TAKER_RATE_BPS,
      0,
      DEFAULT_MULTIPLIER_BPS,
      STALE_IN_PLAY_MS + 1,
    );

    expect(book.length).toBe(3);
    expect(book.capacity).toBe(4);
    expect([
      book.b_priceCents[0],
      book.b_priceCents[1],
      book.b_priceCents[2],
    ]).toEqual([52, 61, 70]);

    // Signed Int16Array maker rates (rebate -50, free 0, fee +175)
    expect(book.b_makerRateBps[0]).toBe(-50);
    expect(book.b_makerRateBps[1]).toBe(0);
    expect(book.b_makerRateBps[2]).toBe(175);

    // Staleness boundaries: > 500 in-play, > 2000 pregame
    expect(book.isStale(0, true)).toBe(false); // 500ms in-play -> fresh
    expect(book.isStale(0, false)).toBe(false);
    expect(book.isStale(1, true)).toBe(true); // 501ms in-play -> stale
    expect(book.isStale(1, false)).toBe(false); // 501ms pregame -> fresh
    expect(book.isStale(2, true)).toBe(true); // 2001ms in-play -> stale
    expect(book.isStale(2, false)).toBe(true); // 2001ms pregame -> stale

    // Price bounds strictly 1..99
    expect(() =>
      book.appendLevel({
        marketHiKey: hiKey,
        marketLoKey: loKey,
        marketType: MARKET_TYPE.ML,
        vendorId: LIQUIDITY_VENDOR_ID.KALSHI_DIRECT,
        vendorType: LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
        venueId: SOA_VENUE_ID.KALSHI,
        venueType: SOA_VENUE_TYPE.PREDICTION_CLOB,
        side: BOOK_SIDE.ASK,
        priceCents: 0,
        contracts: 10,
        takerRateBps: 700,
        makerRateBps: 0,
        multiplierBps: 10_000,
        bookAgeMs: 10,
      }),
    ).toThrow(RangeError);
    expect(() =>
      book.appendLevel({
        marketHiKey: hiKey,
        marketLoKey: loKey,
        marketType: MARKET_TYPE.ML,
        vendorId: LIQUIDITY_VENDOR_ID.KALSHI_DIRECT,
        vendorType: LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
        venueId: SOA_VENUE_ID.KALSHI,
        venueType: SOA_VENUE_TYPE.PREDICTION_CLOB,
        side: BOOK_SIDE.ASK,
        priceCents: 100,
        contracts: 10,
        takerRateBps: 700,
        makerRateBps: 0,
        multiplierBps: 10_000,
        bookAgeMs: 10,
      }),
    ).toThrow(RangeError);
  });

  test("ingests Polymarket, Kalshi, and BetVenueBreakdown books and joins on (hiKey, loKey, marketType) without collisions", () => {
    const fixture = loadFixture();
    const hiKey = packMarketHiKey(fixture.event.sportId, fixture.event.teamId);
    const loKey = fixture.event.dateSec;

    const exposure = new ExposurePositionsSoA(4);
    for (const row of fixture.exposureRows) {
      exposure.appendRow({
        marketHiKey: hiKey,
        marketLoKey: loKey,
        marketType: row.marketType,
        vendorId: row.vendorId,
        vendorType: row.vendorType,
        venueId: row.venueId,
        venueType: row.venueType,
        riskCents: BigInt(row.riskCents),
        winCents: BigInt(row.winCents),
        lineHundredths: row.lineHundredths,
        flags: row.flags,
        updatedMs: BigInt(fixture.event.updatedMs),
      });
    }

    const book = new LiquidityBookSoA(4);
    // Attach Polymarket + Kalshi to ML (marketType = 0)
    const mlCtx = {
      marketHiKey: hiKey,
      marketLoKey: loKey,
      marketType: MARKET_TYPE.ML,
      bookAgeMs: 120,
    };
    expect(book.appendPolymarketBook(mlCtx, fixture.polymarketBook)).toBe(4);
    expect(book.appendKalshiOrderbook(mlCtx, fixture.kalshiBook)).toBe(4);

    // Attach a distinct SPREAD market (marketType = 1) on the EXACT SAME (hiKey, loKey)
    book.appendRaw(
      hiKey,
      loKey,
      MARKET_TYPE.SPREAD,
      LIQUIDITY_VENDOR_ID.KALSHI_DIRECT,
      LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
      SOA_VENUE_ID.KALSHI,
      SOA_VENUE_TYPE.PREDICTION_CLOB,
      BOOK_SIDE.ASK,
      contractPriceCents(51),
      350,
      KALSHI_TAKER_RATE_BPS,
      0,
      DEFAULT_MULTIPLIER_BPS,
      90,
    );

    // Zero-allocation join on exposure row 0 (ML) must NOT collide with SPREAD
    const out = new Uint32Array(16);
    const mlAskCount = book.joinExposureRowInto(
      exposure,
      0,
      out,
      BOOK_SIDE.ASK,
    );
    expect(mlAskCount).toBe(4);
    const mlPrices: number[] = [];
    for (let i = 0; i < mlAskCount; i++) {
      expect(book.b_marketType[out[i]!]).toBe(MARKET_TYPE.ML);
      mlPrices.push(book.b_priceCents[out[i]!]!);
    }
    expect(mlPrices.sort((a, b) => a - b)).toEqual([56, 57, 58, 59]);

    // Join on exposure row 1 (SPREAD) sees ONLY the 51c SPREAD ask
    const spreadSlice = book.joinExposureRowSlice(exposure, 1, BOOK_SIDE.ASK);
    expect(spreadSlice.count).toBe(1);
    expect(book.b_priceCents[spreadSlice.indices[0]!]).toBe(51);
    expect(book.b_marketType[spreadSlice.indices[0]!]).toBe(MARKET_TYPE.SPREAD);

    // Verify default taker rates populated by adapters
    expect(
      book.totalContracts(BOOK_SIDE.ASK, SOA_VENUE_TYPE.PREDICTION_CLOB),
    ).toBe(300 + 500 + 200 + 450 + 350);
    expect(book.toAskLevelsForWalk(hiKey, loKey, MARKET_TYPE.ML)).toEqual([
      { price: 0.56, size: 300 },
      { price: 0.57, size: 200 },
      { price: 0.58, size: 500 },
      { price: 0.59, size: 450 },
    ]);

    // BetVenueBreakdown read-only adapter
    const breakdownBook = new LiquidityBookSoA(4);
    const stubBreakdown = {
      betKey: "bet-1",
      kalshi: {
        marketTicker: "KXNBA-TEST",
        book: {
          yes: [...fixture.kalshiBook.yes],
          no: [...fixture.kalshiBook.no],
        },
      },
    } as unknown as BetVenueBreakdown;
    expect(breakdownBook.appendBetVenueBreakdown(mlCtx, stubBreakdown)).toBe(4);
    expect(
      breakdownBook.toAskLevelsForWalk(hiKey, loKey, MARKET_TYPE.ML),
    ).toEqual([
      { price: 0.57, size: 200 },
      { price: 0.59, size: 450 },
    ]);
  });
});

describe("walkBookWithFees (extracted to lib/book_walk_fees.ts)", () => {
  const asks = [
    { price: 0.56, size: 300 },
    { price: 0.58, size: 500 },
  ] as const;

  test("PolymarketLevel[] overload matches walkBook identically when no fee options are supplied", () => {
    const base = walkBook(asks, 250);
    const withFees = walkBookWithFees(asks, 250);
    expect(withFees.gross).toEqual(base);
    expect(withFees.filledSize).toBe(base.contracts);
    expect(withFees.vwap).toBe(base.avgPrice);
    expect(withFees.effectiveVwap).toBe(base.avgPrice);
    expect(withFees.grossCostUsd).toBe(base.costUsd);
    expect(withFees.totalCostUsd).toBe(base.costUsd);
    expect(withFees.takerFeeUsd).toBe(0);
    expect(withFees.expectedWinCommissionUsd).toBe(0);
    expect(withFees.totalFeesUsd).toBe(0);
  });

  test("PolymarketLevel[] overload computes flat takerFeeBps and P2P net-winnings commission", () => {
    const flatAsks = [{ price: 0.5, size: 500 }];
    const clob = walkBookWithFees(flatAsks, 100, { takerFeeBps: 175 });
    expect(clob.filledSize).toBe(200);
    expect(clob.vwap).toBe(0.5);
    expect(clob.takerFeeUsd).toBeCloseTo(1.75, 8);
    expect(clob.totalCostUsd).toBeCloseTo(101.75, 8);
    expect(clob.effectiveVwap).toBeCloseTo(101.75 / 200, 8);

    const p2p = walkBookWithFees(flatAsks, 100, { commissionBps: 200 });
    expect(p2p.expectedWinCommissionUsd).toBeCloseTo(2.0, 8);
    expect(p2p.totalFeesUsd).toBeCloseTo(2.0, 8);

    const empty = walkBookWithFees(flatAsks, 0, {
      takerFeeBps: 100,
      commissionBps: 200,
    });
    expect(empty.filledSize).toBe(0);
    expect(empty.vwap).toBeNull();
    expect(empty.totalFeesUsd).toBe(0);
  });

  test("parabolic fee formula matches documented Kalshi (2026-07-07) and Polymarket US (2026-11-25) schedules", () => {
    expect(defaultRoundingForVenueId(SOA_VENUE_ID.KALSHI)).toBe(
      "kalshi_centicent",
    );
    expect(defaultRoundingForVenueId(SOA_VENUE_ID.POLYMARKET_US)).toBe(
      "polymarket_us_half_even",
    );
    expect(defaultRoundingForVenueId(SOA_VENUE_ID.NOVIG)).toBe("ceil_cent");

    // Kalshi direct member (centicent $0.0001 ceiling):
    // 1 @ 50c -> 0.07 * 1 * 0.5 * 0.5 = $0.0175 exact
    expect(
      computeParabolicFeeUsd(
        1,
        50,
        KALSHI_TAKER_RATE_BPS,
        10_000,
        "kalshi_centicent",
      ),
    ).toBe(0.0175);
    // 7 @ 33c -> 0.07 * 7 * 0.33 * 0.67 = 0.108339 -> $0.1084
    expect(
      computeParabolicFeeUsd(
        7,
        33,
        KALSHI_TAKER_RATE_BPS,
        10_000,
        "kalshi_centicent",
      ),
    ).toBe(0.1084);
    // 100 @ 50c -> $1.75
    expect(
      computeParabolicFeeUsd(
        100,
        50,
        KALSHI_TAKER_RATE_BPS,
        10_000,
        "kalshi_centicent",
      ),
    ).toBe(1.75);

    // Kalshi FCM / published General Trading Fees Table (whole cent $0.01 ceiling):
    expect(
      computeParabolicFeeUsd(
        1,
        50,
        KALSHI_TAKER_RATE_BPS,
        10_000,
        "kalshi_cent",
      ),
    ).toBe(0.02);
    expect(
      computeParabolicFeeUsd(
        100,
        50,
        KALSHI_TAKER_RATE_BPS,
        10_000,
        "kalshi_cent",
      ),
    ).toBe(1.75);

    // Polymarket US (nearest cent half-to-even):
    // 100 @ 50c -> 0.0695 * 100 * 0.25 = 1.7375 -> $1.74
    expect(
      computeParabolicFeeUsd(
        100,
        50,
        POLYMARKET_US_TAKER_RATE_BPS,
        10_000,
        "polymarket_us_half_even",
      ),
    ).toBe(1.74);
    // 1 @ 1c -> 0.0695 * 1 * 0.01 * 0.99 = 0.00068805 -> rounds to $0.00
    expect(
      computeParabolicFeeUsd(
        1,
        1,
        POLYMARKET_US_TAKER_RATE_BPS,
        10_000,
        "polymarket_us_half_even",
      ),
    ).toBe(0);

    // Approximation fallback explicitly labeled
    expect(FEE_ROUNDING_SOURCES.ceil_cent).toContain("Approximation");
    expect(FEE_ROUNDING_SOURCES.kalshi_centicent).toContain(
      "Kalshi Fee Schedule PDF (effective 2026-07-07",
    );
    expect(FEE_ROUNDING_SOURCES.polymarket_us_half_even).toContain(
      "CFTC filing PMX-2026-63",
    );
  });

  test("walkBookWithFees accepts SoA LiquidityBookSlice directly and sums parabolic fees across venues", () => {
    const hiKey = packMarketHiKey(1, 7);
    const loKey = 1_796_700_000;
    const exposure = new ExposurePositionsSoA(2);
    exposure.appendRaw(
      hiKey,
      loKey,
      MARKET_TYPE.ML,
      EXPOSURE_VENDOR_ID.FANTASY_402,
      EXPOSURE_VENDOR_TYPE.PPH_PLATFORM,
      SOA_VENUE_ID.FANTASY_402,
      SOA_VENUE_TYPE.HOUSE_SPORTSBOOK,
      10_000n,
      10_000n,
      0,
      EXPOSURE_FLAGS.IS_LIVE,
      1_796_684_400_000n,
    );
    expect(exposure.t_targetContracts[0]).toBe(200);

    const book = new LiquidityBookSoA(4);
    // Polymarket US ask: 100 @ 50c (fresh)
    book.appendRaw(
      hiKey,
      loKey,
      MARKET_TYPE.ML,
      LIQUIDITY_VENDOR_ID.POLYMARKET_US_DIRECT,
      LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
      SOA_VENUE_ID.POLYMARKET_US,
      SOA_VENUE_TYPE.PREDICTION_CLOB,
      BOOK_SIDE.ASK,
      contractPriceCents(50),
      100,
      POLYMARKET_US_TAKER_RATE_BPS,
      0,
      DEFAULT_MULTIPLIER_BPS,
      100,
    );
    // Kalshi ask: 150 @ 52c (stale in-play: 600ms)
    book.appendRaw(
      hiKey,
      loKey,
      MARKET_TYPE.ML,
      LIQUIDITY_VENDOR_ID.KALSHI_DIRECT,
      LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
      SOA_VENUE_ID.KALSHI,
      SOA_VENUE_TYPE.PREDICTION_CLOB,
      BOOK_SIDE.ASK,
      contractPriceCents(52),
      150,
      KALSHI_TAKER_RATE_BPS,
      0,
      DEFAULT_MULTIPLIER_BPS,
      600,
    );

    const slice = book.joinExposureRowSlice(exposure, 0, BOOK_SIDE.ASK);
    const walk = walkBookWithFees(slice, exposure.t_targetContracts[0]!, {
      inPlay: true,
    });

    // Fills 100 @ 50c (Poly US, fee $1.74) + 100 @ 52c (Kalshi, 0.07 * 100 * 0.52 * 0.48 = $1.7472)
    expect(walk.filledContracts).toBe(200);
    expect(walk.depthContracts).toBe(250);
    expect(walk.bestPriceCents).toBe(50);
    expect(walk.lastPriceCents).toBe(52);
    expect(walk.grossCostUsd).toBeCloseTo(102.0, 8);
    expect(walk.vwap).toBeCloseTo(0.51, 8);
    expect(walk.parabolicTakerFeeUsd).toBeCloseTo(1.74 + 1.7472, 8);
    expect(walk.totalCostUsd).toBeCloseTo(102.0 + 1.74 + 1.7472, 8);
    expect(walk.effectiveVwap).toBeCloseTo(walk.totalCostUsd / 200, 8);
    expect(walk.perContractFeeUsd).toBeCloseTo((1.74 + 1.7472) / 200, 8);
    expect(walk.staleLevelsEncountered).toBe(1);
    expect(walk.roundingModes).toEqual([
      "polymarket_us_half_even",
      "kalshi_centicent",
    ]);
  });
});
