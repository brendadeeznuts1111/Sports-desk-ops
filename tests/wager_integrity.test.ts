import { describe, expect, test } from "bun:test";
import {
  classifyAndVerifyWagerLeg,
  ERR_SD_JOIN_CUSTOMER_CONFLICT,
  ERR_SD_R2_REPORT_UNAVAILABLE,
  ERR_SD_RESULT_SIGN_MISMATCH,
  ERR_SD_WAGER_STATE_INVALID,
  joinPendingToGSLiveTicker,
} from "../lib/wager_integrity.ts";
import { customerRowsFromLiveCaptures } from "../lib/customer_source_rows.ts";
import { tallyRows } from "../scripts/fetch-bet-tally.ts";
import { betTickerFile, liveTickerFile } from "../lib/live_wagers.ts";
import {
  classifyR2Report,
  fetchLiveFeedObject,
  inspectR2Report,
} from "../lib/live_feed_source.ts";
import {
  buildLiveWagerReport,
  formatWagerQuality,
  toLiveWagerLegs,
  toLiveWagers,
} from "../scripts/gslive_wagers_by_state.ts";

const base = {
  ticketNumber: 42,
  customerId: 7,
  riskCents: 100,
  toWinCents: 120,
};
describe("normalized wager integrity", () => {
  for (const [state, aliases, netResultCents] of [
    ["PENDING", ["P", "pending", " open "], 0],
    ["WON", ["W", "win", "WON"], 120],
    ["LOST", ["L", "lose", "loss", "LOST"], -100],
    ["PUSH", ["X", "push", "tie"], 0],
    ["VOID", ["V", "VOID", "cancel", "canceled", "cancelled"], 0],
  ] as const) {
    test(`${state} requires signed integer net cents`, () => {
      for (const rawStatus of aliases) {
        expect(
          classifyAndVerifyWagerLeg({ ...base, rawStatus, netResultCents }),
        ).toEqual({ ...base, state, netResultCents });
      }
      for (const bad of [
        -1,
        0,
        1,
        NaN,
        Infinity,
        -Infinity,
        0.5,
        -0.5,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        if (
          Number.isSafeInteger(bad) &&
          Math.sign(bad) === Math.sign(netResultCents)
        )
          continue;
        expect(() =>
          classifyAndVerifyWagerLeg({
            ...base,
            rawStatus: state,
            netResultCents: bad,
          }),
        ).toThrow(ERR_SD_RESULT_SIGN_MISMATCH);
      }
    });
  }
  test("refuses ambiguous statuses, unsafe identities and bad stake units", () => {
    const wager = { ...base, rawStatus: "P", netResultCents: 0 };
    for (const replacement of [
      { rawStatus: "1" },
      { rawStatus: "" },
      { rawStatus: "constructor" },
      { ticketNumber: NaN },
      { customerId: 0 },
      { riskCents: -1 },
      { toWinCents: 1.5 },
    ]) {
      expect(() =>
        classifyAndVerifyWagerLeg({ ...wager, ...replacement }),
      ).toThrow(ERR_SD_WAGER_STATE_INVALID);
    }
  });
});

const window = {
  fromEpochSec: 100,
  toEpochSec: 200,
  dateFilterBy: "logTime",
  capturedAt: "2026-12-14T04:22:24.000Z",
} as const;
const straight = {
  partnerID: "118",
  type: "0",
  state: "2",
  betGroupResult: "1.20",
  ticketNumber: "42",
};

describe("Partner 118 lifecycle through the report builder", () => {
  test("reads each lifecycle even when the most common field is a display label", () => {
    const input = [
      { ...straight, state: 1, State: "win", betGroupResult: null },
      { ...straight, ticketNumber: "43", state: 2, isWin: 1, result: "1.20" },
      { partnerID: "119", ticketNumber: "44", State: 2, result: "-2" },
      { ticketNumber: "45", State: "push", result: 0 },
      { ticketNumber: "46", status: "cancel", result: 0 },
    ];
    const rows = toLiveWagers(input);
    const expected = ["pending", "win", "lose", "push", "cancel"];
    expect(rows.map((r) => r.state)).toEqual(expected);
    expect(toLiveWagerLegs(rows).legs.map((l) => l.state)).toEqual(expected);
    expect(tallyRows(input).counts).toEqual({
      pending: 1,
      win: 1,
      lose: 1,
      push: 1,
      cancel: 1,
    });
    const report = buildLiveWagerReport(rows, window);
    expect(report.quality.numericStateCodes).toEqual([1, 2]);
    expect(report.states.map((r) => r.state)).toEqual(expected);
  });
  test("a display label cannot bypass the per-leg sign check", () => {
    const mixed = [
      { State: "win" },
      { State: "win" },
      { ...straight, State: "win", state: 2, isWin: 1, result: "-1.00" },
    ];
    expect(() => toLiveWagers(mixed)).toThrow(ERR_SD_RESULT_SIGN_MISMATCH);
    expect(() => tallyRows(mixed)).toThrow(ERR_SD_RESULT_SIGN_MISMATCH);
  });
  test("preserves pending, both signs of completed tickets, zero and unclassified cashout", () => {
    const rows = toLiveWagers([
      {
        ...straight,
        state: 1,
        betGroupResult: null,
        gradeTime: null,
        calcTime: "0",
        resultTime: 0,
        result: null,
      },
      { ...straight, ticketNumber: "43", isWin: "1", result: "1.20" },
      {
        ...straight,
        ticketNumber: "44",
        state: 2,
        betGroupResult: "-1.00",
        isWin: 0,
        result: -1,
      },
      { ...straight, ticketNumber: "45", betGroupResult: "0" },
      { ...straight, ticketNumber: "46", state: "3" },
    ]);
    expect(rows.map((r) => r.state)).toEqual([
      "pending",
      "win",
      "lose",
      "push",
      "other",
    ]);
    expect(toLiveWagerLegs(rows).legs.map((r) => r.state)).toEqual(
      rows.map((r) => r.state),
    );
    const report = buildLiveWagerReport(rows, window);
    expect(report.states.map((r) => r.state)).toEqual([
      "pending",
      "win",
      "lose",
      "push",
      "other",
    ]);
    expect(report.quality.numericStateCodes).toEqual([1, 2, 3]);
    expect(report.quality.coherenceViolations).toEqual({
      winResultNonPositive: 0,
      loseResultNonNegative: 0,
    });
    expect(formatWagerQuality(report)).not.toContain("1->win");
  });
  test("retains the ordinary outcome enumeration outside Partner 118", () => {
    const rows = toLiveWagers([
      { partnerID: "119", state: 1 },
      { state: "2" },
      { state: 3 },
      { state: 99 },
    ]);
    expect(toLiveWagerLegs(rows).legs.map((r) => r.state)).toEqual([
      "win",
      "lose",
      "push",
      "(code 99)",
    ]);
  });
  test("parlay legs use their own decisions and never inherit ticket net", () => {
    const group = { ...straight, type: "1", betGroupResult: "-1.00" };
    const legs = toLiveWagerLegs(
      toLiveWagers([
        { ...group, isWin: "1", result: "1.20" },
        { ...group, isWin: "0", result: "-1.00" },
        { ...group, isWin: "-1", result: "0" },
        { ...group, isWin: "-2", result: "0" },
        { ...group, isWin: "1", result: null },
        group,
      ]),
    ).legs;
    expect(legs.map((r) => r.state)).toEqual([
      "win",
      "lose",
      "push",
      "cancel",
      "other",
      "other",
    ]);
    expect(legs.map((r) => r.result)).toEqual([1.2, -1, 0, 0, 0, 0]);
  });
  test("an absent or unsupported decision cannot become a push", () => {
    const rows = toLiveWagers([
      { ...straight, betGroupResult: null },
      { ...straight, isWin: "99" },
      { ...straight, state: "-1" },
      { ...straight, state: "0" },
    ]);
    expect(toLiveWagerLegs(rows).legs.every((l) => l.state === "other")).toBe(
      true,
    );
  });
  test("contradictions and malformed amounts stop the report before aggregation", () => {
    for (const change of [
      { state: "1", betGroupResult: null, result: 2 },
      { state: "1", betGroupResult: "-2", result: null },
      { isWin: 0, result: "1.00" },
      { isWin: 1, result: "-1.00" },
      { isWin: -1, result: 1 },
      { isWin: -2, result: -1 },
      { betGroupResult: "not-money" },
      { betGroupResult: "90071992547409.92" },
    ]) {
      expect(() =>
        buildLiveWagerReport(
          toLiveWagers([{ ...straight, ...change }]),
          window,
        ),
      ).toThrow(ERR_SD_RESULT_SIGN_MISMATCH);
    }
  });
});

describe("live pending and ticker identity", () => {
  const pending = {
    ticketNumber: "42",
    customerID: " example ",
    wagerNumber: "1",
  };
  const ticker = {
    WagerNumber: 42,
    CustomerID: "EXAMPLE",
    TicketWriter: " GSLIVE ",
  };
  test("keeps original rows and rejects both kinds of conflict", () => {
    const t = { WagerNumber: 42, customerId: 7, tag: "ticker" };
    const joined = joinPendingToGSLiveTicker(base, t);
    expect(joined.pending).toBe(base);
    expect(joined.ticker).toBe(t);
    for (const bad of [
      { WagerNumber: 1 },
      { customerId: 8 },
      { customerId: " " },
      { WagerNumber: "042" },
    ]) {
      expect(() => joinPendingToGSLiveTicker(base, { ...t, ...bad })).toThrow(
        ERR_SD_JOIN_CUSTOMER_CONFLICT,
      );
    }
  });
  test("matches ticket plus customer, never the pending item number", () => {
    const rows = customerRowsFromLiveCaptures(
      { LIST: [ticker] },
      { games: [pending, { ...pending, ticketNumber: "43" }] },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.open_positions).toHaveLength(2);
    expect(
      customerRowsFromLiveCaptures(
        { LIST: [{ ...ticker, WagerNumber: 1, CustomerID: "SECOND" }] },
        { games: [pending] },
      ),
    ).toHaveLength(2);
  });
  test("conflicts, missing owners and duplicate ticker keys fail before the customer union", () => {
    for (const LIST of [
      [{ ...ticker, CustomerID: "SECOND" }],
      [{ ...ticker, CustomerID: "", Login: "example" }],
      [ticker, ticker],
    ]) {
      expect(() =>
        customerRowsFromLiveCaptures({ LIST }, { games: [pending] }),
      ).toThrow(ERR_SD_JOIN_CUSTOMER_CONFLICT);
    }
    expect(() =>
      customerRowsFromLiveCaptures(
        { LIST: [ticker] },
        { games: [{ ...pending, customerID: "" }] },
      ),
    ).toThrow(ERR_SD_JOIN_CUSTOMER_CONFLICT);
  });
});

describe("R2 report presence", () => {
  const key = "live-bets/latest.json";
  test("accepts a complete empty ticker capture but never an incomplete or ambiguous one", () => {
    const name = "live-wagers/latest.json";
    const full = liveTickerFile({ LIST: [] }, window.capturedAt);
    expect(classifyR2Report(name, full)).toEqual({
      status: "VERIFIED_ZERO",
      recordCount: 0,
    });
    for (const doc of [
      { LIST: [] },
      betTickerFile({ LIST: [] }, window.capturedAt),
      { ...full, partial: true },
      { ...full, _meta: { complete: false } },
      { ...full, _meta: { totalCount: 2 } },
      { ...full, wagers: [{ WagerNumber: 1 }] },
    ]) {
      expect(classifyR2Report(name, doc).status).toBe("UNAVAILABLE");
    }
  });
  test("distinguishes returned sample rows from a verified complete zero", () => {
    expect(
      classifyR2Report(key, {
        games: [{ ticketNumber: "42" }],
        _meta: { complete: false, totalCount: 20, returnedCount: 1 },
      }),
    ).toEqual({ status: "VERIFIED_DATA", recordCount: 1 });
    expect(
      classifyR2Report(key, {
        games: [],
        _meta: { complete: true, totalCount: 0, returnedCount: 0 },
      }),
    ).toEqual({ status: "VERIFIED_ZERO", recordCount: 0 });
    expect(classifyR2Report(key, {})).toEqual({
      status: "EMPTY_OBJECT",
      recordCount: 0,
    });
    expect(
      classifyR2Report("gslive-tally/day/rollup.json", {
        kind: "gslive-tally",
        rowCount: 0,
      }).status,
    ).toBe("UNAVAILABLE");
  });
  test("retains sampled, full and unknown coverage without inventing a population", () => {
    const games = [{ ticketNumber: "42" }];
    const presence = { status: "VERIFIED_DATA", recordCount: 1 } as const;
    expect(
      inspectR2Report(key, {
        games,
        _meta: { complete: false, totalCount: 20, returnedCount: 1 },
      }),
    ).toEqual({ presence, complete: false, totalCount: 20 });
    expect(inspectR2Report(key, { games, _meta: { totalCount: 2 } })).toEqual({
      presence,
      complete: false,
      totalCount: 2,
    });
    expect(inspectR2Report(key, { games, _meta: { complete: true } })).toEqual({
      presence,
      complete: true,
      totalCount: 1,
    });
    expect(inspectR2Report(key, { games, pendingCount: 1 })).toEqual({
      presence,
      complete: null,
      totalCount: null,
    });
    expect(inspectR2Report(key, {})).toMatchObject({
      complete: null,
      totalCount: null,
    });
    expect(
      inspectR2Report(key, { games: [], _meta: { complete: true } }),
    ).toEqual({
      presence: { status: "VERIFIED_ZERO", recordCount: 0 },
      complete: true,
      totalCount: 0,
    });
  });
  test("missing data, unverified zero, wrong envelopes and inconsistent metadata never verify", () => {
    for (const doc of [
      null,
      undefined,
      { LIST: [] },
      { games: [null] },
      { games: [{}] },
      { games: [] },
      { games: [], _meta: { complete: false } },
      { games: [], _meta: { complete: true, totalCount: 3 } },
      { games: [], partial: true, _meta: { complete: true } },
      { games: [], _meta: { complete: true }, error: "refused" },
      { games: [], _meta: { complete: true }, e: 1 },
      { games: [{ ticketNumber: 42 }], _meta: { returnedCount: 2 } },
      {
        games: [{ ticketNumber: 42 }],
        _meta: { complete: true },
        partial: true,
      },
      { games: [{ ticketNumber: 42 }], pendingCount: 0 },
      { games: [{ ticketNumber: 42 }], _meta: { complete: "true" } },
      { games: [], rows: [{ ticketNumber: 42 }], _meta: { complete: true } },
      { games: [], ok: false, _meta: { complete: true } },
    ]) {
      expect(classifyR2Report(key, doc).status).toBe("UNAVAILABLE");
    }
  });
  test("checks the state histogram against legs, without adding overlapping tickets", () => {
    const name = "wagers-by-state/latest.json";
    const summary = {
      kind: "gslive-wagers",
      totals: { legs: 3, wagers: 2 },
      states: [
        { legs: 1, wagers: 1 },
        { legs: 2, wagers: 2 },
      ],
    };
    expect(classifyR2Report(name, summary)).toEqual({
      status: "VERIFIED_DATA",
      recordCount: 3,
    });
    expect(classifyR2Report(name, { ...summary, states: [] }).status).toBe(
      "UNAVAILABLE",
    );
  });
  test("attaches presence to successful reads and gives failures a stable code", async () => {
    const fetched = await fetchLiveFeedObject("live-wagers/latest.json", {
      fetchImpl: async () => Response.json({ LIST: [{ WagerNumber: 42 }] }),
    });
    expect(fetched.presence).toEqual({
      status: "VERIFIED_DATA",
      recordCount: 1,
    });
    expect(fetched.complete).toBeNull();
    expect(fetched.totalCount).toBeNull();
    for (const fetchImpl of [
      async () => new Response("denied", { status: 403 }),
      async () => new Response("<html>"),
      async () => {
        throw new Error("sensitive");
      },
    ]) {
      await expect(
        fetchLiveFeedObject(key, { fetchImpl }),
      ).rejects.toMatchObject({ code: ERR_SD_R2_REPORT_UNAVAILABLE });
    }
  });
});
