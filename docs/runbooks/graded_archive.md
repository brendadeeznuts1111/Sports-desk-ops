# Recover the graded inputs for a BookLedger publish

The publisher archives both captures before any ledger POST. Prune-only bypasses the archive. A dry run reports hashes under `archivePreview` without changing R2, the ledger or the verified checkpoint.

## Scheduled refresh

The LaunchAgent runs `bun scripts/publish_book_ledger.ts --wagers-only --window-days=1 --refresh-grading` every 15 minutes. Add `--dry-run` for a read-only preflight with the collector environment. The existing session refresh agent must be healthy. Supply the agent ID through the existing Keychain entry or `F402_AGENT_ID`.

The collector queries `getGrading` for the agent using the portal calendar date and an overlapping window starting a day earlier. It saves only allowlisted fields. The two archived arrays can include the same wager and repeated parlay legs. The receipt counts distinct wagers and tickets after normalization. The publisher records changed tickets in `graded_wagers` independently of the stream because report ticket numbers and stream wager IDs have different meanings. This tick never prunes or performs a historical backfill.

The final ledger write must acknowledge the batch and report totals, even when no ticket changed. Only then does the collector replace the private checkpoint in `Scratch/ledger-reports/graded/`, writing `verified.json` last. On an upstream failure, a hash-verified checkpoint allows the wager tick to proceed. The run exits unsuccessfully and leaves the grading check time unchanged. Without a verified checkpoint it stops. A missing checkpoint on a successful capture triggers a full replay of the current windows.

When the last checkpoint predates event labels, the next incremental run also upserts tickets with a known matchup or selection. The marker records `eventLabelsPublished` after acknowledgement so later runs return to changed tickets only. Check `ledger_rollup` with the graded dataset grouped by event and by day to confirm both views read the same batch.

Compare the final batch ID and `gradingReceipt` with the BookDeskOps MCP `grading_status` tool. The dashboard and RSS/Atom entry `grading/status` show the last verified upstream check, latest portal grade time and bet acceptance date separately. A check expires after 30 minutes. An empty report does not confirm new outcomes. Check the session agent and `grading_refresh_failed` log event if the check falls behind.

## SportsDesk dashboard feeds

After BookLedger acknowledges the final grading batch, the verified marker also holds its receipt and batch ID. The dashboard publisher checks the marker against both archived input hashes before publishing the allowlisted counts and timestamps to `grading/status.json` in the private `sportsdesk-ops-reports` bucket. The source time is the upstream check time. The receipt expires after 30 minutes.

The same publisher joins `live-bets/latest.json` against the matching agent index and tree by agent ID. It writes the result to `live-bets/enriched.json`. Each game retains its own wager and amount fields with a separate hierarchy. The input is a bounded sample of the latest open wagers in the 24-hour window. Use `rowCount` for the sample size, `totalOpen` for the upstream denominator and `matchedCount` for hierarchy coverage. Never count the enriched sample as a second ingest of the same wagers.

Run `bun --no-env-file run scripts/publish_dashboard_feeds.ts --dry-run` from the active collector checkout. Append `grading` or `enrichment` for a single check. The template `infra/launchd/com.sportsdesk.dashboard-feed-publish.plist` runs `--publish` once per minute with the same four substitutions as the private report publisher. The job uses Keychain access to the reports bucket and has no messaging or portal login step.

Unchanged source captures do not advance R2 upload times. Writes require the previous ETag or an absent object, then verify bytes and SHA-256 on readback. See `~/.local/state/sportsdesk/dashboard-feeds.stdout.log` for changes and `dashboard-feeds.stderr.log` for failures. Compare the authenticated dashboard's grading batch with MCP `grading_status`. Check the sample time against the five-minute limit and the directory time against the one-day limit.

## Collector configuration

- For manual file-based runs without `--refresh-grading`, keep `Scratch/graded/graded-today.json` and `Scratch/graded/graded-scheduled.json` in the collector checkout. Each must be a UTF-8 JSON array of objects. An explicit empty array has zero rows. Missing, malformed or changing inputs stop the run. Replace completed files atomically.
- Give the collector's existing private environment file `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` with read and write access to the private `f402-backups` bucket. Keep the existing reports access and `LEDGER_WRITE_TOKEN`. The archive uses the account's Cloudflare endpoint regardless of the reports bucket or custom S3 endpoint. Never put credentials into the plist, logs or source control.
- Verify the account has an enabled indefinite lock named `immutable-graded-v1` on `graded/v1/` in `f402-backups`. Keep the bucket private. The publisher cannot administer or inspect bucket locks with object credentials. Monitor configuration drift separately. Removing the rule would remove server-side protection against overwrite and deletion.

## Verify a batch

Run `bun scripts/publish_book_ledger.ts --graded-only --dry-run` first. Check the two row counts, byte lengths and SHA-256 digests. On the next normal publish, find `graded_archive_verified` on stderr. Its batch ID, manifest key and SHA-256 are available even if a later ledger operation fails. A manifest proves capture archival only. Check the final ledger result separately.

The collector uploads the original bytes under `graded/v1/sha256/<sha256>/<original-filename>` with create-only writes. Existing bytes must match the digest and size. After verifying both objects, the collector writes and verifies `graded/v1/batches/<batchId>.json`. A failed attempt may leave one reusable object. A retry with a fresh batch ID writes a new manifest. A missing or corrupt read-back stops all ledger writes. Check R2 permissions, connectivity and capture integrity before retrying. Never replace a conflicting object.

## Restore into an isolated directory

1. Use the logged key to download the manifest from the private bucket. Compare its SHA-256 with the logged digest and check the batch ID. The UTC `capturedAt` is the collector's file read time.
2. Download each `files[].key` into a new private directory under its `name`. Never overwrite the live collector inputs. Verify both `byteLength` and `sha256` before parsing. For example, run `wc -c graded-*.json` and `shasum -a 256 graded-*.json` in that directory.
3. Compare the two JSON array lengths with the manifest. For a separate reconciliation, pass the recovered paths to the graded audit CLI with `--today` and `--scheduled`. The December 11 count assertion applies only to the specific original snapshot.

These files contain private customer history. Keep recovered copies outside Git and restrict access to authorized operators.
