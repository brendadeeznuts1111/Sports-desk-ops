import { describe, expect, test } from "bun:test";

import type { F402Probe, F402TickerRow } from "./f402_ingest.ts";
import {
  RepeatedLogCoalescer,
  SessionBackoffProbe,
  WatchedTickerTracker,
  clipTickerHtml,
  discoverTelegramChats,
  formatTickerRowHtml,
  isValidTelegramChatId,
  parseWatchLogins,
  pollWatchedTickerOnce,
  resolveTelegramApiBase,
  sendTickerTelegramMessage,
  sessionRefreshBackoffMs,
  watchedRowKey,
  type TelegramSendResult,
} from "./f402_ticker_telegram.ts";

function row(overrides: Partial<F402TickerRow> = {}): F402TickerRow {
  return {
    login: "WATCH01",
    customerId: "WATCH01",
    agentId: "AGENT01",
    agentLogin: "AGENT01",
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

/**
 * Independent well-formedness check for clipped Telegram HTML, written from the
 * Telegram side of the contract rather than mirroring the implementation's
 * backtracking regex: every `&` must open a known entity terminated by `;`,
 * every `<` must close with `>`, and no surrogate may be lone. If Bun's
 * escapeHTML ever emits a new entity form, this fails loudly instead of the
 * clip and the test passing on the same shared assumption.
 */
const KNOWN_ENTITIES: ReadonlySet<string> = new Set([
  "&amp;",
  "&lt;",
  "&gt;",
  "&quot;",
  "&#x27;",
  "&#39;",
]);

function isWellFormedHtml(html: string): boolean {
  for (let i = 0; i < html.length; i += 1) {
    const code = html.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = html.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return false;
    if (html[i] === "&") {
      const semi = html.indexOf(";", i);
      if (semi === -1 || !KNOWN_ENTITIES.has(html.slice(i, semi + 1))) {
        return false;
      }
      i = semi;
    } else if (html[i] === "<") {
      const gt = html.indexOf(">", i);
      if (gt === -1) return false;
      i = gt;
    }
  }
  return true;
}

describe("parseWatchLogins", () => {
  test("normalizes case, trims, and de-duplicates", () => {
    expect(parseWatchLogins(" watch01, WATCH02 ,WATCH01  watch03 ")).toEqual([
      "WATCH01",
      "WATCH02",
      "WATCH03",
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
    expect(html).toContain("<b>Account:</b> A&lt;B");
    expect(html).toContain("Team &lt;script&gt; &amp; Co");
    expect(html).not.toContain("<script>");
    expect(html).toContain("$3,500");
    expect(html).toContain("$2,188");
    expect(html).toContain("<b>Wager:</b> 9101");
  });

  test("renders as one expandable blockquote card with aligned label rows", () => {
    const html = formatTickerRowHtml(row());
    expect(html.startsWith("<blockquote expandable>")).toBe(true);
    expect(html.endsWith("</blockquote>")).toBe(true);
    expect(html).toContain("<b>LIVE BET</b>");
    expect(html).toContain("<b>Placed At:</b> 2026-12-09 14:32:11");
    expect(html).toContain("<b>Risk:</b> $3,500");
    expect(html).toContain("<b>To Win:</b> $2,188");
    expect(html).toContain("<b>Volume:</b> $3,500");
  });

  test("numbers the legs and handles missing money", () => {
    const html = formatTickerRowHtml(
      row({ amountWagered: null, toWinAmount: null, volumeAmount: null }),
    );
    expect(html).toContain("<b>Legs (2)</b>");
    expect(html).toContain("1. ");
    expect(html).toContain("2. ");
    expect(html).toContain("<b>Risk:</b> —");
  });

  test("stays under Telegram's message budget on a long parlay", () => {
    const longLeg = "X".repeat(6000);
    const html = formatTickerRowHtml(row({ shortDesc: longLeg }));
    expect(html.length).toBeLessThanOrEqual(3800);
    expect(html.endsWith("…</blockquote>")).toBe(true);
  });

  test("clipped cards stay tag-balanced at every clip boundary (audit reproduction)", () => {
    // Audit finding 1: clipping dropped the closing </blockquote>, so every
    // over-budget card was rejected by Telegram and retried forever.
    for (let pad = 3400; pad <= 3950; pad += 1) {
      const html = formatTickerRowHtml(
        row({ shortDesc: `${"Y".repeat(pad)} & <b> ${"Z".repeat(400)}` }),
      );
      expect(html.startsWith("<blockquote expandable>")).toBe(true);
      expect(html.endsWith("</blockquote>")).toBe(true);
      expect((html.match(/<\/blockquote>/g) ?? []).length).toBe(1);
    }
  });

  test("clipping never severs an entity or tag (audit reproduction)", () => {
    // Audit finding 1: at pad=3551 the old fixed slice ended in a dangling "&amp",
    // which Telegram rejects — and the identical card would fail every retry.
    // Well-formedness is judged by the independent validator above, not by
    // re-running the implementation's own boundary regex.
    expect(isWellFormedHtml(formatTickerRowHtml(row()))).toBe(true);
    for (let pad = 3400; pad <= 3800; pad += 1) {
      const html = formatTickerRowHtml(
        row({ shortDesc: `${"Y".repeat(pad)} & <b>😀 ${"Z".repeat(400)}` }),
      );
      const body = html.endsWith("…") ? html.slice(0, -1) : html;
      expect(isWellFormedHtml(body)).toBe(true);
    }
  });

  test("clipTickerHtml leaves short text untouched and complete entities intact", () => {
    expect(clipTickerHtml("<b>x</b>")).toBe("<b>x</b>");
    const clipped = clipTickerHtml(`${"A".repeat(3795)}&amp; tail`, 3800);
    expect(clipped.endsWith("…")).toBe(true);
    expect(isWellFormedHtml(clipped.slice(0, -1))).toBe(true);
  });

  test("clipTickerHtml degenerate budgets: result never exceeds the budget", () => {
    expect(clipTickerHtml("hello", 0)).toBe("");
    expect(clipTickerHtml("hello", -5)).toBe("");
    expect(clipTickerHtml("hello", Number.NaN)).toBe("");
    expect(clipTickerHtml("hello", 1)).toBe("…");
    expect(clipTickerHtml("hi", 5)).toBe("hi");
    const fractional = clipTickerHtml("hello", 3.9);
    expect(fractional.length).toBeLessThanOrEqual(3);
    expect(fractional.endsWith("…")).toBe(true);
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
    const tracker = new WatchedTickerTracker(["watch01"]);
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
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    expect(tracker.newWatchedRows([row()])).toEqual([]);
    expect(tracker.seenCount).toBe(1);
    expect(tracker.newWatchedRows([row()])).toEqual([]);
    const fresh = row({ wagerNumber: "9200" });
    expect(tracker.newWatchedRows([row(), fresh])).toEqual([fresh]);
  });

  test("publishBaseline returns the first drain's watched rows", () => {
    const tracker = new WatchedTickerTracker(["WATCH01"], {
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

describe("pollWatchedTickerOnce sender faults", () => {
  test("a throwing sender is a transport fault: batch stops, row retries next poll", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    const attempted: string[] = [];
    let shouldThrow = true;
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      attempted.push(r.wagerNumber);
      if (shouldThrow) throw new Error("sender exploded");
      return { ok: true };
    };
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([
        row({ wagerNumber: "9102" }),
        row({ wagerNumber: "9103" }),
      ]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      expect(outcome.error).toBe("sender exploded");
      expect(outcome.failedWagerNumber).toBe("9102");
      expect(outcome.sent).toBe(0);
    }
    // Transport-class: the second row was never attempted.
    expect(attempted).toEqual(["9102"]);

    shouldThrow = false;
    const retry = await pollWatchedTickerOnce({
      probe: probeReturning([
        row({ wagerNumber: "9102" }),
        row({ wagerNumber: "9103" }),
      ]),
      tracker,
      watermark: outcome.watermark,
      send,
    });
    expect(retry.status).toBe("sent");
    expect(attempted).toEqual(["9102", "9102", "9103"]);
  });

  test("credential-shaped sender errors are scrubbed before surfacing", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([row({ wagerNumber: "9105" })]),
      tracker,
      watermark: 9101,
      send: async () => {
        throw new Error(
          "POST https://api.telegram.org/bot123456:SECRETTOKEN/sendMessage failed Authorization: Bearer abcdefghij session=xyz98765",
        );
      },
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      expect(outcome.error).not.toContain("SECRETTOKEN");
      expect(outcome.error).not.toContain("abcdefghij");
      expect(outcome.error).not.toContain("xyz98765");
    }
  });

  test("a non-Error throw from the sender is stringified, not propagated", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([row({ wagerNumber: "9104" })]),
      tracker,
      watermark: 9101,
      send: async () => {
        throw "plain string failure";
      },
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      expect(outcome.error).toBe("plain string failure");
    }
  });
});

describe("pollWatchedTickerOnce malformed-wager handoff (cross-seam)", () => {
  test("non-numeric wagerNumber alerts once, then commits without freezing", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    const sent: string[] = [];
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      sent.push(r.wagerNumber);
      return { ok: true };
    };
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send,
    });
    const bad = row({ wagerNumber: "ABC123" });
    const first = await pollWatchedTickerOnce({
      probe: probeReturning([bad]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(first.status).toBe("sent");
    expect(sent).toEqual(["ABC123"]);
    const second = await pollWatchedTickerOnce({
      probe: probeReturning([bad]),
      tracker,
      watermark: first.watermark,
      send,
    });
    expect(second.status).toBe("noop");
    expect(sent).toEqual(["ABC123"]);
  });

  test("overflow wagerNumber alerts once, then commits without freezing", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    const sent: string[] = [];
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      sent.push(r.wagerNumber);
      return { ok: true };
    };
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send,
    });
    const big = row({ wagerNumber: "9999999999" });
    const first = await pollWatchedTickerOnce({
      probe: probeReturning([big]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(first.status).toBe("sent");
    expect(sent).toEqual(["9999999999"]);
    const second = await pollWatchedTickerOnce({
      probe: probeReturning([big]),
      tracker,
      watermark: first.watermark,
      send,
    });
    expect(second.status).toBe("noop");
    expect(sent).toEqual(["9999999999"]);
  });

  test("mixed page: valid rows alert, watermark advances, malformed does not re-alert", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    const sent: string[] = [];
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      sent.push(r.wagerNumber);
      return { ok: true };
    };
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send,
    });
    const bad = row({ wagerNumber: "XYZ9" });
    const good = row({ wagerNumber: "9200" });
    const first = await pollWatchedTickerOnce({
      probe: probeReturning([bad, good]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(first.status).toBe("sent");
    expect(first.watermark).toBe(9200);
    expect(sent).toEqual(expect.arrayContaining(["XYZ9", "9200"]));
    const second = await pollWatchedTickerOnce({
      probe: probeReturning([bad, good]),
      tracker,
      watermark: first.watermark,
      send,
    });
    expect(second.status).toBe("noop");
    expect(sent.filter((w) => w === "XYZ9")).toHaveLength(1);
  });
});

describe("pollWatchedTickerOnce", () => {
  test("sends only new watched rows after the baseline, committing each on success", async () => {
    const sent: string[] = [];
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      sent.push(r.wagerNumber);
      return { ok: true, messageId: 1 };
    };
    const tracker = new WatchedTickerTracker(["WATCH01"]);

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
    const tracker = new WatchedTickerTracker(["WATCH01"]);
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
    const tracker = new WatchedTickerTracker(["WATCH01"]);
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
    const tracker = new WatchedTickerTracker(["WATCH01"]);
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
    const tracker = new WatchedTickerTracker(["WATCH01"]);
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

  test("mixed failures still surface the batch's retryAfterSec", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });

    const attempted: string[] = [];
    const byWager: Record<string, TelegramSendResult> = {
      "9700": { ok: false, error: "Bad Request: can't parse entities" },
      "9701": { ok: false, error: "rate_limited", retryAfterSec: 42 },
      "9702": { ok: true },
    };
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([
        row({ wagerNumber: "9700" }),
        row({ wagerNumber: "9701" }),
        row({ wagerNumber: "9702" }),
      ]),
      tracker,
      watermark: 9101,
      send: async (r) => {
        attempted.push(r.wagerNumber);
        return byWager[r.wagerNumber]!;
      },
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      // The named failure is still the first (content) one…
      expect(outcome.failedWagerNumber).toBe("9700");
      // …but the 429's backoff must survive for the caller's sleep.
      expect(outcome.retryAfterSec).toBe(42);
      expect(outcome.sent).toBe(0);
    }
    expect(attempted).toEqual(["9700", "9701"]);
  });

  test("a transport-class failure stops the batch (no per-row retries into an outage)", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });

    const attempted: string[] = [];
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([
        row({ wagerNumber: "9800" }),
        row({ wagerNumber: "9801" }),
      ]),
      tracker,
      watermark: 9101,
      send: async (r) => {
        attempted.push(r.wagerNumber);
        return {
          ok: false,
          error: "fetch failed",
          failureClass: "transport" as const,
        };
      },
    });
    expect(outcome.status).toBe("send_failed");
    expect(attempted).toEqual(["9800"]);
  });

  test("publishBaseline sends the first drain's watched rows", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"], {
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
      failureClass: "rate_limited",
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
    expect(result).toEqual({
      ok: false,
      error: "invalid_chat_id",
      failureClass: "invalid_chat_id",
    });
    expect(called).toBe(false);
  });

  test("network failures are transport-class; Telegram rejections are content-class", async () => {
    const transport = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "123",
      fetchFn: (async () => {
        throw new Error("fetch failed");
      }) as unknown as typeof fetch,
    });
    expect(transport).toEqual({
      ok: false,
      error: "fetch failed",
      failureClass: "transport",
    });

    const content = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "123",
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            description: "Bad Request: can't parse entities",
          }),
          { status: 400 },
        )) as unknown as typeof fetch,
    });
    expect(content).toEqual({
      ok: false,
      error: "Bad Request: can't parse entities",
      failureClass: "content",
    });
  });
});

describe("SessionBackoffProbe", () => {
  const unauthorized = (): F402Probe => ({
    endpoint: "test",
    httpStatus: 401,
    rows: 0,
    fields: [],
    ticks: [],
    durationMs: 0,
    fetchedAtIso: new Date().toISOString(),
    error: "unauthorized",
  });

  test("a refresh that succeeds while the ticker still 401s backs off the next refresh", async () => {
    let nowMs = 1_000_000;
    let refreshCalls = 0;
    let cached: { id: number } | null = { id: 0 };
    const probe = new SessionBackoffProbe<{ id: number }>({
      readSession: () => cached,
      refreshSession: async () => {
        refreshCalls += 1;
        cached = { id: refreshCalls };
        return cached;
      },
      runProbe: async () => unauthorized(),
      now: () => nowMs,
    });

    await probe.probe("0");
    expect(refreshCalls).toBe(1);

    // Same instant: the streak backs off, so no second login attempt.
    await probe.probe("0");
    expect(refreshCalls).toBe(1);
    expect(probe.unauthorizedStreak).toBe(1);

    // Past the first backoff (30s): exactly one more attempt, then backed off again.
    nowMs += 31_000;
    await probe.probe("0");
    expect(refreshCalls).toBe(2);
    await probe.probe("0");
    expect(refreshCalls).toBe(2);
    expect(probe.unauthorizedStreak).toBe(2);
  });

  test("a failing refresh backs off and reports a drain-visible unauthorized result", async () => {
    let nowMs = 1_000_000;
    let refreshCalls = 0;
    const probe = new SessionBackoffProbe<{ id: number }>({
      readSession: () => null,
      refreshSession: async () => {
        refreshCalls += 1;
        throw new Error("F402 live login disabled");
      },
      runProbe: async () => unauthorized(),
      now: () => nowMs,
    });

    const first = await probe.probe("0");
    // The attempted-and-failed refresh names its reason; only a call inside
    // the backoff window (no attempt) reports plain backing-off.
    expect(first.error).toContain("session refresh failed");
    expect(first.error).toContain("F402 live login disabled");
    expect(refreshCalls).toBe(1);

    const second = await probe.probe("0");
    expect(second.error).toContain("backing off");
    expect(refreshCalls).toBe(1);

    nowMs += 31_000;
    await probe.probe("0");
    expect(refreshCalls).toBe(2);
    expect(probe.refreshFailures).toBe(2);
  });

  test("unauthorized results carry HTTP status; refresh failure names its reason", async () => {
    const forbidden = (): F402Probe => ({
      ...unauthorized(),
      httpStatus: 403,
    });

    // Refresh succeeds but the ticker still rejects: status survives.
    const stillForbidden = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async () => forbidden(),
      now: () => 1_000_000,
    });
    const rejected = await stillForbidden.probe("0");
    expect(rejected.error).toContain("HTTP 403");

    // Refresh throws: status and the failure reason both survive.
    const refreshThrows = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => {
        throw new Error("F402 live login disabled");
      },
      runProbe: async () => forbidden(),
      now: () => 1_000_000,
    });
    const failed = await refreshThrows.probe("0");
    expect(failed.error).toContain("HTTP 403");
    expect(failed.error).toContain("session refresh failed");
    expect(failed.error).toContain("F402 live login disabled");
  });

  test("inside the backoff window, probes return synthetic results without network runs", async () => {
    let nowMs = 1_000_000;
    let runs = 0;
    const probe = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async () => {
        runs += 1;
        return { ...unauthorized(), httpStatus: 403 };
      },
      now: () => nowMs,
    });

    await probe.probe("0");
    expect(runs).toBe(2);

    // Same instant, several polls: no further network runs while backing off.
    await probe.probe("0");
    await probe.probe("0");
    expect(runs).toBe(2);

    // Past the first backoff (30s): exactly one more cycle runs.
    nowMs += 31_000;
    await probe.probe("0");
    expect(runs).toBe(4);
  });

  test("a non-401 probe result resets the unauthorized streak", async () => {
    let runs = 0;
    let nowMs = 1_000_000;
    const probe = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async () => {
        runs += 1;
        // Probe 1: both the cached-session run and the post-refresh run 401.
        // Probe 2: the cached-session run succeeds and resets the streak.
        return runs <= 2
          ? unauthorized()
          : {
              endpoint: "test",
              httpStatus: 200,
              rows: 0,
              fields: [],
              ticks: [],
              durationMs: 0,
              fetchedAtIso: new Date().toISOString(),
              error: null,
            };
      },
      now: () => nowMs,
    });

    await probe.probe("0");
    expect(probe.unauthorizedStreak).toBe(1);
    // Advance past the backoff window: inside it, no network run happens,
    // so the streak cannot reset until a real attempt runs.
    nowMs += 31_000;
    await probe.probe("0");
    expect(probe.unauthorizedStreak).toBe(0);
  });

  test("transport faults surface as error results, never throws (all three seams)", async () => {
    const ok = (id: number): F402Probe => ({
      endpoint: "test",
      httpStatus: id === 1 ? 401 : 200,
      rows: 0,
      fields: [],
      ticks: [],
      durationMs: 0,
      fetchedAtIso: new Date().toISOString(),
      error: id === 1 ? "unauthorized" : null,
    });

    // Seam 1: runProbe throws on the cached-session read.
    const p1 = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async () => {
        throw new Error("transport create failed");
      },
      now: () => 1_000_000,
    });
    const r1 = await p1.probe("0");
    expect(r1.error).toBe("transport: transport create failed");
    expect(r1.httpStatus).toBe(0);

    // Seam 2: resetTransport throws after a successful refresh.
    const p2 = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async (s) => ok(s.id),
      resetTransport: async () => {
        throw new Error("transport teardown failed");
      },
      now: () => 1_000_000,
    });
    const r2 = await p2.probe("0");
    expect(r2.error).toBe("transport: transport teardown failed");

    // Seam 3: runProbe throws on the post-refresh retry.
    const p3 = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async (s) => {
        if (s.id === 2) throw new Error("transport recreate failed");
        return ok(1);
      },
      now: () => 1_000_000,
    });
    const r3 = await p3.probe("0");
    expect(r3.error).toBe("transport: transport recreate failed");
  });
});

describe("resolveTelegramApiBase (token-in-URL transport)", () => {
  test("https anywhere and http on loopback only; userinfo and garbage rejected", () => {
    expect(resolveTelegramApiBase(undefined)).toBe("https://api.telegram.org");
    expect(resolveTelegramApiBase("https://example.com/api/")).toBe(
      "https://example.com/api",
    );
    expect(resolveTelegramApiBase("http://127.0.0.1:4021")).toBe(
      "http://127.0.0.1:4021",
    );
    expect(resolveTelegramApiBase("http://localhost:9")).toBe(
      "http://localhost:9",
    );
    // Bun keeps IPv6 brackets in hostname; both spellings of ::1 are loopback,
    // and the returned base is the normalized href (expanded form compresses).
    expect(resolveTelegramApiBase("http://[::1]:9")).toBe("http://[::1]:9");
    expect(resolveTelegramApiBase("http://[0:0:0:0:0:0:0:1]:9")).toBe(
      "http://[::1]:9",
    );
    // The returned base is normalized, never the caller's raw spelling.
    expect(resolveTelegramApiBase("HTTPS://API.TELEGRAM.ORG/")).toBe(
      "https://api.telegram.org",
    );
    // One trailing dot canonicalizes; other loopback-ish spellings stay rejected.
    expect(resolveTelegramApiBase("http://localhost.:9")).toBe(
      "http://localhost.:9",
    );
    expect(resolveTelegramApiBase("http://sub.localhost:9")).toBeNull();
    expect(resolveTelegramApiBase("http://0.0.0.0:9")).toBeNull();
    // The canonical loopback policy is intentionally wider than a literal
    // four-host set: the whole 127.0.0.0/8 family and IPv4-mapped loopback
    // (both spellings normalize to the hex form) are local; mapped public
    // addresses are not. Pinned so a future narrowing is a deliberate change.
    expect(resolveTelegramApiBase("http://127.5.0.9:9")).toBe(
      "http://127.5.0.9:9",
    );
    expect(resolveTelegramApiBase("http://[::ffff:127.0.0.1]:9")).toBe(
      "http://[::ffff:7f00:1]:9",
    );
    expect(resolveTelegramApiBase("http://[::ffff:7f00:1]:9")).toBe(
      "http://[::ffff:7f00:1]:9",
    );
    expect(resolveTelegramApiBase("http://[::ffff:8.8.8.8]:9")).toBeNull();
    // Ports: present ports must be routable (1..65535); 0 and overflow reject.
    expect(resolveTelegramApiBase("http://localhost:0")).toBeNull();
    expect(resolveTelegramApiBase("http://[::1]:0")).toBeNull();
    expect(resolveTelegramApiBase("http://127.0.0.1:99999")).toBeNull();
    // Query/fragment would smuggle `?x=1` into the token URL path.
    expect(resolveTelegramApiBase("https://api.telegram.org?x=1")).toBeNull();
    expect(resolveTelegramApiBase("https://api.telegram.org#frag")).toBeNull();
    // A literal backslash is rejected rather than parser-dependent.
    expect(
      resolveTelegramApiBase("https://api.telegram.org\\@evil.example"),
    ).toBeNull();
    expect(resolveTelegramApiBase("http://api.telegram.org")).toBeNull();
    expect(resolveTelegramApiBase("http://127.0.0.1.evil.example")).toBeNull();
    expect(resolveTelegramApiBase("https://user:pass@example.com")).toBeNull();
    expect(resolveTelegramApiBase("not a url")).toBeNull();
    expect(resolveTelegramApiBase("ftp://127.0.0.1")).toBeNull();
    expect(resolveTelegramApiBase("")).toBeNull();
  });

  test("send fails closed without a request on a plaintext base", async () => {
    let called = false;
    const result = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "123",
      apiBaseUrl: "http://api.telegram.org",
      fetchFn: (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(result).toEqual({
      ok: false,
      error: "invalid_api_base_url",
      failureClass: "not_configured",
    });
    expect(called).toBe(false);
  });

  test("send fails closed without a request on a query-bearing base", async () => {
    let called = false;
    const result = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "123",
      apiBaseUrl: "https://api.telegram.org?x=1",
      fetchFn: (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(result.error).toBe("invalid_api_base_url");
    expect(called).toBe(false);
  });

  test("send still reaches a loopback http test double", async () => {
    let url = "";
    const result = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "123",
      apiBaseUrl: "http://127.0.0.1:4021/",
      fetchFn: (async (input: string | URL | Request) => {
        url = String(input);
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 5 } }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    expect(url).toBe("http://127.0.0.1:4021/botT/sendMessage");
  });

  test("discover rejects a plaintext base before any request", async () => {
    let called = false;
    await expect(
      discoverTelegramChats({
        botToken: "T",
        apiBaseUrl: "http://api.telegram.org",
        fetchFn: (async () => {
          called = true;
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("invalid_api_base_url");
    expect(called).toBe(false);
  });
});

describe("RepeatedLogCoalescer", () => {
  test("first occurrence logs, repeats are counted silently, change emits a summary", () => {
    const log = new RepeatedLogCoalescer();
    expect(log.record("error: unauthorized")).toEqual(["error: unauthorized"]);
    expect(log.record("error: unauthorized")).toEqual([]);
    expect(log.record("error: unauthorized")).toEqual([]);
    expect(log.suppressedCount).toBe(2);
    expect(log.record("error: HTTP 500")).toEqual([
      "(previous error repeated 2 times suppressed)",
      "error: HTTP 500",
    ]);
    expect(log.suppressedCount).toBe(0);
  });

  test("clear flushes the pending summary once and re-arms the same key", () => {
    const log = new RepeatedLogCoalescer();
    log.record("error: unauthorized");
    log.record("error: unauthorized");
    log.record("error: unauthorized");
    log.record("error: unauthorized");
    expect(log.clear()).toEqual([
      "(previous error repeated 3 times suppressed)",
    ]);
    expect(log.clear()).toEqual([]);
    expect(log.record("error: unauthorized")).toEqual(["error: unauthorized"]);
  });

  test("singular wording and empty flush", () => {
    const log = new RepeatedLogCoalescer();
    expect(log.clear()).toEqual([]);
    log.record("error: x");
    log.record("error: x");
    expect(log.clear()).toEqual([
      "(previous error repeated 1 time suppressed)",
    ]);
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
    // Only id + type survive: sender/message fields are deliberately dropped.
    expect(chats).toEqual([{ chatId: "555", chatType: "private" }]);
  });
});
