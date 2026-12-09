/**
 * @file f402_ticker_telegram.ts
 * @description Dedicated Telegram alerts for new Fantasy402 bet-ticker rows from watched
 * accounts. This is the operator-facing counterpart to Bridge 3a's sanitized aggregate
 * (`lib/f402_bet_ticker_delta.ts`): that pipeline strips login/legs by design, while this
 * one deliberately sends the full row to the operator's own chat, over a bot dedicated to
 * this purpose. It reuses the same fail-closed drain and ticket identity, and nothing else.
 *
 * Contract:
 *  - Watch list is configuration (`TELEGRAM_TICKER_WATCH_LOGINS` / `--logins`), never
 *    hardcoded logins. Matching is case-insensitive on the ticker `Login`.
 *  - Sentinel channels (`ALERT` mirrors, `BLOCKED`, `NON_SPORTS_DROP`) never alert: the
 *    ALERT twin carries zero money and would double-alert the real ticket.
 *  - First successful drain is a silent baseline (the whole current ticker is already
 *    placed bets) unless `publishBaseline` is set. A row is only marked seen after its
 *    Telegram send succeeds, so a failed send retries on the next poll instead of vanishing.
 *  - Credentials are the dedicated bot's, from `TELEGRAM_TICKER_BOT_TOKEN` /
 *    `TELEGRAM_TICKER_CHAT_ID` — never the shared desk bot's `TELEGRAM_BOT_TOKEN` /
 *    `TELEGRAM_CHAT_ID`. (Named `TELEGRAM_*`, not `F402_*`, so the manifest invariant
 *    keeping F402 credentials out of `dx exec --with` seeding still holds.)
 *    The token is used only to build the Bot API URL and is never logged or returned.
 *  - A drain `error`/`regressed`/`unsettled` sends nothing and advances nothing.
 */

import {
  demuxChannel,
  isSentinelChannel,
  ticketKey,
} from "./f402_bet_ticker_delta.ts";
import { drainF402BetTicker } from "./f402_bet_ticker_drain.ts";
import type { F402Probe, F402TickerRow } from "./f402_ingest.ts";
import { parseShortDesc } from "./live_wagers.ts";

export const TELEGRAM_TICKER_BOT_TOKEN_ENV =
  "TELEGRAM_TICKER_BOT_TOKEN" as const;
export const TELEGRAM_TICKER_CHAT_ID_ENV = "TELEGRAM_TICKER_CHAT_ID" as const;
export const TELEGRAM_TICKER_WATCH_LOGINS_ENV =
  "TELEGRAM_TICKER_WATCH_LOGINS" as const;
export const TELEGRAM_TICKER_INTERVAL_MS_ENV =
  "TELEGRAM_TICKER_INTERVAL_MS" as const;

/** Poll cadence for the dedicated watcher; Bridge 3a's locked 15s is its reporting loop. */
export const TELEGRAM_TICKER_DEFAULT_INTERVAL_MS = 5_000;
/** Floor so a misconfigured interval cannot hammer Fantasy402. */
export const TELEGRAM_TICKER_MIN_INTERVAL_MS = 2_000;
/** Telegram's hard `sendMessage` text limit. */
export const TELEGRAM_MESSAGE_LIMIT = 4096;
const MESSAGE_CHAR_BUDGET = 3800;
const SEND_TIMEOUT_MS = 10_000;

const LOGIN_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,63}$/;

/**
 * Normalizes a watch-list spec (comma/whitespace separated, case-insensitive) into an
 * ordered, de-duplicated login list. Throws on an empty list or an invalid login so a
 * typo fails at startup instead of silently watching nobody.
 */
export function parseWatchLogins(
  raw: string | readonly string[] | undefined,
): readonly string[] {
  const parts: readonly string[] =
    raw === undefined
      ? []
      : typeof raw === "string"
        ? raw.split(/[\s,]+/)
        : raw.flatMap((value) => value.split(/[\s,]+/));
  const seen = new Set<string>();
  const logins: string[] = [];
  for (const part of parts) {
    const login = part.trim().toUpperCase();
    if (login === "") continue;
    if (!LOGIN_PATTERN.test(login)) {
      throw new Error(
        `invalid watched login ${JSON.stringify(part)}: expected [A-Z0-9_-]`,
      );
    }
    if (!seen.has(login)) {
      seen.add(login);
      logins.push(login);
    }
  }
  if (logins.length === 0) {
    throw new Error(
      `no watched logins: set ${TELEGRAM_TICKER_WATCH_LOGINS_ENV} or pass --logins`,
    );
  }
  return logins;
}

/** Stable alert identity for one ticker row; sentinel twins share the real row's key. */
export function watchedRowKey(row: F402TickerRow): string {
  return `${ticketKey(row)}|${demuxChannel(row.ticketWriter)}`;
}

export interface WatchedTickerTrackerOptions {
  /** Emit the first drain's watched rows as alerts instead of a silent baseline. */
  readonly publishBaseline?: boolean;
}

/**
 * In-memory seen-set for watched rows. The first drain establishes the baseline (or
 * publishes it, if asked); later drains report only rows whose key has not been
 * committed. `commit` is called by the poller only after a successful send.
 */
export class WatchedTickerTracker {
  readonly #watch: ReadonlySet<string>;
  readonly #publishBaseline: boolean;
  readonly #seen = new Set<string>();
  #baselineEstablished = false;

  constructor(
    watchLogins: readonly string[],
    options: WatchedTickerTrackerOptions = {},
  ) {
    this.#watch = new Set(watchLogins.map((login) => login.toUpperCase()));
    this.#publishBaseline = options.publishBaseline ?? false;
  }

  get baselineEstablished(): boolean {
    return this.#baselineEstablished;
  }

  get seenCount(): number {
    return this.#seen.size;
  }

  /** Watched, non-sentinel rows in this drain; pure, commits nothing. */
  watchedRows(rows: readonly F402TickerRow[]): F402TickerRow[] {
    const out: F402TickerRow[] = [];
    const inBatch = new Set<string>();
    for (const row of rows) {
      if (!this.#watch.has(row.login.trim().toUpperCase())) continue;
      if (isSentinelChannel(demuxChannel(row.ticketWriter))) continue;
      const key = watchedRowKey(row);
      if (inBatch.has(key)) continue;
      inBatch.add(key);
      out.push(row);
    }
    return out;
  }

  /**
   * Rows to alert for one completed drain. On the first drain this commits the whole
   * watched set silently (or returns it when `publishBaseline` is set, committing each
   * row only via `commit` after its send). Afterwards it returns watched rows not yet
   * committed, de-duplicated within the batch.
   */
  newWatchedRows(rows: readonly F402TickerRow[]): F402TickerRow[] {
    const watched = this.watchedRows(rows);
    if (!this.#baselineEstablished) {
      this.#baselineEstablished = true;
      if (!this.#publishBaseline) {
        for (const row of watched) this.#seen.add(watchedRowKey(row));
        return [];
      }
      return watched;
    }
    return watched.filter((row) => !this.#seen.has(watchedRowKey(row)));
  }

  /** Mark one row delivered. Called only after its Telegram send succeeds. */
  commit(row: F402TickerRow): void {
    this.#baselineEstablished = true;
    this.#seen.add(watchedRowKey(row));
  }
}

function usd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const fractionDigits = Number.isInteger(value) ? 0 : 2;
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })}`;
}

/**
 * Boundary-safe clip for Telegram HTML: truncates to `budget` chars (including the
 * ellipsis) without severing an entity (`&amp;` → `&am`), a tag (`<b>` → `<b`), or a
 * surrogate pair — any of which makes Telegram reject the whole message. A severed
 * card must never be producible, because a permanently unparseable card would fail
 * identically on every retry.
 */
export function clipTickerHtml(
  text: string,
  budget: number = MESSAGE_CHAR_BUDGET,
): string {
  if (text.length <= budget) return text;
  let cut = text.slice(0, Math.max(0, budget - 1));
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  const entity = /&[A-Za-z0-9#]{0,10}$/.exec(cut);
  if (entity !== null) cut = cut.slice(0, entity.index);
  const lastLt = cut.lastIndexOf("<");
  if (lastLt > cut.lastIndexOf(">")) cut = cut.slice(0, lastLt);
  return `${cut}…`;
}

/**
 * One Telegram HTML card for a ticker row: login, wager number, time, type, channel,
 * money, and every leg from `ShortDesc`. All row text is HTML-escaped; the whole card
 * is clipped to the message budget because one parlay's legs can exceed Telegram's cap.
 */
export function formatTickerRowHtml(row: F402TickerRow): string {
  const { legs } = parseShortDesc(row.shortDesc);
  const lines: string[] = [
    `🚨 <b>New live bet</b> — <code>${Bun.escapeHTML(row.login)}</code>`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `<b>Wager:</b> <code>${Bun.escapeHTML(row.wagerNumber || "—")}</code>` +
      (row.ticketNumber !== "" && row.ticketNumber !== row.wagerNumber
        ? ` · <b>Ticket:</b> <code>${Bun.escapeHTML(row.ticketNumber)}</code>`
        : ""),
    `<b>Time:</b> ${Bun.escapeHTML(row.insertedAt || "—")} · <b>Type:</b> <code>${Bun.escapeHTML(row.wagerType || "—")}</code> · <b>Channel:</b> ${Bun.escapeHTML(row.ticketWriter || "—")}`,
    `<b>Risk:</b> ${usd(row.amountWagered)} · <b>To win:</b> ${usd(row.toWinAmount)} · <b>Volume:</b> ${usd(row.volumeAmount)}`,
  ];
  if (row.vip !== "") {
    lines.push(`<b>VIP:</b> ${Bun.escapeHTML(row.vip)}`);
  }
  if (legs.length > 0) {
    lines.push(`<b>Legs (${legs.length}):</b>`);
    legs.forEach((leg, index) => {
      lines.push(`${index + 1}. ${Bun.escapeHTML(leg.raw)}`);
    });
  } else if (row.shortDesc !== "") {
    lines.push(`<b>Legs:</b> ${Bun.escapeHTML(row.shortDesc)}`);
  }
  return clipTickerHtml(lines.join("\n"));
}

/** Telegram numeric chat ids: users positive, groups/channels negative. `@names` are rejected. */
export const TELEGRAM_CHAT_ID_PATTERN = /^-?\d{1,20}$/;

export function isValidTelegramChatId(chatId: string): boolean {
  return TELEGRAM_CHAT_ID_PATTERN.test(chatId.trim());
}

/**
 * Exponential backoff before the next session-refresh (login) attempt:
 * 0 failures → now, then 30s, 60s, 120s, … capped at 30 minutes. A dead session must
 * never turn into a login-attempt loop against the portal (see the 2026-11-28 incident
 * in docs/runbooks/f402_session_refresh.md).
 */
export function sessionRefreshBackoffMs(consecutiveFailures: number): number {
  if (!Number.isSafeInteger(consecutiveFailures) || consecutiveFailures <= 0) {
    return 0;
  }
  return Math.min(30_000 * 2 ** (consecutiveFailures - 1), 1_800_000);
}

export interface TelegramSendResult {
  readonly ok: boolean;
  readonly messageId?: number;
  /** Telegram `description` or a local failure class; never carries the bot token. */
  readonly error?: string;
  readonly retryAfterSec?: number;
}

export interface TelegramSendOptions {
  readonly botToken: string;
  readonly chatId: string;
  readonly fetchFn?: typeof fetch;
  readonly apiBaseUrl?: string;
}

/** One `sendMessage` to the dedicated bot. Respects 429 `retry_after`; never logs the token. */
export async function sendTickerTelegramMessage(
  text: string,
  options: TelegramSendOptions,
): Promise<TelegramSendResult> {
  const botToken = options.botToken.trim();
  const chatId = options.chatId.trim();
  if (botToken === "" || chatId === "") {
    return { ok: false, error: "telegram_not_configured" };
  }
  if (!isValidTelegramChatId(chatId)) {
    return { ok: false, error: "invalid_chat_id" };
  }
  const base = (options.apiBaseUrl ?? "https://api.telegram.org").replace(
    /\/+$/,
    "",
  );
  const fetcher = options.fetchFn ?? fetch;
  try {
    const res = await fetcher(`${base}/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (res.status === 429) {
      let retryAfterSec = 5;
      try {
        const body = (await res.json()) as {
          parameters?: { retry_after?: number };
        };
        if (typeof body.parameters?.retry_after === "number") {
          retryAfterSec = Math.min(
            3600,
            Math.max(1, body.parameters.retry_after),
          );
        }
      } catch {
        // Keep the default backoff.
      }
      return { ok: false, error: "rate_limited", retryAfterSec };
    }
    if (!res.ok) {
      let description = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { description?: string };
        if (typeof body.description === "string")
          description = body.description;
      } catch {
        // Keep the HTTP status.
      }
      return { ok: false, error: description };
    }
    const body = (await res.json()) as {
      ok?: boolean;
      result?: { message_id?: number };
      description?: string;
    };
    if (!body.ok) {
      return { ok: false, error: body.description ?? "telegram_send_failed" };
    }
    return {
      ok: true,
      ...(typeof body.result?.message_id === "number"
        ? { messageId: body.result.message_id }
        : {}),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface DiscoveredChat {
  readonly chatId: string;
  readonly chatType: string;
  readonly fromUsername: string | null;
  readonly text: string | null;
}

/**
 * Setup helper: reads recent `getUpdates` for the dedicated bot and reports the chats
 * that have messaged it (`/start` first), so the operator can copy the numeric chat id
 * into `TELEGRAM_TICKER_CHAT_ID`. Returns `[]` when nobody has messaged the bot.
 */
export async function discoverTelegramChats(options: {
  readonly botToken: string;
  readonly fetchFn?: typeof fetch;
  readonly apiBaseUrl?: string;
}): Promise<readonly DiscoveredChat[]> {
  const botToken = options.botToken.trim();
  if (botToken === "") throw new Error("telegram_not_configured: no bot token");
  const base = (options.apiBaseUrl ?? "https://api.telegram.org").replace(
    /\/+$/,
    "",
  );
  const fetcher = options.fetchFn ?? fetch;
  const res = await fetcher(`${base}/bot${botToken}/getUpdates`, {
    method: "GET",
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`getUpdates returned HTTP ${res.status}`);
  const body = (await res.json()) as {
    ok?: boolean;
    description?: string;
    result?: readonly {
      message?: {
        chat?: { id?: number; type?: string };
        from?: { username?: string };
        text?: string;
      };
    }[];
  };
  if (!body.ok) {
    throw new Error(body.description ?? "getUpdates failed");
  }
  const chats = new Map<string, DiscoveredChat>();
  for (const update of body.result ?? []) {
    const message = update.message;
    const chatId = message?.chat?.id;
    if (typeof chatId !== "number") continue;
    const key = String(chatId);
    if (!chats.has(key)) {
      chats.set(key, {
        chatId: key,
        chatType: message?.chat?.type ?? "unknown",
        fromUsername: message?.from?.username ?? null,
        text: message?.text ?? null,
      });
    }
  }
  return [...chats.values()];
}

export type WatchedTickerPollOutcome =
  | {
      readonly status: "sent";
      readonly sent: number;
      readonly watched: number;
      readonly rows: number;
      readonly watermark: number;
    }
  | {
      readonly status: "baseline";
      readonly watched: number;
      readonly rows: number;
      readonly watermark: number;
    }
  | {
      readonly status: "noop";
      readonly rows: number;
      readonly watermark: number;
    }
  | {
      readonly status: "send_failed";
      readonly sent: number;
      readonly failedWagerNumber: string;
      readonly error: string;
      readonly retryAfterSec?: number;
      readonly watermark: number;
    }
  | {
      readonly status: "regressed" | "unsettled" | "error";
      readonly detail: string;
      readonly watermark: number;
    };

export interface PollWatchedTickerOptions {
  /** One `getBetTicker` request by wager-number cursor (the drain's probe). */
  readonly probe: (wagerNumber: string) => Promise<F402Probe>;
  readonly tracker: WatchedTickerTracker;
  /** Resume cursor; `0` on a cold start. */
  readonly watermark?: number;
  /** Sends one formatted card; injected in tests, Telegram in production. */
  readonly send: (row: F402TickerRow) => Promise<TelegramSendResult>;
  readonly pageLimit?: number;
  readonly maxPages?: number;
}

/**
 * One fail-closed poll: drain → watched/new rows → send each in order → commit only on
 * success. A drain failure sends nothing and advances nothing. On a send failure the
 * row stays uncommitted and retries next poll, but it does not block the rest of the
 * batch — one permanently unparseable card must not suppress every later alert.
 * Transport-class failures (429 `retry_after`, missing/invalid credentials) still stop
 * the batch: further sends would fail identically and only burn the rate budget.
 */
export async function pollWatchedTickerOnce(
  options: PollWatchedTickerOptions,
): Promise<WatchedTickerPollOutcome> {
  const watermark = options.watermark ?? 0;
  const drain = await drainF402BetTicker({
    probe: options.probe,
    watermark,
    ...(options.pageLimit === undefined
      ? {}
      : { pageLimit: options.pageLimit }),
    ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
  });
  if (drain.status === "error") {
    return { status: "error", detail: drain.error, watermark };
  }
  if (drain.status === "regressed") {
    return {
      status: "regressed",
      detail: `watermark=${drain.watermark} pageMax=${drain.pageMax}`,
      watermark,
    };
  }
  if (drain.status === "unsettled") {
    return {
      status: "unsettled",
      detail: `pages=${drain.pages}`,
      watermark,
    };
  }
  if (drain.status === "empty") {
    // An empty drain still establishes the baseline: there was nothing to alert.
    options.tracker.newWatchedRows([]);
    return { status: "noop", rows: 0, watermark: drain.watermark };
  }

  const wasBaseline = !options.tracker.baselineEstablished;
  const fresh = options.tracker.newWatchedRows(drain.rows);
  if (wasBaseline && fresh.length === 0) {
    return {
      status: "baseline",
      watched: options.tracker.watchedRows(drain.rows).length,
      rows: drain.rows.length,
      watermark: drain.watermark,
    };
  }
  if (fresh.length === 0) {
    return {
      status: "noop",
      rows: drain.rows.length,
      watermark: drain.watermark,
    };
  }

  let sent = 0;
  let firstFailure: {
    readonly wagerNumber: string;
    readonly error: string;
    readonly retryAfterSec?: number;
  } | null = null;
  for (const row of fresh) {
    const result = await options.send(row);
    if (!result.ok) {
      firstFailure ??= {
        wagerNumber: row.wagerNumber,
        error: result.error ?? "telegram_send_failed",
        ...(result.retryAfterSec === undefined
          ? {}
          : { retryAfterSec: result.retryAfterSec }),
      };
      // Transport-class failures doom every remaining send identically; stop here.
      // Content-class failures (e.g. a Telegram 400 on one card) skip only this row.
      const stopBatch =
        result.retryAfterSec !== undefined ||
        result.error === "rate_limited" ||
        result.error === "telegram_not_configured" ||
        result.error === "invalid_chat_id";
      if (stopBatch) break;
      continue;
    }
    options.tracker.commit(row);
    sent += 1;
  }
  if (firstFailure !== null) {
    return {
      status: "send_failed",
      sent,
      failedWagerNumber: firstFailure.wagerNumber,
      error: firstFailure.error,
      ...(firstFailure.retryAfterSec === undefined
        ? {}
        : { retryAfterSec: firstFailure.retryAfterSec }),
      watermark: drain.watermark,
    };
  }
  return {
    status: wasBaseline ? "baseline" : "sent",
    sent,
    watched: fresh.length,
    rows: drain.rows.length,
    watermark: drain.watermark,
  };
}
