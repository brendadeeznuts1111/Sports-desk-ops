import { describe, expect, test } from "bun:test";
import {
  DEFAULT_OFFICE_BURST_WINDOW_SECONDS,
  RankingEvidenceGateError,
  classifyRankingCoverage,
  computeUnionClvEvidence,
  computeUnionRateBounds,
  detectSynchronizedOfficeBursts,
  evaluateTicketTimingEvidence,
  parseBookWallClockMs,
  validateFreezeTimestamp,
  type OfficeBurstEvent,
  type TimedTicketRow,
} from "./f402_customer_ranking_evidence_gates.ts";

const row = (
  postedAt: string,
  ticketNumber = "",
  legKey = "1|1",
  ticketWriter = "",
): TimedTicketRow => ({ ticketNumber, legKey, ticketWriter, postedAt });

describe("ticket evidence gate (#220)", () => {
  test("0/2/4s rows without ticket ids are timing-only, never distinct-ticket gaps", () => {
    const ev = evaluateTicketTimingEvidence("DETAIL_ROWS", [
      row("2026-10-31 13:00:00.000"),
      row("2026-10-31 13:00:02.000"),
      row("2026-10-31 13:00:04.000"),
    ]);
    expect(ev.distinctTicketSub5SecBurstsCount).toBe(0);
    expect(ev.minDistinctTicketGapSeconds).toBeNull();
    expect(ev.timingOnlySub5SecGapsCount).toBe(2);
    expect(ev.minTimestampOnlyGapSeconds).toBe(2);
    expect(ev.missingTicketIdRowsCount).toBe(3);
    expect(ev.ticketIdentityStatus).toBe("TICKET_IDENTITY_UNKNOWN");
  });

  test("genuine distinct tickets 0/2/4s apart count two sub-5s distinct-ticket gaps", () => {
    const ev = evaluateTicketTimingEvidence("DETAIL_ROWS", [
      row("2026-10-31 13:00:00.000", "T1"),
      row("2026-10-31 13:00:02.000", "T2"),
      row("2026-10-31 13:00:04.000", "T3"),
    ]);
    expect(ev.distinctTicketSub5SecBurstsCount).toBe(2);
    expect(ev.minDistinctTicketGapSeconds).toBe(2);
    expect(ev.timingOnlySub5SecGapsCount).toBe(0);
    expect(ev.ticketIdentityStatus).toBe("DISTINCT_TICKETS_VERIFIED");
  });

  test("same-ticket legs pair up and contribute no distinct-ticket gap", () => {
    const ev = evaluateTicketTimingEvidence("GRADED_LEDGER", [
      row("2026-10-31 13:00:00.000", "T1", "1|1"),
      row("2026-10-31 13:00:01.000", "T1", "1|2"),
    ]);
    expect(ev.sameTicketMultiLegPairsCount).toBe(1);
    expect(ev.distinctTicketSub5SecBurstsCount).toBe(0);
    expect(ev.minDistinctTicketGapSeconds).toBeNull();
  });

  test("duplicate ticket legs are dropped and counted, not read as multi-leg pairs", () => {
    const ev = evaluateTicketTimingEvidence("GRADED_LEDGER", [
      row("2026-10-31 13:00:00.000", "T1", "1|1"),
      row("2026-10-31 13:00:00.000", "T1", "1|1"),
    ]);
    expect(ev.duplicateTicketRowsCount).toBe(1);
    expect(ev.sameTicketMultiLegPairsCount).toBe(0);
  });

  test("known batch writers are excluded and counted; Internet and blank writers stay", () => {
    const ev = evaluateTicketTimingEvidence("GRADED_LEDGER", [
      row("2026-10-01 16:04:15.500", "1001", "1|1", "GSBUILDER"),
      row("2026-10-01 16:04:15.503", "1002", "1|1", "GSLIVE"),
      row("2026-10-01 16:04:16.000", "1003", "1|1", "Internet"),
      row("2026-10-01 16:04:17.000", "1004", "1|1", ""),
    ]);
    expect(ev.batchWriterRowsExcludedCount).toBe(2);
    expect(ev.distinctTicketSub5SecBurstsCount).toBe(1);
    expect(ev.minDistinctTicketGapSeconds).toBe(1);
  });

  test("mixed identity reports both counts separately", () => {
    const ev = evaluateTicketTimingEvidence("DETAIL_ROWS", [
      row("2026-10-31 13:00:00.000", "T1"),
      row("2026-10-31 13:00:01.000"),
      row("2026-10-31 13:00:01.000"),
    ]);
    expect(ev.ticketIdentityStatus).toBe(
      "MIXED_KNOWN_AND_UNKNOWN_TICKET_IDENTITY",
    );
    expect(ev.sameTimestampUnknownTicketGroupsCount).toBe(1);
    expect(ev.distinctTicketSub5SecBurstsCount).toBe(0);
  });

  test("unavailable evidence is distinct from zero observed events", () => {
    const unavailable = evaluateTicketTimingEvidence("UNAVAILABLE", []);
    const zero = evaluateTicketTimingEvidence("GRADED_LEDGER", [
      row("2026-10-31 13:00:00.000", "T1"),
    ]);
    expect(unavailable.ticketIdentityStatus).toBe(
      "TIMING_EVIDENCE_UNAVAILABLE",
    );
    expect(zero.ticketIdentityStatus).toBe("DISTINCT_TICKETS_VERIFIED");
    expect(zero.distinctTicketSub5SecBurstsCount).toBe(0);
  });

  test("unparseable timestamps are counted and skipped", () => {
    const ev = evaluateTicketTimingEvidence("DETAIL_ROWS", [
      row("not-a-time", "T1"),
      row("", ""),
    ]);
    expect(ev.unparseableTimestampRowsCount).toBe(2);
    expect(ev.minDistinctTicketGapSeconds).toBeNull();
  });

  test("book wall clock parses offset-free timestamps as America/New_York and rejects others", () => {
    expect(parseBookWallClockMs("2026-10-31 13:56:29.917")).toBe(
      Date.UTC(2026, 9, 31, 17, 56, 29, 917),
    );
    expect(parseBookWallClockMs("2026-10-31T13:56:29-05:00")).toBeNull();
    expect(parseBookWallClockMs("garbage")).toBeNull();
  });
});

describe("statistical gate (#220)", () => {
  test("100 wagers with 50/50 successes: complete overlap gives 50, disjoint gives 100", () => {
    const base = {
      n: 100,
      beatPointsCount: 50,
      beatPriceCount: 50,
      nullUnionRate: 0.3,
    };
    const full = computeUnionClvEvidence({ ...base, bothBeatCount: 50 });
    const disjoint = computeUnionClvEvidence({ ...base, bothBeatCount: 0 });
    expect(full.unionInferenceBasis).toBe("MEASURED_OVERLAP");
    expect(full.unionRateMeasured).toBe(0.5);
    expect(disjoint.unionRateMeasured).toBe(1);
    expect(full.unionOneSidedPValue).toBeGreaterThan(
      disjoint.unionOneSidedPValue,
    );
    expect(full.unionRateIndependenceModelEstimate).toBe(0.75);
    expect(disjoint.unionRateIndependenceModelEstimate).toBe(0.75);
  });

  test("unobserved overlap reports bounds, not a fabricated 75 effective count", () => {
    const ev = computeUnionClvEvidence({
      n: 100,
      beatPointsCount: 50,
      beatPriceCount: 50,
      bothBeatCount: null,
      nullUnionRate: 0.3,
    });
    const atLower = computeUnionClvEvidence({
      n: 100,
      beatPointsCount: 50,
      beatPriceCount: 50,
      bothBeatCount: 50,
      nullUnionRate: 0.3,
    });
    const atUpper = computeUnionClvEvidence({
      n: 100,
      beatPointsCount: 50,
      beatPriceCount: 50,
      bothBeatCount: 0,
      nullUnionRate: 0.3,
    });
    expect(ev.unionInferenceBasis).toBe("FRECHET_BOUNDS_OVERLAP_UNOBSERVED");
    expect(ev.unionRateMeasured).toBeNull();
    expect(ev.unionRateBounds).toEqual({ low: 0.5, high: 1 });
    expect(ev.unionWilson95.low).toBe(atLower.unionWilson95.low);
    expect(ev.unionWilson95.high).toBe(atUpper.unionWilson95.high);
    expect(ev.unionOneSidedPValue).toBe(atLower.unionOneSidedPValue);
  });

  test("conservative p-value never undercuts any feasible overlap", () => {
    const k1 = 30;
    const k2 = 20;
    const bounded = computeUnionClvEvidence({
      n: 80,
      beatPointsCount: k1,
      beatPriceCount: k2,
      bothBeatCount: null,
      nullUnionRate: 0.35,
    });
    for (let both = 0; both <= k2; both++) {
      const measured = computeUnionClvEvidence({
        n: 80,
        beatPointsCount: k1,
        beatPriceCount: k2,
        bothBeatCount: both,
        nullUnionRate: 0.35,
      });
      expect(bounded.unionOneSidedPValue).toBeGreaterThanOrEqual(
        measured.unionOneSidedPValue,
      );
    }
  });

  test("impossible counts and overlaps fail loudly", () => {
    expect(() =>
      computeUnionClvEvidence({
        n: 10,
        beatPointsCount: 11,
        beatPriceCount: 0,
        bothBeatCount: null,
        nullUnionRate: 0.3,
      }),
    ).toThrow(RankingEvidenceGateError);
    expect(() =>
      computeUnionClvEvidence({
        n: 10,
        beatPointsCount: 8,
        beatPriceCount: 8,
        bothBeatCount: 2,
        nullUnionRate: 0.3,
      }),
    ).toThrow(RankingEvidenceGateError);
  });

  test("union bounds clamp at 1", () => {
    expect(computeUnionRateBounds(0.7, 0.6)).toEqual({ low: 0.7, high: 1 });
  });
});

describe("synchronized office burst window (#220)", () => {
  const ev = (
    login: string,
    postedAt: string,
    extra: Partial<OfficeBurstEvent> = {},
  ): OfficeBurstEvent => ({
    agentId: "AGX",
    playerLogin: login,
    description: "Football #101 Team A -3 - 2nd Half",
    periodNumber: "2",
    postedAt,
    ...extra,
  });

  test("defaults to a 120 s window", () => {
    expect(DEFAULT_OFFICE_BURST_WINDOW_SECONDS).toBe(120);
    expect(detectSynchronizedOfficeBursts([]).windowSeconds).toBe(120);
  });

  test("two logins inside the window on one rotation pair count as a burst", () => {
    const s = detectSynchronizedOfficeBursts([
      ev("A1", "2026-11-01 19:30:00.000"),
      ev("B2", "2026-11-01 19:31:30.000", {
        description: "Football #102 Team B +3 - 2nd Half",
      }),
    ]);
    expect(s.burstGamesByAgent.get("AGX")).toBe(1);
    expect(s.sameDayCoParticipationOnlyGroupsCount).toBe(0);
  });

  test("same-day bets hours apart are co-participation, not synchronized", () => {
    const s = detectSynchronizedOfficeBursts([
      ev("A1", "2026-11-01 13:00:00.000"),
      ev("B2", "2026-11-01 19:00:00.000"),
    ]);
    expect(s.burstGamesByAgent.get("AGX")).toBeUndefined();
    expect(s.sameDayCoParticipationOnlyGroupsCount).toBe(1);
  });

  test("window edge is inclusive and one second past it is out", () => {
    const at = (secs: number) =>
      detectSynchronizedOfficeBursts(
        [
          ev("A1", "2026-11-01 19:30:00.000"),
          ev(
            "B2",
            `2026-11-01 19:3${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}.000`,
          ),
        ],
        60,
      ).burstGamesByAgent.get("AGX") ?? 0;
    expect(at(60)).toBe(1);
    expect(at(61)).toBe(0);
  });

  test("one login betting twice is not a burst", () => {
    const s = detectSynchronizedOfficeBursts([
      ev("A1", "2026-11-01 19:30:00.000"),
      ev("A1", "2026-11-01 19:30:10.000"),
    ]);
    expect(s.burstGamesByAgent.size).toBe(0);
  });

  test("rows without a rotation number lack event identity and are counted", () => {
    const s = detectSynchronizedOfficeBursts([
      ev("A1", "2026-11-01 19:30:00.000", { description: "Football Team A" }),
      ev("B2", "2026-11-01 19:30:05.000", { description: "Football Team A" }),
    ]);
    expect(s.burstGamesByAgent.size).toBe(0);
    expect(s.missingEventIdentityRowsCount).toBe(2);
  });

  test("a non-positive window fails loudly", () => {
    expect(() => detectSynchronizedOfficeBursts([], 0)).toThrow(
      RankingEvidenceGateError,
    );
  });
});

describe("coverage gate (#220)", () => {
  test("undeclared, partial and complete coverage are distinct", () => {
    expect(classifyRankingCoverage(undefined)).toBe("UNKNOWN_NOT_DECLARED");
    expect(
      classifyRankingCoverage({ missingInputs: [], fallbackLedgerUsed: true }),
    ).toBe("PARTIAL");
    expect(
      classifyRankingCoverage({
        missingInputs: [
          {
            role: "suspectedBotDetail",
            path: "x.json",
            reason: "FILE_NOT_FOUND",
          },
        ],
        fallbackLedgerUsed: false,
      }),
    ).toBe("PARTIAL");
    expect(
      classifyRankingCoverage({ missingInputs: [], fallbackLedgerUsed: false }),
    ).toBe("ALL_DECLARED_INPUTS_PRESENT");
  });

  test("freeze timestamp is optional, validated, and not after derivation", () => {
    const derived = "2026-12-02T10:00:00.000Z";
    expect(validateFreezeTimestamp(undefined, derived)).toBeNull();
    expect(validateFreezeTimestamp("2026-11-14T00:00:00.000Z", derived)).toBe(
      "2026-11-14T00:00:00.000Z",
    );
    expect(() => validateFreezeTimestamp("2026-11-14", derived)).toThrow(
      RankingEvidenceGateError,
    );
    expect(() =>
      validateFreezeTimestamp("2027-01-01T00:00:00.000Z", derived),
    ).toThrow(RankingEvidenceGateError);
  });
});
