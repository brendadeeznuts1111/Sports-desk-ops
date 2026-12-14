#!/usr/bin/env bun
/**
 * Fail-on-growth baseline ratchets for two code-hygiene smells in non-test production source:
 *   1. `as unknown as` double type assertions (`config/unknown-cast-baseline.json`)
 *   2. Hardcoded loopback host/IP literals outside `lib/loopback.ts` (`config/loopback-literals-baseline.json`)
 *
 * Usage:
 *   bun scripts/check_code_hygiene_baselines.ts           # check (default, fails on growth)
 *   bun scripts/check_code_hygiene_baselines.ts --update  # regenerate committed baselines
 *
 * This CLI is the only repo-wide scan. Tests pass fixture source to the
 * `scan*` functions. A test that calls `scanRepoHygieneMetrics` or
 * `scanRepoHandwrittenVenueUnions` is a second copy of this gate
 * (`ERR_HYGIENE_DOUBLE_SCAN`).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as ts from "typescript";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

export const REPO_ROOT = path.resolve(import.meta.dir, "..");
export const UNKNOWN_CAST_BASELINE_PATH = path.resolve(
  REPO_ROOT,
  "config/unknown-cast-baseline.json",
);
export const LOOPBACK_LITERALS_BASELINE_PATH = path.resolve(
  REPO_ROOT,
  "config/loopback-literals-baseline.json",
);
export const RAW_STRING_ID_FIELDS_BASELINE_PATH = path.resolve(
  REPO_ROOT,
  "config/raw-string-id-fields-baseline.json",
);
export const HANDWRITTEN_VENUE_UNIONS_BASELINE_PATH = path.resolve(
  REPO_ROOT,
  "config/handwritten-venue-unions-baseline.json",
);

const PRODUCTION_PREFIXES = [
  "lib/",
  "src/",
  "cli/",
  "bin/",
  "scripts/",
  "services/",
  "workers/",
  "packages/",
] as const;

const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const TEST_FILE_RE =
  /(?:^|\/)(?:tests|test|__tests__|fixtures)\/|\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|mjs|cjs)$|\.d\.ts$/;

/** Matches hardcoded loopback hosts/IPs inside string or template literals. */
const LOOPBACK_LITERAL_RE =
  /(?:^|[^a-zA-Z0-9._-])(?:127\.0\.0\.1|localhost|\[::1\]|::ffff:127\.0\.0\.1|0:0:0:0:0:0:0:1)(?:$|[^a-zA-Z0-9._-])|(?<![:\w])::1(?![:\w])/;

/** Files excluded from the hardcoded-literal ratchet (the loopback SSOT and this scanner). */
export const LOOPBACK_SSOT_FILES: ReadonlySet<string> = new Set([
  "lib/loopback.ts",
  "scripts/check_code_hygiene_baselines.ts",
]);

/** Matches camelCase `*Id` property signatures typed as raw `string`. */
const RAW_STRING_ID_NAME_RE = /^[a-z][a-zA-Z0-9]*Id$/;

/** Canonical venue IDs declared in `lib/domain_venue_registry.ts`. */
const CANONICAL_VENUE_IDS: ReadonlySet<string> = new Set([
  "f402",
  "gslive_partner118",
  "polymarket",
  "kalshi",
  "desk",
  "lakehouse",
]);

/** Files allowed to declare canonical venue string unions (the venue registry SSOT itself). */
export const VENUE_UNION_SSOT_FILES: ReadonlySet<string> = new Set([
  "lib/domain_venue_registry.ts",
  "scripts/check_code_hygiene_baselines.ts",
]);

export interface RatchetBaseline {
  readonly schemaVersion: 1;
  readonly metric:
    | "as-unknown-as"
    | "hardcoded-loopback-literals"
    | "raw-string-id-fields"
    | "handwritten-venue-unions";
  readonly total: number;
  readonly files: Readonly<Record<string, number>>;
}

export interface RatchetDiff {
  readonly ok: boolean;
  readonly baselineTotal: number;
  readonly actualTotal: number;
  readonly regressions: readonly string[];
  readonly improvements: readonly string[];
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function scriptKindFor(fileName: string): ts.ScriptKind {
  if (fileName.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (fileName.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Count `expr as unknown as T` double casts in a single TS/TSX file via AST. */
export function scanUnknownCasts(sourceText: string, fileName: string): number {
  if (!sourceText.includes("unknown")) return 0;
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.ESNext,
    true,
    scriptKindFor(fileName),
  );
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isAsExpression(node)) {
      const inner = unwrapParens(node.expression);
      if (
        ts.isAsExpression(inner) &&
        inner.type.kind === ts.SyntaxKind.UnknownKeyword
      ) {
        count++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

/** Count string/template literals containing hardcoded loopback addresses in one file via AST. */
export function scanHardcodedLoopbackLiterals(
  sourceText: string,
  fileName: string,
): number {
  if (LOOPBACK_SSOT_FILES.has(fileName)) return 0;
  if (
    !sourceText.includes("127.0.0.1") &&
    !sourceText.includes("localhost") &&
    !sourceText.includes("::1") &&
    !sourceText.includes("0:0:0:0:0:0:0:1")
  ) {
    return 0;
  }
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.ESNext,
    true,
    scriptKindFor(fileName),
  );
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (LOOPBACK_LITERAL_RE.test(node.text)) {
        count++;
      }
    } else if (
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      if (LOOPBACK_LITERAL_RE.test(node.text)) {
        count++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

/** Count interface/type `*Id: string` fields (camelCase ending in `Id` typed as raw `string`). */
export function scanRawStringIdFields(
  sourceText: string,
  fileName: string,
): number {
  if (!sourceText.includes("Id") || !sourceText.includes("string")) return 0;
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.ESNext,
    true,
    scriptKindFor(fileName),
  );
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertySignature(node) &&
      node.type !== undefined &&
      node.type.kind === ts.SyntaxKind.StringKeyword
    ) {
      const name =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)
          ? node.name.text
          : "";
      if (RAW_STRING_ID_NAME_RE.test(name)) {
        count++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

/** Count hand-written TypeScript union types containing 2+ canonical venue ID string literals. */
export function scanHandwrittenVenueUnions(
  sourceText: string,
  fileName: string,
): number {
  if (VENUE_UNION_SSOT_FILES.has(fileName)) return 0;
  if (
    !sourceText.includes("kalshi") &&
    !sourceText.includes("polymarket") &&
    !sourceText.includes("f402") &&
    !sourceText.includes("gslive_partner118")
  ) {
    return 0;
  }
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.ESNext,
    true,
    scriptKindFor(fileName),
  );
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isUnionTypeNode(node)) {
      let venueMembers = 0;
      for (const member of node.types) {
        if (
          ts.isLiteralTypeNode(member) &&
          ts.isStringLiteral(member.literal) &&
          CANONICAL_VENUE_IDS.has(member.literal.text)
        ) {
          venueMembers++;
        }
      }
      if (venueMembers >= 2) {
        count++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

export function listProductionSourceFiles(repoRoot = REPO_ROOT): string[] {
  const res = spawnSyncBounded(["git", "ls-files"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ls-files failed with exit ${res.exitCode}`);
  }
  return new TextDecoder()
    .decode(res.stdout)
    .split(/\r?\n/)
    .filter((relPath) => {
      if (relPath === "") return false;
      if (!PRODUCTION_PREFIXES.some((prefix) => relPath.startsWith(prefix))) {
        return false;
      }
      if (!SOURCE_EXT_RE.test(relPath)) return false;
      if (TEST_FILE_RE.test(relPath)) return false;
      return existsSync(path.resolve(repoRoot, relPath));
    })
    .sort();
}

export function scanRepoHandwrittenVenueUnions(
  repoRoot = REPO_ROOT,
): Readonly<Record<string, number>> {
  const files = listProductionSourceFiles(repoRoot);
  const handwrittenVenueUnions: Record<string, number> = {};
  for (const relPath of files) {
    const sourceText = readFileSync(path.resolve(repoRoot, relPath), "utf8");
    const vCount = scanHandwrittenVenueUnions(sourceText, relPath);
    if (vCount > 0) handwrittenVenueUnions[relPath] = vCount;
  }
  return handwrittenVenueUnions;
}

export function scanRepoHygieneMetrics(repoRoot = REPO_ROOT): {
  readonly unknownCasts: Readonly<Record<string, number>>;
  readonly loopbackLiterals: Readonly<Record<string, number>>;
  readonly rawStringIdFields: Readonly<Record<string, number>>;
  readonly handwrittenVenueUnions: Readonly<Record<string, number>>;
} {
  const files = listProductionSourceFiles(repoRoot);
  const unknownCasts: Record<string, number> = {};
  const loopbackLiterals: Record<string, number> = {};
  const rawStringIdFields: Record<string, number> = {};
  const handwrittenVenueUnions: Record<string, number> = {};

  for (const relPath of files) {
    const sourceText = readFileSync(path.resolve(repoRoot, relPath), "utf8");
    const uCount = scanUnknownCasts(sourceText, relPath);
    if (uCount > 0) unknownCasts[relPath] = uCount;
    const lCount = scanHardcodedLoopbackLiterals(sourceText, relPath);
    if (lCount > 0) loopbackLiterals[relPath] = lCount;
    const rCount = scanRawStringIdFields(sourceText, relPath);
    if (rCount > 0) rawStringIdFields[relPath] = rCount;
    const vCount = scanHandwrittenVenueUnions(sourceText, relPath);
    if (vCount > 0) handwrittenVenueUnions[relPath] = vCount;
  }

  return {
    unknownCasts,
    loopbackLiterals,
    rawStringIdFields,
    handwrittenVenueUnions,
  };
}

export function buildBaseline(
  metric: RatchetBaseline["metric"],
  counts: Readonly<Record<string, number>>,
): RatchetBaseline {
  const sortedFiles: Record<string, number> = {};
  let total = 0;
  for (const key of Object.keys(counts).sort()) {
    const value = counts[key] ?? 0;
    if (value > 0) {
      sortedFiles[key] = value;
      total += value;
    }
  }
  return {
    schemaVersion: 1,
    metric,
    total,
    files: sortedFiles,
  };
}

/** Fail-on-growth comparison: any new file or per-file increase fails; decreases pass. */
export function compareRatchetBaseline(
  baseline: RatchetBaseline,
  actualCounts: Readonly<Record<string, number>>,
): RatchetDiff {
  const regressions: string[] = [];
  const improvements: string[] = [];
  let actualTotal = 0;

  for (const [file, actual] of Object.entries(actualCounts).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    actualTotal += actual;
    const allowed = baseline.files[file] ?? 0;
    if (actual > allowed) {
      regressions.push(
        allowed === 0
          ? `${file}: new file with ${actual} hit(s) (baseline 0)`
          : `${file}: grew from ${allowed} to ${actual} (+${actual - allowed})`,
      );
    } else if (actual < allowed) {
      improvements.push(
        `${file}: decreased from ${allowed} to ${actual} (-${allowed - actual})`,
      );
    }
  }

  for (const [file, allowed] of Object.entries(baseline.files).sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    if ((actualCounts[file] ?? 0) === 0 && allowed > 0) {
      improvements.push(`${file}: cleared (${allowed} -> 0)`);
    }
  }

  if (actualTotal > baseline.total && regressions.length === 0) {
    regressions.push(
      `total grew from ${baseline.total} to ${actualTotal} (+${actualTotal - baseline.total})`,
    );
  }

  return {
    ok: regressions.length === 0,
    baselineTotal: baseline.total,
    actualTotal,
    regressions,
    improvements,
  };
}

function readBaseline(filePath: string): RatchetBaseline {
  if (!existsSync(filePath)) {
    throw new Error(
      `Missing baseline file: ${path.relative(REPO_ROOT, filePath)}. Run \`bun run check:hygiene-baselines:update\`.`,
    );
  }
  return JSON.parse(readFileSync(filePath, "utf8")) as RatchetBaseline;
}

function assertNoDuplicateRepoScans(repoRoot = REPO_ROOT): void {
  const res = spawnSyncBounded(
    [
      "git",
      "grep",
      "-n",
      "-E",
      "scanRepoHygieneMetrics\\(|scanRepoHandwrittenVenueUnions\\(",
      "--",
      "*.test.ts",
    ],
    { cwd: repoRoot, stdout: "pipe", stderr: "pipe", timeout: 15_000 },
  );
  if (res.exitCode === 1) return;
  if (res.exitCode !== 0) {
    throw new Error(`git grep failed with exit ${res.exitCode}`);
  }
  const hits = new TextDecoder().decode(res.stdout).trim();
  console.error(
    "[hygiene-baseline] FAIL ERR_HYGIENE_DOUBLE_SCAN: a test calls the repo scanner. Repo hygiene is enforced by `bun run check:hygiene-baselines`. Pass fixture source to scanUnknownCasts, scanHardcodedLoopbackLiterals, scanRawStringIdFields, or scanHandwrittenVenueUnions instead.",
  );
  console.error(hits);
  process.exit(1);
}

function main(): void {
  assertNoDuplicateRepoScans();
  const update = Bun.argv.includes("--update");
  const {
    unknownCasts,
    loopbackLiterals,
    rawStringIdFields,
    handwrittenVenueUnions,
  } = scanRepoHygieneMetrics();

  if (update) {
    const unknownBaseline = buildBaseline("as-unknown-as", unknownCasts);
    const loopbackBaseline = buildBaseline(
      "hardcoded-loopback-literals",
      loopbackLiterals,
    );
    const rawIdBaseline = buildBaseline(
      "raw-string-id-fields",
      rawStringIdFields,
    );
    const venueUnionBaseline = buildBaseline(
      "handwritten-venue-unions",
      handwrittenVenueUnions,
    );
    writeFileSync(
      UNKNOWN_CAST_BASELINE_PATH,
      `${JSON.stringify(unknownBaseline, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(
      LOOPBACK_LITERALS_BASELINE_PATH,
      `${JSON.stringify(loopbackBaseline, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(
      RAW_STRING_ID_FIELDS_BASELINE_PATH,
      `${JSON.stringify(rawIdBaseline, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(
      HANDWRITTEN_VENUE_UNIONS_BASELINE_PATH,
      `${JSON.stringify(venueUnionBaseline, null, 2)}\n`,
      "utf8",
    );
    console.log(
      `Updated baselines: as-unknown-as=${unknownBaseline.total} (${Object.keys(unknownBaseline.files).length} files), hardcoded-loopback-literals=${loopbackBaseline.total} (${Object.keys(loopbackBaseline.files).length} files), raw-string-id-fields=${rawIdBaseline.total} (${Object.keys(rawIdBaseline.files).length} files), handwritten-venue-unions=${venueUnionBaseline.total} (${Object.keys(venueUnionBaseline.files).length} files)`,
    );
    return;
  }

  const unknownBaseline = readBaseline(UNKNOWN_CAST_BASELINE_PATH);
  const loopbackBaseline = readBaseline(LOOPBACK_LITERALS_BASELINE_PATH);
  const rawIdBaseline = readBaseline(RAW_STRING_ID_FIELDS_BASELINE_PATH);
  const venueUnionBaseline = readBaseline(
    HANDWRITTEN_VENUE_UNIONS_BASELINE_PATH,
  );
  const unknownDiff = compareRatchetBaseline(unknownBaseline, unknownCasts);
  const loopbackDiff = compareRatchetBaseline(
    loopbackBaseline,
    loopbackLiterals,
  );
  const rawIdDiff = compareRatchetBaseline(rawIdBaseline, rawStringIdFields);
  const venueUnionDiff = compareRatchetBaseline(
    venueUnionBaseline,
    handwrittenVenueUnions,
  );

  for (const [label, diff] of [
    ["as-unknown-as", unknownDiff],
    ["hardcoded-loopback-literals", loopbackDiff],
    ["raw-string-id-fields", rawIdDiff],
    ["handwritten-venue-unions", venueUnionDiff],
  ] as const) {
    if (!diff.ok) {
      console.error(
        `[hygiene-baseline] FAIL ${label}: baseline=${diff.baselineTotal}, actual=${diff.actualTotal}`,
      );
      for (const line of diff.regressions) {
        console.error(`  - ${line}`);
      }
    } else {
      const note =
        diff.actualTotal < diff.baselineTotal
          ? ` (shrank by ${diff.baselineTotal - diff.actualTotal}; tighten with \`bun run check:hygiene-baselines:update\`)`
          : "";
      console.log(
        `[hygiene-baseline] OK ${label}: ${diff.actualTotal}/${diff.baselineTotal}${note}`,
      );
    }
  }

  if (
    !unknownDiff.ok ||
    !loopbackDiff.ok ||
    !rawIdDiff.ok ||
    !venueUnionDiff.ok
  ) {
    process.exit(1);
  }
}

if (import.meta.main) {
  main();
}
