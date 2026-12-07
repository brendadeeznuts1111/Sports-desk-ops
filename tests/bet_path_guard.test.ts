/**
 * @file tests/bet_path_guard.test.ts
 * @description Unit and contract tests for `scripts/check_bet_path_guard.ts`.
 */

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import {
  BET_PATH_EXACT_FILES,
  BET_PATH_PREFIXES,
  BetPathGuard,
} from "../scripts/check_bet_path_guard.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

describe("BetPathGuard", () => {
  test("every exact bet-path entry and prefix matches real tracked files", () => {
    const res = spawnSyncBounded(["git", "ls-files"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    expect(res.exitCode).toBe(0);
    const tracked = new TextDecoder()
      .decode(res.stdout)
      .split(/\r?\n/)
      .filter((line) => line !== "");

    for (const file of BET_PATH_EXACT_FILES) {
      expect(existsSync(path.resolve(REPO_ROOT, file))).toBe(true);
      expect(BetPathGuard.isBetPathFile(file)).toBe(true);
    }
    for (const prefix of BET_PATH_PREFIXES) {
      expect(tracked.some((f) => f.startsWith(prefix))).toBe(true);
    }
    expect(BetPathGuard.isBetPathFile("lib/deployment_lab/evaluator.ts")).toBe(
      false,
    );
  });

  test("fails closed when a PR touches lib/live_bets.ts without label or audit marker", () => {
    const result = BetPathGuard.evaluate(
      ["lib/deployment_lab/evaluator.ts", "lib/live_bets.ts"],
      [],
      "## Summary\nAdds shadow proof parity.",
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe("ERR_BET_PATH_UNAPPROVED");
    expect(result.touchedBetPathFiles).toEqual(["lib/live_bets.ts"]);
    expect(result.message).toContain("lib/live_bets.ts");
    expect(result.message).toContain("bet-path");
    expect(result.message).toContain("Bet-Path-Audit:");
  });

  test("rejects placeholder or empty Bet-Path-Audit markers", () => {
    for (const body of [
      "Bet-Path-Audit:",
      "Bet-Path-Audit: todo",
      "Bet-Path-Audit: n/a",
      "Bet-Path-Audit: short",
    ]) {
      const approval = BetPathGuard.checkApproval([], body);
      expect(approval.approved).toBe(false);
    }
  });

  test("approves bet-path edits via bet-path label or substantive Bet-Path-Audit line", () => {
    const byLabel = BetPathGuard.evaluate(
      ["src/live_bets/resolve.ts"],
      ["Bet-Path"],
      "",
    );
    expect(byLabel.ok).toBe(true);
    expect(byLabel.approval.via).toBe("label");

    const byMarker = BetPathGuard.evaluate(
      ["lib/live_bets.ts", "dsh-plugin-watchlist-autobet/index.js"],
      [],
      "- Bet-Path-Audit: adds read-only telemetry field with zero betting logic changes",
    );
    expect(byMarker.ok).toBe(true);
    expect(byMarker.approval.via).toBe("marker");
    expect(byMarker.touchedBetPathFiles).toEqual([
      "dsh-plugin-watchlist-autobet/index.js",
      "lib/live_bets.ts",
    ]);
  });

  test("passes PRs that do not touch any bet-path file", () => {
    const result = BetPathGuard.evaluate(
      ["lib/deployment_lab/probe_proof.ts", "tests/deployment_lab.test.ts"],
      [],
      "",
    );
    expect(result.ok).toBe(true);
    expect(result.touchedBetPathFiles).toEqual([]);
  });

  test("CLI passes against HEAD..HEAD with --json", () => {
    const res = spawnSyncBounded(
      [
        process.execPath,
        "scripts/check_bet_path_guard.ts",
        "--base",
        "HEAD",
        "--head",
        "HEAD",
        "--json",
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe", timeout: 15_000 },
    );
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(new TextDecoder().decode(res.stdout)) as {
      ok: boolean;
      code: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.code).toBe("OK");
  });
});
