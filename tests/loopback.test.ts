import { describe, expect, test } from "bun:test";
import path from "node:path";
import ts from "typescript";
import { LoopbackAddress } from "../lib/loopback.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { hasCommand } from "./fixtures.ts";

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

// The repo-wide scan below needs `git` on PATH. In a tarball/no-git
// environment it skips instead of failing: an absent tool is an environment
// fact, not a loopback-policy violation. (Shared probe from tests/fixtures.ts,
// evaluated once at module load.)
const hasGit = hasCommand("git");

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
  test.each([
    { address: "127.0.0.1" },
    { address: "::1" },
    { address: "0:0:0:0:0:0:0:1" },
    { address: "::ffff:127.0.0.1" },
  ])("accepts exact loopback peer $address", ({ address }) => {
    expect(LoopbackAddress.isPeer(address)).toBe(true);
  });

  test.each([
    { address: "127.0.0.2" },
    { address: "127.0.0.53" },
    { address: "127.1.2.3" },
    { address: "127.255.255.255" },
    { address: "::ffff:127.0.0.53" },
    { address: "::ffff:7f00:1" },
    { address: "::ffff:7fff:ffff" },
  ])("accepts 127.0.0.0/8 peer $address", ({ address }) => {
    expect(LoopbackAddress.isPeer(address)).toBe(true);
  });

  test.each([
    { label: "null", address: null },
    { label: "undefined", address: undefined },
    { label: "empty string", address: "" },
    { label: "space", address: " " },
    { label: "unspecified ::", address: "::" },
    { label: "unspecified 0.0.0.0", address: "0.0.0.0" },
    { label: "unspecified 0:0:0:0:0:0:0:0", address: "0:0:0:0:0:0:0:0" },
  ])("fails closed on $label", ({ address }) => {
    expect(LoopbackAddress.isPeer(address)).toBe(false);
  });

  test.each([
    { address: "127.0.0.256" },
    { address: "127.0.0.-1" },
    { address: "127.256.0.1" },
    { address: "127.0.0" },
    { address: "127.0.0.1.1" },
    { address: "127.0.0." },
    { address: ".127.0.0.1" },
    { address: "127.0.0.1/8" },
    { address: "127.0.0.0x1" },
    { address: "127.0.0.01" },
    { address: "127.0.0.1e0" },
    { address: "127.0.0.1 " },
    { address: " 127.0.0.1" },
    { address: "127.0.0.1\n" },
    { address: "127.0.0.١" },
    { address: "127.1" },
    { address: "2130706433" },
  ])("fails closed on malformed peer $address", ({ address }) => {
    expect(LoopbackAddress.isPeer(address)).toBe(false);
  });

  test.each([
    { address: "10.0.0.1" },
    { address: "192.168.1.92" },
    { address: "172.16.4.4" },
    { address: "203.0.113.7" },
    { address: "126.255.255.255" },
    { address: "128.0.0.1" },
    { address: "fe80::1" },
    { address: "::2" },
    { address: "::ffff:10.0.0.1" },
    { address: "::ffff:128.0.0.1" },
    { address: "::ffff:a00:1" },
    { address: "::ffff:7f00" },
    { address: "::ffff:" },
    { address: "::ffff:127.0.0.256" },
    { address: "::ffff:::ffff:127.0.0.1" },
  ])("fails closed on non-loopback peer $address", ({ address }) => {
    expect(LoopbackAddress.isPeer(address)).toBe(false);
  });

  test.each([
    { address: "localhost" },
    { address: "[::1]" },
    { address: "[::1]:4020" },
    { address: "127.0.0.1:4020" },
    { address: "::ffff:127.0.0.1 " },
    { address: "::FFFF:127.0.0.1" },
    { address: "127.0.0.1.evil.test" },
    { address: "evil.test" },
  ])("is an exact socket-fact check, rejects $address", ({ address }) => {
    expect(LoopbackAddress.isPeer(address)).toBe(false);
  });

  test.each([
    { label: "number 0", value: 0 },
    { label: "number 127", value: 127 },
    { label: "object", value: {} },
    { label: "array", value: [] },
    { label: "boolean", value: true },
    { label: "symbol", value: Symbol.iterator },
  ])("fails closed on non-string input ($label)", ({ value }) => {
    expect(LoopbackAddress.isPeer(value as unknown as string)).toBe(false);
  });

  test.each([
    { label: "NUL char", address: "\u0000" },
    { label: "lone surrogate", address: "\uD800" },
    { label: "four colons", address: "::::" },
    { label: "open bracket", address: "[" },
    { label: "close bracket", address: "]" },
    { label: "single colon", address: ":" },
  ])("never throws on $label", ({ address }) => {
    expect(() => LoopbackAddress.isPeer(address)).not.toThrow();
  });
});

describe("LoopbackAddress.isHostname", () => {
  test.each([
    { host: "localhost" },
    { host: "LOCALHOST" },
    { host: "localhost." },
    { host: " localhost " },
    { host: "127.0.0.1" },
    { host: "127.0.0.9" },
    { host: "127.255.0.254" },
    { host: "127.0.0.1." },
    { host: "::1" },
    { host: "[::1]" },
    { host: "0:0:0:0:0:0:0:1" },
    { host: "[0:0:0:0:0:0:0:1]" },
    { host: "::ffff:127.0.0.1" },
    { host: "[::ffff:127.0.0.1]" },
    { host: "[::ffff:7f00:1]" },
  ])("accepts loopback host $host", ({ host }) => {
    expect(LoopbackAddress.isHostname(host)).toBe(true);
  });

  test.each([
    { label: "null", host: null },
    { label: "undefined", host: undefined },
    { label: "empty string", host: "" },
    { label: "space", host: " " },
    { label: "single dot", host: "." },
    { label: "unspecified ::", host: "::" },
    { label: "unspecified [::]", host: "[::]" },
    { label: "unspecified 0.0.0.0", host: "0.0.0.0" },
    { label: "unspecified [0.0.0.0]", host: "[0.0.0.0]" },
  ])("fails closed on $label host", ({ host }) => {
    expect(LoopbackAddress.isHostname(host)).toBe(false);
  });

  test.each([
    { host: "127.0.0.256" },
    { host: "127.0.0.-1" },
    { host: "127.0.0" },
    { host: "127.0.0.1.1" },
    { host: "127.0.0.01" },
    { host: "127.0.0.x" },
    { host: "127.1" },
  ])("fails closed on malformed host $host", ({ host }) => {
    expect(LoopbackAddress.isHostname(host)).toBe(false);
  });

  test.each([
    { host: "localhost.evil.test" },
    { host: "evil-localhost" },
    { host: "xlocalhost" },
    { host: "foo.localhost" },
    { host: "127.0.0.1.evil.test" },
    { host: "evil.test.127.0.0.1" },
    { host: "127.0.0.1@evil.test" },
    { host: "localhost@evil.test" },
    { host: "localhost.." },
    { host: "..localhost" },
    { host: "portal.example" },
  ])("fails closed on spoofed host $host", ({ host }) => {
    expect(LoopbackAddress.isHostname(host)).toBe(false);
  });

  test.each([
    { host: "10.0.0.1" },
    { host: "::ffff:10.0.0.1" },
    { host: "[::ffff:10.0.0.1]" },
    { host: "[::2]" },
    { host: "[::1" },
    { host: "::1]" },
    { host: "[[::1]]" },
    { host: "[localhost]" },
    { host: "[127.0.0.1]" },
    { host: "[]" },
  ])("fails closed on non-loopback host $host", ({ host }) => {
    expect(LoopbackAddress.isHostname(host)).toBe(false);
  });

  test.each([
    { label: "number 0", value: 0 },
    { label: "object", value: {} },
    { label: "array", value: [] },
    { label: "boolean false", value: false },
  ])("fails closed on non-string host input ($label)", ({ value }) => {
    expect(LoopbackAddress.isHostname(value as unknown as string)).toBe(false);
  });
});

describe("LoopbackAddress.isHostHeader", () => {
  test.each([
    { header: "localhost" },
    { header: "localhost:4021" },
    { header: "127.0.0.1" },
    { header: "127.0.0.1:1" },
    { header: "127.0.0.1:65535" },
    { header: "127.0.0.2:8080" },
    { header: "[::1]" },
    { header: "[::1]:4021" },
    { header: "::1" },
    { header: " LocalHost:4021 " },
  ])("accepts loopback header $header", ({ header }) => {
    expect(LoopbackAddress.isHostHeader(header)).toBe(true);
  });

  test.each([
    { label: "null", header: null },
    { label: "undefined", header: undefined },
    { label: "empty string", header: "" },
    { label: "space", header: " " },
    { label: "bare colon", header: ":" },
    { label: "colon port only", header: ":4021" },
  ])("fails closed on $label header", ({ header }) => {
    expect(LoopbackAddress.isHostHeader(header)).toBe(false);
  });

  test.each([
    { header: "localhost:" },
    { header: "localhost:0" },
    { header: "localhost:65536" },
    { header: "localhost:99999" },
    { header: "localhost:123456" },
    { header: "localhost:-1" },
    { header: "localhost:abc" },
    { header: "localhost:80:80" },
    { header: "127.0.0.1:" },
    { header: "[::1]:" },
    { header: "[::1]:0" },
    { header: "[::1]:70000" },
    { header: "[::1]:x" },
    { header: "[::1]x" },
    { header: "[::1" },
  ])("fails closed on invalid-port header $header", ({ header }) => {
    expect(LoopbackAddress.isHostHeader(header)).toBe(false);
  });

  test.each([
    { header: "0.0.0.0" },
    { header: "0.0.0.0:4021" },
    { header: "[::]:4021" },
    { header: "::" },
    { header: "evil.test" },
    { header: "evil.test:4021" },
    { header: "localhost.evil.test" },
    { header: "localhost.evil.test:4021" },
    { header: "127.0.0.1.evil.test:4021" },
    { header: "127.0.0.256:4021" },
    { header: "10.0.0.1:4021" },
    { header: "[::ffff:10.0.0.1]:4021" },
    { header: "localhost@evil.test" },
  ])("fails closed on non-loopback header $header", ({ header }) => {
    expect(LoopbackAddress.isHostHeader(header)).toBe(false);
  });
});

describe("LoopbackAddress.isOrigin", () => {
  test.each([
    { origin: "http://localhost" },
    { origin: "http://localhost:4021" },
    { origin: "https://localhost:4021" },
    { origin: "http://127.0.0.1:4021" },
    { origin: "http://127.0.0.2:4021" },
    { origin: "http://[::1]:4021" },
    { origin: "https://[::1]" },
    { origin: "http://LOCALHOST:4021/path?q=1" },
  ])("accepts loopback origin $origin", ({ origin }) => {
    expect(LoopbackAddress.isOrigin(origin)).toBe(true);
  });

  test.each([
    { label: "null", origin: null },
    { label: "undefined", origin: undefined },
    { label: "empty string", origin: "" },
    { label: "string null", origin: "null" },
    { label: "bare host", origin: "localhost" },
    { label: "scheme-relative", origin: "//localhost" },
    { label: "file scheme", origin: "file://localhost/etc" },
    { label: "ftp scheme", origin: "ftp://localhost" },
    { label: "ws scheme", origin: "ws://localhost:4021" },
    { label: "extension scheme", origin: "chrome-extension://localhost" },
    { label: "not a url", origin: "not a url" },
  ])("fails closed on $label origin", ({ origin }) => {
    expect(LoopbackAddress.isOrigin(origin)).toBe(false);
  });

  test.each([
    { origin: "http://evil.test" },
    { origin: "http://localhost.evil.test" },
    { origin: "http://localhost@evil.test" },
    { origin: "http://127.0.0.1@evil.test" },
    { origin: "http://127.0.0.1.evil.test" },
    { origin: "http://evil.test#@localhost" },
    { origin: "http://evil.test/localhost" },
    { origin: "http://0.0.0.0:4021" },
    { origin: "http://[::]:4021" },
    { origin: "http://10.0.0.1:4021" },
    { origin: "http://[::ffff:10.0.0.1]:4021" },
  ])("fails closed on spoofed origin $origin", ({ origin }) => {
    expect(LoopbackAddress.isOrigin(origin)).toBe(false);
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

  test.skipIf(!hasGit)(
    "no tracked production file hand-rolls a loopback check outside lib/loopback.ts",
    async () => {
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
    },
  );
});
