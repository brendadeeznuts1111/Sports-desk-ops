/**
 * PII-free Closing Line Value (CLV) evaluator joining parsed F402 wager legs
 * against PPM reference catalogs and closing/latest line ticks in R2.
 *
 * Design invariants:
 * - Fail-closed parsing for periods, markets, picks, and closing prices
 *   (player props, team totals, compact parlays, and placeholder quotes skip
 *   explicitly with typed status buckets).
 * - Excludes `ALERT` / `BLOCKED` ticker noise (`isTickerNoise`) from CLV scoring
 *   and stake weights.
 * - Uses `ClvSlabKernel.clvBps`, two-way multiplicative devigging (`overround`
 *   in `[1.0, 1.3]`), `displayBand` quantization uncertainty, and NFL key-number
 *   crossing detection (`ClvSlabKernel.crossesKey`).
 * - Zero customer identifiers (`login`, `customerId`, `wagerNumber`,
 *   `agentLogin`) appear on any summary or entry output.
 *
 * @file lib/wager_clv_evaluator.ts
 */

import { RowAttrMask } from "./clv_bit_planes.ts";
import { ClvSlabKernel, type ClvKernelResult } from "./clv_slab_kernel.ts";
import { ClvSlab, type ClvRowInput } from "./clv_slab_view.ts";
import { parseF402ServerTimestampMs } from "./f402_eastern_time.ts";
import {
  isTickerNoise,
  type LiveWager,
  type LiveWagerLeg,
} from "./live_wagers.ts";
import { PPM_PLACEHOLDER_DECIMAL } from "./ppm_bootstrap.ts";
import {
  decimalToAmerican,
  parseAmericanOdds,
  PpmOddsError,
} from "./ppm_odds.ts";
import {
  devigMultiplicative,
  displayBand,
  impliedProbability,
  overround,
} from "./ppm_price_math.ts";
import {
  PpmR2CatalogReader,
  type PpmClosingLineIndex,
  type PpmR2LineTickRow,
} from "./ppm_r2_catalog_reader.ts";
import {
  WagerBoardJoin,
  type BoardFixtureRef,
  type FixtureTeamPairIndex,
} from "./wager_board_join.ts";

export type ClvMarketKind = "MONEYLINE" | "SPREAD" | "TOTAL";
export type ClvSelectionSide = "side_a" | "side_b";
export type ClvSnapshotSource = "is_closing" | "latest_tick_fallback";

export const PPM_CANONICAL_MAIN_MARKET_ID: Readonly<
  Record<ClvMarketKind, number>
> = Object.freeze({
  MONEYLINE: 3,
  TOTAL: 5,
  SPREAD: 6,
});

export type WagerLegClvStatus =
  | "evaluated_exact"
  | "evaluated_line_moved"
  | "skipped_noise"
  | "skipped_compact"
  | "skipped_no_team_pair"
  | "skipped_unmatched_fixture"
  | "skipped_ambiguous_fixture"
  | "skipped_unsupported_period"
  | "skipped_unsupported_market"
  | "skipped_unparseable_pick"
  | "skipped_no_closing_line"
  | "skipped_unpriced_closing_line";

export interface ParsedWagerLegSpec {
  readonly status: "parsed";
  readonly marketKind: ClvMarketKind;
  readonly periodKind: string;
  readonly side: ClvSelectionSide;
  readonly line: number | null;
  readonly takenDecimal: number;
  readonly takenAmerican: number;
  readonly takenProb: number;
}

export interface RejectedWagerLegSpec {
  readonly status:
    | "skipped_unsupported_period"
    | "skipped_unsupported_market"
    | "skipped_unparseable_pick";
  readonly reason: string;
}

export interface WagerLegClvEntry {
  readonly wagerIndex: number;
  readonly legIndex: number;
  readonly sport: string;
  readonly eventId: number | null;
  readonly status: WagerLegClvStatus;
  readonly marketKind: ClvMarketKind | null;
  readonly periodKind: string | null;
  readonly side: ClvSelectionSide | null;
  readonly takenLine: number | null;
  readonly takenDecimal: number | null;
  readonly takenAmerican: number | null;
  readonly takenProb: number | null;
  readonly closeLine: number | null;
  readonly closeDecimal: number | null;
  readonly closeFairProb: number | null;
  readonly closeOverround: number | null;
  readonly closeTwoSided: boolean;
  readonly snapshotSource: ClvSnapshotSource | null;
  readonly clvBps: number | null;
  readonly displayUncertaintyBps: number | null;
  readonly beatClose: boolean | null;
  readonly lineMoveAdvantage: number | null;
  readonly crossesKey: boolean;
  readonly stakeCents: number;
  readonly placedTsSec: number;
  readonly reason: string | null;
}

export interface WagerClvEvaluateOptions {
  readonly allowLatestTickFallback?: boolean;
  readonly spikeBps?: number;
  readonly allowedMarketIdsByKind?: Partial<
    Readonly<Record<ClvMarketKind, readonly number[]>>
  >;
}

export interface WagerClvExactSummary {
  readonly count: number;
  readonly totalStakeCents: number;
  readonly meanClvBps: number | null;
  readonly medianClvBps: number | null;
  readonly stakeWeightedClvBps: number | null;
  readonly beatCloseCount: number;
  readonly beatCloseRate: number | null;
  readonly meanDisplayUncertaintyBps: number | null;
  readonly twoSidedCount: number;
  readonly closingTickCount: number;
}

export interface WagerClvMovedSummary {
  readonly count: number;
  readonly totalStakeCents: number;
  readonly meanLineMoveAdvantage: number | null;
  readonly positiveLineMoveCount: number;
  readonly keyCrossCount: number;
}

export interface WagerClvBucketSummary {
  readonly evaluatedCount: number;
  readonly exactLineCount: number;
  readonly movedLineCount: number;
  readonly totalStakeCents: number;
  readonly meanClvBps: number | null;
  readonly stakeWeightedClvBps: number | null;
  readonly beatCloseRate: number | null;
  readonly keyCrossCount: number;
}

export interface WagerClvReport {
  readonly wagerCount: number;
  readonly legCount: number;
  readonly noiseWagersSkipped: number;
  readonly noiseLegsSkipped: number;
  readonly countsByStatus: Readonly<Record<WagerLegClvStatus, number>>;
  readonly exactLine: WagerClvExactSummary;
  readonly movedLine: WagerClvMovedSummary;
  readonly byMarketKind: Readonly<Record<string, WagerClvBucketSummary>>;
  readonly bySport: Readonly<Record<string, WagerClvBucketSummary>>;
  readonly slabSummary: {
    readonly eligibleCount: number;
    readonly kernel: ClvKernelResult;
  };
}

export interface WagerClvDetailedReport {
  readonly report: WagerClvReport;
  readonly entries: readonly WagerLegClvEntry[];
}

export interface WagerClvSlabResult {
  readonly slab: ClvSlab;
  readonly kernel: ClvKernelResult;
  readonly eligibleCount: number;
}

const DISALLOWED_MARKET_TERMS = [
  "player",
  "team total",
  "assists",
  "rebounds",
  "yards",
  "touchdowns",
  "strikeouts",
  "hits",
  "bases",
  "home runs",
  "threes",
  "3-pointers",
  "saves",
  "anytime",
  "first to",
  "prop",
  "parlay",
  "builder",
  "exact",
  "winning margin",
  "both teams",
  "draw no bet",
  "3 way",
  "3-way",
  "three way",
] as const;

const MONEYLINE_NAMES = new Set([
  "moneyline",
  "money line",
  "ml",
  "winner",
  "winner (2 way)",
  "winner (2-way)",
  "match winner",
  "game winner",
  "to win",
  "head to head",
  "2 way",
  "2-way",
]);

const SPREAD_NAMES = new Set([
  "spread",
  "point spread",
  "handicap",
  "asian handicap",
  "run line",
  "runline",
  "puck line",
  "puckline",
  "game spread",
  "match spread",
]);

const TOTAL_NAMES = new Set([
  "total",
  "totals",
  "over/under",
  "over / under",
  "game total",
  "total points",
  "total goals",
  "total runs",
]);

const TOTAL_PICK_RE =
  /^(over|under|o|u)\s+(\d+(?:\.\d+)?)\s+([+-]\d{3,}|ev(?:en)?|pk)$/i;
const SPREAD_PICK_RE =
  /^(.*?)\s+([+-]?\d+(?:\.\d+)?|pk|pick|pick'em)\s+([+-]\d{3,}|ev(?:en)?|pk)$/i;
const MONEYLINE_PICK_RE = /^(.*?)\s+([+-]\d{3,}|ev(?:en)?|pk)$/i;

const INITIAL_STATUS_COUNTS: Readonly<Record<WagerLegClvStatus, number>> = {
  evaluated_exact: 0,
  evaluated_line_moved: 0,
  skipped_noise: 0,
  skipped_compact: 0,
  skipped_no_team_pair: 0,
  skipped_unmatched_fixture: 0,
  skipped_ambiguous_fixture: 0,
  skipped_unsupported_period: 0,
  skipped_unsupported_market: 0,
  skipped_unparseable_pick: 0,
  skipped_no_closing_line: 0,
  skipped_unpriced_closing_line: 0,
};

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function normalizePickText(raw: string): string {
  return raw
    .replace(/\u2212/g, "-")
    .replace(/([+-])\s*½/g, "$10.5")
    .replace(/(\d)½/g, "$1.5")
    .replace(/(^|\s)½/g, "$10.5")
    .replace(/([+-])\s*¼/g, "$10.25")
    .replace(/(\d)¼/g, "$1.25")
    .replace(/(^|\s)¼/g, "$10.25")
    .replace(/([+-])\s*¾/g, "$10.75")
    .replace(/(\d)¾/g, "$1.75")
    .replace(/(^|\s)¾/g, "$10.75")
    .replace(/\s+/g, " ")
    .trim();
}

function parseTakenOdds(
  oddsToken: string,
): { readonly takenDecimal: number; readonly takenAmerican: number } | null {
  const normalizedToken =
    oddsToken.trim().toUpperCase() === "PK" ? "+100" : oddsToken.trim();
  try {
    const takenDecimal = parseAmericanOdds(normalizedToken);
    if (
      !Number.isFinite(takenDecimal) ||
      takenDecimal <= PPM_PLACEHOLDER_DECIMAL
    ) {
      return null;
    }
    const takenAmerican = decimalToAmerican(takenDecimal);
    if (!Number.isInteger(takenAmerican) || Math.abs(takenAmerican) < 100) {
      return null;
    }
    return { takenDecimal, takenAmerican };
  } catch (err) {
    if (err instanceof PpmOddsError) return null;
    throw new Error(
      `Unexpected error parsing American odds "${normalizedToken}"`,
      { cause: err },
    );
  }
}

function parseSpreadToken(token: string): number | null {
  const upper = token.trim().toUpperCase();
  if (upper === "PK" || upper === "PICK" || upper === "PICK'EM") return 0;
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(upper)) return null;
  const num = Number(upper);
  if (!Number.isFinite(num) || Math.abs(num) > 500) return null;
  return num === 0 ? 0 : num;
}

function parsePlacedAtMs(insertedAt: string): number | null {
  const parsedMs = parseF402ServerTimestampMs(insertedAt);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) return null;
  return parsedMs;
}

function toProbPpm(prob: number): number {
  return Math.min(999_999, Math.max(1, Math.round(prob * 1_000_000)));
}

function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? null;
  }
  const left = sorted[mid - 1];
  const right = sorted[mid];
  if (left === undefined || right === undefined) return null;
  return (left + right) / 2;
}

function sportCodeForMask(sport: string): number {
  const clean = WagerBoardJoin.normalizeSport(sport);
  if (clean === "football") return 1;
  if (clean === "basketball") return 2;
  if (clean === "baseball") return 3;
  if (clean === "hockey") return 4;
  if (clean === "soccer") return 5;
  if (clean === "tennis") return 6;
  return 0;
}

function marketCodeForMask(marketKind: ClvMarketKind | null): number {
  if (marketKind === "MONEYLINE") return 1;
  if (marketKind === "SPREAD") return 2;
  if (marketKind === "TOTAL") return 3;
  return 0;
}

function makeSkippedEntry(
  wagerIndex: number,
  legIndex: number,
  sport: string,
  eventId: number | null,
  status: Exclude<
    WagerLegClvStatus,
    "evaluated_exact" | "evaluated_line_moved"
  >,
  stakeCents: number,
  placedTsSec: number,
  reason: string,
  extras?: {
    readonly marketKind?: ClvMarketKind;
    readonly periodKind?: string;
    readonly side?: ClvSelectionSide;
    readonly takenLine?: number | null;
    readonly takenDecimal?: number;
    readonly takenAmerican?: number;
    readonly takenProb?: number;
  },
): WagerLegClvEntry {
  return {
    wagerIndex,
    legIndex,
    sport,
    eventId,
    status,
    marketKind: extras?.marketKind ?? null,
    periodKind: extras?.periodKind ?? null,
    side: extras?.side ?? null,
    takenLine: extras?.takenLine ?? null,
    takenDecimal: extras?.takenDecimal ?? null,
    takenAmerican: extras?.takenAmerican ?? null,
    takenProb: extras?.takenProb ?? null,
    closeLine: null,
    closeDecimal: null,
    closeFairProb: null,
    closeOverround: null,
    closeTwoSided: false,
    snapshotSource: null,
    clvBps: null,
    displayUncertaintyBps: null,
    beatClose: null,
    lineMoveAdvantage: null,
    crossesKey: false,
    stakeCents,
    placedTsSec,
    reason,
  };
}

function latestTickPerMarket(
  ticks: readonly PpmR2LineTickRow[],
): PpmR2LineTickRow[] {
  const byMarket = new Map<number, PpmR2LineTickRow>();
  for (const tick of ticks) {
    const prev = byMarket.get(tick.market_id);
    if (
      prev === undefined ||
      tick.ts_ms > prev.ts_ms ||
      (tick.ts_ms === prev.ts_ms && tick.id.localeCompare(prev.id) < 0)
    ) {
      byMarket.set(tick.market_id, tick);
    }
  }
  return [...byMarket.values()].sort(
    (a, b) =>
      b.ts_ms - a.ts_ms ||
      a.market_id - b.market_id ||
      a.id.localeCompare(b.id),
  );
}

function selectClosingTick(
  pool: readonly PpmR2LineTickRow[],
  marketKind: ClvMarketKind,
  side: ClvSelectionSide,
  takenLine: number | null,
  allowedMarketIds?: readonly number[],
): PpmR2LineTickRow | null {
  const filteredPool =
    allowedMarketIds !== undefined
      ? pool.filter((tick) => allowedMarketIds.includes(tick.market_id))
      : pool;
  if (filteredPool.length === 0) return null;
  const latestPerMarket = latestTickPerMarket(filteredPool);
  const priced = latestPerMarket.filter((tick) => {
    const selected = side === "side_a" ? tick.odds_a : tick.odds_b;
    return (
      selected !== null &&
      Number.isFinite(selected) &&
      selected > PPM_PLACEHOLDER_DECIMAL
    );
  });
  if (priced.length === 0) return null;

  if (marketKind === "MONEYLINE" || takenLine === null) {
    return priced[0] ?? null;
  }

  let bestExact: PpmR2LineTickRow | null = null;
  let bestNearest: PpmR2LineTickRow | null = null;
  let minLineDiff = Number.POSITIVE_INFINITY;

  for (const tick of priced) {
    const closeLineForSide =
      marketKind === "TOTAL"
        ? tick.line
        : side === "side_a"
          ? tick.line
          : tick.line === null
            ? null
            : tick.line === 0
              ? 0
              : -tick.line;
    if (closeLineForSide === null) continue;
    const diff = Math.abs(takenLine - closeLineForSide);
    if (diff < 1e-6) {
      if (bestExact === null || tick.ts_ms > bestExact.ts_ms) {
        bestExact = tick;
      }
    } else if (
      diff < minLineDiff ||
      (diff === minLineDiff &&
        bestNearest !== null &&
        tick.ts_ms > bestNearest.ts_ms)
    ) {
      minLineDiff = diff;
      bestNearest = tick;
    }
  }

  return bestExact ?? bestNearest ?? priced[0] ?? null;
}

function summarizeBucket(
  entries: readonly WagerLegClvEntry[],
): WagerClvBucketSummary {
  const exact = entries.filter((e) => e.status === "evaluated_exact");
  const moved = entries.filter((e) => e.status === "evaluated_line_moved");
  const evaluated = entries.filter(
    (e) =>
      e.status === "evaluated_exact" || e.status === "evaluated_line_moved",
  );
  let totalStakeCents = 0;
  for (const e of evaluated) totalStakeCents += e.stakeCents;

  let exactClvSum = 0;
  let exactStakeSum = 0;
  let exactWeightedSum = 0;
  let beatCloseCount = 0;
  for (const e of exact) {
    if (e.clvBps === null) continue;
    exactClvSum += e.clvBps;
    exactStakeSum += e.stakeCents;
    exactWeightedSum += e.clvBps * e.stakeCents;
    if (e.beatClose === true) beatCloseCount += 1;
  }

  let keyCrossCount = 0;
  for (const e of moved) {
    if (e.crossesKey) keyCrossCount += 1;
  }

  return {
    evaluatedCount: evaluated.length,
    exactLineCount: exact.length,
    movedLineCount: moved.length,
    totalStakeCents,
    meanClvBps: exact.length > 0 ? round4(exactClvSum / exact.length) : null,
    stakeWeightedClvBps:
      exactStakeSum > 0 ? round4(exactWeightedSum / exactStakeSum) : null,
    beatCloseRate:
      exact.length > 0 ? round4(beatCloseCount / exact.length) : null,
    keyCrossCount,
  };
}

export class WagerClosingLineClv {
  static mapWagerPeriod(period: string): string | null {
    const clean = period.trim().toLowerCase().replace(/\s+/g, " ");
    if (
      clean === "" ||
      clean === "game" ||
      clean === "full game" ||
      clean === "fg" ||
      clean === "full" ||
      clean === "match" ||
      clean === "regulation"
    ) {
      return "FG";
    }
    if (
      clean === "reg" ||
      clean === "reg time" ||
      clean === "regulation time" ||
      clean === "regular time" ||
      clean === "60 min" ||
      clean === "60 minutes" ||
      clean === "60m"
    ) {
      return "REG";
    }
    if (
      clean === "1st half" ||
      clean === "1h" ||
      clean === "first half" ||
      clean === "h1"
    ) {
      return "H1";
    }
    if (
      clean === "2nd half" ||
      clean === "2h" ||
      clean === "second half" ||
      clean === "h2"
    ) {
      return "H2";
    }
    if (
      clean === "1st quarter" ||
      clean === "1q" ||
      clean === "q1" ||
      clean === "first quarter"
    ) {
      return "Q1";
    }
    if (
      clean === "2nd quarter" ||
      clean === "2q" ||
      clean === "q2" ||
      clean === "second quarter"
    ) {
      return "Q2";
    }
    if (
      clean === "3rd quarter" ||
      clean === "3q" ||
      clean === "q3" ||
      clean === "third quarter"
    ) {
      return "Q3";
    }
    if (
      clean === "4th quarter" ||
      clean === "4q" ||
      clean === "q4" ||
      clean === "fourth quarter"
    ) {
      return "Q4";
    }
    if (
      clean === "1st period" ||
      clean === "1p" ||
      clean === "p1" ||
      clean === "first period"
    ) {
      return "1P";
    }
    if (
      clean === "2nd period" ||
      clean === "2p" ||
      clean === "p2" ||
      clean === "second period"
    ) {
      return "2P";
    }
    if (
      clean === "3rd period" ||
      clean === "3p" ||
      clean === "p3" ||
      clean === "third period"
    ) {
      return "3P";
    }
    return null;
  }

  static mapWagerMarket(market: string): ClvMarketKind | null {
    const clean = market.trim().toLowerCase().replace(/\s+/g, " ");
    if (clean === "") return null;
    for (const badTerm of DISALLOWED_MARKET_TERMS) {
      if (clean.includes(badTerm)) return null;
    }
    if (MONEYLINE_NAMES.has(clean)) return "MONEYLINE";
    if (SPREAD_NAMES.has(clean)) return "SPREAD";
    if (TOTAL_NAMES.has(clean)) return "TOTAL";
    return null;
  }

  static parseLegSpec(
    leg: LiveWagerLeg,
    fixture: BoardFixtureRef,
  ): ParsedWagerLegSpec | RejectedWagerLegSpec {
    const periodKind = WagerClosingLineClv.mapWagerPeriod(leg.period);
    if (periodKind === null) {
      return {
        status: "skipped_unsupported_period",
        reason: `Unsupported period "${leg.period}"`,
      };
    }

    const marketKind = WagerClosingLineClv.mapWagerMarket(leg.market);
    if (marketKind === null) {
      return {
        status: "skipped_unsupported_market",
        reason: `Unsupported market "${leg.market}"`,
      };
    }

    const cleanPick = normalizePickText(leg.pick);
    if (cleanPick === "") {
      return {
        status: "skipped_unparseable_pick",
        reason: "Empty leg pick",
      };
    }

    if (marketKind === "TOTAL") {
      const m = TOTAL_PICK_RE.exec(cleanPick);
      if (m === null) {
        return {
          status: "skipped_unparseable_pick",
          reason: `Unparseable TOTAL pick "${leg.pick}"`,
        };
      }
      const dir = (m[1] ?? "").toUpperCase();
      const lineNum = Number(m[2]);
      const parsedOdds = parseTakenOdds(m[3] ?? "");
      if (!Number.isFinite(lineNum) || lineNum <= 0 || parsedOdds === null) {
        return {
          status: "skipped_unparseable_pick",
          reason: `Invalid TOTAL line or odds in "${leg.pick}"`,
        };
      }
      const side: ClvSelectionSide =
        dir === "O" || dir === "OVER" ? "side_a" : "side_b";
      return {
        status: "parsed",
        marketKind,
        periodKind,
        side,
        line: lineNum,
        takenDecimal: parsedOdds.takenDecimal,
        takenAmerican: parsedOdds.takenAmerican,
        takenProb: impliedProbability(parsedOdds.takenDecimal),
      };
    }

    const normHome = WagerBoardJoin.normalizeTeam(fixture.home.name);
    const normAway = WagerBoardJoin.normalizeTeam(fixture.away.name);
    if (normHome === "" || normAway === "" || normHome === normAway) {
      return {
        status: "skipped_unparseable_pick",
        reason: "Fixture team names cannot disambiguate side",
      };
    }

    if (marketKind === "MONEYLINE") {
      const m = MONEYLINE_PICK_RE.exec(cleanPick);
      if (m === null) {
        return {
          status: "skipped_unparseable_pick",
          reason: `Unparseable MONEYLINE pick "${leg.pick}"`,
        };
      }
      const normTeam = WagerBoardJoin.normalizeTeam(m[1] ?? "");
      const parsedOdds = parseTakenOdds(m[2] ?? "");
      if (normTeam === "" || parsedOdds === null) {
        return {
          status: "skipped_unparseable_pick",
          reason: `Invalid MONEYLINE team or odds in "${leg.pick}"`,
        };
      }
      const matchesHome = normTeam === normHome;
      const matchesAway = normTeam === normAway;
      if (matchesHome === matchesAway) {
        return {
          status: "skipped_unparseable_pick",
          reason: `MONEYLINE selection "${m[1]}" did not match uniquely to fixture teams`,
        };
      }
      return {
        status: "parsed",
        marketKind,
        periodKind,
        side: matchesHome ? "side_a" : "side_b",
        line: null,
        takenDecimal: parsedOdds.takenDecimal,
        takenAmerican: parsedOdds.takenAmerican,
        takenProb: impliedProbability(parsedOdds.takenDecimal),
      };
    }

    // SPREAD
    const m = SPREAD_PICK_RE.exec(cleanPick);
    if (m === null) {
      return {
        status: "skipped_unparseable_pick",
        reason: `Unparseable SPREAD pick "${leg.pick}"`,
      };
    }
    const normTeam = WagerBoardJoin.normalizeTeam(m[1] ?? "");
    const spreadLine = parseSpreadToken(m[2] ?? "");
    const parsedOdds = parseTakenOdds(m[3] ?? "");
    if (normTeam === "" || spreadLine === null || parsedOdds === null) {
      return {
        status: "skipped_unparseable_pick",
        reason: `Invalid SPREAD team, handicap, or odds in "${leg.pick}"`,
      };
    }
    const matchesHome = normTeam === normHome;
    const matchesAway = normTeam === normAway;
    if (matchesHome === matchesAway) {
      return {
        status: "skipped_unparseable_pick",
        reason: `SPREAD selection "${m[1]}" did not match uniquely to fixture teams`,
      };
    }
    return {
      status: "parsed",
      marketKind,
      periodKind,
      side: matchesHome ? "side_a" : "side_b",
      line: spreadLine,
      takenDecimal: parsedOdds.takenDecimal,
      takenAmerican: parsedOdds.takenAmerican,
      takenProb: impliedProbability(parsedOdds.takenDecimal),
    };
  }

  static evaluateLeg(
    wager: LiveWager,
    leg: LiveWagerLeg,
    wagerIndex: number,
    legIndex: number,
    index: FixtureTeamPairIndex,
    fixtureById: ReadonlyMap<number, BoardFixtureRef>,
    lineIndex: PpmClosingLineIndex,
    options: WagerClvEvaluateOptions = {},
  ): WagerLegClvEntry {
    const stakeCents = Math.max(
      0,
      Math.round(wager.amountWagered / Math.max(1, wager.legs.length)),
    );
    const placedAtMs = parsePlacedAtMs(wager.insertedAt);
    const placedTsSec = placedAtMs === null ? 0 : Math.trunc(placedAtMs / 1000);
    const sportLabel = leg.sport.trim() === "" ? "Unknown" : leg.sport.trim();

    if (isTickerNoise(wager)) {
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        null,
        "skipped_noise",
        stakeCents,
        placedTsSec,
        `Skipped ticker noise (${wager.wagerStatus || "noise"})`,
      );
    }

    const join = WagerBoardJoin.resolveLeg(leg, index);
    if (join.status === "compact") {
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        null,
        "skipped_compact",
        stakeCents,
        placedTsSec,
        "Compact ticket description omitted structured game/pick",
      );
    }
    if (join.status === "no_team_pair") {
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        null,
        "skipped_no_team_pair",
        stakeCents,
        placedTsSec,
        "Leg game text does not contain an explicit team vs team pair",
      );
    }
    if (join.status === "unmatched") {
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        null,
        "skipped_unmatched_fixture",
        stakeCents,
        placedTsSec,
        "No matching board fixture for team pair",
      );
    }
    if (join.status === "ambiguous" || join.eventId === null) {
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        null,
        "skipped_ambiguous_fixture",
        stakeCents,
        placedTsSec,
        `Multiple fixtures (${join.candidateCount}) matched team pair`,
      );
    }

    const eventId = join.eventId;
    const fixture = fixtureById.get(eventId);
    if (fixture === undefined) {
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        eventId,
        "skipped_unmatched_fixture",
        stakeCents,
        placedTsSec,
        `Fixture ${eventId} missing from fixture lookup map`,
      );
    }

    const spec = WagerClosingLineClv.parseLegSpec(leg, fixture);
    if (spec.status !== "parsed") {
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        eventId,
        spec.status,
        stakeCents,
        placedTsSec,
        spec.reason,
      );
    }

    const key = PpmR2CatalogReader.closingLineKey(
      eventId,
      spec.marketKind,
      spec.periodKind,
    );
    const lookupEntry = lineIndex.byKey.get(key);
    if (lookupEntry === undefined) {
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        eventId,
        "skipped_no_closing_line",
        stakeCents,
        placedTsSec,
        `No line tick entry for ${key}`,
        {
          marketKind: spec.marketKind,
          periodKind: spec.periodKind,
          side: spec.side,
          takenLine: spec.line,
          takenDecimal: spec.takenDecimal,
          takenAmerican: spec.takenAmerican,
          takenProb: spec.takenProb,
        },
      );
    }

    const allowFallback = options.allowLatestTickFallback === true;
    const isLiveLeg = leg.live || (wager.live && wager.legs.length === 1);
    let excludedPrematchForLive = false;
    let excludedBeforePlacement = false;
    const isEligibleTick = (tick: PpmR2LineTickRow): boolean => {
      if (isLiveLeg && tick.flavor === "prematch") {
        excludedPrematchForLive = true;
        return false;
      }
      if (placedAtMs !== null && tick.ts_ms < placedAtMs) {
        excludedBeforePlacement = true;
        return false;
      }
      return true;
    };

    const allowedIds = options.allowedMarketIdsByKind?.[spec.marketKind] ?? [
      PPM_CANONICAL_MAIN_MARKET_ID[spec.marketKind],
    ];
    const isAllowedMarket = (tick: PpmR2LineTickRow): boolean =>
      allowedIds.includes(tick.market_id);

    const eligibleClosingAll = latestTickPerMarket(
      lookupEntry.closingTicks.filter(isEligibleTick),
    );
    const eligibleAllAll = allowFallback
      ? latestTickPerMarket(lookupEntry.allTicks.filter(isEligibleTick))
      : [];

    const eligibleClosing = eligibleClosingAll.filter(isAllowedMarket);
    const eligibleAll = eligibleAllAll.filter(isAllowedMarket);

    let pool: readonly PpmR2LineTickRow[];
    let snapshotSource: ClvSnapshotSource;
    if (eligibleClosing.length > 0) {
      pool = eligibleClosing;
      snapshotSource = "is_closing";
    } else if (allowFallback && eligibleAll.length > 0) {
      pool = eligibleAll;
      snapshotSource = "latest_tick_fallback";
    } else {
      const excludedByMarketFilter =
        eligibleClosingAll.length > 0 ||
        (allowFallback && eligibleAllAll.length > 0);
      const skipDetails: string[] = [];
      if (excludedPrematchForLive) {
        skipDetails.push("prematch snapshot excluded for in-play leg");
      }
      if (excludedBeforePlacement) {
        skipDetails.push("snapshot precedes wager placement");
      }
      const skipReason = excludedByMarketFilter
        ? `No canonical market_id closing tick available for ${key} (allowed: [${allowedIds.join(", ")}])`
        : skipDetails.length > 0
          ? `No eligible tick found for ${key} (${skipDetails.join("; ")})`
          : `No is_closing tick found for ${key}`;
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        eventId,
        "skipped_no_closing_line",
        stakeCents,
        placedTsSec,
        skipReason,
        {
          marketKind: spec.marketKind,
          periodKind: spec.periodKind,
          side: spec.side,
          takenLine: spec.line,
          takenDecimal: spec.takenDecimal,
          takenAmerican: spec.takenAmerican,
          takenProb: spec.takenProb,
        },
      );
    }

    const tick = selectClosingTick(
      pool,
      spec.marketKind,
      spec.side,
      spec.line,
      allowedIds,
    );
    if (tick === null) {
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        eventId,
        "skipped_unpriced_closing_line",
        stakeCents,
        placedTsSec,
        `Closing tick had placeholder or missing price for ${spec.side}`,
        {
          marketKind: spec.marketKind,
          periodKind: spec.periodKind,
          side: spec.side,
          takenLine: spec.line,
          takenDecimal: spec.takenDecimal,
          takenAmerican: spec.takenAmerican,
          takenProb: spec.takenProb,
        },
      );
    }

    const selectedClose = spec.side === "side_a" ? tick.odds_a : tick.odds_b;
    const oppClose = spec.side === "side_a" ? tick.odds_b : tick.odds_a;
    if (
      selectedClose === null ||
      !Number.isFinite(selectedClose) ||
      selectedClose <= PPM_PLACEHOLDER_DECIMAL
    ) {
      return makeSkippedEntry(
        wagerIndex,
        legIndex,
        sportLabel,
        eventId,
        "skipped_unpriced_closing_line",
        stakeCents,
        placedTsSec,
        `Invalid closing decimal price (${String(selectedClose)})`,
        {
          marketKind: spec.marketKind,
          periodKind: spec.periodKind,
          side: spec.side,
          takenLine: spec.line,
          takenDecimal: spec.takenDecimal,
          takenAmerican: spec.takenAmerican,
          takenProb: spec.takenProb,
        },
      );
    }

    let closeFairProb = impliedProbability(selectedClose);
    let closeOverround: number | null = null;
    let closeTwoSided = false;
    if (
      oppClose !== null &&
      Number.isFinite(oppClose) &&
      oppClose > PPM_PLACEHOLDER_DECIMAL
    ) {
      const bookSum = 1 / selectedClose + 1 / oppClose;
      if (bookSum >= 1.0 && bookSum <= 1.3) {
        const fairProbs = devigMultiplicative([selectedClose, oppClose]);
        closeFairProb = fairProbs[0] ?? closeFairProb;
        closeOverround = round4(overround([selectedClose, oppClose]));
        closeTwoSided = true;
      }
    }

    let closeLineForSide: number | null = null;
    let isExactLine = false;
    let lineMoveAdvantage: number | null = null;
    let crossesKey = false;

    if (spec.marketKind === "MONEYLINE") {
      closeLineForSide = null;
      isExactLine = true;
    } else if (spec.marketKind === "SPREAD") {
      if (
        tick.line === null ||
        !Number.isFinite(tick.line) ||
        spec.line === null
      ) {
        return makeSkippedEntry(
          wagerIndex,
          legIndex,
          sportLabel,
          eventId,
          "skipped_unpriced_closing_line",
          stakeCents,
          placedTsSec,
          "Missing spread handicap on closing tick",
          {
            marketKind: spec.marketKind,
            periodKind: spec.periodKind,
            side: spec.side,
            takenLine: spec.line,
            takenDecimal: spec.takenDecimal,
            takenAmerican: spec.takenAmerican,
            takenProb: spec.takenProb,
          },
        );
      }
      closeLineForSide =
        spec.side === "side_a" ? tick.line : tick.line === 0 ? 0 : -tick.line;
      if (Math.abs(spec.line - closeLineForSide) < 1e-6) {
        isExactLine = true;
      } else {
        lineMoveAdvantage = round4(spec.line - closeLineForSide);
        crossesKey = ClvSlabKernel.crossesKey(
          Math.round(spec.line * 10),
          Math.round(closeLineForSide * 10),
        );
      }
    } else {
      // TOTAL
      if (
        tick.line === null ||
        !Number.isFinite(tick.line) ||
        spec.line === null
      ) {
        return makeSkippedEntry(
          wagerIndex,
          legIndex,
          sportLabel,
          eventId,
          "skipped_unpriced_closing_line",
          stakeCents,
          placedTsSec,
          "Missing total points line on closing tick",
          {
            marketKind: spec.marketKind,
            periodKind: spec.periodKind,
            side: spec.side,
            takenLine: spec.line,
            takenDecimal: spec.takenDecimal,
            takenAmerican: spec.takenAmerican,
            takenProb: spec.takenProb,
          },
        );
      }
      closeLineForSide = tick.line;
      if (Math.abs(spec.line - closeLineForSide) < 1e-6) {
        isExactLine = true;
      } else {
        lineMoveAdvantage = round4(
          spec.side === "side_a"
            ? closeLineForSide - spec.line
            : spec.line - closeLineForSide,
        );
      }
    }

    if (isExactLine) {
      const takenProbPpm = toProbPpm(spec.takenProb);
      const closeProbPpm = toProbPpm(closeFairProb);
      const clvBps = ClvSlabKernel.clvBps(takenProbPpm, closeProbPpm);
      const band = displayBand(spec.takenAmerican);
      const displayUncertaintyBps =
        Math.round(band.spreadPoints * 10_000) / 100;

      return {
        wagerIndex,
        legIndex,
        sport: sportLabel,
        eventId,
        status: "evaluated_exact",
        marketKind: spec.marketKind,
        periodKind: spec.periodKind,
        side: spec.side,
        takenLine: spec.line,
        takenDecimal: spec.takenDecimal,
        takenAmerican: spec.takenAmerican,
        takenProb: spec.takenProb,
        closeLine: closeLineForSide,
        closeDecimal: selectedClose,
        closeFairProb,
        closeOverround,
        closeTwoSided,
        snapshotSource,
        clvBps,
        displayUncertaintyBps,
        beatClose: clvBps > 0,
        lineMoveAdvantage: null,
        crossesKey: false,
        stakeCents,
        placedTsSec,
        reason: null,
      };
    }

    return {
      wagerIndex,
      legIndex,
      sport: sportLabel,
      eventId,
      status: "evaluated_line_moved",
      marketKind: spec.marketKind,
      periodKind: spec.periodKind,
      side: spec.side,
      takenLine: spec.line,
      takenDecimal: spec.takenDecimal,
      takenAmerican: spec.takenAmerican,
      takenProb: spec.takenProb,
      closeLine: closeLineForSide,
      closeDecimal: selectedClose,
      closeFairProb,
      closeOverround,
      closeTwoSided,
      snapshotSource,
      clvBps: null,
      displayUncertaintyBps: null,
      beatClose: null,
      lineMoveAdvantage,
      crossesKey,
      stakeCents,
      placedTsSec,
      reason: null,
    };
  }

  static populateClvSlab(
    entries: readonly WagerLegClvEntry[],
    options: {
      readonly includeMovedLines?: boolean;
      readonly spikeBps?: number;
    } = {},
  ): WagerClvSlabResult {
    const includeMovedLines = options.includeMovedLines === true;
    const eligible = entries.filter((entry) => {
      if (
        entry.eventId === null ||
        entry.takenProb === null ||
        entry.closeFairProb === null
      ) {
        return false;
      }
      if (entry.status === "evaluated_exact") return true;
      return includeMovedLines && entry.status === "evaluated_line_moved";
    });

    const slab = ClvSlab.create(Math.max(1, eligible.length));
    for (let i = 0; i < eligible.length; i += 1) {
      const entry = eligible[i]!;
      const takenProbPpm = toProbPpm(entry.takenProb!);
      const closeProbPpm = toProbPpm(entry.closeFairProb!);
      const isSpreadMoved =
        entry.status === "evaluated_line_moved" &&
        entry.marketKind === "SPREAD" &&
        entry.takenLine !== null &&
        entry.closeLine !== null;
      const lineTakenX10 = isSpreadMoved
        ? Math.round(entry.takenLine! * 10)
        : 0;
      const lineCloseX10 = isSpreadMoved
        ? Math.round(entry.closeLine! * 10)
        : 0;
      const flags =
        (entry.closeTwoSided ? 1 : 0) |
        (entry.status === "evaluated_line_moved" ? 2 : 0) |
        (entry.snapshotSource === "latest_tick_fallback" ? 4 : 0);

      const row: ClvRowInput = {
        eventId: entry.eventId!,
        selectionId: (i + 1) | 0,
        stakeCents: Math.max(0, Math.min(2_147_483_647, entry.stakeCents)),
        takenProbPpm,
        openProbPpm: takenProbPpm,
        closeProbPpm,
        lineTakenX10,
        lineCloseX10,
        placedTsSec: Math.max(0, entry.placedTsSec),
        attrMask: RowAttrMask.pack({
          sport: sportCodeForMask(entry.sport),
          market: marketCodeForMask(entry.marketKind),
          book: 1,
          side: entry.side === "side_b" ? 1 : 0,
          flags,
          signals: 0,
        }),
      };
      slab.appendRow(row);
    }

    const kernel = ClvSlabKernel.evaluate(
      slab,
      options.spikeBps === undefined
        ? undefined
        : { spikeBps: options.spikeBps },
    );

    return {
      slab,
      kernel,
      eligibleCount: eligible.length,
    };
  }

  static evaluateWagersDetailed(
    wagers: readonly LiveWager[],
    fixtures: readonly BoardFixtureRef[],
    lineRows: readonly PpmR2LineTickRow[],
    options: WagerClvEvaluateOptions = {},
  ): WagerClvDetailedReport {
    const index = WagerBoardJoin.indexFixtures(fixtures);
    const fixtureById = new Map<number, BoardFixtureRef>();
    for (const fixture of fixtures) {
      if (!fixtureById.has(fixture.eventId)) {
        fixtureById.set(fixture.eventId, fixture);
      }
    }
    const lineIndex = PpmR2CatalogReader.indexClosingLines(lineRows);

    const counts: Record<WagerLegClvStatus, number> = {
      ...INITIAL_STATUS_COUNTS,
    };
    const entries: WagerLegClvEntry[] = [];
    let noiseWagersSkipped = 0;
    let noiseLegsSkipped = 0;

    for (let wi = 0; wi < wagers.length; wi += 1) {
      const wager = wagers[wi]!;
      const noisy = isTickerNoise(wager);
      if (noisy) {
        noiseWagersSkipped += 1;
        noiseLegsSkipped += wager.legs.length;
      }
      for (let li = 0; li < wager.legs.length; li += 1) {
        const leg = wager.legs[li]!;
        const entry = WagerClosingLineClv.evaluateLeg(
          wager,
          leg,
          wi,
          li,
          index,
          fixtureById,
          lineIndex,
          options,
        );
        counts[entry.status] += 1;
        entries.push(entry);
      }
    }

    const exactEntries = entries.filter((e) => e.status === "evaluated_exact");
    const movedEntries = entries.filter(
      (e) => e.status === "evaluated_line_moved",
    );

    const exactClvs: number[] = [];
    let exactStakeCents = 0;
    let exactWeightedClvSum = 0;
    let beatCloseCount = 0;
    let displayUncertaintySum = 0;
    let twoSidedCount = 0;
    let closingTickCount = 0;

    for (const e of exactEntries) {
      if (e.clvBps === null) continue;
      exactClvs.push(e.clvBps);
      exactStakeCents += e.stakeCents;
      exactWeightedClvSum += e.clvBps * e.stakeCents;
      if (e.beatClose === true) beatCloseCount += 1;
      if (e.displayUncertaintyBps !== null) {
        displayUncertaintySum += e.displayUncertaintyBps;
      }
      if (e.closeTwoSided) twoSidedCount += 1;
      if (e.snapshotSource === "is_closing") closingTickCount += 1;
    }

    let movedStakeCents = 0;
    let lineMoveAdvSum = 0;
    let lineMoveAdvCount = 0;
    let positiveLineMoveCount = 0;
    let keyCrossCount = 0;

    for (const e of movedEntries) {
      movedStakeCents += e.stakeCents;
      if (e.lineMoveAdvantage !== null) {
        lineMoveAdvSum += e.lineMoveAdvantage;
        lineMoveAdvCount += 1;
        if (e.lineMoveAdvantage > 0) positiveLineMoveCount += 1;
      }
      if (e.crossesKey) keyCrossCount += 1;
    }

    const evaluatedEntries = entries.filter(
      (e) =>
        e.status === "evaluated_exact" || e.status === "evaluated_line_moved",
    );

    const byMarketKind: Record<string, WagerClvBucketSummary> = {};
    for (const kind of ["MONEYLINE", "SPREAD", "TOTAL"] as const) {
      const subset = evaluatedEntries.filter((e) => e.marketKind === kind);
      if (subset.length > 0) {
        byMarketKind[kind] = summarizeBucket(subset);
      }
    }

    const entriesBySport = new Map<string, WagerLegClvEntry[]>();
    for (const entry of evaluatedEntries) {
      const bucket = entriesBySport.get(entry.sport);
      if (bucket === undefined) entriesBySport.set(entry.sport, [entry]);
      else bucket.push(entry);
    }
    const bySport: Record<string, WagerClvBucketSummary> = {};
    for (const [sport, subset] of [...entriesBySport.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      bySport[sport] = summarizeBucket(subset);
    }

    const slabEval = WagerClosingLineClv.populateClvSlab(entries, {
      includeMovedLines: false,
      ...(options.spikeBps === undefined ? {} : { spikeBps: options.spikeBps }),
    });

    const exactCount = exactClvs.length;
    const meanClvBps =
      exactCount > 0
        ? round4(exactClvs.reduce((acc, v) => acc + v, 0) / exactCount)
        : null;
    const medianClv = computeMedian(exactClvs);

    const report: WagerClvReport = {
      wagerCount: wagers.length,
      legCount: entries.length,
      noiseWagersSkipped,
      noiseLegsSkipped,
      countsByStatus: counts,
      exactLine: {
        count: exactCount,
        totalStakeCents: exactStakeCents,
        meanClvBps,
        medianClvBps: medianClv === null ? null : round4(medianClv),
        stakeWeightedClvBps:
          exactStakeCents > 0
            ? round4(exactWeightedClvSum / exactStakeCents)
            : null,
        beatCloseCount,
        beatCloseRate:
          exactCount > 0 ? round4(beatCloseCount / exactCount) : null,
        meanDisplayUncertaintyBps:
          exactCount > 0 ? round4(displayUncertaintySum / exactCount) : null,
        twoSidedCount,
        closingTickCount,
      },
      movedLine: {
        count: movedEntries.length,
        totalStakeCents: movedStakeCents,
        meanLineMoveAdvantage:
          lineMoveAdvCount > 0
            ? round4(lineMoveAdvSum / lineMoveAdvCount)
            : null,
        positiveLineMoveCount,
        keyCrossCount,
      },
      byMarketKind,
      bySport,
      slabSummary: {
        eligibleCount: slabEval.eligibleCount,
        kernel: slabEval.kernel,
      },
    };

    return { report, entries };
  }

  static evaluateWagers(
    wagers: readonly LiveWager[],
    fixtures: readonly BoardFixtureRef[],
    lineRows: readonly PpmR2LineTickRow[],
    options: WagerClvEvaluateOptions = {},
  ): WagerClvReport {
    return WagerClosingLineClv.evaluateWagersDetailed(
      wagers,
      fixtures,
      lineRows,
      options,
    ).report;
  }
}
