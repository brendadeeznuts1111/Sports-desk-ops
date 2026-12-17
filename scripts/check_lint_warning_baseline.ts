/**
 * @file scripts/check_lint_warning_baseline.ts
 * @description Snapshot gate for the pre-existing `lint:check` findings.
 *
 * `lint:check` is red because the repo carries legacy warnings/errors. This wrapper runs the
 * same native type-aware linter with JSON output, groups findings by file + rule + severity +
 * message + count, and compares against config/known-lint-warnings.json. It exits 0 only on an
 * exact baseline match, 1 when a new finding appears or a known finding disappears (stale).
 * `--update` rewrites the snapshot from a fresh report.
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const ROOT = resolve(import.meta.dir, "..");
const LINT_SCRIPT = join(ROOT, "scripts/lint_native.ts");

export type LintBaselineVariant = "type-aware" | "standard";

const VARIANTS = {
  "type-aware": {
    label: "lint:check",
    args: [
      "--type-aware",
      "-c",
      "config/oxlintrc.type-aware.json",
      "--ignore-pattern",
      "packages/nsh-desk/**",
      "--suppressions-location",
      "config/lint-suppressions.json",
    ],
    baselineFile: "config/known-lint-warnings.json",
  },
  standard: {
    label: "lint:native",
    args: [],
    baselineFile: "config/known-lint-warnings-native.json",
  },
} as const satisfies Record<
  LintBaselineVariant,
  {
    readonly label: string;
    readonly args: readonly string[];
    readonly baselineFile: string;
  }
>;

export interface LintDiagnostic {
  readonly filename?: unknown;
  readonly code?: unknown;
  readonly severity?: unknown;
  readonly message?: unknown;
}

export interface BaselineDiagnostic {
  readonly file: string;
  readonly code: string;
  readonly severity: string;
  readonly message: string;
  readonly count: number;
}

export interface LintWarningBaseline {
  readonly schemaVersion: 1;
  readonly gate: string;
  readonly command: string;
  readonly diagnostics: readonly BaselineDiagnostic[];
}

export interface LintBaselineDiff {
  readonly ok: boolean;
  readonly actualCount: number;
  readonly expectedCount: number;
  readonly newFindings: readonly BaselineDiagnostic[];
  readonly staleFindings: readonly BaselineDiagnostic[];
}

function diagnosticText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function diagnosticKey(diagnostic: BaselineDiagnostic): string {
  return JSON.stringify([
    diagnostic.file,
    diagnostic.code,
    diagnostic.severity,
    diagnostic.message,
  ]);
}

/** Build a deterministic, line-independent snapshot from linter diagnostics. */
export function buildLintWarningBaseline(
  diagnostics: readonly LintDiagnostic[],
): LintWarningBaseline {
  const byKey = new Map<string, BaselineDiagnostic>();
  for (const diagnostic of diagnostics) {
    const entry: BaselineDiagnostic = {
      file: diagnosticText(diagnostic.filename),
      code: diagnosticText(diagnostic.code),
      severity: diagnosticText(diagnostic.severity),
      message: diagnosticText(diagnostic.message),
      count: 1,
    };
    const key = diagnosticKey(entry);
    const prior = byKey.get(key);
    if (prior !== undefined) {
      byKey.set(key, { ...prior, count: prior.count + 1 });
    } else {
      byKey.set(key, entry);
    }
  }
  return {
    schemaVersion: 1,
    gate: "lint:check",
    command:
      "bun run scripts/lint_native.ts --type-aware --deny-warnings -f json",
    diagnostics: [...byKey.values()].sort((a, b) =>
      diagnosticKey(a).localeCompare(diagnosticKey(b)),
    ),
  };
}

/** Compare current findings to the snapshot; any new or stale entry breaks the gate. */
export function compareLintWarningBaseline(
  actual: LintWarningBaseline,
  expected: LintWarningBaseline,
): LintBaselineDiff {
  const actualMap = new Map(
    actual.diagnostics.map((entry) => [diagnosticKey(entry), entry]),
  );
  const expectedMap = new Map(
    expected.diagnostics.map((entry) => [diagnosticKey(entry), entry]),
  );
  const newFindings: BaselineDiagnostic[] = [];
  const staleFindings: BaselineDiagnostic[] = [];
  for (const key of new Set([...actualMap.keys(), ...expectedMap.keys()])) {
    const now = actualMap.get(key);
    const before = expectedMap.get(key);
    const actualCount = now?.count ?? 0;
    const expectedCount = before?.count ?? 0;
    if (actualCount > expectedCount) {
      newFindings.push({
        ...(now ?? before)!,
        count: actualCount - expectedCount,
      });
    } else if (actualCount < expectedCount) {
      staleFindings.push({
        ...(before ?? now)!,
        count: expectedCount - actualCount,
      });
    }
  }
  const sortEntry = (a: BaselineDiagnostic, b: BaselineDiagnostic) =>
    diagnosticKey(a).localeCompare(diagnosticKey(b));
  newFindings.sort(sortEntry);
  staleFindings.sort(sortEntry);
  return {
    ok: newFindings.length === 0 && staleFindings.length === 0,
    actualCount: actual.diagnostics.reduce(
      (sum, entry) => sum + entry.count,
      0,
    ),
    expectedCount: expected.diagnostics.reduce(
      (sum, entry) => sum + entry.count,
      0,
    ),
    newFindings,
    staleFindings,
  };
}

interface LintReport {
  readonly diagnostics?: readonly LintDiagnostic[];
}

function runLintReport(variant: LintBaselineVariant): LintReport {
  const dir = mkdtempSync(join(tmpdir(), "sportsdesk-lint-baseline-"));
  const reportPath = join(dir, "lint-report.json");
  try {
    const result = spawnSyncBounded(
      [
        process.execPath,
        LINT_SCRIPT,
        ...VARIANTS[variant].args,
        "--deny-warnings",
        "-f",
        "json",
        "-o",
        reportPath,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: 180_000 },
    );
    if (!existsSync(reportPath)) {
      throw new Error(
        `lint:baseline: linter produced no JSON report (exit ${result.exitCode}, signal ${result.signalCode}); stderr: ${result.stderr.toString().slice(0, 2_000)}`,
      );
    }
    return JSON.parse(readFileSync(reportPath, "utf8")) as LintReport;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function printEntry(prefix: string, entry: BaselineDiagnostic): void {
  console.log(
    `${prefix} ${entry.file} [${entry.code}] ${entry.severity} x${entry.count}: ${entry.message}`,
  );
}

function main(): void {
  const args = Bun.argv.slice(2);
  if (args.includes("--help")) {
    console.log(
      "Usage: bun run lint:check:baseline [--variant=type-aware|standard] [--update]",
    );
    console.log("  --variant=type-aware  default; same report as lint:check");
    console.log(
      "  --variant=standard    same report as CI lint:native (non-type-aware)",
    );
    console.log(
      "  --update              rewrite the variant snapshot from a fresh report",
    );
    return;
  }
  const variantArg = args.find((arg) => arg.startsWith("--variant="));
  const variantValue = variantArg?.slice("--variant=".length) ?? "type-aware";
  if (variantValue !== "type-aware" && variantValue !== "standard") {
    throw new Error(
      `lint baseline: unknown --variant value ${JSON.stringify(variantValue)}`,
    );
  }
  const variant: LintBaselineVariant = variantValue;
  const config = VARIANTS[variant];
  const baselinePath = join(ROOT, config.baselineFile);
  const update = args.includes("--update");
  const report = runLintReport(variant);
  const base = buildLintWarningBaseline(report.diagnostics ?? []);
  const actual = {
    ...base,
    gate: config.label,
    command:
      `bun run scripts/lint_native.ts ${config.args.join(" ")} --deny-warnings -f json`.replace(
        "  ",
        " ",
      ),
  };
  if (update) {
    writeFileSync(baselinePath, `${JSON.stringify(actual, null, 2)}\n`);
    console.log(
      `${config.label}:baseline: wrote ${actual.diagnostics.length} grouped findings (${actual.diagnostics.reduce((sum, entry) => sum + entry.count, 0)} diagnostics) to ${config.baselineFile}`,
    );
    return;
  }
  let expected: LintWarningBaseline;
  try {
    expected = JSON.parse(
      readFileSync(baselinePath, "utf8"),
    ) as LintWarningBaseline;
  } catch (error) {
    throw new Error(
      `${config.label}:baseline: cannot read ${config.baselineFile}: ${String(error)}`,
      { cause: error },
    );
  }
  const diff = compareLintWarningBaseline(actual, expected);
  if (diff.ok) {
    console.log(
      `${config.label}:baseline: matches ${diff.actualCount} known diagnostics (${actual.diagnostics.length} grouped entries); no new or stale findings`,
    );
    return;
  }
  for (const entry of diff.newFindings) printEntry("NEW", entry);
  for (const entry of diff.staleFindings) printEntry("STALE", entry);
  console.error(
    `${config.label}:baseline: baseline mismatch — new=${diff.newFindings.reduce((sum, entry) => sum + entry.count, 0)} stale=${diff.staleFindings.reduce((sum, entry) => sum + entry.count, 0)}. Run bun run ${config.label}:baseline:update to accept intentional baseline changes.`,
  );
  process.exitCode = 1;
}

if (import.meta.main) main();
