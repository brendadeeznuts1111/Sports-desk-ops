import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import ts from "typescript";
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

const WRITE_IDENTS = new Set([
  "unlink",
  "writeFile",
  "appendFile",
  "createWriteStream",
  "mkdir",
  "rmSync",
]);

function calleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function isHelperDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    (ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isClassDeclaration(parent)) &&
    parent.name === node
  );
}

/**
 * Network and filesystem writes: calls, identifier references, and imports.
 * Comments, string literals, and a local helper's declaration name are not writes.
 */
export function gatewayWriteHits(source: string, file: string): string[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      (node.moduleSpecifier.text === "node:fs" ||
        node.moduleSpecifier.text.startsWith("node:fs/"))
    ) {
      hits.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name === "fetch" || (name !== null && WRITE_IDENTS.has(name))) {
        hits.push(name);
      }
      const arg = node.arguments[0];
      if (
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          name === "require") &&
        arg !== undefined &&
        ts.isStringLiteralLike(arg) &&
        (arg.text === "node:fs" || arg.text.startsWith("node:fs/"))
      ) {
        hits.push(arg.text);
      }
    } else if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Bun" &&
      (node.name.text === "write" || node.name.text.startsWith("spawn"))
    ) {
      hits.push(`Bun.${node.name.text}`);
    } else if (
      ts.isIdentifier(node) &&
      WRITE_IDENTS.has(node.text) &&
      !isHelperDeclarationName(node)
    ) {
      hits.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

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
      expect(gatewayWriteHits(text, `${GATEWAY_DIR}/${name}`)).toEqual([]);
    }
  });

  test("a comment, a string, and a local helper are not gateway writes", () => {
    const source = [
      "// fetch(",
      'const note = "unlink(";',
      "function fetch(input: string): string { return input; }",
      "function unlink(path: string): void { void path; }",
      "export const label = note + fetch.name;",
    ].join("\n");
    expect(gatewayWriteHits(source, "lib/partner_gateway/local.ts")).toEqual(
      [],
    );
    expect(
      gatewayWriteHits(
        "export async function send(url: string): Promise<Response> {\n  return fetch(url);\n}\n",
        "lib/partner_gateway/net.ts",
      ),
    ).toContain("fetch");
    expect(
      gatewayWriteHits(
        'import { unlink } from "node:fs";\nexport const remove = unlink;\n',
        "lib/partner_gateway/fs.ts",
      ).length,
    ).toBeGreaterThan(0);
  });
});
