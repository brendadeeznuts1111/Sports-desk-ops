---
name: sportsdesk-desk-tools
description: >-
  Inspect LinePros and SportsWidgets captures, GSLive wager states, ticker
  overlap, market snapshots, checkout status, freshness, links and endpoint
  evidence with the read-only sportsdesk-desk stdio MCP server.
---

# Sportsdesk desk tools

Use the `sportsdesk-desk` MCP server. Do not scrape `./bin/dx` stdout for these
questions.

## Tools

- `sportsdesk_status` — checkout (branch, HEAD, dirty, ahead/behind) and, unless
  `service` is false, whether the local webview on `:4020` is reachable and
  serving this source. An unreachable service stays unreachable. It is not an
  empty dashboard.
- `sportsdesk_wagers` — the v2 wager-state snapshot
  (`scratch/gslive-wagers-by-state.summary.json`). Reports: `summary` (default),
  `states`, `quality`, `automation`, `trends`. A missing file is `MISSING`
  (`reason: artifact_missing`). It is not zero wagers.
- `sportsdesk_data` — on-disk dataset inventory and capture freshness. A
  missing file is `MISSING`, never 0 records.
- `sportsdesk_markets` — staged reports. `report` is required: `combo-uniqueness`,
  `bridge`, or `backtest`. Each answer carries the artifact's `generatedAtIso`
  and age. An unknown report is refused.
- `sportsdesk_ticker` — use `pending` for the captured pending report, `wagers`
  for the ticker sample and `reconcile` for overlap across the two captures.
  Filters change row summaries. Reconciliation uses all distinct ticket numbers
  in both files, regardless of filter and display limit.
- `sportsdesk_links` — canonical manager deep links for one customer login.
- `sportsdesk_endpoints` — endpoint evidence. A missing ledger or spec is
  missing, never zero endpoints. `report: "service"` runs the route-surface
  check; it does not call a live process.
- `sportsdesk_weblogs` — getWebLog evidence. Counts only; it never calls the
  live manager API and never returns a customer id or an IP address.
- `sportsdesk_console_depth` — the console-depth chain the terminal resolves.
- `sportsdesk_terminal_profile` — the persisted terminal profile store. A
  missing database is `db.exists=false`, never zero profiles.
- `sportsdesk_search` — ranked, paginated, read-only search over the checked-in
  agent discovery index (`docs/agent-index.json`): skills, runbooks, docs,
  `package.json` scripts, `./bin/dx` subcommands, and all local/Bun MCP tools.
  Supports `query`, `kinds`, `server`, `limit` (`1..50`), and `offset`; fails
  closed (`ERR_AGENT_INDEX_MISSING`) if the index is absent.
- `sportsdesk_macro` — list or execute typed, versioned, read-only command
  macros (`desk_triage_brief`, `search_and_inspect_surface`,
  `customer_investigation_pack`, `market_and_ops_discovery`) inside an isolated
  `@cloudflare/codemode`-pattern QuickJS WASM sandbox (`lib/codemode_macro_sandbox.ts`,
  `lib/mcp_command_macros.ts`). Generates typed `declare const codemode`
  declarations from allowlisted tool schemas (`action: "list", includeTypes: true`),
  exposes no network/fs/env globals, bounds per-call and per-macro timeouts,
  enforces a tool-call budget and output size cap, redacts errors, and fails
  closed on unknown macros or non-allowlisted tools.

## Interpreting an operator report

- Record the agent, time range and date filter. A wager placed in one window
  can settle in another. For `sportsdesk_wagers`, compare `source.captureAgeMinutes`
  with file age (`source.ageMinutes`) and latest bet age (`window.ageMinutes`).
  A missing capture clock stays unknown even when the file was just rewritten.
- Count priced risk once per ticket. Distinct tickets can span several states.
  Use leg results for leg grades. A repeated parent result cannot grade each leg.
- Check `available`, `source.complete` and `source.totalCount` before quoting a
  ticker count. Separate partial or unknown samples from verified zero. A null
  amount means the sum could not be established in integer cents.
- For a stream replay, `source.sourceStreamMtimeIso` is the file modification
  time, a proxy for freshness. `source.generatedAtIso` dates the replay job.
  Older positions cron captures have only job time. A null stream time leaves
  feed freshness unknown. Neither clock establishes the time a wager settled.
- For reconciliation, check `measured` before reporting overlap. A GSLive
  match needs both ticket and customer agreement. A collision or missing
  customer leaves the comparison unavailable. Check `lineage` even when keys
  overlap. With `shared_ticker_replay` both samples derive from the ticker.
  With `pending_ticker_replay` the pending sample does. `unverified` leaves
  independence unknown. Require a separate raw `Report/Pending` response to
  verify open tickets. Overlap alone cannot prove a grade.
- For an authorized live verification, use the separate read-only command
  `bun run verify:ticker-pending --live`. It checks the ticker and open GSLive
  groups against `Manager/getPending` for explicit ownership, then checks the
  customer report. `pendingConfirmed` counts tickets before the internal Blob
  check. `verified` also requires matching group and selection bytes and the
  same leg numbers in both reports. Quote it with `checked`, `unchecked` and
  the read times. Separate `internalBlob.conflicts` from missing or unusable
  evidence in `internalBlob.unavailable`. A null result means unavailable.
  The command does not dispatch alerts.
- In `customer_investigation_pack`, only the manager links target the customer.
  Weblog counts cover the corpus. Pending counts cover the agent or desk.

## Remote tools

Check the target's tool list and revision first. The authenticated SportsDesk
HTTP tools at `desk-mcp.bookdeskops.com/mcp` compute from supplied inputs.
Check `inputPresence` on KPI and blotter replies before interpreting zeros.
The BookDeskOps operations Worker at `mcp.bookdeskops.com/mcp` reads report
samples and tick health. Check the wager observation separately from tick time.
The portal at `mcp-portal.bookdeskops.com/mcp?codemode=search_and_execute`
exposes selected upstreams through `portal_codemode_search` and
`portal_codemode_execute`. Registration alone cannot establish data freshness.

## Closed

This server does not deploy, capture feeds, dump the customer or downline
book, run the security or dev gates, or call the Fantasy402 manager API.
`SPORTSDESK_ADMIN_TOKEN` is for the separate HTTP spine (`bun run mcp:serve` on
`:4021`), not for these tools.

Cursor connects over stdio. The project config
(`.cursor/mcp.json`) runs
`bun ${workspaceFolder}/scripts/mcp_desk_server.ts`. The plugin config
(`mcp.json`) runs `bun ${CURSOR_PLUGIN_ROOT}/scripts/mcp_desk_server.ts`.
`bun run` with a relative script path closes the connection when the
process cwd is not the checkout.
