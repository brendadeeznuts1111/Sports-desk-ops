import { parseF402ServerTimestampMs } from "./f402_eastern_time.ts";
import {
  computeOneSidedBinomialPValue,
  computeWilson95,
  type ConfidenceInterval,
} from "./f402_ccc88412_decision_instrument.ts";

/** Gap below which two distinct tickets count toward a sub-5s timing signal. */
export const SUB5S_GAP_SECONDS = 5.0;

/** Default synchronization window for office bursts (#220): two logins within 120 s on one event. */
export const DEFAULT_OFFICE_BURST_WINDOW_SECONDS = 120;

export class RankingEvidenceGateError extends Error {
  override readonly name = "RankingEvidenceGateError";
}

export type TicketIdentityStatus =
  | "DISTINCT_TICKETS_VERIFIED"
  | "TICKET_IDENTITY_UNKNOWN"
  | "MIXED_KNOWN_AND_UNKNOWN_TICKET_IDENTITY"
  | "NO_USABLE_TIMING_ROWS"
  | "TIMING_EVIDENCE_UNAVAILABLE";

export type TimingEvidenceSource =
  "DETAIL_ROWS" | "GRADED_LEDGER" | "UNAVAILABLE";

/** One timed row, normalized from either the detail report or the graded ledger. */
export interface TimedTicketRow {
  readonly ticketNumber: string;
  /** Identifies one leg inside a ticket; a repeated ticket + leg is a duplicate row. */
  readonly legKey: string;
  readonly ticketWriter: string;
  readonly postedAt: string;
}

export interface TicketTimingEvidence {
  readonly timingEvidenceSource: TimingEvidenceSource;
  readonly ticketIdentityStatus: TicketIdentityStatus;
  readonly sameTicketMultiLegPairsCount: number;
  readonly distinctTicketSub5SecBurstsCount: number;
  readonly minDistinctTicketGapSeconds: number | null;
  readonly timingOnlySub5SecGapsCount: number;
  readonly minTimestampOnlyGapSeconds: number | null;
  readonly sameTimestampUnknownTicketGroupsCount: number;
  readonly missingTicketIdRowsCount: number;
  readonly duplicateTicketRowsCount: number;
  readonly batchWriterRowsExcludedCount: number;
  readonly unparseableTimestampRowsCount: number;
}

function roundTo(val: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

/**
 * Book timestamps (`POSTEDDATETIME`, `AcceptedDateTime`) carry no offset. They are read as
 * America/New_York wall clock (`parseF402ServerTimestampMs`), so gaps stay exact across a daylight
 * saving switch; calendar dates are taken from the stamp text, which is the book's own date. A stamp
 * with an explicit `Z` or UTC offset is not a book wall clock and returns `null`.
 */
export function parseBookWallClockMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(trimmed)) {
    return null;
  }
  const ms = parseF402ServerTimestampMs(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function isBatchWriter(writer: string): boolean {
  return writer !== "" && writer !== "Internet";
}

function sortedGaps(ms: number[]): number[] {
  const sorted = [...ms].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    gaps.push(roundTo((sorted[i]! - sorted[i - 1]!) / 1000, 3));
  }
  return gaps;
}

/**
 * Ticket gate (#220). Sub-5s distinct-ticket gaps are only counted between rows whose ticket
 * identity is known and distinct; rows without a ticket number feed a separate timing-only count,
 * and non-Internet writers (GSBUILDER/GSLIVE cart batches) are excluded and counted.
 */
export function evaluateTicketTimingEvidence(
  source: TimingEvidenceSource,
  rows: readonly TimedTicketRow[],
): TicketTimingEvidence {
  let missingTicketIdRowsCount = 0;
  let duplicateTicketRowsCount = 0;
  let batchWriterRowsExcludedCount = 0;
  let unparseableTimestampRowsCount = 0;

  const seenLegs = new Set<string>();
  const legsByTicket = new Map<string, number>();
  const ticketFirstMs = new Map<string, number>();
  const unknownByTimestamp = new Map<number, number>();

  for (const row of rows) {
    if (isBatchWriter(row.ticketWriter.trim())) {
      batchWriterRowsExcludedCount++;
      continue;
    }
    const ms = parseBookWallClockMs(row.postedAt);
    const ticket = row.ticketNumber.trim();
    if (!ticket) {
      missingTicketIdRowsCount++;
      if (ms === null) unparseableTimestampRowsCount++;
      else unknownByTimestamp.set(ms, (unknownByTimestamp.get(ms) ?? 0) + 1);
      continue;
    }
    const legKey = `${ticket}|${row.legKey.trim()}`;
    if (seenLegs.has(legKey)) {
      duplicateTicketRowsCount++;
      continue;
    }
    seenLegs.add(legKey);
    legsByTicket.set(ticket, (legsByTicket.get(ticket) ?? 0) + 1);
    if (ms === null) {
      unparseableTimestampRowsCount++;
      continue;
    }
    const prev = ticketFirstMs.get(ticket);
    if (prev === undefined || ms < prev) ticketFirstMs.set(ticket, ms);
  }

  let sameTicketMultiLegPairsCount = 0;
  for (const legs of legsByTicket.values()) {
    if (legs >= 2) sameTicketMultiLegPairsCount++;
  }

  const ticketGaps = sortedGaps([...ticketFirstMs.values()]);
  const timestampGaps = sortedGaps([...unknownByTimestamp.keys()]);
  let sameTimestampUnknownTicketGroupsCount = 0;
  for (const count of unknownByTimestamp.values()) {
    if (count >= 2) sameTimestampUnknownTicketGroupsCount++;
  }

  const knownRows = legsByTicket.size > 0;
  const unknownRows = missingTicketIdRowsCount > 0;
  let ticketIdentityStatus: TicketIdentityStatus;
  if (source === "UNAVAILABLE")
    ticketIdentityStatus = "TIMING_EVIDENCE_UNAVAILABLE";
  else if (knownRows && unknownRows)
    ticketIdentityStatus = "MIXED_KNOWN_AND_UNKNOWN_TICKET_IDENTITY";
  else if (knownRows) ticketIdentityStatus = "DISTINCT_TICKETS_VERIFIED";
  else if (unknownRows) ticketIdentityStatus = "TICKET_IDENTITY_UNKNOWN";
  else ticketIdentityStatus = "NO_USABLE_TIMING_ROWS";

  return {
    timingEvidenceSource: source,
    ticketIdentityStatus,
    sameTicketMultiLegPairsCount,
    distinctTicketSub5SecBurstsCount: ticketGaps.filter(
      (g) => g < SUB5S_GAP_SECONDS,
    ).length,
    minDistinctTicketGapSeconds:
      ticketGaps.length > 0 ? Math.min(...ticketGaps) : null,
    timingOnlySub5SecGapsCount: timestampGaps.filter(
      (g) => g < SUB5S_GAP_SECONDS,
    ).length,
    minTimestampOnlyGapSeconds:
      timestampGaps.length > 0 ? Math.min(...timestampGaps) : null,
    sameTimestampUnknownTicketGroupsCount,
    missingTicketIdRowsCount,
    duplicateTicketRowsCount,
    batchWriterRowsExcludedCount,
    unparseableTimestampRowsCount,
  };
}

export type UnionInferenceBasis =
  "MEASURED_OVERLAP" | "FRECHET_BOUNDS_OVERLAP_UNOBSERVED";

export interface UnionClvEvidenceInput {
  readonly n: number;
  readonly beatPointsCount: number;
  readonly beatPriceCount: number;
  /** Wagers that beat both points and price; `null` when the source does not report it. */
  readonly bothBeatCount: number | null;
  /** Null-hypothesis union rate; with unobserved overlap pass the book's upper bound. */
  readonly nullUnionRate: number;
}

export interface UnionClvEvidence {
  readonly unionInferenceBasis: UnionInferenceBasis;
  /** Measured union rate, or `null` when overlap was not observed. */
  readonly unionRateMeasured: number | null;
  readonly unionRateBounds: { readonly low: number; readonly high: number };
  /** p1 + p2 − p1·p2: a model estimate under independence, never an observed count. */
  readonly unionRateIndependenceModelEstimate: number;
  /** Measured Wilson interval, or the Wilson envelope over both bounds. */
  readonly unionWilson95: ConfidenceInterval;
  /** Exact-count p-value, or the conservative p-value at the union's lower bound. */
  readonly unionOneSidedPValue: number;
}

/** Union bounds that hold for any overlap: max(p1, p2) ≤ P(A∪B) ≤ min(1, p1 + p2). */
export function computeUnionRateBounds(
  p1: number,
  p2: number,
): { low: number; high: number } {
  return {
    low: roundTo(Math.max(p1, p2), 4),
    high: roundTo(Math.min(1, p1 + p2), 4),
  };
}

/**
 * Statistical gate (#220). With a measured intersection the union count is exact. Without one, no
 * effective count is fabricated: the interval spans the Wilson bounds at both Fréchet limits and the
 * p-value is taken at the lower limit, which can only overstate the true p-value.
 */
export function computeUnionClvEvidence(
  input: UnionClvEvidenceInput,
): UnionClvEvidence {
  const { n, beatPointsCount: k1, beatPriceCount: k2, bothBeatCount } = input;
  if (n < 0 || k1 < 0 || k2 < 0 || k1 > n || k2 > n) {
    throw new RankingEvidenceGateError(
      `union CLV counts out of range: n=${n} beatPoints=${k1} beatPrice=${k2}`,
    );
  }
  const p1 = n > 0 ? k1 / n : 0;
  const p2 = n > 0 ? k2 / n : 0;
  const modelEstimate = roundTo(p1 + p2 - p1 * p2, 4);

  if (bothBeatCount !== null) {
    if (
      bothBeatCount < Math.max(0, k1 + k2 - n) ||
      bothBeatCount > Math.min(k1, k2)
    ) {
      throw new RankingEvidenceGateError(
        `measured overlap ${bothBeatCount} impossible for n=${n} beatPoints=${k1} beatPrice=${k2}`,
      );
    }
    const unionK = k1 + k2 - bothBeatCount;
    const measured = n > 0 ? roundTo(unionK / n, 4) : 0;
    return {
      unionInferenceBasis: "MEASURED_OVERLAP",
      unionRateMeasured: measured,
      unionRateBounds: { low: measured, high: measured },
      unionRateIndependenceModelEstimate: modelEstimate,
      unionWilson95: computeWilson95(unionK, n),
      unionOneSidedPValue: computeOneSidedBinomialPValue(
        unionK,
        n,
        input.nullUnionRate,
      ),
    };
  }

  const kLow = Math.max(k1, k2);
  const kHigh = Math.min(n, k1 + k2);
  return {
    unionInferenceBasis: "FRECHET_BOUNDS_OVERLAP_UNOBSERVED",
    unionRateMeasured: null,
    unionRateBounds:
      n > 0 ? computeUnionRateBounds(p1, p2) : { low: 0, high: 0 },
    unionRateIndependenceModelEstimate: modelEstimate,
    unionWilson95: {
      low: computeWilson95(kLow, n).low,
      high: computeWilson95(kHigh, n).high,
      method: "wilson_95",
    },
    unionOneSidedPValue: computeOneSidedBinomialPValue(
      kLow,
      n,
      input.nullUnionRate,
    ),
  };
}

export interface OfficeBurstEvent {
  readonly agentId: string;
  readonly playerLogin: string;
  readonly description: string;
  readonly periodNumber: string;
  readonly postedAt: string;
}

export interface OfficeBurstSummary {
  readonly windowSeconds: number;
  readonly burstGamesByAgent: ReadonlyMap<string, number>;
  /** Same agent/date/game groups with ≥ 2 logins whose bets were all further apart than the window. */
  readonly sameDayCoParticipationOnlyGroupsCount: number;
  readonly missingEventIdentityRowsCount: number;
  readonly unparseableTimestampRowsCount: number;
}

/**
 * Synchronized office burst (#220): agent + book date + football rotation pair identifies the
 * event, and a group only counts when two distinct logins bet within `windowSeconds` of each other.
 * Groups with several logins but no in-window pair are same-day co-participation, counted apart.
 */
export function detectSynchronizedOfficeBursts(
  events: readonly OfficeBurstEvent[],
  windowSeconds: number = DEFAULT_OFFICE_BURST_WINDOW_SECONDS,
): OfficeBurstSummary {
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    throw new RankingEvidenceGateError(
      `office burst window must be a positive number of seconds, got ${windowSeconds}`,
    );
  }
  let missingEventIdentityRowsCount = 0;
  let unparseableTimestampRowsCount = 0;
  const groups = new Map<string, Array<{ ms: number; login: string }>>();

  for (const e of events) {
    const desc = e.description.trim();
    if (e.periodNumber.trim() !== "2" || !desc.startsWith("Football")) continue;
    const rot = Number(desc.match(/Football\s+#(\d+)/i)?.[1] ?? 0);
    const agent = e.agentId.trim();
    if (!(rot > 0) || !agent) {
      missingEventIdentityRowsCount++;
      continue;
    }
    const ms = parseBookWallClockMs(e.postedAt);
    if (ms === null) {
      unparseableTimestampRowsCount++;
      continue;
    }
    const pairBase = rot % 2 === 1 ? rot : rot - 1;
    const key = `${agent}|${e.postedAt.trim().slice(0, 10)}|#${pairBase}`;
    const list = groups.get(key) ?? [];
    list.push({ ms, login: e.playerLogin });
    groups.set(key, list);
  }

  const windowMs = windowSeconds * 1000;
  const burstGamesByAgent = new Map<string, number>();
  let sameDayCoParticipationOnlyGroupsCount = 0;
  for (const [key, list] of groups) {
    if (new Set(list.map((x) => x.login)).size < 2) continue;
    list.sort((a, b) => a.ms - b.ms);
    let synchronized = false;
    for (let i = 0; i < list.length && !synchronized; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (list[j]!.ms - list[i]!.ms > windowMs) break;
        if (list[j]!.login !== list[i]!.login) {
          synchronized = true;
          break;
        }
      }
    }
    if (!synchronized) {
      sameDayCoParticipationOnlyGroupsCount++;
      continue;
    }
    const agent = key.split("|")[0]!;
    burstGamesByAgent.set(agent, (burstGamesByAgent.get(agent) ?? 0) + 1);
  }

  return {
    windowSeconds,
    burstGamesByAgent,
    sameDayCoParticipationOnlyGroupsCount,
    missingEventIdentityRowsCount,
    unparseableTimestampRowsCount,
  };
}

export type RankingCoverageStatus =
  "ALL_DECLARED_INPUTS_PRESENT" | "PARTIAL" | "UNKNOWN_NOT_DECLARED";

export type RankingInputRole =
  | "playerAnalysisSummary"
  | "suspectedBotDetail"
  | "gradedWagers"
  | "gradedFallbackLedger";

export interface RankingMissingInput {
  readonly role: RankingInputRole;
  readonly path: string;
  readonly reason: "FILE_NOT_FOUND" | "ZERO_USABLE_ROWS";
}

export interface RankingCoverageDeclaration {
  readonly missingInputs: readonly RankingMissingInput[];
  /** True when the graded corpus came from the flagged-subset ledger bundle, not full exports. */
  readonly fallbackLedgerUsed: boolean;
}

export function classifyRankingCoverage(
  declaration: RankingCoverageDeclaration | undefined,
): RankingCoverageStatus {
  if (!declaration) return "UNKNOWN_NOT_DECLARED";
  if (declaration.missingInputs.length > 0 || declaration.fallbackLedgerUsed) {
    return "PARTIAL";
  }
  return "ALL_DECLARED_INPUTS_PRESENT";
}

/** Freeze metadata must be a real ISO instant no later than the derivation time. */
export function validateFreezeTimestamp(
  frozenTimestampIso: string | undefined,
  derivedAtIso: string,
): string | null {
  if (frozenTimestampIso === undefined) return null;
  const frozenMs = Date.parse(frozenTimestampIso);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(
      frozenTimestampIso,
    ) ||
    !Number.isFinite(frozenMs)
  ) {
    throw new RankingEvidenceGateError(
      `frozenTimestampIso must be an ISO-8601 UTC instant, got ${JSON.stringify(frozenTimestampIso)}`,
    );
  }
  if (frozenMs > Date.parse(derivedAtIso)) {
    throw new RankingEvidenceGateError(
      `frozenTimestampIso ${frozenTimestampIso} is after derivation time ${derivedAtIso}`,
    );
  }
  return new Date(frozenMs).toISOString();
}
