/**
 * @file tests/plive_ppm_readonly_integration.test.ts
 * @description End-to-end, fixture-driven check of the unified read-only flow in
 * `lib/plive_ppm_readonly.ts`: feed host resolution -> coefficient frame decoding -> canonical
 * ticks, and allow-listed report requests -> semantic normalization -> reconciliation.
 * Synthetic fixtures only; no socket is opened and no request leaves the process.
 */
import { describe, expect, test } from "bun:test";

import { extractScoreSnapshot } from "../workers/ppm-live-ticks/src/spandora_wire.ts";
import {
  DownlineSourceError,
  createDownlineResolver,
} from "../lib/manager_downline.ts";
import {
  BET_REPORT_DATE_FILTERS,
  DateFilterByError,
  EndpointNotAllowedError,
  MANAGER_AJAX_URL,
  PPM_PRODUCTION_FEED_HOST,
  PPM_PRODUCTION_FEED_URL,
  PPM_STAGING_FEED_HOST,
  PPM_STAGING_FEED_URL,
  PpmFeedError,
  type PpmFeedTarget,
  type BetReportTicketWire,
  type SummaryReportRowWire,
  assertManagerRequestAllowed,
  buildReadonlyBetReportRequest,
  buildReadonlySummaryReportRequest,
  classifyPpmFeedUrl,
  decodeCoefficientTicks,
  decodePpmFrame,
  guardManagerFetch,
  planReadonlyDownlineBetReports,
  readBetReportTicket,
  reconcileBetReportWithSummary,
  resolvePpmFeedTarget,
} from "../lib/plive_ppm_readonly.ts";

interface PipelineFixture {
  readonly frames: Readonly<
    Record<"liveObject" | "liveArray" | "prematchEmpty", unknown>
  >;
  readonly downline: readonly unknown[];
  readonly betReportRows: readonly BetReportTicketWire[];
  readonly summaryRows: readonly SummaryReportRowWire[];
}

const FIXTURE = (await Bun.file(
  new URL("./fixtures/plive-ppm-readonly/pipeline.json", import.meta.url),
).json()) as PipelineFixture;

const NO_ENV = { env: {} } as const;
const WINDOW = { fromEpochSec: 1_790_000_000, toEpochSec: 1_790_086_399 };

function gz(doc: unknown): Uint8Array<ArrayBuffer> {
  const zipped = Bun.gzipSync(JSON.stringify(doc));
  const bytes = new Uint8Array(zipped.byteLength);
  bytes.set(zipped);
  return bytes;
}

describe("feed host resolution", () => {
  test("production pandora is the default with no override", () => {
    const target = resolvePpmFeedTarget(NO_ENV);
    expect(target).toEqual({
      url: PPM_PRODUCTION_FEED_URL,
      host: PPM_PRODUCTION_FEED_HOST,
      tier: "production",
    });
    expect(target.host).toBe("pandora.ganchrow.com");
  });

  test("vendor staging spandora only on the explicit staging flag", () => {
    const target = resolvePpmFeedTarget({ staging: true, ...NO_ENV });
    expect(target).toEqual({
      url: PPM_STAGING_FEED_URL,
      host: PPM_STAGING_FEED_HOST,
      tier: "staging",
    });
    expect(target.host).toBe("spandora.ganchrow.com");
    expect(resolvePpmFeedTarget({ staging: false, ...NO_ENV }).tier).toBe(
      "production",
    );
  });

  test("precedence: explicit url > staging flag > env override > production", () => {
    const local = "ws://127.0.0.1:9/socket.io/?EIO=4&transport=websocket";
    expect(
      resolvePpmFeedTarget({
        url: local,
        staging: true,
        env: { PPM_FEED_URL: PPM_PRODUCTION_FEED_URL },
      }),
    ).toEqual({ url: local, host: "127.0.0.1", tier: "override" });
    expect(
      resolvePpmFeedTarget({
        staging: true,
        env: { PPM_FEED_URL: PPM_PRODUCTION_FEED_URL },
      }).tier,
    ).toBe("staging");
    expect(
      resolvePpmFeedTarget({ env: { PPM_FEED_URL: PPM_STAGING_FEED_URL } })
        .tier,
    ).toBe("staging");
    expect(
      resolvePpmFeedTarget({ url: "  ", env: { PPM_FEED_URL: " " } }),
    ).toEqual(resolvePpmFeedTarget(NO_ENV));
  });

  test("the canonical fast path agrees with host parsing, and lookalikes are never fast-pathed", () => {
    const viaUrl = (url: string): PpmFeedTarget => {
      const host = new URL(url).hostname.toLowerCase();
      return {
        url,
        host,
        tier:
          host === PPM_PRODUCTION_FEED_HOST
            ? "production"
            : host === PPM_STAGING_FEED_HOST
              ? "staging"
              : "override",
      };
    };
    for (const url of [
      PPM_PRODUCTION_FEED_URL,
      PPM_STAGING_FEED_URL,
      `${PPM_PRODUCTION_FEED_URL}&x=1`,
      PPM_PRODUCTION_FEED_URL.replace("wss://", "wss://user:pw@"),
      PPM_PRODUCTION_FEED_URL.replace("wss://", "ws://"),
      PPM_PRODUCTION_FEED_URL.replace(".com/", ".com:8443/"),
      PPM_PRODUCTION_FEED_URL.replace("pandora", "PANDORA"),
      PPM_PRODUCTION_FEED_URL.replace(
        "pandora.ganchrow.com",
        "pandora.ganchrow.com.evil.example",
      ),
      PPM_PRODUCTION_FEED_URL.replace("wss://", "wss://pandora.ganchrow.com@"),
      PPM_STAGING_FEED_URL.replace("spandora", "xspandora"),
      `${PPM_STAGING_FEED_URL} `,
      `wss://pandora.ganchrow.com:443/socket.io/?EIO=4&transport=websocket`,
    ]) {
      expect(classifyPpmFeedUrl(url)).toEqual(viaUrl(url));
    }
    expect(classifyPpmFeedUrl(PPM_PRODUCTION_FEED_URL).tier).toBe("production");
    expect(classifyPpmFeedUrl(PPM_STAGING_FEED_URL).tier).toBe("staging");
    expect(
      classifyPpmFeedUrl(
        PPM_PRODUCTION_FEED_URL.replace(
          "wss://",
          "wss://pandora.ganchrow.com@",
        ),
      ).tier,
    ).toBe("production"); // host parsing, as before: the host is what follows the "@"
  });

  test("an unparseable URL throws instead of being guessed", () => {
    expect(() => classifyPpmFeedUrl("not a url")).toThrow(PpmFeedError);
    expect(classifyPpmFeedUrl("wss://PANDORA.ganchrow.com/x").tier).toBe(
      "production",
    );
  });
});

describe("coefficient frames -> canonical ticks", () => {
  test("object-shaped c with a live [home, away] score pair", () => {
    const bytes = gz(FIXTURE.frames.liveObject);
    const { payload, ticks } = decodeCoefficientTicks(bytes);
    expect(payload.eventId).toBe("SYNTH_EVENT_1");
    expect(payload.coefficients).toEqual([]);
    expect(payload.live).toEqual({
      period: 2,
      homeScore: 3,
      awayScore: 1,
      clockSec: 1520,
      updatedAtMs: 1_790_000_000_000,
    });
    // The worker's decoder reads the same `m` the same way: no score-order drift.
    const snapshot = extractScoreSnapshot(decodePpmFrame(bytes).payload!);
    expect([snapshot.homeScore, snapshot.awayScore]).toEqual([3, 1]);
    expect(
      ticks.map((t) => [t.period, t.marketId, t.outcome, t.prices]),
    ).toEqual([
      ["m", "101", "1", [1.91]],
      ["m", "101", "2", [1.95, 2.0]],
      ["m", "102", "over", [1.87]],
      ["h1", "201", "1", [2.4]],
    ]);
    for (const tick of ticks) {
      expect(tick).toMatchObject({
        eventId: "SYNTH_EVENT_1",
        source: "market",
        homeScore: 3,
        awayScore: 1,
        livePeriod: 2,
      });
    }
  });

  test("array-shaped c becomes vector ticks keyed by index", () => {
    const { payload, ticks } = decodeCoefficientTicks(
      gz(FIXTURE.frames.liveArray),
    );
    expect(payload.markets).toEqual([]);
    expect(ticks).toEqual([
      {
        eventId: "SYNTH_EVENT_2",
        source: "vector",
        period: null,
        marketId: null,
        outcome: "0",
        prices: [1.8],
        homeScore: 0,
        awayScore: 2,
        livePeriod: 1,
        clockSec: 600,
        updatedAtMs: 1_790_000_000_500,
      },
      {
        eventId: "SYNTH_EVENT_2",
        source: "vector",
        period: null,
        marketId: null,
        outcome: "1",
        prices: [2.05],
        homeScore: 0,
        awayScore: 2,
        livePeriod: 1,
        clockSec: 600,
        updatedAtMs: 1_790_000_000_500,
      },
    ]);
  });

  test("prematch m: null with an empty c yields no ticks and no live state", () => {
    const { payload, ticks } = decodeCoefficientTicks(
      gz(FIXTURE.frames.prematchEmpty),
    );
    expect(payload.live).toBeNull();
    expect(ticks).toEqual([]);
  });

  test("a frame without an event id is a decode error, not an empty tick list", () => {
    expect(() => decodeCoefficientTicks(gz({ isDiff: true }))).toThrow(
      /missing its event id/,
    );
  });
});

describe("allow-listed report requests", () => {
  test("getBetReport carries the chosen proven dateFilterBy and passes the guard", () => {
    for (const dateFilterBy of BET_REPORT_DATE_FILTERS) {
      const request = buildReadonlyBetReportRequest({
        ...WINDOW,
        dateFilterBy,
        agentId: "synth_agent_a",
      });
      expect(request).toMatchObject({
        method: "POST",
        url: MANAGER_AJAX_URL,
        routeId: "getBetReport",
      });
      expect(request.body).toMatchObject({
        action: "getBetReport",
        agent: "SYNTH_AGENT_A",
        from: WINDOW.fromEpochSec,
        to: WINDOW.toEpochSec,
        dateFilterBy,
        sId: "",
        period: null,
        group: null,
      });
    }
  });

  test("betTime and unset bases are refused before any request exists", () => {
    expect(() =>
      buildReadonlyBetReportRequest({
        ...WINDOW,
        // @ts-expect-error betTime is a hash-route value, never a body value
        dateFilterBy: "betTime",
      }),
    ).toThrow(DateFilterByError);
    expect(() =>
      buildReadonlyBetReportRequest({
        ...WINDOW,
        // @ts-expect-error the basis is required; there is no silent default here
        dateFilterBy: undefined,
      }),
    ).toThrow(DateFilterByError);
    expect(() =>
      buildReadonlyBetReportRequest({
        fromEpochSec: 10,
        toEpochSec: 5,
        dateFilterBy: "calcTime",
      }),
    ).toThrow(RangeError);
  });

  test("the guard itself refuses a getBetReport body with an unproven basis", () => {
    expect(() =>
      assertManagerRequestAllowed({
        method: "POST",
        url: MANAGER_AJAX_URL,
        body: { action: "getBetReport", dateFilterBy: "betTime" },
      }),
    ).toThrow(/dateFilterBy "betTime" is not calcTime or logTime/);
  });

  test("write actions, log reads and unlisted routes throw before fetch runs", async () => {
    let fetched = 0;
    const guarded = guardManagerFetch(async () => {
      fetched += 1;
      return new Response("{}");
    });
    const refused = [
      { url: MANAGER_AJAX_URL, body: { action: "settleBet" } },
      { url: MANAGER_AJAX_URL, body: { action: "getBetLog" } },
      { url: MANAGER_AJAX_URL, body: { action: "updateLimits" } },
      {
        url: "https://plive.sportswidgets.pro/api/Log/entries",
        body: { action: "getBetReport" },
      },
      {
        url: "https://plive.sportswidgets.pro/manager-tools/unlisted.php",
        body: { action: "getBetReport" },
      },
    ];
    for (const { url, body } of refused) {
      await expect(
        guarded(url, { method: "POST", body: JSON.stringify(body) }),
      ).rejects.toThrow(EndpointNotAllowedError);
    }
    expect(fetched).toBe(0);
  });

  test("summary-report GET needs an explicit agent and partner id", () => {
    const request = buildReadonlySummaryReportRequest({
      ...WINDOW,
      agent: "synth_agent_a",
      partnerId: "999",
    });
    expect(request.routeId).toBe("reports");
    const url = new URL(request.url);
    expect(url.pathname).toBe("/manager-tools/reports/");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      agent: "SYNTH_AGENT_A",
      from: String(WINDOW.fromEpochSec),
      to: String(WINDOW.toEpochSec),
      kind: "summary-report",
      partnerId: "999",
    });
    expect(() =>
      buildReadonlySummaryReportRequest({
        ...WINDOW,
        agent: " ",
        partnerId: "999",
      }),
    ).toThrow(/needs an agent/);
    expect(() =>
      buildReadonlySummaryReportRequest({
        ...WINDOW,
        agent: "SYNTH_AGENT_A",
        partnerId: "",
      }),
    ).toThrow(/partnerId/);
  });

  test("summary-report URL is byte-identical to the URL-builder form, plain agent or not", () => {
    const viaUrl = (agent: string, partnerId: string) => {
      const url = new URL(
        "https://plive.sportswidgets.pro/manager-tools/reports/",
      );
      url.searchParams.set("agent", agent.trim().toUpperCase());
      url.searchParams.set("from", String(WINDOW.fromEpochSec));
      url.searchParams.set("to", String(WINDOW.toEpochSec));
      url.searchParams.set("kind", "summary-report");
      url.searchParams.set("partnerId", partnerId);
      return url.toString();
    };
    for (const agent of [
      "synth_agent_a",
      " SYNTH-AGENT-A1 ",
      "a",
      "synth agent",
      "synth+agent",
      "synth&kind=users-report",
      "synth%41",
      "synth#frag",
      "synth.agent",
      "synth/../agent",
      "sýnth",
      "a=b",
    ]) {
      for (const partnerId of ["118", "0", "00042"]) {
        const request = buildReadonlySummaryReportRequest({
          ...WINDOW,
          agent,
          partnerId,
        });
        expect(request.url).toBe(viaUrl(agent, partnerId));
        expect(request.routeId).toBe("reports");
        // A smuggled parameter never becomes a second kind or an action.
        const parsed = new URL(request.url);
        expect(parsed.searchParams.getAll("kind")).toEqual(["summary-report"]);
        expect(parsed.searchParams.has("action")).toBe(false);
        expect(parsed.searchParams.get("agent")).toBe(
          agent.trim().toUpperCase(),
        );
      }
    }
    expect(() =>
      buildReadonlySummaryReportRequest({
        ...WINDOW,
        agent: "SYNTH_AGENT_A",
        partnerId: "118&action=getBetLog",
      }),
    ).toThrow(/partnerId must be digits/);
    expect(() =>
      buildReadonlySummaryReportRequest({
        fromEpochSec: 1.5,
        toEpochSec: WINDOW.toEpochSec,
        agent: "SYNTH_AGENT_A",
        partnerId: "118",
      }),
    ).toThrow();
  });

  test("downline expansion plans one guarded exact-agent request per code", async () => {
    const resolver = createDownlineResolver({ loader: () => FIXTURE.downline });
    const plan = await planReadonlyDownlineBetReports(
      "synth_master",
      resolver,
      {
        ...WINDOW,
        dateFilterBy: "logTime",
      },
    );
    expect(plan.map((entry) => entry.agentCode)).toEqual([
      "SYNTH_MASTER",
      "SYNTH_AGENT_A",
      "SYNTH_AGENT_A1",
      "SYNTH_AGENT_B",
    ]);
    for (const { agentCode, request } of plan) {
      expect(request.routeId).toBe("getBetReport");
      expect(request.body.agent).toBe(agentCode);
      expect(request.body.dateFilterBy).toBe("logTime");
    }
    await expect(
      planReadonlyDownlineBetReports("SYNTH_UNKNOWN", resolver, {
        ...WINDOW,
        dateFilterBy: "calcTime",
      }),
    ).rejects.toThrow(DownlineSourceError);
  });
});

describe("report normalization and reconciliation", () => {
  test("ticket stake vs action and player- vs book-positive, per ticket", () => {
    const [straight, parlay, push, pending] = [
      FIXTURE.betReportRows[0]!,
      FIXTURE.betReportRows[1]!,
      FIXTURE.betReportRows[4]!,
      FIXTURE.betReportRows[5]!,
    ].map(readBetReportTicket);
    // Favourite straight: action is the smaller to-win, the player won.
    expect(straight).toMatchObject({
      ticketStake: 15_000n,
      toWin: 10_000n,
      actionAmount: 10_000n,
      playerNet: 10_000n,
      bookProfit: -10_000n,
    });
    // Parlay: action is the stake, the player lost, the book is up.
    expect(parlay).toMatchObject({
      ticketStake: 3_000n,
      actionAmount: 3_000n,
      playerNet: -3_000n,
      bookProfit: 3_000n,
    });
    // Push: graded at zero on both sides.
    expect(push).toMatchObject({
      actionAmount: 4_545n,
      playerNet: 0n,
      bookProfit: 0n,
    });
    // Pending: no result on either side, never coerced to zero.
    expect(pending).toMatchObject({
      actionAmount: 2_000n,
      playerNet: null,
      bookProfit: null,
    });
  });

  test("a parlay's leg rows count as one ticket and the pull reconciles to the cent", () => {
    const result = reconcileBetReportWithSummary(
      FIXTURE.betReportRows,
      FIXTURE.summaryRows,
    );
    expect(result.betReport as unknown).toEqual({
      ticketCount: 4,
      legRowCount: 6,
      ticketStake: 25_000n,
      actionAmount: 19_545n,
      toWin: 36_145n,
      bookProfit: -7_000n,
      playerNet: 7_000n,
      gradedTicketCount: 3,
    });
    expect(result.summary).toMatchObject({
      rowCount: 2,
      ticketStake: 25_000n,
      actionAmount: 19_545n,
      toWin: 36_145n,
      bookProfit: -7_000n,
    });
    expect(result.deltas).toEqual({
      ticketStake: 0n,
      actionAmount: 0n,
      toWin: 0n,
      bookProfit: 0n,
    });
    expect(result.matches).toBe(true);
  });

  test("a player-positive profit or a stake-as-action summary shows up as a delta", () => {
    const signFlipped = FIXTURE.summaryRows.map((row) => ({
      ...row,
      profit: -row.profit,
    }));
    const flipped = reconcileBetReportWithSummary(
      FIXTURE.betReportRows,
      signFlipped,
    );
    expect(flipped.matches).toBe(false);
    expect(flipped.deltas.bookProfit).toBe(14_000n);

    const stakeAsAction = FIXTURE.summaryRows.map((row) => ({
      ...row,
      bet: row.risk,
    }));
    const mixed = reconcileBetReportWithSummary(
      FIXTURE.betReportRows,
      stakeAsAction,
    );
    expect(mixed.matches).toBe(false);
    expect(mixed.deltas.actionAmount).toBe(5_455n);
    expect(mixed.deltas.ticketStake).toBe(0n);
  });

  test("legs of one ticket that disagree are refused, not averaged", () => {
    const rows = [
      ...FIXTURE.betReportRows,
      { ...FIXTURE.betReportRows[1]!, bet: "31.00" },
    ];
    expect(() =>
      reconcileBetReportWithSummary(rows, FIXTURE.summaryRows),
    ).toThrow(/disagree/);
  });
});
