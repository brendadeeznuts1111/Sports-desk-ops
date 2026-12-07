/**
 * @file tests/shared_primitives_policy.test.ts
 * @description Unit tests + repo-wide AST policy for `isRecord` and `sha256Hex`.
 *
 * Prevents new local re-definitions of `isRecord` or `sha256Hex` outside the canonical SSOT
 * (`lib/shared_primitives.ts`) and the reasoned allowlist of semantically distinct, standalone,
 * browser-JS, or bet/cron/credential-boundary modules.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import { isRecord, sha256Hex } from "../lib/shared_primitives.ts";

const ROOT = join(import.meta.dir, "..");

const GUARDED_HELPERS = new Set(["isRecord", "sha256Hex"]);

/**
 * Reasoned allowlist of non-test files permitted to keep a local `isRecord` or `sha256Hex`
 * definition. Key format: `<repo-relative-path>::<helper-name>`.
 */
const ALLOWED_LOCAL_DEFINITIONS: Readonly<Record<string, string>> = {
  "docs/assets/live-ops.js::isRecord":
    "Browser bundle JS cannot import root TypeScript modules.",
  "dsh-plugin-security/client.js::isRecord":
    "Standalone DSH plugin browser script cannot import root lib/.",
  "dsh-plugin-sidebar/client.js::isRecord":
    "Standalone DSH plugin browser script cannot import root lib/.",
  "lib/auth.ts::sha256Hex":
    "Async WebCrypto Promise<string> helper on the auth/credentials boundary.",
  "lib/bridge_rollup_cron.ts::isRecord":
    "Cron/schedule module intentionally left untouched.",
  "lib/cookie_jar.ts::isRecord":
    "Intentionally accepts arrays (no !Array.isArray guard).",
  "lib/desk-parser.ts::isRecord":
    "Intentionally also rejects Date and Temporal instances.",
  "lib/f402_cdn_pin.ts::sha256Hex":
    "Async exported public API returning Promise<string>.",
  "lib/f402_hierarchy_hash.ts::sha256Hex":
    "Async exported public API returning Promise<string>.",
  "lib/f402_jwt.ts::isRecord":
    "Credential/JWT boundary intentionally left untouched.",
  "packages/backend/src/r2_pipeline.ts::isRecord":
    "Standalone workspace package cannot import root lib/.",
  "packages/nsh-desk/desk_model.ts::isRecord":
    "Standalone NSH Desk package cannot import root lib/.",
  "scripts/agent_tree_doctor.ts::sha256Hex":
    "Hashes a file path on disk (reads Bun.file(target)), not raw content.",
  "scripts/f402_session_doctor.ts::isRecord":
    "Session/credential boundary intentionally left untouched.",
  "scripts/f402_session_refresh.ts::isRecord":
    "Session/credential boundary intentionally left untouched.",
  "scripts/live_positions_cron.ts::sha256Hex":
    "Cron/schedule module intentionally left untouched.",
  "src/live_bets/resolve.ts::isRecord":
    "Bet-path module and intentionally accepts arrays (no !Array.isArray guard).",
  "src/live_bets/resolve.ts::sha256Hex":
    "Bet-path module returning branded Sha256Hex.",
  "workers/ppm-live-ticks/src/spandora_wire.ts::isRecord":
    "Standalone Cloudflare Worker cannot import root lib/.",
  "workers/ppm-live-ticks/src/spandora_wire.ts::sha256Hex":
    "Standalone Cloudflare Worker async WebCrypto helper (no Bun.CryptoHasher).",
};

const SKIP_PATH_PATTERNS: readonly RegExp[] = [
  /^lib\/shared_primitives\.ts$/,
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

export function findLocalHelperDefinitions(
  source: string,
  filePath: string,
): { name: string; line: number }[] {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const hits: { name: string; line: number }[] = [];

  const visit = (node: ts.Node): void => {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name !== undefined &&
      GUARDED_HELPERS.has(node.name.text)
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push({ name: node.name.text, line: line + 1 });
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      GUARDED_HELPERS.has(node.name.text) &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer))
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push({ name: node.name.text, line: line + 1 });
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return hits;
}

describe("lib/shared_primitives", () => {
  test("isRecord accepts plain objects and rejects null, arrays, and primitives", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord([1, 2])).toBe(false);
    expect(isRecord("str")).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord(true)).toBe(false);
  });

  test("sha256Hex hashes strings, Uint8Array, and Buffer to lowercase 64-char hex", () => {
    const emptyExpected =
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const abcExpected =
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(sha256Hex("")).toBe(emptyExpected);
    expect(sha256Hex("abc")).toBe(abcExpected);
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(abcExpected);
    expect(sha256Hex(Buffer.from("abc", "utf8"))).toBe(abcExpected);
  });
});

describe("shared primitives AST policy", () => {
  test("detects local function and arrow helper declarations without tripping on value bindings", () => {
    const src = [
      "const sha256Hex = computeDigest(bytes);",
      "function isRecord(v: unknown) { return Boolean(v); }",
      "const sha256HexFn = (s: string) => s;",
    ].join("\n");
    expect(findLocalHelperDefinitions(src, "sample.ts")).toEqual([
      { name: "isRecord", line: 2 },
    ]);
  });

  test("no new local isRecord or sha256Hex definitions exist outside lib/shared_primitives.ts and the allowlist", () => {
    const proc = Bun.spawnSync(["git", "ls-files"], {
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
      if (!source.includes("isRecord") && !source.includes("sha256Hex")) {
        continue;
      }
      for (const hit of findLocalHelperDefinitions(source, rel)) {
        const key = `${rel}::${hit.name}`;
        if (key in ALLOWED_LOCAL_DEFINITIONS) {
          seenAllowed.add(key);
        } else {
          unexpected.push(`${rel}:${hit.line} (${hit.name})`);
        }
      }
    }

    expect(unexpected).toEqual([]);
    const stale = Object.keys(ALLOWED_LOCAL_DEFINITIONS).filter(
      (k) => !seenAllowed.has(k),
    );
    expect(stale).toEqual([]);
  });
});
