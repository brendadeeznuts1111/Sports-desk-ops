import { describe, expect, test } from "bun:test";
import path from "node:path";
import ts from "typescript";
import { LoopbackAddress } from "../lib/loopback.ts";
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
const LOOPBACK_LITERALS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0:0:0:0:0:0:0:1",
  "::ffff:127.0.0.1",
]);
// Files that own or configure an explicit host-list data structure rather than a loopback check:
// - `lib/loopback.ts`: the SSOT itself.
// - `lib/api_base_validate.ts`: configurable `ApiBasePolicy.development.hosts` data table.
// - `lib/f402_document_proxy_client.ts`: intentionally exact 3-host plain-HTTP allowlist (rejects 127.0.0.2 by contract).
// - `scripts/audit_hostnames.ts`: hostname classifier table mapping local dev names (including `0.0.0.0` and `sportsdesk_backend`).
// - `packages/nsh-desk/desk_model.ts`: standalone NSH desktop bundle (cannot import root `lib/`).
// - `packages/ui/src/config/dashboard.ts`: standalone browser workspace package (cannot import root `lib/`).
const ALLOWED_LOOPBACK_LITERAL_FILES: ReadonlySet<string> = new Set([
  "lib/loopback.ts",
  "lib/api_base_validate.ts",
  "lib/f402_document_proxy_client.ts",
  "scripts/audit_hostnames.ts",
  "packages/nsh-desk/desk_model.ts",
  "packages/ui/src/config/dashboard.ts",
]);

function extractLoopbackEqualityLiteral(node: ts.Expression): string | null {
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
      node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
  ) {
    for (const side of [node.left, node.right]) {
      if (ts.isStringLiteralLike(side)) {
        const val = side.text.toLowerCase();
        if (LOOPBACK_LITERALS.has(val)) return val;
      }
    }
  }
  return null;
}

function collectChainLoopbackLiterals(
  node: ts.BinaryExpression,
  op: ts.SyntaxKind,
  found: Set<string>,
): void {
  for (const side of [node.left, node.right]) {
    if (ts.isParenthesizedExpression(side)) {
      const inner = side.expression;
      if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === op) {
        collectChainLoopbackLiterals(inner, op, found);
        continue;
      }
      const lit = extractLoopbackEqualityLiteral(inner);
      if (lit !== null) found.add(lit);
      continue;
    }
    if (ts.isBinaryExpression(side) && side.operatorToken.kind === op) {
      collectChainLoopbackLiterals(side, op, found);
      continue;
    }
    const lit = extractLoopbackEqualityLiteral(side);
    if (lit !== null) found.add(lit);
  }
}

export function findHandRolledLoopbackChecks(
  sourceText: string,
  fileName: string,
): { readonly line: number; readonly kind: string }[] {
  if (!sourceText.includes("127.0.0.1") && !sourceText.includes("::1")) {
    return [];
  }
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.ESNext,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const hits: { readonly line: number; readonly kind: string }[] = [];
  const seenLines = new Set<number>();
  const record = (node: ts.Node, kind: string): void => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    if (seenLines.has(line)) return;
    seenLines.add(line);
    hits.push({ line, kind });
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    ) {
      const op = node.operatorToken.kind;
      const parentIsSameOp =
        ts.isBinaryExpression(node.parent) &&
        node.parent.operatorToken.kind === op;
      if (!parentIsSameOp) {
        const found = new Set<string>();
        collectChainLoopbackLiterals(node, op, found);
        if (found.size >= 2) {
          record(
            node,
            `hand-rolled loopback comparison (${[...found].sort().join(", ")})`,
          );
        }
      }
    } else if (ts.isArrayLiteralExpression(node)) {
      const found = new Set<string>();
      for (const el of node.elements) {
        if (ts.isStringLiteralLike(el)) {
          const val = el.text.toLowerCase();
          if (LOOPBACK_LITERALS.has(val)) found.add(val);
        }
      }
      if (found.size >= 2) {
        record(
          node,
          `hand-rolled loopback host list (${[...found].sort().join(", ")})`,
        );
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

describe("LoopbackAddress.isPeer", () => {
  test("accepts the exact loopback peer addresses", () => {
    for (const address of [
      "127.0.0.1",
      "::1",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(true);
    }
  });

  test("accepts the rest of 127.0.0.0/8 with canonical octets", () => {
    for (const address of [
      "127.0.0.2",
      "127.0.0.53",
      "127.1.2.3",
      "127.255.255.255",
      "::ffff:127.0.0.53",
      "::ffff:7f00:1",
      "::ffff:7fff:ffff",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(true);
    }
  });

  test("fails closed on a missing, empty or unspecified address", () => {
    for (const address of [
      null,
      undefined,
      "",
      " ",
      "::",
      "0.0.0.0",
      "0:0:0:0:0:0:0:0",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(false);
    }
  });

  test("fails closed on malformed or out-of-range octets", () => {
    for (const address of [
      "127.0.0.256",
      "127.0.0.-1",
      "127.256.0.1",
      "127.0.0",
      "127.0.0.1.1",
      "127.0.0.",
      ".127.0.0.1",
      "127.0.0.1/8",
      "127.0.0.0x1",
      "127.0.0.01",
      "127.0.0.1e0",
      "127.0.0.1 ",
      " 127.0.0.1",
      "127.0.0.1\n",
      "127.0.0.١",
      "127.1",
      "2130706433",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(false);
    }
  });

  test("fails closed on non-loopback peers and IPv4-mapped non-loopback", () => {
    for (const address of [
      "10.0.0.1",
      "192.168.1.92",
      "172.16.4.4",
      "203.0.113.7",
      "126.255.255.255",
      "128.0.0.1",
      "fe80::1",
      "::2",
      "::ffff:10.0.0.1",
      "::ffff:128.0.0.1",
      "::ffff:a00:1",
      "::ffff:7f00",
      "::ffff:",
      "::ffff:127.0.0.256",
      "::ffff:::ffff:127.0.0.1",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(false);
    }
  });

  test("is an exact socket-fact check: no hostnames, brackets, case or suffix tricks", () => {
    for (const address of [
      "localhost",
      "[::1]",
      "[::1]:4020",
      "127.0.0.1:4020",
      "::ffff:127.0.0.1 ",
      "::FFFF:127.0.0.1",
      "127.0.0.1.evil.test",
      "evil.test",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(false);
    }
  });

  test("fails closed on non-string input", () => {
    for (const value of [0, 127, {}, [], true, Symbol.iterator]) {
      expect(LoopbackAddress.isPeer(value as unknown as string)).toBe(false);
    }
  });

  test("never throws", () => {
    for (const address of ["\u0000", "\uD800", "::::", "[", "]", ":"]) {
      expect(() => LoopbackAddress.isPeer(address)).not.toThrow();
    }
  });
});

describe("LoopbackAddress.isHostname", () => {
  test("accepts localhost, the 127.0.0.0/8 family and ::1 in every spelling", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "localhost.",
      " localhost ",
      "127.0.0.1",
      "127.0.0.9",
      "127.255.0.254",
      "127.0.0.1.",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "[0:0:0:0:0:0:0:1]",
      "::ffff:127.0.0.1",
      "[::ffff:127.0.0.1]",
      "[::ffff:7f00:1]",
    ]) {
      expect(LoopbackAddress.isHostname(host)).toBe(true);
    }
  });

  test("fails closed on empty, missing and unspecified hosts", () => {
    for (const host of [
      null,
      undefined,
      "",
      " ",
      ".",
      "::",
      "[::]",
      "0.0.0.0",
      "[0.0.0.0]",
    ]) {
      expect(LoopbackAddress.isHostname(host)).toBe(false);
    }
  });

  test("fails closed on malformed octets", () => {
    for (const host of [
      "127.0.0.256",
      "127.0.0.-1",
      "127.0.0",
      "127.0.0.1.1",
      "127.0.0.01",
      "127.0.0.x",
      "127.1",
    ]) {
      expect(LoopbackAddress.isHostname(host)).toBe(false);
    }
  });

  test("fails closed on spoofed prefixes and suffixes", () => {
    for (const host of [
      "localhost.evil.test",
      "evil-localhost",
      "xlocalhost",
      "foo.localhost",
      "127.0.0.1.evil.test",
      "evil.test.127.0.0.1",
      "127.0.0.1@evil.test",
      "localhost@evil.test",
      "localhost..",
      "..localhost",
      "portal.example",
    ]) {
      expect(LoopbackAddress.isHostname(host)).toBe(false);
    }
  });

  test("fails closed on non-loopback and half-bracketed hosts", () => {
    for (const host of [
      "10.0.0.1",
      "::ffff:10.0.0.1",
      "[::ffff:10.0.0.1]",
      "[::2]",
      "[::1",
      "::1]",
      "[[::1]]",
      "[localhost]",
      "[127.0.0.1]",
      "[]",
    ]) {
      expect(LoopbackAddress.isHostname(host)).toBe(false);
    }
  });

  test("fails closed on non-string input", () => {
    for (const value of [0, {}, [], false]) {
      expect(LoopbackAddress.isHostname(value as unknown as string)).toBe(
        false,
      );
    }
  });
});

describe("LoopbackAddress.isHostHeader", () => {
  test("accepts loopback hosts with and without a valid port", () => {
    for (const header of [
      "localhost",
      "localhost:4021",
      "127.0.0.1",
      "127.0.0.1:1",
      "127.0.0.1:65535",
      "127.0.0.2:8080",
      "[::1]",
      "[::1]:4021",
      "::1",
      " LocalHost:4021 ",
    ]) {
      expect(LoopbackAddress.isHostHeader(header)).toBe(true);
    }
  });

  test("fails closed on missing or empty headers", () => {
    for (const header of [null, undefined, "", " ", ":", ":4021"]) {
      expect(LoopbackAddress.isHostHeader(header)).toBe(false);
    }
  });

  test("fails closed on invalid ports", () => {
    for (const header of [
      "localhost:",
      "localhost:0",
      "localhost:65536",
      "localhost:99999",
      "localhost:123456",
      "localhost:-1",
      "localhost:abc",
      "localhost:80:80",
      "127.0.0.1:",
      "[::1]:",
      "[::1]:0",
      "[::1]:70000",
      "[::1]:x",
      "[::1]x",
      "[::1",
    ]) {
      expect(LoopbackAddress.isHostHeader(header)).toBe(false);
    }
  });

  test("fails closed on non-loopback, unspecified and spoofed hosts", () => {
    for (const header of [
      "0.0.0.0",
      "0.0.0.0:4021",
      "[::]:4021",
      "::",
      "evil.test",
      "evil.test:4021",
      "localhost.evil.test",
      "localhost.evil.test:4021",
      "127.0.0.1.evil.test:4021",
      "127.0.0.256:4021",
      "10.0.0.1:4021",
      "[::ffff:10.0.0.1]:4021",
      "localhost@evil.test",
    ]) {
      expect(LoopbackAddress.isHostHeader(header)).toBe(false);
    }
  });
});

describe("LoopbackAddress.isOrigin", () => {
  test("accepts http and https loopback origins", () => {
    for (const origin of [
      "http://localhost",
      "http://localhost:4021",
      "https://localhost:4021",
      "http://127.0.0.1:4021",
      "http://127.0.0.2:4021",
      "http://[::1]:4021",
      "https://[::1]",
      "http://LOCALHOST:4021/path?q=1",
    ]) {
      expect(LoopbackAddress.isOrigin(origin)).toBe(true);
    }
  });

  test("fails closed on missing, malformed and non-http origins", () => {
    for (const origin of [
      null,
      undefined,
      "",
      "null",
      "localhost",
      "//localhost",
      "file://localhost/etc",
      "ftp://localhost",
      "ws://localhost:4021",
      "chrome-extension://localhost",
      "not a url",
    ]) {
      expect(LoopbackAddress.isOrigin(origin)).toBe(false);
    }
  });

  test("fails closed on non-loopback and spoofed origins", () => {
    for (const origin of [
      "http://evil.test",
      "http://localhost.evil.test",
      "http://localhost@evil.test",
      "http://127.0.0.1@evil.test",
      "http://127.0.0.1.evil.test",
      "http://evil.test#@localhost",
      "http://evil.test/localhost",
      "http://0.0.0.0:4021",
      "http://[::]:4021",
      "http://10.0.0.1:4021",
      "http://[::ffff:10.0.0.1]:4021",
    ]) {
      expect(LoopbackAddress.isOrigin(origin)).toBe(false);
    }
  });
});

describe("LoopbackAddress", () => {
  test("exposes an immutable-by-contract exact peer address list", () => {
    expect([...LoopbackAddress.PEER_ADDRESSES].sort()).toEqual([
      "0:0:0:0:0:0:0:1",
      "127.0.0.1",
      "::1",
      "::ffff:127.0.0.1",
    ]);
  });

  test("AST detector catches hand-rolled loopback checks and host sets", () => {
    const sample = [
      'const a = host === "localhost" || host === "127.0.0.1";',
      'const b = host !== "127.0.0.1" && host !== "[::1]";',
      'const c = new Set(["127.0.0.1", "localhost", "::1"]);',
      'const ok = host === "127.0.0.1";',
      "void a; void b; void c; void ok;",
    ].join("\n");
    const hits = findHandRolledLoopbackChecks(sample, "sample.ts");
    expect(hits.map((h) => h.line)).toEqual([1, 2, 3]);
  });

  test("no tracked production file hand-rolls a loopback check outside lib/loopback.ts", async () => {
    const violations: string[] = [];
    for (const file of listTrackedProductionFiles()) {
      if (ALLOWED_LOOPBACK_LITERAL_FILES.has(file)) continue;
      const text = await Bun.file(path.join(REPO_ROOT, file)).text();
      for (const hit of findHandRolledLoopbackChecks(text, file)) {
        violations.push(
          `${file}:${hit.line}: ${hit.kind} — use LoopbackAddress from lib/loopback.ts`,
        );
      }
    }
    expect(violations).toEqual([]);
  });
});
