# R2 staleness alert — operator runbook

## What this detects

The `r2-staleness-alert` GitHub Actions workflow runs every 15 min and HEADs the four bridge keys
under `https://pub-d061f943df0e4477ba7ff200721eddb1.r2.dev/`, through the same transport the desk
uses (`lib/r2_probe_fetch.ts`): presigned when R2 credentials resolve, anonymous otherwise. If any
key's `Last-Modified` is older than its per-key SLA, it posts one summary message to the Telegram
chat named by `TELEGRAM_CHAT_ID` and exits the job non-zero (so the workflow-failure email is a
second alert channel on top of the Telegram post).

A probe the bucket refuses (HTTP 401/403) is reported as `unreadable`, not `stale`/`error`: the
key's age is unknown, and the alert must not blame a key for the probe's own authorization.

## The v1 target set

| Key                           | SLA   | Source                          |
| ----------------------------- | ----- | ------------------------------- |
| `f402-bet-ticker/latest.json` | 1h    | bridge3a wager ticker rollup    |
| `gslive-tally/latest.json`    | 1h    | bridge3c open-bets rollup       |
| `f402-weblog/latest.json`     | 1h30m | weblog pointer (hourly cadence) |
| `wagers-by-state/latest.json` | 1h    | wager-state histogram           |

The alert target list lives in `BRIDGE_STALENESS_TARGETS` in `lib/r2_staleness.ts`.
BookDeskOps checks its required private R2 objects separately with `r2_feed_freshness`.

## Recover the two GSLive reports

Use a verified Manager Tools session from the operator Keychain. When the session
expires, renew it with `bun --no-env-file run gslive:login`. Stop on an interactive
sign-in requirement. Never send credentials or session values in messages.

The dedicated Mac LaunchAgent `com.sportsdesk.gslive-session-refresh` checks a
one-hour Manager Tools report every five minutes. It runs
`bun --no-env-file run scripts/refresh_gslive_session.ts --scheduled`. Use
`--dry-run` for a read-only access check. A recognized session expiry first
tries the existing session exchange. If that also confirms expiry, the agent
reserves one Keychain sign-in. A failed sign-in stays paused across launches.
Use `--pause-login` after a known rejection to record that pause before loading
the agent. A successful report clears the pause. Challenges, ambiguous errors
and timeouts do not trigger a password attempt.

Authenticated dashboard health reads only the private receipt at
`~/.local/state/sportsdesk/gslive-session-health.json`. Check the report status
and the publication time separately. The collector publishes both reports on
the first verified run and approximately every 15 minutes thereafter. A
publication counts only after all three objects pass byte and SHA-256 checks.
The agent never starts the shared scheduler or sends a digest. To stop only
this job, run `launchctl bootout gui/$(id -u)/com.sportsdesk.gslive-session-refresh`.

Run `bun --no-env-file run scripts/refresh_gslive_rollups.ts --dry-run` to validate the
24-hour open tally and seven-day state summary. Both use the full requested window.
An authentication error, an empty response or old source data leaves R2 unchanged.
After checking the event time and counts, run with `--publish` to capture again and
verify the daily tally, its pointer and the state summary in that order. These are
three separate conditional writes. Inspect any partial write before retrying.
Check both publication age and event age on the dashboard. This command runs once
and does not start the digest scheduler or send Telegram messages.

## Recover the private pending and directory reports

Use `scripts/publish_report_feeds.ts` for the `sportsdesk-ops-reports` bucket. It runs
independently of the digest scheduler and sends no Telegram messages. The operator's
Keychain provides the existing R2 credentials, portal session and pending scope. Keep
the directory subtree in `~/.local/state/sportsdesk/report-directory-scope.json` with
mode 0600 and string fields `agentID` and `agentType`. Match the existing authorized
subtree, including the same root IDs. Never commit the file or print its contents.

Run `bun --no-env-file run scripts/publish_report_feeds.ts --dry-run` first. Compare
the counts with the existing reports. The dry run fetches fresh inputs and validates
the prior objects without writing R2. Append `pending` or `directory` to restrict
the target. Check the ticker separately with `--dry-run ticker`. Use `--publish ticker`
to update only that report. The default manual scope remains pending and directory.

Render the four placeholders in `infra/launchd/com.sportsdesk.report-feed-publish.plist`
with the home directory, checkout, Bun binary and its directory. Validate with
`plutil -lint` before loading the user agent. Unscoped `--scheduled` polls pending and
the F402 bet ticker every 15 minutes. It refreshes `agent-index/latest.json` and `agent-tree/latest.json`
together after six hours or when observation times differ. Each write requires the
previous ETag and verifies the byte count and SHA-256 on readback. The two directory
writes are separate. If one fails, the next tick detects the incomplete pair.

The ticker uses the cached F402 session and reads the complete ticker from cursor zero.
It publishes only the sanitized aggregate at `f402-bet-ticker/latest.json`. It leaves the
streaming cursor, WebSocket and Telegram jobs alone. A partial page, empty capture,
unchanged or regressing event time, or event older than 15 minutes preserves the last
object. Compare the receipt's `asOf` with the event time in the dashboard R2 tab.

Check `launchctl print gui/$(id -u)/com.sportsdesk.report-feed-publish` and the
receipts in `~/.local/state/sportsdesk/report-feeds.stdout.log`. Verify both directory
objects have the same write ID and confirm all three keys with `r2_feed_freshness`.
Investigate errors in `report-feeds.stderr.log` before retrying. Keep the shared
scheduler stopped during a reports-only recovery.

## Required repo secrets

Set under **Settings → Secrets and variables → Actions → Repository secrets**:

- `TELEGRAM_BOT_TOKEN` — the bot token (NOT a user-bot token, keep it in the keychain locally,
  never in the repo).
- `TELEGRAM_CHAT_ID` — numeric chat id. Send `/chatid` to the bot in your target chat to get it.
- `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` — a read-only R2 S3 key pair. These are the same
  names the local keychain uses. The workflow also pins the public account and bucket identifiers
  (`CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_NAME`) as plain values.

The runner signs `R2_PUBLIC_BASE` requests with those credentials, so the bucket stays private.
If the pair is missing it falls back to the anonymous HEAD and reports the refusal. **Do not enable
`r2.dev` public access to make the probe work**: the bucket also holds `customer-profiles/latest.json`
and the archives, so public hosting would expose customer-identifying data. A public gateway, if
needed, must be a scoped Worker or a separate bucket carrying only the approved aggregate keys.

## Probe sheet (an independent engineer can run this)

```sh
# 1. Does the library pass tests?
bun test tests/r2_staleness.test.ts
#    Expected: the suite passes (do not hardcode a test count)

# 2. Does a live dry-run against production R2 work?
bun run scripts/r2_staleness_alerter.ts --dry-run
#    Expected: JSONL report line + a rendered message if anything is stale;
#              exit 0 if all fresh, 2 if degraded.

# 3. Does the workflow file lint?
yamllint .github/workflows/r2-staleness-alert.yml  # or act -l

# 4. One manual run from the GH UI:
#    Actions → "r2-staleness-alert" → Run workflow → dry_run: true
#    Expected: JSONL report + rendered message in the job log, no Telegram post.
```

## When the alert fires

The message names which key is stale and how old it is. Most common root causes, in order of
observed frequency:

1. **F402 session rotation broke the bridge** — the rollup scripts rely on
   `~/.config/sportsdesk/gslive-session` or `F402_BEARER_TOKEN`. Recover with
   `bun run session:login --from-keychain` on the operator Mac. Check
   `scratch/bridge-rollup-cron.jsonl` — each line is one **cycle** (`updatedAt`, `jobs[]`,
   `alerts[]`), not a flat job row. Inspect the latest cycle:

   ```sh
   tail -1 scratch/bridge-rollup-cron.jsonl \
     | jq '{updatedAt, jobs: [.jobs[] | {id, ok, durationMs, error}]}'
   ```

2. **Operator Mac asleep / crashed** — `pgrep -fl 'live_positions_cron'` returns empty.
   Restart the local cron and consider moving supervision to a `launchd` `LaunchAgent` with
   `KeepAlive` + `StartInterval` so a reboot or sleep does not kill it silently.
3. **R2 incident** — `curl -I https://pub-d061f943df0e4477ba7ff200721eddb1.r2.dev/f402-bet-ticker/latest.json`
   returns 5xx. Check Cloudflare status.
4. **`unreadable`** — the same HEAD returns 401/403. Test a _nonexistent_ key and the bucket root
   too: a 401 for all three means the bucket refused the read itself, not a per-key ACL. Public
   hosting is off. Either re-enable the `r2.dev` subdomain under the bucket's Settings → Public
   access, or give the runner read-only credentials. Prefer credentials: `live-bets/latest.json` and
   `live-wagers/latest.json` are published to this bucket and carry customer logins, so re-opening
   the public host re-exposes them.

## Limitations (v1)

- **Partial dedup.** An `unreadable`-only report posts to Telegram at most once an hour (top-of-hour
  window) so a permanent access problem does not post every 15 min; the run still fails and the
  summary still records every run. Real staleness posts immediately. A 4-hour _stale_ outage still
  yields ~16 messages. Migrate to edge-triggered when the SNR warrants it.
- **GitHub Actions cron is not guaranteed on-time.** 5–10 min skew is normal at peak. Still well
  within budget at 15m cadence against 1h SLAs. Migrate to Cloudflare Workers cron triggers if
  tighter is needed.
- **The workflow needs this repo's `bun.lock`.** Any lockfile drift that breaks `bun install
--frozen-lockfile` silently takes the alerter offline. CI already runs `bun install` on PRs,
  so lockfile drift surfaces on PR open.
