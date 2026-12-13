/**
 * @file tests/bun_native_idiom_policy.test.ts
 * @description Repo policy for three Bun-native idioms.
 *
 * Fails when new code adds:
 *   - a local sleep wrapper (`Bun.sleep` or `new Promise` + `setTimeout`);
 *   - a named `randomUUID` import from `node:crypto` or `crypto`;
 *   - a padStart byte-to-hex loop (radix-16 toString, then width-2 padStart).
 *
 * `scripts/ci/notify_failure.ts` stays allowlisted (alert sender, out of
 * scope). Paths in `docs/artifacts.lock.json` are allowlisted from the lock
 * itself so a cleaned input is scanned again once it leaves the lock.
 * Allowlist entries are verified live: a removed copy cannot leave a stale row.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const ROOT = join(import.meta.dir, "..");

/**
 * Files that still contain a banned idiom and are outside this cleanup.
 * The repo scan drops an entry once the idiom is gone.
 */
const ALLOWED_HITS: Readonly<Record<string, string>> = {
  "scripts/ci/notify_failure.ts":
    "Alert sender. The one-line Bun.sleep wrapper stays; this cleanup does not edit it.",
  "lib/polymarket_ingest.ts":
    "Pre-existing zero-delay sleep wrapper. Not artifact-locked and not in this cleanup.",
  "lib/watchlist_autobet.ts":
    "Bet-path file. Keeps sleepMilliseconds and a named node:crypto randomUUID import.",
  "cli/watchlist_autobet_cli.ts":
    "Bet-path file. Keeps the setTimeout sleepFor / sleepWhile helpers.",
  "packages/sportsdesk-ops/bin/sportsdesk-autobet.ts":
    "Packaged copy of the bet-path autobet CLI. Same setTimeout sleep helpers.",
  "services/blob_and_live_bets_server.ts":
    "Bet-path file. Named randomUUID import stays next to timingSafeEqual.",
  "dsh-plugin-watchlist-autobet/index.js":
    "Bet-path plugin bundle. Named randomUUID import stays.",
  "lib/kalshi_live_execution.ts":
    "Live order adapter. Named randomUUID import stays with the node:crypto signing helpers.",
  "workers/ppm-live-ticks/src/spandora_wire.ts":
    "Workers runtime has Uint8Array hex since the 2025-08-21 V8 update, but worker-configuration.d.ts (workerd 1.20261006.1, lib ES2024) does not declare toHex.",
  "workers/ppm-live-ticks/src/clocks.ts":
    "Same workers-types gap as spandora_wire.ts. The padStart loop stays so the worker typechecks against workers-types.",
  "lib/ppm_socket_feed.ts":
    "Space-separated frame-head hex in an error string. toHex() would drop the separator.",
  "lib/f402_bet_ticker_binary.ts":
    "0x-prefixed diagnostic bytes, not a bare lowercase hex digest.",
  "packages/ui/src/viz/perceptual.ts":
    "CSS #rrggbb from rounded number channels, not a Uint8Array.",
  "scripts/fetch_user_manual.ts": "Hex of string char codes, not a Uint8Array.",
};

const SOURCE_EXT_RE = /\.[cm]?[jt]sx?$/;

const SKIP_PATH_PATTERNS: readonly RegExp[] = [
  /\.d\.ts$/,
  /^dist\//,
  /^scratch\//,
  /^Scratch\//,
];

/** Two-digit byte hex: radix-16 toString then width-2 padStart. Not width 6 or 8. */
const BYTE_HEX_RE =
  /\.toString\(\s*16\s*\)\.padStart\(\s*2\s*,\s*(["'])0\1\s*\)/g;

export interface PolicyHit {
  readonly line: number;
}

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

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isBunSleepCall(expr: ts.Expression): boolean {
  const value = unwrapExpr(expr);
  if (!ts.isCallExpression(value)) return false;
  const callee = value.expression;
  return (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === "sleep" &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "Bun"
  );
}

function isSetTimeoutCall(expr: ts.Expression): boolean {
  const value = unwrapExpr(expr);
  if (!ts.isCallExpression(value)) return false;
  const callee = value.expression;
  if (ts.isIdentifier(callee)) return callee.text === "setTimeout";
  return (
    ts.isPropertyAccessExpression(callee) && callee.name.text === "setTimeout"
  );
}

function isSetTimeoutPromise(expr: ts.Expression): boolean {
  const value = unwrapExpr(expr);
  if (!ts.isNewExpression(value) || value.arguments?.length !== 1) return false;
  if (!ts.isIdentifier(value.expression) || value.expression.text !== "Promise")
    return false;
  const executor = value.arguments[0];
  if (executor === undefined) return false;
  if (!ts.isArrowFunction(executor) && !ts.isFunctionExpression(executor)) {
    return false;
  }
  if (executor.body === undefined) return false;
  if (!ts.isBlock(executor.body)) return isSetTimeoutCall(executor.body);
  const statements = executor.body.statements.filter(
    (statement) => !ts.isEmptyStatement(statement),
  );
  if (statements.length !== 1) return false;
  const only = statements[0];
  if (only === undefined) return false;
  if (ts.isExpressionStatement(only)) return isSetTimeoutCall(only.expression);
  if (ts.isReturnStatement(only) && only.expression !== undefined) {
    return isSetTimeoutCall(only.expression);
  }
  return false;
}

function isPromiseResolve(expr: ts.Expression): boolean {
  const value = unwrapExpr(expr);
  if (!ts.isCallExpression(value)) return false;
  const callee = value.expression;
  return (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === "resolve" &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "Promise"
  );
}

function isPureSleepExpression(expr: ts.Expression): boolean {
  const value = unwrapExpr(expr);
  if (isBunSleepCall(value) || isSetTimeoutPromise(value)) return true;
  if (!ts.isConditionalExpression(value)) return false;
  const arms = [value.whenTrue, value.whenFalse];
  const sleepArm = arms.some((arm) => isPureSleepExpression(arm));
  const trivialArm = arms.every(
    (arm) => isPureSleepExpression(arm) || isPromiseResolve(arm),
  );
  return sleepArm && trivialArm;
}

function isPureSleepFunction(fn: ts.FunctionLikeDeclaration): boolean {
  const body = fn.body;
  if (body === undefined) return false;
  if (!ts.isBlock(body)) return isPureSleepExpression(body);
  const statements = body.statements.filter(
    (statement) => !ts.isEmptyStatement(statement),
  );
  if (statements.length !== 1) return false;
  const only = statements[0];
  if (only === undefined) return false;
  if (ts.isReturnStatement(only) && only.expression !== undefined) {
    return isPureSleepExpression(only.expression);
  }
  if (ts.isExpressionStatement(only))
    return isPureSleepExpression(only.expression);
  return false;
}

function parameterNames(fn: ts.FunctionLikeDeclaration): Set<string> {
  const names = new Set<string>();
  for (const parameter of fn.parameters) {
    if (ts.isIdentifier(parameter.name)) names.add(parameter.name.text);
  }
  return names;
}

function expressionReferences(
  expr: ts.Expression,
  names: ReadonlySet<string>,
): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(node) && names.has(node.text)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return found;
}

/** True when the wrapper passes one of its own parameters to Bun.sleep or setTimeout. */
function forwardsDelayParameter(fn: ts.FunctionLikeDeclaration): boolean {
  const params = parameterNames(fn);
  if (params.size === 0 || fn.body === undefined) return false;
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && isBunSleepCall(node)) {
      const delay = node.arguments[0];
      if (delay !== undefined && expressionReferences(delay, params))
        found = true;
      return;
    }
    if (ts.isCallExpression(node) && isSetTimeoutCall(node)) {
      const delay = node.arguments[1];
      if (delay !== undefined && expressionReferences(delay, params))
        found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return found;
}

function isStoredDefinition(fn: ts.Node): boolean {
  if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) return true;
  let current = fn;
  for (let depth = 0; depth < 4; depth += 1) {
    const parent = current.parent;
    if (parent === undefined) return false;
    if (
      ts.isVariableDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent)
    ) {
      return true;
    }
    if (
      ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent) ||
      ts.isTypeAssertionExpression(parent) ||
      ts.isNonNullExpression(parent)
    ) {
      current = parent;
      continue;
    }
    return false;
  }
  return false;
}

/** Local sleep wrappers: named helpers and pure `Bun.sleep` / setTimeout arrows. */
export function findSleepWrappers(
  source: string,
  filePath: string,
): PolicyHit[] {
  if (
    !/Bun\.sleep|setTimeout|\bsleep(?:For|While|Milliseconds)?\b/.test(source)
  ) {
    return [];
  }
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const hits: PolicyHit[] = [];
  const seen = new Set<number>();
  const note = (node: ts.Node): void => {
    const line = lineOf(sf, node);
    if (seen.has(line)) return;
    seen.add(line);
    hits.push({ line });
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node)
    ) {
      const pure = isPureSleepFunction(node) && forwardsDelayParameter(node);
      const stored = isStoredDefinition(node);
      const parenthesized = ts.isParenthesizedExpression(node.parent);
      if (pure && (stored || parenthesized)) note(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** Named `randomUUID` imports from `node:crypto` or `crypto`. */
export function findRandomUuidImports(
  source: string,
  filePath: string,
): PolicyHit[] {
  if (!source.includes("randomUUID")) return [];
  if (
    !source.includes("node:crypto") &&
    !source.includes('from "crypto"') &&
    !source.includes("from 'crypto'")
  ) {
    return [];
  }
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const hits: PolicyHit[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      (node.moduleSpecifier.text === "node:crypto" ||
        node.moduleSpecifier.text === "crypto")
    ) {
      const clause = ts.isImportDeclaration(node)
        ? node.importClause?.namedBindings
        : node.exportClause;
      if (clause !== undefined && ts.isNamedImports(clause)) {
        for (const element of clause.elements) {
          const imported = element.propertyName?.text ?? element.name.text;
          if (imported === "randomUUID")
            hits.push({ line: lineOf(sf, element) });
        }
      } else if (clause !== undefined && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          const imported = element.propertyName?.text ?? element.name.text;
          if (imported === "randomUUID")
            hits.push({ line: lineOf(sf, element) });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** Hand-written two-digit byte hex (radix-16 toString, then width-2 padStart). */
export function findPadStartByteHex(source: string): PolicyHit[] {
  const hits: PolicyHit[] = [];
  BYTE_HEX_RE.lastIndex = 0;
  for (const match of source.matchAll(BYTE_HEX_RE)) {
    hits.push({ line: lineAt(source, match.index ?? 0) });
  }
  return hits;
}

function artifactLockedPaths(): Set<string> {
  const raw = JSON.parse(
    readFileSync(join(ROOT, "docs/artifacts.lock.json"), "utf8"),
  ) as {
    readonly inputs?: Readonly<Record<string, string>>;
    readonly artifacts?: Readonly<Record<string, unknown>>;
  };
  return new Set([
    ...Object.keys(raw.inputs ?? {}),
    ...Object.keys(raw.artifacts ?? {}),
  ]);
}

function trackedSources(): string[] {
  const proc = spawnSyncBounded(["git", "ls-files"], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.exitCode).toBe(0);
  return new TextDecoder()
    .decode(proc.stdout)
    .split(/\r?\n/)
    .filter((rel) => SOURCE_EXT_RE.test(rel))
    .filter((rel) => !SKIP_PATH_PATTERNS.some((pattern) => pattern.test(rel)));
}

describe("Bun-native idiom fixtures", () => {
  test("flags the old sleep, randomUUID, and padStart-hex patterns", () => {
    const setTimeoutSleep =
      "const sleep = (ms) => new Promise(r => setTimeout(r, ms));\n";
    const bunSleep =
      "const sleep = (ms: number): Promise<void> => Bun.sleep(ms);\n";
    const functionSleep =
      "function sleep(milliseconds: number): Promise<void> {\n  return Bun.sleep(milliseconds);\n}\n";
    const injectedDefault =
      "const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));\n";
    const direct =
      "const sleep = options.sleep ?? Bun.sleep;\nawait Bun.sleep(10);\n";
    const zeroDelay =
      "const sleep = (ms: number): Promise<void> =>\n  ms <= 0 ? Promise.resolve() : Bun.sleep(ms);\n";

    expect(findSleepWrappers(setTimeoutSleep, "sample.ts")).toEqual([
      { line: 1 },
    ]);
    expect(findSleepWrappers(bunSleep, "sample.ts")).toEqual([{ line: 1 }]);
    expect(findSleepWrappers(functionSleep, "sample.ts")).toEqual([
      { line: 1 },
    ]);
    expect(findSleepWrappers(injectedDefault, "sample.ts")).toEqual([
      { line: 1 },
    ]);
    expect(findSleepWrappers(direct, "sample.ts")).toEqual([]);
    expect(findSleepWrappers(zeroDelay, "sample.ts")).toEqual([{ line: 1 }]);
    expect(
      findSleepWrappers(
        "const delay = (ms: number) => Bun.sleep(ms);\n",
        "sample.ts",
      ),
    ).toEqual([{ line: 1 }]);
    expect(
      findSleepWrappers(
        "handler: () => Bun.sleep(500),\nconst settle = () => Bun.sleep(20);\n",
        "sample.ts",
      ),
    ).toEqual([]);
    expect(
      findSleepWrappers(
        "sleep: async (ms: number) => {\n  waits.push(ms);\n  await Bun.sleep(15);\n},\n",
        "sample.ts",
      ),
    ).toEqual([]);

    expect(
      findRandomUuidImports(
        'import { randomUUID } from "node:crypto";\n',
        "sample.ts",
      ),
    ).toEqual([{ line: 1 }]);
    expect(
      findRandomUuidImports(
        'import { randomUUID } from "crypto";\n',
        "sample.ts",
      ),
    ).toEqual([{ line: 1 }]);
    expect(
      findRandomUuidImports(
        'import { timingSafeEqual } from "node:crypto";\nconst id = crypto.randomUUID();\n',
        "sample.ts",
      ),
    ).toEqual([]);

    const padStartHex = `byte.toString(16)${".pad"}Start(2, "0")`;
    expect(findPadStartByteHex(`hex += ${padStartHex};\n`)).toEqual([
      { line: 1 },
    ]);
    expect(findPadStartByteHex("return digest.toHex();\n")).toEqual([]);
    expect(findPadStartByteHex('n.toString(16).padStart(6, "0")\n')).toEqual(
      [],
    );
  });
});

const REPO_SCAN_TIMEOUT_MS = 30_000;

describe("Bun-native idiom repo policy", () => {
  test(
    "no new sleep wrappers, node:crypto randomUUID imports, or padStart byte-hex loops",
    () => {
      const locked = artifactLockedPaths();
      const unexpected: string[] = [];
      const seenAllowed = new Set<string>();

      for (const rel of trackedSources()) {
        const abs = join(ROOT, rel);
        if (!existsSync(abs)) continue;
        const source = readFileSync(abs, "utf8");
        const hits = [
          ...findSleepWrappers(source, rel),
          ...findRandomUuidImports(source, rel),
          ...findPadStartByteHex(source),
        ];
        if (hits.length === 0) continue;
        if (rel in ALLOWED_HITS || locked.has(rel)) {
          seenAllowed.add(rel);
          continue;
        }
        for (const hit of hits) unexpected.push(`${rel}:${hit.line}`);
      }

      expect(unexpected).toEqual([]);
      const stale = Object.keys(ALLOWED_HITS).filter(
        (key) => !seenAllowed.has(key),
      );
      expect(stale).toEqual([]);
    },
    REPO_SCAN_TIMEOUT_MS,
  );
});
