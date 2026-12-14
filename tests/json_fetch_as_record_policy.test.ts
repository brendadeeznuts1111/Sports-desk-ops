/**
 * @file tests/json_fetch_as_record_policy.test.ts
 * @description AST policy: `asRecord` is defined only in `lib/json_fetch.ts`.
 *
 * A local function, arrow, or method named `asRecord` fails this test unless
 * the file is `lib/json_fetch.ts` or the allowlist. Allowlist entries are
 * verified live, so a removed copy cannot leave a stale entry.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import { asRecord } from "../lib/json_fetch.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const ROOT = join(import.meta.dir, "..");

/**
 * Files that may keep a local `asRecord`. The repo scan drops an entry
 * once that definition is gone.
 */
const ALLOWED_LOCAL_DEFINITIONS: Readonly<Record<string, string>> = {
  "dsh-plugin-watchlist-autobet/client.js":
    "Bet-path standalone browser bundle; it cannot import root lib/.",
  "lib/customer_poly_bridge.ts":
    "Input hashed by docs/artifacts.lock.json. Editing it requires a live artifacts:value regeneration.",
  "lib/polymarket_combo.ts":
    "Input hashed by docs/artifacts.lock.json. Editing it requires a live artifacts:value regeneration.",
  "lib/polymarket_profile.ts":
    "Input hashed by docs/artifacts.lock.json. Editing it requires a live artifacts:value regeneration.",
  "scripts/generate_docs.ts":
    "Returns undefined. Callers fail closed with `=== undefined`; lib/json_fetch.ts returns null.",
};

const SKIP_PATH_PATTERNS: readonly RegExp[] = [
  /^lib\/json_fetch\.ts$/,
  /^tests\//,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /\.d\.ts$/,
  /^verification\/manager-boot-oracle\/pinned\//,
  /^scratch\//,
  /^Scratch\//,
  /^dist\//,
];

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (
    filePath.endsWith(".js") ||
    filePath.endsWith(".mjs") ||
    filePath.endsWith(".cjs")
  ) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function isAsRecordName(name: ts.Node | undefined): boolean {
  return (
    name !== undefined && ts.isIdentifier(name) && name.text === "asRecord"
  );
}

/** Local `asRecord` functions, arrows, and methods. Imports and calls are not definitions. */
export function findLocalAsRecordDefinitions(
  source: string,
  filePath: string,
): { line: number }[] {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const hits: { line: number }[] = [];
  const note = (node: ts.Node): void => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push({ line: line + 1 });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && isAsRecordName(node.name)) {
      note(node);
    } else if (
      ts.isVariableDeclaration(node) &&
      isAsRecordName(node.name) &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer))
    ) {
      note(node);
    } else if (ts.isMethodDeclaration(node) && isAsRecordName(node.name)) {
      note(node);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return hits;
}

describe("lib/json_fetch asRecord", () => {
  test("accepts plain objects and rejects null, arrays, and primitives", () => {
    expect(asRecord({ a: 1 })).toEqual({ a: 1 });
    expect(asRecord(Object.create(null))).toEqual({});
    expect(asRecord(null)).toBeNull();
    expect(asRecord(undefined)).toBeNull();
    expect(asRecord([])).toBeNull();
    expect(asRecord("str")).toBeNull();
    expect(asRecord(42)).toBeNull();
  });
});

describe("asRecord AST policy", () => {
  test("flags the copied helpers and ignores an import of the shared one", () => {
    const comboCopy = [
      "function asRecord(value: unknown): Record<string, unknown> | null {",
      '  return value !== null && typeof value === "object" && !Array.isArray(value)',
      "    ? (value as Record<string, unknown>)",
      "    : null;",
      "}",
    ].join("\n");
    const tlsCopy = [
      "function asRecord(value: unknown): Record<string, unknown> | null {",
      '  return typeof value === "object" && value !== null',
      "    ? (value as Record<string, unknown>)",
      "    : null;",
      "}",
    ].join("\n");
    const imported = [
      'import { asRecord } from "./json_fetch.ts";',
      "const row = asRecord(value);",
      'const asRecordLabel = "asRecord";',
    ].join("\n");

    expect(findLocalAsRecordDefinitions(comboCopy, "sample.ts")).toEqual([
      { line: 1 },
    ]);
    expect(findLocalAsRecordDefinitions(tlsCopy, "sample.ts")).toEqual([
      { line: 1 },
    ]);
    expect(findLocalAsRecordDefinitions(imported, "sample.ts")).toEqual([]);
  });

  test("no local asRecord definition exists outside lib/json_fetch.ts and the allowlist", () => {
    const proc = spawnSyncBounded(["git", "ls-files"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const tracked = new TextDecoder()
      .decode(proc.stdout)
      .split(/\r?\n/)
      .filter((p) => /\.[cm]?[jt]sx?$/.test(p));

    const unexpected: string[] = [];
    const seenAllowed = new Set<string>();

    for (const rel of tracked) {
      if (SKIP_PATH_PATTERNS.some((re) => re.test(rel))) continue;
      const abs = join(ROOT, rel);
      if (!existsSync(abs)) continue;
      const source = readFileSync(abs, "utf8");
      if (!source.includes("asRecord")) continue;
      for (const hit of findLocalAsRecordDefinitions(source, rel)) {
        if (rel in ALLOWED_LOCAL_DEFINITIONS) {
          seenAllowed.add(rel);
        } else {
          unexpected.push(`${rel}:${hit.line}`);
        }
      }
    }

    expect(unexpected).toEqual([]);
    const stale = Object.keys(ALLOWED_LOCAL_DEFINITIONS).filter(
      (key) => !seenAllowed.has(key),
    );
    expect(stale).toEqual([]);
  });
});
