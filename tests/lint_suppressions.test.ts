/**
 * @file tests/lint_suppressions.test.ts
 * @description Repo-wide policy for `eslint-disable*` / `oxlint-disable*` comments.
 *
 * Native `unicorn/no-abusive-eslint-disable` (enabled in `config/oxlintrc.json` via `bunfig.toml`)
 * blocks bare suppressions without rule names. This test complements it on the pinned stable
 * Bun runtime by enforcing three stricter invariants across all tracked JS/TS sources:
 *   1. No `no-explicit-any` suppressions (`typescript/no-explicit-any` / `@typescript-eslint/no-explicit-any`).
 *   2. Every suppression names specific rule(s) and carries a `-- <reason>` explanation.
 *   3. Every block-level `eslint-disable` / `oxlint-disable` has a matching `enable` in the same file
 *      (never leave a rule disabled for the remainder of the file).
 */
import { describe, expect, test } from "bun:test";
import path from "node:path";
import * as ts from "typescript";

const ROOT = path.join(import.meta.dir, "..");

const GENERATED_OR_PINNED_EXCLUSIONS: readonly RegExp[] = [
  /^workers\/ppm-live-ticks\/worker-configuration\.d\.ts$/,
  /^verification\/manager-boot-oracle\/pinned\//,
  /^tests\/fixtures\//,
];

export type LintSuppressionViolationKind =
  | "bare-disable"
  | "missing-reason"
  | "forbidden-rule"
  | "unclosed-block-disable";

export interface LintSuppressionViolation {
  readonly file: string;
  readonly line: number;
  readonly kind: LintSuppressionViolationKind;
  readonly excerpt: string;
}

const DIRECTIVE_RE =
  /^\s*(eslint|oxlint)-(disable(?:-next-line|-line)?|enable)(?:\s+([\s\S]*?))?\s*$/;

const FORBIDDEN_RULES: ReadonlySet<string> = new Set([
  "no-explicit-any",
  "typescript/no-explicit-any",
  "@typescript-eslint/no-explicit-any",
]);

function stripCommentDelimiters(raw: string): string {
  if (raw.startsWith("//")) return raw.slice(2);
  if (raw.startsWith("/*") && raw.endsWith("*/")) {
    return raw.slice(2, -2);
  }
  return raw;
}

function parseRuleList(rawRules: string): string[] {
  return rawRules
    .split(/[,\s]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function collectCommentRanges(
  sf: ts.SourceFile,
  source: string,
): ts.CommentRange[] {
  const byPos = new Map<number, ts.CommentRange>();
  const add = (ranges: readonly ts.CommentRange[] | undefined) => {
    if (ranges === undefined) return;
    for (const range of ranges) {
      byPos.set(range.pos, range);
    }
  };
  const visit = (node: ts.Node): void => {
    add(ts.getLeadingCommentRanges(source, node.pos));
    add(ts.getTrailingCommentRanges(source, node.end));
    for (const child of node.getChildren(sf)) {
      visit(child);
    }
  };
  visit(sf);
  return [...byPos.values()].sort((a, b) => a.pos - b.pos);
}

/**
 * Scan real JS/TS comments in `source` (using the parsed TypeScript AST so regex literals,
 * JSX, and string/template literals never confuse comment extraction) and report any lint
 * suppression policy violations.
 */
export function findLintSuppressionViolations(
  source: string,
  filePath: string,
): LintSuppressionViolation[] {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS,
  );
  const violations: LintSuppressionViolation[] = [];
  const openBlockDisables: Array<{
    readonly line: number;
    readonly rules: Set<string>;
    readonly excerpt: string;
  }> = [];

  for (const range of collectCommentRanges(sf, source)) {
    const raw = source.slice(range.pos, range.end);
    const inner = stripCommentDelimiters(raw).trim();
    const match = DIRECTIVE_RE.exec(inner);
    if (match === null) continue;

    const action = match[2]!;
    const body = (match[3] ?? "").trim();
    const { line } = sf.getLineAndCharacterOfPosition(range.pos);
    const lineNo = line + 1;
    const excerpt = raw.replace(/\s+/g, " ").slice(0, 120);

    const reasonIdx = body.indexOf("--");
    const rulesPart = reasonIdx === -1 ? body : body.slice(0, reasonIdx).trim();
    const reasonPart = reasonIdx === -1 ? "" : body.slice(reasonIdx + 2).trim();
    const rules = parseRuleList(rulesPart);

    if (action === "enable") {
      if (rules.length === 0) {
        openBlockDisables.length = 0;
      } else {
        for (const rule of rules) {
          for (const open of openBlockDisables) {
            open.rules.delete(rule);
          }
        }
      }
      continue;
    }

    if (rules.length === 0) {
      violations.push({
        file: filePath,
        line: lineNo,
        kind: "bare-disable",
        excerpt,
      });
      continue;
    }

    for (const rule of rules) {
      if (FORBIDDEN_RULES.has(rule)) {
        violations.push({
          file: filePath,
          line: lineNo,
          kind: "forbidden-rule",
          excerpt,
        });
      }
    }

    if (reasonPart.length === 0) {
      violations.push({
        file: filePath,
        line: lineNo,
        kind: "missing-reason",
        excerpt,
      });
    }

    if (action === "disable") {
      openBlockDisables.push({
        line: lineNo,
        rules: new Set(rules),
        excerpt,
      });
    }
  }

  for (const open of openBlockDisables) {
    if (open.rules.size > 0) {
      violations.push({
        file: filePath,
        line: open.line,
        kind: "unclosed-block-disable",
        excerpt: open.excerpt,
      });
    }
  }

  return violations;
}

function listTrackedCodeFiles(): string[] {
  const proc = Bun.spawnSync(
    ["git", "ls-files", "--", "*.ts", "*.tsx", "*.mts", "*.js", "*.mjs"],
    { cwd: ROOT },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout
    .toString()
    .split("\n")
    .filter(
      (file) =>
        file.length > 0 &&
        !GENERATED_OR_PINNED_EXCLUSIONS.some((re) => re.test(file)),
    );
}

describe("lint suppression hygiene", () => {
  test("flags bare disables, missing reasons, no-explicit-any, and unclosed block disables", () => {
    const sample = [
      "/* eslint-disable */",
      "// eslint-disable-next-line no-control-regex",
      "// eslint-disable-next-line @typescript-eslint/no-explicit-any -- escape hatch",
      "/* eslint-disable no-loss-of-precision -- unclosed block */",
      "const ok = '// eslint-disable-next-line no-var';",
      "/* eslint-disable no-control-regex -- paired block */",
      "const re = /\\x1b/;",
      "/* eslint-enable no-control-regex */",
      "// oxlint-disable-next-line no-control-regex -- valid line suppression",
    ].join("\n");
    const hits = findLintSuppressionViolations(sample, "sample.ts");
    expect(hits.map((h) => [h.line, h.kind])).toEqual([
      [1, "bare-disable"],
      [2, "missing-reason"],
      [3, "forbidden-rule"],
      [4, "unclosed-block-disable"],
    ]);
  });

  test("all tracked source files satisfy lint suppression hygiene", async () => {
    const violations: LintSuppressionViolation[] = [];
    for (const file of listTrackedCodeFiles()) {
      const source = await Bun.file(path.join(ROOT, file)).text();
      if (
        !source.includes("eslint-disable") &&
        !source.includes("oxlint-disable")
      ) {
        continue;
      }
      violations.push(...findLintSuppressionViolations(source, file));
    }
    expect(
      violations,
      `Fix lint suppression hygiene violations (no bare disables, no no-explicit-any suppressions, require '-- <reason>', pair block disables with enable):\n${violations
        .map((v) => `  ${v.file}:${v.line} [${v.kind}]: ${v.excerpt}`)
        .join("\n")}`,
    ).toEqual([]);
  });
});
