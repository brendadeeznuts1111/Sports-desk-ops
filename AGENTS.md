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

**`bun test --changed` follows module imports, not data** (measured 2026-11-18 on the 1.4.4 pin):
editing an imported module — static, transitive, or a literal dynamic `import()` — runs its
importers, untracked test files are picked up, and `--changed=<ref>` works against a commit or
branch. But a change confined to a data or config file (`data/*.json`, `tests/fixtures/**`,
`bunfig.toml`) selects **zero** tests, because nothing imports it. Pair a data-only change with the
owning suite explicitly; `verify:fast`'s path-triggered gates do not substitute for it. Whenever the diff touches
`data/`, `tests/fixtures/`, `design/`, `schema/`, `config/`, `bunfig.toml` or `.bun-version`,
`verify:fast` recovers the suites that read those paths (`git grep`, prose mentions dropped) and
runs them as `test:readers` — up to 25 files, about a second for a typical data file. That happens
**even when `--changed` selected other tests**, so a mixed diff cannot leave its data change
unverified; the warning with the owner command remains for a path nothing references, or one read
by more than 25 suites. The check is import-aware: a path that a
module actually imports (`design/domain-branded-types.ts`, `design/tokens.toml`,
`config/slab.toml`) _is_ followed by `--changed` and is not reported, a non-data file (README,
image) is ignored, and the paths with a known owner print the command to run
(`.bun-version` → `tests/bun_runtime_pin.test.ts`, `bunfig.toml` → `tests/bun_config_policy.test.ts`,
`schema/` → `bun run schema:gate`).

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

- **Linting is native `bun lint` on a canary runtime only.** Stable 1.4.5 has no native
  linter: `bun lint` resolves to the package `"lint"` script (which would rewrite files), and
  `--no-script` is forwarded to that script rather than bypassing it. The repo therefore has no
  oxlint dependency; `lint`, `lint:check`, `lint:canary` and `lint:bun` all resolve a native
  binary (`BUN_LINT_BIN`, `bun-canary` on PATH, `$BUN_INSTALL/bin/bun`,
  `~/.bun-canary/bin/bun`, or `~/.bun/bin/bun-canary*`) and **exit 2** when none is present.
  `bun run lint:native:doctor` lists every candidate and probe result; `--print-resolved` prints
  only the selected binary. `bunfig.toml` `[lint].config` points native lint at
  `config/oxlintrc.json` (preserving oxlint defaults while keeping `ignorePatterns` root-relative
  in `bunfig.toml`); that config carries the Bun-only rules (`bun/*`, `bun:test/*`) that stock
  oxlint does not know. `config/oxlintrc.oxlint.json` is the derived, stock-oxlint-compatible
  projection of the same policy — regenerate it with `bun run lint:portable:write` and check it
  with `bun run lint:portable`. The type-aware split (`config/oxlintrc.type-aware.json`) is passed
  explicitly via `-c` by `lint:native:type-aware`. Never run `bun lint` / `bun run lint` as a
  check on the pin; use `bun run lint:check` on a machine with a native binary. Its `--type-aware`
  pass first
  generates the gitignored `packages/nsh-desk/.nsh/types` with `bun run nsh:check` (exit 2 with the
  install command when no `nsh` is found: `bash scripts/ci/install-nsh.sh`).
- **CI's lint gate is the required `lint-native` job** on `bun-version: canary`; it runs
  `bun run lint:native` / `bun run lint:native:type-aware`. The pin stays exact — one X.Y.Z
  across `.bun-version`, `engines.bun`, `packageManager` and `@types/bun`; `@types/bun` has no
  canary version. `bun run verify:fast` fails (exit 1) when it cannot lint changed files; pass
  `--no-lint` only for an intentional skip.
- **`bun:bundle` AST constraint:** `feature()` from `"bun:bundle"` can only appear directly inside
  an `if` condition or ternary (`feature("FLAG") ? true : false`). Passing it to functions like
  `expect()` or `expectTypeOf()` fails at parse time. Testing `--feature=FLAG` requires subprocess spawning
  (`Bun.spawnSync`); flags cannot be toggled mid-process.
- **`Bun.semver` is enforced** by `no-restricted-imports` (`config/oxlintrc.json` via `bunfig.toml`) and
  `tests/bun_semver_policy.test.ts` (allowlisting only `tests/market_index.test.ts` for npm `semver`).
  Runtime nuance: `Bun.semver.satisfies(version, range)` ignores a third options argument and is
  tuple-bound for prereleases (`satisfies("1.4.5-canary.1", ">=1.4.4-0")` is `false`); gate floors
  with `Bun.semver.order(v, "1.4.4-0") >= 0` (see `lib/manager_fetch.ts` and
  `docs/engineering-standards.md`).
- **Never `bun x <name>` for a bin this repo declares.** `bun x` only prefers the local link; when
  `node_modules/.bin/<name>` is missing — a fresh worktree, or a bin added in the same commit — it
  resolves the **name on the npm registry** and runs that package instead. Measured 2026-11-18:
  `bun x image-assets --help` installed and built `image-assets@0.10.0` (a 2015 iOS asset generator
  depending on `sharp`) rather than running `scripts/image_asset_diagnostics.ts`; no repository file
  was written. Run `node_modules/.bin/<bin>` when it is linked, else `bun <package.json bin target>`
  (`sportsdesk-assets` is the asset bin). `tests/bun_x_cli_help.test.ts` follows that rule, so the
  help-surface test cannot reach the registry.
- **`bun run` flag position & profiling flags:**
  - **Runtime & runner flags** (`--watch`, `--hot`, `--smol`, `--check`, `--bun`, `--console-depth=<val>`,
    `--inspect`, `--cpu-prof`, `--heap-prof`, `--no-env-file`) must appear **before** the target script or
    entrypoint (e.g. `bun --check run script.ts`, `bun run --bun dev`, or `bun --console-depth=5 dev`).
    Value flags must use `--flag=<val>` to avoid argument ambiguity.
  - **Always forwarded to `process.argv`:** Any flag placed **after** the target script or entrypoint
    (e.g. `bun run dev --watch` or `bun run clean --bun`) is passed verbatim to the script as arguments,
    bypassing Bun's runtime controls completely.
  - **Profiling flags:** Bun's native profiler flags are `--cpu-prof` (with `--cpu-prof-md` for LLM analysis),
    `--cpu-prof-name`, `--cpu-prof-dir`, and `--heap-prof` — never `--profile-cpu`.
- **`bun --check` type-checks and then _runs_ the target; `bun check` only checks.** Measured on
  1.4.4: `bun --check src/dashboard/index.tsx` type-checked clean and executed the browser entry
  (`ReferenceError: document is not defined`), and `bun --check a.ts b.ts` checked only `a.ts`,
  ran it with `b.ts` as argv, and never reported `b.ts`'s type error. `bun check a.ts b.ts`
  reported both and followed the import graph (57 files for the schema set). So use
  `bun check <files…>` for a gate — `schema:typecheck` used `bun --check` with 43 paths, which
  checked one file and executed it — and reserve `--check` for entrypoints where running on
  success is intended. For stdin there is no check-only form: `bun check -` answers
  `error: Unknown flag "-"`, and `… | bun --check run -` executes the input once it type-checks.
- **`bun fmt --changed` is diff-plus-untracked, not just `git diff`.** Measured on 1.4.4 in a
  scratch repo: with `b.ts` modified and `u.ts` untracked, `bun fmt --changed` rewrote both while
  `git diff --name-only main` listed only `b.ts`. The default ref is the default branch
  (`origin/main` here); `--changed=<ref>` compares against that ref, `--check --changed` is the
  read-only form, and an unknown ref exits 2 with `"nope" is not a branch, tag or commit`.
  `--changed=HEAD` limits the set to uncommitted files; a bare `--check --changed` also includes
  files changed by commits ahead of the default branch. Derive the file set from the ref, never
  from a remembered count.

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

- **`op` cannot run under launchd on this Mac.** The Developer ID `op` stalls in `_dyld_start`;
  an ad-hoc re-signed copy runs `op --version` but `op read` blocks in `open`. Do not wire
  `op run` into a LaunchAgent here. Install the materialized-env target instead:
  `scripts/install_session_refresh_agent.sh install --target session-refresh-env`. The installer
  resolves `.env.op` once in the interactive shell, writes only
  `F402_ALLOW_ENV_CREDENTIALS`, `F402_AGENT_ID` and `F402_PASSWORD` to
  `~/.local/state/sportsdesk/f402-session.env` (0600), and the plist runs Bun with `--env-file`.
  Nothing calls `op` at runtime and no Keychain ACL is involved. Re-run after a password rotation.
  Procedure: `docs/runbooks/f402_session_refresh.md`.
- **The F402 Keychain items are ACL-locked here** (`security` / `Bun.secrets` exit 128,
  `ERR_SECRETS_USER_CANCELED`). Do not re-manage per-binary ACLs or re-sign binaries to chase it;
  use the env-file path above.
- **The 1Password service accounts used here are read-only.** They can read `DEV` (the
  `Fantasy402 Worker` item) but item create returns `(101) You do not have permission`; do not
  promise to save credentials into 1Password. Resolve them into the 0600 file instead.
- **`Manager/getWebLog` is scoped by two fields.** `agentOwner` must be the session agent
  (e.g. `BILLY666`) and `customerID` a specific bettor; if either is empty the endpoint returns
  `{"LIST":"","INFO":""}` with HTTP 200. `ip` does not filter (empty, account and lowercase
  account returned identical counts). Whole-book (`customerID=""`) is always empty.
  `buildWebLogFormFields` now defaults `agentOwner` to `agentID`; the hourly job uses
  `--capture-pending`. Observation:
  `docs/runbooks/operational_guardrails_runbook.md` §10.
- **A fresh `session:login` must exit explicitly.** The persistent Chrome helper keeps Bun's event
  loop alive, so the CLI and the refresher child hang after a successful mint. `session_login.ts`
  calls `process.exit(0)`; `f402_session_refresh.ts` bounds the child
  (`F402_MINT_TIMEOUT_MS`, default 180 s) and stops reading stderr once the child exits.

**Git**

- **Squash-merge branch audit:** commit SHAs diverge from `main`. Do not rely on `git cherry` or
  `git branch --merged` alone; cross-reference PR titles via `gh pr list --state all` or merge-base
  file diffs. Before deleting a branch checked out in an auxiliary worktree, detach HEAD or prune
  the worktree without touching dirty files.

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
`tests/` (`*.test.ts` suites plus fixtures) · **colocated `*.test.ts` suites in `lib/` and
`scripts/`** (CI runs `tests/` plus `scripts/capture/*.test.ts`, so run `bun test` before pushing) ·
`packages/` · `design/` · `schema/` · `infra/` · `docs/` (including `docs/runbooks/` for runtime
shapes, guardrails, token architecture, R2/API, and VPS domain).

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

### PR bodies, commit messages, and closing keywords

GitHub's auto-close parser reads closing keywords **literally** — inside backticks, inside fenced
code, in commit messages — and ignores the negation. `close`/`closes`/`closed`,
`fix`/`fixes`/`fixed`, `resolve`/`resolves`/`resolved` followed by `#248`, `GH-248` or the issue URL
closes it, so a sentence _explaining that you are not closing an issue_ closes it. That happened
twice on 2026-11-15.

- Reference an issue by number alone. Anything that pairs a keyword with a reference closes it,
  however it is quoted.
- To close deliberately, write it once on its own line with the reference.
- Re-check issue state after merging: a premature close is silent, and reopening loses the thread
  order a reader expects.

### Check the run, not the green tick

Check runs attach to a **commit SHA**, not to a pull request. Retarget, rebase, or move a stacked
base and the PR can keep displaying a passing run against the **previous** head — no longer about
the code being merged (observed 2026-11-15 on a PR recreated against `main`).

- After a retarget, rebase or base change, compare `git rev-parse HEAD` with the run's head SHA,
  then push or update to force a fresh `synchronize` run.
- `strict: true` protection forces that update before merge, but it is a backstop, not a substitute
  for looking. Same class as the closing-keyword rule: what GitHub _displays_ is not necessarily
  what merged.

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
