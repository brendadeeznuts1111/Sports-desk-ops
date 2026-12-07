import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BetVenueBreakdown } from "../lib/bet_venue_breakdown.ts";
import { contractCount, contractPriceCents } from "../lib/brand.ts";
import type { VenueId } from "../lib/domain_venue_registry.ts";
import { walkBook, walkBookWithFees } from "../lib/execution_decision.ts";
import {
  ExchangeBookLevelsSoA,
  SportsbookExposureSoA,
} from "../lib/venue_book_soa.ts";

const FIXTURE_PATH = join(
  import.meta.dir,
  "fixtures",
  "venue_book_soa.fixture.json",
);

interface VenueBookFixture {
  readonly sportsbookExposure: readonly {
    readonly venueId: VenueId;
    readonly gameKey: string;
    readonly marketKey: string;
    readonly riskCents: string;
    readonly openExposureCents: string;
    readonly ticketCount: number;
  }[];
  readonly polymarketBook: {
    readonly marketKey: string;
    readonly bids: readonly { readonly price: number; readonly size: number }[];
    readonly asks: readonly { readonly price: number; readonly size: number }[];
  };
  readonly kalshiBook: {
    readonly marketKey: string;
    readonly yes: readonly { readonly price: number; readonly size: number }[];
    readonly no: readonly { readonly price: number; readonly size: number }[];
  };
}

function loadFixture(): VenueBookFixture {
  return JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as VenueBookFixture;
}

describe("SportsbookExposureSoA", () => {
  test("stores contiguous sportsbook rows with venueId and venueType columns and aggregates totals", () => {
    const fixture = loadFixture();
    const soa = new SportsbookExposureSoA(8);

    for (const row of fixture.sportsbookExposure) {
      soa.appendRow({
        venueId: row.venueId,
        gameKey: row.gameKey,
        marketKey: row.marketKey,
        riskCents: BigInt(row.riskCents),
        openExposureCents: BigInt(row.openExposureCents),
        ticketCount: row.ticketCount,
      });
    }

    expect(soa.length).toBe(2);
    expect(soa.rowAt(0)).toEqual({
      venueId: "f402",
      venueType: "house_banked_sportsbook",
      gameKey: "NBA:2026-12-07:ATL@WAS",
      marketKey: "moneyline:ATL",
      riskCents: 125_000n,
      openExposureCents: 238_500n,
      ticketCount: 14,
    });
    expect(soa.rowAt(1).venueId).toBe("gslive_partner118");
    expect(soa.rowAt(1).venueType).toBe("house_banked_sportsbook");

    expect(soa.totalRiskCents()).toBe(205_000n);
    expect(soa.totalRiskCents("house_banked_sportsbook")).toBe(205_000n);
    expect(soa.totalRiskCents("clob_prediction_market")).toBe(0n);
    expect(soa.totalOpenExposureCents()).toBe(391_227n);
    expect(soa.totalTickets()).toBe(20);
    expect(soa.totalTickets("f402")).toBe(14);
    expect(soa.totalTickets("gslive_partner118")).toBe(6);
  });

  test("ingests GSLive tally rollup cells read-only and rejects capacity overflow", () => {
    const soa = new SportsbookExposureSoA(2);
    const added = soa.appendFromGsliveTallyCells([
      { channel: "GSLIVE", riskCents: 50_000n, ticketCount: 5 },
      {
        channel: "GSBUILDER",
        riskCents: 30_000n,
        openExposureCents: 90_000n,
        ticketCount: 3,
      },
    ]);
    expect(added).toBe(2);
    expect(soa.totalRiskCents()).toBe(80_000n);
    expect(soa.totalOpenExposureCents()).toBe(140_000n);
    expect(() =>
      soa.appendRow({
        venueId: "f402",
        gameKey: "G",
        marketKey: "M",
        riskCents: 1n,
        openExposureCents: 1n,
        ticketCount: 1,
      }),
    ).toThrow(RangeError);
  });
});

describe("ExchangeBookLevelsSoA", () => {
  test("ingests Polymarket CLOB, Kalshi orderbook, and BetVenueBreakdown snapshots into contiguous typed arrays", () => {
    const fixture = loadFixture();
    const soa = new ExchangeBookLevelsSoA(16);

    const polyCount = soa.appendPolymarketBook(
      fixture.polymarketBook.marketKey,
      {
        bids: fixture.polymarketBook.bids,
        asks: fixture.polymarketBook.asks,
      },
    );
    expect(polyCount).toBe(4);

    const kalshiCount = soa.appendKalshiOrderbook(
      fixture.kalshiBook.marketKey,
      {
        yes: fixture.kalshiBook.yes,
        no: fixture.kalshiBook.no,
      },
    );
    expect(kalshiCount).toBe(4);

    expect(soa.length).toBe(8);
    expect(soa.levelAt(0)).toEqual({
      venueId: "polymarket",
      venueType: "clob_prediction_market",
      marketKey: fixture.polymarketBook.marketKey,
      priceCents: contractPriceCents(54),
      size: contractCount(420),
      side: "bid",
    });
    // Kalshi NO bid at 0.43 becomes implied YES ask at 57c
    expect(soa.levelAt(6)).toEqual({
      venueId: "kalshi",
      venueType: "clob_prediction_market",
      marketKey: fixture.kalshiBook.marketKey,
      priceCents: contractPriceCents(57),
      size: contractCount(200),
      side: "ask",
    });

    expect(soa.totalContracts("ask", "clob_prediction_market")).toBe(1450);
    expect(soa.totalContracts("bid", "clob_prediction_market")).toBe(2070);
    expect(soa.totalNotionalUsd("ask")).toBeCloseTo(
      0.56 * 300 + 0.58 * 500 + 0.57 * 200 + 0.59 * 450,
      6,
    );

    const polyAsks = soa.toAskLevelsForWalk(fixture.polymarketBook.marketKey);
    expect(polyAsks).toEqual([
      { price: 0.56, size: 300 },
      { price: 0.58, size: 500 },
    ]);

    // Trivial BetVenueBreakdown seam ingestion
    const breakdownSoa = new ExchangeBookLevelsSoA(8);
    const stubBreakdown = {
      betKey: "bet-1",
      kalshi: {
        marketTicker: fixture.kalshiBook.marketKey,
        book: {
          yes: [...fixture.kalshiBook.yes],
          no: [...fixture.kalshiBook.no],
        },
      },
    } as unknown as BetVenueBreakdown;
    expect(breakdownSoa.appendBetVenueBreakdown(stubBreakdown)).toBe(4);
    expect(
      breakdownSoa.toAskLevelsForWalk(fixture.kalshiBook.marketKey),
    ).toEqual([
      { price: 0.57, size: 200 },
      { price: 0.59, size: 450 },
    ]);
  });

  test("rejects out-of-range prices or negative contract counts", () => {
    const soa = new ExchangeBookLevelsSoA(4);
    expect(() =>
      soa.appendLevel({
        venueId: "polymarket",
        marketKey: "M",
        priceCents: 0,
        size: 10,
        side: "ask",
      }),
    ).toThrow(RangeError);
    expect(() =>
      soa.appendLevel({
        venueId: "kalshi",
        marketKey: "M",
        priceCents: 100,
        size: 10,
        side: "bid",
      }),
    ).toThrow(RangeError);
    expect(() =>
      soa.appendLevel({
        venueId: "kalshi",
        marketKey: "M",
        priceCents: 50,
        size: -5,
        side: "bid",
      }),
    ).toThrow(RangeError);
  });
});

describe("walkBookWithFees", () => {
  const asks = [
    { price: 0.56, size: 300 },
    { price: 0.58, size: 500 },
  ] as const;

  test("matches walkBook identically when no fee options are supplied", () => {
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

  test("computes CLOB taker fees and P2P net-winnings commission cleanly", () => {
    // 100 USD budget at 0.50 -> 200 contracts, potential net win = 200 - 100 = 100 USD
    const flatAsks = [{ price: 0.5, size: 500 }];
    const clob = walkBookWithFees(flatAsks, 100, { takerFeeBps: 175 });
    expect(clob.filledSize).toBe(200);
    expect(clob.vwap).toBe(0.5);
    expect(clob.takerFeeUsd).toBeCloseTo(1.75, 8);
    expect(clob.expectedWinCommissionUsd).toBe(0);
    expect(clob.totalCostUsd).toBeCloseTo(101.75, 8);
    expect(clob.effectiveVwap).toBeCloseTo(101.75 / 200, 8);

    const p2p = walkBookWithFees(flatAsks, 100, { commissionBps: 200 });
    expect(p2p.takerFeeUsd).toBe(0);
    expect(p2p.expectedWinCommissionUsd).toBeCloseTo(2.0, 8);
    expect(p2p.totalFeesUsd).toBeCloseTo(2.0, 8);
    expect(p2p.totalCostUsd).toBe(100);
    expect(p2p.effectiveVwap).toBe(0.5);

    const empty = walkBookWithFees(flatAsks, 0, {
      takerFeeBps: 100,
      commissionBps: 200,
    });
    expect(empty.filledSize).toBe(0);
    expect(empty.vwap).toBeNull();
    expect(empty.effectiveVwap).toBeNull();
    expect(empty.totalFeesUsd).toBe(0);
  });
});
