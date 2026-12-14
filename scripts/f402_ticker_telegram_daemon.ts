#!/usr/bin/env bun
/**
 * @file f402_ticker_telegram_daemon.ts
 * @description Always-on watcher: polls the Fantasy402 bet ticker read-only through the
 * replay transport, and instantly Telegram-messages the dedicated ticker bot for every
 * new row from a watched login. The loop is `pollWatchedTickerOnce` in
 * `lib/f402_ticker_telegram.ts`; this file is only argv, session, and sleep.
 *
 * Setup (one time, see docs/runbooks/f402_ticker_telegram.md):
 *   1. Create the bot with @BotFather; /start a chat with it.
 *   2. Put TELEGRAM_TICKER_BOT_TOKEN in your 0600 env file (never in chat/repo).
 *   3. `bun run telegram:ticker -- --discover-chat` prints your numeric chat id.
 *   4. Fill TELEGRAM_TICKER_CHAT_ID + TELEGRAM_TICKER_WATCH_LOGINS, then
 *      `bun run telegram:ticker -- --once --dry-run` before going live.
 *
 * Usage:
 *   bun run telegram:ticker                                     # daemon (default 5s poll)
 *   bun run telegram:ticker -- --once                            # one poll, then exit
 *   bun run telegram:ticker -- --once --dry-run --from-body <ticker.json>
 *   bun run telegram:ticker -- --discover-chat                   # print chat ids, exit
 *
 * Exit codes: 0 ok (sent/baseline/noop), 1 poll/send failure, 2 usage/config.
 * The bot token and the F402 session are never printed; logs carry counts and codes only.
 */

import { parseArgs } from "node:util";

import {
  TELEGRAM_TICKER_BOT_TOKEN_ENV,
  TELEGRAM_TICKER_CHAT_ID_ENV,
  TELEGRAM_TICKER_DEFAULT_INTERVAL_MS,
  TELEGRAM_TICKER_INTERVAL_MS_ENV,
  TELEGRAM_TICKER_MIN_INTERVAL_MS,
  TELEGRAM_TICKER_WATCH_LOGINS_ENV,
  RepeatedLogCoalescer,
  SessionBackoffProbe,
  WatchedTickerTracker,
  discoverTelegramChats,
  formatTickerRowHtml,
  isValidTelegramChatId,
  parseWatchLogins,
  pollWatchedTickerOnce,
  sendTickerTelegramMessage,
  type TelegramSendResult,
} from "../lib/f402_ticker_telegram.ts";
import { checkVerboseFetchSecretSafety } from "./dx_run_control.ts";
import {
  parseF402TickerRow,
  probeF402BetTicker,
  type F402Probe,
  type F402TickerRow,
} from "../lib/f402_ingest.ts";
import {
  describeF402Session,
  readF402Session,
  refreshF402Session,
  writeF402Session,
} from "../lib/f402_session.ts";
import {
  createF402ReplayTransport,
  type F402ReplayTransport,
} from "../lib/f402_replay_transport.ts";

const HELP = [
  "Usage: bun run telegram:ticker [flags]",
  "",
  `  (no --logins/--agent flags: watched logins and the agent come from the env only —
   $${TELEGRAM_TICKER_WATCH_LOGINS_ENV} and F402_AGENT_ID — because argv is visible in ps)`,
  `  --interval-ms <n>    poll every n ms, min ${TELEGRAM_TICKER_MIN_INTERVAL_MS} (default $${TELEGRAM_TICKER_INTERVAL_MS_ENV} or ${TELEGRAM_TICKER_DEFAULT_INTERVAL_MS})`,
  "  --once               run one poll and exit",
  "  --dry-run            one poll; print the cards that would be sent, send nothing",
  "  --from-body <path>   replay a saved getBetTicker body instead of the live API (requires --dry-run; never sends)",
  "  --publish-baseline   alert the current watched rows on the first poll instead of a silent baseline",
  "  --discover-chat      list chats that messaged the bot (getUpdates) and exit; run /start on the bot first",
  "  --test-send          send one test card to the configured chat and exit",
  "",
  `Telegram env: ${TELEGRAM_TICKER_BOT_TOKEN_ENV}, ${TELEGRAM_TICKER_CHAT_ID_ENV} (0600 env file or dx exec --with telegram).`,
  "F402 auth: F402_BASE_URL (portal origin), a session file (bun run session:login), F402_SESSION_FILE or F402_REPLAY_PROXY_URL.",
  "",
  "Exit codes: 0 ok, 1 poll/send failure, 2 usage/config.",
].join("\n");

function usage(message: string): never {
  console.error(`f402-ticker-telegram: ${message}\n\n${HELP}`);
  process.exit(2);
}

/**
 * Normalizes `F402_BASE_URL` and refuses anything richer than scheme://host:port.
 * A path or query would be spliced into `/cloud/api/...`, polling an endpoint the
 * session was never minted for, so it fails here instead of half-working.
 */
function parseBareOrigin(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    usage("F402_BASE_URL must be a valid http(s) origin");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    usage("F402_BASE_URL must be a valid http(s) origin");
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    usage("F402_BASE_URL must be a bare origin (no path, query, or fragment)");
  }
  return parsed;
}

const { values } = (() => {
  try {
    return parseArgs({
      args: Bun.argv.slice(2),
      options: {
        "interval-ms": { type: "string" },
        "from-body": { type: "string" },
        once: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        "publish-baseline": { type: "boolean", default: false },
        "discover-chat": { type: "boolean", default: false },
        "test-send": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }
})();

if (values.help) {
  console.log(HELP);
  process.exit(0);
}

const botToken = (Bun.env[TELEGRAM_TICKER_BOT_TOKEN_ENV] ?? "").trim();
const chatId = (Bun.env[TELEGRAM_TICKER_CHAT_ID_ENV] ?? "").trim();

/**
 * Probe source over the replay transport. The session/backoff state machine lives in
 * `SessionBackoffProbe` (lib, unit-tested); this adapter owns only the transport —
 * created lazily through `createF402ReplayTransport()`, reset whenever the session
 * is refreshed underneath it, and closed on shutdown.
 */
class SessionProbe {
  #transport: F402ReplayTransport | null = null;
  readonly #probe: SessionBackoffProbe<
    Awaited<ReturnType<typeof refreshF402Session>>
  >;

  constructor(
    private readonly agentId: string,
    private readonly baseUrl: string,
  ) {
    this.#probe = new SessionBackoffProbe({
      readSession: () => readF402Session(),
      refreshSession: () => this.#refreshAndPersist(),
      runProbe: (session, wagerNumber) => this.#run(session, wagerNumber),
      resetTransport: () => this.#reset(),
    });
  }

  async probe(wagerNumber: string): Promise<F402Probe> {
    return this.#probe.probe(wagerNumber);
  }

  async close(): Promise<void> {
    await this.#reset();
  }

  async #reset(): Promise<void> {
    const transport = this.#transport;
    this.#transport = null;
    if (transport !== null) await transport.close();
  }

  /**
   * Forced session mint + persist, shared by both recovery layers. The daemon
   * is trusted automation (the cron `allowLiveLogin` pattern): opt into the
   * live-login gate explicitly. The bare `refreshF402Session()` call always
   * throws without `F402_LIVE_LOGIN=1`, which made unauthorized recovery
   * impossible here (2026-12-13 loop: fresh cookies, permanent 401/403).
   */
  async #refreshAndPersist(): Promise<
    Awaited<ReturnType<typeof refreshF402Session>>
  > {
    const session = await refreshF402Session({
      env: { ...Bun.env, F402_LIVE_LOGIN: "1" },
    });
    writeF402Session(session);
    return session;
  }

  async #transportOrCreate(): Promise<F402ReplayTransport> {
    if (this.#transport === null) {
      this.#transport = await createF402ReplayTransport({
        refreshSession: async () => {
          await this.#refreshAndPersist();
        },
      });
    }
    return this.#transport;
  }

  async #run(
    session: Awaited<ReturnType<typeof refreshF402Session>>,
    wagerNumber: string,
  ): Promise<F402Probe> {
    const transport = await this.#transportOrCreate();
    return probeF402BetTicker(session, {
      agentId: this.agentId,
      baseUrl: this.baseUrl,
      wagerNumber,
      maxTicks: 5_000,
      fetchImpl: (input, init) => transport.fetch(input, init),
    });
  }
}

/** Rows from a saved body: raw `{LIST}`/array, or a capture envelope `{response:{body}}`. */
function rowsFromPayload(payload: unknown): readonly unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload !== null && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.LIST)) return record.LIST;
    const response = record.response;
    if (response !== null && typeof response === "object") {
      const body = (response as Record<string, unknown>).body;
      if (body !== null && typeof body === "object") {
        const list = (body as Record<string, unknown>).LIST;
        if (Array.isArray(list)) return list;
      }
    }
    const body = record.body;
    if (body !== null && typeof body === "object") {
      const list = (body as Record<string, unknown>).LIST;
      if (Array.isArray(list)) return list;
    }
  }
  throw new Error("fixture has no LIST array (raw body or capture envelope)");
}

function fixtureProbe(
  path: string,
): (wagerNumber: string) => Promise<F402Probe> {
  let rows: readonly F402TickerRow[] | null = null;
  return async (wagerNumber) => {
    if (rows === null) {
      const payload: unknown = await Bun.file(path).json();
      rows = rowsFromPayload(payload)
        .map((row) => parseF402TickerRow(row))
        .filter((row): row is F402TickerRow => row !== null);
    }
    const ticks = wagerNumber === "0" ? rows : [];
    return {
      endpoint: `fixture:${path}`,
      httpStatus: 200,
      rows: wagerNumber === "0" ? rows.length : 0,
      fields: [],
      ticks,
      durationMs: 0,
      fetchedAtIso: new Date().toISOString(),
      error: null,
    };
  };
}

async function main(): Promise<number> {
  // Hard rule (AGENTS.md): never run a fetch holding the bot token or the F402 session
  // with BUN_CONFIG_VERBOSE_FETCH on — Bun logs request URLs/headers verbatim. The dx
  // entrypoint enforces this; the direct and launchd paths bypass it, so enforce here.
  const verboseSafety = checkVerboseFetchSecretSafety(Bun.env);
  if (verboseSafety.blocked) {
    console.error(`[f402-ticker-telegram] refused: ${verboseSafety.reason}`);
    return 2;
  }

  if (values["discover-chat"]) {
    if (botToken === "") {
      usage(
        `no bot token: set ${TELEGRAM_TICKER_BOT_TOKEN_ENV} in your 0600 env file`,
      );
    }
    const chats = await discoverTelegramChats({ botToken });
    if (chats.length === 0) {
      console.log(
        "no chats yet: /start the bot in Telegram, then re-run --discover-chat",
      );
      return 1;
    }
    // Deliberately print only id + type: anyone can message the bot, so sender
    // usernames and message text are third-party data that setup does not need
    // (run this right after your own /start and take the chat id that appears).
    for (const chat of chats) {
      console.log(`chat_id=${chat.chatId} type=${chat.chatType}`);
    }
    console.log(
      `next: set ${TELEGRAM_TICKER_CHAT_ID_ENV} to the chat_id above`,
    );
    return 0;
  }

  if (values["test-send"]) {
    if (botToken === "" || chatId === "") {
      usage(
        `test-send needs ${TELEGRAM_TICKER_BOT_TOKEN_ENV} and ${TELEGRAM_TICKER_CHAT_ID_ENV}`,
      );
    }
    if (!isValidTelegramChatId(chatId)) {
      usage(
        `invalid ${TELEGRAM_TICKER_CHAT_ID_ENV}: expected a numeric Telegram chat id (see --discover-chat)`,
      );
    }
    const result = await sendTickerTelegramMessage(
      "✅ <b>F402 ticker bot</b> — test card. Live watched bets will arrive here instantly.",
      { botToken, chatId },
    );
    if (!result.ok) {
      console.error(`[f402-ticker-telegram] test-send failed: ${result.error}`);
      return 1;
    }
    console.error("[f402-ticker-telegram] test-send ok");
    return 0;
  }

  let watchLogins: readonly string[];
  try {
    watchLogins = parseWatchLogins(Bun.env[TELEGRAM_TICKER_WATCH_LOGINS_ENV]);
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }

  const dryRun = values["dry-run"];
  const fromBody = values["from-body"];
  // A fixture replay must never reach Telegram: captured bodies carry real customer
  // rows, and accidental sends would both leak them and look like live alerts.
  if (fromBody !== undefined && !dryRun) {
    usage(
      "--from-body requires --dry-run; fixture replays never send to Telegram",
    );
  }
  if (!dryRun && (botToken === "" || chatId === "")) {
    usage(
      `Telegram is not configured: set ${TELEGRAM_TICKER_BOT_TOKEN_ENV} and ${TELEGRAM_TICKER_CHAT_ID_ENV} (see --discover-chat)`,
    );
  }
  if (chatId !== "" && !isValidTelegramChatId(chatId)) {
    usage(
      `invalid ${TELEGRAM_TICKER_CHAT_ID_ENV}: expected a numeric Telegram chat id (see --discover-chat)`,
    );
  }

  const intervalMs = (() => {
    if (values.once || dryRun) return 0;
    const raw =
      values["interval-ms"] ??
      Bun.env[TELEGRAM_TICKER_INTERVAL_MS_ENV] ??
      String(TELEGRAM_TICKER_DEFAULT_INTERVAL_MS);
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) {
      usage("--interval-ms must be an integer");
    }
    return Math.max(TELEGRAM_TICKER_MIN_INTERVAL_MS, parsed);
  })();

  const agentId = (Bun.env.F402_AGENT_ID ?? "").trim();
  if (agentId === "" && fromBody === undefined) {
    usage("no agent: set F402_AGENT_ID");
  }

  // The portal origin is explicit: defaulting it silently is how the ticker ran
  // against a host that returns HTTP 403 while the session was minted for a
  // different one (2026-12-13 unauthorized loop). Fail before any network call.
  const baseUrl = (Bun.env.F402_BASE_URL ?? "").trim();
  if (baseUrl === "" && fromBody === undefined) {
    usage("no portal: set F402_BASE_URL (e.g. https://www.fantasy402.net)");
  }
  // A bare origin is the only accepted shape; the parsed origin also drops a
  // trailing slash, so the probe never builds a double-slash URL.
  const portalOrigin = baseUrl === "" ? "" : parseBareOrigin(baseUrl).origin;

  const sessionProbe =
    fromBody === undefined ? new SessionProbe(agentId, portalOrigin) : null;
  const probe =
    fromBody !== undefined
      ? fixtureProbe(fromBody)
      : (wagerNumber: string) => sessionProbe!.probe(wagerNumber);

  const tracker = new WatchedTickerTracker(watchLogins, {
    // A dry run previews the cards it would send, baseline included (as Bridge 3a does).
    publishBaseline: dryRun || values["publish-baseline"],
  });

  const send = async (row: F402TickerRow): Promise<TelegramSendResult> => {
    const html = formatTickerRowHtml(row);
    if (dryRun) {
      console.log(`--- would send (wager ${row.wagerNumber}) ---\n${html}`);
      return { ok: true };
    }
    return sendTickerTelegramMessage(html, { botToken, chatId });
  };

  if (sessionProbe !== null) {
    console.error(
      `[f402-ticker-telegram] session: ${describeF402Session(readF402Session())} ` +
        `watching=${watchLogins.length} intervalMs=${intervalMs}`,
    );
  } else {
    console.error(
      `[f402-ticker-telegram] fixture=${fromBody} watching=${watchLogins.length}`,
    );
  }

  let watermark = 0;
  let stopping = false;
  const onSignal = (): void => {
    stopping = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let exitCode = 0;
  // A dead session makes every poll fail identically; coalesce those lines so a
  // permanent outage is one line plus a periodic count, not a line per poll.
  const errorLog = new RepeatedLogCoalescer();
  const flushErrorLog = (): void => {
    for (const line of errorLog.clear()) {
      console.error(`[f402-ticker-telegram] ${line}`);
    }
  };
  try {
    do {
      let outcome: Awaited<ReturnType<typeof pollWatchedTickerOnce>>;
      try {
        outcome = await pollWatchedTickerOnce({
          probe,
          tracker,
          watermark,
          send,
        });
      } catch (error) {
        // A fault escaping the outcome union (transport creation, an
        // unexpected throw) must not kill the loop: log it coalesced,
        // keep watermark + seen-set untouched, and poll again next tick.
        const key = `error: poll threw: ${error instanceof Error ? error.message : String(error)}`;
        for (const line of errorLog.record(key)) {
          console.error(`[f402-ticker-telegram] ${line}`);
        }
        exitCode = 1;
        if (values.once || dryRun || stopping) break;
        await Bun.sleep(intervalMs);
        continue;
      }
      switch (outcome.status) {
        case "sent":
          flushErrorLog();
          console.error(
            `[f402-ticker-telegram] sent=${outcome.sent} watched=${outcome.watched} rows=${outcome.rows} watermark=${outcome.watermark}`,
          );
          watermark = outcome.watermark;
          break;
        case "baseline":
          flushErrorLog();
          console.error(
            `[f402-ticker-telegram] baseline watched=${outcome.watched} rows=${outcome.rows} watermark=${outcome.watermark}`,
          );
          watermark = outcome.watermark;
          break;
        case "noop":
          flushErrorLog();
          watermark = outcome.watermark;
          break;
        case "send_failed":
          flushErrorLog();
          console.error(
            `[f402-ticker-telegram] send failed ` +
              `error=${outcome.error} sent=${outcome.sent} (failed rows retry next poll)`,
          );
          // Advance the drain cursor but not the seen-set: the unsent row stays
          // uncommitted and the whole-list drain re-offers it next poll.
          watermark = outcome.watermark;
          exitCode = 1;
          if (outcome.retryAfterSec !== undefined && intervalMs > 0) {
            await Bun.sleep(outcome.retryAfterSec * 1000);
          }
          break;
        case "regressed":
        case "unsettled":
        case "error": {
          const key = `${outcome.status}: ${outcome.detail} (watermark unchanged)`;
          for (const line of errorLog.record(key)) {
            console.error(`[f402-ticker-telegram] ${line}`);
          }
          exitCode = 1;
          break;
        }
      }
      if (values.once || dryRun || stopping) break;
      await Bun.sleep(intervalMs);
    } while (!stopping);
  } finally {
    flushErrorLog();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await sessionProbe?.close();
  }
  return exitCode;
}

try {
  process.exit(await main());
} catch (error) {
  console.error(
    `[f402-ticker-telegram] fatal: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
