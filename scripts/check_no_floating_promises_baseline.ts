#!/usr/bin/env bun
/**
 * @file scripts/check_no_floating_promises_baseline.ts
 * @description Per-file baseline ratchet for `typescript/no-floating-promises`.
 *
 * Fails when any file exceeds its recorded baseline count (or a new file introduces
 * floating promises). Passing `--update` rewrites `config/no-floating-promises-baseline.json`.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { resolveNativeBunLintBin } from "./lint_native.ts";

export const DEFAULT_BASELINE_REL = "config/no-floating-promises-baseline.json";

export interface NoFloatingPromisesBaseline {
  readonly schemaVersion: 1;
  readonly rule: "typescript/no-floating-promises";
  readonly total: number;
  readonly nonTestTotal: number;
  readonly skippedBetAdjacent: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
}

export interface RatchetGrowth {
  readonly file: string;
  readonly baseline: number;
  readonly actual: number;
}

export interface RatchetShrink {
  readonly file: string;
  readonly baseline: number;
  readonly actual: number;
}

export interface RatchetComparison {
  readonly ok: boolean;
  readonly baselineTotal: number;
  readonly actualTotal: number;
  readonly growths: readonly RatchetGrowth[];
  readonly shrinks: readonly RatchetShrink[];
}

const DIAGNOSTIC_RE =
  /^(.+?):\d+:\d+:\s+(?:error|warning)\s+typescript\(no-floating-promises\):/;

export function isTestLikePath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return (
    normalized.startsWith("tests/") ||
    normalized.includes(".test.") ||
    normalized.includes(".spec.")
  );
}

export function parseNoFloatingPromisesOutput(
  output: string,
): Record<string, number> {
  const counts = new Map<string, number>();
  for (const rawLine of output.split(/\r?\n/)) {
    const match = DIAGNOSTIC_RE.exec(rawLine.trim());
    if (!match) continue;
    const rel = match[1]!.replaceAll("\\", "/").replace(/^\.\//, "");
    counts.set(rel, (counts.get(rel) ?? 0) + 1);
  }
  const sorted: Record<string, number> = {};
  for (const key of [...counts.keys()].sort()) {
    sorted[key] = counts.get(key)!;
  }
  return sorted;
}

export function buildBaselineDocument(
  counts: Readonly<Record<string, number>>,
  skippedBetAdjacent: readonly string[] = [
    "scripts/dev_dashboard.ts:2019",
    "services/blob_and_live_bets_server.ts:947",
  ],
): NoFloatingPromisesBaseline {
  const sortedCounts: Record<string, number> = {};
  let total = 0;
  let nonTestTotal = 0;
  for (const key of Object.keys(counts).sort()) {
    const count = counts[key]!;
    if (count <= 0) continue;
    sortedCounts[key] = count;
    total += count;
    if (!isTestLikePath(key)) nonTestTotal += count;
  }
  return {
    schemaVersion: 1,
    rule: "typescript/no-floating-promises",
    total,
    nonTestTotal,
    skippedBetAdjacent: [...skippedBetAdjacent],
    counts: sortedCounts,
  };
}

export function compareNoFloatingPromisesBaseline(
  baseline: NoFloatingPromisesBaseline,
  actualCounts: Readonly<Record<string, number>>,
): RatchetComparison {
  const files = new Set([
    ...Object.keys(baseline.counts),
    ...Object.keys(actualCounts),
  ]);
  const growths: RatchetGrowth[] = [];
  const shrinks: RatchetShrink[] = [];
  let actualTotal = 0;

  for (const file of [...files].sort()) {
    const base = baseline.counts[file] ?? 0;
    const actual = actualCounts[file] ?? 0;
    actualTotal += actual;
    if (actual > base) {
      growths.push({ file, baseline: base, actual });
    } else if (actual < base) {
      shrinks.push({ file, baseline: base, actual });
    }
  }

  return {
    ok: growths.length === 0 && actualTotal <= baseline.total,
    baselineTotal: baseline.total,
    actualTotal,
    growths,
    shrinks,
  };
}

function collectCurrentCounts(root: string): Record<string, number> {
  const bin = resolveNativeBunLintBin();
  if (bin === null) {
    console.error(
      `check:no-floating-promises-baseline unavailable on Bun ${Bun.version} (requires native bun lint binary or BUN_LINT_BIN).`,
    );
    process.exit(2);
  }
  const result = spawnSyncBounded(
    [
      bin,
      "lint",
      "--no-script",
      "--type-aware",
      "-c",
      "config/oxlintrc.type-aware.json",
      "--ignore-pattern",
      "packages/nsh-desk/**",
      "--rule",
      "typescript/no-floating-promises: error",
    ],
    {
      cwd: root,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    },
  );
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  const combined = `${stdout}\n${stderr}`;
  if (combined.includes("typescript(tsconfig-error)")) {
    console.error(combined.trim());
    process.exit(2);
  }
  return parseNoFloatingPromisesOutput(combined);
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const baselinePath = join(root, DEFAULT_BASELINE_REL);
  const update = Bun.argv.includes("--update");
  const actualCounts = collectCurrentCounts(root);

  if (update) {
    const existingSkipped = existsSync(baselinePath)
      ? (
          JSON.parse(
            readFileSync(baselinePath, "utf8"),
          ) as Partial<NoFloatingPromisesBaseline>
        ).skippedBetAdjacent
      : undefined;
    const doc = buildBaselineDocument(actualCounts, existingSkipped);
    writeFileSync(baselinePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    console.log(
      `Updated ${DEFAULT_BASELINE_REL}: ${doc.total} total (${doc.nonTestTotal} non-test) across ${Object.keys(doc.counts).length} file(s).`,
    );
    process.exit(0);
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `Missing baseline ${DEFAULT_BASELINE_REL}; run \`bun run check:no-floating-promises-baseline -- --update\`.`,
    );
    process.exit(1);
  }

  const baseline = JSON.parse(
    readFileSync(baselinePath, "utf8"),
  ) as NoFloatingPromisesBaseline;
  const cmp = compareNoFloatingPromisesBaseline(baseline, actualCounts);

  if (!cmp.ok) {
    console.error(
      `check:no-floating-promises-baseline FAILED (${cmp.actualTotal} vs baseline ${cmp.baselineTotal}):`,
    );
    for (const g of cmp.growths) {
      console.error(
        `  + ${g.file}: ${g.actual} (baseline ${g.baseline}, +${g.actual - g.baseline})`,
      );
    }
    console.error(
      "Fix the new floating promises (await, .catch(), or explicit `void`) rather than raising the baseline.",
    );
    process.exit(1);
  }

  console.log(
    `check:no-floating-promises-baseline OK (${cmp.actualTotal}/${cmp.baselineTotal} across ${Object.keys(actualCounts).length} file(s))`,
  );
  if (cmp.shrinks.length > 0) {
    console.log(
      `  ${cmp.shrinks.length} file(s) shrank below baseline — run \`bun run scripts/check_no_floating_promises_baseline.ts --update\` to tighten.`,
    );
  }
}
