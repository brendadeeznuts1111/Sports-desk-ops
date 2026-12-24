import { describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  FOURCASTERS_CLOSE_CODE_SLOW_CONSUMER,
  FOURCASTERS_CLOSE_CODE_SUBSCRIPTION_LIMIT_OR_LOST,
  FOURCASTERS_MAX_SUBSCRIPTIONS,
  FOURCASTERS_MAX_URL_SUBSCRIPTIONS,
  FourcastersProtocol,
  type FourcastersGame,
  type FourcastersOrderbookSide,
} from "../lib/fourcasters_protocol.ts";
import { FourcastersOrderBookStore } from "../lib/fourcasters_orderbook.ts";
import { FourcastersRestClient } from "../lib/fourcasters_rest_client.ts";
import {
  DEFAULT_RECONNECT_CONFIG,
  FileResumeTokenStore,
  FourcastersStreamClient,
  MemoryResumeTokenStore,
  type FourcastersSocketLike,
  type FourcastersStreamLogEntry,
} from "../lib/fourcasters_stream_client.ts";
import { FourcastersPricingJoin } from "../lib/fourcasters_pricing_join.ts";
import type { WatchlistSignal } from "../lib/watchlist_signal_engine.ts";

const SAMPLE_GAME_ID = "625ecb5f269b7ff13619ca7c";
const SAMPLE_AWAY_ID = "607349dc22a237cf46b021fb";
const SAMPLE_HOME_ID = "60747bcde3b0844e56d2e7e8";
const SOCCER_GAME_ID = "685e21aa0be1b7d5a3f9c4d2";
const SOCCER_HOME_ID = "685e21aa0be1b7d5a3f9c4d3";
const SOCCER_AWAY_ID = "685e21aa0be1b7d5a3f9c4d4";

function makeNbaGame(
  overrides: Partial<FourcastersGame> = {},
): FourcastersGame {
  return {
    id: SAMPLE_GAME_ID,
    parentGameID: null,
    league: "NBA",
    sport: "basketball",
    start: "2026-12-25T01:00:00.000Z",
    live: false,
    ended: false,
    periodName: "Full Time",
    isSpecials: false,
    participants: [
      {
        id: SAMPLE_AWAY_ID,
        longName: "Dallas Mavericks",
        shortName: "DAL",
        homeAway: "away",
        rotationNumber: "571",
      },
      {
        id: SAMPLE_HOME_ID,
        longName: "Utah Jazz",
        shortName: "UTA",
        homeAway: "home",
        rotationNumber: "572",
      },
    ],
    ...overrides,
  };
}

class FakeWebSocket implements FourcastersSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  closedWith: {
    code?: number | undefined;
    reason?: string | undefined;
  } | null = null;
  private readonly openHandlers: Array<() => void> = [];
  private readonly messageHandlers: Array<
    (e: { readonly data: unknown }) => void
  > = [];
  private readonly closeHandlers: Array<
    (e: { readonly code: number; readonly reason: string }) => void
  > = [];
  private readonly errorHandlers: Array<
    (e: { readonly message?: string; readonly error?: unknown }) => void
  > = [];

  constructor(
    readonly url: string,
    readonly headers: Readonly<Record<string, string>>,
  ) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  addEventListener(
    type: "close",
    listener: (event: {
      readonly code: number;
      readonly reason: string;
    }) => void,
  ): void;
  addEventListener(
    type: "error",
    listener: (event: {
      readonly message?: string;
      readonly error?: unknown;
    }) => void,
  ): void;
  addEventListener(type: string, listener: (...args: never[]) => void): void {
    if (type === "open") this.openHandlers.push(listener as () => void);
    else if (type === "message")
      this.messageHandlers.push(
        listener as (e: { readonly data: unknown }) => void,
      );
    else if (type === "close")
      this.closeHandlers.push(
        listener as (e: {
          readonly code: number;
          readonly reason: string;
        }) => void,
      );
    else if (type === "error")
      this.errorHandlers.push(
        listener as (e: {
          readonly message?: string;
          readonly error?: unknown;
        }) => void,
      );
  }

  triggerOpen(): void {
    this.readyState = 1;
    for (const h of this.openHandlers) h();
  }

  triggerMessage(payload: unknown): void {
    const data =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const h of this.messageHandlers) h({ data });
  }

  triggerClose(code: number, reason = ""): void {
    this.readyState = 3;
    for (const h of this.closeHandlers) h({ code, reason });
  }
}

describe("FourcastersProtocol", () => {
  test("resolves auth token from env and redacts secrets safely", () => {
    expect(
      FourcastersProtocol.resolveAuthToken({
        FOURCASTERS_API_KEY: "4ck_TestKeyId_secretPartNotLogged",
        FOURCASTERS_TOKEN: "fallback-token",
      }),
    ).toBe("4ck_TestKeyId_secretPartNotLogged");
    expect(
      FourcastersProtocol.resolveAuthToken({
        FOURCASTERS_TOKEN: "login-token-only",
      }),
    ).toBe("login-token-only");
    expect(FourcastersProtocol.resolveAuthToken({})).toBeNull();

    expect(
      FourcastersProtocol.redactToken("4ck_TestKeyId_secretPartNotLogged"),
    ).toBe("4ck_TestKeyId_[REDACTED]");
    expect(FourcastersProtocol.redactToken("plain-login-token")).toBe(
      "[REDACTED]",
    );
    expect(FourcastersProtocol.redactToken(null)).toBe("[MISSING]");
  });

  test("encodes single-scope and list subscribe/unsubscribe commands and enforces validation", () => {
    expect(
      FourcastersProtocol.encodeSubscribe({ scope: "league", league: "NBA" }),
    ).toBe(
      JSON.stringify([
        "priceFeedSubscribe",
        { scope: "league", league: "NBA" },
      ]),
    );

    expect(
      FourcastersProtocol.encodeSubscribe({
        leagueIDs: ["NBA", "MLB"],
        replace: true,
        resumeToken: "tok-1",
      }),
    ).toBe(
      JSON.stringify([
        "priceFeedSubscribe",
        { leagueIDs: ["NBA", "MLB"], replace: true, resumeToken: "tok-1" },
      ]),
    );

    expect(() =>
      FourcastersProtocol.encodeSubscribe({
        scope: "game",
        gameID: "not-a-valid-objectid",
      }),
    ).toThrow(TypeError);

    expect(() =>
      FourcastersProtocol.encodeSubscribe({
        scope: "league",
        league: "NBA",
        leagueIDs: ["MLB"],
      } as unknown as Parameters<
        typeof FourcastersProtocol.encodeSubscribe
      >[0]),
    ).toThrow(TypeError);

    expect(() =>
      FourcastersProtocol.encodeUnsubscribe({
        leagueIDs: ["MLB"],
        replace: true,
      } as unknown as Parameters<
        typeof FourcastersProtocol.encodeUnsubscribe
      >[0]),
    ).toThrow(TypeError);

    expect(() =>
      FourcastersProtocol.encodeSubscribe({
        scope: "league",
        league: "A".repeat(2100),
      }),
    ).toThrow(RangeError);
  });

  test("builds stream URL with subscribe query params and enforces 100-param limit", () => {
    const url = FourcastersProtocol.buildStreamUrl(
      "wss://streaming-api.4casters.io/",
      [
        { scope: "league", league: "nba" },
        { scope: "game", gameID: SAMPLE_GAME_ID },
      ],
      "826B1E765C0000000200000000",
    );
    expect(url).toContain("subscribe=league%3ANBA");
    expect(url).toContain(`subscribe=game%3A${SAMPLE_GAME_ID}`);
    expect(url).toContain("resumeToken=826B1E765C0000000200000000");

    const tooMany = Array.from(
      { length: FOURCASTERS_MAX_URL_SUBSCRIPTIONS + 1 },
      (_, i) => ({ scope: "league" as const, league: `L${i}` }),
    );
    expect(() =>
      FourcastersProtocol.buildStreamUrl(
        "wss://streaming-api.4casters.io/",
        tooMany,
      ),
    ).toThrow(RangeError);
  });

  test("parses all documented server frames and ignores unknown message types", () => {
    const hello = FourcastersProtocol.parseServerFrame(
      JSON.stringify(["hello", { connectionId: "conn-123" }]),
    );
    expect(hello.ok && hello.message.type === "hello").toBe(true);

    const unknown = FourcastersProtocol.parseServerFrame(
      JSON.stringify(["futureEventType", { foo: "bar" }]),
    );
    expect(unknown.ok).toBe(true);
    if (unknown.ok) {
      expect(unknown.message.type).toBe("unknown");
    }

    const badJson = FourcastersProtocol.parseServerFrame("{not-json");
    expect(badJson.ok).toBe(false);

    const nonTuple = FourcastersProtocol.parseServerFrame(
      JSON.stringify({ type: "subscribe" }),
    );
    expect(nonTuple.ok).toBe(false);

    const oddsPos = FourcastersProtocol.americanOddsToImpliedProbability(120);
    const oddsNeg = FourcastersProtocol.americanOddsToImpliedProbability(-145);
    expect(oddsPos).toBeCloseTo(100 / 220, 6);
    expect(oddsNeg).toBeCloseTo(145 / 245, 6);
    expect(FourcastersProtocol.americanOddsToImpliedProbability(0)).toBeNull();
  });
});

describe("FourcastersOrderBookStore", () => {
  test("applies full snapshot, sideUpdate, moneyline1x2, gameUpdate, matchedVolumeUpdate, heartbeat, and enforces chronological order", () => {
    const store = new FourcastersOrderBookStore();

    const snapFrame = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "snapshot-subscribed",
        {
          resumeToken: "tok-001",
          time: "2026-12-24T12:00:00.000000Z",
          scope: { scope: "league", league: "NBA" },
          games: [
            {
              game: makeNbaGame(),
              mainLines: {
                mainHomeSpread: -6.5,
                mainAwaySpread: 6.5,
                mainTotal: 209.5,
              },
            },
          ],
          sides: [
            {
              side: {
                gameID: SAMPLE_GAME_ID,
                type: "moneyline",
                participantID: SAMPLE_AWAY_ID,
              },
              priceLevels: [
                { odds: 118, volume: 250 },
                { odds: 120, volume: 500 },
              ],
            },
          ],
        },
      ]),
    );
    expect(snapFrame.ok).toBe(true);
    if (!snapFrame.ok) return;
    const snapRes = store.applyMessage(snapFrame.message);
    expect(snapRes.applied).toBe(true);

    const mlSide: FourcastersOrderbookSide = {
      gameID: SAMPLE_GAME_ID,
      type: "moneyline",
      participantID: SAMPLE_AWAY_ID,
    };
    // Sorted highest odds first
    expect(store.getBestLevel(mlSide)).toEqual({ odds: 120, volume: 500 });
    expect(store.getLastResumeToken()).toBe("tok-001");

    // Chronological sideUpdate replaces full priceLevels
    const sideUpdate = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "sideUpdate",
        {
          resumeToken: "tok-002",
          time: "2026-12-24T12:00:01.000000Z",
          side: mlSide,
          priceLevels: [{ odds: 115, volume: 400 }],
          mainLines: { mainTotal: 210.5 },
        },
      ]),
    );
    expect(sideUpdate.ok).toBe(true);
    if (sideUpdate.ok) store.applyMessage(sideUpdate.message);
    expect(store.getBestLevel(mlSide)).toEqual({ odds: 115, volume: 400 });
    expect(store.getGame(SAMPLE_GAME_ID)?.mainLines.mainTotal).toBe(210.5);

    // Out-of-order sideUpdate is dropped
    const staleSideUpdate = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "sideUpdate",
        {
          resumeToken: "tok-000",
          time: "2026-12-24T11:59:59.000000Z",
          side: mlSide,
          priceLevels: [{ odds: 999, volume: 1 }],
          mainLines: {},
        },
      ]),
    );
    expect(staleSideUpdate.ok).toBe(true);
    if (staleSideUpdate.ok) {
      const res = store.applyMessage(staleSideUpdate.message);
      expect(res.applied).toBe(false);
    }
    expect(store.getBestLevel(mlSide)).toEqual({ odds: 115, volume: 400 });
    expect(store.getStats().droppedOutOfOrderCount).toBe(1);

    // Empty priceLevels clears side book
    const clearSide = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "sideUpdate",
        {
          resumeToken: "tok-003",
          time: "2026-12-24T12:00:02.000000Z",
          side: mlSide,
          priceLevels: [],
          mainLines: {},
        },
      ]),
    );
    if (clearSide.ok) store.applyMessage(clearSide.message);
    expect(store.getBestLevel(mlSide)).toBeNull();

    // moneyline1x2 sideUpdate keys by market + side
    const soccerYes = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "sideUpdate",
        {
          resumeToken: "tok-004",
          time: "2026-12-24T12:00:03.000000Z",
          side: {
            gameID: SOCCER_GAME_ID,
            type: "moneyline1x2",
            participantID: "",
            market: "draw",
            side: "no",
          },
          priceLevels: [{ odds: -145, volume: 250 }],
          mainLines: {},
        },
      ]),
    );
    if (soccerYes.ok) store.applyMessage(soccerYes.message);
    expect(
      store.getBestLevel({
        gameID: SOCCER_GAME_ID,
        type: "moneyline1x2",
        participantID: "",
        market: "draw",
        side: "no",
      }),
    ).toEqual({ odds: -145, volume: 250 });

    // gameUpdate updates live & liveDelayMs
    const liveUpdate = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "gameUpdate",
        {
          resumeToken: "tok-005",
          time: "2026-12-24T12:00:04.000000Z",
          game: makeNbaGame({
            live: true,
            liveDelayMs: 500,
            messageType: "marketOpen",
          }),
          mainLines: {
            mainHomeSpread: -5.5,
            mainAwaySpread: 5.5,
            mainTotal: 211.5,
          },
        },
      ]),
    );
    if (liveUpdate.ok) store.applyMessage(liveUpdate.message);
    expect(store.getGame(SAMPLE_GAME_ID)?.game.live).toBe(true);
    expect(store.getGame(SAMPLE_GAME_ID)?.game.liveDelayMs).toBe(500);

    // matchedVolumeUpdate
    const volUpdate = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "matchedVolumeUpdate",
        {
          gameID: SAMPLE_GAME_ID,
          rootGameID: SAMPLE_GAME_ID,
          league: "NBA",
          sport: "basketball",
          matchedVolume: 12450.75,
          rootGameMatchedVolumeIncludingChildren: 15230.25,
          market: { type: "moneyline" },
          marketMatchedVolume: 5400.5,
        },
      ]),
    );
    if (volUpdate.ok) store.applyMessage(volUpdate.message);
    expect(store.getMatchedVolume(SAMPLE_GAME_ID)?.matchedVolume).toBe(
      12450.75,
    );
    expect(store.getMatchedVolume(SAMPLE_GAME_ID)?.byMarketType.moneyline).toBe(
      5400.5,
    );

    // heartbeat advances resumeToken
    const hb = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "heartbeat",
        { resumeToken: "tok-006", time: "2026-12-24T12:00:09.000000Z" },
      ]),
    );
    if (hb.ok) store.applyMessage(hb.message);
    expect(store.getLastResumeToken()).toBe("tok-006");
  });

  test("incremental resume snapshot merges without deleting held games/sides", () => {
    const store = new FourcastersOrderBookStore();

    // Initial full snapshot with one game + one side
    const full = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "snapshot-subscribed",
        {
          resumeToken: "tok-100",
          time: "2026-12-24T12:00:00.000000Z",
          scope: { scope: "league", league: "NBA" },
          games: [{ game: makeNbaGame(), mainLines: {} }],
          sides: [
            {
              side: {
                gameID: SAMPLE_GAME_ID,
                type: "moneyline",
                participantID: SAMPLE_AWAY_ID,
              },
              priceLevels: [{ odds: 120, volume: 300 }],
            },
          ],
        },
      ]),
    );
    if (full.ok) store.applyMessage(full.message);

    // Incremental resume snapshot (scope includes resumeToken) with empty games/sides
    const resumeSnap = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "snapshot-subscribed",
        {
          resumeToken: "tok-101",
          time: "2026-12-24T12:00:05.000000Z",
          scope: { scope: "league", league: "NBA", resumeToken: "tok-100" },
          games: [],
          sides: [],
        },
      ]),
    );
    if (resumeSnap.ok) {
      const outcome = store.applyMessage(resumeSnap.message);
      expect(outcome.applied && outcome.incremental).toBe(true);
    }

    // Existing game & side remain intact
    expect(store.getGame(SAMPLE_GAME_ID)).toBeDefined();
    expect(
      store.getBestLevel({
        gameID: SAMPLE_GAME_ID,
        type: "moneyline",
        participantID: SAMPLE_AWAY_ID,
      }),
    ).toEqual({ odds: 120, volume: 300 });
    expect(store.getLastResumeToken()).toBe("tok-101");
  });
});

describe("FourcastersStreamClient", () => {
  test("authenticates via header, never leaks secret in logs, persists resumeToken, and reconnects with backoff + resumeToken", async () => {
    const sockets: FakeWebSocket[] = [];
    const logs: FourcastersStreamLogEntry[] = [];
    const scheduledTimers: Array<{ fn: () => void; ms: number }> = [];
    const tokenFile = `/tmp/fourcasters-resume-test-${crypto.randomUUID()}.txt`;
    const tokenStore = new FileResumeTokenStore(tokenFile);
    const secretToken = "4ck_PublicKeyId_SuperSecretPayloadValue";

    const client = new FourcastersStreamClient({
      token: secretToken,
      traceId: "trace-q041-test",
      resumeTokenStore: tokenStore,
      initialSubscriptions: [{ scope: "league", league: "NBA" }],
      reconnect: { baseDelayMs: 500, maxDelayMs: 4000, jitterRatio: 0.2 },
      random: () => 0.5, // zero jitter offset
      setTimer: (fn, ms) => {
        scheduledTimers.push({ fn, ms });
        return scheduledTimers.length as unknown as ReturnType<
          typeof setTimeout
        >;
      },
      clearTimer: () => {},
      logSink: (entry) => logs.push(entry),
      socketFactory: (url, headers) => {
        const ws = new FakeWebSocket(url, headers);
        sockets.push(ws);
        return ws;
      },
    });

    try {
      await client.connect();
      expect(sockets.length).toBe(1);
      expect(sockets[0]?.headers.Authorization).toBe(secretToken);

      sockets[0]?.triggerOpen();
      expect(client.getState()).toBe("connected");
      expect(sockets[0]?.sent).toEqual([
        JSON.stringify([
          "priceFeedSubscribe",
          { scope: "league", league: "NBA" },
        ]),
      ]);

      sockets[0]?.triggerMessage(["hello", { connectionId: "conn-abc" }]);
      expect(client.getConnectionId()).toBe("conn-abc");

      sockets[0]?.triggerMessage([
        "heartbeat",
        { resumeToken: "resume-tok-777", time: "2026-12-24T12:05:00.000000Z" },
      ]);
      // Allow async FileResumeTokenStore.save to flush
      await Bun.sleep(15);
      expect(await tokenStore.load()).toBe("resume-tok-777");

      // Simulate slow-consumer close (4008) -> triggers backoff reconnect
      sockets[0]?.triggerClose(
        FOURCASTERS_CLOSE_CODE_SLOW_CONSUMER,
        "slow consumer",
      );
      expect(client.getState()).toBe("reconnecting");
      expect(scheduledTimers.length).toBe(1);
      expect(scheduledTimers[0]?.ms).toBe(500);

      // Fire reconnect timer -> opens second socket and resubscribes WITH resumeToken
      scheduledTimers[0]?.fn();
      expect(sockets.length).toBe(2);
      sockets[1]?.triggerOpen();
      expect(sockets[1]?.sent).toEqual([
        JSON.stringify([
          "priceFeedSubscribe",
          { scope: "league", league: "NBA", resumeToken: "resume-tok-777" },
        ]),
      ]);

      // Simulate 4009 close -> reconnect scheduled
      sockets[1]?.triggerClose(
        FOURCASTERS_CLOSE_CODE_SUBSCRIPTION_LIMIT_OR_LOST,
        "subscription lost",
      );
      expect(scheduledTimers.length).toBe(2);

      // Manual disconnect stops future reconnects
      client.disconnect();
      expect(client.getState()).toBe("closed");

      // Structured logs carry traceId and NEVER contain the raw secret
      const serializedLogs = JSON.stringify(logs);
      expect(serializedLogs).toContain("trace-q041-test");
      expect(serializedLogs).toContain("conn-abc");
      expect(serializedLogs).not.toContain("SuperSecretPayloadValue");
      expect(serializedLogs).toContain("4ck_PublicKeyId_[REDACTED]");
    } finally {
      await unlink(tokenFile).catch(() => {});
    }
  });

  test("enforces max 5000 subscriptions guard and computes bounded backoff", () => {
    const client = new FourcastersStreamClient({
      token: "test-token",
      resumeTokenStore: new MemoryResumeTokenStore(),
    });
    const overLimitLeagues = Array.from(
      { length: FOURCASTERS_MAX_SUBSCRIPTIONS + 1 },
      (_, i) => `LEAGUE-${i}`,
    );
    expect(() => client.subscribe({ leagueIDs: overLimitLeagues })).toThrow(
      RangeError,
    );

    expect(
      FourcastersStreamClient.computeBackoffDelayMs(
        0,
        DEFAULT_RECONNECT_CONFIG,
        0.5,
      ),
    ).toBe(500);
    expect(
      FourcastersStreamClient.computeBackoffDelayMs(
        10,
        DEFAULT_RECONNECT_CONFIG,
        0.5,
      ),
    ).toBe(30_000);
  });
});

describe("FourcastersRestClient", () => {
  test("bootstraps leagues, games, and orderbook with uppercase GET, Authorization header, and AbortSignal", async () => {
    const seenRequests: Array<{
      url: string;
      method?: string | undefined;
      auth?: string | undefined;
      hasSignal: boolean;
    }> = [];
    const fakeFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        method: init?.method,
        auth: headers.get("Authorization") ?? undefined,
        hasSignal: init?.signal !== undefined,
      });
      if (url.includes("/exchange/getLeagues")) {
        return new Response(
          JSON.stringify({
            data: { availableLeagues: ["NBA", "NFL", "PREMIER-LEAGUE"] },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/exchange/v2/getGames")) {
        return new Response(
          JSON.stringify({ data: { games: [makeNbaGame()] } }),
          { status: 200 },
        );
      }
      if (url.includes("/exchange/v2/getOrderbook")) {
        return new Response(
          JSON.stringify({ data: { games: [makeNbaGame()] } }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const rest = new FourcastersRestClient({
      token: "4ck_KeyId_restTestSecret",
      fetchImpl: fakeFetch,
      traceId: "trace-rest-1",
    });

    const leagues = await rest.getLeagues({ sport: "basketball" });
    expect(leagues.ok).toBe(true);
    if (leagues.ok)
      expect(leagues.data).toEqual(["NBA", "NFL", "PREMIER-LEAGUE"]);

    const games = await rest.getGames({ league: "NBA" });
    expect(games.ok).toBe(true);
    if (games.ok) expect(games.data[0]?.id).toBe(SAMPLE_GAME_ID);

    const ob = await rest.getOrderbook({ gameID: SAMPLE_GAME_ID });
    expect(ob.ok).toBe(true);

    expect(seenRequests.length).toBe(3);
    for (const req of seenRequests) {
      expect(req.method).toBe("GET");
      expect(req.auth).toBe("4ck_KeyId_restTestSecret");
      expect(req.hasSignal).toBe(true);
    }

    // Missing credentials returns structured error without throwing
    const noAuthRest = new FourcastersRestClient({
      token: null,
      fetchImpl: fakeFetch,
    });
    const denied = await noAuthRest.getLeagues();
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.reason).toBe("missing_credentials");
  });
});

describe("FourcastersPricingJoin", () => {
  function makeSignal(
    overrides: Partial<WatchlistSignal> = {},
  ): WatchlistSignal {
    return {
      id: "sig-nba-dal-ml",
      league: "NBA",
      marketKind: "moneyline",
      teams: ["DAL", "UTA"],
      sideTeam: "DAL",
      line: null,
      overUnder: null,
      accounts: [],
      distinctAccounts: 1,
      riskUsd: 500,
      oneSidedShare: 1,
      fairProb: 0.52,
      confidence: 80,
      provenance: {
        dataMode: "live",
        asOf: "2026-12-24T12:00:00.000Z",
        ageSeconds: 5,
        stale: false,
        fixture: false,
        sources: ["live-wagers"],
      },
      ...overrides,
    };
  }

  test("joins NBA moneyline, total, and soccer moneyline1x2 signals and enforces Signal Honesty verdict precedence", () => {
    const store = new FourcastersOrderBookStore();
    const snap = FourcastersProtocol.parseServerFrame(
      JSON.stringify([
        "snapshot-subscribed",
        {
          resumeToken: "tok-join-1",
          time: "2026-12-24T12:00:00.000Z",
          scope: { scope: "league", league: "NBA" },
          games: [
            {
              game: makeNbaGame({ live: true, liveDelayMs: 500 }),
              mainLines: {
                mainHomeSpread: -6.5,
                mainAwaySpread: 6.5,
                mainTotal: 209.5,
              },
            },
            {
              game: {
                id: SOCCER_GAME_ID,
                parentGameID: null,
                league: "PREMIER-LEAGUE",
                sport: "soccer",
                live: false,
                ended: false,
                participants: [
                  {
                    id: SOCCER_AWAY_ID,
                    longName: "Arsenal",
                    shortName: "ARS",
                    homeAway: "away",
                  },
                  {
                    id: SOCCER_HOME_ID,
                    longName: "Chelsea",
                    shortName: "CHE",
                    homeAway: "home",
                  },
                ],
              },
              mainLines: {},
            },
          ],
          sides: [
            {
              side: {
                gameID: SAMPLE_GAME_ID,
                type: "moneyline",
                participantID: SAMPLE_AWAY_ID,
              },
              priceLevels: [
                { odds: 120, volume: 150 },
                { odds: 115, volume: 200 },
              ],
            },
            {
              side: {
                gameID: SAMPLE_GAME_ID,
                type: "total",
                participantID: "",
                OU: "under",
                total: 209.5,
              },
              priceLevels: [{ odds: 104, volume: 255 }],
            },
            {
              side: {
                gameID: SOCCER_GAME_ID,
                type: "moneyline1x2",
                participantID: "",
                market: SOCCER_HOME_ID,
                side: "yes",
              },
              priceLevels: [{ odds: 130, volume: 400 }],
            },
          ],
        },
      ]),
    );
    if (snap.ok) store.applyMessage(snap.message);

    const nowMs = Date.parse("2026-12-24T12:00:10.000Z");

    // Actionable moneyline join (best +120 ~ 45.45%, fair 52% -> >600bps edge)
    const actionable = FourcastersPricingJoin.joinSignal(makeSignal(), store, {
      nowMs,
      fairProbability: 0.52,
    });
    expect(actionable.verdict).toBe("actionable");
    expect(actionable.live).toBe(true);
    expect(actionable.liveDelayMs).toBe(500);
    expect(actionable.quote?.bestOdds).toBe(120);
    expect(actionable.quote?.levelsUsed).toBe(2);

    // Fixture provenance MUST cap at fixture_only even with huge edge
    const fixtureCapped = FourcastersPricingJoin.joinSignal(
      makeSignal({
        provenance: {
          dataMode: "fixture",
          asOf: "2026-12-24T12:00:00.000Z",
          ageSeconds: 5,
          stale: false,
          fixture: true,
          sources: ["fixture"],
        },
      }),
      store,
      { nowMs, fairProbability: 0.9 },
    );
    expect(fixtureCapped.verdict).toBe("fixture_only");

    // Total under 209.5 join
    const totalJoin = FourcastersPricingJoin.joinSignal(
      makeSignal({
        id: "sig-nba-total",
        marketKind: "total",
        sideTeam: null,
        line: 209.5,
        overUnder: "under",
      }),
      store,
      { nowMs, fairProbability: 0.55 },
    );
    expect(totalJoin.verdict).toBe("actionable");
    expect(totalJoin.marketType).toBe("total");

    // Soccer moneyline1x2 join
    const soccerJoin = FourcastersPricingJoin.joinSignal(
      makeSignal({
        id: "sig-epl-che",
        league: "EPL",
        marketKind: "moneyline",
        teams: ["ARS", "CHE"],
        sideTeam: "CHE",
      }),
      store,
      { nowMs, fairProbability: 0.5 },
    );
    expect(soccerJoin.verdict).toBe("actionable");
    expect(soccerJoin.marketType).toBe("moneyline1x2");

    // Stale book verdict
    const staleJoin = FourcastersPricingJoin.joinSignal(makeSignal(), store, {
      nowMs: Date.parse("2026-12-24T12:10:00.000Z"),
      fairProbability: 0.55,
    });
    expect(staleJoin.verdict).toBe("stale");
  });
});
