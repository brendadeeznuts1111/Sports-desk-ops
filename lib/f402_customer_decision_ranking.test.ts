import { describe, expect, test } from "bun:test";
import {
  buildAllCustomerDecisionRankingSystem,
  computePlainUncalibratedLimitScore,
  renderAllCustomerDecisionRankingMarkdown,
} from "./f402_customer_decision_ranking.ts";
import type { GradedWagerRawRow } from "./f402_ccc88412_decision_instrument.ts";
import type { ReportPlayerAnalysisRowRaw } from "./f402_report_player_analysis.ts";
import { RankingEvidenceGateError } from "./f402_customer_ranking_evidence_gates.ts";

describe("f402_customer_decision_ranking (v3.0.0)", () => {
  test("computePlainUncalibratedLimitScore returns bounded plain rubric score without curve-fitting", () => {
    const negEvScore = computePlainUncalibratedLimitScore(
      -4.76,
      0.2393,
      0.2853,
      "POWERED",
    );
    const posEvSharpScore = computePlainUncalibratedLimitScore(
      2.06,
      0.585,
      0.2853,
      "POWERED",
    );
    const underpoweredScore = computePlainUncalibratedLimitScore(
      2.06,
      0.585,
      0.2853,
      "INSUFFICIENT_EVIDENCE",
    );

    expect(negEvScore).toBeGreaterThanOrEqual(0.005);
    expect(negEvScore).toBeLessThan(0.1);
    expect(posEvSharpScore).toBeGreaterThan(0.6027);
    expect(underpoweredScore).toBeLessThan(posEvSharpScore);
  });

  test("synthetic corpus enforces exact conservation oracles, GSBUILDER batch-insert exclusion, and tier partitioning", () => {
    const summaryRows: ReportPlayerAnalysisRowRaw[] = [
      {
        AgentID: "CAKEJAKE",
        CustomerID: "JKK1099",
        PlayerLogin: "JKK1099",
        InetTarget: "vip365.com",
        SuspectedBot: "Y",
        SuspectedBotType: "0",
        TOTALBETS: 44,
        BETTERPOINTSLINES: 32,
        BETTERPRICELINES: 2,
        POINTS: -0.95,
        PRICE: -4.2,
        WINLOSE: -2797,
      },
      {
        AgentID: "FATSNOBOT",
        CustomerID: "CCC88412",
        PlayerLogin: "CCC88412",
        InetTarget: "betolive.com",
        SuspectedBot: "Y",
        SuspectedBotType: "0",
        TOTALBETS: 118,
        BETTERPOINTSLINES: 11,
        BETTERPRICELINES: 18,
        POINTS: -0.22,
        PRICE: 0.25,
        WINLOSE: 293375,
      },
      {
        AgentID: "1VIPROB",
        CustomerID: "BB7884",
        PlayerLogin: "BB7884",
        InetTarget: "Fire22.com",
        SuspectedBot: "N",
        SuspectedBotType: "-1",
        TOTALBETS: 73,
        BETTERPOINTSLINES: 4,
        BETTERPRICELINES: 42,
        POINTS: 0.1,
        PRICE: -8.5,
        WINLOSE: -11410,
      },
      {
        AgentID: "JOEY",
        CustomerID: "J4406",
        PlayerLogin: "J4406",
        InetTarget: "89Blue.com",
        SuspectedBot: "N",
        SuspectedBotType: "0",
        TOTALBETS: 50,
        BETTERPOINTSLINES: 6,
        BETTERPRICELINES: 6,
        POINTS: 0.1,
        PRICE: 1.0,
        WINLOSE: -1313,
      },
    ];

    const detailRows: ReportPlayerAnalysisRowRaw[] = [
      {
        AgentID: "FATSNOBOT",
        CustomerID: "CCC88412",
        PlayerLogin: "CCC88412",
        DESCRIPTION: "Hockey #65 Oilers -1½ +215 - For Game",
        POSTEDDATETIME: "2026-10-31 13:56:29.917",
        PERIODNUMBER: "0",
        POINTS: 0,
        PRICE: 0,
      },
      {
        AgentID: "FATSNOBOT",
        CustomerID: "CCC88412",
        PlayerLogin: "CCC88412",
        DESCRIPTION: "Hockey #65 Oilers -110 - For Game",
        POSTEDDATETIME: "2026-10-31 13:56:29.917",
        PERIODNUMBER: "0",
        POINTS: 0,
        PRICE: 0,
      },
      {
        AgentID: "FATSNOBOT",
        CustomerID: "CCC88412",
        PlayerLogin: "CCC88412",
        DESCRIPTION: "Hockey #83 Utah Mammoth -170 - For Game",
        POSTEDDATETIME: "2026-10-31 13:56:43.480",
        PERIODNUMBER: "0",
        POINTS: 0,
        PRICE: 0,
      },
    ];

    // J4406 has GSBUILDER tickets 3ms apart (which must NOT be misclassified as sub-5s Internet ticket automation)
    const gradedRows: GradedWagerRawRow[] = [
      {
        CustomerID: "J4406",
        TicketNumber: "1001",
        WagerNumber: "1",
        PlayNumber: "1",
        WagerType: "M",
        AmountWagered: "6500",
        AmountWon: "0",
        AmountLost: "6500",
        AcceptedDateTime: "2026-10-01 16:04:15.500",
        TicketWriter: "GSBUILDER",
      } as GradedWagerRawRow,
      {
        CustomerID: "J4406",
        TicketNumber: "1002",
        WagerNumber: "1",
        PlayNumber: "1",
        WagerType: "M",
        AmountWagered: "6500",
        AmountWon: "0",
        AmountLost: "6500",
        AcceptedDateTime: "2026-10-01 16:04:15.503",
        TicketWriter: "GSBUILDER",
      } as GradedWagerRawRow,
      {
        CustomerID: "J4406",
        TicketNumber: "1003",
        WagerNumber: "1",
        PlayNumber: "1",
        WagerType: "M",
        AmountWagered: "6500",
        AmountWon: "0",
        AmountLost: "6500",
        AcceptedDateTime: "2026-10-01 16:04:15.507",
        TicketWriter: "GSBUILDER",
      } as GradedWagerRawRow,
    ];

    const sys1 = buildAllCustomerDecisionRankingSystem({
      allSummaryRows: summaryRows,
      suspectedBotDetailRows: detailRows,
      gradedWagerRows: gradedRows,
    });
    const sys2 = buildAllCustomerDecisionRankingSystem({
      allSummaryRows: summaryRows,
      suspectedBotDetailRows: detailRows,
      gradedWagerRows: gradedRows,
    });

    expect(sys1.schemaVersion).toBe("3.0.0");
    expect(sys1.deterministicDigestSha256).toBe(sys2.deterministicDigestSha256);
    expect(sys1.conservationOracles.passed).toBe(true);
    expect(sys1.conservationOracles.maxAbsDiscrepancy).toBe(0);
    expect(sys1.conservationOracles.totalCustomersObserved).toBe(4);
    expect(sys1.conservationOracles.totalBetsObservedCustomerSum).toBe(285);

    const j44 = sys1.allCustomerRows.find((r) => r.playerLogin === "J4406");
    expect(j44).toBeDefined();
    expect(j44!.distinctTicketSub5SecBurstsCount).toBe(0);
    expect(j44!.systematicSignatureClass).toBe("NONE_OBSERVED");

    const ccc = sys1.ccc88412BenchmarkRow;
    expect(ccc).not.toBeNull();
    expect(ccc!.limitHeuristicScore).toBe(0.029);
    // #220: the detail rows carry no TicketNumber, so the 13.563s gap is timestamp-only evidence.
    expect(ccc!.minDistinctTicketGapSeconds).toBeNull();
    expect(ccc!.minTimestampOnlyGapSeconds).toBe(13.563);
    expect(ccc!.ticketIdentityStatus).toBe("TICKET_IDENTITY_UNKNOWN");
    expect(ccc!.distinctTicketSub5SecBurstsCount).toBe(0);
    expect(ccc!.recommendedAction).toBe(
      "KEEP_BOT_FLAG_ACTIVE_SYSTEMATIC_PATTERN_NEGATIVE_EV",
    );

    const md = renderAllCustomerDecisionRankingMarkdown(sys1);
    expect(md).toContain(
      "# Book-Wide Customer Decision-Instrument & Systematic Pattern Ranking (`v3.0.0`)",
    );
    expect(md).toContain("CCC88412");
  });

  test("detail and graded maps key by verbatim CustomerID, not by shared PlayerLogin", () => {
    const summaryRows: ReportPlayerAnalysisRowRaw[] = [
      {
        AgentID: "AGONE",
        CustomerID: "DUP1",
        PlayerLogin: "DUPLE",
        InetTarget: "skin1.com",
        SuspectedBot: "N",
        SuspectedBotType: "0",
        TOTALBETS: 10,
        BETTERPOINTSLINES: 2,
        BETTERPRICELINES: 2,
        POINTS: -1,
        PRICE: -2,
        WINLOSE: -100,
      },
      {
        AgentID: "AGTWO",
        CustomerID: "DUP1_1",
        PlayerLogin: "DUPLE",
        InetTarget: "skin2.com",
        SuspectedBot: "N",
        SuspectedBotType: "0",
        TOTALBETS: 2,
        BETTERPOINTSLINES: 1,
        BETTERPRICELINES: 0,
        POINTS: 0.5,
        PRICE: 0.5,
        WINLOSE: 50,
      },
    ];
    const detailRow = (
      customerId: string,
      agent: string,
      points: number,
      minute: string,
    ): ReportPlayerAnalysisRowRaw => ({
      AgentID: agent,
      CustomerID: customerId,
      PlayerLogin: "DUPLE",
      DESCRIPTION: `Hockey #${minute} Team -110 - For Game`,
      POSTEDDATETIME: `2026-10-31 13:${minute}:00.000`,
      PERIODNUMBER: "0",
      POINTS: points,
      PRICE: points,
    });
    const detailRows: ReportPlayerAnalysisRowRaw[] = [
      detailRow("DUP1", "AGONE", -1, "00"),
      detailRow("DUP1", "AGONE", -1, "01"),
      detailRow("DUP1", "AGONE", -1, "02"),
      detailRow("DUP1_1", "AGTWO", 0.5, "03"),
    ];

    const sys = buildAllCustomerDecisionRankingSystem({
      allSummaryRows: summaryRows,
      suspectedBotDetailRows: detailRows,
      gradedWagerRows: [],
    });
    const one = sys.allCustomerRows.find((r) => r.customerId === "DUP1");
    const two = sys.allCustomerRows.find((r) => r.customerId === "DUP1_1");

    // A login-keyed map pools both accounts (4 each); verbatim ids keep them separate.
    expect(one?.observedDetailWagersN).toBe(3);
    expect(two?.observedDetailWagersN).toBe(1);
    expect(one?.estimatedNetEvAfterVigPct).not.toBe(
      two?.estimatedNetEvAfterVigPct,
    );
  });

  describe("issue #220 evidence gates in the built system", () => {
    const summary = (
      customerId: string,
      agent: string,
      bot: "Y" | "N" = "Y",
    ): ReportPlayerAnalysisRowRaw => ({
      AgentID: agent,
      CustomerID: customerId,
      PlayerLogin: customerId,
      InetTarget: "skin.com",
      SuspectedBot: bot,
      SuspectedBotType: "0",
      TOTALBETS: 100,
      BETTERPOINTSLINES: 50,
      BETTERPRICELINES: 50,
      POINTS: 0,
      PRICE: 0,
      WINLOSE: 0,
    });
    const detail = (
      customerId: string,
      agent: string,
      postedAt: string,
      extra: Record<string, unknown> = {},
    ): ReportPlayerAnalysisRowRaw => ({
      AgentID: agent,
      CustomerID: customerId,
      PlayerLogin: customerId,
      DESCRIPTION: "Hockey #65 Team -110 - For Game",
      POSTEDDATETIME: postedAt,
      PERIODNUMBER: "0",
      POINTS: 0,
      PRICE: 0,
      ...extra,
    });
    const fixedNow = () => new Date("2026-12-02T10:00:00.000Z");

    test("three ticketless detail rows 0/2/4s apart are timing-only, not distinct-ticket automation", () => {
      const sys = buildAllCustomerDecisionRankingSystem({
        allSummaryRows: [summary("T1", "AG")],
        suspectedBotDetailRows: [
          detail("T1", "AG", "2026-10-31 13:00:00.000"),
          detail("T1", "AG", "2026-10-31 13:00:02.000"),
          detail("T1", "AG", "2026-10-31 13:00:04.000"),
        ],
        gradedWagerRows: [],
        now: fixedNow,
      });
      const r = sys.allCustomerRows[0]!;
      expect(r.distinctTicketSub5SecBurstsCount).toBe(0);
      expect(r.timingOnlySub5SecGapsCount).toBe(2);
      expect(r.systematicSignatureClass).toBe(
        "TIMING_ONLY_SUB5S_UNKNOWN_TICKET_IDENTITY",
      );
      expect(r.automationInferenceStatus).toBe(
        "UNVERIFIED_TIMING_ONLY_NO_TICKET_IDENTITY",
      );
    });

    test("distinct ticket ids 0/2/4s apart are a sub-5s signal, indicated but not proven", () => {
      const sys = buildAllCustomerDecisionRankingSystem({
        allSummaryRows: [summary("T1", "AG")],
        suspectedBotDetailRows: [
          detail("T1", "AG", "2026-10-31 13:00:00.000", {
            TicketNumber: "9001",
          }),
          detail("T1", "AG", "2026-10-31 13:00:02.000", {
            TicketNumber: "9002",
          }),
          detail("T1", "AG", "2026-10-31 13:00:04.000", {
            TicketNumber: "9003",
          }),
        ],
        gradedWagerRows: [],
        now: fixedNow,
      });
      const r = sys.allCustomerRows[0]!;
      expect(r.distinctTicketSub5SecBurstsCount).toBe(2);
      expect(r.systematicSignatureClass).toBe(
        "SUB5S_DISTINCT_TICKET_TIMING_SIGNAL",
      );
      expect(r.automationInferenceStatus).toBe(
        "INDICATED_NOT_PROVEN_BY_SUB5S_DISTINCT_TICKET_GAPS",
      );
    });

    test("customers with no detail or graded rows report unavailable timing, not zero", () => {
      const sys = buildAllCustomerDecisionRankingSystem({
        allSummaryRows: [summary("U1", "AG", "N"), summary("U2", "AG", "Y")],
        suspectedBotDetailRows: [],
        gradedWagerRows: [],
        now: fixedNow,
      });
      for (const r of sys.allCustomerRows) {
        expect(r.timingEvidenceSource).toBe("UNAVAILABLE");
        expect(r.ticketIdentityStatus).toBe("TIMING_EVIDENCE_UNAVAILABLE");
        expect(r.automationInferenceStatus).toBe("TIMING_EVIDENCE_UNAVAILABLE");
      }
      expect(sys.sourceManifest.customersWithoutTimingEvidence).toBe(2);
    });

    test("union CLV with unobserved overlap reports Fréchet bounds and keeps the model estimate labelled", () => {
      const sys = buildAllCustomerDecisionRankingSystem({
        allSummaryRows: [summary("S1", "AG", "N")],
        suspectedBotDetailRows: [],
        gradedWagerRows: [],
        now: fixedNow,
      });
      const r = sys.allCustomerRows[0]!;
      expect(r.unionInferenceBasis).toBe("FRECHET_BOUNDS_OVERLAP_UNOBSERVED");
      expect(r.unionRateMeasured).toBeNull();
      expect(r.unionRateBounds).toEqual({ low: 0.5, high: 1 });
      expect(r.correctedUnionRateRaw).toBe(0.75);
      expect(sys.evidenceGates.unionInferenceBasis).toBe(
        "FRECHET_BOUNDS_OVERLAP_UNOBSERVED",
      );
      expect(sys.bookPriors.correctedUnionPriorBounds).toEqual({
        low: 0.5,
        high: 1,
      });
    });

    test("office logins hours apart on one game are not synchronized; within the window they are", () => {
      const office = (secondPosted: string, windowSeconds?: number) =>
        buildAllCustomerDecisionRankingSystem({
          allSummaryRows: [summary("O1", "OFF"), summary("O2", "OFF")],
          suspectedBotDetailRows: [
            detail("O1", "OFF", "2026-11-01 13:00:00.000", {
              DESCRIPTION: "Football #101 A -3 - 2nd Half",
              PERIODNUMBER: "2",
            }),
            detail("O2", "OFF", secondPosted, {
              DESCRIPTION: "Football #102 B +3 - 2nd Half",
              PERIODNUMBER: "2",
            }),
          ],
          gradedWagerRows: [],
          officeBurstWindowSeconds: windowSeconds,
          now: fixedNow,
        });
      const apart = office("2026-11-01 17:00:00.000");
      expect(apart.allCustomerRows[0]!.officeBursts).toBe(0);
      expect(
        apart.evidenceGates.officeBurstSameDayCoParticipationOnlyGroups,
      ).toBe(1);
      expect(apart.evidenceGates.officeBurstWindowSeconds).toBe(120);

      const together = office("2026-11-01 13:01:00.000");
      expect(together.allCustomerRows[0]!.officeBursts).toBe(1);
      expect(
        together.topAgentOfficeSyndicates[0]!.synchronized2hBurstGamesCount,
      ).toBe(1);

      const narrow = office("2026-11-01 13:01:00.000", 30);
      expect(narrow.allCustomerRows[0]!.officeBursts).toBe(0);
    });

    test("derivation time comes from the clock, stays out of the digest, and no 2026-11-14 freeze is invented", () => {
      const build = (iso: string) =>
        buildAllCustomerDecisionRankingSystem({
          allSummaryRows: [summary("D1", "AG", "N")],
          suspectedBotDetailRows: [],
          gradedWagerRows: [],
          now: () => new Date(iso),
        });
      const a = build("2026-12-02T10:00:00.000Z");
      const b = build("2026-12-03T11:30:00.000Z");
      expect(a.sourceManifest.derivedAtIso).toBe("2026-12-02T10:00:00.000Z");
      expect(b.sourceManifest.derivedAtIso).toBe("2026-12-03T11:30:00.000Z");
      expect(a.deterministicDigestSha256).toBe(b.deterministicDigestSha256);
      expect(a.frozenTimestampIso).toBeNull();
      expect(JSON.stringify(a)).not.toContain("2026-11-14T00:00:00.000Z");
      expect(renderAllCustomerDecisionRankingMarkdown(a)).toContain(
        "Derived 2026-12-02T10:00:00.000Z",
      );

      const live = buildAllCustomerDecisionRankingSystem({
        allSummaryRows: [summary("D1", "AG", "N")],
        suspectedBotDetailRows: [],
        gradedWagerRows: [],
      });
      expect(
        Math.abs(Date.parse(live.sourceManifest.derivedAtIso) - Date.now()),
      ).toBeLessThan(60_000);
    });

    test("a declared freeze instant is validated and recorded separately", () => {
      const sys = buildAllCustomerDecisionRankingSystem({
        allSummaryRows: [summary("F1", "AG", "N")],
        suspectedBotDetailRows: [],
        gradedWagerRows: [],
        frozenTimestampIso: "2026-11-14T00:00:00.000Z",
        now: fixedNow,
      });
      expect(sys.frozenTimestampIso).toBe("2026-11-14T00:00:00.000Z");
      expect(sys.sourceManifest.derivedAtIso).toBe("2026-12-02T10:00:00.000Z");
      expect(() =>
        buildAllCustomerDecisionRankingSystem({
          allSummaryRows: [summary("F1", "AG", "N")],
          suspectedBotDetailRows: [],
          gradedWagerRows: [],
          frozenTimestampIso: "2026-12-05T00:00:00.000Z",
          now: fixedNow,
        }),
      ).toThrow(RankingEvidenceGateError);
    });

    test("missing bot-detail and fallback ledger surface as PARTIAL coverage in JSON and markdown", () => {
      const sys = buildAllCustomerDecisionRankingSystem({
        allSummaryRows: [summary("C1", "AG", "N")],
        suspectedBotDetailRows: [],
        gradedWagerRows: [],
        coverage: {
          missingInputs: [
            {
              role: "suspectedBotDetail",
              path: "scratch/f402-suspected-bots-detail.json",
              reason: "FILE_NOT_FOUND",
            },
          ],
          fallbackLedgerUsed: true,
        },
        now: fixedNow,
      });
      expect(sys.sourceManifest.coverageStatus).toBe("PARTIAL");
      expect(sys.sourceManifest.fallbackLedgerUsed).toBe(true);
      expect(sys.conservationOracles.passed).toBe(true);
      expect(sys.conservationOracles.guaranteeScope).toBe("SUPPLIED_ROWS_ONLY");
      const md = renderAllCustomerDecisionRankingMarkdown(sys);
      expect(md).toContain("**Coverage**: `PARTIAL`");
      expect(md).toContain("`suspectedBotDetail` (`FILE_NOT_FOUND`)");

      const undeclared = buildAllCustomerDecisionRankingSystem({
        allSummaryRows: [summary("C1", "AG", "N")],
        suspectedBotDetailRows: [],
        gradedWagerRows: [],
        now: fixedNow,
      });
      expect(undeclared.sourceManifest.coverageStatus).toBe(
        "UNKNOWN_NOT_DECLARED",
      );
    });
  });
});
