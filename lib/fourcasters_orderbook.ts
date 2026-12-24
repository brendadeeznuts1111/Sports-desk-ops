/**
 * @file lib/fourcasters_orderbook.ts
 * @description Live in-memory order-book state store for the 4casters Upgraded Price Feed.
 *
 * Semantics per https://docs.4casters.io/pages/streaming/upgraded-price-feed:
 * - snapshot-subscribed WITHOUT scope.resumeToken: complete snapshot -> replaces scope state.
 * - snapshot-subscribed WITH scope.resumeToken: delta resume snapshot -> merges into held state
 *   without removing existing games or sides.
 * - snapshot: server refresh -> replaces scope state.
 * - sideUpdate: priceLevels is the FULL list for that side (empty array = nothing open);
 *   enforces chronological ordering by ISO 8601 time per side.
 * - gameUpdate: replaces full rendered game + mainLines; enforces chronological ordering per game.
 * - matchedVolumeUpdate: updates total and per-market matched volume on a game.
 * - heartbeat: updates lastResumeToken and lastHeartbeatTime.
 */

import {
  FourcastersProtocol,
  type FourcastersGame,
  type FourcastersGameUpdatePayload,
  type FourcastersHeartbeatPayload,
  type FourcastersMainLines,
  type FourcastersMatchedVolumeUpdatePayload,
  type FourcastersOrderbookSide,
  type FourcastersPriceLevel,
  type FourcastersServerMessage,
  type FourcastersSideUpdatePayload,
  type FourcastersSnapshotPayload,
  type FourcastersSubscriptionScope,
  type FourcastersUnsubscribedPayload,
} from "./fourcasters_protocol.ts";

export interface FourcastersRestOrderbookOrder {
  readonly type?: string | undefined;
  readonly odds: number;
  readonly sumUntaken?: number | undefined;
  readonly bet?: number | undefined;
  readonly participantID?: string | undefined;
  readonly spread?: number | undefined;
  readonly total?: number | undefined;
  readonly OU?: "over" | "under" | undefined;
  readonly market?: string | undefined;
  readonly side?: "yes" | "no" | undefined;
}

export interface FourcastersRestOrderbookGame {
  readonly id: string;
  readonly parentGameID?: string | null | undefined;
  readonly league: string;
  readonly sport: string;
  readonly start?: string | undefined;
  readonly live: boolean;
  readonly ended: boolean;
  readonly participants: FourcastersGame["participants"];
  readonly liveDelayMs?: number | null | undefined;
  readonly awayMoneylines?:
    readonly FourcastersRestOrderbookOrder[] | undefined;
  readonly homeMoneylines?:
    readonly FourcastersRestOrderbookOrder[] | undefined;
  readonly awaySpreads?: readonly FourcastersRestOrderbookOrder[] | undefined;
  readonly homeSpreads?: readonly FourcastersRestOrderbookOrder[] | undefined;
  readonly over?: readonly FourcastersRestOrderbookOrder[] | undefined;
  readonly under?: readonly FourcastersRestOrderbookOrder[] | undefined;
  readonly awayMoneylines1x2?:
    readonly FourcastersRestOrderbookOrder[] | undefined;
  readonly homeMoneylines1x2?:
    readonly FourcastersRestOrderbookOrder[] | undefined;
  readonly draw1x2?: readonly FourcastersRestOrderbookOrder[] | undefined;
  readonly openInterest?: number | undefined;
  readonly matchedVolume?: number | undefined;
}

export interface FourcastersGameBook {
  readonly game: FourcastersGame;
  readonly mainLines: FourcastersMainLines;
  readonly updatedAt: string;
  readonly updatedAtMs: number;
}

export interface FourcastersSideBook {
  readonly key: string;
  readonly side: FourcastersOrderbookSide;
  readonly priceLevels: readonly FourcastersPriceLevel[];
  readonly updatedAt: string;
  readonly updatedAtMs: number;
}

export interface FourcastersGameMatchedVolume {
  readonly gameID: string;
  readonly rootGameID: string;
  readonly league: string;
  readonly sport: string;
  readonly matchedVolume: number;
  readonly rootGameMatchedVolumeIncludingChildren: number;
  readonly byMarketType: Readonly<Record<string, number>>;
}

export interface FourcastersOrderBookStats {
  readonly activeSubscriptions: number;
  readonly gamesCount: number;
  readonly sidesCount: number;
  readonly lastResumeToken: string | null;
  readonly lastEventTime: string | null;
  readonly lastHeartbeatTime: string | null;
  readonly appliedMessages: number;
  readonly droppedOutOfOrderCount: number;
}

export type FourcastersApplyOutcome =
  | {
      readonly applied: true;
      readonly kind: FourcastersServerMessage["type"];
      readonly incremental?: boolean;
    }
  | {
      readonly applied: false;
      readonly kind: FourcastersServerMessage["type"];
      readonly reason: string;
    };

export class FourcastersOrderBookStore {
  private readonly games = new Map<string, FourcastersGameBook>();
  private readonly sides = new Map<string, FourcastersSideBook>();
  private readonly gameSidesIndex = new Map<string, Set<string>>();
  private readonly matchedVolumes = new Map<
    string,
    FourcastersGameMatchedVolume
  >();
  private readonly activeScopes = new Map<
    string,
    FourcastersSubscriptionScope
  >();
  private readonly scopeGameIds = new Map<string, Set<string>>();

  private lastResumeToken: string | null = null;
  private lastEventTime: string | null = null;
  private lastEventTimeMs = 0;
  private lastHeartbeatTime: string | null = null;
  private appliedMessages = 0;
  private droppedOutOfOrderCount = 0;

  applyMessage(message: FourcastersServerMessage): FourcastersApplyOutcome {
    switch (message.type) {
      case "snapshot-subscribed":
        return this.applySnapshot(message.payload, "snapshot-subscribed");
      case "snapshot":
        return this.applySnapshot(message.payload, "snapshot");
      case "sideUpdate":
        return this.applySideUpdate(message.payload);
      case "gameUpdate":
        return this.applyGameUpdate(message.payload);
      case "matchedVolumeUpdate":
        return this.applyMatchedVolumeUpdate(message.payload);
      case "heartbeat":
        return this.applyHeartbeat(message.payload);
      case "unsubscribed":
        return this.applyUnsubscribed(message.payload);
      case "hello":
      case "subscribeFailed":
      case "error":
      case "notSubscribed":
      case "unknown":
        return { applied: true, kind: message.type };
    }
  }

  getLastResumeToken(): string | null {
    return this.lastResumeToken;
  }

  setLastResumeToken(token: string | null): void {
    this.lastResumeToken = token;
  }

  getActiveSubscriptions(): readonly FourcastersSubscriptionScope[] {
    return [...this.activeScopes.values()];
  }

  getGame(gameID: string): FourcastersGameBook | undefined {
    return this.games.get(gameID);
  }

  getGames(filter?: {
    readonly league?: string;
    readonly sport?: string;
    readonly liveOnly?: boolean;
  }): readonly FourcastersGameBook[] {
    const out: FourcastersGameBook[] = [];
    const leagueUpper = filter?.league?.toUpperCase();
    const sportLower = filter?.sport?.toLowerCase();
    for (const entry of this.games.values()) {
      if (leagueUpper && entry.game.league.toUpperCase() !== leagueUpper)
        continue;
      if (sportLower && entry.game.sport.toLowerCase() !== sportLower) continue;
      if (filter?.liveOnly && !entry.game.live) continue;
      out.push(entry);
    }
    return out;
  }

  getSide(side: FourcastersOrderbookSide): FourcastersSideBook | undefined {
    return this.sides.get(FourcastersProtocol.sideKey(side));
  }

  getSidesForGame(gameID: string): readonly FourcastersSideBook[] {
    const keys = this.gameSidesIndex.get(gameID);
    if (!keys) return [];
    const out: FourcastersSideBook[] = [];
    for (const key of keys) {
      const sideBook = this.sides.get(key);
      if (sideBook) out.push(sideBook);
    }
    return out;
  }

  getBestLevel(side: FourcastersOrderbookSide): FourcastersPriceLevel | null {
    const book = this.getSide(side);
    if (!book || book.priceLevels.length === 0) return null;
    return book.priceLevels[0] ?? null;
  }

  getMatchedVolume(gameID: string): FourcastersGameMatchedVolume | undefined {
    return this.matchedVolumes.get(gameID);
  }

  getStats(): FourcastersOrderBookStats {
    return {
      activeSubscriptions: this.activeScopes.size,
      gamesCount: this.games.size,
      sidesCount: this.sides.size,
      lastResumeToken: this.lastResumeToken,
      lastEventTime: this.lastEventTime,
      lastHeartbeatTime: this.lastHeartbeatTime,
      appliedMessages: this.appliedMessages,
      droppedOutOfOrderCount: this.droppedOutOfOrderCount,
    };
  }

  /**
   * Hydrate this store from REST GET /exchange/v2/getOrderbook games (flat per-market order
   * arrays). Resting orders are aggregated per side and odds into priceLevels (volume =
   * sum of sumUntaken, falling back to bet), sorted descending by odds, mirroring the
   * streaming priceLevels semantics. Each game's sides are fully replaced.
   */
  hydrateFromRestOrderbook(
    games: readonly FourcastersRestOrderbookGame[],
    observedAt: string = new Date().toISOString(),
  ): { readonly gamesLoaded: number; readonly sidesLoaded: number } {
    const observedAtMs =
      FourcastersProtocol.parseIsoTimestampMs(observedAt) ?? Date.now();
    let sidesLoaded = 0;
    for (const game of games) {
      const {
        awayMoneylines,
        homeMoneylines,
        awaySpreads,
        homeSpreads,
        over,
        under,
        awayMoneylines1x2,
        homeMoneylines1x2,
        draw1x2,
      } = game;
      const normalizedGame: FourcastersGame = {
        id: game.id,
        ...(game.parentGameID !== undefined
          ? { parentGameID: game.parentGameID }
          : {}),
        league: game.league,
        sport: game.sport,
        ...(game.start !== undefined ? { start: game.start } : {}),
        live: game.live,
        ended: game.ended,
        participants: game.participants,
        liveDelayMs:
          typeof game.liveDelayMs === "number" ? game.liveDelayMs : undefined,
      };
      this.games.set(game.id, {
        game: normalizedGame,
        mainLines: this.games.get(game.id)?.mainLines ?? {},
        updatedAt: observedAt,
        updatedAtMs: observedAtMs,
      });
      this.clearSidesForGame(game.id);

      const groups: ReadonlyArray<
        readonly [readonly FourcastersRestOrderbookOrder[] | undefined, string]
      > = [
        [awayMoneylines, "moneyline"],
        [homeMoneylines, "moneyline"],
        [awaySpreads, "spread"],
        [homeSpreads, "spread"],
        [over, "total"],
        [under, "total"],
        [awayMoneylines1x2, "moneyline1x2"],
        [homeMoneylines1x2, "moneyline1x2"],
        [draw1x2, "moneyline1x2"],
      ];
      const bySide = new Map<
        string,
        { side: FourcastersOrderbookSide; levels: Map<number, number> }
      >();
      for (const [orders, fallbackType] of groups) {
        for (const order of orders ?? []) {
          const type = order.type ?? fallbackType;
          const side: FourcastersOrderbookSide = {
            gameID: game.id,
            type,
            participantID:
              type === "moneyline1x2" ? "" : (order.participantID ?? ""),
            ...(order.OU !== undefined ? { OU: order.OU } : {}),
            ...(order.total !== undefined ? { total: order.total } : {}),
            ...(order.spread !== undefined ? { spread: order.spread } : {}),
            ...(order.market !== undefined ? { market: order.market } : {}),
            ...(order.side !== undefined ? { side: order.side } : {}),
          };
          const key = FourcastersProtocol.sideKey(side);
          let bucket = bySide.get(key);
          if (!bucket) {
            bucket = { side, levels: new Map() };
            bySide.set(key, bucket);
          }
          const volume = order.sumUntaken ?? order.bet ?? 0;
          if (!Number.isFinite(order.odds) || volume <= 0) continue;
          bucket.levels.set(
            order.odds,
            (bucket.levels.get(order.odds) ?? 0) + volume,
          );
        }
      }
      for (const [key, bucket] of bySide) {
        const levels: FourcastersPriceLevel[] = [...bucket.levels].map(
          ([odds, volume]) => ({ odds, volume }),
        );
        this.setSideBook(
          key,
          bucket.side,
          FourcastersProtocol.sortPriceLevelsDescending(levels),
          observedAt,
          observedAtMs,
        );
        sidesLoaded += 1;
      }

      const matchedVolume = game.matchedVolume;
      if (typeof matchedVolume === "number" && matchedVolume >= 0) {
        const existing = this.matchedVolumes.get(game.id);
        this.matchedVolumes.set(game.id, {
          gameID: game.id,
          rootGameID:
            typeof game.parentGameID === "string" ? game.parentGameID : game.id,
          league: game.league,
          sport: game.sport,
          matchedVolume,
          rootGameMatchedVolumeIncludingChildren:
            existing?.rootGameMatchedVolumeIncludingChildren ?? matchedVolume,
          byMarketType: existing?.byMarketType ?? {},
        });
      }
    }
    return { gamesLoaded: games.length, sidesLoaded };
  }

  clear(): void {
    this.games.clear();
    this.sides.clear();
    this.gameSidesIndex.clear();
    this.matchedVolumes.clear();
    this.activeScopes.clear();
    this.scopeGameIds.clear();
  }

  private applySnapshot(
    payload: FourcastersSnapshotPayload,
    kind: "snapshot-subscribed" | "snapshot",
  ): FourcastersApplyOutcome {
    const eventTimeMs = FourcastersProtocol.parseIsoTimestampMs(payload.time);
    if (eventTimeMs === null) {
      return { applied: false, kind, reason: `invalid_time:${payload.time}` };
    }

    const sKey = FourcastersProtocol.scopeKey(payload.scope);
    const isIncrementalResume =
      kind === "snapshot-subscribed" &&
      typeof payload.scope.resumeToken === "string" &&
      payload.scope.resumeToken.length > 0;

    this.activeScopes.set(sKey, payload.scope);

    if (!isIncrementalResume) {
      const previousGameIds = this.scopeGameIds.get(sKey);
      const nextGameIdSet = new Set<string>(
        payload.games.map((g) => g.game.id),
      );
      if (previousGameIds) {
        for (const oldGameId of previousGameIds) {
          if (
            !nextGameIdSet.has(oldGameId) &&
            !this.isGameOwnedByOtherScope(oldGameId, sKey)
          ) {
            this.removeGameAndSides(oldGameId);
          }
        }
      }
      // Replace existing sides for games present in this full snapshot so stale sides disappear.
      for (const gameId of nextGameIdSet) {
        this.clearSidesForGame(gameId);
      }
      this.scopeGameIds.set(sKey, nextGameIdSet);
    } else {
      let existing = this.scopeGameIds.get(sKey);
      if (!existing) {
        existing = new Set<string>();
        this.scopeGameIds.set(sKey, existing);
      }
      for (const g of payload.games) existing.add(g.game.id);
    }

    for (const entry of payload.games) {
      const existingGame = this.games.get(entry.game.id);
      if (
        isIncrementalResume &&
        existingGame &&
        eventTimeMs < existingGame.updatedAtMs
      ) {
        continue;
      }
      this.games.set(entry.game.id, {
        game: entry.game,
        mainLines: entry.mainLines,
        updatedAt: payload.time,
        updatedAtMs: eventTimeMs,
      });
    }

    for (const sideEntry of payload.sides) {
      const key = FourcastersProtocol.sideKey(sideEntry.side);
      const existingSide = this.sides.get(key);
      if (
        isIncrementalResume &&
        existingSide &&
        eventTimeMs < existingSide.updatedAtMs
      ) {
        continue;
      }
      this.setSideBook(
        key,
        sideEntry.side,
        FourcastersProtocol.sortPriceLevelsDescending(sideEntry.priceLevels),
        payload.time,
        eventTimeMs,
      );
    }

    this.advanceStreamCursor(payload.resumeToken, payload.time, eventTimeMs);
    this.appliedMessages += 1;
    return { applied: true, kind, incremental: isIncrementalResume };
  }

  private applySideUpdate(
    payload: FourcastersSideUpdatePayload,
  ): FourcastersApplyOutcome {
    const eventTimeMs = FourcastersProtocol.parseIsoTimestampMs(payload.time);
    if (eventTimeMs === null) {
      return {
        applied: false,
        kind: "sideUpdate",
        reason: `invalid_time:${payload.time}`,
      };
    }

    const key = FourcastersProtocol.sideKey(payload.side);
    const existing = this.sides.get(key);
    if (existing && eventTimeMs < existing.updatedAtMs) {
      this.droppedOutOfOrderCount += 1;
      return {
        applied: false,
        kind: "sideUpdate",
        reason: "out_of_order_time",
      };
    }

    this.setSideBook(
      key,
      payload.side,
      FourcastersProtocol.sortPriceLevelsDescending(payload.priceLevels),
      payload.time,
      eventTimeMs,
    );

    const gameBook = this.games.get(payload.side.gameID);
    if (gameBook && Object.keys(payload.mainLines).length > 0) {
      this.games.set(payload.side.gameID, {
        ...gameBook,
        mainLines: { ...gameBook.mainLines, ...payload.mainLines },
        updatedAt:
          eventTimeMs >= gameBook.updatedAtMs
            ? payload.time
            : gameBook.updatedAt,
        updatedAtMs: Math.max(gameBook.updatedAtMs, eventTimeMs),
      });
    }

    this.advanceStreamCursor(payload.resumeToken, payload.time, eventTimeMs);
    this.appliedMessages += 1;
    return { applied: true, kind: "sideUpdate" };
  }

  private applyGameUpdate(
    payload: FourcastersGameUpdatePayload,
  ): FourcastersApplyOutcome {
    const eventTimeMs = FourcastersProtocol.parseIsoTimestampMs(payload.time);
    if (eventTimeMs === null) {
      return {
        applied: false,
        kind: "gameUpdate",
        reason: `invalid_time:${payload.time}`,
      };
    }

    const existing = this.games.get(payload.game.id);
    if (existing && eventTimeMs < existing.updatedAtMs) {
      this.droppedOutOfOrderCount += 1;
      return {
        applied: false,
        kind: "gameUpdate",
        reason: "out_of_order_time",
      };
    }

    this.games.set(payload.game.id, {
      game: payload.game,
      mainLines: payload.mainLines,
      updatedAt: payload.time,
      updatedAtMs: eventTimeMs,
    });

    this.advanceStreamCursor(payload.resumeToken, payload.time, eventTimeMs);
    this.appliedMessages += 1;
    return { applied: true, kind: "gameUpdate" };
  }

  private applyMatchedVolumeUpdate(
    payload: FourcastersMatchedVolumeUpdatePayload,
  ): FourcastersApplyOutcome {
    const existing = this.matchedVolumes.get(payload.gameID);
    const byMarketType: Record<string, number> = {
      ...existing?.byMarketType,
    };
    if (payload.market && payload.marketMatchedVolume !== undefined) {
      byMarketType[payload.market.type] = payload.marketMatchedVolume;
    }
    this.matchedVolumes.set(payload.gameID, {
      gameID: payload.gameID,
      rootGameID: payload.rootGameID,
      league: payload.league,
      sport: payload.sport,
      matchedVolume: payload.matchedVolume,
      rootGameMatchedVolumeIncludingChildren:
        payload.rootGameMatchedVolumeIncludingChildren,
      byMarketType,
    });
    this.appliedMessages += 1;
    return { applied: true, kind: "matchedVolumeUpdate" };
  }

  private applyHeartbeat(
    payload: FourcastersHeartbeatPayload,
  ): FourcastersApplyOutcome {
    const eventTimeMs = FourcastersProtocol.parseIsoTimestampMs(payload.time);
    if (eventTimeMs === null) {
      return {
        applied: false,
        kind: "heartbeat",
        reason: `invalid_time:${payload.time}`,
      };
    }
    this.lastHeartbeatTime = payload.time;
    this.advanceStreamCursor(payload.resumeToken, payload.time, eventTimeMs);
    this.appliedMessages += 1;
    return { applied: true, kind: "heartbeat" };
  }

  private applyUnsubscribed(
    payload: FourcastersUnsubscribedPayload,
  ): FourcastersApplyOutcome {
    const sKey = FourcastersProtocol.scopeKey(payload.scope);
    this.activeScopes.delete(sKey);
    const removedGames = this.scopeGameIds.get(sKey);
    this.scopeGameIds.delete(sKey);
    if (removedGames) {
      for (const gameId of removedGames) {
        if (!this.isGameOwnedByOtherScope(gameId, sKey)) {
          this.removeGameAndSides(gameId);
        }
      }
    }
    const eventTimeMs = FourcastersProtocol.parseIsoTimestampMs(payload.time);
    if (eventTimeMs !== null) {
      this.advanceStreamCursor(payload.resumeToken, payload.time, eventTimeMs);
    } else {
      this.lastResumeToken = payload.resumeToken;
    }
    this.appliedMessages += 1;
    return { applied: true, kind: "unsubscribed" };
  }

  private setSideBook(
    key: string,
    side: FourcastersOrderbookSide,
    priceLevels: readonly FourcastersPriceLevel[],
    updatedAt: string,
    updatedAtMs: number,
  ): void {
    this.sides.set(key, { key, side, priceLevels, updatedAt, updatedAtMs });
    let index = this.gameSidesIndex.get(side.gameID);
    if (!index) {
      index = new Set<string>();
      this.gameSidesIndex.set(side.gameID, index);
    }
    index.add(key);
  }

  private clearSidesForGame(gameID: string): void {
    const keys = this.gameSidesIndex.get(gameID);
    if (!keys) return;
    for (const key of keys) {
      this.sides.delete(key);
    }
    keys.clear();
  }

  private removeGameAndSides(gameID: string): void {
    this.clearSidesForGame(gameID);
    this.gameSidesIndex.delete(gameID);
    this.games.delete(gameID);
    this.matchedVolumes.delete(gameID);
  }

  private isGameOwnedByOtherScope(
    gameID: string,
    excludeScopeKey: string,
  ): boolean {
    for (const [scopeKey, gameIds] of this.scopeGameIds.entries()) {
      if (scopeKey === excludeScopeKey) continue;
      if (gameIds.has(gameID)) return true;
    }
    return false;
  }

  private advanceStreamCursor(
    resumeToken: string,
    time: string,
    timeMs: number,
  ): void {
    if (timeMs >= this.lastEventTimeMs) {
      this.lastEventTimeMs = timeMs;
      this.lastEventTime = time;
      this.lastResumeToken = resumeToken;
    }
  }
}
