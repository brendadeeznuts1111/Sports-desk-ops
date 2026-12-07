/**
 * @file tests/spawn_sync_bounded.test.ts
 * @description The guardrail defaults on the blocking spawn wrapper: a normal
 * command passes through, a hang is killed at the timeout, and a chatty child is
 * stopped at the output cap.
 */

import { describe, expect, test } from "bun:test";
import path from "node:path";
import ts from "typescript";

import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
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
  /(?:^|\/)(?:tests|test|__tests__|fixtures)\/|\.(?:test|spec)\.(?:ts|tsx|mts|js|mjs)$/;
const ALLOWED_RAW_SPAWN_SYNC_FILES: ReadonlySet<string> = new Set([
  "lib/spawn_sync_bounded.ts",
]);

function isBunObjectExpr(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === "Bun") return true;
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "globalThis" &&
    expr.name.text === "Bun"
  );
}

function isInsideTypePosition(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined) {
    if (
      ts.isTypeQueryNode(cur) ||
      ts.isTypeNode(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

export function findUnboundedSpawnSyncReferences(
  sourceText: string,
  fileName: string,
): { readonly line: number; readonly snippet: string }[] {
  if (!sourceText.includes("spawnSync")) return [];
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.ESNext,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const hits: { readonly line: number; readonly snippet: string }[] = [];
  const record = (node: ts.Node): void => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push({ line: pos.line + 1, snippet: node.getText(sf) });
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "spawnSync" &&
      isBunObjectExpr(node.expression) &&
      !isInsideTypePosition(node)
    ) {
      record(node);
    } else if (
      ts.isElementAccessExpression(node) &&
      isBunObjectExpr(node.expression) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "spawnSync" &&
      !isInsideTypePosition(node)
    ) {
      record(node);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      isBunObjectExpr(node.initializer)
    ) {
      for (const el of node.name.elements) {
        const propName = el.propertyName ?? el.name;
        if (ts.isIdentifier(propName) && propName.text === "spawnSync") {
          record(el);
        }
      }
    } else if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "bun" &&
      node.importClause !== undefined &&
      !node.importClause.isTypeOnly &&
      node.importClause.namedBindings !== undefined &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const spec of node.importClause.namedBindings.elements) {
        if (spec.isTypeOnly) continue;
        const imported = spec.propertyName ?? spec.name;
        if (imported.text === "spawnSync") {
          record(spec);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return hits;
}

function listTrackedProductionFiles(): string[] {
  const listed = spawnSyncBounded(["git", "ls-files", "-z"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (listed.exitCode !== 0) {
    throw new Error(
      `git ls-files failed (exit ${listed.exitCode}): ${listed.stderr.toString().trim()}`,
    );
  }
  return listed.stdout
    .toString()
    .split("\0")
    .filter(
      (file) =>
        file !== "" &&
        PRODUCTION_PREFIXES.some((prefix) => file.startsWith(prefix)) &&
        SOURCE_EXT_RE.test(file) &&
        !TEST_FILE_RE.test(file),
    );
}

test("passes a normal command through with its output", () => {
  const result = spawnSyncBounded(["echo", "bounded"], { stdout: "pipe" });

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("bounded");
});

test("accepts the object form", () => {
  const result = spawnSyncBounded({
    cmd: ["echo", "object-form"],
    stdout: "pipe",
  });

  expect(result.stdout.toString()).toContain("object-form");
});

test("kills a hang at the timeout and reports exitedDueToTimeout", () => {
  const startedAt = Date.now();
  const result = spawnSyncBounded(["sleep", "5"], { timeout: 50 });

  expect(result.exitedDueToTimeout).toBe(true);
  expect(Date.now() - startedAt).toBeLessThan(2_000);
});

test("bounds output with maxBuffer", () => {
  const command = [
    process.execPath,
    "-e",
    "process.stdout.write('x'.repeat(100000))",
  ];
  const control = spawnSyncBounded(command, { stdout: "pipe" });
  const capped = spawnSyncBounded(command, {
    stdout: "pipe",
    maxBuffer: 1_024,
  });

  expect(control.stdout.length).toBe(100_000);
  expect(capped.stdout.length).toBeLessThan(control.stdout.length);
});

describe("production spawnSyncBounded policy", () => {
  test("AST detector catches direct, globalThis, bracket, destructured and bun-module references while ignoring types and strings", () => {
    const sample = [
      'import { spawnSync } from "bun";',
      "type Fn = typeof Bun.spawnSync;",
      "const doc = \"Bun.spawnSync(['echo'])\";",
      "const a = Bun.spawnSync(['echo']);",
      "const b = globalThis.Bun.spawnSync(['echo']);",
      'const c = Bun["spawnSync"](["echo"]);',
      "const { spawnSync: s } = Bun;",
      "void spawnSync; void a; void b; void c; void s; void doc;",
    ].join("\n");
    const hits = findUnboundedSpawnSyncReferences(sample, "sample.ts");
    expect(hits.map((h) => h.line)).toEqual([1, 4, 5, 6, 7]);
  });

  test("no tracked production file calls or references unbounded Bun.spawnSync outside lib/spawn_sync_bounded.ts", async () => {
    const violations: string[] = [];
    for (const file of listTrackedProductionFiles()) {
      if (ALLOWED_RAW_SPAWN_SYNC_FILES.has(file)) continue;
      const text = await Bun.file(path.join(REPO_ROOT, file)).text();
      for (const hit of findUnboundedSpawnSyncReferences(text, file)) {
        violations.push(
          `${file}:${hit.line}: ${hit.snippet} — use spawnSyncBounded from lib/spawn_sync_bounded.ts`,
        );
      }
    }
    expect(violations).toEqual([]);
  });
});
