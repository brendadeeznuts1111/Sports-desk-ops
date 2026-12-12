/**
 * @file tests/ppm_bootstrap.test.ts
 * @description The price bootstrap, tested against a real crop: decimals, lines,
 * two-sided values, periods, and the events that legitimately have no prices.
 */
import { describe, expect, test } from "bun:test";
import {
  parsePpmBootstrap,
  parsePpmEventPrices,
  referencePrices,
} from "../lib/ppm_bootstrap.ts";
import {
  PPM_MARKET_SHAPE_METRIC_NAMES,
  parsePpmWagerTypeCatalog,
  type PpmMarketShapeLogEvent,
} from "../lib/ppm_market_shape.ts";

const METADATA_CROP = new URL(
  "./fixtures/ppm/metadata.crop.json",
  import.meta.url,
);
const METADATA_RAW = (await Bun.file(METADATA_CROP).json()) as {
  readonly wagertypes: Record<string, unknown>;
};
const METADATA_WAGER_TYPES = parsePpmWagerTypeCatalog(METADATA_RAW.wagertypes);
const SILENT_LOG = () => {};

const CROP = new URL("./fixtures/ppm/bootstrap.crop.json", import.meta.url);
const BOOTSTRAP = parsePpmBootstrap(await Bun.file(CROP).json(), {
  wagerTypes: METADATA_WAGER_TYPES,
  onShapeLog: SILENT_LOG,
});

const ONE_SIDED_CROP = new URL(
  "./fixtures/ppm/bootstrap.one-sided.crop.json",
  import.meta.url,
);
const ONE_SIDED = parsePpmBootstrap(await Bun.file(ONE_SIDED_CROP).json(), {
  wagerTypes: METADATA_WAGER_TYPES,
  onShapeLog: SILENT_LOG,
});

const PROBE_210767261_URL = new URL(
  "./fixtures/ppm/event-210767261.probe.json",
  import.meta.url,
);
const PROBE_210767261 = (await Bun.file(PROBE_210767261_URL).json()) as {
  readonly wagerTypes: Record<string, unknown>;
  readonly eventCoefficients: { readonly id: string; readonly c: unknown };
};

function event(eventId: string) {
  const found = BOOTSTRAP.events.find(
    (candidate) => candidate.eventId === eventId,
  );
  if (!found) throw new Error(`event ${eventId} missing from the bootstrap`);
  return found;
}

function oneSidedEvent(eventId: string) {
  const found = ONE_SIDED.events.find(
    (candidate) => candidate.eventId === eventId,
  );
  if (!found) throw new Error(`event ${eventId} missing from the bootstrap`);
  return found;
}

describe("parsePpmBootstrap", () => {
  test("reports counts over the real crop", () => {
    expect(BOOTSTRAP.events.length).toBeGreaterThan(0);
    expect(BOOTSTRAP.counts.markets).toBeGreaterThan(0);
    expect(BOOTSTRAP.counts.pricePoints).toBeGreaterThanOrEqual(
      BOOTSTRAP.counts.markets,
    );
    expect(BOOTSTRAP.updatedAtMs).toBeGreaterThan(1_700_000_000_000);
  });

  test("moneyline prices are decimal per selection", () => {
    const moneyline = event("51603109").markets.find((m) => m.marketId === 3);
    expect(moneyline).toBeDefined();
    expect(moneyline!.period).toBe("full");
    const byKey = new Map(moneyline!.points.map((p) => [p.key, p.decimal]));
    expect(byKey.get("1")).toBeCloseTo(1.526316, 5);
    expect(byKey.get("2")).toBeCloseTo(2.5, 5);
    expect(moneyline!.points.every((p) => p.side === null)).toBe(true);
  });

  test("a total is two-sided on its line key", () => {
    const total = event("51603109").markets.find((m) => m.marketId === 5);
    expect(total).toBeDefined();
    expect(total!.line).toBe(48.5);
    expect(total!.points).toHaveLength(2);
    expect(total!.points.map((p) => p.side).sort()).toEqual([0, 1]);
    expect(total!.points[0]!.key).toBe("48.5");
    expect(total!.points[0]!.line).toBe(48.5);
    for (const point of total!.points)
      expect(point.decimal).toBeCloseTo(1.909091, 5);
  });

  test("a spread keeps the signed line as its key", () => {
    const spread = event("51603109").markets.find((m) => m.marketId === 6);
    expect(spread!.points[0]!.key).toBe("-3.5");
    expect(spread!.points[0]!.line).toBe(-3.5);
  });

  test("totals name their sides over/under", () => {
    const total = event("51603109").markets.find((m) => m.marketId === 5);
    expect(total!.keyKind).toBe("line");
    expect(total!.points.map((p) => p.role)).toEqual(["over", "under"]);
    expect(total!.points.map((p) => p.side)).toEqual([0, 1]);
  });

  test("a spread names the quoted side and the other", () => {
    const spread = event("51603109").markets.find((m) => m.marketId === 6);
    expect(spread!.points.map((p) => p.role)).toEqual(["quoted", "other"]);
  });

  test("prices at the reference line are selectable", () => {
    const total = event("51603109").markets.find((m) => m.marketId === 5);
    const atLine = referencePrices(total!);
    expect(atLine).toHaveLength(2);
    expect(atLine.every((p) => p.line === 48.5)).toBe(true);
    const moneyline = event("51603109").markets.find((m) => m.marketId === 3);
    expect(referencePrices(moneyline!)).toEqual([]);
  });

  test("periods are separated", () => {
    const periods = new Set(event("51787613").markets.map((m) => m.period));
    expect(periods.has("full")).toBe(true);
    expect(periods.has("h1") || periods.has("h2")).toBe(true);
  });

  test("an event with no open market keeps its empty entry", () => {
    const empty = event("51808859");
    expect(empty.markets).toEqual([]);
  });

  test("refuses a payload that is not the bootstrap shape", () => {
    expect(() =>
      parsePpmBootstrap(null, {
        wagerTypes: METADATA_WAGER_TYPES,
        onShapeLog: SILENT_LOG,
      }),
    ).toThrow();
    expect(() =>
      parsePpmBootstrap([], {
        wagerTypes: METADATA_WAGER_TYPES,
        onShapeLog: SILENT_LOG,
      }),
    ).toThrow();
    expect(() =>
      parsePpmBootstrap([{ c: null }], {
        wagerTypes: METADATA_WAGER_TYPES,
        onShapeLog: SILENT_LOG,
      }),
    ).toThrow();
  });
});

describe("one-sided quotes", () => {
  test("a placeholder second element is not a price", () => {
    const exact = oneSidedEvent("208809881").markets.find(
      (m) => m.marketId === 16,
    );
    expect(exact).toBeDefined();
    expect(exact!.points).toHaveLength(4);
    expect(exact!.points.map((p) => p.decimal)).toEqual([4, 5, 2.2, 4.5]);
    expect(exact!.points.every((p) => p.decimal > 1.01)).toBe(true);
  });

  test("a missing side of a line keeps the side that exists", () => {
    const total = oneSidedEvent("189007771").markets.find(
      (m) => m.marketId === 5,
    );
    expect(total).toBeDefined();
    expect(total!.points).toHaveLength(1);
    expect(total!.points[0]!.key).toBe("28.5");
    expect(total!.points[0]!.line).toBe(28.5);
    expect(total!.points[0]!.side).toBe(1);
    expect(total!.points[0]!.role).toBe("under");
    expect(total!.points[0]!.decimal).toBeCloseTo(15.88, 5);
  });

  test("a per-outcome key is not a line, even when it is numeric", () => {
    const exact = oneSidedEvent("208809881").markets.find(
      (m) => m.marketId === 16,
    );
    expect(exact!.points.map((p) => p.line)).toEqual([null, null, null, null]);
    expect(exact!.points.map((p) => p.side)).toEqual([null, null, null, null]);
  });

  test("moneyline selections stay lineless", () => {
    const moneyline = oneSidedEvent("208809881").markets.find(
      (m) => m.marketId === 3,
    );
    expect(moneyline!.points.map((p) => p.key)).toEqual(["1", "2"]);
    expect(moneyline!.points.every((p) => p.line === null)).toBe(true);
    expect(moneyline!.line).toBeNull();
  });

  test("a pair that prices a book is two-sided, even with an outcome key", () => {
    const exact = oneSidedEvent("51787613").markets.find(
      (m) => m.marketId === 10,
    );
    expect(exact).toBeDefined();
    expect(exact!.keyKind).toBe("outcome");
    expect(exact!.twoSided).toBe(true);
    const key1 = exact!.points.filter((p) => p.key === "1");
    expect(key1.map((p) => p.side)).toEqual([0, 1]);
    expect(key1.map((p) => p.role)).toEqual([null, null]);
    expect(key1.map((p) => p.decimal)).toEqual([3.02, 1.324675]);
  });

  test("a player prop's two-sided quote keeps both prices", () => {
    const prop = oneSidedEvent("189007771").markets.find(
      (m) => m.marketId === 88,
    );
    expect(prop!.points).toHaveLength(2);
    expect(prop!.points.map((p) => p.decimal)).toEqual([1.854701, 1.934579]);
    expect(prop!.points.map((p) => p.line)).toEqual([null, null]);
  });

  test("set/period codes pass through instead of becoming 'full'", () => {
    const markets = oneSidedEvent("208841951").markets;
    expect(new Set(markets.map((m) => m.period))).toEqual(
      new Set(["full", "s1"]),
    );
    const set1 = markets.find((m) => m.period === "s1");
    expect(set1!.points.map((p) => p.decimal)).toEqual([2, 1.769231]);
  });
});

describe("tp-driven line-keyed decoding (event 210767261 probe & Phase 3 invariants)", () => {
  const PROBE_WAGER_TYPES = parsePpmWagerTypeCatalog(
    PROBE_210767261.wagerTypes,
  );
  const parsedProbe = parsePpmEventPrices(
    PROBE_210767261.eventCoefficients.id,
    PROBE_210767261.eventCoefficients,
    { wagerTypes: PROBE_WAGER_TYPES, onShapeLog: SILENT_LOG },
  );

  test("decodes 2373 Total Tackles (tp 5) and 2377/2378 Team Total Tackles (tp 7/8) as line-keyed Over/Under", () => {
    const totalTackles = parsedProbe.markets.find((m) => m.marketId === 2373);
    expect(totalTackles).toBeDefined();
    expect(totalTackles!.keyKind).toBe("line");
    expect(totalTackles!.line).toBe(31.5);
    expect(totalTackles!.twoSided).toBe(true);
    const mainRef = referencePrices(totalTackles!);
    expect(mainRef).toHaveLength(2);
    expect(mainRef.map((p) => [p.line, p.role, p.decimal])).toEqual([
      [31.5, "over", 1.833333],
      [31.5, "under", 1.833333],
    ]);
    const alt325 = totalTackles!.points.filter((p) => p.line === 32.5);
    expect(alt325.map((p) => [p.role, p.decimal])).toEqual([
      ["over", 1.869565],
      ["under", 1.869565],
    ]);

    const t1Tackles = parsedProbe.markets.find((m) => m.marketId === 2377);
    expect(t1Tackles).toBeDefined();
    expect(t1Tackles!.keyKind).toBe("line");
    expect(t1Tackles!.line).toBe(18.5);
    expect(t1Tackles!.twoSided).toBe(true);
    expect(referencePrices(t1Tackles!).map((p) => [p.role, p.decimal])).toEqual(
      [
        ["over", 1.877193],
        ["under", 1.847458],
      ],
    );

    const t2Tackles = parsedProbe.markets.find((m) => m.marketId === 2378);
    expect(t2Tackles).toBeDefined();
    expect(t2Tackles!.keyKind).toBe("line");
    expect(t2Tackles!.line).toBe(13.5);
    expect(t2Tackles!.twoSided).toBe(true);
    expect(referencePrices(t2Tackles!).map((p) => [p.role, p.decimal])).toEqual(
      [
        ["over", 1.78125],
        ["under", 1.980392],
      ],
    );
  });

  test("preserves root markets 5/6 and decodes tp 6 derivative (975 Cards Spread) with quoted/other roles", () => {
    const goalsTotal = parsedProbe.markets.find((m) => m.marketId === 5);
    expect(goalsTotal!.keyKind).toBe("line");
    expect(goalsTotal!.line).toBe(2.5);
    expect(referencePrices(goalsTotal!).map((p) => p.role)).toEqual([
      "over",
      "under",
    ]);

    const spread = parsedProbe.markets.find((m) => m.marketId === 6);
    expect(spread!.keyKind).toBe("line");
    expect(spread!.points[0]!.role).toBe("quoted");
    expect(spread!.points[1]!.role).toBe("other");

    const cardsSpread = parsedProbe.markets.find((m) => m.marketId === 975);
    expect(cardsSpread).toBeDefined();
    expect(cardsSpread!.keyKind).toBe("line");
    expect(cardsSpread!.line).toBe(-0.5);
    expect(referencePrices(cardsSpread!).map((p) => p.role)).toEqual([
      "quoted",
      "other",
    ]);
  });

  test("negative: tp 30/74/99/194/196, overridden marketId 5 (tp 30), and uncataloged marketId 5 do not decode as line-keyed", () => {
    const soloTackles = parsedProbe.markets.find((m) => m.marketId === 1865);
    expect(soloTackles!.keyKind).toBe("outcome");
    expect(
      soloTackles!.points.every((p) => p.line === null && p.role === null),
    ).toBe(true);

    const goalBefore = parsedProbe.markets.find((m) => m.marketId === 307);
    expect(goalBefore!.keyKind).toBe("outcome");
    expect(
      goalBefore!.points.every((p) => p.line === null && p.role === null),
    ).toBe(true);

    const syntheticCatalog = parsePpmWagerTypeCatalog({
      ...PROBE_210767261.wagerTypes,
      "5": { n: "Overridden Total", tp: 30, mcId: 5 },
      "500": { n: "Coach Of Year", tp: 194, mcId: 5 },
    });
    const syntheticEvent = parsePpmEventPrices(
      "synthetic-controls",
      {
        c: {
          m: {
            "5": { o: { "2.5": [1.85, 1.95] }, r: 2.5 },
            "32": { o: { "12.5": [1.85, 1.95] }, r: 12.5 },
            "412": { o: { "132": [1.666667, 1.00001] } },
            "500": { o: { "777": [3.5, 1.00001] } },
          },
        },
      },
      { wagerTypes: syntheticCatalog, onShapeLog: SILENT_LOG },
    );
    for (const m of syntheticEvent.markets) {
      expect(m.keyKind).toBe("outcome");
      expect(m.points.every((p) => p.line === null && p.role === null)).toBe(
        true,
      );
    }

    // No marketId allowlist fallback when catalog lacks market 5
    const uncataloged = parsePpmEventPrices(
      "210767261",
      PROBE_210767261.eventCoefficients,
      { wagerTypes: new Map(), onShapeLog: SILENT_LOG },
    );
    const raw5 = uncataloged.markets.find((m) => m.marketId === 5);
    expect(raw5!.keyKind).toBe("outcome");
    expect(raw5!.points.every((p) => p.line === null && p.role === null)).toBe(
      true,
    );
  });

  test("Phase 3 edge invariants: absent node, missing r, both-sides 1.00001 placeholders, and once-per-snapshot tp-missing logs + metrics", () => {
    const logs: PpmMarketShapeLogEvent[] = [];
    const boot = parsePpmBootstrap(
      [
        {
          t: 1_795_000_000_000,
          c: {
            "evt-1": {
              c: {
                m: {
                  // Absent/empty node for tp 5 stays keyKind "line" with empty points
                  "2373": null,
                  // Populated o without r stays keyKind "line" with market.line: null
                  "2377": { o: { "18.5": [1.877193, 1.847458] } },
                  // Both sides 1.00001 placeholder stays keyKind "line" with points: []
                  "2378": { o: { "13.5": [1.00001, 1.00001] }, r: 13.5 },
                  // Missing tp logs once across whole bootstrap
                  "9901": { o: { "1": 1.9 } },
                },
              },
            },
            "evt-2": {
              c: {
                m: {
                  "9902": { o: { "1": 2.1 } },
                },
              },
            },
          },
        },
      ],
      {
        wagerTypes: PROBE_WAGER_TYPES,
        onShapeLog: (ev) => logs.push(ev),
      },
    );

    const evt1 = boot.events.find((e) => e.eventId === "evt-1")!;
    const m2373 = evt1.markets.find((m) => m.marketId === 2373);
    expect(m2373).toEqual({
      marketId: 2373,
      period: "full",
      line: null,
      keyKind: "line",
      twoSided: false,
      points: [],
    });

    const m2377 = evt1.markets.find((m) => m.marketId === 2377);
    expect(m2377!.keyKind).toBe("line");
    expect(m2377!.line).toBeNull();
    expect(referencePrices(m2377!)).toEqual([]);
    expect(m2377!.points.map((p) => p.line)).toEqual([18.5, 18.5]);

    const m2378 = evt1.markets.find((m) => m.marketId === 2378);
    expect(m2378).toEqual({
      marketId: 2378,
      period: "full",
      line: 13.5,
      keyKind: "line",
      twoSided: false,
      points: [],
    });

    // Logged exactly once per snapshot across multiple events
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: "ppm_market_tp_missing",
      count: 2,
      marketIds: [9901, 9902],
    });
    expect(evt1.shapeCounters).toEqual({
      [PPM_MARKET_SHAPE_METRIC_NAMES.lineKeyed]: 3,
      [PPM_MARKET_SHAPE_METRIC_NAMES.other]: 1,
      [PPM_MARKET_SHAPE_METRIC_NAMES.tpMissing]: 1,
    });
    expect(boot.shapeCounters).toEqual({
      [PPM_MARKET_SHAPE_METRIC_NAMES.lineKeyed]: 3,
      [PPM_MARKET_SHAPE_METRIC_NAMES.other]: 2,
      [PPM_MARKET_SHAPE_METRIC_NAMES.tpMissing]: 2,
    });
  });

  test("decodes legacy & hardcoded-override line-keyed markets via resolvePpmMarketCodec", () => {
    const wagerTypes = parsePpmWagerTypeCatalog({
      "10": { n: "Exact Total" },
      "33": { n: "To Qualify", tp: 30 },
      "71": { n: "Set Spread" },
      "72": { n: "Set Total" },
      "93": { n: "Total Touchdowns" },
      "97": { n: "Longest Field Goal", tp: 3 },
      "98": { n: "Longest Touchdown", tp: 3 },
      "101": { n: "Total Corners" },
      "103": { n: "Spread Corners" },
      "104": { n: "Total Kills" },
      "108": { n: "Spread Kills" },
      "152": { n: "Total Cards" },
      "173": { n: "T1 Total Touchdowns" },
      "174": { n: "T2 Total Touchdowns" },
      "2204": { n: "Total Hits Runs And Rbis", tp: 121 },
      "2819": { n: "Stolen Bases Team Total 1", tp: 109 },
      "2820": { n: "Stolen Bases Team Total 2", tp: 110 },
    });

    const parsed = parsePpmEventPrices(
      "evt-legacy",
      {
        c: {
          m: {
            "10": { o: { "4": [3.48, 1.269542] } },
            "33": { o: { "1": 1.85, "2": 1.95 } },
            "71": { o: { "-1.5": [1.62, 2.29] } },
            "72": { o: { "3.5": [1.61, 2.31] } },
            "93": { o: { "1.5": [1.39, 2.74] } },
            "97": { o: { "49.5": [1.88, 1.88] } },
            "98": { o: { "38.5": [1.87, 1.87] } },
            "101": { o: { "8.5": [1.85, 1.95] }, r: 8.5 },
            "103": { o: { "-0.5": [1.83, 1.88] }, r: -0.5 },
            "104": { o: { "53.5": [1.79, 1.92] } },
            "108": { o: { "-7.5": [1.78, 1.93] } },
            "152": { o: { "1.5": [2.14, 1.67] } },
            "173": { o: { "0.5": [1.7, 2.07] } },
            "174": { o: { "1.5": [2.12, 1.66] } },
            "2204": { o: { "24.5": [1.85, 1.95] } },
            "2819": { o: { "1.5": [1.9, 1.9] } },
            "2820": { o: { "0.5": [1.75, 2.05] } },
          },
        },
      },
      { wagerTypes, onShapeLog: SILENT_LOG },
    );

    const byId = new Map(parsed.markets.map((m) => [m.marketId, m]));
    for (const totalId of [
      72, 93, 97, 98, 101, 104, 152, 173, 174, 2204, 2819, 2820,
    ]) {
      const m = byId.get(totalId)!;
      expect(m.keyKind).toBe("line");
      expect(m.points.map((p) => p.role)).toEqual(["over", "under"]);
    }
    for (const spreadId of [71, 103, 108]) {
      const m = byId.get(spreadId)!;
      expect(m.keyKind).toBe("line");
      expect(m.points.map((p) => p.role)).toEqual(["quoted", "other"]);
    }
    expect(byId.get(10)!.keyKind).toBe("outcome");
    expect(byId.get(33)!.keyKind).toBe("outcome");

    // Empty catalog remains fail-closed even for legacy market 101
    const uncataloged = parsePpmEventPrices(
      "evt-empty",
      { c: { m: { "101": { o: { "8.5": [1.85, 1.95] }, r: 8.5 } } } },
      { wagerTypes: new Map(), onShapeLog: SILENT_LOG },
    );
    expect(uncataloged.markets[0]!.keyKind).toBe("outcome");

    // Legacy/override standard-line markets must count under line_keyed_total, not other_total
    expect(parsed.shapeCounters).toEqual({
      [PPM_MARKET_SHAPE_METRIC_NAMES.lineKeyed]: 15,
      [PPM_MARKET_SHAPE_METRIC_NAMES.other]: 2,
      [PPM_MARKET_SHAPE_METRIC_NAMES.tpMissing]: 0,
    });
  });

  test("unifies classification across 33(tp=5), malformed 5(tp=null), and 5(tp=6) reassignments without Market 1 log noise", () => {
    const logs: PpmMarketShapeLogEvent[] = [];
    const wagerTypes = parsePpmWagerTypeCatalog({
      "5": { n: "Broken Total", tp: null },
      "6": { n: "Reassigned Spread-to-Total", tp: 5 },
      "33": { n: "To Qualify", tp: 5 },
      "101": { n: "Total Corners" },
    });

    const parsed = parsePpmEventPrices(
      "evt-unified",
      {
        c: {
          m: {
            "1": { o: { "1": 1.85, "2": 2.05 } },
            "5": { o: { "2.5": [1.85, 1.95] }, r: 2.5 },
            "6": { o: { "2.5": [1.88, 1.92] }, r: 2.5 },
            "33": { o: { "1": 1.85, "2": 1.95 } },
            "101": { o: { "8.5": [1.85, 1.95] }, r: 8.5 },
          },
        },
      },
      { wagerTypes, onShapeLog: (ev) => logs.push(ev) },
    );

    const byId = new Map(parsed.markets.map((m) => [m.marketId, m]));
    expect(byId.get(1)?.keyKind).toBe("outcome");
    expect(byId.get(5)?.keyKind).toBe("outcome");
    expect(byId.get(6)?.keyKind).toBe("line");
    expect(byId.get(6)?.points.map((p) => p.role)).toEqual(["over", "under"]);
    expect(byId.get(33)?.keyKind).toBe("outcome");
    expect(byId.get(101)?.keyKind).toBe("line");

    // Market 1 (uncataloged base figureLess) is suppressed; only malformed market 5 logs tp_missing
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: "ppm_market_tp_missing",
      count: 1,
      marketIds: [5],
    });
    expect(parsed.shapeCounters).toEqual({
      [PPM_MARKET_SHAPE_METRIC_NAMES.lineKeyed]: 2,
      [PPM_MARKET_SHAPE_METRIC_NAMES.other]: 3,
      [PPM_MARKET_SHAPE_METRIC_NAMES.tpMissing]: 1,
    });
  });
});
