import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import {
  FOURCASTERS_MAX_URL_SUBSCRIPTIONS,
  type FourcastersGame,
} from "../lib/fourcasters_protocol.ts";
import { FourcastersOrderBookStore } from "../lib/fourcasters_orderbook.ts";
import {
  FourcastersRestClient,
  FourcastersRestOrderbookGameSchema,
} from "../lib/fourcasters_rest_client.ts";
import {
  FileResumeTokenStore,
  FourcastersAuthError,
  FourcastersStreamClient,
  MemoryResumeTokenStore,
  type FourcastersSocketLike,
} from "../lib/fourcasters_stream_client.ts";
import { FourcastersPricingJoin } from "../lib/fourcasters_pricing_join.ts";
import { FourcastersDeskFeed } from "../lib/fourcasters_desk_feed.ts";
import { buildExecutionPlan } from "../lib/execution_planner.ts";
import type { WatchlistSignal } from "../lib/watchlist_signal_engine.ts";

const GAME_ID = "625ecb5f269b7ff13619ca7c";
const AWAY_ID = "607349dc22a237cf46b021fb";
const HOME_ID = "60747bcde3b0844e56d2e7e8";
const T0 = "2026-12-24T12:00:00.000Z";

function nbaGame(overrides: Partial<FourcastersGame> = {}): FourcastersGame {
  return {
    id: GAME_ID,
    parentGameID: null,
    league: "NBA",
    sport: "basketball",
    start: "2026-12-25T01:00:00.000Z",
    live: false,
    ended: false,
    participants: [
      {
        id: AWAY_ID,
        longName: "Dallas Mavericks",
        shortName: "DAL",
        homeAway: "away",
      },
      {
        id: HOME_ID,
        longName: "Utah Jazz",
        shortName: "UTA",
        homeAway: "home",
      },
    ],
    ...overrides,
  };
}

function signal(overrides: Partial<WatchlistSignal> = {}): WatchlistSignal {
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
      asOf: T0,
      ageSeconds: 5,
      stale: false,
      fixture: false,
      sources: ["live-wagers"],
    },
    ...overrides,
  };
}

/** Store holding one NBA game whose DAL moneyline side has the given price levels. */
function storeWithDalLevels(
  levels: ReadonlyArray<{ odds: number; volume: number }>,
  time = T0,
  game: FourcastersGame = nbaGame(),
): FourcastersOrderBookStore {
  const store = new FourcastersOrderBookStore();
  store.applyMessage({
    type: "snapshot-subscribed",
    payload: {
      resumeToken: "tok-review",
      time,
      scope: { scope: "league", league: "NBA" },
      games: [{ game, mainLines: {} }],
      sides: [
        {
          side: { gameID: game.id, type: "moneyline", participantID: AWAY_ID },
          priceLevels: [...levels],
        },
      ],
    },
  });
  return store;
}

class FakeSocket implements FourcastersSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  closedWith: number | null = null;
  private readonly handlers = new Map<string, Array<(e: never) => void>>();
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    this.readyState = 3;
    this.closedWith = code ?? null;
  }
  addEventListener(type: string, listener: (e: never) => void): void {
    const bucket = this.handlers.get(type) ?? [];
    bucket.push(listener);
    this.handlers.set(type, bucket);
  }
  private fire(type: string, event: unknown): void {
    for (const h of this.handlers.get(type) ?? []) h(event as never);
  }
  open(): void {
    this.readyState = 1;
    this.fire("open", undefined);
  }
  message(frame: unknown): void {
    this.fire("message", { data: JSON.stringify(frame) });
  }
  serverClose(code: number): void {
    this.readyState = 3;
    this.fire("close", { code, reason: "" });
  }
}

async function connectedClient(
  options: ConstructorParameters<typeof FourcastersStreamClient>[0] = {},
): Promise<{ client: FourcastersStreamClient; sockets: FakeSocket[] }> {
  const sockets: FakeSocket[] = [];
  const client = new FourcastersStreamClient({
    token: "4ck_KeyId_secret",
    resumeTokenStore: new MemoryResumeTokenStore(),
    reconnect: { enabled: false },
    ...options,
    socketFactory: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
  });
  await client.connect();
  sockets[0]?.open();
  return { client, sockets };
}

const subscribedAck = (league: string, resumeToken = "tok-ack") => [
  "snapshot-subscribed",
  {
    resumeToken,
    time: T0,
    scope: { scope: "league", league },
    games: [],
    sides: [],
  },
];

describe("Q041 review: Signal Honesty precedence on empty books", () => {
  const nowMs = Date.parse(T0) + 5_000;

  test("empty side book without a fair price is no_fair_price, not thin_liquidity", () => {
    const store = storeWithDalLevels([]);
    const row = FourcastersPricingJoin.joinSignal(
      signal({ fairProb: null }),
      store,
      { nowMs },
    );
    expect(row.quote).toBeNull();
    expect(row.verdict).toBe("no_fair_price");
  });

  test("empty stale side book is stale, not thin_liquidity", () => {
    const store = storeWithDalLevels([]);
    const staleByAge = FourcastersPricingJoin.joinSignal(signal(), store, {
      nowMs: Date.parse(T0) + 3_600_000,
    });
    expect(staleByAge.quote).toBeNull();
    expect(staleByAge.verdict).toBe("stale");

    const staleByProvenance = FourcastersPricingJoin.joinSignal(
      signal({
        provenance: {
          dataMode: "live",
          asOf: T0,
          ageSeconds: 9_000,
          stale: true,
          fixture: false,
          sources: ["live-wagers"],
        },
      }),
      store,
      { nowMs },
    );
    expect(staleByProvenance.verdict).toBe("stale");
  });

  test("fresh empty side book with a fair price is thin_liquidity; fixture still caps first", () => {
    const store = storeWithDalLevels([]);
    expect(
      FourcastersPricingJoin.joinSignal(signal(), store, { nowMs }).verdict,
    ).toBe("thin_liquidity");
    const fixture = FourcastersPricingJoin.joinSignal(
      signal({
        fairProb: null,
        provenance: {
          dataMode: "fixture",
          asOf: T0,
          ageSeconds: 1,
          stale: true,
          fixture: true,
          sources: ["fixture"],
        },
      }),
      store,
      { nowMs },
    );
    expect(fixture.verdict).toBe("fixture_only");
  });

  test("zero-odds top level is skipped instead of wiping the side quote", () => {
    const quote = FourcastersPricingJoin.walkPriceLevels(
      [
        { odds: 0, volume: 50 },
        { odds: 120, volume: 150 },
      ],
      250,
    );
    expect(quote).not.toBeNull();
    expect(quote?.bestOdds).toBe(120);
  });
});

describe("Q041 review: back-to-back game disambiguation", () => {
  test("prefers the live game, then the nearest scheduled start", () => {
    const later = "625ecb5f269b7ff13619ca02";
    const store = new FourcastersOrderBookStore();
    const mk = (id: string, start: string, live: boolean) => ({
      game: nbaGame({ id, start, live }),
      mainLines: {},
    });
    store.applyMessage({
      type: "snapshot-subscribed",
      payload: {
        resumeToken: "tok-series",
        time: T0,
        scope: { scope: "league", league: "NBA" },
        games: [
          mk(later, "2026-12-26T01:00:00.000Z", false),
          mk(GAME_ID, "2026-12-25T01:00:00.000Z", false),
        ],
        sides: [],
      },
    });
    const nearest = FourcastersPricingJoin.joinSignal(signal(), store, {
      nowMs: Date.parse("2026-12-25T00:00:00.000Z"),
    });
    expect(nearest.gameID).toBe(GAME_ID);

    store.applyMessage({
      type: "gameUpdate",
      payload: {
        resumeToken: "tok-series-2",
        time: "2026-12-24T12:00:01.000Z",
        game: nbaGame({
          id: later,
          start: "2026-12-26T01:00:00.000Z",
          live: true,
        }),
        mainLines: {},
      },
    });
    const live = FourcastersPricingJoin.joinSignal(signal(), store, {
      nowMs: Date.parse("2026-12-25T00:00:00.000Z"),
    });
    expect(live.gameID).toBe(later);
  });
});

describe("Q041 review: pending-command accounting", () => {
  test("repeated already-held list subscribe and unheld list unsubscribe never leak pendingCommands", async () => {
    const { client, sockets } = await connectedClient();
    const ws = sockets[0]!;
    client.subscribe({ leagueIDs: ["NBA"] });
    expect(client.getPendingCommandCount()).toBe(1);
    ws.message(subscribedAck("NBA"));
    expect(client.getPendingCommandCount()).toBe(0);

    for (let i = 0; i < 2_500; i += 1) {
      client.subscribe({ leagueIDs: ["NBA", "nba"] });
      client.unsubscribe({ leagueIDs: ["MLB"] });
    }
    expect(client.getPendingCommandCount()).toBe(0);
    expect(ws.sent.length).toBe(1 + 5_000);

    // A real new subscription still works and is counted once.
    client.subscribe({ leagueIDs: ["NHL"] });
    expect(client.getPendingCommandCount()).toBe(1);
    ws.message(subscribedAck("NHL"));
    expect(client.getPendingCommandCount()).toBe(0);

    // List unsubscribe of a held name expects exactly one unsubscribed.
    client.unsubscribe({ leagueIDs: ["NHL", "MLB"] });
    expect(client.getPendingCommandCount()).toBe(1);
    ws.message([
      "unsubscribed",
      {
        resumeToken: "tok-unsub",
        time: T0,
        scope: { scope: "league", league: "NHL" },
      },
    ]);
    expect(client.getPendingCommandCount()).toBe(0);
  });

  test("single-scope resubscribe expects unsubscribed + snapshot-subscribed; server error clears the command", async () => {
    const { client, sockets } = await connectedClient();
    const ws = sockets[0]!;
    client.subscribe({ scope: "league", league: "NBA" });
    ws.message(subscribedAck("NBA"));
    expect(client.getPendingCommandCount()).toBe(0);

    client.subscribe({ scope: "league", league: "NBA" });
    expect(client.getPendingCommandCount()).toBe(1);
    ws.message([
      "unsubscribed",
      {
        resumeToken: "tok-r1",
        time: T0,
        scope: { scope: "league", league: "NBA" },
      },
    ]);
    ws.message(subscribedAck("NBA", "tok-r2"));
    expect(client.getPendingCommandCount()).toBe(0);

    client.subscribe({ leagueIDs: ["NFL", "MLB"] });
    expect(client.getPendingCommandCount()).toBe(1);
    ws.message(["error", { reason: "bad command" }]);
    expect(client.getPendingCommandCount()).toBe(0);
  });
});

describe("Q041 review: stream client hygiene", () => {
  test("missing credentials throw FourcastersAuthError", async () => {
    const client = new FourcastersStreamClient({ token: null });
    let caught: unknown = null;
    try {
      await client.connect();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FourcastersAuthError);
    expect((caught as Error).name).toBe("FourcastersAuthError");
  });

  test("double connect() closes the prior socket instead of leaking it", async () => {
    const { client, sockets } = await connectedClient();
    await client.connect();
    expect(sockets.length).toBe(2);
    expect(sockets[0]?.closedWith).toBe(1000);
    sockets[1]?.open();
    expect(client.getState()).toBe("connected");
    // Late close from the retired socket does not disturb the new one.
    sockets[0]?.serverClose(1006);
    expect(client.getState()).toBe("connected");
  });

  test("more than 100 URL subscriptions are capped and overflow is sent after open", async () => {
    const scopes = Array.from({ length: 130 }, (_, i) => ({
      scope: "league" as const,
      league: "LG" + String(i),
    }));
    const { sockets } = await connectedClient({
      useUrlSubscriptions: true,
      initialSubscriptions: scopes,
    });
    const url = new URL(sockets[0]!.url);
    expect(url.searchParams.getAll("subscribe").length).toBe(
      FOURCASTERS_MAX_URL_SUBSCRIPTIONS,
    );
    expect(sockets[0]!.sent.length).toBe(30);
  });

  test("FileResumeTokenStore.save writes atomically and leaves no temp files", async () => {
    const dir = "/tmp/fourcasters-atomic-" + crypto.randomUUID();
    const path = dir + "/resume.txt";
    const store = new FileResumeTokenStore(path);
    await store.save("tok-a");
    await store.save("tok-b");
    expect(await store.load()).toBe("tok-b");
    expect(await readdir(dir)).toEqual(["resume.txt"]);
  });

  test("out-of-order dropped sideUpdate does not persist its resumeToken", async () => {
    const tokens = new MemoryResumeTokenStore();
    const { sockets } = await connectedClient({ resumeTokenStore: tokens });
    const ws = sockets[0]!;
    ws.message([
      "snapshot-subscribed",
      {
        resumeToken: "tok-snap",
        time: "2026-12-24T12:00:10.000Z",
        scope: { scope: "league", league: "NBA" },
        games: [{ game: nbaGame(), mainLines: {} }],
        sides: [
          {
            side: {
              gameID: GAME_ID,
              type: "moneyline",
              participantID: AWAY_ID,
            },
            priceLevels: [{ odds: 120, volume: 100 }],
          },
        ],
      },
    ]);
    ws.message([
      "sideUpdate",
      {
        resumeToken: "tok-old",
        time: "2026-12-24T12:00:05.000Z",
        side: { gameID: GAME_ID, type: "moneyline", participantID: AWAY_ID },
        priceLevels: [{ odds: 110, volume: 100 }],
      },
    ]);
    await Bun.sleep(10);
    expect(await tokens.load()).toBe("tok-snap");

    ws.message([
      "sideUpdate",
      {
        resumeToken: "tok-new",
        time: "2026-12-24T12:00:11.000Z",
        side: { gameID: GAME_ID, type: "moneyline", participantID: AWAY_ID },
        priceLevels: [{ odds: 125, volume: 100 }],
      },
    ]);
    await Bun.sleep(10);
    expect(await tokens.load()).toBe("tok-new");
  });
});

const restOrderbookGame = {
  ...nbaGame(),
  liveDelayMs: null,
  awayMoneylines: [
    {
      id: "o1",
      type: "moneyline",
      sumUntaken: 100,
      odds: 120,
      bet: 80,
      gameID: GAME_ID,
      participantID: AWAY_ID,
    },
    {
      id: "o2",
      type: "moneyline",
      sumUntaken: 50,
      odds: 120,
      bet: 40,
      gameID: GAME_ID,
      participantID: AWAY_ID,
    },
    {
      id: "o3",
      type: "moneyline",
      sumUntaken: 200,
      odds: 115,
      bet: 150,
      gameID: GAME_ID,
      participantID: AWAY_ID,
    },
  ],
  homeMoneylines: [
    {
      id: "o4",
      type: "moneyline",
      sumUntaken: 300,
      odds: -130,
      bet: 300,
      gameID: GAME_ID,
      participantID: HOME_ID,
    },
  ],
  over: [],
  under: [],
  openInterest: 650,
  matchedVolume: 1234.5,
};

describe("Q041 review: REST orderbook typing and hydration", () => {
  test("strict schema keeps per-market order arrays typed and hydrates the store", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ data: { games: [restOrderbookGame] } }), {
        status: 200,
      })) as unknown as typeof fetch;
    const rest = new FourcastersRestClient({
      token: "t",
      fetchImpl: fakeFetch,
    });
    const ob = await rest.getOrderbook({ league: "NBA" });
    expect(ob.ok).toBe(true);
    if (ob.ok) expect(ob.data[0]?.awayMoneylines?.length).toBe(3);

    const store = new FourcastersOrderBookStore();
    const hydrated = await rest.hydrateOrderBookStore(store, {
      league: "NBA",
      observedAt: T0,
    });
    expect(hydrated.ok).toBe(true);
    if (hydrated.ok)
      expect(hydrated.data).toEqual({ gamesLoaded: 1, sidesLoaded: 2 });
    const dal = store.getSide({
      gameID: GAME_ID,
      type: "moneyline",
      participantID: AWAY_ID,
    });
    expect(dal?.priceLevels).toEqual([
      { odds: 120, volume: 150 },
      { odds: 115, volume: 200 },
    ]);
    expect(store.getMatchedVolume(GAME_ID)?.matchedVolume).toBe(1234.5);

    const bad = FourcastersRestOrderbookGameSchema.safeParse({
      ...restOrderbookGame,
      awayMoneylines: [{ odds: "not-a-number" }],
    });
    expect(bad.success).toBe(false);
  });
});

describe("Q041 review: pricing desk wiring (execution plan)", () => {
  const failing = (async () =>
    new Response("{}", { status: 500 })) as unknown as typeof fetch;

  test("without 4casters credentials the plan is unchanged and makes no 4casters request", async () => {
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch;
    const plan = await buildExecutionPlan({
      root: process.cwd(),
      policyEnv: {},
      kalshiFetch: failing,
      polymarketFetch: failing,
      fourcastersFetch: counting,
      budgetMs: 500,
    });
    expect("fourcasters" in plan).toBe(false);
    expect(calls).toBe(0);
  });

  test("with credentials the plan carries the read-only 4casters join", async () => {
    const urls: string[] = [];
    const fakeFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      urls.push(String(input) + " " + String(init?.method));
      return new Response(
        JSON.stringify({ data: { games: [restOrderbookGame] } }),
        {
          status: 200,
        },
      );
    }) as unknown as typeof fetch;
    const base = {
      root: process.cwd(),
      kalshiFetch: failing,
      polymarketFetch: failing,
      budgetMs: 500,
      now: new Date(T0),
      limit: 200,
    };
    const off = await buildExecutionPlan({ ...base, policyEnv: {} });
    const on = await buildExecutionPlan({
      ...base,
      policyEnv: { FOURCASTERS_API_KEY: "4ck_KeyId_planSecret" },
      fourcastersFetch: fakeFetch,
    });
    expect(on.fourcasters?.enabled).toBe(true);
    expect(on.fourcasters?.source).toBe("rest_orderbook");
    expect(on.fourcasters!.leaguesRequested.length).toBeGreaterThan(0);
    expect(urls.length).toBe(on.fourcasters!.leaguesRequested.length);
    for (const u of urls) {
      expect(u).toContain("/exchange/v2/getOrderbook?league=");
      expect(u.endsWith(" GET")).toBe(true);
    }
    expect(on.fourcasters!.joined.length).toBe(on.joins.length);
    // Decisions and existing joins are untouched by the optional venue.
    expect(JSON.stringify(on.decisions)).toBe(JSON.stringify(off.decisions));
    expect(JSON.stringify(on.joins)).toBe(JSON.stringify(off.joins));
    expect(JSON.stringify(on)).not.toContain("planSecret");
  });

  test("REST failure degrades explicitly", async () => {
    const join = await FourcastersDeskFeed.joinSignals([signal()], {
      env: { FOURCASTERS_TOKEN: "tok" },
      fetchImpl: failing,
      nowMs: Date.parse(T0),
    });
    expect(join?.degraded).toEqual(["NBA:http_500"]);
    expect(join?.joined[0]?.verdict).toBe("no_market");
    expect(
      await FourcastersDeskFeed.joinSignals([signal()], { env: {} }),
    ).toBeNull();
  });
});
