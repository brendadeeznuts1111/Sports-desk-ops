# Bun package manager policy

**Runtime:** Bun 1.4.5 only. **Upstream doc routing:** [bun-upstream-reference.md](../bun-upstream-reference.md) (types, JSC, oven-sh pins).

Procedural SSOT for installs, `bun.lock`, machine bunfig, and `bun-deps`. Implementation SSOT: `lib/pm_policy.ts`, `scripts/pm_doctor.ts`, tests in [Automated gates](#automated-gates).

| If you need…            | Jump to                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Change a dependency     | [Walkthroughs](#walkthroughs-maintainer-machines) B, [Lock refresh decision](#lock-refresh-decision)               |
| Fix CI frozen install   | [When installs fail](#when-installs-fail-quick-triage), [Parity matrix](#parity-frozen-install-vs-doctor-vs-tests) |
| New laptop setup        | Walkthrough **E**, [Global bunfig footguns](#global-bunfig-footguns-124)                                           |
| What `pm:doctor` checks | [`pm:doctor` check catalog](#pmdoctor-check-catalog)                                                               |
| Forbidden shortcuts     | [Forbidden or policy-breaking](#forbidden-or-policy-breaking-do-not-fix-ci-by-doing-these)                         |

## Upstream `bun install` vs this repo

Reference: [pm/cli/install](https://bun.com/docs/pm/cli/install).

**Default behavior (upstream).** Installs `dependencies`, `devDependencies`, `optionalDependencies`, and peers; writes text `bun.lock`; runs the **root** `{pre|post}install` and `{pre|post}prepare` scripts. Dependency lifecycle scripts follow the [lifecycle → `trustedDependencies`](https://bun.com/docs/pm/lifecycle#trusteddependencies) rules (three modes below). Bun may still apply **native dependency linker** shortcuts for some packages without listing them in `trustedDependencies` ([install → lifecycle](https://bun.com/docs/pm/cli/install#lifecycle-scripts)); that is separate from the default npm allow list.

**Config load order.** Bun merges global then project `bunfig.toml` ([runtime/bunfig](https://bun.com/docs/runtime/bunfig)): `$XDG_CONFIG_HOME/.bunfig.toml` when `XDG_CONFIG_HOME` is an **absolute** path, otherwise `$HOME/.bunfig.toml`, then `./bunfig.toml`. Project keys override global for the same key. Live path resolution: `globalBunfigPath()` in `lib/pm_policy.ts`.

| Topic                 | Upstream                                                                                                                                                                                                        | This repo                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Reproducible install  | `--frozen-lockfile`, `bun ci`, or pnpm `--immutable`; **not** enabled automatically in CI                                                                                                                       | `.github/workflows/ci.yml`: `bun ci --no-env-file`; README: `bun install --frozen-lockfile`; `ci:local --install`           |
| Lock vs manifest      | Adds/removes/version bumps fail frozen and name the first drift; range-only edits, dependency group moves, workspace `version`/`bin`/`scripts`, `trustedDependencies`, and `patchedDependencies` can still pass | `pm:doctor` still flags workspace **version** and **patch** drift in `bun.lock`; run `bun-deps install` and commit the lock |
| Validate lock only    | `bun install --frozen-lockfile --dry-run` (no `node_modules`, no root lifecycle)                                                                                                                                | Same flags when debugging CI install failures                                                                               |
| Changing deps         | `bun add` / `remove` / `update`                                                                                                                                                                                 | Global `install.frozenLockfile = true` → `bun-deps` / `bun run deps` (`AGENTS.md`)                                          |
| Linker / supply chain | `hoisted` vs `isolated`; monorepos default toward isolated via lock `configVersion`                                                                                                                             | `pm:doctor` expects **isolated** linker on the machine config                                                               |
| Release age           | `minimumReleaseAge` in bunfig or `--minimum-release-age`                                                                                                                                                        | Machine gate (typically 3 days); `pm:doctor` "release age gate"                                                             |
| Lockfile on disk      | Commit `bun.lock`; Yarn/pnpm/`bun.lockb` migration when no `bun.lock`                                                                                                                                           | Only `bun.lock` in git; foreign lockfiles fail policy tests                                                                 |
| Trusted scripts       | Three modes ([lifecycle](https://bun.com/docs/pm/lifecycle#behavior-of-the-trusteddependencies-field))                                                                                                          | **`[]`** — replaces default list entirely; no root/workspace install hooks (`tests/bun_config_policy.test.ts`)              |

Workspaces, `--filter`, overrides, `packageExtensions`, offline/prefer-offline, and isolated layout: [workspaces](https://bun.com/docs/pm/workspaces), [filter](https://bun.com/docs/pm/filter), [overrides](https://bun.com/docs/pm/overrides), [isolated installs](https://bun.com/docs/pm/isolated-installs), [global cache](https://bun.com/docs/pm/global-cache).

### Install policy stack

```mermaid
flowchart LR
  subgraph committed [Committed]
    LOCK[bun.lock]
    PKG[package.json workspaces]
    PROJ[bunfig.toml fmt + run]
  end
  subgraph machine [Machine SSOT]
    GLOBAL["~/.bunfig.toml\nfrozen + isolated + age gate"]
    UNFROZEN["~/dotfiles/bun/unfrozen.bunfig.toml\nfrozenLockfile = false only"]
    DEPS[bun-deps → bun --config unfrozen]
  end
  subgraph paths [Install paths]
    CI["bun ci --no-env-file"]
    CHG[bun-deps add / install / patch]
  end
  GLOBAL --> CI
  GLOBAL --> CHG
  PROJ --> CI
  UNFROZEN --> DEPS
  DEPS --> LOCK
  CI --> LOCK
  PKG --> LOCK
```

**Machine-owned `[install]` keys** (must not appear in repo `bunfig.toml`; enforced by `MACHINE_OWNED_INSTALL_KEYS`):

| Key                 | Upstream role                                                                                         | Expected on maintainer machines (`pm:doctor`) |
| ------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `linker`            | `hoisted` vs `isolated` ([isolated installs](https://bun.com/docs/pm/isolated-installs))              | `isolated` → `node_modules/.bun/`             |
| `globalStore`       | Symlink installs into shared store ([global store](https://bun.com/docs/pm/global-store))             | Set in dotfiles; not duplicated in repo       |
| `cache`             | Cache directory / manifest cache                                                                      | Set in dotfiles                               |
| `frozenLockfile`    | Same as `--frozen-lockfile`                                                                           | `true` for plain `bun install` / `bun add`    |
| `minimumReleaseAge` | Block freshly published versions ([install](https://bun.com/docs/pm/cli/install#minimum-release-age)) | Non-zero (typically ~3 days)                  |

Maintainer machine config lives in **`~/dotfiles/bun/bunfig.toml`** (symlinked to the live global path). Typical shape beyond the table:

- `globalStore = true` with **isolated** linker → installs symlink through `node_modules/.bun` into the shared store ([global store](https://bun.com/docs/pm/global-store)).
- `minimumReleaseAgeExcludes` — package names (or exact versions) that **skip** the age gate; dotfiles keeps Bun/types tooling on a faster cadence than arbitrary npm packages. Only two forms count: a bare name (every version, including future ones) or `name@<exact version>` (`esbuild@0.21.4 || 0.21.5`). `pkg@^5`, `pkg@latest` and `pkg@` are ignored **with a warning only**, so the package stays gated while the entry looks like an exemption — `pm:doctor` reports those as `release age excludes`.
- `[install.cache] dir` — **absolute** path under `$HOME/.bun/install/cache` (unexpanded `~` in bunfig is a known footgun).

Also avoid duplicating scoped registries in bunfig; Bun reads **`~/.npmrc`** for `@scope:registry` and tokens.

### Global bunfig footguns (1.4.4)

| Pitfall                              | Symptom                                                                                                  | Fix                                                                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **XDG vs `$HOME`**                   | With `XDG_CONFIG_HOME` set, Bun reads **only** `$XDG_CONFIG_HOME/.bunfig.toml`, not `$HOME/.bunfig.toml` | Symlink dotfiles bunfig to the XDG path; `pm:doctor` "inert bunfig" warns when a stale `$HOME/.bunfig.toml` differs |
| **Missing symlink**                  | Installs use Bun **defaults** (hoisted, no age gate) while you think policy is active                    | Ensure the live global file exists; doctor `global bunfig` + `isolated linker`                                      |
| **`~/.bun/bunfig.toml`**             | Policy never applies                                                                                     | Not a Bun config path                                                                                               |
| **Project overrides machine keys**   | Repo would fork install policy per clone                                                                 | Forbidden — `tests/bun_config_policy.test.ts`; also avoid `[install.cache]` in repo `bunfig.toml`                   |
| **`frozenLockfile` + no `bun.lock`** | On the 1.4.4 runtime: install can exit **0** and write **no** lock                                       | This repo always commits `bun.lock`; CI and `lockfile` doctor check require it                                      |
| **`bun --config` placement**         | Override ignored                                                                                         | Flag must precede the subcommand: `bun --config=… install`, not `bun install --config=…`                            |

**`bun-deps` (dependency writes).** Shell wrapper in `~/dotfiles/shell/bin/bun-deps` runs `bun --config="$HOME/dotfiles/bun/unfrozen.bunfig.toml" …`. On **1.4.4**, a frozen global config is **not** cleared by `--no-frozen-lockfile` or `BUN_CONFIG_*` env vars — only a different config file via `--config` wins. The override file must contain **only** `frozenLockfile = false` (plus nothing else in `[install]`); `pm:doctor` fails if it sets other install keys. All other machine policy (isolated linker, release age, cache) still applies during `bun-deps` runs.

### Lifecycle scripts (upstream three modes)

| `trustedDependencies` in root `package.json` | Dependency postinstall behavior                                                                                                                |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Omitted**                                  | Bun’s [default allow list](https://github.com/oven-sh/bun/blob/main/src/install/default-trusted-dependencies.txt) (npm registry packages only) |
| **Explicit array**                           | **Only** listed names; default list ignored                                                                                                    |
| **`[]` (this repo)**                         | **No** dependency lifecycle scripts, including none from the default list                                                                      |

Root/workspace `preinstall` / `install` / `postinstall` / `prepare` still run on install unless `--ignore-scripts`. This repo defines **no install-time** root or workspace lifecycle scripts (`packages/contracts` has only the publish-time `prepack`), so an install runs no project code at all; `bun pm untrusted` reports 0 packages with scripts, so `[]` blocks nothing that would otherwise run. That combination is what makes `bun ci --production` on the VPS execute only resolution and linking — adding a root `postinstall` would make it run repository code on the server, which is a deliberate decision, not a convenience. This repo pins `trustedDependencies` to `[]` and mirrors it in `bun.lock` so lockfile-only drift is visible. **Oxlint** ships platform `@oxlint/binding-*` optional packages as prebuilt tarballs (lockfile lists `os` / `cpu` / `libc`); there are no `patchedDependencies` / `overrides` on the root manifest today.

**Measured on 1.4.5 (2026-11-24).**

- `[]` blocks dependency scripts only; root/workspace install hooks still run unless `--ignore-scripts`. This repo has none, and `tests/bun_config_policy.test.ts` now enforces that absence.
- The default allow list is npm-only: a `file:` package named `esbuild` was blocked with the field omitted and ran with `["esbuild"]`. An **`npm:` alias** is trusted by package name, not alias; a **`file:`/`link:` alias** is trusted by the dependency key.
- Frozen/`ci` skip trusted **registry** scripts already in `node_modules` (a removed esbuild binary stayed missing). Local `file:` deps are relinked each install, so their trusted postinstall reran even under `--frozen-lockfile`/`bun ci`; project hooks reran too.
- Disable with `--ignore-scripts`, `[install] ignoreScripts = true`, `.npmrc ignore-scripts=true`, or `NPM_CONFIG_IGNORE_SCRIPTS=true`. `false`/`0` do not undo a config, and the variable is not read from `.env`. Root `ignoreScripts: ["pkg"]` is an array that skips named packages even if trusted; a boolean is not the field.
- Script env includes `npm_lifecycle_event`, `npm_lifecycle_script`, `npm_package_name` / `version` / `json`, `npm_package_config_*`, `npm_config_local_prefix`, and `INIT_CWD`.

### `bun.lock` shape here

Measured on the committed lock (the 1.4.4 text format):

| Field                      | Value / meaning                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `lockfileVersion`          | `2` ([lockfile](https://bun.com/docs/pm/lockfile))                                                                 |
| `configVersion`            | `1` → isolated linker default for workspaces                                                                       |
| `workspaces[""]`           | Root `sportsdesk-ops` holds **all** npm dependencies                                                               |
| `workspaces["packages/…"]` | Workspace **name** + **version** only (no nested deps yet)                                                         |
| Root workspace version     | **Not** stored under `workspaces[""]` (Bun omits it); doctor compares versions only for `packages/*`               |
| `packages`                 | Resolved graph including optional platform packages (e.g. oxlint bindings) skipped at install time on other OS/CPU |
| `trustedDependencies`      | `[]`, must stay aligned with `package.json`                                                                        |

Policy tests recompute expected workspace keys from globbed `package.json` files and compare to the lock (`lockWorkspaceNames`, `lockWorkspaceVersions`, `patchState` in `lib/pm_policy.ts`) — stricter than `bun install --frozen-lockfile` alone.

**How the lock is read in-repo.** `lib/pm_policy.ts` parses `bun.lock` with `Bun.JSONC.parse` (JSONC tolerates the lock’s trailing commas and layout). Doctor/tests compare:

- `workspaces[<relative-dir>].name` and `.version` — keys are paths like `""`, `packages/sportsdesk-ops`, not npm package names.
- `patchedDependencies` — map of `package@range` → patch file path; manifest and lock must match byte-for-byte on keys and paths.

Drift lines look like `packages/foo: lock 1.0.0 vs 1.0.1` (`scripts/pm_doctor.ts` `drift()`).

**`FOREIGN_LOCKFILES`.** `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb` must not be committed. Upstream can migrate them into `bun.lock` on an unfrozen install when no `bun.lock` exists; this repo treats any foreign file as a policy failure. Migration procedure: on a maintainer machine with working `bun-deps`, run one unfrozen install that writes `bun.lock`, delete foreign files, commit **only** `bun.lock`, run `bun test tests/bun_config_policy.test.ts`.

### Forbidden or policy-breaking (do not “fix” CI by doing these)

| Action                                                                | Why                                                                                                 |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `bun add` / `remove` / `update` without `bun-deps`                    | Global frozen config exits **1** without writing; if it did write, bypasses the unfrozen audit path |
| `bun add --trust` / `bun pm trust` / populating `trustedDependencies` | Breaks `lifecycle scripts` doctor + policy test; re-enables dependency postinstall                  |
| `[install]` machine keys in repo `bunfig.toml`                        | Forks install policy per clone; fails `project bunfig`                                              |
| Committing foreign lockfiles                                          | Fails `lockfile` check                                                                              |
| Plain `bun patch --commit`                                            | Leaves `bun.lock` behind under frozen global config                                                 |
| Disabling frozen in **project** bunfig “for CI”                       | Wrong layer — CI uses the **flag**; machine uses global bunfig                                      |
| `bun install --no-save` on a manifest edit                            | Skips lock write; desyncs git                                                                       |

### `pm:doctor` check catalog

Implementation: `scripts/pm_doctor.ts`. Exit **1** if any selected check has status `fail`; `warn` does not fail. `--only <substring>` filters check **names** (comma-separated); `--only lock` stays offline (skips registry `fetch` unless filter matches `registry`, `token`, or `@…`).

| Check                      | Fail / warn | What it proves                                                                    |
| -------------------------- | ----------- | --------------------------------------------------------------------------------- |
| `runtime pin`              | fail        | `Bun.version`, `engines.bun`, and `packageManager` agree on **1.4.5**             |
| `lifecycle scripts`        | fail        | `trustedDependencies` is exactly `[]`                                             |
| `global bunfig`            | fail        | Live global config file exists (`globalBunfigPath`)                               |
| `inert bunfig`             | warn        | A second `~/.bunfig.toml` path exists but is not the live file                    |
| `frozen lockfile`          | fail        | Global `install.frozenLockfile === true`                                          |
| `isolated linker`          | fail        | Global `install.linker === "isolated"`                                            |
| `release age gate`         | fail        | Global `minimumReleaseAge` is set and non-zero                                    |
| `release age excludes`     | fail        | No `minimumReleaseAgeExcludes` entry Bun would ignore (bare name or `name@x.y.z`) |
| `project bunfig`           | fail        | Repo `bunfig.toml` does not set machine-owned install keys                        |
| `lockfile`                 | fail        | `bun.lock` present; none of `FOREIGN_LOCKFILES`                                   |
| `lock workspaces`          | fail        | Workspace path → **name** matches lock                                            |
| `lock versions`            | fail        | Each `packages/*` **version** matches lock                                        |
| `patches`                  | fail        | `patchedDependencies` manifest = lock and patch files exist                       |
| `nameless workspace`       | warn        | Matched `package.json` without `"name"` (Bun skips)                               |
| `root private`             | fail        | Root `package.json` sets `"private": true` (prevents npm publish)                 |
| `workspace dirs`           | fail        | Every non-empty directory under `packages/*` has a `package.json`                 |
| `workspace graph`          | fail        | Valid `workspace:*` / `catalog:` edges, acyclic waves, lock dep sync              |
| `self-contained packages`  | fail        | `Bun.Transpiler` scan finds zero undeclared bare imports in packages              |
| `installed tree`           | warn        | Missing `node_modules`, or hoisted layout without `node_modules/.bun`             |
| `bun-deps command`         | fail        | `bun-deps` on `PATH`                                                              |
| `deps override`            | fail        | `unfrozen.bunfig.toml` exists; only `frozenLockfile = false`                      |
| `@… registry` / `@… token` | warn / ok   | `.npmrc` scoped registry reachable; token env set when declared                   |

### Verification layers (who catches drift)

| Layer                                         | Runs when                     | Proves                                                                                                                                                                                  |
| --------------------------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CI** `bun ci --no-env-file`                 | GitHub / `ci:local --install` | Manifest dependency graph matches committed lock for **registry** adds/removes/versions; no machine bunfig assumed                                                                      |
| **`bun install --frozen-lockfile --dry-run`** | Manual                        | Same class of errors as CI without touching `node_modules`                                                                                                                              |
| **`tests/bun_config_policy.test.ts`**         | `bun test`                    | No foreign lockfiles; no machine keys in project bunfig; `trustedDependencies: []` and no install-time project hooks; lock workspace **names/versions** and **patches** match manifests |
| **`tests/pm_policy_workspaces.test.ts`**      | `bun test`                    | `resolveWorkspaces()` matches the lock Bun writes for synthetic fixtures (glob / `!` / literal-path edge cases)                                                                         |
| **`pm:doctor` / `dx deps check`**             | Maintainer machine            | Everything above **plus** global bunfig, isolated tree, `bun-deps` wiring, optional registry ping                                                                                       |
| **`bun run probe:bun`**                       | After Bun upgrade             | Runtime one-liner behavior vs `tests/bun_baseline.json` (not PM, but paired with pin checks)                                                                                            |

### Parity: frozen install vs doctor vs tests

| Situation                                     | CI frozen                       | `bun_config_policy`                                                                          | `pm:doctor`                      |
| --------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------- |
| New npm dep/version in root `package.json`    | **Fail**                        | **Fail** (lock mismatch on next unfrozen install not required — tests read lock vs manifest) | **Fail** when lock columns drift |
| Workspace `version` bump, lock stale          | **Pass**                        | **Fail** (`lock versions`)                                                                   | **Fail**                         |
| Workspace `name` rename, lock stale           | **Pass**                        | **Fail** (`lock workspaces`)                                                                 | **Fail**                         |
| `patchedDependencies` in manifest, lock stale | **Pass** (if frozen allows)     | **Fail** (`patches`)                                                                         | **Fail**                         |
| Hoisted `node_modules` (no `.bun`)            | **Pass** if lock OK             | **Pass**                                                                                     | **Warn** (`installed tree`)      |
| Global bunfig missing / wrong linker          | **Pass** on CI (ubuntu default) | **Pass**                                                                                     | **Fail**                         |
| a scoped registry (user `~/.npmrc`) is down   | **Pass** for npmjs root deps    | **Pass**                                                                                     | **Warn**                         |

### Frozen install traps (repo checks)

Upstream frozen install can **pass** while `bun.lock` is stale. `lib/pm_policy.ts` and `pm:doctor` catch what CI frozen install does not:

| Trap                                                | What happens                                                                    | Fix                                                                                                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Workspace **rename** (`package.json` `name`)        | 1.4.4 does not rewrite names in an existing lock; frozen does not compare names | `bun-deps install` if enough; else delete `bun.lock` + `node_modules` and reinstall unfrozen, then commit; verify `lock workspaces` |
| Workspace **version** bump (`bun pm version`)       | Frozen install still applies; lock can keep the old version                     | `bun-deps install`, or `./bin/dx deps version <ver>` (bumps, refreshes lock, runs doctor on lock checks)                            |
| **`bun patch --commit`** under frozen global config | Patch file and `package.json` update; **`bun.lock` may not**                    | `bun-deps patch --commit <dir>` (plain `bun patch --commit` skips the lock)                                                         |

Catalog and workspace-scoped adds: run **`bun-deps`** (or `bun run deps` / `./bin/dx deps`) **in the package that should own the dependency** — `./bin/dx deps` deliberately does not `cd` to the repo root.

### Operator commands

| Goal                          | Command                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Clone / CI parity             | `bun install --frozen-lockfile` (README) / `bun ci --no-env-file` (`.github/workflows/ci.yml`; local full chain: `bun run ci:local --install`)         |
| Machine policy audit          | `bun run pm:doctor` or `./bin/dx deps check`                                                                                                           |
| Lock drift only (offline)     | `bun run pm:doctor --only lock` (matches workspaces, versions, patches)                                                                                |
| Manifest vs lock (no install) | `bun install --frozen-lockfile --dry-run`                                                                                                              |
| Change dependencies           | `bun-deps add \| remove \| update \| install …` via `deps` / `dx deps` (uses `~/dotfiles/bun/unfrozen.bunfig.toml` with `frozenLockfile = false` only) |

`pm:doctor` is read-only (no install). Registry probes for scopes declared in the user-level `~/.npmrc` are **warn**-level and skipped when `--only` filters exclude registry/token names.

### Which config loads for which command

| Command class                                                        | Reads global `[install]` bunfig | Reads project `bunfig.toml`                                   |
| -------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------- |
| `bun install` / `add` / `remove` / `update` / `patch` / `bun-deps …` | Yes                             | Yes (`[install]` overrides if set — **must stay empty here**) |
| `bun test`, `bun run`, `bun --watch`, most scripts                   | No                              | Yes (`[run]`, `[test]`, `[fmt]`, …)                           |

So **`[run] noOrphans`** applies to test/runtime commands even though install policy is machine-global only.

### Walkthroughs (maintainer machines)

**A. Fresh clone**

```sh
bun --version    # 1.4.5
bun install --frozen-lockfile
bun run pm:doctor
bun test tests/bun_config_policy.test.ts
```

**B. Add or bump a root dependency** (from repo root; graph lives on the root workspace)

```sh
bun pm diff oxlint --stat              # inspect file & supply-chain delta (scripts, built-ins, eval/fetch) before bumping
bun-deps add -d oxlint@1.90.0          # example: exact pin matches house style
# or: bun-deps update oxlint
bun run pm:doctor --only lock
bun test tests/bun_config_policy.test.ts
git add package.json bun.lock
```

For a targeted review, pass two versions or a `:path` filter (`bun pm diff <pkg>@<old> <new> --json`, or `bun pm diff <pkg> :lib --stat`); piped output or `NO_COLOR=1` emits a plain unified patch suitable for `git apply`.

If resolution fails with **minimum release age**, the version was published inside the machine window — wait, pick an older version, or (dotfiles-only) add an exclude for that package ([install → minimum release age](https://bun.com/docs/pm/cli/install#minimum-release-age)). `@types/bun`, `typescript`, etc. are typically pre-excluded on maintainer configs.

**C. Bump a workspace package version** (`packages/sportsdesk-ops`, etc.)

```sh
cd packages/sportsdesk-ops
../../bin/dx deps version 1.0.1        # bun pm version + bun-deps install + doctor lock checks
cd ../..
git add packages/sportsdesk-ops/package.json bun.lock
```

**D. Patch a dependency** (when you introduce `patchedDependencies`)

```sh
bun patch <pkg>@<locked-version>       # can use bun-deps if you wrap patch subcommands
# edit the tree Bun opens
bun-deps patch --commit <patch-dir>    # writes patch file, manifest, and bun.lock
bun run pm:doctor --only patches,lock
```

**E. New maintainer machine**

1. Install **Bun 1.4.5** (match `.bun-version`).
2. Link **`~/dotfiles/bun/bunfig.toml`** → live global path (`$XDG_CONFIG_HOME/.bunfig.toml` when XDG is set).
3. Put **`bun-deps`** on `PATH` (`~/dotfiles/shell/bin/bun-deps` → `~/.local/bin`).
4. Confirm **`~/dotfiles/bun/unfrozen.bunfig.toml`** exists (only `frozenLockfile = false`).
5. Clone repo → walkthrough **A**.

**F. Regenerate `bun.lock` from scratch** (workspace renames, corrupted lock, foreign migration)

```sh
rm -rf node_modules bun.lock
bun-deps install                         # unfrozen; re-resolves entire graph under age gate + isolated linker
bun run pm:doctor
bun test tests/bun_config_policy.test.ts tests/pm_policy_workspaces.test.ts
git add bun.lock
```

### Lock refresh decision

```mermaid
flowchart TD
  start[Manifest or workspace metadata changed]
  start --> kind{Change kind}
  kind -->|Root/workspace dep add/remove/update| deps[bun-deps from owning directory]
  kind -->|Workspace version only| ver[dx deps version or pm version + bun-deps install]
  kind -->|Vendor patch| pat[bun-deps patch --commit]
  kind -->|Workspace package rename| ren{bun-deps install fixes lock workspaces?}
  ren -->|yes| doc[pm:doctor --only lock]
  ren -->|no| regen[Walkthrough F: delete lock + node_modules]
  deps --> doc
  ver --> doc
  pat --> doc
  regen --> doc
  doc --> test[bun test bun_config_policy]
  test --> commit[Commit package.json + bun.lock + patches]
```

### Workspaces & Monorepo Dev Control (`./bin/dx workspaces`)

Root manifest: `"private": true` and `"workspaces": ["packages/*"]` ([workspaces](https://bun.com/docs/pm/workspaces)). Every subdirectory under `packages/` is enrolled as an explicit, self-contained workspace package:

| Workspace directory       | Package `name`             | Role                                                                                    |
| ------------------------- | -------------------------- | --------------------------------------------------------------------------------------- |
| `.` (root)                | `sportsdesk-ops`           | Private monorepo root & shared `cli/`/`lib/`/`services/` host (`"private": true`)       |
| `packages/sportsdesk-ops` | `sportsdesk-ops`           | Zero-spawn CLI `bin` symlink package (`bun x sportsdesk`, `bun x dx`, `bun x nsh-desk`) |
| `packages/nsh-desk`       | `@sportsdesk-ops/nsh-desk` | Native Shell (NSH) multi-plane terminal workspace (`version` locked to `nsh.json`)      |
| `packages/ba-example`     | `ba-example`               | Doc-style reference workspace for `bun run --filter`                                    |

`ba-example` declares a single `schema` script, so it also pins what a filtered run does when a
matched package lacks the requested script:

```sh
bun run --filter 'ba*' schema                   # runs only ba-example; output is prefixed `ba-example schema:`
bun run --filter 'ba*' --if-present typecheck   # exit 0, nothing to run
```

`--filter` matches package **names** (and name globs) and also directory **paths**, but a path
must carry a leading `./`: `--filter './packages/ba*'` and `--filter './packages/ba-example'`
both run `ba-example`, while `--filter 'packages/ba*'` matches nothing — exit 1, `No workspace
packages matched the filter`. The missing prefix is the whole difference; a bare path is neither
a package name nor a path Bun resolves. A matched package without the script fails the whole run —
`error: Script "typecheck" not found in package "ba-example"`, exit 1 — so add `--if-present` when
the glob can include a package that does not declare it. Measured on the 1.4.4 runtime, 2026-11-18; the
`./packages/…` forms re-measured 2026-11-19.

#### Filter scope, catalogs, and `--cwd`

- **One root lock.** `bun install`/`update --filter` still writes the one `bun.lock` for the whole
  workspace graph. An edit in an unselected package appears in the lock, and
  `--frozen-lockfile` validates all of it. A filtered update can move a shared transitive for an
  unselected package (measured: `bun update --filter pkg-a` moved `ms 2.1.2 -> 2.1.3` while
  `pkg-e`'s manifest stayed `^4.3.4`). `--filter` narrows manifests/links, not resolution.
- **Catalogs are root-owned.** `bun add <pkg> --filter <ws>` writes `catalog:` when the root
  catalog lists the package; `--catalog` adds a missing entry to the root catalog and writes
  `catalog:`. `bun update --filter` leaves the root catalog and `catalog:` refs alone, but can move
  the lock resolution inside the catalog range; `bun update` (no names) can rewrite a **ranged**
  root catalog entry. The desk catalog is exact-pinned (`react`, `@types/bun`, …), so filtered
  updates do not widen it.
- **`--cwd` moves only the path/brace base.** Names and relations still resolve the root graph;
  package-manager commands still write the root lock/catalog. `bun --cwd=<dir> run …` and
  `bun run --cwd <dir> …` work; the space form `bun --cwd <dir> run …` prints the `bun run` usage.
  `bunx --cwd` is a different tool cwd (and its env file resolves after it).
- **`--elide-lines` is TTY-only.** The desk `schema:workspaces` / `schema:parallel` scripts pass
  `--elide-lines 10`: CI/piped logs keep every line; a local terminal shows the last 10 per
  script. `--elide-lines=0` disables.
- **Selectors available for desk-wide runs:** `bun run --filter '@sportsdesk-ops/api...' build`
  (api + workspace deps), `bun run --filter '...@sportsdesk-ops/contracts' typecheck` (dependents:
  api, backend, ui), `bun run --filter '{packages}' …` (all `packages/*`), and
  `bun run --cwd packages/api --filter '{.}' …` (api subtree). Relation edges include
  devDependencies; peers do not.

**Workspace Dev Control CLI (`scripts/dx_workspaces.ts` / `./bin/dx workspaces`):**

```sh
./bin/dx workspaces                                     # List root + packages/*, waves & isolated links
./bin/dx workspaces graph --mermaid                     # Emit Mermaid flowchart of workspace:* waves
./bin/dx workspaces audit [--strict-root]               # Run the monorepo gates (exit 1 on any failure)
./bin/dx workspaces run --topological test              # Execute waves dependency-first (--parallel per wave)
./bin/dx workspaces run --filter '@sportsdesk-ops/*' check
./bin/dx workspaces add ba-example zod                  # Runs unfrozen bun-deps in packages/ba-example + lock check
./bin/dx workspaces link ba-example @sportsdesk-ops/nsh-desk --dry-run
./bin/dx workspaces init telemetry-core --scoped        # Scaffold self-contained packages/telemetry-core + lock refresh
./bin/dx scripts --workspaces                           # List scripts across all packages/* workspaces
```

- **Self-contained packages & isolated installs:** Under `linker = "isolated"`, Bun installs tarballs into the root `node_modules/.bun` store and symlinks each workspace's declared dependencies into `<workspace>/node_modules`. `auditWorkspaceSelfContainment()` (`Bun.Transpiler.scanImports`) statically proves no `packages/*` workspace imports an undeclared npm package from hoisted root `node_modules`. Pure greenfield monorepos (where root `package.json` carries zero `dependencies`/`devDependencies`) can enforce `--strict-root` via `./bin/dx workspaces audit --strict-root`.
- **Inter-workspace `"workspace:*"` protocol:** Dependencies between workspaces use `"workspace:*"` (or `"workspace:<dir>"` when disambiguating a child package that shares root's `"name"`). `./bin/dx workspaces link <from> <to>` validates cycle-freedom via Kahn topological sorting before writing `package.json` and refreshing root `bun.lock`.

**`resolveWorkspaces()` algorithm** (must match Bun’s lock keys):

1. Parse `workspaces` as a string array or `{ packages: [...] }`.
2. Collect negated globs (`!…`) first; for each positive glob, scan `**/package.json` under the pattern.
3. Skip paths under `node_modules`.
4. For **non-literal** globs, drop matches excluded by any negated glob (Bun applies `!` anywhere in the list).
5. For a **literal** directory path in the list, Bun still installs it even if a `!` glob would exclude the same path ([workspaces](https://bun.com/docs/pm/workspaces)) — covered by `tests/pm_policy_workspaces.test.ts` (`literal`, `outside`).
6. Record `""` → root `name`; each workspace dir → `name` and optional `version`. Directories with no `"name"` go to `nameless` (doctor **warn**).

**Test oracle.** `tests/pm_policy_workspaces.test.ts` runs **`bun install`** in temp fixtures with `HOME`/`XDG_CONFIG_HOME` pointing at an empty directory so the machine frozen policy does not block lock creation, then asserts `lockWorkspaceNames` / `lockWorkspaceVersions` equal `resolveWorkspaces()` output — the lock file is the SSOT for those tests, not hand-maintained expectations.

### Root manifest pinning

Root `dependencies` / `devDependencies` use **exact** versions (no `^` on pinned packages in `package.json`; the lock holds the same pins). CI installs on **linux x64**; `bun.lock` still lists every `@oxlint/binding-*` optional platform package so the lock stays cross-platform ([install → platform-specific](https://bun.com/docs/pm/cli/install#platform-specific-dependencies)). Prod license audit: regenerate gitignored `licenses.json` with `bun pm licenses --prod --json` (see `.gitignore`).

### Scoped registries

No registry is configured in the repository. Everything resolves through the user-level `~/.npmrc` default (`https://registry.npmjs.org/`), which is all this workspace needs: it publishes nothing, and its DSH plugin bundles install from git commits, not npm.

The previous setup — a committed `.npmrc` routing `@tennis-hq` to `http://127.0.0.1:50851/`, a matching root `publishConfig`, and a `TENNIS_NPM_TOKEN` — was removed 2026-11-14. It never worked: the registry was down when committed (acf8140), the token was never present, the scope had no dependents, and the package name was later reverted to unscoped `sportsdesk-ops`, so `publishConfig.access: restricted` also produced `unable to restrict access to unscoped package`. `tests/bun_config_policy.test.ts` now rejects any committed loopback registry or `_authToken` instead of pinning that dead route.

If a private registry is ever needed, configure it **outside** the repo. Bun recommends `bunfig.toml`; `.npmrc` works too. Both were verified against a fake registry on 2026-11-14 (`tests/bun_registry_config.test.ts` records the routing and the Authorization header each form sends):

```toml
# machine-level bunfig (~/.bunfig.toml); repo files stay registry-free
[install]
registry = { url = "https://registry.myorg.com/", token = "$npm_token" }  # global default
# registry = "https://<username>:<password>@registry.myorg.com/"          # userinfo form
# registry = "https://registry.npmjs.org"                                 # bare url

[install.scopes]
"@myorg" = { token = "$npm_token", url = "https://registry.myorg.com/" }  # or a plain URL string
"@myorg2" = { username = "u", password = "$npm_pass", url = "https://…/" }
```

- Credentials are **environment references** (`$name`), never literals in a tracked file. `bun install` auto-loads `.env.production.local`, `.env.local`, `.env.production`, `.env` (first file wins); `BUN_ENV`/`NODE_ENV=development` substitutes `.env.development.local`/`.env.development`. Measured divergence from the docs: `NODE_ENV=test` **does** load `.env.test` (it is ignored otherwise). `--env-file` / `--no-env-file` override the set.
- `publishConfig.registry` / `publishConfig["@scope:registry"]` belong on a scoped, non-private package — `access: restricted` is invalid for an unscoped name (measured 2026-11-14).
- `bun install --registry <url>` and `bun publish --registry <url>` override every config source for a one-off command.
- Verify the result with `bun run registry:check <name>` (resolves and probes) and `bun run pm:doctor` (warn-level when a configured scope is unreachable).

### Publishing a scoped workspace package

Workspace packages are **private by default**, and `scripts/check_workspace_packs.ts` enforces it: a package without `"private": true` must opt in explicitly with `publishConfig { access: "public", registry: "https://…" }`. Loopback or plain-http registries never qualify (measured 2026-11-14).

`@sportsdesk-ops/contracts` is the pilot: `private` removed, `publishConfig.access: "public"` against npmjs, `repository.directory` set. Exports are conditional — `types`/`bun` resolve the TypeScript source, `default` resolves `dist/<name>.js` — and `prepack` runs `scripts/build.ts`. `dist/` is gitignored, and `bun pm pack`/`bun publish` did not run `prepack` in probes on 1.4.4 or 1.4.5 (measured 2026-12-04), so `check:pack` and the publish workflow run it explicitly before packing; the workflow's tarball guard then rejects a missing dist.

Verified 2026-11-14 by installing the packed tarball into a throwaway project: Bun imports the source condition (59 exports, 5 features) and Node imports the dist (59 exports, 5 features). Node cannot load the TypeScript source at all (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so the dist leg is what makes the package usable outside Bun. `tests/contracts_pack_consumer.test.ts` keeps that true.

Before the first publish:

1. Create the npm scope: an npm account must own `@sportsdesk-ops` (npm org or user scope). Without it, publish fails authorization even with a valid token.
2. Decide a license — the repo has no `LICENSE` file, and npm warns on a package without one.
3. Authenticate: `bunx npm login` locally, and put `NPM_TOKEN` in the GitHub repository secrets for the workflow.

Publish:

```sh
cd packages/contracts && bun pm pack --dry-run  # inspect the tarball contents
bun publish --cwd packages/contracts --dry-run # resolves the registry + access, then asks for auth
bun publish --cwd packages/contracts           # real publish
```

`.github/workflows/publish-contracts.yml` publishes on a `contracts-v*` tag (or manual dispatch) using `NPM_TOKEN`; it writes a temporary npmrc and points `NPM_CONFIG_USERCONFIG` at it, which Bun reads (the same mechanism `actions/setup-node` uses). Prerelease versions need `--tag` (Bun refuses `2.0.0-beta.1` without one).

`files` entries follow Bun's glob semantics, measured 2026-11-14 against `bun pm pack --dry-run`: `*` does not cross `/`, `**` does (including zero directories, so `src/**/*.ts` matches `src/a.ts`), a directory entry such as `src` covers the whole tree, and `!pattern` excludes. `package.json`, `README*`, `LICENSE*` and `CHANGELOG*` always ship regardless of the list — even a negation cannot drop them. `scripts/check_workspace_packs.ts` matches the packed output with `Bun.Glob` under those rules, so a README no longer reads as a leak and a wildcard is not misread.

Measured behaviour worth knowing before a release (2026-11-14):

- `bun publish --dry-run` checks config, access and file selection but **not the token**: with a fake `_authToken` in `NPM_CONFIG_USERCONFIG` it prints `+ @sportsdesk-ops/contracts@0.1.0 (dry-run)` and exits 0. Without any token it fails with `missing authentication`. So the dry-run is a config gate; only a real publish tests the credential.
- The name is unpublished (`bun info @sportsdesk-ops/contracts` → "does not exist"), and scope ownership cannot be checked unauthenticated: `registry.npmjs.org/-/org/sportsdesk-ops` returns 404 for a missing org _and_ for an org your token cannot see. After `bunx npm login`, run `npm org ls sportsdesk-ops` (or create it on npmjs.com).
- The 1.4.4 runtime has no `--provenance` / OIDC support in `bun publish` (checked via `--help`). Publishing with npm provenance would require `npm publish --provenance` in the workflow instead; that trades Bun's publish path for the attestation.
- The workflow adds two guards: a tag/version match on `contracts-v*` (a tag that names the wrong version fails) and a dry-run before the real publish.

Other workspace packages are not publishable yet: `api`, `backend` and `ui` depend on `@sportsdesk-ops/contracts` via `workspace:*`, which npm consumers cannot resolve; enabling them needs real version ranges and a publish order (contracts first).

### CI install vs local doctor

| Step                    | Where                                                      | Notes                                                                                                                                                                                           |
| ----------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bun version             | `.bun-version` + `oven-sh/setup-bun@v2` `bun-version-file` | Same pin as `engines.bun`                                                                                                                                                                       |
| Repo install            | `bun ci --no-env-file`                                     | Does **not** run `pm:doctor`                                                                                                                                                                    |
| Registry retry          | Workflow `env` (`BUN_CONFIG_HTTP_RETRY_BACKOFF=250`)       | Covers a ~3s registry outage; `Retry-After` is honored up to 60s                                                                                                                                |
| Bun cache               | `actions/cache` on `~/.bun/install/cache`                  | Keyed by `.bun-version` + `bun.lock` as separate hash segments (the restore prefix is the version segment); a Bun upgrade never restores a cache from the old runtime                           |
| Platform policy tree    | Second frozen install under `$RUNNER_TEMP/platform`        | Checked out under `platform/` then **`mv` to `$RUNNER_TEMP/platform`** so Bun does not treat `brendadeeznuts1111/platform` as another member of `packages/*` and merge its graph into this lock |
| Local CI replay         | `bun run ci:local`                                         | Omits the install step (`bun ci`) unless `--install`                                                                                                                                            |
| Policy gate before push | Maintainer                                                 | `bun run pm:doctor` (or `./bin/dx deps check`)                                                                                                                                                  |

GitHub Actions cannot start on this private repo; the local chain in `AGENTS.md` plus `ci:local` is the proof surface.

### When installs fail (quick triage)

1. **`error: lockfile had changes`** / frozen mismatch → run `bun install --frozen-lockfile --dry-run` for the first dependency Bun names; refresh with `bun-deps install` after intentional manifest edits.
2. **`bun add` exits 1** with no lock write → expected under global frozen config; use `bun-deps` from the owning package directory.
3. **`release age` / registry errors on add** → machine `minimumReleaseAge` or scoped registry/token (`pm:doctor` registry lines).
4. **Hoisted tree after policy change** → remove `node_modules`, reinstall with global isolated linker live; doctor expects `node_modules/.bun`.
5. **Workspace rename still wrong after `bun-deps install`** → regenerate lock from scratch (trap table above).
6. **Policy looks inactive after dotfiles edit** → confirm XDG symlink and re-run full `pm:doctor`, not only lock checks (footgun table above).

### Code map (PM policy)

| Artifact                             | Responsibility                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `lib/pm_policy.ts`                   | `MACHINE_OWNED_INSTALL_KEYS`, `FOREIGN_LOCKFILES`, `globalBunfigPath`, workspace graph + self-containment + patch drift helpers |
| `scripts/pm_doctor.ts`               | Machine + lock + workspace hygiene + tree + `bun-deps` checks; `--only` filter                                                  |
| `scripts/dx_workspaces.ts`           | `./bin/dx workspaces` (`list`, `graph`, `audit`, `run --topological`, `add`, `remove`, `link`, `init`)                          |
| `scripts/ci_local.ts`                | Replays CI `run:` steps; optional `--install`                                                                                   |
| `bin/dx` `deps` / `workspaces`       | `deps` → `bun-deps` / doctor / version; `workspaces` → monorepo workspace dev control                                           |
| `tests/bun_config_policy.test.ts`    | Committed lock/manifest/workspace invariants (no global bunfig required)                                                        |
| `tests/pm_policy_workspaces.test.ts` | Workspace resolver + `workspace:*` graph + self-containment ≡ Bun-generated lock                                                |
| `tests/dx_workspaces.test.ts`        | End-to-end `dx workspaces` (`init`, `link`, topological `run`, `--strict-root` audit, Mermaid/DOT)                              |
| `tests/dx_deps.test.ts`              | `dx deps` wiring and doctor passthrough                                                                                         |
| `~/dotfiles/shell/bin/bun-deps`      | `bun --config=unfrozen.bunfig.toml` wrapper (external to repo)                                                                  |
| `~/dotfiles/bun/bunfig.toml`         | Machine install SSOT (external; symlink to live global path)                                                                    |

Cross-repo Bun baseline (`bbase` / `~/dotfiles/bun/baseline`) is **not** enrolled for this repository; in-repo tests + doctor are the gate.

### Root catalog (in use)

The root `package.json` defines `catalog` (exact pins for `react`, `@types/bun`, …); workspaces
reference `catalog:` / `catalog:group` ([workspaces](https://bun.com/docs/pm/workspaces)).

- `bun add <pkg> --filter <ws>` writes `catalog:` when the root catalog lists the package;
  `--catalog` adds a missing entry to the **root** catalog and writes `catalog:` in the selected
  workspace. `--cwd packages/ws` still resolves the root catalog and root lock.
- `bun update` (no names) can rewrite a **ranged** root catalog entry; exact pins stay unless
  `--latest`. `bun update --filter` leaves the root catalog and `catalog:` refs alone, but can move
  the lock resolution inside a range; the desk's exact pins do not move under a filtered update.
- `bun-deps add --catalog[=<name>]` (from a workspace cwd) updates that workspace’s
  `package.json` and the root lock/catalog — same cwd rules as ordinary adds.
- After hand-editing catalog entries, run **`bun-deps install`**; frozen CI still will not refresh
  the lock for you.

### Appendix: reference snippets (machine; not in repo)

**Unfrozen override** (`~/dotfiles/bun/unfrozen.bunfig.toml`) — only lifts frozen for writes:

```toml
[install]
frozenLockfile = false
```

**`bun-deps` invocation shape** (1.4.4):

```sh
bun --config="$HOME/dotfiles/bun/unfrozen.bunfig.toml" add -d <pkg>
```

**Inspect trust surface** (should list nothing meaningful here):

```sh
bun pm ls --trusted
```

**Prod license report** (gitignored output):

```sh
bun pm licenses --prod --json | sed "s|$HOME|<home>|g" > licenses.json
```

## Automated gates

What CI and tests enforce without a maintainer machine bunfig.

### `tests/bun_config_policy.test.ts`

| Test                                                   | Asserts                                                                                                                                         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| project bunfig does not set machine-owned install keys | No `linker`, `globalStore`, `cache`, `frozenLockfile`, `minimumReleaseAge`, `minimumReleaseAgeExcludes` under `[install]` in repo `bunfig.toml` |
| lifecycle scripts are not trusted implicitly           | `trustedDependencies === []`                                                                                                                    |
| package manager and engine match the runtime           | `packageManager === bun@${engines.bun}` and semver satisfies                                                                                    |
| lockfile is text format and only one                   | `bun.lock` exists; no `FOREIGN_LOCKFILES`                                                                                                       |
| lockfile workspaces match package.json                 | `lockWorkspaceNames` parity                                                                                                                     |
| lockfile workspace versions match                      | `lockWorkspaceVersions` parity (excludes root `""` version)                                                                                     |
| every declared patch in lock and on disk               | `patchState` declared = locked, files exist                                                                                                     |
| global bunfig path XDG rule                            | `globalBunfigPath()` unit cases                                                                                                                 |
| no committed loopback registry or token                | `.npmrc` (if present) and root `publishConfig` reject `127.0.0.1` / `localhost` and `_authToken`                                                |
| path `link:` specs use `./` or `../`                   | No bare `link:name` in the root or any `packages/*/package.json` dependency group                                                               |

### `tests/build_hardening.test.ts` and `tests/peer_resolution.test.ts`

`bun run test:hardening`; `verify-changed` runs it before `test:changed`.

| Test                      | Asserts                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| compiled strict control   | a non-strict binary runs `new Function`                                                                                                                                                    |
| compiled strict exec-argv | `--compile-exec-argv=--disallow-code-generation-from-strings=strict` blocks `new Function`, `vm.runInNewContext`, and a non-literal dynamic import; a statically bundled import still runs |
| build-script form         | no `package.json` build script uses the direct flag; `points:shadow-price:build/analyze` use the exec-argv form                                                                            |
| express peer, root 4      | root express 4.20.0 satisfies `peer4` and leaves sdk's nested express 5.3.0                                                                                                                |
| express peer, root 5      | `collectPeerProblems` names `peer4@1.0.0 -> express@5.3.0 outside "^4.20.0"`                                                                                                               |
| frozen `--verbose`        | a completed lockfile emits no peer warning; the static walk is the gate                                                                                                                    |

### `scripts/bun-1.4.5-delta-probe.sh`

Hermetic and registry-free; scheduled by `.github/workflows/bun-probes.yml` after the 1.4.4 probe. Run it with **`bun run probe:bun:pm-delta`**. Seventeen probes: compiled strict exec-argv vs the direct flag, root express 4/5 layout, the static peer gate vs frozen `--verbose`, `bunx --env-file` resolution after `--cwd`, workspace `!(...)` extglob, `link:./dir` symlink vs bare `link:name`, `bun pm ls --depth` only 0, `bun pm diff --json` supply-chain/Trojan Source notes + path filtering, `bun pm cache rm`/`prune --dry-run`, `bun pm --help` CLI surface, `bun pm hash` vs `hash-print` on text `bun.lock`, `bun pm why` + `licenses --prod --json`, `bun pm trust --all --dry-run` (direct vs transitive `file:`), and `bun pm pkg` CRUD.

### `tests/pm_policy_workspaces.test.ts`

Each case builds a temp monorepo, runs **`bun install`** with empty global config (`HOME` = temp), then asserts `resolveWorkspaces()` equals Bun’s lock:

| Test case                                      | Exercises                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| globs + `!` + nameless + nested `node_modules` | Negated glob excludes `packages/group/test/**`; nameless dir warned; deps under `node_modules` ignored |
| literal path vs `!`                            | Literal `packages/a/test/kept` kept despite broad negation                                             |
| workspace outside root                         | `../outside-shared` path key in lock                                                                   |
| workspace versions                             | Version in lock for `packages/a`; root version not compared in `lockWorkspaceVersions`                 |
| object-form workspaces                         | `{ packages: ["apps/*", "packages/*"] }`                                                               |

### `tests/dx_deps.test.ts`

| Test                           | Asserts                                                              |
| ------------------------------ | -------------------------------------------------------------------- |
| bun-deps help                  | `--catalog`, `frozenLockfile` in help text (when `bun-deps` on PATH) |
| check is machine policy doctor | `dx deps check --json` → `runtime pin` ok                            |
| unknown commands               | exit 2, usage message                                                |
| `--only` passthrough           | `lock workspaces`, `lock versions`, `patches` only                   |
| check from workspace cwd       | doctor still ok from `packages/ba-example`                           |
| unmatched `--only`             | exit 2                                                               |
| `deps version` with no args    | prints trap explanation (frozen vs lock)                             |
| `dx help`                      | lists `deps` and `version` subcommand                                |

### Pre-push vs CI

| Gate                         | Install-related?                                                     |
| ---------------------------- | -------------------------------------------------------------------- |
| Git prepush (`prepush-gate`) | **No** frozen install; runs catalog contract + typecheck (fast mode) |
| `.github/workflows/ci.yml`   | **`bun ci --no-env-file`** at job start                              |
| Local full chain             | `AGENTS.md` fragments + `bun run ci:local --install`                 |

Run **`bun run pm:doctor`** before push on maintainer machines; it is not wired into prepush.

## Isolated layout on disk

With **`linker = "isolated"`** and **`globalStore = true`** (maintainer dotfiles):

```
node_modules/
  .bun/                    # central store view for this project
  <package> -> .bun/...    # symlinks; importers cannot reach undeclared deps
~/.bun/install/cache/      # tarball + registry metadata cache
  links/                   # global store backing symlinks (do not `rm -rf` casually)
```

`pm:doctor` **`installed tree`** checks for `node_modules/.bun`. **`bun pm cache rm`** wipes cache **and** `links/` — every project using `globalStore` needs reinstall ([global cache](https://bun.com/docs/pm/global-cache)). Preview cache eviction safely first with **`bun pm cache rm --dry-run`** or **`bun pm cache prune --max-age <days> --dry-run`** (default `30` days; trims stale entries without wiping active `links/`).

**Native linting on this repo:** linting uses Bun canary's native `bun lint` (reading `config/oxlintrc*.json` via `bunfig.toml` `[lint].config`), so there is no npm `oxlint` devDependency in `package.json` or `bun.lock`. macOS dev and Linux CI validate the same lockfile for all remaining optional native dependencies ([optionalDependencies](https://bun.com/docs/pm/cli/install#platform-specific-dependencies)).

## Hand-editing manifests

Valid when you know the lock must be refreshed:

1. Edit `package.json` (or a workspace `package.json`) — exact pins preferred on root deps.
2. Run **`bun-deps install`** from the directory that owns the edit (root for root deps).
3. **`bun run pm:doctor --only lock`** then **`bun test tests/bun_config_policy.test.ts`**.
4. Commit manifest + `bun.lock` together.

Do **not** hand-edit `bun.lock` except in emergencies; JSONC and workspace keys are easy to break.

**Catalog (future):** hand-editing `workspaces.catalog` without `bun-deps install` leaves CI frozen green while doctor/tests may fail on lock catalog sections — same trap as workspace versions.

## `pm:doctor --json`

Shape consumed by `./bin/dx deps check --json`:

```json
{
  "ok": false,
  "checks": [
    {
      "name": "runtime pin",
      "status": "ok",
      "detail": "bun 1.4.5; engines 1.4.5; packageManager bun@1.4.5"
    },
    {
      "name": "lock versions",
      "status": "fail",
      "detail": "packages/foo: lock 1.0.0 vs 1.0.1; run bun-deps install"
    }
  ]
}
```

Only **`fail`** status sets exit code **1**; **`warn`** is informational.

## Bun pin upgrade checklist

When moving off **1.4.5** ( deliberate repo event):

1. Update `.bun-version`, `engines.bun`, `packageManager`, `@types/bun` together.
2. **`./bin/dx bun --strict`** and **`bun run probe:bun`** vs `tests/bun_baseline.json`.
3. **`bun run test:hardening`** and **`bun run probe:bun:pm-delta`**.
4. **`bun-deps install`** (refresh lock under new resolver).
5. Full **`bun run ci:local --install`** and **`bun run pm:doctor`**.
6. Re-read [bun-upstream-reference.md](../bun-upstream-reference.md) upstream pins section.

## VPS / production deploy (non-parity)

[`deploy_to_vps.sh`](../../scripts/deploy/deploy_to_vps.sh) pins **`BUN_VERSION=1.4.5`** when installing Bun on the server. It **copies a subset** of the repo (`cli/`, `services/`, `lib/`, …) and **`package.json`** — it does **not** replay maintainer machine bunfig, **`bun-deps`**, or **`bun install --frozen-lockfile`** on the VPS tree. Production runtime there is not the same shape as a dev monorepo checkout with isolated `node_modules`. For desk development and CI, use this runbook instead.

## Known 1.4.4 behavior vs upstream docs (install)

| Topic                         | Docs often say         | Measured here                                                                                                  |
| ----------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| Unfreeze for one command      | `--no-frozen-lockfile` | **Ignored** when global bunfig sets frozen; use **`bun --config=…`**                                           |
| Frozen without lockfile       | May imply failure      | Can **exit 0** without writing lock — repo always commits `bun.lock`                                           |
| `trustedDependencies` omitted | Default allow list     | Repo uses **`[]`** — no default list                                                                           |
| Project + global bunfig       | Project overrides      | Repo **forbids** project `[install]` overrides for machine keys                                                |
| CI frozen                     | Sometimes `bun ci`     | Workflows run explicit **`bun ci --no-env-file`**; README keeps the `bun install --frozen-lockfile` equivalent |

## Known 1.4.5 behavior vs upstream docs (build/peer)

Measured 2026-11-23 on 1.4.5 (`a7733435c`). The 1.4.4-canary build behaves differently for the build flag.

| Topic                   | Docs/plan often say                                                                  | Measured here                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compiled strict mode    | `bun build --compile --disallow-code-generation-from-strings=strict` embeds the gate | **Silently ignored** on 1.4.5, as is the `Bun.build` option; only `--compile-exec-argv=--disallow-code-generation-from-strings=strict` blocks. Guard: `tests/build_hardening.test.ts`                                                                                                                                                                                                                                                                       |
| Peer layout             | root express@4 unifies every consumer                                                | A root declaration wins only for **peers**. A dependent's own express@5 stays nested; expect two copies. Guard: `tests/peer_resolution.test.ts`                                                                                                                                                                                                                                                                                                             |
| Peer CI signal          | `bun install --frozen-lockfile --verbose` warns about out-of-range peers             | A frozen install does not re-resolve, so it stays silent. Use `collectPeerProblems` (`tests/peer_satisfaction.test.ts`, `peer_resolution.test.ts`)                                                                                                                                                                                                                                                                                                          |
| `bunx --env-file`       | path is relative to the invocation directory                                         | Resolved **after** `--cwd`: `--env-file app/env --cwd app` looks for `app/app/env` and is silently ignored. Use an absolute or target-relative path                                                                                                                                                                                                                                                                                                         |
| `bun pm ls --depth`     | depth accepts a tree depth                                                           | Only **0** (the default); `--depth=2` exits 1. Names only, not `@scope/`; outside a project only `-g` works                                                                                                                                                                                                                                                                                                                                                 |
| `bun update --depth 0`  | leaves transitive versions pinned                                                    | Only 0 is accepted; direct ranges churn; updating a direct dependency can re-resolve its own subtree. Not a transitive freeze                                                                                                                                                                                                                                                                                                                               |
| `--libc`                | lockfile lacks `libc` until packages are updated                                     | A normal install already writes `libc`; the flag filters `optionalDependencies`; cross-building also needs `--os` / `--cpu`                                                                                                                                                                                                                                                                                                                                 |
| Trust store             | install trusts a 200+ root store                                                     | 118 bundled roots on 1.4.5; `--use-system-ca` is accepted; `tls.getCACertificates("system")` works without it (2 roots on this Mac)                                                                                                                                                                                                                                                                                                                         |
| Retry backoff           | default 50ms, ~1.5s window                                                           | Measured `bun install` 1.503s / `bun ci` 1.55s default; 250ms gives ~8.3s / ~7.1s (6 requests); `Retry-After` is honored up to 60s                                                                                                                                                                                                                                                                                                                          |
| Age gate                | 3 days is the full wait                                                              | `3d` is a floor; the 1.4.4 stability check may skip ~7 more days for fast-moving packages; exact exclusions bypass both; locked versions are unaffected                                                                                                                                                                                                                                                                                                     |
| `bun pm cache pack`     | portable cache file                                                                  | Per-OS, re-pack after a Bun upgrade; unpack trusts the pack (checksums detect damage, not tampering). This repo caches `~/.bun/install/cache` directly with a `.bun-version` key                                                                                                                                                                                                                                                                            |
| `bun pm diff`           | pre-upgrade package diff ([pm/cli/pm#diff](https://bun.com/docs/pm/cli/pm#diff))     | Live on 1.4.5: `--json` returns `{ from, to, files, notes, totals }` and flags new `postinstall`, Node built-ins (`child_process`, etc.), `eval()`/`fetch()`/`process.env`, `+x` files, ANSI escapes, and `U+202E` Trojan Source bidi controls; path filters excluding `package.json` omit manifest notes; under `NO_COLOR=1`/piped `--json`, `formattingOnly` stays `0` even with `--minify`, and plain identical-dir diff still prints a 0-changed header |
| `bun pm hash-print`     | prints the hash stored in the current lockfile                                       | On text `bun.lock` (v2), exits `0` and prints all zeros (`0000000000000000-...`) while `bun pm hash` computes the real 4-part digest; use `bun pm hash` for text lockfiles                                                                                                                                                                                                                                                                                  |
| `bun pm trust --dry`    | previews untrusted lifecycle scripts without executing or saving                     | Direct `file:` deps exit `0` and preview scripts without running them or editing `package.json`; transitive `file:` deps exit `1` (`cannot trust by name`); `bun pm default-trusted` lists `368` npm packages on `1.4.5`                                                                                                                                                                                                                                    |
| `bun pm why` / `pkg`    | inspect dependency chains, prod licenses, and `package.json` fields                  | Offline `bun pm why <pkg>` traces `file:` chains; `bun pm licenses --prod --json` excludes `devDependencies`; `bun pm pkg get\|set\|delete\|fix` round-trips cleanly. Guard: `scripts/bun-1.4.5-delta-probe.sh`                                                                                                                                                                                                                                             |
| `bun pm cache` dry-run  | cache eviction preview (`rm` / `prune`)                                              | Both `bun pm cache rm --dry-run` and `bun pm cache prune --max-age <days> --dry-run` (default `30`) exit `0` without deleting cached files. Guard: `scripts/bun-1.4.5-delta-probe.sh`                                                                                                                                                                                                                                                                       |
| `bun pm` CLI vs `pm.md` | subcommands match `pm/cli/pm.md` headings                                            | `1.4.5` `bun pm --help` also exposes `bun pm scan`, `bun pm why <pkg>`, and `bun pm view` (directing to `bun info`), which lack top-level sections in `pm.md`; `bun pm <subcmd> --help` prints parent `bun pm` usage                                                                                                                                                                                                                                        |
| npm-isms                | flags with no Bun equivalent will fail                                               | `--no-package-lock` / `--network-timeout 100000` are ignored with the value; unknown-to-all flags (typos) fail; `--ignore-scripts=false` fails; `--production=true` is accepted despite the docs                                                                                                                                                                                                                                                            |

The age gate is a delay, not a guarantee: it only affects new resolution, and the stability
check can extend the wait. The compiled-binary strict flag closes code-from-strings, not package
contents; a cache pack is as trusted as the cache directory, so never restore a pack from an
untrusted PR or fork.

## Workspace Publishing (`bun publish --filter` vs `bun --filter ... publish`)

Root `package.json` stays `"private": true`; `@sportsdesk-ops/contracts` is the sole publishable (`"private": false`) workspace under `@sportsdesk-ops/*`.

| Command                                    | Behavior                                                                                                                                                                | Policy                                                                     |
| :----------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------- |
| `bun publish --filter "@sportsdesk-ops/*"` | Invokes Bun's native topological publisher (flags **after** `publish`). Automatically skips `"private": true` packages (including root) and already-published versions. | **Canonical.** Always use for CI dry-runs and releases.                    |
| `bun --filter "@sportsdesk-ops/*" publish` | Runs each workspace's `"publish"` lifecycle script (flags **before** `publish`).                                                                                        | **Forbidden in release CI.** Bypasses native topological publish ordering. |

### Prerelease Tagging & Dry-Run Gate

Bun enforces npm 11 parity and rejects prerelease versions (e.g., `*-next`) unless `--tag` or `publishConfig.tag` is set:

```sh
# Read-only CI probe (safe on Bun >= 1.4.4)
bun publish --filter "@sportsdesk-ops/contracts" --tag next --dry-run

# Idempotent release invocation (stops on first failure; re-run resumes cleanly)
bun publish --filter "@sportsdesk-ops/contracts" --tag next --tolerate-republish --ignore-scripts
```

Never add `publishConfig.tag` to root `package.json`; declare it only on publishable workspace packages. Also note:

- **Initial publish always sets `latest`:** Even with `--tag next`, the first-ever publish of a new package also assigns `latest`.
- **No provenance / CA overrides:** Never set `NPM_CONFIG_PROVENANCE=true`, `publishConfig.provenance: true`, `--provenance`, `--trust`, or CA-override flags in workflows (enforced by Contract #37 in `tests/pm_state.test.ts`).

## `packageExtensions` Governance

- **Location:** Root `package.json` only (never in `bunfig.toml`, whose `[install]` remains restricted to `exact = true`; `ignoreScripts` is deliberately not set because it also suppresses pack/publish lifecycle — see the `bunfig.toml` comment).
- **Scope:** Use `packageExtensions` to patch missing transitive `dependencies`, `optionalDependencies`, `peerDependencies`, or `peerDependenciesMeta` on third-party packages (range keys such as `pkg@1` are supported).
- **Lockfile Parity:** Any `packageExtensions` edit changes resolution. Regenerate `bun.lock` on the pinned `.bun-version` so CI's `bun install --frozen-lockfile && git diff --exit-code bun.lock` gate stays green.
