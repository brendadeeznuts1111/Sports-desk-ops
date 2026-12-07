#!/usr/bin/env bun
/**
 * @file scripts/check_knip_baseline.ts
 * @description Baseline ratchet for `knip` dead-code diagnostics (unused files, exports, types,
 * duplicates, and unused files under `scripts/`).
 *
 * Fails only when any tracked count grows above `config/knip-baseline.json`.
 * Run with `--update` to refresh the baseline after cleaning up dead code.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

export const DEFAULT_KNIP_BASELINE_REL = "config/knip-baseline.json";

export interface KnipIssueEntry {
  readonly file: string;
  readonly files?: readonly unknown[];
  readonly exports?: readonly unknown[];
  readonly types?: readonly unknown[];
  readonly duplicates?: readonly unknown[];
}

export interface KnipJsonReport {
  readonly issues: readonly KnipIssueEntry[];
}

export interface KnipTotals {
  readonly files: number;
  readonly exports: number;
  readonly types: number;
  readonly duplicates: number;
  readonly unusedScripts: number;
}

export interface KnipSummary {
  readonly totals: KnipTotals;
  readonly files: readonly string[];
  readonly exportsByFile: Readonly<Record<string, number>>;
}

export interface KnipBaselineDocument {
  readonly schemaVersion: 1;
  readonly tool: "knip";
  readonly totals: KnipTotals;
  readonly files: readonly string[];
  readonly exportsByFile: Readonly<Record<string, number>>;
}

export interface KnipGrowth {
  readonly metric: keyof KnipTotals;
  readonly baseline: number;
  readonly actual: number;
}

export interface KnipComparison {
  readonly ok: boolean;
  readonly growths: readonly KnipGrowth[];
  readonly shrinks: readonly KnipGrowth[];
  readonly addedUnusedFiles: readonly string[];
  readonly filesWithExportGrowth: readonly {
    readonly file: string;
    readonly baseline: number;
    readonly actual: number;
  }[];
}

const RATCHET_METRICS: readonly (keyof KnipTotals)[] = [
  "files",
  "exports",
  "types",
  "duplicates",
  "unusedScripts",
];

function normalizePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function summarizeKnipReport(report: KnipJsonReport): KnipSummary {
  const unusedFileSet = new Set<string>();
  const exportsByFileMap = new Map<string, number>();
  let exportsTotal = 0;
  let typesTotal = 0;
  let duplicatesTotal = 0;

  for (const issue of report.issues) {
    const file = normalizePath(issue.file);
    if ((issue.files?.length ?? 0) > 0) {
      unusedFileSet.add(file);
    }
    const expCount = issue.exports?.length ?? 0;
    if (expCount > 0) {
      exportsTotal += expCount;
      exportsByFileMap.set(file, (exportsByFileMap.get(file) ?? 0) + expCount);
    }
    typesTotal += issue.types?.length ?? 0;
    duplicatesTotal += issue.duplicates?.length ?? 0;
  }

  const files = [...unusedFileSet].sort();
  const unusedScripts = files.filter((f) => f.startsWith("scripts/")).length;
  const exportsByFile: Record<string, number> = {};
  for (const file of [...exportsByFileMap.keys()].sort()) {
    exportsByFile[file] = exportsByFileMap.get(file)!;
  }

  return {
    totals: {
      files: files.length,
      exports: exportsTotal,
      types: typesTotal,
      duplicates: duplicatesTotal,
      unusedScripts,
    },
    files,
    exportsByFile,
  };
}

export function buildKnipBaseline(summary: KnipSummary): KnipBaselineDocument {
  return {
    schemaVersion: 1,
    tool: "knip",
    totals: { ...summary.totals },
    files: [...summary.files],
    exportsByFile: { ...summary.exportsByFile },
  };
}

export function compareKnipBaseline(
  baseline: KnipBaselineDocument,
  actual: KnipSummary,
): KnipComparison {
  const growths: KnipGrowth[] = [];
  const shrinks: KnipGrowth[] = [];

  for (const metric of RATCHET_METRICS) {
    const baseVal = baseline.totals[metric];
    const actualVal = actual.totals[metric];
    if (actualVal > baseVal) {
      growths.push({ metric, baseline: baseVal, actual: actualVal });
    } else if (actualVal < baseVal) {
      shrinks.push({ metric, baseline: baseVal, actual: actualVal });
    }
  }

  const baselineFileSet = new Set(baseline.files);
  const addedUnusedFiles = actual.files.filter((f) => !baselineFileSet.has(f));

  const filesWithExportGrowth: {
    file: string;
    baseline: number;
    actual: number;
  }[] = [];
  for (const [file, count] of Object.entries(actual.exportsByFile)) {
    const baseCount = baseline.exportsByFile[file] ?? 0;
    if (count > baseCount) {
      filesWithExportGrowth.push({ file, baseline: baseCount, actual: count });
    }
  }

  return {
    ok: growths.length === 0,
    growths,
    shrinks,
    addedUnusedFiles,
    filesWithExportGrowth,
  };
}

function runKnipJson(root: string): KnipJsonReport {
  const knipBin = join(root, "node_modules/knip/bin/knip-bun.js");
  if (!existsSync(knipBin)) {
    console.error(
      `check:dead-code: missing ${knipBin}; run \`bun install\` first.`,
    );
    process.exit(2);
  }
  const result = spawnSyncBounded(
    [process.execPath, knipBin, "--reporter", "json"],
    {
      cwd: root,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    },
  );
  const stdout = new TextDecoder().decode(result.stdout).trim();
  const stderr = new TextDecoder().decode(result.stderr).trim();
  if (!stdout.startsWith("{")) {
    console.error(
      `check:dead-code: knip did not return JSON (exit ${result.exitCode}):\n${stderr || stdout}`,
    );
    process.exit(2);
  }
  return JSON.parse(stdout) as KnipJsonReport;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const baselinePath = join(root, DEFAULT_KNIP_BASELINE_REL);
  const update = Bun.argv.includes("--update");
  const report = runKnipJson(root);
  const summary = summarizeKnipReport(report);

  if (update) {
    const doc = buildKnipBaseline(summary);
    writeFileSync(baselinePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    console.log(
      `Updated ${DEFAULT_KNIP_BASELINE_REL}: files=${doc.totals.files} (scripts=${doc.totals.unusedScripts}), exports=${doc.totals.exports}, types=${doc.totals.types}, duplicates=${doc.totals.duplicates}.`,
    );
    process.exit(0);
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `Missing baseline ${DEFAULT_KNIP_BASELINE_REL}; run \`bun run scripts/check_knip_baseline.ts --update\`.`,
    );
    process.exit(1);
  }

  const baseline = JSON.parse(
    readFileSync(baselinePath, "utf8"),
  ) as KnipBaselineDocument;
  const cmp = compareKnipBaseline(baseline, summary);

  if (!cmp.ok) {
    console.error("check:dead-code (knip) FAILED — dead-code baseline grew:");
    for (const g of cmp.growths) {
      console.error(
        `  + ${g.metric}: ${g.actual} (baseline ${g.baseline}, +${g.actual - g.baseline})`,
      );
    }
    if (cmp.addedUnusedFiles.length > 0) {
      console.error("  Newly unused files:");
      for (const f of cmp.addedUnusedFiles.slice(0, 20)) {
        console.error(`    - ${f}`);
      }
    }
    if (cmp.filesWithExportGrowth.length > 0) {
      console.error("  Files with new unused exports:");
      for (const item of cmp.filesWithExportGrowth.slice(0, 20)) {
        console.error(
          `    - ${item.file}: ${item.actual} (baseline ${item.baseline})`,
        );
      }
    }
    process.exit(1);
  }

  console.log(
    `check:dead-code (knip) OK (files=${summary.totals.files}/${baseline.totals.files}, unusedScripts=${summary.totals.unusedScripts}/${baseline.totals.unusedScripts}, exports=${summary.totals.exports}/${baseline.totals.exports}, types=${summary.totals.types}/${baseline.totals.types}, duplicates=${summary.totals.duplicates}/${baseline.totals.duplicates})`,
  );
  if (cmp.shrinks.length > 0) {
    console.log(
      "  Counts shrank below baseline — run `bun run scripts/check_knip_baseline.ts --update` to tighten.",
    );
  }
}
