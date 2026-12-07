/**
 * @file tests/bun_strict_codegen_contract.test.ts
 * @description Strict code-generation policy audit: the one compiled strict entrypoint
 * must not bundle dynamic-code modules, and new production hazards must be allowlisted.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

const ROOT = resolve(import.meta.dir, "..");
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Hazard {
  readonly label: string;
  readonly detect: (source: ts.SourceFile) => boolean;
}

function walk(source: ts.SourceFile, visit: (node: ts.Node) => void): void {
  visit(source);
  ts.forEachChild(source, (child) => walkNode(child, visit));
}

function walkNode(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walkNode(child, visit));
}

function hasNewFunction(source: ts.SourceFile): boolean {
  let found = false;
  walk(source, (node) => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      [
        "Function",
        "AsyncFunction",
        "GeneratorFunction",
        "AsyncGeneratorFunction",
      ].includes(node.expression.text)
    ) {
      found = true;
    }
  });
  return found;
}

function hasEvalCall(source: ts.SourceFile): boolean {
  let found = false;
  walk(source, (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "eval"
    ) {
      found = true;
    }
  });
  return found;
}

function hasMacroImport(source: ts.SourceFile): boolean {
  const attributesOf = (
    node: ts.ImportDeclaration,
  ): readonly ts.ImportAttribute[] | undefined => {
    if (node.attributes !== undefined) return node.attributes.elements;
    return (node as ts.ImportDeclaration & { assertClause?: ts.AssertClause })
      .assertClause?.elements;
  };
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const elements = attributesOf(statement);
    if (elements === undefined) continue;
    for (const element of elements) {
      const name = element.name.getText(source);
      if (
        name === "type" &&
        ts.isStringLiteral(element.value) &&
        element.value.text === "macro"
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasPluginContentsReturn(source: ts.SourceFile): boolean {
  let found = false;
  walk(source, (node) => {
    if (!ts.isReturnStatement(node) || node.expression === undefined) return;
    if (!ts.isObjectLiteralExpression(node.expression)) return;
    for (const property of node.expression.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const name = property.name;
      if (
        (ts.isIdentifier(name) && name.text === "contents") ||
        (ts.isStringLiteral(name) && name.text === "contents")
      ) {
        found = true;
      }
    }
  });
  return found;
}

const HAZARDS: readonly Hazard[] = [
  { label: "new Function/new AsyncFunction", detect: hasNewFunction },
  { label: "eval call", detect: hasEvalCall },
  { label: "macro import", detect: hasMacroImport },
  { label: "plugin contents return", detect: hasPluginContentsReturn },
];

const ALLOWED = new Map<string, string>([
  [
    "lib/code_mode.ts :: new Function/new AsyncFunction",
    "Code Mode intentionally evaluates guest-adjacent cells with AsyncFunction; it is not in a strict compiled entrypoint.",
  ],
  [
    "lib/f402_portal_hierarchy_oracle.ts :: new Function/new AsyncFunction",
    "Extracted portal method parser uses Function; verification tooling only, not in a strict compiled entrypoint.",
  ],
]);

function isProductionSource(path: string): boolean {
  if (!/\.(?:ts|tsx|js|mjs|cjs)$/.test(path)) return false;
  if (/(^|\/)(tests?|__tests__|fixtures?)(\/|$)/.test(path)) return false;
  if (/\.(?:test|spec)\./.test(path)) return false;
  if (
    /(^|\/)(node_modules|dist|coverage|\.git|\.worktrees|\.agents|Scratch)(\/|$)/.test(
      path,
    )
  ) {
    return false;
  }
  return true;
}

describe("strict code-generation policy", () => {
  test("production hazards are exactly the reviewed allowlist", async () => {
    const findings: string[] = [];
    for await (const rel of new Bun.Glob("**/*.{ts,tsx,js,mjs,cjs}").scan({
      cwd: ROOT,
      dot: true,
      onlyFiles: true,
    })) {
      if (!isProductionSource(rel)) continue;
      const path = join(ROOT, rel);
      const text = await Bun.file(path).text();
      const kind = rel.endsWith(".tsx")
        ? ts.ScriptKind.TSX
        : /\.(?:js|mjs|cjs)$/.test(rel)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
      const source = ts.createSourceFile(
        rel,
        text,
        ts.ScriptTarget.Latest,
        true,
        kind,
      );
      for (const hazard of HAZARDS) {
        if (hazard.detect(source)) findings.push(`${rel} :: ${hazard.label}`);
      }
    }
    const unexpected = findings.filter((finding) => !ALLOWED.has(finding));
    expect(unexpected).toEqual([]);
    expect([...findings].sort()).toEqual([...ALLOWED.keys()].sort());
  }, 15_000);

  test("every package --compile script opts into strict exec argv", async () => {
    const manifest = (await Bun.file(join(ROOT, "package.json")).json()) as {
      scripts?: Record<string, string>;
    };
    const compiled = Object.entries(manifest.scripts ?? {}).filter(
      ([, command]) =>
        /\bbun build\b/.test(command) && /--compile\b/.test(command),
    );
    expect(compiled.map(([name]) => name).sort()).toEqual([
      "points:shadow-price:analyze",
      "points:shadow-price:build",
      "xml:build",
    ]);
    for (const [name, command] of compiled) {
      expect(command, name).toContain(
        "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
      );
    }
    expect(manifest.scripts?.["xml:build"]).toContain(
      "scripts/xml_ingest_cli.ts",
    );
    expect(manifest.scripts?.["xml:build"]).toContain("--bytecode");
    expect(manifest.scripts?.["xml:build"]).not.toContain("--aot");
    for (const name of [
      "points:shadow-price:analyze",
      "points:shadow-price:build",
    ]) {
      expect(manifest.scripts?.[name]).toContain("scripts/shadow_price.ts");
    }
  });

  test("the strict compiled shadow-price binary starts and excludes codegen modules", () => {
    const dir = scratch("strict-compile-");
    const exe = join(dir, "shadow-price");
    const meta = join(dir, "meta.json");
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "scripts/shadow_price.ts",
        "--compile",
        "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
        `--metafile=${meta}`,
        `--outfile=${exe}`,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(build.exitCode, build.stderr.toString()).toBe(0);

    const run = Bun.spawnSync([exe, "--help"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toContain("--help");

    const inputs = Object.keys(
      (
        JSON.parse(readFileSync(meta, "utf8")) as {
          inputs: Record<string, unknown>;
        }
      ).inputs,
    );
    const forbidden = inputs.filter((input) =>
      /(?:^|\/)(code_mode|quickjs_code_mode|f402_portal_hierarchy_oracle|tokens\.macro|slab_config_guard)\./.test(
        relative(ROOT, resolve(ROOT, input)),
      ),
    );
    expect(forbidden).toEqual([]);
  }, 15_000);
});
