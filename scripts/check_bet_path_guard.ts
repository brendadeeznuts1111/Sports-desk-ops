#!/usr/bin/env bun
/**
 * @file scripts/check_bet_path_guard.ts
 * @description Fails CI when a pull request modifies bet-path files without either the
 * `bet-path` PR label or an explicit `Bet-Path-Audit: <reason>` line in the PR body.
 *
 * Usage:
 *   bun scripts/check_bet_path_guard.ts [--base <ref>] [--head <ref>] [--label <name>]
 *     [--labels-json <json>] [--pr-body-file <path>] [--json]
 *
 * Exit codes: 0 passed, 1 bet-path touched without approval, 2 usage/git error.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

export const BET_PATH_EXACT_FILES: readonly string[] = [
  "cli/watchlist_autobet_cli.ts",
  "config/watchlist-autobet.json",
  "lib/autobet_kalshi.ts",
  "lib/bet_flags.ts",
  "lib/layoff_risk_engine.ts",
  "lib/live_bets.ts",
  "lib/watchlist_autobet.ts",
  "services/blob_and_live_bets_server.ts",
  "services/live_bets_typed_server.ts",
  "src/contracts/live_bets.v2.ts",
];

export const BET_PATH_PREFIXES: readonly string[] = [
  "dsh-plugin-watchlist-autobet/",
  "src/live_bets/",
];

const BET_PATH_EXACT_SET: ReadonlySet<string> = new Set(BET_PATH_EXACT_FILES);
const BET_PATH_AUDIT_RE = /^\s*(?:[-*]\s*)?bet-path-audit:\s*(.+?)\s*$/im;
const PLACEHOLDER_REASON_RE = /^(?:n\/a|none|todo|tbd|wip|ok|yes|-+)$/i;

export interface BetPathApproval {
  readonly approved: boolean;
  readonly via: "label" | "marker" | null;
  readonly reason: string | null;
}

export interface BetPathGuardResult {
  readonly ok: boolean;
  readonly code: "OK" | "ERR_BET_PATH_UNAPPROVED";
  readonly touchedBetPathFiles: readonly string[];
  readonly approval: BetPathApproval;
  readonly message: string;
}

export class BetPathGuard {
  static isBetPathFile(repoRelPath: string): boolean {
    const normalized = repoRelPath.replaceAll("\\", "/").replace(/^\.\//, "");
    if (BET_PATH_EXACT_SET.has(normalized)) return true;
    return BET_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix));
  }

  static findTouchedBetPathFiles(changedFiles: readonly string[]): string[] {
    const unique = new Set<string>();
    for (const file of changedFiles) {
      const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
      if (normalized !== "" && BetPathGuard.isBetPathFile(normalized)) {
        unique.add(normalized);
      }
    }
    return [...unique].sort();
  }

  static checkApproval(
    labels: readonly string[],
    prBody: string,
  ): BetPathApproval {
    const hasLabel = labels.some(
      (label) => label.trim().toLowerCase() === "bet-path",
    );
    if (hasLabel) {
      return { approved: true, via: "label", reason: "bet-path" };
    }
    const match = BET_PATH_AUDIT_RE.exec(prBody);
    if (match !== null) {
      const reason = match[1]?.trim() ?? "";
      if (reason.length >= 8 && !PLACEHOLDER_REASON_RE.test(reason)) {
        return { approved: true, via: "marker", reason };
      }
    }
    return { approved: false, via: null, reason: null };
  }

  static evaluate(
    changedFiles: readonly string[],
    labels: readonly string[],
    prBody: string,
  ): BetPathGuardResult {
    const touchedBetPathFiles =
      BetPathGuard.findTouchedBetPathFiles(changedFiles);
    const approval = BetPathGuard.checkApproval(labels, prBody);

    if (touchedBetPathFiles.length === 0) {
      return {
        ok: true,
        code: "OK",
        touchedBetPathFiles,
        approval,
        message: "bet-path-guard OK: no bet-path files modified.",
      };
    }

    if (approval.approved) {
      return {
        ok: true,
        code: "OK",
        touchedBetPathFiles,
        approval,
        message: `bet-path-guard OK: ${touchedBetPathFiles.length} bet-path file(s) explicitly approved via ${approval.via} (${touchedBetPathFiles.join(", ")}).`,
      };
    }

    const fileList = touchedBetPathFiles.map((f) => `  - ${f}`).join("\n");
    return {
      ok: false,
      code: "ERR_BET_PATH_UNAPPROVED",
      touchedBetPathFiles,
      approval,
      message: [
        `ERR_BET_PATH_UNAPPROVED: PR modifies ${touchedBetPathFiles.length} bet-path file(s) without explicit bet-path sign-off:`,
        fileList,
        "Fix: either revert the bet-path edit from this PR, or apply the `bet-path` PR label, or add a `Bet-Path-Audit: <why this bet-path change is safe and intended>` line (>= 8 chars) to the PR body.",
      ].join("\n"),
    };
  }

  static listChangedFiles(
    baseRef: string,
    headRef: string,
    cwd = REPO_ROOT,
  ): string[] {
    const res = spawnSyncBounded(
      ["git", "diff", "--name-only", `${baseRef}...${headRef}`],
      { cwd, stdout: "pipe", stderr: "pipe", timeout: 15_000 },
    );
    if (res.exitCode !== 0) {
      const stderr = new TextDecoder().decode(res.stderr).trim();
      throw new Error(
        `git diff --name-only ${baseRef}...${headRef} failed (exit ${res.exitCode}): ${stderr}`,
      );
    }
    return new TextDecoder()
      .decode(res.stdout)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
  }
}

function parseLabelsJson(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  const parsed: unknown = JSON.parse(trimmed);
  if (!Array.isArray(parsed)) {
    throw new Error(
      "--labels-json / PR_LABELS_JSON must be a JSON string array",
    );
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function nextArg(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function main(): void {
  const args = Bun.argv.slice(2);
  let baseRef = `origin/${Bun.env.CI_BASE_BRANCH?.trim() || "main"}`;
  let headRef = "HEAD";
  let json = false;
  const labels: string[] = [];
  let labelsJson = Bun.env.PR_LABELS_JSON ?? "";
  let prBody = Bun.env.PR_BODY ?? "";

  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--") continue;
      if (arg === "--base") {
        baseRef = nextArg(args, i, arg);
        i++;
      } else if (arg === "--head") {
        headRef = nextArg(args, i, arg);
        i++;
      } else if (arg === "--label") {
        labels.push(nextArg(args, i, arg));
        i++;
      } else if (arg === "--labels-json") {
        labelsJson = nextArg(args, i, arg);
        i++;
      } else if (arg === "--pr-body-file") {
        prBody = readFileSync(nextArg(args, i, arg), "utf8");
        i++;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown flag: ${arg}`);
      }
    }

    const allLabels = [...labels, ...parseLabelsJson(labelsJson)];
    const changed = BetPathGuard.listChangedFiles(baseRef, headRef);
    const result = BetPathGuard.evaluate(changed, allLabels, prBody);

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
      `[bet-path-guard] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }
}

if (import.meta.main) {
  main();
}
