/**
 * @file lib/fourcasters_desk_feed.ts
 * @description Read-only 4casters price-feed join for pricing desk flows (execution plan).
 *
 * Env-gated: when neither FOURCASTERS_API_KEY nor FOURCASTERS_TOKEN is set, no request is made
 * and the caller gets null, so existing desk behavior is unchanged. When enabled, it bootstraps
 * FourcastersOrderBookStore from REST GET /exchange/v2/getOrderbook (one read per league present
 * in the selected signals) and joins the signals with FourcastersPricingJoin. Never places,
 * edits, or cancels orders, and never logs credentials.
 */

import { FourcastersOrderBookStore } from "./fourcasters_orderbook.ts";
import {
  FourcastersPricingJoin,
  type FourcastersJoinConfig,
  type FourcastersJoinedSignal,
} from "./fourcasters_pricing_join.ts";
import { FourcastersProtocol } from "./fourcasters_protocol.ts";
import { FourcastersRestClient } from "./fourcasters_rest_client.ts";
import type { WatchlistSignal } from "./watchlist_signal_engine.ts";

export interface FourcastersDeskJoin {
  readonly enabled: true;
  readonly source: "rest_orderbook";
  readonly traceId: string;
  readonly leaguesRequested: readonly string[];
  readonly degraded: readonly string[];
  readonly gamesLoaded: number;
  readonly sidesLoaded: number;
  readonly matchedCount: number;
  readonly actionableCount: number;
  readonly verdictCounts: Readonly<Record<string, number>>;
  readonly joined: readonly FourcastersJoinedSignal[];
}

export interface FourcastersDeskJoinOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
  readonly config?: Partial<FourcastersJoinConfig>;
  readonly traceId?: string;
}

export class FourcastersDeskFeed {
  /** True only when a 4casters credential is configured. */
  static isEnabled(
    env: Readonly<Record<string, string | undefined>> = Bun.env,
  ): boolean {
    return FourcastersProtocol.resolveAuthToken(env) !== null;
  }

  /** Distinct REST league codes needed for the given signals, sorted for determinism. */
  static leaguesForSignals(
    signals: readonly WatchlistSignal[],
  ): readonly string[] {
    const leagues = new Set<string>();
    for (const signal of signals) {
      const code = FourcastersPricingJoin.fourcastersLeagueCodes(
        signal.league,
      )[0];
      if (code !== undefined) leagues.add(code);
    }
    return [...leagues].sort();
  }

  /**
   * Returns null when 4casters is not configured (no credential), otherwise the join result.
   * REST failures degrade explicitly in the result instead of throwing.
   */
  static async joinSignals(
    signals: readonly WatchlistSignal[],
    options: FourcastersDeskJoinOptions = {},
  ): Promise<FourcastersDeskJoin | null> {
    const env = options.env ?? Bun.env;
    if (!FourcastersDeskFeed.isEnabled(env)) return null;

    const rest = new FourcastersRestClient({
      env,
      ...(options.fetchImpl === undefined
        ? {}
        : { fetchImpl: options.fetchImpl }),
      ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
    });
    const store = new FourcastersOrderBookStore();
    const leagues = FourcastersDeskFeed.leaguesForSignals(signals);
    const degraded: string[] = [];
    let gamesLoaded = 0;
    let sidesLoaded = 0;
    const observedAt = new Date(options.nowMs ?? Date.now()).toISOString();

    const results = await Promise.all(
      leagues.map((league) =>
        rest
          .getOrderbook({ league })
          .then((result) => ({ league, result }) as const),
      ),
    );
    for (const { league, result } of results) {
      if (!result.ok) {
        degraded.push(league + ":" + result.reason);
        continue;
      }
      const loaded = store.hydrateFromRestOrderbook(result.data, observedAt);
      gamesLoaded += loaded.gamesLoaded;
      sidesLoaded += loaded.sidesLoaded;
    }

    const batch = FourcastersPricingJoin.joinSignals(signals, store, {
      ...(options.config === undefined ? {} : { config: options.config }),
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    });
    const verdictCounts: Record<string, number> = {};
    for (const row of batch.joined) {
      verdictCounts[row.verdict] = (verdictCounts[row.verdict] ?? 0) + 1;
    }

    return {
      enabled: true,
      source: "rest_orderbook",
      traceId: rest.traceId,
      leaguesRequested: leagues,
      degraded,
      gamesLoaded,
      sidesLoaded,
      matchedCount: batch.matchedCount,
      actionableCount: batch.actionableCount,
      verdictCounts,
      joined: batch.joined,
    };
  }
}
