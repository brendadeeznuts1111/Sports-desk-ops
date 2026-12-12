/**
 * @file tests/ppm_market_shape.test.ts
 * @description Phase 4 table-driven tests, living census validation, and
 * observability counter pins for `lib/ppm_market_shape.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  classifyPpmMarket,
  PPM_LINE_KEYED_TP,
  PPM_MARKET_SHAPE_METRIC_NAMES,
  PpmMarketShapeTracker,
  PpmTopicWagerTypeStore,
  parsePpmWagerTypeCatalog,
  topicFlavorFromPpmTopic,
  type PpmMarketShapeLogEvent,
} from "../lib/ppm_market_shape.ts";

interface WireWagerTypeRaw {
  readonly tp?: number;
  readonly mcId?: number;
  readonly bId?: number;
  readonly n?: string;
  readonly po?: string | boolean;
}

interface WagerTypesCensusFixture {
  readonly provenance: {
    readonly source: string;
    readonly capturedDate: string;
  };
  readonly prematchWagerTypes: Readonly<Record<string, WireWagerTypeRaw>>;
  readonly liveWagerTypes: Readonly<Record<string, WireWagerTypeRaw>>;
}

const CENSUS_URL = new URL(
  "./fixtures/ppm/wager-types.census.2026-12-11.json.gz",
  import.meta.url,
);
const CENSUS_GZ = new Uint8Array(await Bun.file(CENSUS_URL).arrayBuffer());
const CENSUS = JSON.parse(
  new TextDecoder().decode(Bun.gunzipSync(CENSUS_GZ)),
) as WagerTypesCensusFixture;

const PREMATCH_CATALOG = parsePpmWagerTypeCatalog(CENSUS.prematchWagerTypes);
const LIVE_CATALOG = parsePpmWagerTypeCatalog(CENSUS.liveWagerTypes);

const LEGACY_ALLOWLIST_IDS = [5, 6, 7, 8] as const;

describe("ppm_market_shape (Phase 1 & Phase 4 living census matrix)", () => {
  test("PPM_LINE_KEYED_TP holds only template parent ids 5, 6, 7, 8", () => {
    expect([...PPM_LINE_KEYED_TP].sort((a, b) => a - b)).toEqual([5, 6, 7, 8]);
  });

  const matrix: ReadonlyArray<{
    readonly label: string;
    readonly marketId: number;
    readonly expectedKind: "line-keyed" | "other";
    readonly expectedTp: number;
  }> = [
    // Positive: main lines & derivative tackles totals
    { label: "Total", marketId: 5, expectedKind: "line-keyed", expectedTp: 5 },
    { label: "Spread", marketId: 6, expectedKind: "line-keyed", expectedTp: 6 },
    {
      label: "Team Total 1",
      marketId: 7,
      expectedKind: "line-keyed",
      expectedTp: 7,
    },
    {
      label: "Team Total 2",
      marketId: 8,
      expectedKind: "line-keyed",
      expectedTp: 8,
    },
    {
      label: "Total Tackles",
      marketId: 2373,
      expectedKind: "line-keyed",
      expectedTp: 5,
    },
    {
      label: "Team1 Total Tackles",
      marketId: 2377,
      expectedKind: "line-keyed",
      expectedTp: 7,
    },
    {
      label: "Team2 Total Tackles",
      marketId: 2378,
      expectedKind: "line-keyed",
      expectedTp: 8,
    },
    {
      label: "Cards Spread (tp 6 derivative)",
      marketId: 975,
      expectedKind: "line-keyed",
      expectedTp: 6,
    },
    // Negative controls: outrights
    {
      label: "Outright Winner",
      marketId: 30,
      expectedKind: "other",
      expectedTp: 30,
    },
    {
      label: "Top 5 Finish (prematch root)",
      marketId: 31,
      expectedKind: "other",
      expectedTp: 31,
    },
    {
      label: "Top 10 Finish (tp 30)",
      marketId: 32,
      expectedKind: "other",
      expectedTp: 30,
    },
    {
      label: "Top 20 Finish",
      marketId: 117,
      expectedKind: "other",
      expectedTp: 117,
    },
    {
      label: "To Miss Cut",
      marketId: 119,
      expectedKind: "other",
      expectedTp: 119,
    },
    // Negative controls: player props
    {
      label: "Man Of The Match",
      marketId: 44,
      expectedKind: "other",
      expectedTp: 30,
    },
    { label: "MVP", marketId: 194, expectedKind: "other", expectedTp: 30 },
    {
      label: "Total Defensive Tackles",
      marketId: 480,
      expectedKind: "other",
      expectedTp: 74,
    },
    // Negative controls: tp 196, 99, 74
    {
      label: "Winning Conference (tp 196)",
      marketId: 412,
      expectedKind: "other",
      expectedTp: 196,
    },
    {
      label: "To Make The Final (tp 99)",
      marketId: 2799,
      expectedKind: "other",
      expectedTp: 99,
    },
    {
      label: "Total Solo Tackles (tp 74)",
      marketId: 1865,
      expectedKind: "other",
      expectedTp: 74,
    },
  ];

  test.each(matrix)(
    "classifies $marketId ($label) from resolved wagerType.tp as $expectedKind",
    ({ marketId, expectedKind, expectedTp }) => {
      const entry = PREMATCH_CATALOG.get(marketId);
      expect(entry).toBeDefined();
      expect(entry!.tp).toBe(expectedTp);
      expect(classifyPpmMarket(entry!)).toEqual({ kind: expectedKind });
    },
  );

  test("edge: tp absent or non-numeric classifies as other and logs once per snapshot", () => {
    const logs: PpmMarketShapeLogEvent[] = [];
    const tracker = new PpmMarketShapeTracker((entry) => logs.push(entry));

    expect(classifyPpmMarket({})).toEqual({ kind: "other" });
    expect(classifyPpmMarket(null)).toEqual({ kind: "other" });
    expect(classifyPpmMarket(undefined)).toEqual({ kind: "other" });
    expect(classifyPpmMarket({ tp: Number.NaN })).toEqual({ kind: "other" });
    expect(classifyPpmMarket({ tp: Number.POSITIVE_INFINITY })).toEqual({
      kind: "other",
    });

    // Non-numeric raw wire tp stays undefined (not coerced to marketId)
    const malformedCatalog = parsePpmWagerTypeCatalog({
      "9001": { n: "NonNumericTp", tp: "5" },
      "9002": { n: "NullTp", tp: null },
      "2373": { n: "Total Tackles", tp: 5 },
    });
    expect(malformedCatalog.get(9001)?.tp).toBeUndefined();
    expect(malformedCatalog.get(9002)?.tp).toBeUndefined();

    expect(tracker.classify(9001, malformedCatalog.get(9001))).toEqual({
      kind: "other",
    });
    expect(tracker.classify(9002, malformedCatalog.get(9002))).toEqual({
      kind: "other",
    });
    expect(tracker.classify(5, undefined)).toEqual({ kind: "other" });
    expect(tracker.classify(2373, malformedCatalog.get(2373))).toEqual({
      kind: "line-keyed",
    });

    tracker.flushLogs();
    tracker.flushLogs(); // idempotent within a snapshot

    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: "ppm_market_tp_missing",
      count: 3,
      marketIds: [5, 9001, 9002],
    });
  });

  test("edge: marketId in {5,6,7,8} with tp outside {5,6,7,8} classifies as other (behavior change vs allowlist)", () => {
    for (const id of LEGACY_ALLOWLIST_IDS) {
      expect(classifyPpmMarket({ tp: 30 })).toEqual({ kind: "other" });
      expect(classifyPpmMarket({ tp: 99 })).toEqual({ kind: "other" });
      expect(classifyPpmMarket({ tp: undefined })).toEqual({ kind: "other" });
      // Catalog override with non-line-keyed tp overrides legacy marketId match
      const overridden = parsePpmWagerTypeCatalog({
        [String(id)]: { n: `Overridden ${id}`, tp: 30 },
      });
      expect(classifyPpmMarket(overridden.get(id))).toEqual({ kind: "other" });
    }
  });

  test("edge (D6): po: 'bb' shares the identical line-keyed classification when tp in {5,6,7,8}", () => {
    expect(classifyPpmMarket({ tp: 5, po: "bb" })).toEqual({
      kind: "line-keyed",
    });
    expect(classifyPpmMarket({ tp: 6, po: "bb" })).toEqual({
      kind: "line-keyed",
    });
    expect(classifyPpmMarket({ tp: 30, po: "bb" })).toEqual({
      kind: "other",
    });
  });

  test("edge: prematch vs live tp divergence (real marketId 240 Total Tie Breaks) resolves per topic and logs once", () => {
    const store = new PpmTopicWagerTypeStore();
    const logs: PpmMarketShapeLogEvent[] = [];

    store.updateTopic("prematch", PREMATCH_CATALOG, (ev) => logs.push(ev));
    store.updateTopic("live", LIVE_CATALOG, (ev) => logs.push(ev));

    // Re-hydrating the same catalogs must not re-emit already logged divergences
    store.updateTopic("live", LIVE_CATALOG, (ev) => logs.push(ev));

    const pm240 = store
      .catalogForTopic("prematch.main.U0VWU1NWUkJSMFU9.eventCoefficients.1")
      .get(240);
    const lv240 = store
      .catalogForTopic("live.main.U0VWU1NWUkJSMFU9.eventCoefficients.1")
      .get(240);
    expect(classifyPpmMarket(pm240)).toEqual({ kind: "line-keyed" });
    expect(classifyPpmMarket(lv240)).toEqual({ kind: "other" });

    // Unknown topic/flavor never falls back across flavors
    expect(store.catalogForTopic("unknown").size).toBe(0);

    // Census has 3 real tp divergences: 31, 240, 2973
    expect(store.getDivergentMarketIds()).toEqual([31, 240, 2973]);
    expect(logs.map((l) => l.marketId).sort((a, b) => a! - b!)).toEqual([
      31, 240, 2973,
    ]);
    const div240 = logs.find((l) => l.marketId === 240)!;
    expect(div240).toMatchObject({
      event: "ppm_market_tp_topic_divergence",
      marketId: 240,
      prematchTp: 5,
      liveTp: 240,
    });
  });

  test("living census: zero OTHER for tp in {5,6,7,8} and exact FN/FP shadow diff across prematch (2815) & live (2819)", () => {
    expect(PREMATCH_CATALOG.size).toBe(2815);
    expect(LIVE_CATALOG.size).toBe(2819);

    for (const [label, rawMap, catalog] of [
      ["prematch", CENSUS.prematchWagerTypes, PREMATCH_CATALOG] as const,
      ["live", CENSUS.liveWagerTypes, LIVE_CATALOG] as const,
    ]) {
      const fnIds: number[] = [];
      const fpIds: number[] = [];
      let tp6Derivatives = 0;

      for (const [key, raw] of Object.entries(rawMap)) {
        const id = Number(key);
        const entry = catalog.get(id);
        const shape = classifyPpmMarket(entry);

        if (raw.tp !== undefined && PPM_LINE_KEYED_TP.has(raw.tp)) {
          expect(shape.kind).toBe("line-keyed");
        }
        if (raw.tp === 6) tp6Derivatives += 1;

        const oldLineKeyed = (
          LEGACY_ALLOWLIST_IDS as readonly number[]
        ).includes(id);
        const newLineKeyed = shape.kind === "line-keyed";
        if (!oldLineKeyed && newLineKeyed) fnIds.push(id);
        if (oldLineKeyed && !newLineKeyed) fpIds.push(id);
      }

      expect(tp6Derivatives).toBe(19);
      expect(fpIds).toEqual([]);
      expect(fnIds.length).toBe(label === "prematch" ? 306 : 305);
    }
  });

  test("observability counter names and emitted snapshot shape are pinned", () => {
    expect(PPM_MARKET_SHAPE_METRIC_NAMES).toEqual({
      lineKeyed: "ppm_market_shape_classified_line_keyed_total",
      other: "ppm_market_shape_classified_other_total",
      tpMissing: "ppm_market_shape_tp_missing_total",
    });

    const tracker = new PpmMarketShapeTracker(() => {});
    tracker.classify(5, PREMATCH_CATALOG.get(5));
    tracker.classify(2373, PREMATCH_CATALOG.get(2373));
    tracker.classify(412, PREMATCH_CATALOG.get(412));
    tracker.classify(999999, undefined);
    tracker.classify(999998, {});
    tracker.flushLogs();

    expect(tracker.snapshot()).toEqual({
      ppm_market_shape_classified_line_keyed_total: 2,
      ppm_market_shape_classified_other_total: 3,
      ppm_market_shape_tp_missing_total: 2,
    });
  });

  test("topicFlavorFromPpmTopic normalizes live/prematch topics and rejects unknown topics", () => {
    expect(topicFlavorFromPpmTopic("live")).toBe("live");
    expect(
      topicFlavorFromPpmTopic(
        "  LIVE.main.U0VWU1NWUkJSMFU9.eventCoefficients.5 ",
      ),
    ).toBe("live");
    expect(topicFlavorFromPpmTopic("prematch")).toBe("prematch");
    expect(
      topicFlavorFromPpmTopic(
        "PreMatch.main.U0VWU1NWUkJSMFU9.eventCoefficients.5",
      ),
    ).toBe("prematch");
    expect(topicFlavorFromPpmTopic("livewire")).toBeNull();
    expect(topicFlavorFromPpmTopic("")).toBeNull();
  });

  test("parsePpmWagerTypeCatalog rejects non-canonical numeric keys while retaining valid positive integers", () => {
    const parsed = parsePpmWagerTypeCatalog({
      "5": { n: "Total" },
      "02": { n: "LeadingZero", tp: 5 },
      " 6 ": { n: "Padded", tp: 6 },
      "1e21": { n: "Scientific", tp: 5 },
      "-5": { n: "Negative", tp: 5 },
      "12.5": { n: "Float", tp: 5 },
    });
    expect([...parsed.keys()]).toEqual([5]);
  });

  test("PpmTopicWagerTypeStore recomputes active divergences when topics reconcile", () => {
    const store = new PpmTopicWagerTypeStore();
    const logs: PpmMarketShapeLogEvent[] = [];

    store.updateTopic(
      "prematch",
      parsePpmWagerTypeCatalog({ "240": { n: "Tie Breaks", tp: 5 } }),
      (ev) => logs.push(ev),
    );
    store.updateTopic(
      "live",
      parsePpmWagerTypeCatalog({ "240": { n: "Tie Breaks", tp: 240 } }),
      (ev) => logs.push(ev),
    );
    expect(store.getDivergentMarketIds()).toEqual([240]);
    expect(logs).toHaveLength(1);

    // Once live aligns with prematch tp, getDivergentMarketIds must clear 240
    store.updateTopic(
      "live",
      parsePpmWagerTypeCatalog({ "240": { n: "Tie Breaks", tp: 5 } }),
      (ev) => logs.push(ev),
    );
    expect(store.getDivergentMarketIds()).toEqual([]);
    expect(logs).toHaveLength(1);
  });
});
