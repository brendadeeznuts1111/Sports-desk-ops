# Runbooks & integration guides

Long-form operator and engineering runbooks live here so the repository root stays CLI- and config-focused.

Evidence ledger and OpenAPI citations use **filename only** (for example `operational_guardrails_runbook.md:153`); line numbers still match these files after the move. For ranked cross-repo search over all skills, runbooks, docs, scripts, `./bin/dx` commands, and MCP tools, use `sportsdesk_search` (on the `sportsdesk-desk` stdio MCP server) or `bun run agent:search <query>` backed by [`../agent-index.json`](../agent-index.json).

| Document                                                                                           | Topic                                                                                      |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [../engineering-standards.md](../engineering-standards.md)                                         | Landed engineering standards (Bun 1.4.5, `Bun.semver`, `int32`, `ClvSlab`, MCP, pipelines) |
| [../architecture/signal-honesty.md](../architecture/signal-honesty.md)                             | Signal honesty ADR, cron audit, operator triage matrix                                     |
| [agent_tool_friction.md](./agent_tool_friction.md)                                                 | Agent tool-call friction audit and smoothing workflow (`bun run audit:tool-calls`)         |
| [bun-pm-policy.md](./bun-pm-policy.md)                                                             | `bun install`, `bun.lock`, machine bunfig, `bun-deps`, `pm:doctor`                         |
| [bun_runtime_regressions.md](./bun_runtime_regressions.md)                                         | Bun runtime regression checks and pin verification                                         |
| [bun_server_runtime_shapes_runbook.md](./bun_server_runtime_shapes_runbook.md)                     | Bun `Server`, WebSocket handlers, TLS, replay shapes                                       |
| [capture_weblog.md](./capture_weblog.md)                                                           | Account-scoped `getWebLog` capture for pending accounts (`--capture-pending`, `--from`)    |
| [cdn-pin-update.md](./cdn-pin-update.md)                                                           | Pinned CDN SRI hash update SOP                                                             |
| [cloudflare_r2_and_api_runbook.md](./cloudflare_r2_and_api_runbook.md)                             | R2 sync, API tokens, reporting pipeline archive                                            |
| [desk_credential_registry.md](./desk_credential_registry.md)                                       | Names-only desk key/credential registry, owners, `check:credential-registry`               |
| [external-view-canary.md](./external-view-canary.md)                                               | External-view guard canary checks                                                          |
| [f402_player_performance.md](./f402_player_performance.md)                                         | `performance:player`: 31-day P&L, carryover split, daily reconciliation                    |
| [f402_session_refresh.md](./f402_session_refresh.md)                                               | F402 session auto-refresh LaunchAgent and 0600 env-file setup                              |
| [session_health_service.md](./session_health_service.md)                                           | Read-only loopback listener and verification of F402 and GSLive sessions                   |
| [f402_ticker_telegram.md](./f402_ticker_telegram.md)                                               | Dedicated Telegram bot alerting instantly on new live bets from watched logins             |
| [fetch_content_type_wire_contract.md](./fetch_content_type_wire_contract.md)                       | Fetch `Content-Type` wire contract and R2 SigV4 hardening                                  |
| [graded_archive.md](./graded_archive.md)                                                           | Archive both raw graded exports to R2 and recover a verified ledger batch                  |
| [incident_artifacts.md](./incident_artifacts.md)                                                   | Incident cards, chart evidence, media uploads and shift handoff bundles                    |
| [live_desk_reads_runbook.md](./live_desk_reads_runbook.md)                                         | Live desk reads — bet ticker and pending wagers                                            |
| [operational_guardrails_runbook.md](./operational_guardrails_runbook.md)                           | Fantasy402 Manager wire evidence, capture guardrails, getWebLog modes                      |
| [os_bun_cron_integration_guide.md](./os_bun_cron_integration_guide.md)                             | Crontab / systemd / native Bun cron schedules for `bun run reports`                        |
| [r2_staleness_alert.md](./r2_staleness_alert.md)                                                   | R2 staleness alert operator runbook                                                        |
| [refresh_customer_history.md](./refresh_customer_history.md)                                       | Refresh retained customer history on the collector schedule                                |
| [telegram-alert-performance.md](./telegram-alert-performance.md)                                   | Telegram alert audit and alert-performance runbook                                         |
| [telegram_seeding.md](./telegram_seeding.md)                                                       | Telegram seeding runbook                                                                   |
| [token_architecture_and_verification_runbook.md](./token_architecture_and_verification_runbook.md) | Design tokens, CIEDE2000, WCAG, `gen:tokens`                                               |
| [vps_domain_setup_runbook.md](./vps_domain_setup_runbook.md)                                       | `scripts/deploy/deploy_to_vps.sh` production install                                       |
| [wagers-by-state.md](./wagers-by-state.md)                                                         | Wagers by state operator runbook                                                           |
| [wagers_live_capture_runbook.md](./wagers_live_capture_runbook.md)                                 | `wagers:capture` / `wagers:watch`: ajax.php artifact + journal                             |

Day-1 desk workflow remains in [../OPERATOR_QUICKSTART_AND_10_MODE_RUNBOOK.md](../OPERATOR_QUICKSTART_AND_10_MODE_RUNBOOK.md).
