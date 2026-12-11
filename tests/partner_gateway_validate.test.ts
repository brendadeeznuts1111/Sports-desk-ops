import { describe, expect, test } from "bun:test";
import {
  asLineHundredths,
  eventId,
  parseAsCents,
  wagerId,
} from "../design/domain-branded-types.ts";
import { traceId } from "../lib/trace_id.ts";
import {
  boardViewFromSnapshot,
  type BoardView,
} from "../lib/partner_gateway/board_view.ts";
import {
  DEFAULT_GATEWAY_TOLERANCE_POLICY,
  GATEWAY_REJECT_CODES,
  validateWagerAgainstBoard,
  type GatewayRejectCode,
  type GatewayTolerancePolicy,
  type WagerBoardCheckInput,
} from "../lib/partner_gateway/validate_wager_against_board.ts";
import { XML_INGEST_SINK } from "../src/lib/xml_ingest_r2_publish.ts";
import {
  createBoardSnapshot,
  reindexBoardSnapshot,
} from "../src/lib/board_snapshot.ts";
import { packSubSportComboKey15 } from "../src/lib/portal_taxonomy_normalizer.ts";

const TRACE = traceId("0190a6e4-3c5b-7d2e-9f10-123456789abc");
const WAGER = wagerId("1001");
const NOW = 1_700_000_060_000;

interface Row {
  readonly eventId32: number;
  readonly marketKey15: number;
  readonly line: number;
  readonly unknown?: boolean;
  readonly price?: number | null;
}

/** Probe key is the group index, so each market keeps its own alt-line range. */
function groupedBoard(rows: readonly Row[], ageMs = 1_000): BoardView {
  const groups: number[][] = [];
  const lookup = new Map<string, number>();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const id = `${row.eventId32}:${row.marketKey15}`;
    let key = lookup.get(id);
    if (key === undefined) {
      key = groups.length;
      lookup.set(id, key);
      groups.push([]);
    }
    groups[key]!.push(index);
  }
  return {
    generationU32: 7,
    dataWindowMaxEpochMs: NOW - ageMs,
    probeKey(eventId32, marketKey15) {
      return lookup.get(`${eventId32}:${marketKey15}`) ?? -1;
    },
    rowCount(key) {
      return groups[key]?.length ?? 0;
    },
    lineAt(key, ordinal) {
      return rows[groups[key]![ordinal]!]!.line;
    },
    isLineUnknownAt(key, ordinal) {
      return rows[groups[key]![ordinal]!]!.unknown === true;
    },
    priceCentsAt(key, ordinal) {
      return rows[groups[key]![ordinal]!]!.price ?? null;
    },
  };
}

function input(
  overrides: Partial<WagerBoardCheckInput> = {},
): WagerBoardCheckInput {
  return {
    traceId: TRACE,
    wagerId: WAGER,
    eventId: eventId(10),
    eventMapped: true,
    marketKey15: 4,
    altOrdinal8: null,
    lineHundredths: asLineHundredths(100),
    priceCents: parseAsCents(-110),
    nowEpochMs: NOW,
    ...overrides,
  };
}

function codesOf(
  rows: readonly Row[],
  overrides: Partial<WagerBoardCheckInput> = {},
  policy?: GatewayTolerancePolicy,
  ageMs = 1_000,
): GatewayRejectCode[] {
  const verdict = validateWagerAgainstBoard(
    input(overrides),
    groupedBoard(rows, ageMs),
    policy,
  );
  return verdict.reasons.map((reason) => reason.code);
}

const ONE: Row = { eventId32: 10, marketKey15: 4, line: 100, price: -110 };

describe("validateWagerAgainstBoard", () => {
  test("defaults to 60s, 0.50 points, and fail-closed", () => {
    expect(DEFAULT_GATEWAY_TOLERANCE_POLICY).toEqual({
      maxBoardAgeMs: 60_000,
      maxLineMoveHundredths: 50,
      onPriceNotEvaluable: "reject",
    });
    expect(DEFAULT_GATEWAY_TOLERANCE_POLICY.maxBoardAgeMs).toBeLessThan(
      XML_INGEST_SINK.slaMs,
    );
    expect(() =>
      validateWagerAgainstBoard(input(), groupedBoard([ONE]), {
        ...DEFAULT_GATEWAY_TOLERANCE_POLICY,
        maxBoardAgeMs: XML_INGEST_SINK.slaMs + 1,
      }),
    ).toThrow("ERR_GATEWAY_POLICY_INVALID");
  });

  test("covers every reject code, including alt-line disambiguation", () => {
    const seen = new Set<GatewayRejectCode>();
    const record = (codes: readonly GatewayRejectCode[]) => {
      for (const code of codes) seen.add(code);
      return codes;
    };

    const unavailable = validateWagerAgainstBoard(input(), null);
    expect(record(unavailable.reasons.map((reason) => reason.code))).toEqual([
      "BOARD_UNAVAILABLE",
      "PRICE_NOT_EVALUABLE",
    ]);
    expect(unavailable.ok).toBe(false);
    expect(unavailable.generationU32).toBeNull();

    expect(record(codesOf([ONE], {}, undefined, 60_001))).toEqual([
      "BOARD_STALE",
    ]);
    expect(codesOf([ONE], {}, undefined, 60_000)).toEqual([]);
    expect(codesOf([ONE], {}, undefined, -1)).toContain("BOARD_STALE");

    expect(record(codesOf([ONE], { eventMapped: false }))).toEqual([
      "EVENT_UNMAPPED",
    ]);
    expect(record(codesOf([ONE], { eventId: null }))).toEqual([
      "EVENT_ID_MISSING",
      "PRICE_NOT_EVALUABLE",
    ]);
    expect(codesOf([ONE], { eventId: eventId(0) })).toContain(
      "EVENT_ID_MISSING",
    );

    expect(record(codesOf([ONE], { marketKey15: 99 }))).toEqual([
      "MARKET_NOT_ON_BOARD",
      "PRICE_NOT_EVALUABLE",
    ]);
    expect(codesOf([ONE], { marketKey15: null })).toContain(
      "MARKET_NOT_ON_BOARD",
    );

    const alts: Row[] = [
      ONE,
      { eventId32: 10, marketKey15: 4, line: 150, price: -110 },
    ];
    expect(record(codesOf(alts))).toEqual([
      "MARKET_AMBIGUOUS",
      "PRICE_NOT_EVALUABLE",
    ]);
    expect(codesOf(alts, { altOrdinal8: 1 })).toEqual([]);

    expect(record(codesOf([{ ...ONE, unknown: true, price: -110 }]))).toEqual([
      "LINE_UNKNOWN_ON_BOARD",
    ]);
    expect(record(codesOf([{ ...ONE, line: 151 }]))).toEqual([
      "LINE_MOVED_BEYOND_TOLERANCE",
    ]);
    expect(codesOf([{ ...ONE, line: 150 }])).toEqual([]);

    expect(
      record(
        codesOf([{ ...ONE, price: null }], { priceCents: parseAsCents(-110) }),
      ),
    ).toEqual(["PRICE_NOT_EVALUABLE"]);
    expect(
      codesOf(
        [{ ...ONE, price: null }],
        { priceCents: null },
        {
          ...DEFAULT_GATEWAY_TOLERANCE_POLICY,
          onPriceNotEvaluable: "allow",
        },
      ),
    ).toEqual([]);
    expect(record(codesOf([{ ...ONE, price: -161 }]))).toEqual([
      "PRICE_MOVED_BEYOND_TOLERANCE",
    ]);
    expect(codesOf([{ ...ONE, price: -160 }])).toEqual([]);

    expect([...seen].sort()).toEqual([...GATEWAY_REJECT_CODES].sort());
  });

  test("collects every applicable reason in check order", () => {
    const verdict = validateWagerAgainstBoard(
      input({
        eventId: null,
        eventMapped: false,
        lineHundredths: asLineHundredths(400),
        priceCents: null,
      }),
      groupedBoard([{ ...ONE, line: 0, unknown: true }], 90_000),
    );
    expect(verdict.reasons.map((reason) => reason.code)).toEqual([
      "BOARD_STALE",
      "EVENT_ID_MISSING",
      "EVENT_UNMAPPED",
      "PRICE_NOT_EVALUABLE",
    ]);
    expect(verdict.traceId).toBe(TRACE);
    expect(verdict.wagerId).toBe(WAGER);
  });

  test("a fresh single line inside both tolerances is valid", () => {
    const verdict = validateWagerAgainstBoard(
      input({
        lineHundredths: asLineHundredths(150),
        priceCents: parseAsCents(-160),
      }),
      groupedBoard([{ ...ONE, line: 100, price: -110 }]),
    );
    expect(verdict.ok).toBe(true);
    expect(verdict.reasons).toEqual([]);
    expect(verdict.resolvedOrdinal).toBe(0);
    expect(verdict.generationU32).toBe(7);
  });

  test("the snapshot adapter uses the Tier-0 CSR range and has no price", () => {
    const snapshot = createBoardSnapshot(4);
    const market = packSubSportComboKey15(1, 2, 3, 1);
    const other = packSubSportComboKey15(1, 0, 0, 0);
    const store = snapshot.store;
    store.eventId32Col[0] = 10;
    store.eventId32Col[1] = 10;
    store.eventId32Col[2] = 11;
    store.eventId32Col[3] = 0;
    store.packedComboKey15Col[0] = market;
    store.packedComboKey15Col[1] = market;
    store.packedComboKey15Col[2] = other;
    store.packedComboKey15Col[3] = other;
    store.lineHundredthsI32Col[0] = 100;
    store.lineHundredthsI32Col[1] = 250;
    store.lineHundredthsI32Col[2] = 0;
    store.lineHundredthsI32Col[3] = 0;
    store.lineUnknownFlags![0] = 1 << 2;
    store.count = 4;
    store.malformedLineCount = 1;
    reindexBoardSnapshot(snapshot);
    const view = boardViewFromSnapshot(snapshot, 4, NOW - 1_000);

    const ambiguous = validateWagerAgainstBoard(
      input({ marketKey15: market, priceCents: null }),
      view,
      { ...DEFAULT_GATEWAY_TOLERANCE_POLICY, onPriceNotEvaluable: "allow" },
    );
    expect(ambiguous.reasons.map((reason) => reason.code)).toEqual([
      "MARKET_AMBIGUOUS",
    ]);

    const secondAlt = validateWagerAgainstBoard(
      input({
        marketKey15: market,
        altOrdinal8: 1,
        lineHundredths: asLineHundredths(250),
        priceCents: null,
      }),
      view,
      { ...DEFAULT_GATEWAY_TOLERANCE_POLICY, onPriceNotEvaluable: "allow" },
    );
    expect(secondAlt.ok).toBe(true);
    expect(secondAlt.resolvedOrdinal).toBe(1);

    const unknown = validateWagerAgainstBoard(
      input({
        eventId: eventId(11),
        marketKey15: other,
        priceCents: null,
      }),
      view,
      { ...DEFAULT_GATEWAY_TOLERANCE_POLICY, onPriceNotEvaluable: "allow" },
    );
    expect(unknown.reasons.map((reason) => reason.code)).toEqual([
      "LINE_UNKNOWN_ON_BOARD",
    ]);

    const missing = validateWagerAgainstBoard(
      input({ eventId: null, marketKey15: market }),
      view,
    );
    expect(missing.reasons.map((reason) => reason.code)).toContain(
      "EVENT_ID_MISSING",
    );
    expect(missing.reasons.map((reason) => reason.code)).toContain(
      "PRICE_NOT_EVALUABLE",
    );
    expect(view.priceCentsAt(0, 0)).toBeNull();
  });
});
