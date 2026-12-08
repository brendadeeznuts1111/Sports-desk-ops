---
name: sportsdesk-desk-tools
description: >-
  Call the sportsdesk-desk stdio MCP server for checkout status, dataset
  freshness, wager and market snapshots, the ticker, links, and endpoint
  evidence. A missing artifact is MISSING. Deploy, capture, customer-book
  dumps, and the Fantasy402 manager API are not on this server.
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
- `sportsdesk_ticker` — captured pending bets and clipboard wager rows. Counts
  are summed at call time and carry the file's timestamp.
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
