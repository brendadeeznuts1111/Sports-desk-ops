# Runbooks & integration guides

Long-form operator and engineering runbooks live here so the repository root stays CLI- and config-focused.

Evidence ledger and OpenAPI citations use **filename only** (for example `operational_guardrails_runbook.md:153`); line numbers still match these files after the move.

| Document                                                                                           | Topic                                                                                      |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [../engineering-standards.md](../engineering-standards.md)                                         | Landed engineering standards (Bun 1.4.5, `Bun.semver`, `int32`, `ClvSlab`, MCP, pipelines) |
| [../architecture/signal-honesty.md](../architecture/signal-honesty.md)                             | Signal honesty ADR, cron audit, operator triage matrix                                     |
| [operational_guardrails_runbook.md](./operational_guardrails_runbook.md)                           | Fantasy402 Manager wire evidence, capture guardrails, getWebLog modes                      |
| [bun_server_runtime_shapes_runbook.md](./bun_server_runtime_shapes_runbook.md)                     | Bun `Server`, WebSocket handlers, TLS, replay shapes                                       |
| [bun_shape_contracts_runbook.md](./bun_shape_contracts_runbook.md)                                 | The 86 `Bun.*` / `"bun"` shapes + `bun:*` submodules this repo calls                       |
| [bun-pm-policy.md](./bun-pm-policy.md)                                                             | `bun install`, `bun.lock`, machine bunfig, `bun-deps`, `pm:doctor`                         |
| [token_architecture_and_verification_runbook.md](./token_architecture_and_verification_runbook.md) | Design tokens, CIEDE2000, WCAG, `gen:tokens`                                               |
| [cloudflare_r2_and_api_runbook.md](./cloudflare_r2_and_api_runbook.md)                             | R2 sync, API tokens, reporting pipeline archive                                            |
| [os_bun_cron_integration_guide.md](./os_bun_cron_integration_guide.md)                             | Crontab / systemd schedules for `bun run reports`                                          |
| [vps_domain_setup_runbook.md](./vps_domain_setup_runbook.md)                                       | `scripts/deploy/deploy_to_vps.sh` production install                                       |
| [wagers_live_capture_runbook.md](./wagers_live_capture_runbook.md)                                 | `wagers:capture` / `wagers:watch`: ajax.php artifact + journal                             |
| [f402_player_performance.md](./f402_player_performance.md)                                         | `performance:player`: 31-day P&L, carryover split, daily reconciliation                    |
| [f402_ticker_telegram.md](./f402_ticker_telegram.md)                                               | Dedicated Telegram bot alerting instantly on new live bets from watched logins             |

Day-1 desk workflow remains in [../OPERATOR_QUICKSTART_AND_10_MODE_RUNBOOK.md](../OPERATOR_QUICKSTART_AND_10_MODE_RUNBOOK.md).
