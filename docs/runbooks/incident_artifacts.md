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

## Export locally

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
