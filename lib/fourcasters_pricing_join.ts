/**
 * @file lib/fourcasters_pricing_join.ts
 * @description Join SportsDesk WatchlistSignals to live 4casters order books maintained by
 * FourcastersOrderBookStore.
 *
 * Follows the same read-only, Signal Honesty verdict precedence as lib/kalshi_signal_join.ts:
 *   fixture_only -> no_market -> no_fair_price -> stale -> thin_liquidity -> no_edge -> actionable
 *
 * Uses getUnifiedTeamRegistry() + unifiedTeamCodesMatch() for canonical franchise resolution.
 */

import {
  FourcastersProtocol,
  type FourcastersParticipant,
  type FourcastersPriceLevel,
} from "./fourcasters_protocol.ts";
import type {
  FourcastersGameBook,
  FourcastersOrderBookStore,
  FourcastersSideBook,
} from "./fourcasters_orderbook.ts";
import type { SignalVerdict } from "./kalshi_signal_join.ts";
import { unifiedTeamCodesMatch } from "./unified_team_registry.ts";
import type { League, WatchlistSignal } from "./watchlist_signal_engine.ts";

export interface FourcastersJoinConfig {
  readonly minEdgeBps: number;
  readonly minAvailableVolumeUsd: number;
  readonly referenceNotionalUsd: number;
  readonly maxBookAgeSeconds: number;
}

export const DEFAULT_FOURCASTERS_JOIN_CONFIG: FourcastersJoinConfig = {
  minEdgeBps: 150,
  minAvailableVolumeUsd: 100,
  referenceNotionalUsd: 250,
  maxBookAgeSeconds: 120,
};

export interface FourcastersExecutableQuote {
  readonly bestOdds: number;
  readonly bestImpliedProb: number;
  readonly vwapImpliedProb: number;
  readonly totalAvailableVolumeUsd: number;
  readonly fillableVolumeUsd: number;
  readonly levelsUsed: number;
}

export interface FourcastersJoinedSignal {
  readonly signalId: string;
  readonly verdict: SignalVerdict;
  readonly reason: string;
  readonly gameID: string | null;
  readonly league: string | null;
  readonly marketType: string | null;
  readonly sideKey: string | null;
  readonly live: boolean;
  readonly liveDelayMs: number | null;
  readonly matchedVolumeUsd: number | null;
  readonly quote: FourcastersExecutableQuote | null;
  readonly edgeBps: number | null;
  readonly bookAgeSeconds: number | null;
}

export interface FourcastersJoinBatchResult {
  readonly joined: readonly FourcastersJoinedSignal[];
  readonly matchedCount: number;
  readonly actionableCount: number;
}

const LEAGUE_TO_FOURCASTERS_CODES: Readonly<Record<League, readonly string[]>> =
  {
    NBA: ["NBA", "NBA-LIVE"],
    NFL: ["NFL", "NFL-LIVE"],
    CFB: ["NCAAF", "NCAAF-LIVE"],
    EPL: ["PREMIER-LEAGUE", "EPL"],
    NHL: ["NHL", "NHL-LIVE"],
    MLB: ["MLB", "MLB-LIVE"],
    UNKNOWN: [],
  };

export class FourcastersPricingJoin {
  static fourcastersLeagueCodes(league: League): readonly string[] {
    return LEAGUE_TO_FOURCASTERS_CODES[league];
  }

  static walkPriceLevels(
    priceLevels: readonly FourcastersPriceLevel[],
    referenceNotionalUsd: number,
  ): FourcastersExecutableQuote | null {
    if (priceLevels.length === 0) return null;
    // Skip invalid levels (zero/invalid odds, non-positive volume) instead of letting a bad
    // top-of-book level wipe the whole side quote.
    const sorted = FourcastersProtocol.sortPriceLevelsDescending(
      priceLevels,
    ).filter(
      (level) =>
        level.volume > 0 &&
        FourcastersProtocol.americanOddsToImpliedProbability(level.odds) !==
          null,
    );
    const best = sorted[0];
    if (!best) return null;
    const bestImpliedProb =
      FourcastersProtocol.americanOddsToImpliedProbability(best.odds);
    if (bestImpliedProb === null) return null;

    let totalAvailableVolumeUsd = 0;
    let remaining = Math.max(0, referenceNotionalUsd);
    let weightedProbSum = 0;
    let fillableVolumeUsd = 0;
    let levelsUsed = 0;

    for (const level of sorted) {
      const prob = FourcastersProtocol.americanOddsToImpliedProbability(
        level.odds,
      );
      if (prob === null || level.volume <= 0) continue;
      totalAvailableVolumeUsd += level.volume;
      if (remaining > 0) {
        const take = Math.min(remaining, level.volume);
        weightedProbSum += take * prob;
        fillableVolumeUsd += take;
        remaining -= take;
        levelsUsed += 1;
      }
    }

    if (totalAvailableVolumeUsd <= 0) return null;
    const vwapImpliedProb =
      fillableVolumeUsd > 0
        ? weightedProbSum / fillableVolumeUsd
        : bestImpliedProb;

    return {
      bestOdds: best.odds,
      bestImpliedProb,
      vwapImpliedProb,
      totalAvailableVolumeUsd,
      fillableVolumeUsd,
      levelsUsed,
    };
  }

  static joinSignal(
    signal: WatchlistSignal,
    store: FourcastersOrderBookStore,
    options: {
      readonly config?: Partial<FourcastersJoinConfig> | undefined;
      readonly nowMs?: number | undefined;
      readonly fairProbability?: number | null | undefined;
    } = {},
  ): FourcastersJoinedSignal {
    const config: FourcastersJoinConfig = {
      ...DEFAULT_FOURCASTERS_JOIN_CONFIG,
      ...options.config,
    };
    const nowMs = options.nowMs ?? Date.now();
    const gameBook = FourcastersPricingJoin.findMatchingGame(
      signal,
      store,
      nowMs,
    );

    if (!gameBook) {
      const verdict: SignalVerdict = signal.provenance.fixture
        ? "fixture_only"
        : "no_market";
      return {
        signalId: signal.id,
        verdict,
        reason: signal.provenance.fixture
          ? "fixture_signal_no_live_4casters_game"
          : "no_matching_4casters_game",
        gameID: null,
        league: null,
        marketType: null,
        sideKey: null,
        live: false,
        liveDelayMs: null,
        matchedVolumeUsd: null,
        quote: null,
        edgeBps: null,
        bookAgeSeconds: null,
      };
    }

    const sideBook = FourcastersPricingJoin.findMatchingSide(
      signal,
      gameBook,
      store,
    );
    const matchedVol =
      store.getMatchedVolume(gameBook.game.id)?.matchedVolume ?? null;

    if (!sideBook) {
      const verdict: SignalVerdict = signal.provenance.fixture
        ? "fixture_only"
        : "no_market";
      return {
        signalId: signal.id,
        verdict,
        reason: signal.provenance.fixture
          ? "fixture_signal_no_matching_4casters_side"
          : "no_matching_4casters_side",
        gameID: gameBook.game.id,
        league: gameBook.game.league,
        marketType: null,
        sideKey: null,
        live: gameBook.game.live,
        liveDelayMs: gameBook.game.liveDelayMs ?? null,
        matchedVolumeUsd: matchedVol,
        quote: null,
        edgeBps: null,
        bookAgeSeconds: null,
      };
    }

    const quote = FourcastersPricingJoin.walkPriceLevels(
      sideBook.priceLevels,
      config.referenceNotionalUsd,
    );
    const bookAgeSeconds = Math.max(0, (nowMs - sideBook.updatedAtMs) / 1000);
    const fairProb =
      options.fairProbability !== undefined
        ? options.fairProbability
        : signal.fairProb;
    const edgeBps =
      quote && fairProb !== null
        ? Math.round((fairProb - quote.vwapImpliedProb) * 10_000)
        : null;

    // Signal Honesty verdict precedence:
    // fixture_only -> no_market -> no_fair_price -> stale -> thin_liquidity -> no_edge -> actionable
    let verdict: SignalVerdict;
    let reason: string;

    if (signal.provenance.fixture) {
      verdict = "fixture_only";
      reason = "fixture_provenance_capped";
    } else if (fairProb === null) {
      verdict = "no_fair_price";
      reason = "missing_fair_probability";
    } else if (
      signal.provenance.stale ||
      bookAgeSeconds > config.maxBookAgeSeconds
    ) {
      verdict = "stale";
      reason = signal.provenance.stale
        ? "stale_signal_provenance"
        : `stale_4casters_book_${Math.round(bookAgeSeconds)}s`;
    } else if (!quote) {
      verdict = "thin_liquidity";
      reason = "empty_4casters_side_book";
    } else if (quote.totalAvailableVolumeUsd < config.minAvailableVolumeUsd) {
      verdict = "thin_liquidity";
      reason = `available_volume_${quote.totalAvailableVolumeUsd.toFixed(2)}_below_min`;
    } else if (edgeBps === null || edgeBps < config.minEdgeBps) {
      verdict = "no_edge";
      reason = `edge_${edgeBps ?? 0}bps_below_${config.minEdgeBps}bps`;
    } else {
      verdict = "actionable";
      reason = `edge_${edgeBps}bps_at_${quote.bestOdds}`;
    }

    return {
      signalId: signal.id,
      verdict,
      reason,
      gameID: gameBook.game.id,
      league: gameBook.game.league,
      marketType: sideBook.side.type,
      sideKey: sideBook.key,
      live: gameBook.game.live,
      liveDelayMs: gameBook.game.liveDelayMs ?? null,
      matchedVolumeUsd: matchedVol,
      quote,
      edgeBps,
      bookAgeSeconds,
    };
  }

  static joinSignals(
    signals: readonly WatchlistSignal[],
    store: FourcastersOrderBookStore,
    options: {
      readonly config?: Partial<FourcastersJoinConfig>;
      readonly nowMs?: number;
      readonly fairProbabilities?: ReadonlyMap<string, number>;
    } = {},
  ): FourcastersJoinBatchResult {
    const joined: FourcastersJoinedSignal[] = [];
    let matchedCount = 0;
    let actionableCount = 0;

    for (const signal of signals) {
      const row = FourcastersPricingJoin.joinSignal(signal, store, {
        config: options.config,
        nowMs: options.nowMs,
        fairProbability:
          options.fairProbabilities?.get(signal.id) ?? signal.fairProb,
      });
      joined.push(row);
      if (row.gameID !== null && row.sideKey !== null) matchedCount += 1;
      if (row.verdict === "actionable") actionableCount += 1;
    }

    return { joined, matchedCount, actionableCount };
  }

  /**
   * Match a signal to a 4casters game. When several games share the same teams (back-to-backs,
   * series, doubleheaders) prefer an in-play game, then the scheduled start nearest to nowMs,
   * then the lowest game id, so the choice is deterministic rather than store order.
   */
  private static findMatchingGame(
    signal: WatchlistSignal,
    store: FourcastersOrderBookStore,
    nowMs: number,
  ): FourcastersGameBook | null {
    const leagueCodes = new Set(
      FourcastersPricingJoin.fourcastersLeagueCodes(signal.league).map((c) =>
        c.toUpperCase(),
      ),
    );
    if (leagueCodes.size === 0 || signal.teams.length === 0) return null;

    const candidates = store
      .getGames()
      .filter(
        (g) => leagueCodes.has(g.game.league.toUpperCase()) && !g.game.ended,
      );

    const matches: FourcastersGameBook[] = [];
    for (const gameBook of candidates) {
      const participants = gameBook.game.participants;
      if (participants.length < 2) continue;
      const allTeamsMatch = signal.teams.every((teamToken) =>
        participants.some((p) =>
          FourcastersPricingJoin.participantMatchesToken(
            p,
            teamToken,
            signal.league,
          ),
        ),
      );
      if (allTeamsMatch) matches.push(gameBook);
    }
    if (matches.length <= 1) return matches[0] ?? null;

    const startDistance = (g: FourcastersGameBook): number => {
      const startMs =
        typeof g.game.start === "string"
          ? FourcastersProtocol.parseIsoTimestampMs(g.game.start)
          : null;
      return startMs === null
        ? Number.POSITIVE_INFINITY
        : Math.abs(startMs - nowMs);
    };
    matches.sort((a, b) => {
      if (a.game.live !== b.game.live) return a.game.live ? -1 : 1;
      const da = startDistance(a);
      const db = startDistance(b);
      if (da !== db) return da < db ? -1 : 1;
      return a.game.id < b.game.id ? -1 : a.game.id > b.game.id ? 1 : 0;
    });
    return matches[0] ?? null;
  }

  private static findMatchingSide(
    signal: WatchlistSignal,
    gameBook: FourcastersGameBook,
    store: FourcastersOrderBookStore,
  ): FourcastersSideBook | null {
    const sides = store.getSidesForGame(gameBook.game.id);
    if (sides.length === 0) return null;

    const kind = signal.marketKind.toLowerCase();

    if (kind === "total") {
      if (!signal.overUnder || signal.line === null) return null;
      return (
        sides.find(
          (s) =>
            s.side.type === "total" &&
            s.side.OU === signal.overUnder &&
            s.side.total !== undefined &&
            Math.abs(s.side.total - signal.line!) < 1e-6,
        ) ?? null
      );
    }

    const targetParticipant = signal.sideTeam
      ? gameBook.game.participants.find((p) =>
          FourcastersPricingJoin.participantMatchesToken(
            p,
            signal.sideTeam!,
            signal.league,
          ),
        )
      : undefined;

    if (kind === "spread") {
      if (!targetParticipant || signal.line === null) return null;
      return (
        sides.find(
          (s) =>
            s.side.type === "spread" &&
            s.side.participantID === targetParticipant.id &&
            s.side.spread !== undefined &&
            Math.abs(s.side.spread - signal.line!) < 1e-6,
        ) ?? null
      );
    }

    if (kind === "moneyline") {
      if (!targetParticipant) return null;
      return (
        sides.find(
          (s) =>
            (s.side.type === "moneyline" &&
              s.side.participantID === targetParticipant.id) ||
            (s.side.type === "moneyline1x2" &&
              s.side.market === targetParticipant.id &&
              s.side.side === "yes"),
        ) ?? null
      );
    }

    return null;
  }

  private static participantMatchesToken(
    participant: FourcastersParticipant,
    token: string,
    league: League,
  ): boolean {
    const normalizedToken = token.trim().toLowerCase();
    if (normalizedToken.length === 0) return false;
    if (
      participant.shortName.toLowerCase() === normalizedToken ||
      participant.longName.toLowerCase() === normalizedToken
    ) {
      return true;
    }
    return (
      unifiedTeamCodesMatch(league, participant.shortName, token) ||
      unifiedTeamCodesMatch(league, participant.longName, token)
    );
  }
}
