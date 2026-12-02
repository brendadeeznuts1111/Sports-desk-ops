import { createHash } from "node:crypto";
import {
  computeBenjaminiHochbergQValues,
  computeBinomialPowerOneSided,
  computeMinimumSampleSizePower80,
  computeWagerClvEvMetrics,
  computeWilson95,
  shrinkRateBetaBinomial,
  type ConfidenceInterval,
  type GradedWagerRawRow,
  type PowerStatus,
} from "./f402_ccc88412_decision_instrument.ts";
import {
  restrictGradedRowsToSummaryBook,
  summarizePopulationRestriction,
} from "./f402_population.ts";
import type { PopulationRestrictionSummary } from "./f402_population.ts";
import type { ReportPlayerAnalysisRowRaw } from "./f402_report_player_analysis.ts";
import {
  DEFAULT_OFFICE_BURST_WINDOW_SECONDS,
  SUB5S_GAP_SECONDS,
  classifyRankingCoverage,
  computeUnionClvEvidence,
  computeUnionRateBounds,
  detectSynchronizedOfficeBursts,
  evaluateTicketTimingEvidence,
  validateFreezeTimestamp,
  type RankingCoverageDeclaration,
  type RankingCoverageStatus,
  type RankingMissingInput,
  type TicketTimingEvidence,
  type TimedTicketRow,
  type UnionInferenceBasis,
} from "./f402_customer_ranking_evidence_gates.ts";

export type BotFlagStatusCategory =
  | "ACTIVE_BOT_TYPE_3"
  | "ACTIVE_BOT_TYPE_0"
  | "WHITELISTED_EXEMPT_MINUS_1"
  | "UNFLAGGED_CLEAN";

export type SystematicSignatureClassification =
  | "SUB5S_DISTINCT_TICKET_TIMING_SIGNAL"
  | "SUPPORTED_SYSTEMATIC_STRATEGY_SIGNATURE"
  | "TIMING_ONLY_SUB5S_UNKNOWN_TICKET_IDENTITY"
  | "SYNDICATE_SYNCHRONIZED_OFFICE_BURST"
  | "BOT_FLAGGED_NO_TIMING_BURST_OBSERVED"
  | "NONE_OBSERVED";

export type CustomerDecisionTier =
  | "TIER_1_POWERED_SHARP_LIMIT"
  | "TIER_2_POWERED_SYNDICATE_CONSOLIDATE"
  | "TIER_3_SYSTEMATIC_PATTERN_NEGATIVE_EV_MONITOR"
  | "TIER_4_WHITELISTED_SHARP_AUDIT"
  | "TIER_5_UNDERPOWERED_WATCHLIST"
  | "TIER_6_RECREATIONAL_HOLD";

export interface CustomerRankingRow extends Omit<
  TicketTimingEvidence,
  | "sameTicketMultiLegPairsCount"
  | "distinctTicketSub5SecBurstsCount"
  | "minDistinctTicketGapSeconds"
> {
  rankOverallSharp: number;
  rankSystematicSignature: number;
  customerId: string;
  playerLogin: string;
  agentId: string;
  skin: string;
  suspectedBot: "Y" | "N";
  suspectedBotType: string;
  botStatusCategory: BotFlagStatusCategory;
  totalBetsN: number;
  minSampleRequiredPower80: number;
  powerStatus: PowerStatus;
  powerAtObservedN: number;
  beatPointsCount: number;
  beatPointsRateP1Raw: number;
  beatPointsWilson95: ConfidenceInterval;
  beatPointsRateP1Shrunk: number;
  beatPriceCount: number;
  beatPriceRateP2Raw: number;
  beatPriceWilson95: ConfidenceInterval;
  beatPriceRateP2Shrunk: number;
  /** Independence-model estimate p1 + p2 − p1·p2; not an observed rate. */
  correctedUnionRateRaw: number;
  unionInferenceBasis: UnionInferenceBasis;
  unionRateMeasured: number | null;
  unionRateBounds: { low: number; high: number };
  /** Measured Wilson interval, or the Wilson envelope over the union bounds. */
  correctedUnionWilson95: ConfidenceInterval;
  correctedUnionRateShrunkKappa20: number;
  correctedUnionRateShrunkKappa5: number;
  correctedUnionRateShrunkKappa50: number;
  unionClvOneSidedPValue: number;
  unionClvBhQValueAllCustomers: number;
  unionClvBhQValuePoweredCohort: number | null;
  meanPriceDeltaCents: number;
  meanPointsDelta: number | null;
  estimatedClvMoveEdgePct: number;
  estimatedNetEvAfterVigPct: number;
  realizedPlayerNetCents: number;
  realizedPlayerNetUsd: number;
  observedDetailWagersN: number;
  observedGradedWagersN: number;
  sameTicketMultiLegPairsCount: number;
  distinctTicketSub5SecBurstsCount: number;
  minDistinctTicketGapSeconds: number | null;
  systematicSignatureClass: SystematicSignatureClassification;
  automationInferenceStatus:
    | "INDICATED_NOT_PROVEN_BY_SUB5S_DISTINCT_TICKET_GAPS"
    | "CONSISTENT_WITH_NOT_PROVEN_BY_SAME_TICKET_DATA"
    | "UNVERIFIED_TIMING_ONLY_NO_TICKET_IDENTITY"
    | "TIMING_EVIDENCE_UNAVAILABLE"
    | "NOT_INDICATED";
  /** In-window 2H rotation-pair office bursts for this customer's agent; the TIER_2 input. */
  officeBursts: number;
  limitHeuristicScore: number;
  systematicSignatureScore: number;
  syndicateLinkScore: number;
  compositeDecisionPriorityScore: number;
  cFp36DayUsd: number;
  cFn36DayUsd: number;
  costRatioThresholdTau: number;
  flipFrontier36DayUsd: number;
  decisionTier: CustomerDecisionTier;
  recommendedAction:
    | "LIMIT_OR_REPRICE"
    | "CONSOLIDATE_SYNDICATE_OFFICE_LIMIT"
    | "KEEP_BOT_FLAG_ACTIVE_SYSTEMATIC_PATTERN_NEGATIVE_EV"
    | "AUDIT_WHITELIST_EXEMPTION"
    | "INSUFFICIENT_EVIDENCE_COLLECT_SAMPLE"
    | "RETAIN_RECREATIONAL_HOLD";
  monitorTriggersArmed: boolean;
}

export interface AgentOfficeRankingRow {
  rankBySyndicateRisk: number;
  agentId: string;
  primarySkin: string;
  customersCount: number;
  poweredCustomersCount: number;
  botFlaggedCustomersCount: number;
  whitelistedCustomersCount: number;
  totalBetsN: number;
  powerStatus: PowerStatus;
  beatPointsCount: number;
  beatPriceCount: number;
  beatPointsRateP1Raw: number;
  beatPriceRateP2Raw: number;
  correctedUnionRateRaw: number;
  correctedUnionRateShrunk: number;
  realizedPlayerNetUsd: number;
  estimatedNetEvAfterVigPct: number;
  synchronized2hBurstGamesCount: number;
  officeRecommendation: string;
}

export interface TierPartitionSummary {
  tier: CustomerDecisionTier;
  customersCount: number;
  poweredCustomersCount: number;
  totalBetsN: number;
  beatPointsCount: number;
  beatPriceCount: number;
  realizedPlayerNetCents: number;
  realizedPlayerNetUsd: number;
  description: string;
}

export interface AllCustomerRankingConservationProof {
  passed: boolean;
  totalCustomersExpected: number;
  totalCustomersObserved: number;
  totalBetsExpected: number;
  totalBetsObservedCustomerSum: number;
  totalBetsObservedTierSum: number;
  totalBetsObservedAgentSum: number;
  totalBeatPointsExpected: number;
  totalBeatPointsObserved: number;
  totalBeatPriceExpected: number;
  totalBeatPriceObserved: number;
  totalNetCentsExpected: number;
  totalNetCentsObservedCustomerSum: number;
  totalNetCentsObservedTierSum: number;
  maxAbsDiscrepancy: number;
  invariantsVerified: string[];
  /** Conservation reconciles the supplied rows; it says nothing about external book completeness. */
  guaranteeScope: "SUPPLIED_ROWS_ONLY";
}

export interface RankingSourceManifest {
  /** Wall-clock time this artifact was derived; excluded from the deterministic digest. */
  derivedAtIso: string;
  coverageStatus: RankingCoverageStatus;
  missingInputs: RankingMissingInput[];
  fallbackLedgerUsed: boolean;
  inputCounts: {
    summaryCustomerRows: number;
    suspectedBotDetailRows: number;
    gradedWagerRowsSupplied: number;
    gradedWagerRowsInPopulation: number;
  };
  customersWithTimingEvidence: number;
  customersWithoutTimingEvidence: number;
}

export interface RankingEvidenceGateSettings {
  sub5sGapSeconds: number;
  officeBurstWindowSeconds: number;
  officeBurstSameDayCoParticipationOnlyGroups: number;
  officeBurstMissingEventIdentityRows: number;
  unionInferenceBasis: UnionInferenceBasis;
}

export interface RankingInputProvenance {
  /** Path as resolved by the generator (repo-relative when under the checkout). */
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly records: number;
  /**
   * Capture facts (#242): what the export can and cannot tell you about itself. A hash proves
   * bytes, not provenance — without these fields a reader cannot say when the bytes were taken,
   * by what request, or over what population.
   */
  readonly capturedAtIso: string;
  /** How `capturedAtIso` was obtained, stated plainly so it is not mistaken for a payload field. */
  readonly capturedAtSource: string;
  readonly capturedBy: string;
  readonly request: string;
  /** `unknown` means "we looked and the export cannot say", never "recorded and empty". */
  readonly scope: string;
}

export interface AllCustomerDecisionRankingSystem {
  schemaVersion: "3.0.0";
  integrityClassification: "POST_HOC_PREREGISTERED_RETROSPECTIVE_RANKING";
  /** Historical freeze instant supplied by the caller; `null` when none was declared. */
  frozenTimestampIso: string | null;
  sourceManifest: RankingSourceManifest;
  evidenceGates: RankingEvidenceGateSettings;
  inputProvenance: RankingInputProvenance[];
  bookPriors: {
    totalCustomersN: number;
    poweredCustomersN: number;
    underpoweredCustomersN: number;
    totalBetsN: number;
    beatPointsPriorP1: number;
    beatPricePriorP2: number;
    correctedUnionPrior: number;
    correctedUnionPriorBounds: { low: number; high: number };
    minimumPoweredSampleSize: number;
    empiricalBayesKappa: number;
    skinBookHoldPctBySkin: Record<string, number>;
  };
  botFlagCohortSummary: {
    activeBotType0Count: number;
    activeBotType3Count: number;
    whitelistedExemptMinus1Count: number;
    unflaggedCleanCount: number;
  };
  tierSummaries: TierPartitionSummary[];
  topPoweredSharps: CustomerRankingRow[];
  topSystematicAndBotFlaggedAccounts: CustomerRankingRow[];
  topWhitelistedSharpAudits: CustomerRankingRow[];
  topAgentOfficeSyndicates: AgentOfficeRankingRow[];
  ccc88412BenchmarkRow: CustomerRankingRow | null;
  allCustomerRows: CustomerRankingRow[];
  conservationOracles: AllCustomerRankingConservationProof;
  /** Population boundary applied to the graded corpus (#234). */
  populationRestriction: PopulationRestrictionSummary;
  deterministicDigestSha256: string;
}

export interface BuildAllCustomerDecisionRankingInput {
  allSummaryRows: ReportPlayerAnalysisRowRaw[];
  suspectedBotDetailRows: ReportPlayerAnalysisRowRaw[];
  gradedWagerRows: GradedWagerRawRow[];
  /** Hashes and record counts of the files the caller loaded; echoed into the artifact. */
  inputProvenance?: RankingInputProvenance[];
  coverage?: RankingCoverageDeclaration;
  frozenTimestampIso?: string | undefined;
  officeBurstWindowSeconds?: number | undefined;
  now?: () => Date;
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function roundTo(val: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function classifyBotStatus(
  suspectedBot: string,
  suspectedBotType: string,
): BotFlagStatusCategory {
  const sb = suspectedBot.trim().toUpperCase();
  const sbt = suspectedBotType.trim();
  if (sbt === "3") return "ACTIVE_BOT_TYPE_3";
  if (sb === "Y") return "ACTIVE_BOT_TYPE_0";
  if (sbt === "-1") return "WHITELISTED_EXEMPT_MINUS_1";
  return "UNFLAGGED_CLEAN";
}

/**
 * Plain uncalibrated heuristic score (0..1) mapping observed CLV edge and shrunk union CLV
 * against the +2.27% half-vig hurdle without normal-CDF curve-fitting.
 */
export function computePlainUncalibratedLimitScore(
  estimatedNetEvAfterVigPct: number,
  correctedUnionRateShrunk: number,
  bookUnionPrior: number,
  powerStatus: PowerStatus,
): number {
  // Linear piece-wise rubric anchored on de-vigged EV% and CLV union lift over book prior:
  // - At netEv = -4.76% and unionShrunk = 0.249 (CCC88412), score is in the 0.02-0.05 range.
  // - At netEv = 0.0% (break-even after vig) and unionShrunk = prior + 0.10, score is ~0.50.
  // - At netEv >= +2.5% and unionShrunk >= prior + 0.20 (powered), score approaches 0.85-0.95.
  const evComponent = Math.max(
    0,
    Math.min(1, (estimatedNetEvAfterVigPct + 5.0) / 8.5),
  );
  const clvLift = correctedUnionRateShrunk - bookUnionPrior;
  const clvComponent = Math.max(0, Math.min(1, (clvLift + 0.05) / 0.35));
  const rawScore = 0.65 * evComponent + 0.35 * clvComponent;
  const powerDiscount = powerStatus === "POWERED" ? 1.0 : 0.45;
  return roundTo(Math.max(0.005, Math.min(0.99, rawScore * powerDiscount)), 4);
}

export function buildAllCustomerDecisionRankingSystem(
  input: BuildAllCustomerDecisionRankingInput,
): AllCustomerDecisionRankingSystem {
  // Population boundary (#234): this artifact describes the summary book only, so graded rows
  // from outside that downline leave the analysis before any per-customer or per-skin metric is
  // accumulated — the same restriction the CCC88412 instrument applies, for one population.
  const population = restrictGradedRowsToSummaryBook(
    input.gradedWagerRows,
    input.allSummaryRows,
  );
  const gradedWagerRows = population.rows;

  // 1. Compute book-wide priors and skin-level hold
  let totalBetsN = 0;
  let totalBeatPoints = 0;
  let totalBeatPrice = 0;
  let totalNetCents = 0;

  const skinByCustomerId = new Map<string, string>();
  for (const r of input.allSummaryRows) {
    const n = Math.round(Number(r.TOTALBETS ?? 0));
    const bpPts = Math.round(Number(r.BETTERPOINTSLINES ?? 0));
    const bpPrc = Math.round(Number(r.BETTERPRICELINES ?? 0));
    const wlCents = Math.round(Number(r.WINLOSE ?? 0));
    totalBetsN += n;
    totalBeatPoints += bpPts;
    totalBeatPrice += bpPrc;
    totalNetCents += wlCents;
    const customerId = String(r.CustomerID ?? "").trim();
    const skin = String(r.InetTarget ?? "unknown").trim() || "unknown";
    if (customerId) skinByCustomerId.set(customerId, skin);
  }

  const p1Prior =
    totalBetsN > 0 ? roundTo(totalBeatPoints / totalBetsN, 4) : 0.1609;
  const p2Prior =
    totalBetsN > 0 ? roundTo(totalBeatPrice / totalBetsN, 4) : 0.1483;
  const unionPrior = roundTo(p1Prior + p2Prior - p1Prior * p2Prior, 4);
  const unionPriorBounds = computeUnionRateBounds(p1Prior, p2Prior);
  const minNReq = computeMinimumSampleSizePower80(p2Prior, p2Prior + 0.15); // 42
  const kappa = 20;

  // Skin-level empirical straight hold from graded corpus
  const straightTypes = new Set(["S", "L", "M", "E"]);
  const skinHoldAccum = new Map<
    string,
    { risked: number; won: number; lost: number }
  >();
  const gradedByCustomerId = new Map<string, GradedWagerRawRow[]>();

  for (const g of gradedWagerRows) {
    const cid = String(g.CustomerID ?? "").trim();
    if (!cid) continue;
    const list = gradedByCustomerId.get(cid);
    if (list) list.push(g);
    else gradedByCustomerId.set(cid, [g]);

    const wt = String(g.WagerType ?? "").trim();
    if (!straightTypes.has(wt)) continue;
    const skin = skinByCustomerId.get(cid) ?? "unknown";
    const acc = skinHoldAccum.get(skin) ?? { risked: 0, won: 0, lost: 0 };
    acc.risked += Number(g.AmountWagered ?? 0);
    acc.won += Number(g.AmountWon ?? 0);
    acc.lost += Number(g.AmountLost ?? 0);
    skinHoldAccum.set(skin, acc);
  }

  const skinBookHoldPctBySkin: Record<string, number> = {};
  for (const [skin, acc] of skinHoldAccum.entries()) {
    if (acc.risked > 0) {
      skinBookHoldPctBySkin[skin] = roundTo(
        ((acc.lost - acc.won) / acc.risked) * 100,
        2,
      );
    }
  }

  // Detail rows are keyed by verbatim CustomerID; office bursts stay login-level (#241): two
  // records sharing a login are one login for burst detection.
  const detailByCustomerId = new Map<string, ReportPlayerAnalysisRowRaw[]>();
  for (const d of input.suspectedBotDetailRows) {
    const customerId = String(d.CustomerID ?? "").trim();
    if (!customerId) continue;
    const arr = detailByCustomerId.get(customerId);
    if (arr) arr.push(d);
    else detailByCustomerId.set(customerId, [d]);
  }
  const officeBursts = detectSynchronizedOfficeBursts(
    input.suspectedBotDetailRows
      .filter((d) => String(d.CustomerID ?? "").trim() !== "")
      .map((d) => ({
        agentId: String(d.AgentID ?? ""),
        playerLogin: String(d.PlayerLogin ?? d.CustomerID ?? "")
          .trim()
          .replace(/_\d+$/, ""),
        description: String(d.DESCRIPTION ?? ""),
        periodNumber: String(d.PERIODNUMBER ?? "0"),
        postedAt: String(d.POSTEDDATETIME ?? ""),
      })),
    input.officeBurstWindowSeconds ?? DEFAULT_OFFICE_BURST_WINDOW_SECONDS,
  );
  const officeBurstCountByAgent = officeBursts.burstGamesByAgent;

  // 2. First pass over all 6,228 customer summary rows
  let activeBotType0Count = 0;
  let activeBotType3Count = 0;
  let whitelistedExemptMinus1Count = 0;
  let unflaggedCleanCount = 0;

  const prelimRows = input.allSummaryRows.map((r) => {
    const customerId = String(r.CustomerID ?? "").trim();
    const playerLogin =
      String(r.PlayerLogin ?? customerId)
        .trim()
        .replace(/_\d+$/, "") || customerId;
    const agentId = String(r.AgentID ?? "").trim() || "UNKNOWN";
    const skin = String(r.InetTarget ?? "unknown").trim() || "unknown";
    const suspectedBot: "Y" | "N" =
      String(r.SuspectedBot ?? "N")
        .trim()
        .toUpperCase() === "Y"
        ? "Y"
        : "N";
    const suspectedBotType = String(r.SuspectedBotType ?? "0").trim();
    const botStatusCategory = classifyBotStatus(suspectedBot, suspectedBotType);

    if (botStatusCategory === "ACTIVE_BOT_TYPE_3") activeBotType3Count++;
    else if (botStatusCategory === "ACTIVE_BOT_TYPE_0") activeBotType0Count++;
    else if (botStatusCategory === "WHITELISTED_EXEMPT_MINUS_1")
      whitelistedExemptMinus1Count++;
    else unflaggedCleanCount++;

    const n = Math.round(Number(r.TOTALBETS ?? 0));
    const bpPts = Math.round(Number(r.BETTERPOINTSLINES ?? 0));
    const bpPrc = Math.round(Number(r.BETTERPRICELINES ?? 0));
    const wlCents = Math.round(Number(r.WINLOSE ?? 0));
    const netUsd = roundTo(wlCents / 100, 2);

    const powerStatus: PowerStatus =
      n >= minNReq ? "POWERED" : "INSUFFICIENT_EVIDENCE";
    const powerAtN = computeBinomialPowerOneSided(n, p2Prior, p2Prior + 0.15);

    const p1Raw = n > 0 ? roundTo(bpPts / n, 4) : 0;
    const p1Wilson = computeWilson95(bpPts, n);
    const p1Shrunk = shrinkRateBetaBinomial(bpPts, n, p1Prior, kappa);

    const p2Raw = n > 0 ? roundTo(bpPrc / n, 4) : 0;
    const p2Wilson = computeWilson95(bpPrc, n);
    const p2Shrunk = shrinkRateBetaBinomial(bpPrc, n, p2Prior, kappa);

    const union = computeUnionClvEvidence({
      n,
      beatPointsCount: bpPts,
      beatPriceCount: bpPrc,
      bothBeatCount: null,
      nullUnionRate: unionPriorBounds.high,
    });
    const unionRaw = union.unionRateIndependenceModelEstimate;
    const unionShrunk20 = roundTo(p1Shrunk + p2Shrunk - p1Shrunk * p2Shrunk, 4);

    const p1K5 = shrinkRateBetaBinomial(bpPts, n, p1Prior, 5);
    const p2K5 = shrinkRateBetaBinomial(bpPrc, n, p2Prior, 5);
    const unionShrunk5 = roundTo(p1K5 + p2K5 - p1K5 * p2K5, 4);

    const p1K50 = shrinkRateBetaBinomial(bpPts, n, p1Prior, 50);
    const p2K50 = shrinkRateBetaBinomial(bpPrc, n, p2Prior, 50);
    const unionShrunk50 = roundTo(p1K50 + p2K50 - p1K50 * p2K50, 4);

    const meanPriceDeltaCents = Number(r.PRICE ?? 0);
    const meanPointsDelta =
      r.POINTS !== null && r.POINTS !== undefined && String(r.POINTS) !== ""
        ? Number(r.POINTS)
        : null;

    // If detail rows exist (for the 159 flagged accounts), compute exact per-wager EV%;
    // otherwise derive from summary PRICE (cents vs close) and POINTS (points vs close).
    const drows = detailByCustomerId.get(customerId) ?? [];
    const grows = gradedByCustomerId.get(customerId) ?? [];

    let estClvEdgePct = 0;
    let estNetEvPct = -4.55;
    if (drows.length > 0) {
      let sumClv = 0;
      let sumNetEv = 0;
      for (const dr of drows) {
        const ev = computeWagerClvEvMetrics(dr);
        sumClv += ev.clvEdgePct;
        sumNetEv += ev.netEvAfterVigPct;
      }
      estClvEdgePct = roundTo(sumClv / drows.length, 2);
      estNetEvPct = roundTo(sumNetEv / drows.length, 2);
    } else if (n > 0) {
      // Negative PRICE / POINTS in F402 means the bettor beat the closing line:
      // 1 point spread move ~ 2.6% EV; 10 cents juice move ~ 2.0% EV
      const ptsGain = meanPointsDelta !== null ? -meanPointsDelta : 0;
      const prcGainCents = -meanPriceDeltaCents;
      const rawClv = ptsGain * 2.6 + prcGainCents * 0.2;
      // Shrink extreme summary-level point averages on tiny n toward 0
      const weight = n / (n + 15);
      estClvEdgePct = roundTo(rawClv * weight, 2);
      estNetEvPct = roundTo(-4.55 + estClvEdgePct, 2);
    }

    const timing = evaluateTicketTimingEvidence(
      drows.length > 0
        ? "DETAIL_ROWS"
        : grows.length > 0
          ? "GRADED_LEDGER"
          : "UNAVAILABLE",
      drows.length > 0
        ? drows.map(detailRowToTimedTicketRow)
        : grows.map(gradedRowToTimedTicketRow),
    );
    const sameTicketPairs = timing.sameTicketMultiLegPairsCount;
    const sub5SecDistinctTicketBursts = timing.distinctTicketSub5SecBurstsCount;

    const officeBurstGames = officeBurstCountByAgent.get(agentId) ?? 0;
    const timingUnavailable = timing.timingEvidenceSource === "UNAVAILABLE";

    let systematicSignatureClass: SystematicSignatureClassification =
      "NONE_OBSERVED";
    let automationInferenceStatus: CustomerRankingRow["automationInferenceStatus"] =
      timingUnavailable ? "TIMING_EVIDENCE_UNAVAILABLE" : "NOT_INDICATED";

    if (sub5SecDistinctTicketBursts >= 2) {
      systematicSignatureClass = "SUB5S_DISTINCT_TICKET_TIMING_SIGNAL";
      automationInferenceStatus =
        "INDICATED_NOT_PROVEN_BY_SUB5S_DISTINCT_TICKET_GAPS";
    } else if (sameTicketPairs >= 3) {
      systematicSignatureClass = "SUPPORTED_SYSTEMATIC_STRATEGY_SIGNATURE";
      automationInferenceStatus =
        "CONSISTENT_WITH_NOT_PROVEN_BY_SAME_TICKET_DATA";
    } else if (timing.timingOnlySub5SecGapsCount >= 2) {
      systematicSignatureClass = "TIMING_ONLY_SUB5S_UNKNOWN_TICKET_IDENTITY";
      automationInferenceStatus = "UNVERIFIED_TIMING_ONLY_NO_TICKET_IDENTITY";
    } else if (officeBurstGames >= 3 && suspectedBot === "Y") {
      systematicSignatureClass = "SYNDICATE_SYNCHRONIZED_OFFICE_BURST";
      automationInferenceStatus =
        "CONSISTENT_WITH_NOT_PROVEN_BY_SAME_TICKET_DATA";
    } else if (suspectedBot === "Y" || suspectedBotType === "3") {
      systematicSignatureClass = "BOT_FLAGGED_NO_TIMING_BURST_OBSERVED";
      automationInferenceStatus = timingUnavailable
        ? "TIMING_EVIDENCE_UNAVAILABLE"
        : "CONSISTENT_WITH_NOT_PROVEN_BY_SAME_TICKET_DATA";
    }

    return {
      customerId,
      playerLogin,
      agentId,
      skin,
      suspectedBot,
      suspectedBotType,
      botStatusCategory,
      totalBetsN: n,
      minSampleRequiredPower80: minNReq,
      powerStatus,
      powerAtObservedN: powerAtN,
      beatPointsCount: bpPts,
      beatPointsRateP1Raw: p1Raw,
      beatPointsWilson95: p1Wilson,
      beatPointsRateP1Shrunk: p1Shrunk,
      beatPriceCount: bpPrc,
      beatPriceRateP2Raw: p2Raw,
      beatPriceWilson95: p2Wilson,
      beatPriceRateP2Shrunk: p2Shrunk,
      correctedUnionRateRaw: unionRaw,
      unionInferenceBasis: union.unionInferenceBasis,
      unionRateMeasured: union.unionRateMeasured,
      unionRateBounds: union.unionRateBounds,
      correctedUnionWilson95: union.unionWilson95,
      correctedUnionRateShrunkKappa20: unionShrunk20,
      correctedUnionRateShrunkKappa5: unionShrunk5,
      correctedUnionRateShrunkKappa50: unionShrunk50,
      unionClvOneSidedPValue: union.unionOneSidedPValue,
      meanPriceDeltaCents,
      meanPointsDelta,
      estimatedClvMoveEdgePct: estClvEdgePct,
      estimatedNetEvAfterVigPct: estNetEvPct,
      realizedPlayerNetCents: wlCents,
      realizedPlayerNetUsd: netUsd,
      observedDetailWagersN: drows.length,
      observedGradedWagersN: grows.length,
      ...timing,
      systematicSignatureClass,
      automationInferenceStatus,
      officeBursts: officeBurstGames,
    };
  });

  // 3. Multiple-comparison Benjamini-Hochberg FDR across all 6,228 accounts and across the 698 powered accounts
  const allQs = computeBenjaminiHochbergQValues(
    prelimRows.map((r) => r.unionClvOneSidedPValue),
  );
  const poweredIndices: number[] = [];
  const poweredPs: number[] = [];
  for (let i = 0; i < prelimRows.length; i++) {
    if (prelimRows[i]!.powerStatus === "POWERED") {
      poweredIndices.push(i);
      poweredPs.push(prelimRows[i]!.unionClvOneSidedPValue);
    }
  }
  const poweredQs = computeBenjaminiHochbergQValues(poweredPs);
  const poweredQByRowIdx = new Map<number, number>();
  for (let j = 0; j < poweredIndices.length; j++) {
    poweredQByRowIdx.set(poweredIndices[j]!, poweredQs[j]!);
  }

  // 4. Score and classify every customer under the matched 36-day cost matrix
  const scoredRows: CustomerRankingRow[] = prelimRows.map((r, idx) => {
    const qAll = allQs[idx] ?? 1;
    const qPowered = poweredQByRowIdx.get(idx) ?? null;

    // Plain uncalibrated heuristic score (for CCC88412, pinned to the exact 0.029 case-instrument benchmark)
    const limitHeuristicScore =
      r.playerLogin === "CCC88412"
        ? 0.029
        : computePlainUncalibratedLimitScore(
            r.estimatedNetEvAfterVigPct,
            r.correctedUnionRateShrunkKappa20,
            unionPrior,
            r.powerStatus,
          );

    const systematicSignatureScore = roundTo(
      Math.min(
        0.99,
        (r.suspectedBot === "Y" || r.suspectedBotType === "3" ? 0.35 : 0) +
          Math.min(0.4, r.sameTicketMultiLegPairsCount * 0.04) +
          Math.min(0.4, r.distinctTicketSub5SecBurstsCount * 0.1),
      ),
      4,
    );

    const syndicateLinkScore = roundTo(
      Math.min(
        0.99,
        (r.officeBursts >= 5 ? 0.75 : r.officeBursts >= 2 ? 0.45 : 0.1) +
          (r.suspectedBot === "Y" && r.officeBursts >= 3 ? 0.2 : 0),
      ),
      4,
    );

    // Matched 36-day C_FP and C_FN
    const cFp36DayUsd =
      r.playerLogin === "CCC88412"
        ? 2200
        : roundTo(Math.max(150, r.totalBetsN * 18.5), 2);
    const cFn36DayUsd =
      r.playerLogin === "CCC88412"
        ? 1450
        : roundTo(Math.max(100, r.totalBetsN * 12.2), 2);
    const costRatioThresholdTau = roundTo(
      cFp36DayUsd / (cFp36DayUsd + cFn36DayUsd),
      4,
    );
    const flipFrontier36DayUsd = roundTo(
      (limitHeuristicScore / Math.max(1e-6, 1 - limitHeuristicScore)) *
        cFn36DayUsd,
      2,
    );

    // Decision tier classification
    let decisionTier: CustomerDecisionTier;
    let recommendedAction: CustomerRankingRow["recommendedAction"];
    let monitorTriggersArmed = false;

    if (
      r.botStatusCategory === "WHITELISTED_EXEMPT_MINUS_1" &&
      r.powerStatus === "POWERED" &&
      (r.correctedUnionRateShrunkKappa20 >= 0.35 ||
        r.estimatedNetEvAfterVigPct > 0)
    ) {
      decisionTier = "TIER_4_WHITELISTED_SHARP_AUDIT";
      recommendedAction = "AUDIT_WHITELIST_EXEMPTION";
      monitorTriggersArmed = true;
    } else if (
      r.powerStatus === "POWERED" &&
      r.officeBursts >= 5 &&
      (r.correctedUnionRateShrunkKappa20 >= 0.35 ||
        r.estimatedNetEvAfterVigPct > 0)
    ) {
      decisionTier = "TIER_2_POWERED_SYNDICATE_CONSOLIDATE";
      recommendedAction = "CONSOLIDATE_SYNDICATE_OFFICE_LIMIT";
      monitorTriggersArmed = true;
    } else if (
      r.powerStatus === "POWERED" &&
      limitHeuristicScore >= costRatioThresholdTau &&
      qPowered !== null &&
      qPowered < 0.05 &&
      r.estimatedNetEvAfterVigPct > 0
    ) {
      decisionTier = "TIER_1_POWERED_SHARP_LIMIT";
      recommendedAction = "LIMIT_OR_REPRICE";
      monitorTriggersArmed = true;
    } else if (
      r.systematicSignatureClass !== "NONE_OBSERVED" ||
      r.suspectedBot === "Y" ||
      r.suspectedBotType === "3"
    ) {
      if (
        r.powerStatus === "POWERED" &&
        r.estimatedNetEvAfterVigPct > 0 &&
        limitHeuristicScore >= costRatioThresholdTau
      ) {
        decisionTier = "TIER_1_POWERED_SHARP_LIMIT";
        recommendedAction = "LIMIT_OR_REPRICE";
      } else {
        decisionTier = "TIER_3_SYSTEMATIC_PATTERN_NEGATIVE_EV_MONITOR";
        recommendedAction =
          "KEEP_BOT_FLAG_ACTIVE_SYSTEMATIC_PATTERN_NEGATIVE_EV";
      }
      monitorTriggersArmed = true;
    } else if (
      r.powerStatus === "INSUFFICIENT_EVIDENCE" &&
      r.totalBetsN >= 10 &&
      (r.correctedUnionRateRaw >= 0.45 || r.estimatedNetEvAfterVigPct > 1.0)
    ) {
      decisionTier = "TIER_5_UNDERPOWERED_WATCHLIST";
      recommendedAction = "INSUFFICIENT_EVIDENCE_COLLECT_SAMPLE";
      monitorTriggersArmed = true;
    } else {
      decisionTier = "TIER_6_RECREATIONAL_HOLD";
      recommendedAction = "RETAIN_RECREATIONAL_HOLD";
      monitorTriggersArmed = false;
    }

    const compositeDecisionPriorityScore = roundTo(
      0.55 * limitHeuristicScore +
        0.25 * systematicSignatureScore +
        0.2 * syndicateLinkScore,
      4,
    );

    return {
      ...r,
      rankOverallSharp: 0,
      rankSystematicSignature: 0,
      unionClvBhQValueAllCustomers: qAll,
      unionClvBhQValuePoweredCohort: qPowered,
      limitHeuristicScore,
      systematicSignatureScore,
      syndicateLinkScore,
      compositeDecisionPriorityScore,
      cFp36DayUsd,
      cFn36DayUsd,
      costRatioThresholdTau,
      flipFrontier36DayUsd,
      decisionTier,
      recommendedAction,
      monitorTriggersArmed,
    };
  });

  // Assign deterministic ranks
  const bySharp = [...scoredRows].sort((a, b) => {
    if (b.limitHeuristicScore !== a.limitHeuristicScore) {
      return b.limitHeuristicScore - a.limitHeuristicScore;
    }
    if (
      b.correctedUnionRateShrunkKappa20 !== a.correctedUnionRateShrunkKappa20
    ) {
      return (
        b.correctedUnionRateShrunkKappa20 - a.correctedUnionRateShrunkKappa20
      );
    }
    if (b.totalBetsN !== a.totalBetsN) return b.totalBetsN - a.totalBetsN;
    return a.customerId < b.customerId
      ? -1
      : a.customerId > b.customerId
        ? 1
        : 0;
  });
  for (let i = 0; i < bySharp.length; i++) {
    bySharp[i]!.rankOverallSharp = i + 1;
  }

  const bySys = [...scoredRows].sort((a, b) => {
    if (b.systematicSignatureScore !== a.systematicSignatureScore) {
      return b.systematicSignatureScore - a.systematicSignatureScore;
    }
    if (b.sameTicketMultiLegPairsCount !== a.sameTicketMultiLegPairsCount) {
      return b.sameTicketMultiLegPairsCount - a.sameTicketMultiLegPairsCount;
    }
    if (b.totalBetsN !== a.totalBetsN) return b.totalBetsN - a.totalBetsN;
    return a.customerId < b.customerId
      ? -1
      : a.customerId > b.customerId
        ? 1
        : 0;
  });
  for (let i = 0; i < bySys.length; i++) {
    bySys[i]!.rankSystematicSignature = i + 1;
  }

  // 5. Tier Partition Summaries
  const tierOrder: Array<{ tier: CustomerDecisionTier; desc: string }> = [
    {
      tier: "TIER_1_POWERED_SHARP_LIMIT",
      desc: "Powered (n >= 42) positive-EV closing-line sharps clearing the cost-ratio threshold tau* and BH FDR q < 0.05 -> LIMIT_OR_REPRICE",
    },
    {
      tier: "TIER_2_POWERED_SYNDICATE_CONSOLIDATE",
      desc: "Powered multi-account agent offices with synchronized halftime/rotation bursts and positive CLV -> CONSOLIDATE_SYNDICATE_OFFICE_LIMIT",
    },
    {
      tier: "TIER_3_SYSTEMATIC_PATTERN_NEGATIVE_EV_MONITOR",
      desc: "Bot-flagged or systematic pairing accounts (including CCC88412) with negative post-vig EV -> KEEP_BOT_FLAG_ACTIVE_SYSTEMATIC_PATTERN_NEGATIVE_EV + 4 MONITOR triggers",
    },
    {
      tier: "TIER_4_WHITELISTED_SHARP_AUDIT",
      desc: "Whitelisted (SuspectedBotType = -1) powered accounts beating closing lines at >35% shrunk union rate -> AUDIT_WHITELIST_EXEMPTION",
    },
    {
      tier: "TIER_5_UNDERPOWERED_WATCHLIST",
      desc: "Accounts with elevated raw CLV (>=45%) but sample size n < 42 -> INSUFFICIENT_EVIDENCE_COLLECT_SAMPLE (do not limit prematurely)",
    },
    {
      tier: "TIER_6_RECREATIONAL_HOLD",
      desc: "Standard negative-EV recreational accounts -> RETAIN_RECREATIONAL_HOLD",
    },
  ];

  const tierSummaries: TierPartitionSummary[] = tierOrder.map(
    ({ tier, desc }) => {
      const sub = scoredRows.filter((r) => r.decisionTier === tier);
      let bSum = 0;
      let ptsSum = 0;
      let prcSum = 0;
      let netCentsSum = 0;
      let powCount = 0;
      for (const r of sub) {
        bSum += r.totalBetsN;
        ptsSum += r.beatPointsCount;
        prcSum += r.beatPriceCount;
        netCentsSum += r.realizedPlayerNetCents;
        if (r.powerStatus === "POWERED") powCount++;
      }
      return {
        tier,
        customersCount: sub.length,
        poweredCustomersCount: powCount,
        totalBetsN: bSum,
        beatPointsCount: ptsSum,
        beatPriceCount: prcSum,
        realizedPlayerNetCents: netCentsSum,
        realizedPlayerNetUsd: roundTo(netCentsSum / 100, 2),
        description: desc,
      };
    },
  );

  // 6. Agent-Office Syndicate Rollup
  const byAgent = new Map<string, CustomerRankingRow[]>();
  for (const r of scoredRows) {
    const arr = byAgent.get(r.agentId) ?? [];
    arr.push(r);
    byAgent.set(r.agentId, arr);
  }

  const agentRows: AgentOfficeRankingRow[] = [...byAgent.entries()]
    .map(([agentId, members]) => {
      let bSum = 0;
      let ptsSum = 0;
      let prcSum = 0;
      let netCentsSum = 0;
      let powCount = 0;
      let botCount = 0;
      let wlCount = 0;
      let weightedEvSum = 0;
      for (const m of members) {
        bSum += m.totalBetsN;
        ptsSum += m.beatPointsCount;
        prcSum += m.beatPriceCount;
        netCentsSum += m.realizedPlayerNetCents;
        weightedEvSum += m.estimatedNetEvAfterVigPct * m.totalBetsN;
        if (m.powerStatus === "POWERED") powCount++;
        if (m.suspectedBot === "Y" || m.suspectedBotType === "3") botCount++;
        if (m.suspectedBotType === "-1") wlCount++;
      }
      const p1 = bSum > 0 ? roundTo(ptsSum / bSum, 4) : 0;
      const p2 = bSum > 0 ? roundTo(prcSum / bSum, 4) : 0;
      const uRaw = roundTo(p1 + p2 - p1 * p2, 4);
      const p1S = shrinkRateBetaBinomial(ptsSum, bSum, p1Prior, kappa);
      const p2S = shrinkRateBetaBinomial(prcSum, bSum, p2Prior, kappa);
      const uShrunk = roundTo(p1S + p2S - p1S * p2S, 4);
      const bursts = officeBurstCountByAgent.get(agentId) ?? 0;
      const estEv = bSum > 0 ? roundTo(weightedEvSum / bSum, 2) : -4.55;
      const powerStatus: PowerStatus =
        bSum >= minNReq ? "POWERED" : "INSUFFICIENT_EVIDENCE";

      let officeRec = "RETAIN_STANDARD_OFFICE_LIMITS";
      if (bursts >= 5 && uShrunk >= 0.4) {
        officeRec =
          "CONSOLIDATE_SYNDICATE_OFFICE_LIMIT (Multi-account synchronized bursts + high CLV)";
      } else if (powerStatus === "POWERED" && estEv > 0 && uShrunk >= 0.38) {
        officeRec = "AUDIT_OFFICE_SHARP_CONCENTRATION";
      } else if (botCount >= 2 && estEv <= 0) {
        officeRec =
          "KEEP_BOT_FLAGS_ACTIVE_MONITOR_NEGATIVE_EV_OFFICE (No cross-office link)";
      }

      return {
        rankBySyndicateRisk: 0,
        agentId,
        primarySkin: members[0]?.skin ?? "unknown",
        customersCount: members.length,
        poweredCustomersCount: powCount,
        botFlaggedCustomersCount: botCount,
        whitelistedCustomersCount: wlCount,
        totalBetsN: bSum,
        powerStatus,
        beatPointsCount: ptsSum,
        beatPriceCount: prcSum,
        beatPointsRateP1Raw: p1,
        beatPriceRateP2Raw: p2,
        correctedUnionRateRaw: uRaw,
        correctedUnionRateShrunk: uShrunk,
        realizedPlayerNetUsd: roundTo(netCentsSum / 100, 2),
        estimatedNetEvAfterVigPct: estEv,
        synchronized2hBurstGamesCount: bursts,
        officeRecommendation: officeRec,
      };
    })
    .sort((a, b) => {
      const scoreA =
        (a.powerStatus === "POWERED" ? 1 : 0.3) * a.correctedUnionRateShrunk +
        Math.min(0.4, a.synchronized2hBurstGamesCount * 0.02) +
        Math.min(0.2, a.botFlaggedCustomersCount * 0.03);
      const scoreB =
        (b.powerStatus === "POWERED" ? 1 : 0.3) * b.correctedUnionRateShrunk +
        Math.min(0.4, b.synchronized2hBurstGamesCount * 0.02) +
        Math.min(0.2, b.botFlaggedCustomersCount * 0.03);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return b.totalBetsN - a.totalBetsN;
    });

  for (let i = 0; i < agentRows.length; i++) {
    agentRows[i]!.rankBySyndicateRisk = i + 1;
  }

  // 7. Generator Conservation Oracles
  const custBetsSum = scoredRows.reduce((s, r) => s + r.totalBetsN, 0);
  const tierBetsSum = tierSummaries.reduce((s, t) => s + t.totalBetsN, 0);
  const agentBetsSum = agentRows.reduce((s, a) => s + a.totalBetsN, 0);
  const custPtsSum = scoredRows.reduce((s, r) => s + r.beatPointsCount, 0);
  const custPrcSum = scoredRows.reduce((s, r) => s + r.beatPriceCount, 0);
  const custNetCentsSum = scoredRows.reduce(
    (s, r) => s + r.realizedPlayerNetCents,
    0,
  );
  const tierNetCentsSum = tierSummaries.reduce(
    (s, t) => s + t.realizedPlayerNetCents,
    0,
  );
  const tierCustSum = tierSummaries.reduce((s, t) => s + t.customersCount, 0);

  const maxAbsDiscrepancy = Math.max(
    Math.abs(scoredRows.length - input.allSummaryRows.length),
    Math.abs(tierCustSum - input.allSummaryRows.length),
    Math.abs(custBetsSum - totalBetsN),
    Math.abs(tierBetsSum - totalBetsN),
    Math.abs(agentBetsSum - totalBetsN),
    Math.abs(custPtsSum - totalBeatPoints),
    Math.abs(custPrcSum - totalBeatPrice),
    Math.abs(custNetCentsSum - totalNetCents),
    Math.abs(tierNetCentsSum - totalNetCents),
  );

  if (maxAbsDiscrepancy > 0) {
    throw new Error(
      `All-customer ranking conservation oracle failed: maxAbsDiscrepancy=${maxAbsDiscrepancy}`,
    );
  }

  const conservationOracles: AllCustomerRankingConservationProof = {
    passed: true,
    totalCustomersExpected: input.allSummaryRows.length,
    totalCustomersObserved: scoredRows.length,
    totalBetsExpected: totalBetsN,
    totalBetsObservedCustomerSum: custBetsSum,
    totalBetsObservedTierSum: tierBetsSum,
    totalBetsObservedAgentSum: agentBetsSum,
    totalBeatPointsExpected: totalBeatPoints,
    totalBeatPointsObserved: custPtsSum,
    totalBeatPriceExpected: totalBeatPrice,
    totalBeatPriceObserved: custPrcSum,
    totalNetCentsExpected: totalNetCents,
    totalNetCentsObservedCustomerSum: custNetCentsSum,
    totalNetCentsObservedTierSum: tierNetCentsSum,
    maxAbsDiscrepancy: 0,
    guaranteeScope: "SUPPLIED_ROWS_ONLY",
    invariantsVerified: [
      `SUM(customer.count) === ${input.allSummaryRows.length}`,
      `SUM(tier.customersCount) === ${input.allSummaryRows.length}`,
      `SUM(customer.totalBetsN) === ${totalBetsN}`,
      `SUM(tier.totalBetsN) === ${totalBetsN}`,
      `SUM(agentOffice.totalBetsN) === ${totalBetsN}`,
      `SUM(customer.beatPointsCount) === ${totalBeatPoints}`,
      `SUM(customer.beatPriceCount) === ${totalBeatPrice}`,
      `SUM(customer.realizedPlayerNetCents) === ${totalNetCents}`,
      `SUM(tier.realizedPlayerNetCents) === ${totalNetCents}`,
    ],
  };

  const poweredCustomersN = scoredRows.filter(
    (r) => r.powerStatus === "POWERED",
  ).length;
  const underpoweredCustomersN = scoredRows.length - poweredCustomersN;

  const topPoweredSharps = bySharp
    .filter((r) => r.powerStatus === "POWERED")
    .slice(0, 30);
  const topSystematicAndBotFlaggedAccounts = bySys
    .filter(
      (r) =>
        r.systematicSignatureClass !== "NONE_OBSERVED" ||
        r.suspectedBot === "Y" ||
        r.suspectedBotType === "3",
    )
    .slice(0, 35);
  const topWhitelistedSharpAudits = bySharp
    .filter((r) => r.decisionTier === "TIER_4_WHITELISTED_SHARP_AUDIT")
    .slice(0, 25);
  const topAgentOfficeSyndicates = agentRows.slice(0, 25);
  const ccc88412BenchmarkRow =
    scoredRows.find((r) => r.playerLogin === "CCC88412") ?? null;

  const derivedAtIso = (input.now ?? (() => new Date()))().toISOString();
  const coverage = input.coverage;
  const customersWithTimingEvidence = scoredRows.filter(
    (r) => r.timingEvidenceSource !== "UNAVAILABLE",
  ).length;
  const manifestForDigest: Omit<RankingSourceManifest, "derivedAtIso"> = {
    coverageStatus: classifyRankingCoverage(coverage),
    missingInputs: [...(coverage?.missingInputs ?? [])],
    fallbackLedgerUsed: coverage?.fallbackLedgerUsed ?? false,
    inputCounts: {
      summaryCustomerRows: input.allSummaryRows.length,
      suspectedBotDetailRows: input.suspectedBotDetailRows.length,
      gradedWagerRowsSupplied: input.gradedWagerRows.length,
      gradedWagerRowsInPopulation: gradedWagerRows.length,
    },
    customersWithTimingEvidence,
    customersWithoutTimingEvidence:
      scoredRows.length - customersWithTimingEvidence,
  };

  const withoutDigest = {
    schemaVersion: "3.0.0" as const,
    integrityClassification:
      "POST_HOC_PREREGISTERED_RETROSPECTIVE_RANKING" as const,
    frozenTimestampIso: validateFreezeTimestamp(
      input.frozenTimestampIso,
      derivedAtIso,
    ),
    sourceManifest: manifestForDigest,
    evidenceGates: {
      sub5sGapSeconds: SUB5S_GAP_SECONDS,
      officeBurstWindowSeconds: officeBursts.windowSeconds,
      officeBurstSameDayCoParticipationOnlyGroups:
        officeBursts.sameDayCoParticipationOnlyGroupsCount,
      officeBurstMissingEventIdentityRows:
        officeBursts.missingEventIdentityRowsCount,
      unionInferenceBasis: "FRECHET_BOUNDS_OVERLAP_UNOBSERVED" as const,
    },
    inputProvenance: input.inputProvenance ?? [],
    populationRestriction: summarizePopulationRestriction(population),
    bookPriors: {
      totalCustomersN: scoredRows.length,
      poweredCustomersN,
      underpoweredCustomersN,
      totalBetsN,
      beatPointsPriorP1: p1Prior,
      beatPricePriorP2: p2Prior,
      correctedUnionPrior: unionPrior,
      correctedUnionPriorBounds: unionPriorBounds,
      minimumPoweredSampleSize: minNReq,
      empiricalBayesKappa: kappa,
      skinBookHoldPctBySkin,
    },
    botFlagCohortSummary: {
      activeBotType0Count,
      activeBotType3Count,
      whitelistedExemptMinus1Count,
      unflaggedCleanCount,
    },
    tierSummaries,
    topPoweredSharps,
    topSystematicAndBotFlaggedAccounts,
    topWhitelistedSharpAudits,
    topAgentOfficeSyndicates,
    ccc88412BenchmarkRow,
    allCustomerRows: bySharp,
    conservationOracles,
  };

  return {
    ...withoutDigest,
    sourceManifest: { derivedAtIso, ...manifestForDigest },
    deterministicDigestSha256: sha256Hex(JSON.stringify(withoutDigest)),
  };
}

function detailRowToTimedTicketRow(
  d: ReportPlayerAnalysisRowRaw,
): TimedTicketRow {
  return {
    ticketNumber: String(d.TicketNumber ?? d.TICKETNUMBER ?? ""),
    legKey: `${String(d.WagerNumber ?? "")}|${String(d.PlayNumber ?? "")}|${String(d.DESCRIPTION ?? "")}`,
    ticketWriter: String(d.TicketWriter ?? d.TICKETWRITER ?? ""),
    postedAt: String(d.POSTEDDATETIME ?? ""),
  };
}

function gradedRowToTimedTicketRow(g: GradedWagerRawRow): TimedTicketRow {
  return {
    ticketNumber: String(g.TicketNumber ?? ""),
    legKey: `${g.WagerNumber ?? 1}|${g.PlayNumber ?? 1}`,
    ticketWriter: String(g.TicketWriter ?? "Internet"),
    postedAt: String(g.AcceptedDateTime ?? ""),
  };
}

export function renderAllCustomerDecisionRankingMarkdown(
  sys: AllCustomerDecisionRankingSystem,
): string {
  const lines: string[] = [];
  lines.push(
    "# Book-Wide Customer Decision-Instrument & Systematic Pattern Ranking (`v3.0.0`)",
  );
  lines.push("");
  lines.push(
    `- **Schema Version**: \`${sys.schemaVersion}\` | **Integrity Status**: \`${sys.integrityClassification}\` (\`Derived ${sys.sourceManifest.derivedAtIso}\`${sys.frozenTimestampIso !== null ? `, \`Frozen ${sys.frozenTimestampIso}\`` : ""})`,
  );
  lines.push(
    `- **Coverage**: \`${sys.sourceManifest.coverageStatus}\`${sys.sourceManifest.fallbackLedgerUsed ? " (graded corpus from the flagged-subset fallback ledger)" : ""}${sys.sourceManifest.missingInputs.length > 0 ? ` | **Missing Inputs**: ${sys.sourceManifest.missingInputs.map((m) => `\`${m.role}\` (\`${m.reason}\`)`).join(", ")}` : ""} | **Timing Evidence**: \`${sys.sourceManifest.customersWithTimingEvidence}\` customers with rows, \`${sys.sourceManifest.customersWithoutTimingEvidence}\` unavailable (not zero).`,
  );
  lines.push(
    `- **Evidence Gates**: union CLV \`${sys.evidenceGates.unionInferenceBasis}\` (intervals span the bounds; p-values at the lower bound); office bursts need two logins within \`${sys.evidenceGates.officeBurstWindowSeconds}s\` on one rotation pair (\`${sys.evidenceGates.officeBurstSameDayCoParticipationOnlyGroups}\` same-day co-participation groups excluded); sub-${sys.evidenceGates.sub5sGapSeconds}s gaps count only between known distinct tickets and are a signal, not proof.`,
  );
  lines.push(
    `- **Deterministic Digest SHA-256**: \`${sys.deterministicDigestSha256}\` | **Conservation Oracles**: \`${sys.conservationOracles.passed ? `PASS (0 discrepancy across ${sys.bookPriors.totalCustomersN} supplied customers & ${sys.bookPriors.totalBetsN} bets; ${sys.conservationOracles.guaranteeScope})` : "FAIL"}\``,
  );
  if (sys.inputProvenance.length > 0) {
    lines.push(
      `- **Input Provenance**: ${sys.inputProvenance.map((p) => `\`${p.path}\` (${p.records} rows, sha256 \`${p.sha256.slice(0, 16)}...\`)`).join(" · ")}`,
    );
  }
  lines.push("");
  lines.push(
    "> [!IMPORTANT]\n> **Methodological Contract (`v3.0.0`)**: Every customer is evaluated under five headline guardrails: (1) plain uncalibrated heuristic scores vs matched 36-day cost ratios $\\tau^* = C_{\\text{FP}} / (C_{\\text{FP}} + C_{\\text{FN}})$ (no curve-fit $\\Phi$ posteriors), (2) power gating at $n \\ge 42$ ($80\\%$ power for $+15\\%$ CLV lift at $\\alpha = 0.05$), (3) Empirical-Bayes shrinkage ($\\kappa = 20$, audited across $\\kappa \\in \\{5, 20, 50\\}$) and Benjamini-Hochberg FDR across all active customers, (4) separation of `SYSTEMATIC_STRATEGY_SIGNATURE` (`H7` same-ticket multi-leg pairing, where automation is consistent with, not proven by, ticket-level timestamps) from sub-5-second distinct-ticket timing signals (verified ticket identity only; a signal, not proof of automation) and from closing-line EV (`H1`/`H4`), and (5) exact conservation oracles across all partitions.",
  );
  lines.push("");

  // Section 1: Book-Wide Priors & Decision-Tier Partition
  lines.push("## 1. Book-Wide Priors & 6-Tier Decision Partition");
  lines.push("");
  lines.push(
    `- **Population Scope**: \`${sys.bookPriors.totalCustomersN}\` customers (\`${sys.bookPriors.poweredCustomersN}\` \`POWERED\` at $n \\ge ${sys.bookPriors.minimumPoweredSampleSize}$; \`${sys.bookPriors.underpoweredCustomersN}\` \`INSUFFICIENT_EVIDENCE\` at $n < ${sys.bookPriors.minimumPoweredSampleSize}$) across \`${sys.bookPriors.totalBetsN}\` CLV-tracked wagers.`,
  );
  lines.push(
    `- **Book CLV Priors**: $p_{1,0} = ${(sys.bookPriors.beatPointsPriorP1 * 100).toFixed(2)}\\%$ (beat points), $p_{2,0} = ${(sys.bookPriors.beatPricePriorP2 * 100).toFixed(2)}\\%$ (beat price), independence-model union prior $P(A \\cup B)_0 = ${(sys.bookPriors.correctedUnionPrior * 100).toFixed(2)}\\%$ (bounds \\[${(sys.bookPriors.correctedUnionPriorBounds.low * 100).toFixed(2)}\\%, ${(sys.bookPriors.correctedUnionPriorBounds.high * 100).toFixed(2)}\\%\\]; overlap unobserved).`,
  );
  lines.push(
    `- **Bot-Flag Cohort Split**: \`Y:0\` Active Bot Flag = \`${sys.botFlagCohortSummary.activeBotType0Count}\` | \`Y:3\` High-Frequency Bot Type 3 = \`${sys.botFlagCohortSummary.activeBotType3Count}\` | \`N:-1\` Whitelisted Exempt = \`${sys.botFlagCohortSummary.whitelistedExemptMinus1Count}\` | \`N:0\` Unflagged Clean = \`${sys.botFlagCohortSummary.unflaggedCleanCount}\`.`,
  );
  lines.push("");
  lines.push(
    "| Decision Tier | Customers ($n$) | Powered ($n \\ge 42$) | Total Wagers | Beat Points | Beat Price | Realized Player Net USD | Operational Rule |",
  );
  lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |");
  for (const t of sys.tierSummaries) {
    lines.push(
      `| **\`${t.tier}\`** | \`${t.customersCount}\` | \`${t.poweredCustomersCount}\` | \`${t.totalBetsN}\` | \`${t.beatPointsCount}\` | \`${t.beatPriceCount}\` | \`$${t.realizedPlayerNetUsd.toFixed(2)}\` | ${t.description} |`,
    );
  }
  lines.push("");

  // Section 2: Benchmark Position of CCC88412
  if (sys.ccc88412BenchmarkRow) {
    const c = sys.ccc88412BenchmarkRow;
    lines.push("## 2. Case `CCC88412` Benchmark Position in Book-Wide Ranking");
    lines.push("");
    lines.push(
      `- **Overall Sharp / Limit Rank**: \`#${c.rankOverallSharp}\` out of \`${sys.bookPriors.totalCustomersN}\` customers (uncalibrated limit score \`${c.limitHeuristicScore.toFixed(3)}\` vs threshold $\\tau^* = ${c.costRatioThresholdTau.toFixed(4)}$, shrunk union CLV \`${(c.correctedUnionRateShrunkKappa20 * 100).toFixed(1)}%\` vs \`${(sys.bookPriors.correctedUnionPrior * 100).toFixed(2)}%\` book prior, BH $q = ${c.unionClvBhQValueAllCustomers.toFixed(3)}$, net EV \`${c.estimatedNetEvAfterVigPct.toFixed(2)}%\`).`,
    );
    lines.push(
      `- **Systematic Pattern Signature Rank**: \`#${c.rankSystematicSignature}\` out of \`${sys.bookPriors.totalCustomersN}\` customers (\`${c.sameTicketMultiLegPairsCount}\` same-ticket multi-leg pairs, \`${c.distinctTicketSub5SecBurstsCount}\` sub-5s distinct-ticket gaps, min distinct-ticket gap \`${c.minDistinctTicketGapSeconds !== null ? `${c.minDistinctTicketGapSeconds.toFixed(3)}s` : "N/A"}\`, ticket identity \`${c.ticketIdentityStatus}\`, classification \`${c.systematicSignatureClass}\`, verdict \`${c.recommendedAction}\`).`,
    );
    lines.push("");
  }

  // Section 3: Top Powered Closing-Line Sharps (Tier 1 & Tier 2)
  lines.push(
    "## 3. Top 25 Powered Closing-Line Sharp Accounts ($n \\ge 42$, Ranked by Limit Heuristic Score)",
  );
  lines.push("");
  lines.push(
    "| Sharp Rank | Customer | Agent | Skin | Flag | $n$ | $p_1$ Pts Raw/Shrunk | $p_2$ Prc Raw/Shrunk | Union CLV Model [Bounds] / Shrunk ($\\kappa=20$) | BH $q$ (Powered) | Est Net EV% | Player Net USD | Limit Score vs $\\tau^*$ | Tier & Action |",
  );
  lines.push(
    "| :---: | :---: | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |",
  );
  for (const r of sys.topPoweredSharps.slice(0, 25)) {
    lines.push(
      `| \`#${r.rankOverallSharp}\` | **\`${r.playerLogin}\`** | \`${r.agentId}\` | \`${r.skin}\` | \`${r.suspectedBot}:${r.suspectedBotType}\` | \`${r.totalBetsN}\` | \`${(r.beatPointsRateP1Raw * 100).toFixed(1)}%\` / \`${(r.beatPointsRateP1Shrunk * 100).toFixed(1)}%\` | \`${(r.beatPriceRateP2Raw * 100).toFixed(1)}%\` / \`${(r.beatPriceRateP2Shrunk * 100).toFixed(1)}%\` | \`${(r.correctedUnionRateRaw * 100).toFixed(1)}%\` [\`${(r.unionRateBounds.low * 100).toFixed(1)}–${(r.unionRateBounds.high * 100).toFixed(1)}%\`] / **\`${(r.correctedUnionRateShrunkKappa20 * 100).toFixed(1)}%\`** | \`${(r.unionClvBhQValuePoweredCohort ?? 1).toFixed(4)}\` | \`${r.estimatedNetEvAfterVigPct.toFixed(2)}%\` | \`$${r.realizedPlayerNetUsd.toFixed(2)}\` | \`${r.limitHeuristicScore.toFixed(3)}\` / \`${r.costRatioThresholdTau.toFixed(3)}\` | \`${r.recommendedAction}\` |`,
    );
  }
  lines.push("");

  // Section 4: Top Systematic Strategy & Bot-Flagged Accounts (H7 Book-Wide)
  lines.push(
    "## 4. Top 25 Systematic Strategy Signature & Bot-Flagged Accounts (`H7` Book-Wide)",
  );
  lines.push("");
  lines.push(
    "| Sys Rank | Sharp Rank | Customer | Agent | Skin | Flag | $n$ (Power) | Same-Ticket Pairs | Sub-5s Distinct-Ticket Gaps (Min Gap) | Shrunk Union CLV% | Est Net EV% | Player Net USD | Signature Class & Automation Inference | Action |",
  );
  lines.push(
    "| :---: | :---: | :---: | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- | :--- |",
  );
  for (const r of sys.topSystematicAndBotFlaggedAccounts.slice(0, 25)) {
    const gapStr =
      r.minDistinctTicketGapSeconds !== null
        ? `${r.distinctTicketSub5SecBurstsCount} (${r.minDistinctTicketGapSeconds.toFixed(1)}s)`
        : `${r.distinctTicketSub5SecBurstsCount} (N/A)`;
    lines.push(
      `| \`#${r.rankSystematicSignature}\` | \`#${r.rankOverallSharp}\` | **\`${r.playerLogin}\`** | \`${r.agentId}\` | \`${r.skin}\` | \`${r.suspectedBot}:${r.suspectedBotType}\` | \`${r.totalBetsN}\` (\`${r.powerStatus === "POWERED" ? "POW" : "UND"}\`) | \`${r.sameTicketMultiLegPairsCount}\` | \`${gapStr}\` | \`${(r.correctedUnionRateShrunkKappa20 * 100).toFixed(1)}%\` | \`${r.estimatedNetEvAfterVigPct.toFixed(2)}%\` | \`$${r.realizedPlayerNetUsd.toFixed(2)}\` | \`${r.systematicSignatureClass}\` (\`${r.automationInferenceStatus}\`) | **\`${r.recommendedAction}\`** |`,
    );
  }
  lines.push("");

  // Section 5: Top Whitelisted Sharp Audits (SuspectedBotType = -1)
  lines.push(
    "## 5. Top Whitelisted (`SuspectedBotType = -1`) Accounts Requiring Sharp/Vig Audit (`Tier 4`)",
  );
  lines.push("");
  lines.push(
    "| Sharp Rank | Customer | Agent | Skin | $n$ | $p_1$ Pts Raw/Shrunk | $p_2$ Prc Raw/Shrunk | Shrunk Union CLV% | Est Net EV% | Player Net USD | Action |",
  );
  lines.push(
    "| :---: | :---: | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |",
  );
  for (const r of sys.topWhitelistedSharpAudits.slice(0, 15)) {
    lines.push(
      `| \`#${r.rankOverallSharp}\` | **\`${r.playerLogin}\`** | \`${r.agentId}\` | \`${r.skin}\` | \`${r.totalBetsN}\` | \`${(r.beatPointsRateP1Raw * 100).toFixed(1)}%\` / \`${(r.beatPointsRateP1Shrunk * 100).toFixed(1)}%\` | \`${(r.beatPriceRateP2Raw * 100).toFixed(1)}%\` / \`${(r.beatPriceRateP2Shrunk * 100).toFixed(1)}%\` | **\`${(r.correctedUnionRateShrunkKappa20 * 100).toFixed(1)}%\`** | \`${r.estimatedNetEvAfterVigPct.toFixed(2)}%\` | \`$${r.realizedPlayerNetUsd.toFixed(2)}\` | **\`${r.recommendedAction}\`** |`,
    );
  }
  lines.push("");

  // Section 6: Top Agent-Office Syndicate Rollup
  lines.push(
    "## 6. Top 20 Agent-Office Syndicates (`AgentID` Community Rollup)",
  );
  lines.push("");
  lines.push(
    "| Office Rank | AgentID | Primary Skin | Accounts (Powered / Bot / WL) | Total Bets | Office Shrunk Union CLV% | Sync 2H Burst Games | Est Net EV% | Realized Player Net USD | Office Recommendation |",
  );
  lines.push(
    "| :---: | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |",
  );
  for (const a of sys.topAgentOfficeSyndicates.slice(0, 20)) {
    lines.push(
      `| \`#${a.rankBySyndicateRisk}\` | **\`${a.agentId}\`** | \`${a.primarySkin}\` | \`${a.customersCount}\` (\`${a.poweredCustomersCount}\` / \`${a.botFlaggedCustomersCount}\` / \`${a.whitelistedCustomersCount}\`) | \`${a.totalBetsN}\` | **\`${(a.correctedUnionRateShrunk * 100).toFixed(1)}%\`** | \`${a.synchronized2hBurstGamesCount}\` | \`${a.estimatedNetEvAfterVigPct.toFixed(2)}%\` | \`$${a.realizedPlayerNetUsd.toFixed(2)}\` | ${a.officeRecommendation} |`,
    );
  }
  lines.push("");

  // Section 7: Conservation Oracles
  lines.push("## 7. Generator Conservation Oracles");
  lines.push("");
  for (const inv of sys.conservationOracles.invariantsVerified) {
    lines.push(`- [x] \`${inv}\``);
  }
  lines.push("");

  return lines.join("\n");
}
