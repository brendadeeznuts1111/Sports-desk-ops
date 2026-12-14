#!/usr/bin/env bun
/**
 * @file scripts/check_hotspot_ssot.ts
 * @description Guards shared hotspot files from feature creep and enforces `.github/CODEOWNERS`
 * coverage for design/token SSOTs, bet-path files, and CI/agent contract roots.
 *
 * Usage:
 *   bun scripts/check_hotspot_ssot.ts [--tokens-git-spec <ref:path>] [--json]
 *
 * Exit codes: 0 passed, 1 policy violation, 2 usage/git error.
 *
 * This CLI is the live-tree scan. Tests pass fixture text to
 * `HotspotSsotPolicy.evaluate` and do not read `.github/CODEOWNERS`.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isRecord } from "../lib/shared_primitives.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

export const DESIGN_TOKENS_SECTION_ALLOWLIST: readonly string[] = [
  "aliases",
  "bitmasks",
  "bridges",
  "cas_states",
  "cli",
  "contracts",
  "gates",
  "ingestion",
  "keymap",
  "layout",
  "meta",
  "motion",
  "palette",
  "routes",
  "sla",
  "surfaces",
  "themes",
  "tokens",
  "typography",
  "ui",
  "variants",
  "z_index",
];

export const REQUIRED_CODEOWNERS_PATTERNS: readonly string[] = [
  "/design/tokens.toml",
  "/design/domain-branded-types.ts",
  "/lib/gen_tokens/",
  "/scripts/generate_tokens.ts",
  "/lib/live_bets.ts",
  "/src/live_bets/",
  "/lib/watchlist_autobet.ts",
  "/lib/autobet_kalshi.ts",
  "/lib/bet_flags.ts",
  "/lib/layoff_risk_engine.ts",
  "/cli/watchlist_autobet_cli.ts",
  "/config/watchlist-autobet.json",
  "/dsh-plugin-watchlist-autobet/",
  "/services/blob_and_live_bets_server.ts",
  "/services/live_bets_typed_server.ts",
  "/src/contracts/live_bets.v2.ts",
  "/.github/workflows/",
  "/AGENTS.md",
];

const SECTION_ALLOWLIST_SET: ReadonlySet<string> = new Set(
  DESIGN_TOKENS_SECTION_ALLOWLIST,
);

export interface CodeownersRule {
  readonly pattern: string;
  readonly owners: readonly string[];
}

export interface HotspotSsotResult {
  readonly ok: boolean;
  readonly code:
    "OK" | "ERR_TOKENS_TOML_FEATURE_CREEP" | "ERR_CODEOWNERS_DRIFT";
  readonly disallowedTokenSections: readonly string[];
  readonly missingCodeownersPatterns: readonly string[];
  readonly staleCodeownersPatterns: readonly string[];
  readonly message: string;
}

export class HotspotSsotPolicy {
  static findDisallowedTokenSections(tokensTomlText: string): string[] {
    const parsed: unknown = Bun.TOML.parse(tokensTomlText);
    if (!isRecord(parsed)) {
      throw new Error("design/tokens.toml did not parse to a TOML table");
    }
    return Object.keys(parsed)
      .filter((key) => !SECTION_ALLOWLIST_SET.has(key))
      .sort();
  }

  static parseCodeowners(text: string): CodeownersRule[] {
    const rules: CodeownersRule[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#")) continue;
      const parts = line.split(/\s+/);
      const pattern = parts[0];
      const owners = parts.slice(1).filter((token) => token.startsWith("@"));
      if (pattern !== undefined && owners.length > 0) {
        rules.push({ pattern, owners });
      }
    }
    return rules;
  }

  static evaluate(input: {
    readonly tokensTomlText: string;
    readonly codeownersText: string;
    readonly trackedFiles: readonly string[];
  }): HotspotSsotResult {
    const disallowedTokenSections =
      HotspotSsotPolicy.findDisallowedTokenSections(input.tokensTomlText);
    const rules = HotspotSsotPolicy.parseCodeowners(input.codeownersText);
    const coveredPatterns = new Set(rules.map((r) => r.pattern));

    const missingCodeownersPatterns = REQUIRED_CODEOWNERS_PATTERNS.filter(
      (pattern) => !coveredPatterns.has(pattern),
    );

    const staleCodeownersPatterns: string[] = [];
    for (const rule of rules) {
      const stripped = rule.pattern.replace(/^\//, "");
      const matched = stripped.endsWith("/")
        ? input.trackedFiles.some((f) => f.startsWith(stripped))
        : input.trackedFiles.includes(stripped);
      if (!matched) {
        staleCodeownersPatterns.push(rule.pattern);
      }
    }

    if (disallowedTokenSections.length > 0) {
      return {
        ok: false,
        code: "ERR_TOKENS_TOML_FEATURE_CREEP",
        disallowedTokenSections,
        missingCodeownersPatterns,
        staleCodeownersPatterns,
        message: [
          `ERR_TOKENS_TOML_FEATURE_CREEP: design/tokens.toml contains non-allowlisted feature section(s): ${disallowedTokenSections.join(", ")}.`,
          "Fix: keep feature-local runtime timeouts/thresholds in a per-feature module (e.g. `config/<feature>.toml` or `lib/<feature>/thresholds.ts`) and per-feature brands in `lib/<feature>/brands.ts` using `lib/brand.ts` instead of expanding the global `design/tokens.toml` hotspot.",
        ].join("\n"),
      };
    }

    if (
      missingCodeownersPatterns.length > 0 ||
      staleCodeownersPatterns.length > 0
    ) {
      const lines = [
        "ERR_CODEOWNERS_DRIFT: .github/CODEOWNERS policy failure:",
      ];
      if (missingCodeownersPatterns.length > 0) {
        lines.push(
          `  missing required patterns: ${missingCodeownersPatterns.join(", ")}`,
        );
      }
      if (staleCodeownersPatterns.length > 0) {
        lines.push(
          `  stale patterns matching no tracked files: ${staleCodeownersPatterns.join(", ")}`,
        );
      }
      lines.push(
        "Fix: update `.github/CODEOWNERS` (and `REQUIRED_CODEOWNERS_PATTERNS` if a protected path moved).",
      );
      return {
        ok: false,
        code: "ERR_CODEOWNERS_DRIFT",
        disallowedTokenSections,
        missingCodeownersPatterns,
        staleCodeownersPatterns,
        message: lines.join("\n"),
      };
    }

    return {
      ok: true,
      code: "OK",
      disallowedTokenSections,
      missingCodeownersPatterns,
      staleCodeownersPatterns,
      message: `hotspot-ssot OK: design/tokens.toml sections within allowlist (${DESIGN_TOKENS_SECTION_ALLOWLIST.length} allowed) and .github/CODEOWNERS covers all ${REQUIRED_CODEOWNERS_PATTERNS.length} protected paths.`,
    };
  }
}

function listTrackedFiles(cwd = REPO_ROOT): string[] {
  const res = spawnSyncBounded(["git", "ls-files"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `git ls-files failed (exit ${res.exitCode}): ${new TextDecoder().decode(res.stderr).trim()}`,
    );
  }
  return new TextDecoder()
    .decode(res.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function readGitSpec(spec: string, cwd = REPO_ROOT): string {
  const res = spawnSyncBounded(["git", "show", spec], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `git show ${spec} failed (exit ${res.exitCode}): ${new TextDecoder().decode(res.stderr).trim()}`,
    );
  }
  return new TextDecoder().decode(res.stdout);
}

function main(): void {
  const args = Bun.argv.slice(2);
  let tokensGitSpec: string | null = null;
  let json = false;

  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--") continue;
      if (arg === "--tokens-git-spec") {
        const value = args[i + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new Error("--tokens-git-spec requires <ref:path>");
        }
        tokensGitSpec = value;
        i++;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown flag: ${arg}`);
      }
    }

    const codeownersPath = path.resolve(REPO_ROOT, ".github/CODEOWNERS");
    if (!existsSync(codeownersPath)) {
      throw new Error("Missing .github/CODEOWNERS");
    }
    const tokensTomlText =
      tokensGitSpec !== null
        ? readGitSpec(tokensGitSpec)
        : readFileSync(path.resolve(REPO_ROOT, "design/tokens.toml"), "utf8");
    const codeownersText = readFileSync(codeownersPath, "utf8");
    const trackedFiles = listTrackedFiles();

    const result = HotspotSsotPolicy.evaluate({
      tokensTomlText,
      codeownersText,
      trackedFiles,
    });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      console.log(result.message);
    } else {
      console.error(result.message);
    }
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    console.error(
      `[hotspot-ssot] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }
}

if (import.meta.main) {
  main();
}
