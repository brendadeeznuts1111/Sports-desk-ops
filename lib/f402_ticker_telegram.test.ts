import { describe, expect, test } from "bun:test";

import type { F402Probe, F402TickerRow } from "./f402_ingest.ts";
import {
  WatchedTickerTracker,
  clipTickerHtml,
  discoverTelegramChats,
  formatTickerRowHtml,
  isValidTelegramChatId,
  parseWatchLogins,
  pollWatchedTickerOnce,
  sendTickerTelegramMessage,
  sessionRefreshBackoffMs,
  watchedRowKey,
  type TelegramSendResult,
} from "./f402_ticker_telegram.ts";

function row(overrides: Partial<F402TickerRow> = {}): F402TickerRow {
  return {
    login: "RF2003",
    customerId: "RF2003",
    agentId: "BILLY666",
    agentLogin: "BILLY666",
    ticketWriter: "Internet",
    wagerNumber: "9101",
    ticketNumber: "",
    wagerType: "P",
    shortDesc:
      "S:Basketball #540 Lakers -5.5 / Game / Spread / Lakers -5.5\r\nS:Hockey #12 Bruins ML / Game / Moneyline / Bruins",
    insertedAt: "2026-12-09 14:32:11",
    vip: "",
    amountWagered: 3500,
    toWinAmount: 2188,
    volumeAmount: 3500,
    ...overrides,
  };
}

function probeReturning(
  rows: readonly F402TickerRow[],
  error: string | null = null,
): (wagerNumber: string) => Promise<F402Probe> {
  return async () => ({
    endpoint: "test",
    httpStatus: error === null ? 200 : 500,
    rows: rows.length,
    fields: [],
    ticks: rows,
    durationMs: 0,
    fetchedAtIso: new Date().toISOString(),
    error,
  });
}

describe("parseWatchLogins", () => {
  test("normalizes case, trims, and de-duplicates", () => {
    expect(parseWatchLogins(" rf2003, BGD101 ,RF2003  mj102 ")).toEqual([
      "RF2003",
      "BGD101",
      "MJ102",
    ]);
  });

  test("accepts an array of specs", () => {
    expect(parseWatchLogins(["a1,b2", "C3"])).toEqual(["A1", "B2", "C3"]);
  });

  test("fails closed on an empty or invalid list", () => {
    expect(() => parseWatchLogins("")).toThrow("no watched logins");
    expect(() => parseWatchLogins(undefined)).toThrow("no watched logins");
    expect(() => parseWatchLogins("BAD LOGIN!")).toThrow(
      "invalid watched login",
    );
  });
});

describe("formatTickerRowHtml", () => {
  test("carries login, wager, money, and every leg, HTML-escaped", () => {
    const html = formatTickerRowHtml(
      row({
        login: "A<B",
        shortDesc: "Team <script> & Co -5.5 / Game / Spread / Pick",
      }),
    );
    expect(html).toContain("<code>A&lt;B</code>");
    expect(html).toContain("Team &lt;script&gt; &amp; Co");
    expect(html).not.toContain("<script>");
    expect(html).toContain("$3,500");
    expect(html).toContain("$2,188");
    expect(html).toContain("<code>9101</code>");
  });

  test("numbers the legs and handles missing money", () => {
    const html = formatTickerRowHtml(
      row({ amountWagered: null, toWinAmount: null, volumeAmount: null }),
    );
    expect(html).toContain("<b>Legs (2):</b>");
    expect(html).toContain("1. ");
    expect(html).toContain("2. ");
    expect(html).toContain("<b>Risk:</b> —");
  });

  test("stays under Telegram's message budget on a long parlay", () => {
    const longLeg = "X".repeat(6000);
    const html = formatTickerRowHtml(row({ shortDesc: longLeg }));
    expect(html.length).toBeLessThanOrEqual(3800);
    expect(html.endsWith("…")).toBe(true);
  });

  test("clipping never severs an entity or tag (audit reproduction)", () => {
    // Audit finding 1: at pad=3551 the old fixed slice ended in a dangling "&amp",
    // which Telegram rejects — and the identical card would fail every retry.
    for (let pad = 3400; pad <= 3800; pad += 1) {
      const html = formatTickerRowHtml(
        row({ shortDesc: `${"Y".repeat(pad)} & <b> ${"Z".repeat(400)}` }),
      );
      const body = html.endsWith("…") ? html.slice(0, -1) : html;
      expect(body).not.toMatch(/&[A-Za-z0-9#]{0,10}$/);
      expect(body.lastIndexOf("<")).toBeLessThanOrEqual(body.lastIndexOf(">"));
    }
  });

  test("clipTickerHtml leaves short text untouched and complete entities intact", () => {
    expect(clipTickerHtml("<b>x</b>")).toBe("<b>x</b>");
    const clipped = clipTickerHtml(`${"A".repeat(3795)}&amp; tail`, 3800);
    expect(clipped.endsWith("…")).toBe(true);
    expect(clipped).not.toMatch(/&[A-Za-z0-9#]{0,10}$/);
  });
});

describe("chat id + session backoff guards", () => {
  test("only numeric Telegram chat ids are valid", () => {
    expect(isValidTelegramChatId("123456789")).toBe(true);
    expect(isValidTelegramChatId("-1001234567890")).toBe(true);
    expect(isValidTelegramChatId(" 42 ")).toBe(true);
    expect(isValidTelegramChatId("@somechannel")).toBe(false);
    expect(isValidTelegramChatId("12a3")).toBe(false);
    expect(isValidTelegramChatId("")).toBe(false);
  });

  test("session refresh backoff grows exponentially and caps at 30 minutes", () => {
    expect(sessionRefreshBackoffMs(0)).toBe(0);
    expect(sessionRefreshBackoffMs(-1)).toBe(0);
    expect(sessionRefreshBackoffMs(1)).toBe(30_000);
    expect(sessionRefreshBackoffMs(2)).toBe(60_000);
    expect(sessionRefreshBackoffMs(3)).toBe(120_000);
    expect(sessionRefreshBackoffMs(100)).toBe(1_800_000);
  });
});

describe("WatchedTickerTracker", () => {
  test("matches logins case-insensitively and skips sentinel channels", () => {
    const tracker = new WatchedTickerTracker(["rf2003"]);
    const rows = [
      row(),
      row({ login: "OTHER9", wagerNumber: "9102" }),
      row({ wagerNumber: "9103", ticketWriter: "ALERT" }),
      row({ wagerNumber: "9104", ticketWriter: "BLOCKED" }),
    ];
    expect(tracker.watchedRows(rows).map((r) => r.wagerNumber)).toEqual([
      "9101",
    ]);
  });

  test("first drain is a silent baseline; later drains report only new rows", () => {
    const tracker = new WatchedTickerTracker(["RF2003"]);
    expect(tracker.newWatchedRows([row()])).toEqual([]);
    expect(tracker.seenCount).toBe(1);
    expect(tracker.newWatchedRows([row()])).toEqual([]);
    const fresh = row({ wagerNumber: "9200" });
    expect(tracker.newWatchedRows([row(), fresh])).toEqual([fresh]);
  });

  test("publishBaseline returns the first drain's watched rows", () => {
    const tracker = new WatchedTickerTracker(["RF2003"], {
      publishBaseline: true,
    });
    expect(tracker.newWatchedRows([row()]).map((r) => r.wagerNumber)).toEqual([
      "9101",
    ]);
  });

  test("watchedRowKey distinguishes channels for the same wager", () => {
    expect(watchedRowKey(row())).not.toBe(
      watchedRowKey(row({ ticketWriter: "ALERT" })),
    );
  });
});

describe("pollWatchedTickerOnce", () => {
  test("sends only new watched rows after the baseline, committing each on success", async () => {
    const sent: string[] = [];
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      sent.push(r.wagerNumber);
      return { ok: true, messageId: 1 };
    };
    const tracker = new WatchedTickerTracker(["RF2003"]);

    const baseline = await pollWatchedTickerOnce({
      probe: probeReturning([
        row(),
        row({ login: "OTHER9", wagerNumber: "1" }),
      ]),
      tracker,
      send,
    });
    expect(baseline.status).toBe("baseline");
    expect(sent).toEqual([]);

    const fresh = row({ wagerNumber: "9300" });
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([row(), fresh]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(outcome.status).toBe("sent");
    expect(sent).toEqual(["9300"]);

    // Same drain again: nothing re-sends.
    const again = await pollWatchedTickerOnce({
      probe: probeReturning([row(), fresh]),
      tracker,
      watermark: 9300,
      send,
    });
    expect(again.status).toBe("noop");
    expect(sent).toEqual(["9300"]);
  });

  test("a failed send is not committed and retries on the next poll", async () => {
    const tracker = new WatchedTickerTracker(["RF2003"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });

    const fresh = row({ wagerNumber: "9400" });
    let attempts = 0;
    const flaky = async (): Promise<TelegramSendResult> => {
      attempts += 1;
      return attempts === 1
        ? { ok: false, error: "rate_limited", retryAfterSec: 7 }
        : { ok: true };
    };
    const failed = await pollWatchedTickerOnce({
      probe: probeReturning([fresh]),
      tracker,
      watermark: 9101,
      send: flaky,
    });
    expect(failed.status).toBe("send_failed");
    if (failed.status === "send_failed") {
      expect(failed.retryAfterSec).toBe(7);
      expect(failed.failedWagerNumber).toBe("9400");
    }

    const retried = await pollWatchedTickerOnce({
      probe: probeReturning([fresh]),
      tracker,
      watermark: 9400,
      send: flaky,
    });
    expect(retried.status).toBe("sent");
    expect(attempts).toBe(2);
  });

  test("a drain error sends nothing and advances nothing", async () => {
    const tracker = new WatchedTickerTracker(["RF2003"]);
    let sends = 0;
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([], "HTTP 500"),
      tracker,
      watermark: 42,
      send: async () => {
        sends += 1;
        return { ok: true };
      },
    });
    expect(outcome.status).toBe("error");
    expect(outcome.watermark).toBe(42);
    expect(sends).toBe(0);
    expect(tracker.baselineEstablished).toBe(false);
  });

  test("a content-class send failure does not block later rows in the batch", async () => {
    const tracker = new WatchedTickerTracker(["RF2003"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });

    const bad = row({ wagerNumber: "9500" });
    const good = row({ wagerNumber: "9501" });
    const sent: string[] = [];
    let badAttempts = 0;
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      if (r.wagerNumber === "9500") {
        badAttempts += 1;
        return badAttempts === 1
          ? { ok: false, error: "Bad Request: can't parse entities" }
          : { ok: true };
      }
      sent.push(r.wagerNumber);
      return { ok: true };
    };

    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([bad, good]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      expect(outcome.sent).toBe(1);
      expect(outcome.failedWagerNumber).toBe("9500");
    }
    // The good row after the bad one was still delivered and committed.
    expect(sent).toEqual(["9501"]);

    // Next poll: the bad row retries (now succeeds); the good row is not resent.
    const retry = await pollWatchedTickerOnce({
      probe: probeReturning([bad, good]),
      tracker,
      watermark: 9501,
      send,
    });
    expect(retry.status).toBe("sent");
    expect(sent).toEqual(["9501"]);
    expect(badAttempts).toBe(2);
  });

  test("a 429 stops the batch instead of burning the rate budget", async () => {
    const tracker = new WatchedTickerTracker(["RF2003"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });

    const attempted: string[] = [];
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([
        row({ wagerNumber: "9600" }),
        row({ wagerNumber: "9601" }),
      ]),
      tracker,
      watermark: 9101,
      send: async (r) => {
        attempted.push(r.wagerNumber);
        return { ok: false, error: "rate_limited", retryAfterSec: 9 };
      },
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      expect(outcome.retryAfterSec).toBe(9);
      expect(outcome.sent).toBe(0);
    }
    expect(attempted).toEqual(["9600"]);
  });

  test("publishBaseline sends the first drain's watched rows", async () => {
    const tracker = new WatchedTickerTracker(["RF2003"], {
      publishBaseline: true,
    });
    const sent: string[] = [];
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([
        row(),
        row({ login: "OTHER9", wagerNumber: "5" }),
      ]),
      tracker,
      send: async (r) => {
        sent.push(r.wagerNumber);
        return { ok: true };
      },
    });
    expect(outcome.status).toBe("baseline");
    expect(sent).toEqual(["9101"]);
  });
});

describe("sendTickerTelegramMessage", () => {
  test("posts HTML to the dedicated bot and returns the message id", async () => {
    let url = "";
    let body = "";
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      url = String(input);
      body = String(init?.body);
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 77 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const result = await sendTickerTelegramMessage("<b>x</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      fetchFn,
    });
    expect(result).toEqual({ ok: true, messageId: 77 });
    expect(url).toBe("https://api.telegram.org/botTESTTOKEN/sendMessage");
    expect(JSON.parse(body)).toMatchObject({
      chat_id: "123",
      parse_mode: "HTML",
    });
  });

  test("429 surfaces retry_after; missing credentials fail closed without a request", async () => {
    const limited = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "1",
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            parameters: { retry_after: 12 },
          }),
          { status: 429 },
        )) as unknown as typeof fetch,
    });
    expect(limited).toEqual({
      ok: false,
      error: "rate_limited",
      retryAfterSec: 12,
    });

    let called = false;
    const unconfigured = await sendTickerTelegramMessage("x", {
      botToken: "",
      chatId: "",
      fetchFn: (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(unconfigured.ok).toBe(false);
    expect(called).toBe(false);
  });

  test("an invalid (non-numeric) chat id fails closed without a request", async () => {
    let called = false;
    const result = await sendTickerTelegramMessage("<b>x</b>", {
      botToken: "T",
      chatId: "@somechannel",
      fetchFn: (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: false, error: "invalid_chat_id" });
    expect(called).toBe(false);
  });
});

describe("discoverTelegramChats", () => {
  test("reports the chats that messaged the bot, de-duplicated", async () => {
    const chats = await discoverTelegramChats({
      botToken: "T",
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                message: {
                  chat: { id: 555, type: "private" },
                  from: { username: "op" },
                  text: "/start",
                },
              },
              {
                message: {
                  chat: { id: 555, type: "private" },
                  from: { username: "op" },
                  text: "hi",
                },
              },
              { callback_query: { id: "x" } },
            ],
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    expect(chats).toEqual([
      {
        chatId: "555",
        chatType: "private",
        fromUsername: "op",
        text: "/start",
      },
    ]);
  });
});
