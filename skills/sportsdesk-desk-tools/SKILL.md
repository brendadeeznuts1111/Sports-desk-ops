---
name: sportsdesk-desk-tools
description: >-
  Call the sportsdesk-desk MCP tools for checkout status, the wager-state
  snapshot, and staged market reports. A missing artifact is MISSING. Deploy,
  capture, and the Fantasy402 manager API are not on this server.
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
- `sportsdesk_markets` — staged reports. `report` is required: `combo-uniqueness`,
  `bridge`, or `backtest`. Each answer carries the artifact's `generatedAtIso`
  and age. An unknown report is refused.

## Closed

This server does not deploy, capture feeds, or call the Fantasy402 manager API.
`SPORTSDESK_ADMIN_TOKEN` is for the separate HTTP spine (`bun run mcp:serve` on
`:4021`), not for these tools.
