/**
 * @file tests/root_layout_policy.test.ts
 * @description Root-layout allowlist guard: fails CI if a new tracked top-level file or directory
 * appears in the repository root without an explicit one-line reason, or if a deleted root entry
 * is left stale in the allowlist.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import bunfig from "../bunfig.toml" with { type: "toml" };
import oxlintConfig from "../config/oxlintrc.json" with { type: "json" };
import oxlintTypeAwareConfig from "../config/oxlintrc.type-aware.json" with { type: "json" };
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

/**
 * Canonical allowlist of tracked top-level files and directories at the repository root.
 * Each entry must carry a concise, single-line reason explaining why it belongs at root.
 */
export const ROOT_ENTRY_ALLOWLIST: Readonly<Record<string, string>> = {
  ".1password":
    "1Password environments.toml wired by code-project sync-environments for local .env pipe.",
  ".agents":
    "Workspace agent skills (bun-cron, f402-decision-instrument, nsh, nsh-design-guides) read by coding agents.",
  ".bun-version":
    "Pinned Bun runtime version (1.4.5) read implicitly by Bun tooling and CI setup-bun.",
  ".cursor":
    "Cursor workspace rules, skills, and stdio MCP configuration read implicitly by Cursor.",
  ".cursor-plugin":
    "Cursor plugin manifest (plugin.json) pointing to root mcp.json for sportsdesk-desk stdio MCP.",
  ".env.example":
    "Operator environment template documenting required/optional env vars without secrets.",
  ".env.op.example":
    "1Password op:// reference template used by scripts/install_session_refresh_agent.sh.",
  ".git-blame-ignore-revs":
    "Formatting baseline commit list read implicitly by git blame and GitHub blame UI.",
  ".gitattributes":
    "Git binary/diff/line-ending attributes read implicitly by git.",
  ".githooks":
    "Tracked pre-commit hook installed via scripts/install-git-hooks.sh and verified by hook tests.",
  ".github":
    "GitHub Actions workflows, PR template, and repo automation read implicitly by GitHub.",
  ".gitignore": "Git ignore rules read implicitly by git and Bun tooling.",
  ".mailmap":
    "Author identity canonicalization read implicitly by git shortlog/log and GitHub.",
  ".rgignore":
    "Ripgrep ignore rules read implicitly by ripgrep and the agent tooling.",
  "AGENTS.md":
    "Standing repository engineering and verification instructions read implicitly by coding agents.",
  "CONTRIBUTING.md":
    "GitHub-discovered contributor guide covering upstream Bun PR verification.",
  LICENSE: "Repository license text (MIT).",
  "README.md": "GitHub-discovered repository orientation and runbook index.",
  "ROOT_LAYOUT.md":
    "Human-readable root layout map and Bun CLI flag semantics reference linked from README.md.",
  bench: "Benchmark harnesses and reference probes.",
  bin: "Operator entrypoints (bin/dx, bin/wrangler), seed/image/XML CLIs, and CI AST gates.",
  "bun.lock": "Bun text lockfile read implicitly by bun install and bun ci.",
  "bunfig.toml":
    "Project Bun configuration ([fmt], [install], [lint], [run], [console], [test]) read implicitly by Bun.",
  catalog: "Fantasy402 sport navigation catalog and diff engine.",
  cli: "First-party sportsdesk_*_cli.ts CLI entrypoints.",
  client: "Browser-side security-seams preload overlay and portal auth script.",
  config:
    "Runtime capture/slab configs and fail-on-growth CI ratchet baselines (knip, floating-promises, hygiene).",
  "dashboard.md":
    "Live surveillance dashboard template read directly from checkout root by bin/dx, backend, and UI panels.",
  data: "Committed agent-tree, registry, contest, and profile snapshot datasets.",
  design:
    "Design token SSOT (tokens.toml), branded types, and preview tooling.",
  docs: "Evidence portal, operational runbooks, architecture docs, and artifacts.lock.json.",
  "dsh-plugin":
    "DSH Discover plugin (dsh-plugin-sportsdesk-ops) indexed in market/index.json and read by mcp_desk_server.",
  "dsh-plugin-security":
    "DSH Discover plugin (dsh-plugin-sportsdesk-security) indexed in market/index.json and contract-tested.",
  "dsh-plugin-sidebar":
    "DSH Discover plugin (dsh-plugin-sportsdesk-desk-panel) indexed in market/index.json.",
  "dsh-plugin-ui":
    "DSH Discover plugin (dsh-plugin-sportsdesk-desk-status) indexed in market/index.json.",
  "dsh-plugin-watchlist-autobet":
    "DSH Discover beta watchlist autobet plugin indexed in market/index.json (bet-adjacent; owner-gated).",
  examples:
    "Runnable feature-flag dashboard (gen:features / check:features) and Bun ANSI/PTY reference examples.",
  infra:
    "macOS launchd plists for daemon/session-refresh and Cloudflare Pages _headers.",
  lib: "Core TypeScript libraries for ingestion, settlement, R2 CAS, governance, and policy checks.",
  market:
    "Format-1 DSH Discover plugin catalog (market/index.json) gated by required market-index CI check.",
  "mcp.json":
    "Cursor plugin stdio MCP server descriptor referenced by .cursor-plugin/plugin.json.",
  migrations:
    "PostgreSQL SQL migrations (001_operators.sql, 002_sessions.sql) executed by test:db.",
  "package.json":
    "Root Bun workspace manifest, scripts, engines pin, and dependency declarations.",
  packages:
    "Bun workspace packages (api, ba-example, backend, contracts, nsh-desk, sportsdesk-ops, ui).",
  schema: "SQLite/JSON schemas, seed-profiles.sql, and schema-inspect preload.",
  scripts:
    "Generators, capture pipelines, deploy scripts, CI helpers, and baseline ratchet verifiers.",
  services:
    "Long-running daemon, scheduler, Telegram bot, webview server, and ingestion services.",
  skills:
    "Cursor plugin skill directory (skills/sportsdesk-desk-tools/SKILL.md) paired with .cursor-plugin/.",
  src: "SoA analytics, telemetry, pricing, risk, and dashboard source modules.",
  static: "Token-compiled standalone HTML dashboards served by the daemon.",
  tests: "Bun automated test suites, policy guards, and test fixtures.",
  "tsconfig.json":
    "Root TypeScript compiler configuration read implicitly by bun check and editors.",
  "tsconfig.workspaces.json":
    "Composite workspace TypeScript project references config used by typecheck:ws.",
  types:
    "Ambient TypeScript declaration files (.d.ts) and shared type definitions included by tsconfig.",
  verification:
    "Formal TLA+/gate verification specs and manager-boot-oracle pinned portal artifacts.",
  workers:
    "Cloudflare Workers (fantasy402-bet-ingest, ppm-live-ticks) and edge cron watchers.",
};

function trackedFiles(): string[] {
  const res = spawnSyncBounded(["git", "ls-files"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `git ls-files failed (exit ${res.exitCode}): ${new TextDecoder().decode(res.stderr)}`,
    );
  }
  return new TextDecoder()
    .decode(res.stdout)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function trackedRootEntries(): string[] {
  const topLevel = new Set<string>();
  for (const line of trackedFiles()) {
    const slash = line.indexOf("/");
    topLevel.add(slash === -1 ? line : line.slice(0, slash));
  }
  return [...topLevel].sort();
}

/**
 * Gitignored runtime/build output directories that may be absent on a clean checkout
 * yet are legitimately ignored by tsconfig, bunfig, or oxlint.
 */
const GITIGNORED_RUNTIME_IGNORE_PREFIXES = new Set<string>([
  "node_modules",
  "dist",
  "scratch",
  "verification/gen-tokens-zero-drift-gate/out",
]);

function staticIgnorePrefix(rawPattern: string): string {
  const trimmed = rawPattern
    .trim()
    .replace(/^\.\//, "")
    .replace(/^(\*\*\/)+/, "");
  const wildcardIdx = trimmed.search(/[*?[\]{}]/);
  const beforeGlob =
    wildcardIdx === -1 ? trimmed : trimmed.slice(0, wildcardIdx);
  if (wildcardIdx === -1) {
    return beforeGlob.replace(/\/+$/, "");
  }
  const lastSlash = beforeGlob.lastIndexOf("/");
  return (lastSlash === -1 ? "" : beforeGlob.slice(0, lastSlash)).replace(
    /\/+$/,
    "",
  );
}

describe("root layout policy", () => {
  test("every allowlist entry has a non-empty single-line reason", () => {
    for (const [entry, reason] of Object.entries(ROOT_ENTRY_ALLOWLIST)) {
      expect(entry.includes("/")).toBe(false);
      expect(reason.trim().length).toBeGreaterThan(0);
      expect(reason.includes("\n")).toBe(false);
    }
  });

  test("every tracked top-level entry is on ROOT_ENTRY_ALLOWLIST (no stray root creep)", () => {
    const actual = trackedRootEntries();
    const allowlisted = new Set(Object.keys(ROOT_ENTRY_ALLOWLIST));
    const unexpected = actual.filter((entry) => !allowlisted.has(entry));
    expect(unexpected).toEqual([]);
  });

  test("ROOT_ENTRY_ALLOWLIST has no stale entries for removed root files", () => {
    const actualSet = new Set(trackedRootEntries());
    const stale = Object.keys(ROOT_ENTRY_ALLOWLIST)
      .filter((entry) => !actualSet.has(entry))
      .sort();
    expect(stale).toEqual([]);
  });

  test("retired root files stay removed", () => {
    const actualSet = new Set(trackedRootEntries());
    expect(actualSet.has("skills-lock.json")).toBe(false);
    expect(actualSet.has("seed-profiles.sql")).toBe(false);
    expect(actualSet.has(".oxlintrc.json")).toBe(false);
    expect(actualSet.has(".oxlintrc.type-aware.json")).toBe(false);
  });

  test("no empty .gitkeep-only directories or redundant .gitkeep placeholders", () => {
    const files = trackedFiles();
    const byDir = new Map<string, string[]>();
    for (const file of files) {
      const dir = dirname(file);
      const list = byDir.get(dir) ?? [];
      list.push(file);
      byDir.set(dir, list);
    }
    const offending: string[] = [];
    for (const [dir, members] of byDir) {
      const gitkeeps = members.filter(
        (m) => m === ".gitkeep" || m.endsWith("/.gitkeep"),
      );
      if (gitkeeps.length > 0) {
        const reason =
          members.length === gitkeeps.length
            ? "empty .gitkeep-only dir"
            : "redundant .gitkeep in non-empty dir";
        offending.push(`${dir} (${reason}: ${gitkeeps.join(", ")})`);
      }
    }
    expect(offending).toEqual([]);
  });

  test("tsconfig, bunfig, and oxlint ignores reference existing paths or known runtime outputs", () => {
    const files = trackedFiles();
    const trackedFileSet = new Set(files);
    const trackedDirSet = new Set<string>();
    for (const file of files) {
      let cur = dirname(file);
      while (cur !== "." && cur !== "" && !trackedDirSet.has(cur)) {
        trackedDirSet.add(cur);
        cur = dirname(cur);
      }
    }

    const tsconfig = JSON.parse(
      readFileSync(resolve(REPO_ROOT, "tsconfig.json"), "utf8"),
    ) as { exclude?: readonly string[] };
    const parsedBunfig = bunfig as {
      fmt?: { ignorePatterns?: readonly string[] };
      lint?: { ignorePatterns?: readonly string[] };
      test?: {
        pathIgnorePatterns?: readonly string[];
        coveragePathIgnorePatterns?: string | readonly string[];
      };
    };

    const coverageIgnores = parsedBunfig.test?.coveragePathIgnorePatterns;
    const sources: readonly {
      readonly source: string;
      readonly patterns: readonly string[];
    }[] = [
      { source: "tsconfig.json#exclude", patterns: tsconfig.exclude ?? [] },
      {
        source: "bunfig.toml#fmt.ignorePatterns",
        patterns: parsedBunfig.fmt?.ignorePatterns ?? [],
      },
      {
        source: "bunfig.toml#lint.ignorePatterns",
        patterns: parsedBunfig.lint?.ignorePatterns ?? [],
      },
      {
        source: "bunfig.toml#test.pathIgnorePatterns",
        patterns: parsedBunfig.test?.pathIgnorePatterns ?? [],
      },
      {
        source: "bunfig.toml#test.coveragePathIgnorePatterns",
        patterns:
          coverageIgnores === undefined
            ? []
            : Array.isArray(coverageIgnores)
              ? coverageIgnores
              : [coverageIgnores],
      },
      {
        source: "config/oxlintrc.json#ignorePatterns",
        patterns:
          (oxlintConfig as { ignorePatterns?: readonly string[] })
            .ignorePatterns ?? [],
      },
      {
        source: "config/oxlintrc.type-aware.json#ignorePatterns",
        patterns:
          (oxlintTypeAwareConfig as { ignorePatterns?: readonly string[] })
            .ignorePatterns ?? [],
      },
    ];

    const stale: string[] = [];
    for (const { source, patterns } of sources) {
      for (const pattern of patterns) {
        const prefix = staticIgnorePrefix(pattern);
        if (prefix === "") continue;
        const known =
          trackedFileSet.has(prefix) ||
          trackedDirSet.has(prefix) ||
          GITIGNORED_RUNTIME_IGNORE_PREFIXES.has(prefix);
        if (!known) {
          stale.push(`${source}: ${JSON.stringify(pattern)} -> ${prefix}`);
        }
      }
    }
    expect(stale).toEqual([]);

    for (const [name, cfg] of [
      [
        "config/oxlintrc.json",
        oxlintConfig as {
          $schema?: string;
          ignorePatterns?: readonly string[];
        },
      ],
      [
        "config/oxlintrc.type-aware.json",
        oxlintTypeAwareConfig as {
          $schema?: string;
          ignorePatterns?: readonly string[];
        },
      ],
    ] as const) {
      if (typeof cfg.$schema === "string" && cfg.$schema.startsWith(".")) {
        expect(existsSync(resolve(REPO_ROOT, cfg.$schema))).toBe(true);
      }
      expect(cfg.$schema).toBeUndefined();
      // Patterns inside config/oxlintrc*.json resolve relative to config/, so ignores stay in bunfig.toml.
      expect(cfg.ignorePatterns).toBeUndefined();
      expect(name.length).toBeGreaterThan(0);
    }
  });
});
