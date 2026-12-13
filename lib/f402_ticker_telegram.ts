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
import { LoopbackAddress } from "./loopback.ts";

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
      `no watched logins: set ${TELEGRAM_TICKER_WATCH_LOGINS_ENV}`,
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
 * surrogate pair — any of which makes Telegram reject the whole message. Containers
 * opened before the cut (`<b>`, `<blockquote …>`) are re-closed after the ellipsis
 * in reverse order, so the result is always tag-balanced. A severed card must never
 * be producible, because a permanently unparseable card would fail identically on
 * every retry.
 */
export function clipTickerHtml(
  text: string,
  budget: number = MESSAGE_CHAR_BUDGET,
): string {
  // Degenerate budgets have defined results: nothing fits in <= 0, and the
  // returned string (ellipsis included) never exceeds a positive budget.
  if (Number.isNaN(budget) || budget <= 0) return "";
  const effectiveBudget = Math.floor(budget);
  if (text.length <= effectiveBudget) return text;
  let cut = text.slice(0, Math.max(0, effectiveBudget - 1));
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  const entity = /&[A-Za-z0-9#]{0,10}$/.exec(cut);
  if (entity !== null) cut = cut.slice(0, entity.index);
  const lastLt = cut.lastIndexOf("<");
  if (lastLt > cut.lastIndexOf(">")) cut = cut.slice(0, lastLt);
  // Re-close containers opened before the cut (innermost first) so the
  // result stays tag-balanced; without this a clipped <blockquote> card
  // loses its closing tag and Telegram rejects it permanently.
  const open: string[] = [];
  for (const match of cut.matchAll(/<(\/?)([a-zA-Z][\w-]*)[^>]*>/g)) {
    const closing = match[1] === "/";
    const name = (match[2] ?? "").toLowerCase();
    if (closing) {
      const at = open.lastIndexOf(name);
      if (at !== -1) open.splice(at, 1);
    } else {
      open.push(name);
    }
  }
  const closers = open
    .slice()
    .reverse()
    .map((name) => `</${name}>`)
    .join("");
  const body = `${cut}…`;
  // The closers must fit the budget too; shrink the body (re-running the
  // boundary guards) rather than exceed it.
  if (body.length + closers.length <= effectiveBudget)
    return `${body}${closers}`;
  let shrunk = cut.slice(0, Math.max(0, effectiveBudget - 1 - closers.length));
  const shrunkCode = shrunk.charCodeAt(shrunk.length - 1);
  if (shrunkCode >= 0xd800 && shrunkCode <= 0xdbff)
    shrunk = shrunk.slice(0, -1);
  const shrunkEntity = /&[A-Za-z0-9#]{0,10}$/.exec(shrunk);
  if (shrunkEntity !== null) shrunk = shrunk.slice(0, shrunkEntity.index);
  const shrunkLt = shrunk.lastIndexOf("<");
  if (shrunkLt > shrunk.lastIndexOf(">")) shrunk = shrunk.slice(0, shrunkLt);
  return `${shrunk}…${closers}`;
}

/**
 * One Telegram HTML card for a ticker row, rendered as a single expandable
 * blockquote (the dark panel with the blue left rail on Telegram clients):
 * header, then aligned label rows — Account, Placed At, Wager, Type, and the
 * money lines — then the legs from `ShortDesc`. All row text is HTML-escaped;
 * the whole card is clipped to the message budget because one parlay's legs
 * can exceed Telegram's cap, and clipping keeps it valid because the clipper
 * never severs a tag and re-closes containers opened before the cut —
 * including this blockquote (see `clipTickerHtml`).
 */
export function formatTickerRowHtml(row: F402TickerRow): string {
  const { legs } = parseShortDesc(row.shortDesc);
  const lines: string[] = [
    `<b>LIVE BET</b>`,
    `<b>Account:</b> ${Bun.escapeHTML(row.login)}`,
    `<b>Placed At:</b> ${Bun.escapeHTML(row.insertedAt || "—")}`,
    `<b>Wager:</b> ${Bun.escapeHTML(row.wagerNumber || "—")}` +
      (row.ticketNumber !== "" && row.ticketNumber !== row.wagerNumber
        ? ` · Ticket ${Bun.escapeHTML(row.ticketNumber)}`
        : ""),
    `<b>Type:</b> ${Bun.escapeHTML(row.wagerType || "—")} · ${Bun.escapeHTML(row.ticketWriter || "—")}`,
    `<b>Risk:</b> ${usd(row.amountWagered)}`,
    `<b>To Win:</b> ${usd(row.toWinAmount)}`,
    `<b>Volume:</b> ${usd(row.volumeAmount)}`,
  ];
  if (row.vip !== "") {
    lines.push(`<b>VIP:</b> ${Bun.escapeHTML(row.vip)}`);
  }
  if (legs.length > 0) {
    lines.push(`<b>Legs (${legs.length})</b>`);
    legs.forEach((leg, index) => {
      lines.push(`${index + 1}. ${Bun.escapeHTML(leg.raw)}`);
    });
  } else if (row.shortDesc !== "") {
    lines.push(`<b>Legs</b> ${Bun.escapeHTML(row.shortDesc)}`);
  }
  return clipTickerHtml(
    `<blockquote expandable>${lines.join("\n")}</blockquote>`,
  );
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

/**
 * Coalesces repeated identical error log lines. A poller whose session is dead
 * would otherwise emit the same line every poll (every 5s, unbounded) into the
 * stderr log; instead the first occurrence logs, repeats are counted silently,
 * and one summary line is emitted when the error changes, clears, or the
 * process ends. Pure and clock-free so the daemon loop stays trivially testable
 * at this seam.
 */
export class RepeatedLogCoalescer {
  #lastKey: string | null = null;
  #suppressed = 0;

  get suppressedCount(): number {
    return this.#suppressed;
  }

  /** Lines to emit for this occurrence (summary first, then the new line); repeats emit nothing. */
  record(key: string): readonly string[] {
    if (key === this.#lastKey) {
      this.#suppressed += 1;
      return [];
    }
    const lines: string[] = [];
    if (this.#lastKey !== null && this.#suppressed > 0) {
      lines.push(summaryLine(this.#suppressed));
    }
    this.#lastKey = key;
    this.#suppressed = 0;
    lines.push(key);
    return lines;
  }

  /** End the current streak (recovery or shutdown): emit any pending summary and reset. */
  clear(): readonly string[] {
    const lines =
      this.#lastKey !== null && this.#suppressed > 0
        ? [summaryLine(this.#suppressed)]
        : [];
    this.#lastKey = null;
    this.#suppressed = 0;
    return lines;
  }
}

function summaryLine(suppressed: number): string {
  return `(previous error repeated ${suppressed} time${suppressed === 1 ? "" : "s"} suppressed)`;
}

export interface SessionBackoffProbeDeps<S> {
  /** Current cached session, or `null` when none exists. */
  readonly readSession: () => S | null;
  /** Mint a fresh session (a portal login in production); throws on failure. */
  readonly refreshSession: () => Promise<S>;
  /** One ticker read with the given session. */
  readonly runProbe: (session: S, wagerNumber: string) => Promise<F402Probe>;
  /** Drop any transport state bound to the old session; called after a refresh on a 401. */
  readonly resetTransport?: () => Promise<void>;
  /** Clock seam for tests; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Drain-visible result for a transport-layer fault; sends nothing, advances nothing. */
function transportFaultProbeResult(error: unknown, nowMs: number): F402Probe {
  return {
    endpoint: "transport-fault",
    httpStatus: 0,
    rows: 0,
    fields: [],
    ticks: [],
    durationMs: 0,
    fetchedAtIso: new Date(nowMs).toISOString(),
    error:
      error instanceof Error
        ? `transport: ${error.message}`
        : `transport: ${String(error)}`,
  };
}

/** Drain-visible result while a session refresh is backing off; sends nothing, advances nothing. */
function sessionBackoffProbeResult(nowMs: number): F402Probe {
  return {
    endpoint: "session-refresh-backoff",
    httpStatus: 401,
    rows: 0,
    fields: [],
    ticks: [],
    durationMs: 0,
    fetchedAtIso: new Date(nowMs).toISOString(),
    error: "unauthorized: session refresh backing off",
  };
}

/**
 * Session-aware ticker probe with login backoff, extracted from the daemon so the
 * state machine is unit-testable. Two failure streaks back off independently:
 * refresh *attempts* that throw, and refreshes that succeed while the ticker still
 * rejects the new session with 401 — the second streak is what stops a
 * login-per-poll loop when the portal keeps rejecting a freshly minted session.
 * A failed refresh is reported as an `unauthorized` probe result (never thrown), so
 * a long-lived caller's in-memory schedule survives instead of crash-looping.
 */
/**
 * Annotate a 401/403 probe result with its HTTP status. The probe layer
 * collapses both to `error: "unauthorized"` (load-bearing for the equality
 * checks inside `SessionBackoffProbe`); the status is preserved here, at
 * the boundary callers log, so 401 vs 403 stays diagnosable.
 */
function unauthorizedWithStatus(result: F402Probe): F402Probe {
  if (result.error !== "unauthorized") return result;
  return { ...result, error: `unauthorized (HTTP ${result.httpStatus})` };
}

type RefreshOutcome<S> =
  | { readonly kind: "session"; readonly session: S }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "backoff" };

export class SessionBackoffProbe<S> {
  readonly #deps: SessionBackoffProbeDeps<S>;
  #refreshFailures = 0;
  #unauthorizedStreak = 0;
  #nextRefreshAtMs = 0;

  constructor(deps: SessionBackoffProbeDeps<S>) {
    this.#deps = deps;
  }

  get refreshFailures(): number {
    return this.#refreshFailures;
  }

  get unauthorizedStreak(): number {
    return this.#unauthorizedStreak;
  }

  get nextRefreshAtMs(): number {
    return this.#nextRefreshAtMs;
  }

  async probe(wagerNumber: string): Promise<F402Probe> {
    const session = this.#deps.readSession();
    if (session === null) {
      const outcome = await this.#refreshOutcome();
      if (outcome.kind === "failed") {
        return {
          ...sessionBackoffProbeResult(this.#now()),
          error: `unauthorized: session refresh failed: ${outcome.reason}`,
        };
      }
      if (outcome.kind === "backoff") {
        return sessionBackoffProbeResult(this.#now());
      }
      const first = await this.#deps.runProbe(outcome.session, wagerNumber);
      if (first.error === "unauthorized") {
        this.#noteUnauthorizedAfterRefresh();
      } else {
        this.#unauthorizedStreak = 0;
      }
      return unauthorizedWithStatus(first);
    }

    // Inside a failure backoff window, do not touch the network at all:
    // previously every poll still made a live run (only the *refresh* was
    // backed off), hammering a rejecting portal at poll cadence
    // indefinitely. The synthetic result fails closed exactly like a real
    // unauthorized; the next real attempt happens when the window passes.
    if (
      (this.#unauthorizedStreak > 0 || this.#refreshFailures > 0) &&
      this.#now() < this.#nextRefreshAtMs
    ) {
      return sessionBackoffProbeResult(this.#now());
    }

    let first: F402Probe;
    try {
      first = await this.#deps.runProbe(session, wagerNumber);
    } catch (error) {
      // Transport faults (create/teardown failures) surface as drain errors,
      // never as thrown exceptions: a long-lived caller's loop must survive
      // a transient fault instead of dying and re-baselining on restart.
      return transportFaultProbeResult(error, this.#now());
    }
    if (first.error !== "unauthorized") {
      this.#unauthorizedStreak = 0;
      return first;
    }
    const outcome = await this.#refreshOutcome();
    if (outcome.kind === "failed") {
      return {
        ...first,
        error: `unauthorized (HTTP ${first.httpStatus}): session refresh failed: ${outcome.reason}`,
      };
    }
    if (outcome.kind === "backoff") return unauthorizedWithStatus(first);
    try {
      await this.#deps.resetTransport?.();
    } catch (error) {
      return transportFaultProbeResult(error, this.#now());
    }
    let second: F402Probe;
    try {
      second = await this.#deps.runProbe(outcome.session, wagerNumber);
    } catch (error) {
      return transportFaultProbeResult(error, this.#now());
    }
    if (second.error === "unauthorized") {
      this.#noteUnauthorizedAfterRefresh();
    } else {
      this.#unauthorizedStreak = 0;
    }
    return unauthorizedWithStatus(second);
  }

  /**
   * One refresh attempt per backoff window. A failed attempt reports its
   * reason (never swallowed): the caller surfaces it in the probe result so
   * a permanently misconfigured refresh (e.g. the live-login gate) is
   * diagnosable from logs instead of masquerading as a portal rejection.
   */
  async #refreshOutcome(): Promise<RefreshOutcome<S>> {
    if (this.#now() < this.#nextRefreshAtMs) return { kind: "backoff" };
    try {
      const session = await this.#deps.refreshSession();
      this.#refreshFailures = 0;
      return { kind: "session", session };
    } catch (error) {
      this.#refreshFailures += 1;
      this.#schedule(this.#refreshFailures);
      return {
        kind: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** A refresh succeeded but the ticker still rejected it: back off the *next* refresh. */
  #noteUnauthorizedAfterRefresh(): void {
    this.#unauthorizedStreak += 1;
    this.#schedule(this.#unauthorizedStreak);
  }

  #schedule(consecutiveFailures: number): void {
    const until = this.#now() + sessionRefreshBackoffMs(consecutiveFailures);
    if (until > this.#nextRefreshAtMs) this.#nextRefreshAtMs = until;
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }
}

/**
 * Failure taxonomy for one Telegram send. `transport` means the request never got a
 * Telegram answer (network/timeout) — every remaining send in a batch would fail the
 * same way, so the poller stops the batch. `content` means Telegram answered and
 * rejected this message; only this row is skipped. The poller must not have to guess
 * this from free-form error strings.
 */
export type TelegramFailureClass =
  | "rate_limited"
  | "not_configured"
  | "invalid_chat_id"
  | "transport"
  | "content";

export interface TelegramSendResult {
  readonly ok: boolean;
  readonly messageId?: number;
  /** Telegram `description` or a local failure class; never carries the bot token. */
  readonly error?: string;
  readonly retryAfterSec?: number;
  /** Set on every failure the real sender produces; absent only in injected test doubles. */
  readonly failureClass?: TelegramFailureClass;
}

export interface TelegramSendOptions {
  readonly botToken: string;
  readonly chatId: string;
  readonly fetchFn?: typeof fetch;
  readonly apiBaseUrl?: string;
}

/**
 * Validates a Telegram API base URL. The bot token travels in the URL path, so a
 * plaintext `http://` base would send it in the clear to any host (or any
 * network observer): only `https://` is accepted, with `http://` allowed solely
 * for loopback test doubles. Userinfo, backslashes, and query/fragment parts
 * are rejected outright. Returns the normalized base (never the caller's raw
 * spelling), or `null` when the URL is unusable — callers fail closed without
 * making a request.
 */
export function resolveTelegramApiBase(
  apiBaseUrl: string | undefined,
): string | null {
  const raw = (apiBaseUrl ?? "https://api.telegram.org").trim();
  // A literal backslash is a path separator to WHATWG parsers but means
  // something else to many humans and proxies; reject it rather than depend
  // on every downstream parser sharing the same reading.
  if (raw.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // ignore: an unparseable base URL is an invalid base; null makes callers fail closed
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  // A query/fragment in the base would smuggle `?x=1` into the middle of the
  // request URL (`…?x=1/bot<token>/…`); reject it here instead of failing later
  // as a confusing content error.
  if (url.search !== "" || url.hash !== "") return null;
  if (!LoopbackAddress.isValidPort(url.port)) return null;
  // The one fail-closed loopback policy (lib/loopback.ts): accepts localhost,
  // the 127.0.0.0/8 family, ::1 in both spellings, IPv4-mapped loopback, and
  // one trailing DNS root dot.
  const loopback = LoopbackAddress.isHostname(url.hostname);
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) {
    // Return the normalized href (scheme/host lowercased, IPv6 compressed,
    // default port dropped), never the caller's raw spelling, so the string
    // that goes on the wire is the string that was validated.
    return url.href.replace(/\/+$/, "");
  }
  return null;
}

/** One `sendMessage` to the dedicated bot. Respects 429 `retry_after`; never logs the token. */
export async function sendTickerTelegramMessage(
  text: string,
  options: TelegramSendOptions,
): Promise<TelegramSendResult> {
  const botToken = options.botToken.trim();
  const chatId = options.chatId.trim();
  if (botToken === "" || chatId === "") {
    return {
      ok: false,
      error: "telegram_not_configured",
      failureClass: "not_configured",
    };
  }
  if (!isValidTelegramChatId(chatId)) {
    return {
      ok: false,
      error: "invalid_chat_id",
      failureClass: "invalid_chat_id",
    };
  }
  const base = resolveTelegramApiBase(options.apiBaseUrl);
  if (base === null) {
    return {
      ok: false,
      error: "invalid_api_base_url",
      failureClass: "not_configured",
    };
  }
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
        // ignore: unreadable 429 body keeps the default 5s backoff above
      }
      return {
        ok: false,
        error: "rate_limited",
        retryAfterSec,
        failureClass: "rate_limited",
      };
    }
    if (!res.ok) {
      let description = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { description?: string };
        if (typeof body.description === "string")
          description = body.description;
      } catch {
        // ignore: unreadable error body keeps the HTTP-status description above
      }
      return { ok: false, error: description, failureClass: "content" };
    }
    const body = (await res.json()) as {
      ok?: boolean;
      result?: { message_id?: number };
      description?: string;
    };
    if (!body.ok) {
      return {
        ok: false,
        error: body.description ?? "telegram_send_failed",
        failureClass: "content",
      };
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
      failureClass: "transport",
    };
  }
}

/**
 * One chat that messaged the bot. Deliberately only id + type: sender usernames
 * and message text are third-party data that chat-id discovery does not need,
 * so they are not carried out of `getUpdates` at all.
 */
export interface DiscoveredChat {
  readonly chatId: string;
  readonly chatType: string;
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
  const base = resolveTelegramApiBase(options.apiBaseUrl);
  if (base === null) {
    throw new Error(
      "invalid_api_base_url: Telegram API base must be https (http only on loopback)",
    );
  }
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
 * Transport-class failures (network error, 429 `retry_after`, missing/invalid
 * credentials — carried on the typed `failureClass`, not guessed from error strings)
 * still stop the batch: further sends would fail identically and only burn the budget.
 */
/**
 * Collapses credential-shaped substrings in a sender error message before
 * it becomes outcome/log text: Bot API token path segments
 * (`bot<id>:<secret>/`), Bearer tokens, and `name=value` credential pairs.
 * Mirrors the capture redactor's posture without importing it (this module
 * stays dependency-light); the daemon never needs the value itself.
 */
function scrubSenderError(message: string): string {
  return message
    .replace(/\bbot\d+:[A-Za-z0-9_-]+/g, "bot<redacted>")
    .replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
    .replace(
      /(?<![\w.-])((?:[\w.]*[_.-])?(?:password|passwd|pwd|secret|token|session|sid|authorization|cookie|api[_-]?key))(\s*=\s*)("[^"\n]+"|'[^'\n]+'|[^\s;&,"']{1,})/gi,
      (_m, name: string, assign: string, value: string) => {
        const quote = value.startsWith('"')
          ? '"'
          : value.startsWith("'")
            ? "'"
            : "";
        return `${name}${assign}${quote}<redacted>${quote}`;
      },
    );
}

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
  } | null = null;
  // The largest retry-after seen anywhere in the batch, reported even when an earlier
  // content failure is the one named in `error` — the caller must sleep it out.
  let retryAfterSec: number | undefined;
  for (const row of fresh) {
    let result: TelegramSendResult;
    try {
      result = await options.send(row);
    } catch (error) {
      // A throwing sender is a transport fault by definition (the real
      // sender already converts fetch throws; this covers injected or
      // future senders): stop the batch, name the row, retry next poll.
      // The message is scrubbed first — a fetch error can embed the
      // token-bearing Bot API URL, and outcome text reaches daemon logs.
      result = {
        ok: false,
        error: scrubSenderError(
          error instanceof Error ? error.message : String(error),
        ),
        failureClass: "transport",
      };
    }
    if (!result.ok) {
      if (result.retryAfterSec !== undefined) {
        retryAfterSec =
          retryAfterSec === undefined
            ? result.retryAfterSec
            : Math.max(retryAfterSec, result.retryAfterSec);
      }
      firstFailure ??= {
        wagerNumber: row.wagerNumber,
        error: result.error ?? "telegram_send_failed",
      };
      // Transport-class failures doom every remaining send identically; stop here.
      // Content-class failures (e.g. a Telegram 400 on one card) skip only this row.
      // The typed failureClass decides; the legacy error-string checks remain for
      // injected senders (tests) that predates the taxonomy.
      const stopBatch =
        result.failureClass === "transport" ||
        result.failureClass === "rate_limited" ||
        result.failureClass === "not_configured" ||
        result.failureClass === "invalid_chat_id" ||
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
      ...(retryAfterSec === undefined ? {} : { retryAfterSec }),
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
