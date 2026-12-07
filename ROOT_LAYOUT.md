# Repository layout (root)

The root holds **workspace metadata and tool-discovered dotfiles** (`package.json`, `bun.lock`, `bunfig.toml`, `tsconfig.json`, `tsconfig.workspaces.json`, `.bun-version`, `.env*.example`, `.git*`, `.mailmap`, `.1password/`, `.agents/`, `.cursor/`, `.cursor-plugin/`, `mcp.json`, `skills/`), live root docs (`README.md`, `AGENTS.md`, `CONTRIBUTING.md`, `ROOT_LAYOUT.md`, and runtime-read `dashboard.md`), and the top-level source/ops directories listed below. Executable CLIs, scripts, and SSOT live in subdirectories (`cli/`, `scripts/`, `bin/`, `packages/sportsdesk-ops/bin/`) and link into `node_modules/.bin/` for `bun x <cli>` execution.

`tests/root_layout_policy.test.ts` enforces an explicit allowlist over every tracked top-level entry so dead or misplaced files cannot creep back into the repository root.

| Path            | Purpose                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| `bin/`          | Operator wrappers (`bin/dx`, `bin/wrangler`), image/XML/blob/seed CLIs, and CI AST gates                           |
| `catalog/`      | Fantasy402 sport navigation catalog ([catalog/README.md](catalog/README.md))                                       |
| `cli/`          | All `sportsdesk_*_cli.ts` entrypoints ([cli/README.md](cli/README.md))                                             |
| `client/`       | Browser-side overlay seam preload (`security-seams.preload.js`) and auth client                                    |
| `config/`       | Native lint configs (`oxlintrc*.json`), capture/slab configs, and CI ratchet baselines (`knip`, hygiene, promises) |
| `dashboard.md`  | Live surveillance dashboard template read at runtime by `bin/dx`, `packages/backend`, and UI panels                |
| `data/`         | Committed agent-tree, registry, contest, and profile snapshot datasets                                             |
| `design/`       | `tokens.toml` + generated `domain-branded-types.ts` ([design/README.md](design/README.md))                         |
| `docs/`         | Evidence portal, `docs/runbooks/`, `docs/architecture/`, `docs/artifacts.lock.json`                                |
| `examples/`     | Runnable feature-flag dashboard (`gen:features` / `check:features`) and Bun ANSI/PTY reference examples            |
| `infra/`        | launchd plists for daemon/session-refresh and Cloudflare Pages `_headers` ([infra/README.md](infra/README.md))     |
| `lib/`          | Shared modules; token math in `lib/validation/`                                                                    |
| `market/`       | Format-1 DSH Discover plugin catalog (`market/index.json`), gated by required `market-index` CI job                |
| `migrations/`   | PostgreSQL migrations (`001_operators.sql`, `002_sessions.sql`) run by `test:db`                                   |
| `packages/`     | Workspace packages (`api`, `ba-example`, `backend`, `contracts`, `nsh-desk`, `sportsdesk-ops`, `ui`)               |
| `schema/`       | SQLite/JSON schemas, `seed-profiles.sql`, and `preload/schema-inspect.ts` ([schema/README.md](schema/README.md))   |
| `scripts/`      | Generators, Manager Tools fetchers, capture, audits, CI scripts; `scripts/deploy/` for VPS/docs                    |
| `services/`     | Daemon, bot, R2, churn engine, webview server, ingestion ([services/README.md](services/README.md))                |
| `skills/`       | Bundled Cursor plugin skill (`skills/sportsdesk-desk-tools/SKILL.md`) paired with `.cursor-plugin/`                |
| `src/`          | SoA analytics, telemetry, pricing, and dashboard source modules                                                    |
| `static/`       | Token-compiled daemon HTML dashboards                                                                              |
| `tests/`        | Bun test suites and fixtures                                                                                       |
| `types/`        | Ambient `.d.ts` declarations (`env.d.ts`, `bun-api.d.ts`, etc.) ([types/README.md](types/README.md))               |
| `verification/` | TLA+/gate verification specs (`gen-tokens-zero-drift-gate`) and `manager-boot-oracle` pinned bundles               |
| `workers/`      | Cloudflare Workers (`fantasy402-bet-ingest`, `ppm-live-ticks`) and scheduled edge watchers                         |

**Harness plugins (`dsh-plugin*`).** Removable DeepSeek Harness bundles live at the root, each its own
package with a `cordis.patch.yml` manifest and a dependency-free `verify-load.mjs` smoke harness so it
can be installed, disabled, or removed independently: `dsh-plugin/` (Host tools), `dsh-plugin-ui/`
(composer desk-status row), `dsh-plugin-sidebar/` (left-sidebar SportsDesk desk page),
`dsh-plugin-security/` (read-only security/fraud console), and `dsh-plugin-watchlist-autobet/`
(paper-only watchlist autobet control plane). `tests/plugin_bundles.test.ts` enforces that every
bundle's `verify-load.mjs` passes; it does not prove a running Host UI.

**Deploy & reports**

- `bun run deploy` → `scripts/deploy/deploy_to_vps.sh`
- `bun run reports` → `scripts/deploy/run_reports.sh`
- `bun run deploy:docs` → `scripts/deploy/deploy_docs.sh`

**Bun CLI & subshell semantics:** moved to [docs/bun-cli-reference.md](docs/bun-cli-reference.md).
