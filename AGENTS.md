# AGENTS.md — sportsdesk-ops

Operator tooling for the Fantasy402 sports desk: ingestion, settlement, combo/CLV analytics, the R2
portal and the VPS service. Bun **1.4.5** (`package.json` `engines.bun` / `.bun-version`).

The pinned runtime is stable `1.4.5+a7733435c`. Some notes below were first measured on canary
builds (`1.4.4-canary.1`, `1.4.5-canary.1`); where a behaviour exists only on a canary the note says
so. Re-check any version-scoped claim against the pin before relying on it.

Landed engineering standards (runtime pin, `Bun.semver`, `int32`, `ClvSlab`, MCP discovery,
WebP metadata, Keychain signing, F402 / PLIVE read-only pipelines, core-vs-brand
separation, code style, and the gate script map) are in [docs/engineering-standards.md](docs/engineering-standards.md).

## Verification loop

### Inner loop — during development

Pull requests and `dev` pushes run **`market-index`**, **`verify-changed`**, **`lint-native`**
(canary: `verify:lint-surface`, `lint:native`, `lint:native:type-aware`,
`lint:floating-promises:baseline`, `lint:no-cast-to-brand:baseline`, `lint:verify-surface`), and
(on `main`-targeted PRs) **`code-mode`**. Inside **`verify-changed`**,
PR CI runs `bun fmt --no-script --check --changed` + `--debug-check`, `pm:prune:check`,
`check:profile-code-mode-host-seal`, `@sportsdesk-ops/contracts` build, `verify:licenses`,
`audit:deps`, `typecheck`, `check:agent-guards`, `check:agent-text`, `check:closing-keywords`, `check:derived-contracts`, `governance_check.ts --report-only-expiry`,
`check:hygiene-baselines`, `check:bet-path-guard`, `check:pr-duplicate-commits`, `check:hotspot-ssot`, `check:changed-test-coverage`, `bun:docs-mcp surfaces --check` + `bun_shape_contracts.ts --check`,
`bin/check-innerhtml.ts` + `dashboard_credentials.test.ts`, the promoted fast main gates
(`artifacts:lock`, `check:route-surface`, `check:secrets`, `audit:secrets`, `audit:ops`,
`bin/check-fetch-init.ts`, `bin/check-signal-honesty.ts`, `verify:manager-oracle-slices`,
`gen:tokens:gate`, `test:docs`, `f402_har_redaction_proof_verify.test.ts`),
`check_demo_fixture.ts`, `project_rankings_summary.ts --policy`, `verify:docs`, install-graph
gates (`react_version_pairing.test.ts`, `peer_satisfaction.test.ts`), `test:repo-policies`, `test:changed`,
`check:dead-code`, `test:colocated`, `test:pm-contracts`, `test-changed-plugins`, and
`test-changed-nsh` — not the full `main`-branch test suite. `tests/ci_agents_parity.test.ts` pins
this list against `.github/workflows/ci.yml`. Never run the whole suite (`bun test` /
`bun test tests/`) on iterative edits; use **`bun run verify:fast`**:

```sh
bun run verify:fast          # auto-format (bun fmt) changed files + typecheck (.ts+.tsx) + scoped
                             # native bun lint (--deep adds --type-aware) + path-triggered gates +
                             # test:changed, in parallel (~1–2s); --check for read-only fmt check,
                             # --no-lint to skip when no canary binary is available
bun run test:changed         # parallel changed-only tests
bun run test:shard           # parallel head shard (1/8) when root configs are dirty
```

**`bun test --changed` follows module imports, not data:** editing an imported module runs its
importers, but a data/config-only diff (`data/*.json`, `tests/fixtures/**`, `bunfig.toml`) selects
zero tests. `verify:fast` recovers suites referencing changed paths under `data/`, `tests/fixtures/`,
`design/`, `schema/`, `config/`, `bunfig.toml` or `.bun-version` (`test:readers`, up to 25 suites)
and prints the owner command for unreferenced or high-fanout paths (`.bun-version` →
`tests/bun_runtime_pin.test.ts`, `bunfig.toml` → `tests/bun_config_policy.test.ts`, `schema/` →
`bun run schema:gate`).

### PR & git guardrails

- **Bet-path guard (`bun run check:bet-path-guard`):** edits to bet-path/red-team files (authoritative
  list in `scripts/check_bet_path_guard.ts`: `lib/live_bets.ts`, `src/live_bets/`,
  `lib/watchlist_autobet.ts`, `lib/bet_flags.ts`, `lib/layoff_risk_engine.ts`, etc.) fail CI unless
  approved via the `bet-path` PR label or a `Bet-Path-Audit: <reason>` line (`>= 8` chars) in the PR
  body.
- **Duplicate commits (`bun run check:pr-duplicate-commits`):** fails on duplicate
  `git patch-id --stable` commits within a PR or already landed on base.
- **`CODEOWNERS` & hotspots (`.github/CODEOWNERS`, `bun run check:hotspot-ssot`):** pins single-owner
  review on design token SSOTs, bet-path files, and CI/agent contract roots.
- **Changed-test coverage (`bun run check:changed-test-coverage`):** PRs adding `>= 200` prod lines
  require a `>= 0.50` test-to-prod ratio; new prod modules (`>= 40` lines) must be covered by a test.
- **Repo policies (`bun run test:repo-policies`):** layout, shared primitives, silent catches, lint
  suppressions, `Bun.semver`, CI/`AGENTS.md` parity, workflow YAML, `bunfig.toml`, repo-wide
  unresolved imports (`bun run check:unresolved-imports`), MCP handler/schema/doc/test parity
  (`tests/mcp_handler_policy.test.ts`), checked-in agent discovery index freshness/coverage
  (`tests/agent_search_index_policy.test.ts`, `bun run check:agent-index`), read-only codemode
  command-macro sandbox & allowlist enforcement (`tests/mcp_command_macros_policy.test.ts`), and
  host-realm `AsyncFunction`/`Function`/`eval` code-mode sandbox enforcement
  (`tests/code_mode_sandbox_policy.test.ts`).
- **Agent text, guards & closing keywords:** enforced by `bun run check:agent-text`,
  `bun run check:agent-guards`, and `bun run check:closing-keywords`.
- **Shape runbook regen:** after changing `Bun.*` API usage, stage first, then run
  `bun scripts/bun_shape_contracts.ts --write` (checked by `bun scripts/bun_shape_contracts.ts --check`).
- **Git merge policy:** merge commits only (`git merge origin/main`), never force-push. Before
  deleting a branch checked out in an auxiliary worktree, detach `HEAD` or prune the worktree.

### Full `main`-branch chain — pre-merge or scheduled only

`./bin/dx` is the operator entrypoint (`README.md` §"Day-1 Operator Onboarding");
`scripts/deploy/deploy_to_vps.sh` / `./bin/dx deploy` ship to the VPS. CI job **`verify`** runs the
chain in order on `main` pushes and scheduled cadences and stops at the first failure. Job
**`market-index`** is the required check on `main` for catalog edits.

`bun run ci:local` replays the sequence below (`--list`, `--keep-going`, `--install`); prefer it to
assembling the steps by hand. This block is the canonical order:

```sh
bun run pm:prune:check
bun run --filter '@sportsdesk-ops/contracts' build
bun run verify:licenses
bun run verify:manager-oracle-slices
bun run check:hygiene-baselines
bash scripts/ci/run-manager-oracle-gates.sh
bun test lib/f402_har_redaction_proof_verify.test.ts
bun run format:check
bun run format:debug-check
bun run typecheck
bun run check:agent-guards
bun run check:agent-text
# lint-native is a separate required CI job on canary, not a step in this chain; on a machine
# with a native bun lint binary, `bun run lint:check` is the equivalent read-only gate
bun run check:derived-contracts
bun run test:docs
bun run verify:docs
bun run check:route-surface
bun run check:secrets
bun run audit:secrets
bun run bun:docs-mcp surfaces --check tests/bun_docs_surface_baseline.json
bun run audit:ops
bun run artifacts:lock
bun run tasks:render --no-color --columns 0 >/dev/null && bun run docs:render
bun run gen:tokens:gate
bun bin/check-fetch-init.ts --verbose
bun bin/check-innerhtml.ts --verbose
bun bin/check-signal-honesty.ts --verbose
bash scripts/ci/install-nsh.sh && bun run nsh:doctor && bun run nsh:verify
CI=true bun run schema:gate
bun run test:market-index                       # CI: Validate market index (REQUIRE_MARKET_INDEX=1)
bun test tests/ --parallel --reporter=junit --reporter-outfile=junit-report.xml --timings=config/test-timings.json
bun run check:dead-code
bun run test:db
bun run test:colocated
bun test --timings=config/test-timings.json      # local convenience: full suite + all colocated tests
```

`config/test-timings.json` is a committed scheduling hint: with `--timings`, `--parallel` starts the
slowest files first, so the deliberate ~12.6 s SSE keepalive soak
(`tests/sportsdesk_mcp_server_soak.test.ts`) overlaps the rest of the suite instead of extending it
(plain `bun test` serializes it at the end and is ~12 s slower; measured 2026-11-17: 29.5 s vs 18.5 s).
`bun run test` merges it with the gitignored `.bun-test-timings.json`, which `--update-timings` rewrites.
Regenerate the committed baseline after large suite changes:
`bun test --parallel --timings=config/test-timings.json --update-timings`.

When you change `market/**`, the `@deepseek-ai/dsh-plugin-market-index` devDep, or the market steps
in `.github/workflows/ci.yml`, run **`bun run test:market-index`** first. Discover contract:
[market/README.md](market/README.md). Upstream format:
[DSH plugin market index Agent Note](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/feature/2026-10-02-plugin-market-index-format.md).

### Before a long run

`bun run agent:doctor` reports the gaps that otherwise surface one failed call at a time: worktree
`node_modules`, installed-package drift from `bun.lock` (the 2026-11-17 red-typecheck cause),
blocked dependency lifecycle scripts (`bun pm untrusted` exits 0 either way, so a
skipped native build is otherwise silent), the gitignored `enriched_customers_full.json`, feed
provenance, dist staging, graphviz, `Bun.WebView` availability, the `:4020` daemon, sandbox write
access and the Pages deploy token. The tool-call audit lives in
[`docs/runbooks/agent_tool_friction.md`](docs/runbooks/agent_tool_friction.md) and is reproducible
with `bun run audit:tool-calls`.

## Agent friction quick reference

**Workspace and edits**

- **Anchor to the checkout root (`git rev-parse --show-toplevel`).** Write repository code, tests
  and config inside the worktree — never into an isolated agent `$HOME` directory.
- **Read immediately before `edit`.** `bun fmt`, `docs:stage`, `artifacts:value` and the feed
  poller rewrite tracked files; a read taken before them is stale (`FS_STALE_VERSION`). Re-read
  after any formatter or generator.
- **`write` for new files, `edit` for existing ones.** `FS_NOT_OBSERVED` means this session has not
  read the file: read it, then retry — one extra call, not a workaround.
- **Writes outside the workspace are denied** (for example `~/.dsh`). The pre-push gate still runs;
  only its log and proof-cache writes fail. Do not retry them.
- **Derive counts, never hardcode them.** File, test, rule and plugin counts drift on every commit.
  State the behavioural contract and let `bun test`, `Bun.Glob` or the committed baselines
  (`tests/bun_docs_surface_baseline.json`, `docs/artifacts.lock.json`) enforce exactness. Prefer
  generating an inventory from its source over writing one down.
- **Regenerate derived artifacts from the committed state.** Generators that scan `git ls-files`
  (the shape catalogue, its runbook, the Bun docs baseline) cannot see an untracked file, so
  generating before staging writes an artifact CI rejects. Stage first, regenerate, commit both.

**Evidence and citations**

- **Citations pin line numbers.** Insert code below cited ranges, or re-point anchors in
  `docs/evidence/ledger.json` plus the citing docs. `bun run check:spec-citations` names the
  corrected range when an anchor drifts; `--sync-anchors` applies the unambiguous moves (anchor
  occurs exactly once in the file, span preserved). Ambiguous or vanished anchors still fail —
  they do not identify one site.
- **Evidence labelling:** any claim in docs or commits states what was measured and when. The docs
  gates exist because fabricated contracts shipped before.
- **A gate verdict belongs to the tree it ran in.** `bun fmt`, `bun check` and `oxlint` read
  `bunfig.toml` and `tsconfig.json` from the working tree, so another session's uncommitted config
  decides the answer. 2026-11-18: `bun fmt --check` failed on a committed file only while an
  uncommitted `[[fmt.overrides]]` block was present; that file passes under every committed
  `bunfig.toml` (pre- and post-#384). The same checkout also loses work when the other session
  switches branches, which is why a claim about `main` gets verified in a clean worktree
  (`git worktree add --detach`) rather than in the shared one.

**Bun toolchain**

- **Linting is native `bun lint` on canary only.** Stable 1.4.5 has no native linter (`bun lint`
  runs the package `"lint"` script). `lint:check` / `lint:canary` / `lint:bun` resolve `BUN_LINT_BIN`
  or `bun-canary` and exit 2 if absent (`bun run lint:native:doctor` prints candidate probes). CI's
  required `lint-native` job runs `lint:native` (`config/oxlintrc.json` via `bunfig.toml`, carrying
  Bun-only `bun/*` and `bun:test/*` rules) and `lint:native:type-aware`
  (`config/oxlintrc.type-aware.json`, after `bun run nsh:check`). `config/oxlintrc.oxlint.json` is
  the derived stock-oxlint projection (`bun run lint:portable` / `bun run lint:portable:write`). Pin
  stays exact across `.bun-version`, `engines.bun`, `packageManager`, and `@types/bun`.
- **`bun:bundle` AST constraint:** `feature()` from `"bun:bundle"` may appear only directly inside an
  `if` condition or ternary (enforced by `tests/feature_bundle_ast.test.ts`); test `--feature=FLAG`
  via subprocess (`Bun.spawnSync`).
- **`Bun.semver` is enforced** by `config/oxlintrc.json` and `tests/bun_semver_policy.test.ts`
  (allowlisting only `tests/market_index.test.ts`). `Bun.semver.satisfies(v, range)` ignores a third
  arg and is tuple-bound for prereleases; gate floors with `Bun.semver.order(v, "1.4.4-0") >= 0`
  (`lib/manager_fetch.ts`).
- **Never `bun x <name>` for a repo-declared bin** (enforced by `check:agent-guards` and
  `tests/bun_x_cli_help.test.ts`): if `node_modules/.bin/<name>` is unlinked, `bun x` hits npm. Run
  `node_modules/.bin/<bin>` or `bun <bin target>`.
- **`bun run` flags & profiling:** runtime flags (`--watch`, `--hot`, `--smol`, `--check`, `--bun`,
  `--console-depth=<val>`, `--inspect`, `--cpu-prof`, `--heap-prof`, `--no-env-file`) must precede
  the script/entrypoint (`--flag=<val>`); anything after is forwarded to `process.argv`. Native
  profiler flags are `--cpu-prof` (`--cpu-prof-md`, `--cpu-prof-name`, `--cpu-prof-dir`) and
  `--heap-prof` — never `--profile-cpu`.
- **`bun --check` type-checks and executes; `bun check` only checks.** Use `bun check <files…>` for
  gates; reserve `--check` for entrypoints meant to run.
- **`bun fmt --changed` includes modified + untracked files** vs `origin/main` (use `--changed=HEAD`
  for uncommitted only; `--check --changed` for read-only).

**Environment and tooling**

- **Stock Chrome does not start under the sandbox.** Verify pages with
  `./bin/dx shot <url> --out scratch/shots/x.png` — WebKit through `Bun.WebView`, in-process and
  zero-dependency; `agent:doctor` reports it as `OK Bun.WebView available`. The `chrome` backend
  (Linux/Windows) needs a system Chrome, Chromium, Edge or Brave, not a downloaded browser.
- **Deploy credentials** come from `./cloudflare.env` or `$XDG_CONFIG_HOME/cloudflare/pages.env`.
  Never source `.env` — it is a 1Password FIFO carrying R2/F402 secrets that shadow the Pages token.
  Bun's own `.env` auto-loader skips non-regular files (verified 2026-11-18: `bun run` opened a FIFO `.env`
  in cwd without blocking and read no values), so `bun run` / `bun test` are unaffected; only a shell
  `source`/`cat` reads the pipe.
- **Feed-only refresh:** `graph_feed_poller_daemon.ts --once --live --no-backtest-artifact` (under
  `scripts/`) so a live refresh does not rewrite the committed 4-week backtest artifact.

**F402 session and weblog (verified 2026-12-04)**

- **Session refresh on macOS:** `op` cannot run under launchd, F402 Keychain items are ACL-locked,
  and 1Password service accounts are read-only. Install the materialized 0600 env target instead:
  `scripts/install_session_refresh_agent.sh install --target session-refresh-env`
  (`docs/runbooks/f402_session_refresh.md`).
- **`Manager/getWebLog` is scoped by two fields.** `agentOwner` must be the session agent
  (e.g. `BILLY666`) and `customerID` a specific bettor; if either is empty the endpoint returns
  `{"LIST":"","INFO":""}` with HTTP 200. `ip` does not filter (empty, account and lowercase
  account returned identical counts). Whole-book (`customerID=""`) is always empty.
  `buildWebLogFormFields` now defaults `agentOwner` to `agentID`; the hourly job uses
  `--capture-pending`. Observation:
  `docs/runbooks/operational_guardrails_runbook.md` §10.
- **`session:login` exits explicitly** (`process.exit(0)` in `scripts/session_login.ts`;
  `scripts/f402_session_refresh.ts` bounds the child with `F402_MINT_TIMEOUT_MS`, default 180 s).

## DSH Discover (plugin market index)

The `dsh-plugin*` bundles are listed in **`market/index.json`** for the Harness **Discover** tab —
not for the `web` ops host by default (see `$CODE_ROOT/dsh-ops/notes/PROFILES.md`).

- Enable **Custom plugin indexes** in Harness **Plugins → Experimental** before adding an index URL.
- The catalog's publisher field is **`author`** (`Sportsdesk Ops` on every row).
- Install reproducibility is **`versions[].source.commit`**, not the index URL; keep `market-pin-*`
  tags when a pin is branch-only until it merges to `main`.
- Operator URL policy and cache behaviour: **`market/README.md`** · cross-host notes:
  **`$CODE_ROOT/dsh-ops/notes/SPORTSDESK-MARKET.md`**.

## Signal honesty

Architecture and review standard: [docs/architecture/signal-honesty.md](docs/architecture/signal-honesty.md).
PRs complete the **Signal Honesty Checklist** in
[`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md).

### Nov 2026 — the "lies by omission" contracts (institutional memory)

Do not delete these as redundant without reading the ADR:

1. **#69 / #85** — Fixture isolation; `jobFailure()` must not swallow child stdout.
2. **#73 / #74** — KPI provenance: pending vs fixture vs live.
3. **#75** — Replay transport 401 retry.
4. **#87** — `--fetch-mode` wired; session/bearer fallback for getWebLog.
5. **#88** — `resolveF402BetsJsonlPath` (env → operator default).
6. **#89** — Reject weblog Mode B/I (shared-IP ≠ activity stream).
7. **#90 / #92** — Weblog cron `--from` + three-tier corpus; publish data-window log line.
8. **#84 / GSID** — Multi-sink R2 recovery; canonical `GSLIVE_SESSION_ID`; wagers two-step
   (`--live` + `wagers:publish-snapshot`).
9. **#91** — Weblog corpus: the hourly bridge now captures account-scoped Mode A activity
   from a recent live pending snapshot (`--capture-pending`); never call it whole-book coverage.
   Manual `--from` remains available; `weblog:sentinel` only reminds when a corpus is absent.
   Contract: [capture weblog](docs/runbooks/capture_weblog.md).
10. **#93** — Wire wagers capture + `publish-snapshot` into cron (`sched_bridge_rollup_15m` in
    `services/reporting_scheduler_service.ts`).
11. **#94** — `bridge3c` `--timeout` for large `getBetReport`
    (`scripts/gslive_tally_bridge3c.ts`).
12. **#78** — KPI data-age vs R2 `Last-Modified` (`lib/r2_pipeline_kpis.ts` /
    `lib/desk_enhanced_health.ts`).
13. **Desk Host `apiPort`** — Cordis `config.apiPort` wired in `dsh-plugin-sidebar/index.js`
    (`resolveDeskOrigin`); default 4020.

## Layout

`lib/` (ingestion, settlement, R2 CAS manifests, hostname extraction, venue stores) · `src/lib/`
(SoA analytics: `portal_taxonomy_normalizer.ts`, `syndicate_bot_detector.ts`,
`syndicate_adjacency_rollup.ts`, `customer_pairwise_cross_ref.ts`) · `cli/` (`sportsdesk_cli.ts`,
`sportsdesk_fraud_cli.ts`) · `bin/` (dx, linters) · `market/` (format-1 index for Discover) ·
`tests/` (`*.test.ts` suites plus fixtures) · **colocated `*.test.ts` suites in `lib/`,
`scripts/`, and `workers/`** (CI runs `test:colocated` on PRs and `main`) ·
`packages/` · `design/` · `schema/` · `infra/` · `docs/` (including `docs/runbooks/` for runtime
shapes, guardrails, token architecture, R2/API, and VPS domain).

**Agent search, MCP discovery & command macros:** Use the read-only `sportsdesk_search` tool on the
`sportsdesk-desk` stdio MCP server (`skills/sportsdesk-desk-tools/SKILL.md`) or
`bun run agent:search <query>` to find skills (`.cursor/skills/`, `.agents/skills/`, `skills/`),
runbooks (`docs/runbooks/`), docs, `package.json` scripts, `./bin/dx` commands, and MCP tools in
the checked-in index `docs/agent-index.json`. Use `sportsdesk_macro` on `sportsdesk-desk` to list
or execute typed, versioned, read-only command macros inside the isolated
`@cloudflare/codemode`-pattern QuickJS WASM sandbox (`lib/codemode_macro_sandbox.ts`,
`lib/mcp_command_macros.ts`). After adding or renaming any indexed entry, stage
first, regenerate with `bun run agent:index`, and verify with `bun run check:agent-index`.

## Hard rules

### ⚠️ SECURITY WARNING (Fantasy402 session)

Never paste **Bearer JWTs**, live cookies or portal passwords into chat, commits or scripts. Revoke
any token that was exposed. Live manager API calls must use **`createF402ReplayTransport()`**
(WebView profile / session file / replay proxy) — see `lib/f402_agent_policy.ts` and
`docs/evidence/agent-graph-operator.md`. Agent graph CLI: **`bun run graph:agent`** (no `--token`
flags).

- **Production is read-only unless the task is explicitly a deploy.** Probe with `./bin/dx`; never
  mutate live data to make a number look right.
- **Tests never read the real keychain.** `./bin/dx exec --with <group|NAME>` reads it for any name
  missing from the environment, and no source scan sees a shell wrapper. A test may call it only
  with every requested name already set in the spawned environment (see `tests/dx_cli.test.ts`);
  otherwise inject through a fake provider (`lib/secret_env.ts` takes `read`).
- **Never set `BUN_CONFIG_VERBOSE_FETCH` while the process holds a bearer token, session cookie or
  keychain-injected secret.** Bun logs request headers verbatim (`Authorization`, `Cookie`), and a
  cron or daemon sends them on to its logs. Use `--dry-run` output or the capture fixtures;
  `scripts/wagers_by_state_capture.ts` already limits it to loopback.
- **A new secret-like environment variable goes in `lib/secret_manifest.ts`.** Names ending in
  `_TOKEN`, `_SECRET`, `_PASSWORD`, `_COOKIE`, `_SESSION` or `_API_KEY` must be registered; `_KEY`,
  `_KEY_ID` and `_ID` must be registered or listed in `NON_SECRET_ALLOWLIST` with a reason. Run
  `bun run audit:secrets` (`--explain NAME`, `--report-only`); `bun run secrets:env status --all`
  lists every entry and where its value would come from.
- **Token/secret work goes through the documented SSOT path.** `.1password/environments.toml` is
  wired by `code-project sync-environments --apply` (2026-11-02: it carries an environment id, and
  `.env` is a 1Password-mounted pipe on the operator machine). Do not hand-write secrets into the
  repo.
- **Bun-native policy ratchet removed 2026-11-09 (operator decision).** The `policy:check` ratchet,
  its `~/platform` checkout, `PLATFORM_SHA` and the `PLATFORM_DEPLOY_KEY` CI secret are gone. The
  rules it enforced (`zod-not-guard-calls`, `bun-env`, `node-fs-read-write-file`, …) are now a
  review convention, **not a gate** — nothing fails when they are violated. Reinstating it means
  restoring the copy, the frozen baseline and a decision about that debt.

### PR bodies, commit messages, and check SHAs

- **Closing keywords (`bun run check:closing-keywords`):** GitHub's auto-close parser matches
  `close`/`fix`/`resolve` + `#N` literally — even inside backticks, code blocks, or negated
  sentences. Reference issues by number alone unless deliberately closing on its own line.
- **Check the run's head SHA, not the green tick:** check runs attach to a commit SHA, not a PR.
  After a base change or merge, verify the run's head SHA matches `git rev-parse HEAD`.

### Data-handling budgets

- Live captures `data/live-bets.json` and `data/live-wagers.json` stay **untracked**; `positions:cron`
  rewrites them with customer logins. Tests use `tests/fixtures/fraud/live-*.json` or
  `tests/fixtures/live-wagers.partial.json`. `tests/data_artifacts_tracking.test.ts` fails if either
  path is tracked again.
- Hot aggregation over roughly 10k+ rows uses fixed-capacity TypedArray arenas: no `Map`, `Set`,
  `boolean[]` or growing `T[]` on the aggregation path. Reference: `lib/gslive_tally_rollup.ts`,
  `src/lib/customer_pairwise_cross_ref.ts` (`PairwiseWagerColumnStore`,
  `PairwiseOverlapColumnStore`); ratchet: `tests/tally_allocation_invariant.test.ts` (0 collection
  allocations).
- Canonical R2 CAS manifest promotion (`lib/r2_manifest_cas.ts`, `CANONICAL_R2_SINK_SPECS`,
  `BRIDGE_R2_SINK_SPECS`): `If-None-Match: *` (gen 1) / `If-Match` (gen > 1) with zero rebases on
  HTTP `412` (`ERR_R2_MANIFEST_CAS_REJECTED`, exit `74`), zero `unresolved_gap_cents`
  (`ERR_OPS_RECONCILIATION_GAP`, exit `65`), and token-bleed isolation (`ERR_CF_TOKEN_BLEED_10000`,
  exit `77`). `bun x sportsdesk-fraud cross-ref` hydrates R2 SoA chunks directly and fails closed on
  local file inputs (`ERR_OPS_LOCAL_JSON_FORBIDDEN`, exit `78`).
- Dense flags are `Uint32Array` bitsets. Do not add `boolean[]` to runtime aggregation.
- DOD6 reader: `lookupInto(login, target)` in per-row loops; `lookup()` allocates a result and a
  handle union per call. Handles are opaque; use `rowOfHandle`, never sort by handle.
- Large fixtures (for example the 12 MB `tests/fixtures/f402-general-oracle-production.json`) must
  not be read whole in a request path; stream them or crop a test slice.
- Run `bun run audit:data-handling` before adding a collection or a >1 MB artifact to a hot path.
  The audit is advisory; the tests above are the contracts.
- **New core logic stays generic.** Do not add new brand or tenant identifiers to core
  modules, schemas, or fault codes. Brand copy belongs in the brand layer. Prefer classes
  with static methods over a pile of module-level helpers, and fail closed (named error
  codes, no skipped checks). See [docs/engineering-standards.md](docs/engineering-standards.md).

## Doc ownership

`README.md` = orientation + the runbook tree · `docs/runbooks/` = operational procedure ·
`docs/` = long-form. Move procedure into `docs/runbooks/` rather than growing the root.
