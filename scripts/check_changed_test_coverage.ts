#!/usr/bin/env bun
/**
 * @file scripts/check_changed_test_coverage.ts
 * @description Enforces minimum test coverage for PRs that add substantial production code:
 *   1. Ratio gate: when a PR adds >= `--min-prod-lines` (default 200) production lines,
 *      require >= `--min-ratio` (default 0.50) added test-to-production lines and >= 1 test file.
 *   2. New-module gate: every newly added non-trivial production module (>= `--min-module-lines`,
 *      default 40) must be imported or referenced by at least one test file (or transitively by
 *      another changed production module that a test imports).
 *
 * Usage:
 *   bun scripts/check_changed_test_coverage.ts [--base <ref>] [--head <ref>]
 *     [--min-prod-lines <N>] [--min-ratio <R>] [--min-module-lines <N>] [--json]
 *
 * Exit codes: 0 passed, 1 thin/untested production changes, 2 usage/git error.
 */

import path from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

const PROD_PREFIXES: readonly string[] = [
  "bin/",
  "cli/",
  "functions/",
  "lib/",
  "scripts/",
  "services/",
  "src/",
  "workers/",
];

const EXCLUDED_PROD_PREFIXES: readonly string[] = ["lib/gen_tokens/", "tests/"];

const CODE_EXT_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const TEST_FILE_RE =
  /(?:^tests\/|\.(?:test|spec)\.(?:[cm]?ts|tsx|[cm]?js|jsx)$)/;
const GENERATED_OR_TYPES_RE = /(?:\.d\.ts|\.generated\.[cm]?[tj]sx?)$/;
const BARREL_OR_TYPES_BASENAME_RE = /^(?:index|types)\.[cm]?[tj]sx?$/;

export interface DiffNumstatEntry {
  readonly path: string;
  readonly added: number;
  readonly deleted: number;
  readonly status: "A" | "M" | "R" | "D" | "C" | "T" | "U" | "?";
}

export interface CoverageGuardOptions {
  readonly minProdLines: number;
  readonly minRatio: number;
  readonly minModuleLines: number;
}

export interface CoverageGuardResult {
  readonly ok: boolean;
  readonly code: "OK" | "ERR_THIN_TEST_COVERAGE";
  readonly addedProdLines: number;
  readonly addedTestLines: number;
  readonly ratio: number | null;
  readonly touchedProdFiles: readonly DiffNumstatEntry[];
  readonly touchedTestFiles: readonly DiffNumstatEntry[];
  readonly unreferencedNewModules: readonly DiffNumstatEntry[];
  readonly ratioViolated: boolean;
  readonly message: string;
}

function runGit(args: readonly string[], cwd: string): string {
  const res = spawnSyncBounded(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  if (res.exitCode !== 0) {
    const stderr = new TextDecoder().decode(res.stderr).trim();
    throw new Error(
      `git ${args.join(" ")} failed (exit ${res.exitCode}): ${stderr}`,
    );
  }
  return new TextDecoder().decode(res.stdout);
}

export class ChangedTestCoverageGuard {
  static classifyFile(repoRelPath: string): "test" | "prod" | "ignore" {
    const normalized = repoRelPath.replaceAll("\\", "/").replace(/^\.\//, "");
    if (normalized === "") return "ignore";
    if (TEST_FILE_RE.test(normalized)) {
      return CODE_EXT_RE.test(normalized) ? "test" : "ignore";
    }
    if (GENERATED_OR_TYPES_RE.test(normalized)) return "ignore";
    if (
      EXCLUDED_PROD_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    ) {
      return "ignore";
    }
    if (
      PROD_PREFIXES.some((prefix) => normalized.startsWith(prefix)) &&
      CODE_EXT_RE.test(normalized)
    ) {
      return "prod";
    }
    return "ignore";
  }

  static isSubjectToNewModuleCheck(
    entry: DiffNumstatEntry,
    minModuleLines: number,
  ): boolean {
    if (entry.status !== "A" || entry.added < minModuleLines) return false;
    const base = path.posix.basename(entry.path);
    if (BARREL_OR_TYPES_BASENAME_RE.test(base)) return false;
    return ChangedTestCoverageGuard.classifyFile(entry.path) === "prod";
  }

  static parseDiffEntries(
    numstatStdout: string,
    nameStatusStdout: string,
  ): DiffNumstatEntry[] {
    const statusByPath = new Map<string, DiffNumstatEntry["status"]>();
    for (const rawLine of nameStatusStdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "") continue;
      const parts = line.split("\t");
      const rawStatus = parts[0]?.[0] ?? "?";
      const filePath = parts.length >= 3 ? parts[2]! : parts[1];
      if (filePath !== undefined) {
        const status = (
          ["A", "M", "R", "D", "C", "T", "U"].includes(rawStatus)
            ? rawStatus
            : "?"
        ) as DiffNumstatEntry["status"];
        statusByPath.set(filePath, status);
      }
    }

    const entries: DiffNumstatEntry[] = [];
    for (const rawLine of numstatStdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "") continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10);
      const deleted = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10);
      const filePath = parts[2]!;
      entries.push({
        path: filePath,
        added: Number.isFinite(added) ? added : 0,
        deleted: Number.isFinite(deleted) ? deleted : 0,
        status: statusByPath.get(filePath) ?? "M",
      });
    }
    return entries;
  }

  static findUnreferencedNewModules(
    newModules: readonly DiffNumstatEntry[],
    testCorpusText: string,
    changedProdCorpusByPath: ReadonlyMap<string, string>,
  ): DiffNumstatEntry[] {
    if (newModules.length === 0) return [];

    const stemOf = (p: string): string =>
      path.posix.basename(p).replace(CODE_EXT_RE, "");

    const referenced = new Set<string>();
    for (const mod of newModules) {
      const base = path.posix.basename(mod.path);
      const stem = stemOf(mod.path);
      if (
        testCorpusText.includes(mod.path) ||
        testCorpusText.includes(base) ||
        testCorpusText.includes(`/${stem}`) ||
        testCorpusText.includes(`"${stem}"`) ||
        testCorpusText.includes(`'${stem}'`)
      ) {
        referenced.add(mod.path);
      }
    }

    // One-hop / transitive propagation through other changed prod files that ARE covered by tests.
    let changed = true;
    while (changed) {
      changed = false;
      for (const mod of newModules) {
        if (referenced.has(mod.path)) continue;
        const base = path.posix.basename(mod.path);
        const stem = stemOf(mod.path);
        for (const [callerPath, callerText] of changedProdCorpusByPath) {
          if (callerPath === mod.path) continue;
          const callerCovered =
            referenced.has(callerPath) ||
            testCorpusText.includes(path.posix.basename(callerPath)) ||
            testCorpusText.includes(`/${stemOf(callerPath)}`);
          if (!callerCovered) continue;
          if (
            callerText.includes(base) ||
            callerText.includes(`/${stem}`) ||
            callerText.includes(`./${stem}`)
          ) {
            referenced.add(mod.path);
            changed = true;
            break;
          }
        }
      }
    }

    return newModules.filter((mod) => !referenced.has(mod.path));
  }

  static evaluate(input: {
    readonly entries: readonly DiffNumstatEntry[];
    readonly options: CoverageGuardOptions;
    readonly testCorpusText: string;
    readonly changedProdCorpusByPath: ReadonlyMap<string, string>;
  }): CoverageGuardResult {
    const touchedProdFiles: DiffNumstatEntry[] = [];
    const touchedTestFiles: DiffNumstatEntry[] = [];

    for (const entry of input.entries) {
      const kind = ChangedTestCoverageGuard.classifyFile(entry.path);
      if (kind === "prod") touchedProdFiles.push(entry);
      else if (kind === "test") touchedTestFiles.push(entry);
    }

    const addedProdLines = touchedProdFiles.reduce(
      (sum, e) => sum + e.added,
      0,
    );
    const addedTestLines = touchedTestFiles.reduce(
      (sum, e) => sum + e.added,
      0,
    );
    const ratio = addedProdLines > 0 ? addedTestLines / addedProdLines : null;

    const ratioViolated =
      addedProdLines >= input.options.minProdLines &&
      (touchedTestFiles.length === 0 ||
        (ratio !== null && ratio < input.options.minRatio));

    const candidateNewModules = touchedProdFiles.filter((e) =>
      ChangedTestCoverageGuard.isSubjectToNewModuleCheck(
        e,
        input.options.minModuleLines,
      ),
    );
    const unreferencedNewModules =
      ChangedTestCoverageGuard.findUnreferencedNewModules(
        candidateNewModules,
        input.testCorpusText,
        input.changedProdCorpusByPath,
      );

    if (!ratioViolated && unreferencedNewModules.length === 0) {
      const ratioStr = ratio === null ? "n/a" : ratio.toFixed(2);
      return {
        ok: true,
        code: "OK",
        addedProdLines,
        addedTestLines,
        ratio,
        touchedProdFiles,
        touchedTestFiles,
        unreferencedNewModules,
        ratioViolated: false,
        message: `changed-test-coverage OK: +${addedProdLines} prod lines across ${touchedProdFiles.length} file(s), +${addedTestLines} test lines across ${touchedTestFiles.length} file(s) (ratio ${ratioStr}).`,
      };
    }

    const lines: string[] = [
      "ERR_THIN_TEST_COVERAGE: PR adds substantial production code with insufficient test coverage:",
    ];
    if (ratioViolated) {
      const ratioStr = ratio === null ? "0.00" : ratio.toFixed(2);
      lines.push(
        `  - Test-to-prod ratio ${ratioStr} (+${addedTestLines} test / +${addedProdLines} prod lines) is below minimum ${input.options.minRatio.toFixed(2)} for PRs adding >= ${input.options.minProdLines} prod lines.`,
      );
      const topProd = [...touchedProdFiles]
        .sort((a, b) => b.added - a.added)
        .slice(0, 8)
        .map((e) => `      +${e.added} ${e.path}`);
      lines.push("    Largest changed production files:", ...topProd);
    }
    if (unreferencedNewModules.length > 0) {
      lines.push(
        `  - ${unreferencedNewModules.length} newly added production module(s) (>= ${input.options.minModuleLines} lines) are not referenced by any test file:`,
      );
      for (const mod of unreferencedNewModules) {
        lines.push(`      +${mod.added} ${mod.path}`);
      }
    }
    lines.push(
      "Fix: add unit/integration tests covering the new behavior and edge cases in `tests/` or colocated `*.test.ts` files.",
    );

    return {
      ok: false,
      code: "ERR_THIN_TEST_COVERAGE",
      addedProdLines,
      addedTestLines,
      ratio,
      touchedProdFiles,
      touchedTestFiles,
      unreferencedNewModules,
      ratioViolated,
      message: lines.join("\n"),
    };
  }

  static runCheck(options: {
    readonly baseRef: string;
    readonly headRef: string;
    readonly minProdLines: number;
    readonly minRatio: number;
    readonly minModuleLines: number;
    readonly cwd?: string;
  }): CoverageGuardResult {
    const cwd = options.cwd ?? REPO_ROOT;
    const range = `${options.baseRef}...${options.headRef}`;
    const numstat = runGit(["diff", "--numstat", range], cwd);
    const nameStatus = runGit(["diff", "--name-status", range], cwd);
    const entries = ChangedTestCoverageGuard.parseDiffEntries(
      numstat,
      nameStatus,
    );

    const touchedTestPaths = entries
      .filter(
        (e) =>
          ChangedTestCoverageGuard.classifyFile(e.path) === "test" &&
          e.status !== "D",
      )
      .map((e) => e.path);

    const candidateNewModules = entries.filter((e) =>
      ChangedTestCoverageGuard.isSubjectToNewModuleCheck(
        e,
        options.minModuleLines,
      ),
    );

    let testCorpusText = "";
    const changedProdCorpusByPath = new Map<string, string>();

    if (candidateNewModules.length > 0) {
      const allTestFilesAtHead = runGit(
        ["ls-tree", "-r", "--name-only", options.headRef],
        cwd,
      )
        .split(/\r?\n/)
        .filter(
          (p) =>
            p !== "" && ChangedTestCoverageGuard.classifyFile(p) === "test",
        );

      const testSet = new Set<string>([
        ...touchedTestPaths,
        ...allTestFilesAtHead,
      ]);
      const batchInput = [...testSet]
        .map((testPath) => `${options.headRef}:${testPath}`)
        .join("\n");
      if (batchInput !== "") {
        const batchRes = spawnSyncBounded(["git", "cat-file", "--batch"], {
          cwd,
          stdin: new TextEncoder().encode(`${batchInput}\n`),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 30_000,
        });
        if (batchRes.exitCode === 0) {
          testCorpusText = new TextDecoder().decode(batchRes.stdout);
        }
      }

      for (const entry of entries) {
        if (
          ChangedTestCoverageGuard.classifyFile(entry.path) === "prod" &&
          entry.status !== "D"
        ) {
          const res = spawnSyncBounded(
            ["git", "show", `${options.headRef}:${entry.path}`],
            { cwd, stdout: "pipe", stderr: "pipe", timeout: 10_000 },
          );
          if (res.exitCode === 0) {
            changedProdCorpusByPath.set(
              entry.path,
              new TextDecoder().decode(res.stdout),
            );
          }
        }
      }
    }

    return ChangedTestCoverageGuard.evaluate({
      entries,
      options: {
        minProdLines: options.minProdLines,
        minRatio: options.minRatio,
        minModuleLines: options.minModuleLines,
      },
      testCorpusText,
      changedProdCorpusByPath,
    });
  }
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
  let minProdLines = 200;
  let minRatio = 0.5;
  let minModuleLines = 40;
  let json = false;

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
      } else if (arg === "--min-prod-lines") {
        minProdLines = Number.parseInt(nextArg(args, i, arg), 10);
        if (!Number.isFinite(minProdLines) || minProdLines < 1) {
          throw new Error("--min-prod-lines must be a positive integer");
        }
        i++;
      } else if (arg === "--min-ratio") {
        minRatio = Number.parseFloat(nextArg(args, i, arg));
        if (!Number.isFinite(minRatio) || minRatio < 0) {
          throw new Error("--min-ratio must be a non-negative number");
        }
        i++;
      } else if (arg === "--min-module-lines") {
        minModuleLines = Number.parseInt(nextArg(args, i, arg), 10);
        if (!Number.isFinite(minModuleLines) || minModuleLines < 1) {
          throw new Error("--min-module-lines must be a positive integer");
        }
        i++;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown flag: ${arg}`);
      }
    }

    const result = ChangedTestCoverageGuard.runCheck({
      baseRef,
      headRef,
      minProdLines,
      minRatio,
      minModuleLines,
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
      `[changed-test-coverage] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }
}

if (import.meta.main) {
  main();
}
