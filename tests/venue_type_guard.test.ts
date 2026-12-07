import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  contractCount,
  contractPriceCents,
  contractPriceCentsFromDollars,
  isContractCount,
  isContractPriceCents,
} from "../lib/brand.ts";
import {
  VENUE_REGISTRY,
  venueKindForType,
  type VenueId,
  type VenueType,
} from "../lib/domain_venue_registry.ts";
import {
  toKalshiOrderbookCents,
  type KalshiLevelCents,
} from "../lib/kalshi_client.ts";
import {
  toPolymarketBookCents,
  type PolymarketLevelCents,
} from "../lib/polymarket_quote.ts";
import {
  compareRatchetBaseline,
  HANDWRITTEN_VENUE_UNIONS_BASELINE_PATH,
  type RatchetBaseline,
  scanRepoHygieneMetrics,
} from "../scripts/check_code_hygiene_baselines.ts";

const VALID_VENUE_TYPES: ReadonlySet<VenueType> = new Set([
  "house_banked_sportsbook",
  "clob_prediction_market",
  "p2p_exchange",
  "broker_aggregator",
  "internal",
]);

describe("venue-type registry and union guards", () => {
  test("every registered venue has a valid venueType agreeing with kind, and no new venues were registered", () => {
    const ids = (Object.keys(VENUE_REGISTRY) as VenueId[]).sort();
    expect(ids).toEqual([
      "desk",
      "f402",
      "gslive_partner118",
      "kalshi",
      "lakehouse",
      "polymarket",
    ]);

    for (const id of ids) {
      const entry = VENUE_REGISTRY[id];
      expect(VALID_VENUE_TYPES.has(entry.venueType)).toBe(true);
      expect(venueKindForType(entry.venueType)).toBe(entry.kind);
    }
  });

  test("no new hand-written venue string unions appear outside lib/domain_venue_registry.ts", () => {
    const baseline = JSON.parse(
      readFileSync(HANDWRITTEN_VENUE_UNIONS_BASELINE_PATH, "utf8"),
    ) as RatchetBaseline;
    expect(baseline.schemaVersion).toBe(1);
    expect(baseline.metric).toBe("handwritten-venue-unions");

    const { handwrittenVenueUnions } = scanRepoHygieneMetrics();
    const diff = compareRatchetBaseline(baseline, handwrittenVenueUnions);
    expect(diff.regressions).toEqual([]);
    expect(diff.ok).toBe(true);
  });

  test("ContractPriceCents and ContractCount brands enforce valid domains and power read-only book views", () => {
    expect(isContractPriceCents(1)).toBe(true);
    expect(isContractPriceCents(55)).toBe(true);
    expect(isContractPriceCents(99)).toBe(true);
    expect(isContractPriceCents(0)).toBe(false);
    expect(isContractPriceCents(100)).toBe(false);
    expect(isContractPriceCents(55.5)).toBe(false);
    expect(isContractPriceCents(Number.NaN)).toBe(false);

    expect<number>(contractPriceCents(57)).toBe(57);
    expect(() => contractPriceCents(0)).toThrow(RangeError);
    expect(() => contractPriceCents(100)).toThrow(RangeError);
    expect(() => contractPriceCents(42.5)).toThrow(RangeError);

    expect(contractPriceCentsFromDollars(0.56)).toBe(contractPriceCents(56));
    expect(contractPriceCentsFromDollars(0)).toBeNull();
    expect(contractPriceCentsFromDollars(1)).toBeNull();

    expect(isContractCount(0)).toBe(true);
    expect(isContractCount(125.5)).toBe(true);
    expect(isContractCount(-1)).toBe(false);
    expect(isContractCount(Number.POSITIVE_INFINITY)).toBe(false);
    expect<number>(contractCount(10)).toBe(10);
    expect(() => contractCount(-0.01)).toThrow(RangeError);

    const polyCents = toPolymarketBookCents({
      bids: [{ price: 0.54, size: 100 }],
      asks: [{ price: 0.56, size: 250 }],
    });
    const expectedPolyBids: readonly PolymarketLevelCents[] = [
      { priceCents: contractPriceCents(54), size: contractCount(100) },
    ];
    expect(polyCents.bids).toEqual(expectedPolyBids);
    expect(polyCents.asks).toEqual([
      { priceCents: contractPriceCents(56), size: contractCount(250) },
    ]);

    const kalshiCents = toKalshiOrderbookCents({
      yes: [{ price: 0.55, size: 80 }],
      no: [{ price: 0.43, size: 120 }],
    });
    const expectedKalshiYes: readonly KalshiLevelCents[] = [
      { priceCents: contractPriceCents(55), size: contractCount(80) },
    ];
    expect(kalshiCents.yes).toEqual(expectedKalshiYes);
    expect(kalshiCents.no).toEqual([
      { priceCents: contractPriceCents(43), size: contractCount(120) },
    ]);
  });
});
