/**
 * @file tests/f402_readonly_pipeline_e2e.test.ts
 * @description End-to-end read-only pipeline against a synthetic document-proxy on loopback
 * (`Bun.serve`, port 0) or an injected `fetch`: client -> agent id -> America/New_York timestamps
 * -> VIP -> fail-loud figure-date enrichment, plus error and secret propagation. Synthetic
 * fixtures only; no live Fantasy402, no `Bun.env`, no keychain.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  createF402DocumentProxyClient,
  F402DocumentProxyAuthError,
  F402DocumentProxyError,
  F402DocumentProxyResponseError,
  F402DocumentProxyTimeoutError,
  F402DocumentProxyUnavailableError,
  F402DocumentProxyWriteForbiddenError,
  type F402DocumentProxyClient,
  type F402DocumentProxyFetch,
} from "../lib/f402_document_proxy_client.ts";
import {
  FigureDateAmountError,
  type FigureDateWager,
  type LiveTickerWager,
} from "../lib/f402_figure_date_enricher.ts";
import {
  docProxyTickerItemToWire,
  F402_PIPELINE_BET_TICKER_PATH,
  F402PipelineRowError,
  fetchF402BetTickerWire,
  joinF402TickerWithFigureDate,
  parseFigureDateWagersText,
  runF402ReadOnlyPipeline,
  type F402DocumentProxyBetTickerItem,
  type F402PipelineResult,
} from "../lib/f402_readonly_pipeline.ts";

const TOKEN = "synthetic-pipeline-token-0a1b2c3d4e5f6789";
const NO_ENV: Readonly<Record<string, string | undefined>> = {};

function figureRow(over: Partial<FigureDateWager>): FigureDateWager {
  return {
    TicketNumber: 9_000_001,
    WagerNumber: 1,
    AmountWagered: 230_000,
    ToWinAmount: 200_000,
    WagerType: "S",
    AmountWon: 0,
    AmountLost: 230_000,
    WagerStatus: "L",
    Description: "Basketball #546 Synthetic Away +1 -115 - For Game",
    AcceptedDateTime: "2026-11-06 20:09:35.077",
    CustomerID: "SYN001    ",
    TicketWriter: "Internet",
    GameDateTime: "2026-11-06 20:10:00.000",
    SportType: "Basketball",
    SportSubType: "NBA",
    AdjSpread: 1,
    FinalMoney: -115,
    Team1ID: "Synthetic Away",
    Team2ID: "Synthetic Home",
    ...over,
  };
}

function tickerItem(
  over: Partial<F402DocumentProxyBetTickerItem>,
): F402DocumentProxyBetTickerItem {
  return {
    wagerNumber: 700_000_001,
    agentID: "syn-master",
    agentLogin: " syn-agent ",
    customerID: "SYN001",
    login: "SYN001",
    wagerType: "S",
    ticketWriter: "Internet",
    insertDateTime: "2026-11-06 20:09:35.080",
    shortDesc: "S.Basketball #546 Synthetic Away +1 -115 - For Game",
    vip: true,
    amountWageredCents: 230_000,
    toWinAmountCents: 200_000,
    volumeAmountCents: 200_000,
    isAlertShadow: false,
    ...over,
  };
}

/** EST evening, EDT afternoon (explicit 0 stake), spring-forward gap, explicit Z/offset. */
const FIGURE_ROWS: readonly FigureDateWager[] = [
  figureRow({}),
  figureRow({
    TicketNumber: 9_000_002,
    WagerNumber: 2,
    CustomerID: "SYN002",
    AmountWagered: 0,
    ToWinAmount: 0,
    AmountLost: 0,
    WagerStatus: "W",
    AcceptedDateTime: "2026-07-04 13:00:00",
    GameDateTime: "2026-07-04 13:05:00",
    Description: "Baseball #901 Synthetic Away -120 - For Game",
  }),
  figureRow({
    TicketNumber: 9_000_003,
    WagerNumber: 3,
    CustomerID: "SYN003",
    AcceptedDateTime: "2026-03-08 01:59:59",
    GameDateTime: "2026-03-08 03:00:00",
    Description: "Hockey #12 Synthetic Away +1.5 - For Game",
  }),
  figureRow({
    TicketNumber: 9_000_004,
    WagerNumber: 4,
    CustomerID: "SYN004",
    AcceptedDateTime: "2026-11-06T20:00:00Z",
    GameDateTime: "2026-11-06T16:00:00-05:00",
    Description: "Football #77 Synthetic Away -3 - For Game",
  }),
];

const TICKER_ITEMS: readonly F402DocumentProxyBetTickerItem[] = [
  tickerItem({}),
  tickerItem({
    wagerNumber: 700_000_002,
    customerID: "SYN002",
    insertDateTime: "2026-07-04 13:00:00.010",
    shortDesc: "S.Baseball #901 Synthetic Away -120 - For Game",
    vip: false,
    amountWageredCents: 0,
    toWinAmountCents: 0,
    volumeAmountCents: 0,
  }),
  tickerItem({
    wagerNumber: 700_000_003,
    customerID: "SYN003",
    agentLogin: "",
    agentID: " other-agent",
    insertDateTime: "2026-03-08 01:59:59.500",
    shortDesc: "S.Hockey #12 Synthetic Away +1.5 - For Game",
  }),
  tickerItem({
    wagerNumber: 700_000_004,
    customerID: "SYN004",
    insertDateTime: "2026-11-06T20:00:00Z",
    shortDesc: "S.Football #77 Synthetic Away -3 - For Game",
  }),
  tickerItem({
    wagerNumber: 700_000_005,
    ticketWriter: "ALERT",
    volumeAmountCents: 0,
    isAlertShadow: true,
  }),
  tickerItem({
    wagerNumber: 700_000_006,
    customerID: "SYN999",
    shortDesc: "S.Soccer #5 Unmatched - For Game",
  }),
];

function tickerBody(items: readonly unknown[]) {
  return {
    count: items.length,
    rawCount: items.length,
    truncated: false,
    nextWagerNumber: 700_000_007,
    items,
  };
}

const STATUS_BODY = {
  auth: {
    hasToken: true,
    cookieCount: 2,
    renewInFlight: false,
    sessionExpired: false,
    tokenExpiresAtWallMs: 1_764_680_000_000,
    msUntilExpiry: 900_000,
    lastRenewedWallMs: 1_764_679_000_000,
    msSinceLastRenew: 60_000,
    lastError: null,
  },
  server: { pendingRequests: 0, pendingWebSockets: 0 },
};

function inTimeZone<T>(zone: string, run: () => T): T {
  const saved = process.env.TZ;
  process.env.TZ = zone;
  try {
    return run();
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
}

function expectNoToken(value: unknown): void {
  const text =
    value instanceof Error
      ? `${value.message}\n${value.stack ?? ""}\n${Bun.inspect(value)}\n${JSON.stringify(value)}`
      : `${Bun.inspect(value, { depth: 10 })}\n${JSON.stringify(value)}`;
  expect(text).not.toContain(TOKEN);
}

/** Synthetic document-proxy: same routes, auth and error codes as `src/server.ts`. */
let mode: "ok" | "401" | "403" | "503" | "bad-shape" | "null-wager" = "ok";
const seen: { path: string; method: string; auth: string | null }[] = [];
let server: ReturnType<typeof Bun.serve>;
let client: F402DocumentProxyClient;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      seen.push({
        path: `${url.pathname}${url.search}`,
        method: req.method,
        auth: req.headers.get("authorization"),
      });
      if (url.pathname === "/health") return new Response("OK");
      if (req.method !== "GET") return new Response(null, { status: 405 });
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`)
        return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
      if (mode === "401")
        return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
      if (mode === "403")
        return Response.json({ error: "FORBIDDEN" }, { status: 403 });
      if (mode === "503")
        return Response.json(
          { error: "F402_SESSION_EXPIRED" },
          { status: 503 },
        );
      if (url.pathname === "/api/f402/status")
        return Response.json(STATUS_BODY);
      if (url.pathname === F402_PIPELINE_BET_TICKER_PATH) {
        if (mode === "bad-shape") return Response.json({ items: "nope" });
        if (mode === "null-wager")
          return Response.json(tickerBody([tickerItem({ wagerNumber: null })]));
        return Response.json(tickerBody(TICKER_ITEMS));
      }
      return Response.json({ error: "NOT_FOUND" }, { status: 404 });
    },
  });
  client = createF402DocumentProxyClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
    apiToken: TOKEN,
    env: NO_ENV,
    timeoutMs: 5_000,
  });
});

afterAll(() => {
  void server.stop(true);
});

function resetServer(next: typeof mode = "ok"): void {
  mode = next;
  seen.length = 0;
}

function byCustomer(result: F402PipelineResult, id: string) {
  const hit = result.matched.find((w) => w.enriched.customerId === id);
  if (hit === undefined) throw new Error(`no matched wager for ${id}`);
  return hit;
}

describe("document-proxy -> enriched wagers (loopback Bun.serve)", () => {
  test("health and status answer through the same client", async () => {
    resetServer();
    expect(await client.health()).toEqual({ ok: true, status: 200 });
    const status = await client.f402Status();
    expect(status.auth.sessionExpired).toBe(false);
    expect(seen.map((s) => s.method)).toEqual(["GET", "GET"]);
    expect(seen[0]?.auth).toBeNull();
    expect(seen[1]?.auth).toBe(`Bearer ${TOKEN}`);
  });

  test("full chain: ticker read, join, agent id, Eastern time, VIP, figure money", async () => {
    resetServer();
    const run = await runF402ReadOnlyPipeline({
      client,
      figurePayload: { LIST: { INFO: FIGURE_ROWS } },
      ticker: { wagerNumber: 700_000_000, limit: 50, includeAlerts: true },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: "GET",
      path: "/api/f402/bet-ticker?wagerNumber=700000000&limit=50&includeAlerts=true",
    });
    expect(run.nextWagerNumber).toBe(700_000_007);
    expect(run.truncated).toBe(false);
    expect(run.matched).toHaveLength(4);
    expect(run.unmatched.map((r) => r.WagerNumber)).toEqual([700_000_006]);
    expect(run.skipped).toBe(1);

    const est = byCustomer(run, "SYN001");
    expect(est.agentId).toBe("SYN-AGENT");
    expect<string>(est.enriched.agentLogin).toBe("SYN-AGENT");
    expect(est.isVip).toBe(true);
    expect(est.acceptedAtMs).toBe(Date.parse("2026-11-07T01:09:35.077Z"));
    expect(est.insertedAtMs).toBe(Date.parse("2026-11-07T01:09:35.080Z"));
    expect(est.gameStartAtMs).toBe(Date.parse("2026-11-07T01:10:00.000Z"));
    expect(est.acceptedServerDateYmd).toBe("2026-11-06");
    expect(est.enriched.latencySeconds).toBe(25);
    expect<number>(est.enriched.settlement.amountWageredCents).toBe(230_000);
    expect<number>(est.enriched.settlement.toWinCents).toBe(200_000);
    expect<number>(est.enriched.settlement.netPnlCents).toBe(-230_000);

    const edt = byCustomer(run, "SYN002");
    expect(edt.isVip).toBe(false);
    expect(edt.acceptedAtMs).toBe(Date.parse("2026-07-04T17:00:00Z"));
    expect(edt.enriched.latencySeconds).toBe(300);
    expect<number>(edt.enriched.settlement.amountWageredCents).toBe(0);
    expect<number>(edt.enriched.settlement.toWinCents).toBe(0);

    const gap = byCustomer(run, "SYN003");
    expect(gap.agentId).toBe("OTHER-AGENT");
    expect(gap.acceptedAtMs).toBe(Date.parse("2026-03-08T06:59:59Z"));
    expect(gap.gameStartAtMs).toBe(Date.parse("2026-03-08T07:00:00Z"));
    expect(gap.enriched.latencySeconds).toBe(1);

    const zoned = byCustomer(run, "SYN004");
    expect(zoned.acceptedAtMs).toBe(Date.parse("2026-11-06T20:00:00Z"));
    expect(zoned.gameStartAtMs).toBe(Date.parse("2026-11-06T21:00:00Z"));
    expect(zoned.enriched.latencySeconds).toBe(3_600);
    expect(zoned.acceptedServerDateYmd).toBe("2026-11-06");
  });

  test("agent filter is normalized the same way as the rows", async () => {
    resetServer();
    const run = await runF402ReadOnlyPipeline({
      client,
      figurePayload: FIGURE_ROWS,
      agentId: "  other-agent ",
    });
    expect(run.matched.map((w) => String(w.enriched.customerId))).toEqual([
      "SYN003",
    ]);
    expect(seen[0]?.path).toBe(F402_PIPELINE_BET_TICKER_PATH);
    expect(() =>
      joinF402TickerWithFigureDate([], FIGURE_ROWS, { agentId: "   " }),
    ).toThrow(RangeError);
  });

  test("ticker amounts pass through unscaled (unit unresolved)", async () => {
    resetServer();
    const page = await fetchF402BetTickerWire(client);
    const first = page.rows[0];
    expect(first?.AmountWagered).toBe(230_000);
    expect(first?.ToWinAmount).toBe(200_000);
    expect(first?.VolumeAmount).toBe(200_000);
    expect(
      docProxyTickerItemToWire(tickerItem({ volumeAmountCents: null }), 0),
    ).not.toHaveProperty("VolumeAmount");
  });

  test("result is host-TZ independent", async () => {
    resetServer();
    const page = await fetchF402BetTickerWire(client);
    const snapshot = (zone: string) =>
      inTimeZone(zone, () =>
        JSON.stringify(joinF402TickerWithFigureDate(page.rows, FIGURE_ROWS)),
      );
    const utc = snapshot("UTC");
    expect(snapshot("America/Los_Angeles")).toBe(utc);
    expect(snapshot("Asia/Tokyo")).toBe(utc);
    expect(snapshot("America/New_York")).toBe(utc);
  });

  test("malformed figure row: FigureDateAmountError propagates out of the run", async () => {
    resetServer();
    const error = await runF402ReadOnlyPipeline({
      client,
      figurePayload: {
        rows: [figureRow({ AmountLost: "n/a" as unknown as number })],
      },
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(FigureDateAmountError);
    expect(error).toMatchObject({
      field: "AmountLost",
      code: "ERR_F402_FIGURE_DATE_AMOUNT",
    });
  });

  test("missing to-win on a joined row throws instead of defaulting", () => {
    const ticker = {
      ...docProxyTickerItemToWire(tickerItem({}), 0),
      ToWinAmount: 0,
    };
    const figure = figureRow({});
    delete (figure as { ToWinAmount?: number }).ToWinAmount;
    expect(() => joinF402TickerWithFigureDate([ticker], [figure])).toThrow(
      FigureDateAmountError,
    );
  });

  test("unknown figure envelope throws before any request", async () => {
    resetServer();
    await expect(
      runF402ReadOnlyPipeline({ client, figurePayload: { data: [] } }),
    ).rejects.toThrow("unrecognised getWagersByFigureDate payload");
    expect(seen).toHaveLength(0);
  });

  test("ticker without a wager number fails loud", async () => {
    resetServer("null-wager");
    const error = await fetchF402BetTickerWire(client).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(F402PipelineRowError);
    expect(error).toMatchObject({ field: "wagerNumber", rowIndex: 0 });
  });

  test("ticker body with the wrong shape is a response error", async () => {
    resetServer("bad-shape");
    await expect(fetchF402BetTickerWire(client)).rejects.toBeInstanceOf(
      F402DocumentProxyResponseError,
    );
  });
});

describe("VIP normalization across the wire values", () => {
  const cases: readonly [unknown, boolean][] = [
    ["1", true],
    [" 1 ", true],
    ["Y", true],
    ["0", false],
    ["false", false],
    ["FALSE", false],
    ["", false],
    [null, false],
    [undefined, false],
  ];
  for (const [vip, expected] of cases) {
    test(`VIP ${JSON.stringify(vip) ?? "undefined"} -> ${expected}`, () => {
      const row = {
        ...docProxyTickerItemToWire(tickerItem({}), 0),
        VIP: vip,
      } as unknown as LiveTickerWager;
      const { matched } = joinF402TickerWithFigureDate([row], [figureRow({})]);
      expect(matched[0]?.isVip).toBe(expected);
    });
  }
});

describe("error and secret propagation end to end", () => {
  for (const [next, status, ErrorClass] of [
    ["401", 401, F402DocumentProxyAuthError],
    ["403", 403, F402DocumentProxyAuthError],
    ["503", 503, F402DocumentProxyUnavailableError],
  ] as const) {
    test(`${status} -> ${ErrorClass.name}, token never echoed`, async () => {
      resetServer(next);
      const error = await runF402ReadOnlyPipeline({
        client,
        figurePayload: FIGURE_ROWS,
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ErrorClass);
      expect((error as F402DocumentProxyError).status).toBe(status);
      expectNoToken(error);
    });
  }

  test("timeout -> F402DocumentProxyTimeoutError", async () => {
    const hang: F402DocumentProxyFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      });
    const slow = createF402DocumentProxyClient({
      baseUrl: "http://127.0.0.1:3100",
      apiToken: TOKEN,
      env: NO_ENV,
      timeoutMs: 25,
      fetch: hang,
    });
    const error = await runF402ReadOnlyPipeline({
      client: slow,
      figurePayload: FIGURE_ROWS,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(F402DocumentProxyTimeoutError);
    expectNoToken(error);
  });

  test("writes and /api/Log/ are refused before any request", async () => {
    resetServer();
    const attempts = [
      () =>
        client.fetchF402ReadOnly("/api/f402/bet-ticker", { method: "POST" }),
      () => client.fetchF402ReadOnly("/api/f402/x?op=insertTransaction"),
      () => client.fetchF402ReadOnly("/api/f402/deleteTransaction"),
      () => client.fetchF402ReadOnly("/api/f402/changeCarry"),
      () => client.fetchF402ReadOnly("/api/f402/%2E%2E/api/Log/write"),
      () => client.fetchF402ReadOnly("/api/f402/proxy/api/Log/x"),
      () => client.fetchF402ReadOnly("/api/Log/x"),
    ];
    for (const attempt of attempts) {
      const error = await attempt().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(F402DocumentProxyWriteForbiddenError);
      expectNoToken(error);
    }
    expect(seen).toHaveLength(0);
  });

  test("successful output, client and config never expose the token", async () => {
    resetServer();
    const run = await runF402ReadOnlyPipeline({
      client,
      figurePayload: FIGURE_ROWS,
    });
    expectNoToken(run);
    expectNoToken(client);
    expect(client.config.hasToken).toBe(true);
  });
});

describe("figure-date capture text (shared with scripts/enrich_bets_from_figure_date.ts)", () => {
  test("envelope, lone row, JSONL with a torn line, unknown envelope", () => {
    expect(
      parseFigureDateWagersText(
        JSON.stringify({ LIST: { INFO: FIGURE_ROWS } }),
      ),
    ).toHaveLength(4);
    expect(parseFigureDateWagersText(JSON.stringify(FIGURE_ROWS[0]))).toEqual([
      FIGURE_ROWS[0] as FigureDateWager,
    ]);
    const jsonl = `${JSON.stringify(FIGURE_ROWS[0])}\n{"torn":\n\n${JSON.stringify(FIGURE_ROWS[1])}\n`;
    expect(parseFigureDateWagersText(jsonl).map((r) => r.WagerNumber)).toEqual([
      1, 2,
    ]);
    expect(() => parseFigureDateWagersText('{"data":[]}')).toThrow(
      "unrecognised getWagersByFigureDate payload",
    );
  });
});
