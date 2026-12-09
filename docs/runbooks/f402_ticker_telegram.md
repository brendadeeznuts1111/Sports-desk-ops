# F402 live-bet Telegram bot — operator runbook

## What this is

A dedicated Telegram bot that watches the Fantasy402 bet ticker (`Manager/getBetTicker`)
and, the moment a new bet lands from a watched account, sends you the full bet card in
Telegram: login, wager number, time, type, channel, risk / to-win / volume, and every
leg from `ShortDesc`.

It is deliberately separate from the shared desk bot (`services/sportsdesk_telegram_bot.ts`,
`TELEGRAM_BOT_TOKEN`): this watcher has its own @BotFather bot and its own env names
(`TELEGRAM_TICKER_*`), so ticker alerts never mix with reports/mini-app traffic, and
rotating one token never touches the other. It also bypasses Bridge 3a's sanitized
aggregate on purpose — that pipeline strips login and legs for the public R2/WS sinks;
this one sends the raw row to your own chat. Sentinel rows (`ALERT` mirrors, `BLOCKED`,
`NON_SPORTS_DROP`) never alert, so a ticket fires exactly once, on its real row.

| Piece                                                                         | Path                                                                                |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Pure core (watch filter, dedupe, formatter, sender)                           | `lib/f402_ticker_telegram.ts`                                                       |
| Daemon CLI (session probe, loop, `--dry-run`/`--discover-chat`/`--test-send`) | `scripts/f402_ticker_telegram_daemon.ts` (`bun run telegram:ticker`)                |
| LaunchAgent installer                                                         | `scripts/install_f402_ticker_telegram_agent.sh` (`bun run telegram:ticker:install`) |
| Plist template                                                                | `infra/launchd/com.bookdeskops.sportsdesk.f402-ticker-telegram.plist`               |

## One-time setup

### 1. Create the bot (@BotFather)

In Telegram, message **@BotFather** → `/newbot` → pick a name and a username ending in
`bot`. Copy the token it returns. **Never paste the token into chat, a commit, or a
script** — it goes only into the 0600 env file below (revoke it in @BotFather if it
ever leaks). Then open your new bot and send `/start`; a bot cannot message you first.

### 2. Find your chat id

Put only the token in a scratch env file first, ask the bot for updates, and read back
the numeric chat id it reports:

```sh
mkdir -p ~/.local/state/sportsdesk && chmod 700 ~/.local/state/sportsdesk
umask 077
# editor of your choice; the file must end up 0600
$EDITOR ~/.local/state/sportsdesk/f402-ticker-telegram.env
#   TELEGRAM_TICKER_BOT_TOKEN=<token from BotFather>
chmod 600 ~/.local/state/sportsdesk/f402-ticker-telegram.env

bun --env-file ~/.local/state/sportsdesk/f402-ticker-telegram.env run \
  scripts/f402_ticker_telegram_daemon.ts --discover-chat
# -> chat_id=123456789 type=private from=@you text="/start"
```

### 3. Fill the env file and prove the path

```sh
# add to the same 0600 file:
#   TELEGRAM_TICKER_CHAT_ID=123456789
#   TELEGRAM_TICKER_WATCH_LOGINS=LOGIN1,LOGIN2
#   F402_AGENT_ID=<your agent, e.g. BILLY666>
# optional: TELEGRAM_TICKER_INTERVAL_MS=5000

ENV=~/.local/state/sportsdesk/f402-ticker-telegram.env

# one test card to the chat (proves token + chat id, no F402 session needed)
bun --env-file "$ENV" run scripts/f402_ticker_telegram_daemon.ts --test-send

# one live poll, cards printed instead of sent (proves session + watch list)
bun --env-file "$ENV" run scripts/f402_ticker_telegram_daemon.ts --once --dry-run
```

`--dry-run` includes the baseline rows (what is already on the ticker for your logins),
so a quiet account prints just the header lines. A live run establishes a **silent
baseline** on its first poll — bets already placed before the watcher started do not
spam you; only bets placed afterwards alert. Pass `--publish-baseline` to alert the
first poll's rows too.

### 4. Run it in the foreground first

```sh
bun --env-file "$ENV" run scripts/f402_ticker_telegram_daemon.ts --logins LOGIN1,LOGIN2
# Ctrl-C to stop. Polls every 5s by default (min 2s; --interval-ms overrides).
```

Log lines carry counts only (`sent=… watermark=…`, or the failure class) — never the
token, the session, or bet contents.

### 5. Install as a LaunchAgent (always-on on this Mac)

```sh
# from a clean checkout of the branch carrying this feature (the installer warns otherwise)
bun run telegram:ticker:install -- install
# or, if the env file does not exist yet, create it interactively (hidden token prompt):
bun run telegram:ticker:install -- install --create-env

scripts/install_f402_ticker_telegram_agent.sh status
tail -f scratch/f402-ticker-telegram.stderr.log
```

`install --print` renders the plist without writing; `--dry-run` prints the plan;
`--no-load` writes without bootstrapping; `uninstall` boots the agent out and removes
the plist (the env file is kept).

## How it polls (and the latency floor)

- Cadence: **5s default** (`TELEGRAM_TICKER_INTERVAL_MS` / `--interval-ms`, floor
  2s). Bridge 3a's reporting loop stays at its locked 15s; this watcher's whole job is
  latency, so it polls faster. Each poll drains the ticker through
  `createF402ReplayTransport()` (the cached session file / replay proxy — the only
  sanctioned live-read path) and fail-closed: a drain `error`/`regressed`/`unsettled`
  sends nothing and advances nothing.
- Dedup: a row is marked seen **only after** its Telegram send succeeds. A failed send
  (including a 429, whose `retry_after` the daemon sleeps out) retries that same row on
  the next poll instead of dropping it.
- Session: the watcher reads the shared session cache and refreshes it once on a 401.
  For 24h coverage keep the session-refresh agent installed
  ([f402_session_refresh.md](./f402_session_refresh.md)); a dead session surfaces as a
  `401`/`unauthorized` log line here, never as silence you can mistake for "no bets".

## Operating

| Situation             | Action                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Add/remove an account | Edit `TELEGRAM_TICKER_WATCH_LOGINS`, then `launchctl kickstart -k gui/$(id -u)/com.bookdeskops.sportsdesk.f402-ticker-telegram` |
| Rotate the bot token  | New token from @BotFather → update the env file → kickstart as above                                                            |
| No alerts at all      | Check the stderr log for `unauthorized` (session dead) or `telegram_not_configured`; then `--test-send` and `--once --dry-run`  |
| Too many alerts       | You are watching too much / the baseline was published; restart without `--publish-baseline`                                    |
| Stop it               | `scripts/install_f402_ticker_telegram_agent.sh uninstall`                                                                       |

## Verify

```sh
bun test lib/f402_ticker_telegram.test.ts   # filter, baseline, retry, format, sender (no network)
bun run telegram:ticker -- --help
bash -n scripts/install_f402_ticker_telegram_agent.sh
scripts/install_f402_ticker_telegram_agent.sh install --print --repo-path "$PWD" | plutil -lint -
```

## Security notes

- The bot token lives only in the 0600 env file (or the keychain under
  `TELEGRAM_TICKER_BOT_TOKEN` via `dx exec --with telegram`, where it is registered
  in `lib/secret_manifest.ts`). Never set `BUN_CONFIG_VERBOSE_FETCH` while it is loaded:
  Bun logs request headers verbatim.
- Bet cards contain customer login + legs by design — that is the point of the bot — so
  the destination chat should be yours alone. Do not add the bot to a group of people
  who should not see raw ticker rows.
- The daemon is read-only against Fantasy402: it issues only `getBetTicker` reads and
  Telegram `sendMessage`/`getUpdates` calls.
