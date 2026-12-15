# Incident images and shift handoff

Open **Incident artifacts** in the Bun dashboard to preview a delivery and export its evidence.

- **Shift Handoff** lists up to 50 recent deliveries in the active Alerts filter.
- **DLQ & Alerts** opens the exact delivery from its expanded audit detail.
- **Live Wagers → Ticket Inspector** lists matching deliveries from the current filter, including
  retries. Both the ticket and customer must match. Only live feeds and local captures qualify.
  Display-only IDs, missing customers and fixture rows cannot link to the alert ledger.
  If a ticket link matches several customers, select the intended row in the table.

Choose **Card**, **Heatmap**, **Trend** or **L2 depth** to preview and download a single chart.
The depth control appears only for deliveries with recorded levels. **Export bundle** includes
all available charts. To attach a screenshot, review its visible contents for private data, choose
the file and click **Export with screenshot**. The screenshot is uploaded only for that action.
Switching deliveries or refreshing the preview clears the attachment.

The card reference shows the first 12 hexadecimal characters of the delivery ID's SHA-256 digest.
The bundle records the full digest and, on replay, the prior delivery's digest. Compare the
reference with the preview and check the failed attempt count before handing off the ticket.

## Read the evidence

The card dates the alert in UTC. Status reflects the retained ledger at export. `N/A` means
unreported. Stake and potential winnings use USD. Closing-line value (CLV) uses cents, including
fractional cents. Liability and gap come from separate signed integer cent fields. A numeric
wager reference can carry the desk's `W-` prefix. Customer fields, notes and operator IDs are omitted.
Handle the resulting ticket data as private.

If an alert includes [telemetry](../../lib/incident_snapshot.ts), the charts use its liability
samples and venue shares independently. Venue shares are 12 ordered observations per venue in
basis points. The depth chart uses the supplied level sizes. It is absent without depth data.
P0 and P1 counts come only from the recorded rail. What-if and execution cost are basis points.

The surveillance producer accepts optional `toWinUsd` and `telemetry` fields. It uses the existing
tier rules to decide whether to enqueue a delivery. The export reads retained evidence without
fetching fresh provider data or dispatching alerts. The manifest's `telemetryStatus` indicates
whether measurements were recorded, unreported, rejected during validation (`invalid_measurement`)
or dropped to preserve the atomic ledger write (`pipe_buf_budget`). Retries carry that reason.

When series or shares are absent, the corresponding chart shows counts of retained alert deliveries
in 12 five-minute bins ending at the alert time. These counts cover the available ledger across
tiers. A zero bin cannot establish that the feed was healthy or that there was no exposure.

## Verify current GSLIVE tickets

For an authorized live comparison with existing manager sessions, run
`bun run verify:ticker-pending --live`. Without `--live` the command prints usage
and makes no requests. It refuses a configured replay proxy. It never mints a
session, writes a capture, modifies the shadow ledger or dispatches an alert.

The comparison reads the current ticker, a six-hour GSLive bet report and the
agent's pending book. It then checks a separate `Report/Pending` response for up
to ten matching customers. The entire read must finish within 60 seconds.

| Output                  | How to interpret it                                                                                                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openLinks`             | One leading group token in the raw ticker description links the customer to one open provider ticket.                                                           |
| `invalidAmounts`        | Linked tickets with a missing, invalid or sub-cent amount, or zero stake.                                                                                       |
| `exactPairs`            | Linked tickets where both USD stake and potential winnings agree exactly to the cent.                                                                           |
| `managerMatched`        | The agent's `Manager/getPending` rows also agree on the provider ticket, explicit owner, both amounts and open state.                                           |
| `directTicketMatches`   | Of the manager matches, how many also share the ticker's wager number. Preserve the two original identifiers even when this is zero.                            |
| `checked` / `unchecked` | Manager matches covered by the customer requests and those outside the customer cap.                                                                            |
| `pendingConfirmed`      | Checked tickets also present in the correct customer's intact pending report with consistent amounts and pending legs. This is the previous verification count. |
| `internalBlob`          | Breakdown of those tickets into `matched`, `conflicts` and `unavailable`. A missing or unusable description or leg number takes precedence over conflicts.      |
| `verified`              | Tickets that also passed the internal description and leg checks. Equals `internalBlob.matched`. Each ticket counts once.                                       |

For each confirmed ticket, the verifier compares the ticker description with the
descriptions in both pending reports. It preserves the group digits, including
leading zeroes, and compares the full normalized UTF-8 bytes in memory. It allows
the ticker prefix, spacing and supported half-point entities to differ. Both
pending reports must contain the same leg numbers. An extra leg or a different
selection on any copy disqualifies the ticket.

The check accepts single GSLIVE descriptions up to 4,096 UTF-8 bytes after
normalization and rejects inputs over 4,096 code units before parsing. A
builder, contest, ambiguous group or incomplete description counts as
unavailable. No description, raw identifier or digest appears in the output.

An empty customer field in a customer-scoped report cannot establish ownership.
The manager book must name the owner first. A blank outcome is allowed only
with explicit status `P`. A conflicting owner, deleted or settled leg, or
fractional cent prevents confirmation. Never substitute a login for the owner.
When `ok` is false, `verified` and `internalBlob` are null and the process exits nonzero. A successful
read covers only those samples and does not establish the complete open book.

## Replay a private GSLIVE ticker

Use a separate dashboard process for a read-only review. Set `TICKER` to the collector's
append-only JSONL file, `REPORT` to an independently captured raw `Report/Pending` response
with a `Pending` array, and `BOOK` to the enriched customer JSON array. Use a dedicated
directory under the ignored `audit/` tree. The poller creates it with owner-only permissions.
Keep all three inputs and the SQLite database private.

```sh
bun --no-env-file scripts/f402_bet_ticker_bridge3a.ts \
  --from-jsonl "$TICKER" --pending-report "$REPORT" --score-book "$BOOK" \
  --shadow-ledger audit/ticker-shadow --once

SPORTSDESK_TICKER_SHADOW_DIR=audit/ticker-shadow \
  bun --no-env-file scripts/dev_dashboard.ts --host 127.0.0.1 --port 4034 --no-watch
```

The first read and file rotation establish a silent baseline. Run the first command again
after the next append or omit `--once` for polling. The command exits before creating the
manager session, WebSocket publisher or R2 sink. Each transaction commits the private
offset, unresolved candidates, latest poll counts and qualifying incidents together.
After a failure, correct the input and rerun with the same directory and ticker path.
The regular bridge's checkpoint and the Telegram dispatcher stay separate.

- Only GSLIVE rows with explicit customer and ticket IDs qualify. The ticker's `WagerNumber`
  must equal Pending's `TicketNumber`, including leading zeroes. Pending's `WagerNumber`
  identifies an item. Preserve both provider identifiers exactly. Similar timestamps or
  stakes cannot establish ticket identity.
- Supply a fresh independent report from the same book. The local positions cron can derive
  both dashboard feeds from the ticker. Its `live-bets.json` cannot verify the ticker.
  Check `sportsdesk_ticker` with `report: "reconcile"` for `shared_ticker_replay`.
  The reader accepts only a single `Pending` array at the root. Keep the original
  envelope intact. A copied array cannot prove which operation produced it.
- Never use `PendingDelete` or deleted-wager lists. Deleted legs can retain a
  pending status. A deletion marker or a nonzero or invalid win, loss or refund
  amount on any leg holds the entire ticket for review.
- Both risk and potential winnings must match the report's integer cents at the same scale.
  The match applies only to that ticket. Customer `sharp_score` uses the book's 0–100 scale
  and is divided by ten for the configured surveillance tiers. Customer CLV never fills
  missing ticket CLV. The shadow ledger records qualifying tiers without scheduling delivery.
- `waiting` counts unmatched tickets and missing scores. Refresh the report or book and poll
  again, even with no new ticker bytes. `held` counts conflicts and invalid pending evidence.
  Waiting and held rows expire 24 hours after ingestion. `excluded` counts ineligible rows,
  `skipped` counts unreadable lines, and `recorded` counts new incidents in this poll.

Review the latest 500 qualifying tickets in Live Wagers, DLQ & Alerts and Shift Handoff.
Their timestamps come from the ticker. The shadow dashboard disables alert delivery,
acknowledgment and retry. Its cards and bundles carry the `ticker-shadow` source, and its
charts count shadow observations only. Export from the dashboard for this mode. Run
`bun --no-env-file test tests/ticker_shadow.test.ts` for an isolated synthetic replay.

## Export a live ledger card locally

Set `DELIVERY_ID` to the alert's delivery ID. Run from the SportsDesk checkout with the same
local ledger as the dashboard.

```sh
bun --no-env-file scripts/export_incident.ts "$DELIVERY_ID"
```

The command writes a new file under `audit/incidents/` and refuses to overwrite it.
The web routes operate in memory.

## Dashboard API

Use the same session and CSRF policy as the dashboard. The service returns private, uncached
responses. `GET /api/incident/<delivery-id>/manifest.json` returns the available files, revision
and [Bun.Image placeholder](https://bun.com/docs/runtime/image#placeholders). Append
`?revision=<revision>` on downloads to bind them to the preview. The UI sends this automatically.
If the server returns 409, use **Refresh preview** and review the updated delivery. The revision
identifies the redacted snapshot. SHA-256 digests inside the bundle cover the individual files,
including the normalized screenshot when present.

| Resource                                          | Behavior                                                                                                                                            |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/incident/<delivery-id>/card.png`        | 1200 × 630 alert card. The short path `/incident/<delivery-id>/card.png` also works.                                                                |
| `GET /heatmap/<delivery-id>.png`                  | Heatmap for the selected alert, also available as `heatmap.png` next to the card.                                                                   |
| `GET /api/incident/<delivery-id>/bundle.tar.zst`  | Manifest with SHA-256 per asset, PNG card and heatmap, WebP preview, sparkline and optional depth chart.                                            |
| `POST /api/incident/<delivery-id>/bundle.tar.zst` | Include one raw screenshot as the body. Its normalized WebP joins the bundle. Check the pixels for private content before export.                   |
| `POST /api/incident/normalize/<kind>`             | Send raw image bytes. Returns WebP without enlargement. Long-edge limits are 128 for `avatar`, 256 for `logo`, and 1600 for `feed` or `screenshot`. |

Uploads are limited to 8 MiB and 16 million pixels. For HTTP 413 reduce the input size. For 415 or
422 supply a valid PNG or JPEG if a source codec is unavailable. The server accepts local bytes
only. It never retrieves an upload URL or writes back to an upstream provider.
