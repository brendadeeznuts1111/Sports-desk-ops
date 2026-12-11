import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  BET_PATH_EXACT_FILES,
  BET_PATH_PREFIXES,
  BetPathGuard,
} from "../scripts/check_bet_path_guard.ts";
import { buildModuleGraph } from "../scripts/module-graph.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const GATEWAY_DIR = "lib/partner_gateway";

const EXECUTION_FILES = [
  "lib/kalshi_live_execution.ts",
  "lib/execution_paper.ts",
  "lib/autobet_kalshi.ts",
] as const;

const WRITE_PATTERNS = [
  /\bfetch\s*\(/,
  /Bun\.write\b/,
  /Bun\.spawn\b/,
  /node:fs/,
  /writeFile/,
  /appendFile/,
  /createWriteStream/,
  /\bunlink\b/,
  /\bmkdir\b/,
  /\brmSync\b/,
];

function trackedFiles(): string[] {
  const listed = spawnSyncBounded(["git", "ls-files"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(listed.exitCode).toBe(0);
  return new TextDecoder()
    .decode(listed.stdout)
    .split("\n")
    .filter((file) => file !== "");
}

describe("partner gateway isolation", () => {
  test("the gateway graph reaches no bet-path or execution module", () => {
    const report = buildModuleGraph(join(REPO_ROOT, GATEWAY_DIR), REPO_ROOT);
    const reachable = Object.values(report.nodes).map((node) =>
      node.relativePath.split(sep).join("/"),
    );
    expect(reachable.length).toBeGreaterThan(0);
    expect(reachable.some((file) => file.startsWith(`${GATEWAY_DIR}/`))).toBe(
      true,
    );
    const blocked = reachable.filter(
      (file) =>
        BetPathGuard.isBetPathFile(file) ||
        (EXECUTION_FILES as readonly string[]).includes(file),
    );
    expect(blocked).toEqual([]);
  });

  test("no protected file imports the gateway", () => {
    const protectedFiles = trackedFiles().filter(
      (file) =>
        BetPathGuard.isBetPathFile(file) ||
        (EXECUTION_FILES as readonly string[]).includes(file),
    );
    expect(protectedFiles).toEqual(
      expect.arrayContaining([...BET_PATH_EXACT_FILES, ...EXECUTION_FILES]),
    );
    expect(BET_PATH_PREFIXES.length).toBeGreaterThan(0);
    const importers = protectedFiles.filter((file) =>
      readFileSync(join(REPO_ROOT, file), "utf8").includes("partner_gateway"),
    );
    expect(importers).toEqual([]);
  });

  test("gateway sources do not perform network or filesystem writes", () => {
    const sources = [
      ...new Bun.Glob("*.ts").scanSync({
        cwd: join(REPO_ROOT, GATEWAY_DIR),
        onlyFiles: true,
      }),
    ];
    expect(sources.length).toBeGreaterThan(0);
    for (const name of sources) {
      const text = readFileSync(join(REPO_ROOT, GATEWAY_DIR, name), "utf8");
      expect(text).toContain("Bet-Path-Audit:");
      for (const pattern of WRITE_PATTERNS) {
        expect(text).not.toMatch(pattern);
      }
    }
  });
});
