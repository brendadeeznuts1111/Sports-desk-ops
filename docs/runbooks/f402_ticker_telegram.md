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

## Repo-level secrets (current state, 2026-12-13)

The daemon reads `TELEGRAM_TICKER_*` from its 0600 env file; it never touches the
repo secrets. But the Actions secrets `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` on
Sports-desk-ops currently point at **this bot** (set 2026-12-13T20:03Z), so CI failure
pages and `r2-staleness-alert` arrive in this bot's private DM. That was the
expedient unblock while the desk bot token returned 401 (#672), not the split this
runbook describes: rotating this token now breaks CI paging and R2 alerting with it.
The end state is a dedicated CI/R2 bot (or the rotated desk bot), with those two
secrets pointed back at it.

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
# -> chat_id=123456789 type=private          (only id + type are printed, by design)
```

### 3. Fill the env file and prove the path

```sh
# add to the same 0600 file:
#   TELEGRAM_TICKER_CHAT_ID=123456789
#   TELEGRAM_TICKER_WATCH_LOGINS=LOGIN1,LOGIN2
#   F402_AGENT_ID=<your agent, e.g. YOURAGENT>
#   F402_BASE_URL=https://www.fantasy402.net  # portal origin the session was minted for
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
bun --env-file "$ENV" run scripts/f402_ticker_telegram_daemon.ts
# Ctrl-C to stop. Polls every 5s by default (min 2s; --interval-ms overrides).
# Watched logins and the agent come from the env file only — there are deliberately
# no --logins/--agent flags, because argv is visible to every local user in `ps`.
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
  retries that same row on the next poll instead of dropping it, but does not block the
  rest of the batch — one bad card never suppresses later alerts. Transport failures
  (429 `retry_after`, missing/invalid credentials) still stop the batch, and the daemon
  sleeps out a 429. Cards are clipped at HTML-entity/tag boundaries, so clipping can
  never produce a card Telegram rejects as unparseable.
- Session: the watcher reads the shared session cache and refreshes it once on a 401,
  with exponential backoff between refresh (login) attempts — 30s, 60s, 120s, … capped
  at 30 minutes (`sessionRefreshBackoffMs`). The backoff covers both refreshes that
  _fail_ and refreshes that succeed while the ticker still rejects the new session, so
  neither path can become a login-per-poll loop. A dead session therefore logs
  `unauthorized: session refresh backing off` and retries on schedule instead of
  hammering the portal login. For 24h coverage keep the session-refresh agent installed
  ([f402_session_refresh.md](./f402_session_refresh.md)); a dead session surfaces as a
  log line here, never as silence you can mistake for "no bets".

## Replay proxy (alternate egress)

If the portal edge starts returning a direct 403 for `/cloud/api/*` from the
daemon host's IP (login still works; every client variant — Bun `FetchSession`,
in-page Chrome fetch — is rejected identically), the transport's proxy branch
is the egress lever: run `scripts/f402_replay_proxy.ts` on a host with a clean
egress IP and point the daemon at it over an SSH tunnel.

```sh
# proxy host (token in that host's env only, never committed):
F402_REPLAY_PROXY_TOKEN=<32+ random chars> bun scripts/f402_replay_proxy.ts
# daemon host:
ssh -N -L 8795:127.0.0.1:8795 <proxy-host>
# add to the daemon env file (0600), same token value as the proxy host:
F402_REPLAY_PROXY_URL=http://127.0.0.1:8795
F402_REPLAY_PROXY_TOKEN=<same token>
```

The proxy requires the same token (`x-replay-proxy-token`), allows only
`www.fantasy402.com`/`fantasy402.com` HTTPS upstreams and GET/POST, passes
redirects through manual, and caps bodies at 1 MiB. Notes:

- The session JWT carries no IP claim (verified 2026-12-13), so a session
  minted locally is expected to work via the proxy; the `cf_clearance`
  cookie is presented as-is.
- The daemon refresh (WebView login) still runs locally — only API calls
  egress via the proxy. If the portal ever binds sessions to the minting IP,
  this stops working and the refresh must move too.
- Removing the proxy is just deleting `F402_REPLAY_PROXY_URL` from the env
  file and kickstarting; the direct path resumes immediately.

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
  in `lib/secret_manifest.ts`). The daemon refuses to start (exit 2) while
  `BUN_CONFIG_VERBOSE_FETCH` is set and any registered secret is populated — Bun logs
  request URLs/headers verbatim in that mode, and this process holds both the bot token
  (in the URL) and the F402 session cookie.
- Bet cards contain customer login + legs by design — that is the point of the bot — so
  the destination chat should be yours alone. The daemon accepts only numeric chat ids
  (users positive, groups/channels negative) and rejects `@channel` names, but a numeric
  _group_ id is still accepted — double-check the id `--discover-chat` prints is your
  private chat before installing. Startup/send-failure logs carry counts only, never
  the watched logins or wager numbers.
- `--from-body` fixture replays require `--dry-run` and refuse to run otherwise: a
  captured body must never be sent to the real chat by accident.
- Watched logins and the F402 agent are env-file only — never argv (`ps` is readable by
  every local user). `--discover-chat` prints only chat ids/types, never sender
  usernames or message text. The library sender accepts only `https://` API bases
  (`http://` solely on loopback for test doubles) because the token rides in the URL;
  the daemon itself always uses the default `https://api.telegram.org`.
- The daemon is read-only against Fantasy402: it issues only `getBetTicker` reads and
  Telegram `sendMessage`/`getUpdates` calls.
