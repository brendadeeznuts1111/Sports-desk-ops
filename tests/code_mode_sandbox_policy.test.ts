import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import ts from "typescript";
import {
  CodeModeRunner,
  createSportsdeskCodeModeHostRunner,
} from "../lib/code_mode.ts";
import { runGuestCell } from "../lib/quickjs_code_mode.ts";
import { createDeskMcpServer } from "../scripts/mcp_desk_server.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

const FORBIDDEN_SANDBOX_GLOBALS = [
  "fetch",
  "WebSocket",
  "XMLHttpRequest",
  "Bun",
  "Deno",
  "process",
  "require",
  "module",
  "fs",
  "env",
] as const;

const DYNAMIC_CONSTRUCTOR_NAMES = new Set([
  "Function",
  "AsyncFunction",
  "GeneratorFunction",
  "AsyncGeneratorFunction",
]);

/**
 * Zero production modules are permitted to perform host-realm string codegen
 * (`eval`, `new Function`, `AsyncFunction`, `node:vm`). All dynamic guest/oracle
 * execution runs inside the isolated QuickJS WASM sandbox.
 */
const HOST_REALM_CODEGEN_ALLOWLIST = new Set<string>([]);

const PRODUCTION_ROOTS = [
  "lib",
  "scripts",
  "cli",
  "services",
  "src",
  "packages",
  "workers",
  "bin",
] as const;

function isProductionFile(relPath: string): boolean {
  if (!/\.(?:ts|tsx|js|mjs|cjs)$/u.test(relPath)) return false;
  if (/(?:^|\/)(?:tests?|__tests__|fixtures?)(?:\/|$)/u.test(relPath)) {
    return false;
  }
  if (/\.(?:test|spec)\./u.test(relPath)) return false;
  if (
    /(?:^|\/)(?:node_modules|dist|coverage|\.git|\.worktrees|\.agents|\.ci|scratch)(?:\/|$)/iu.test(
      relPath,
    )
  ) {
    return false;
  }
  return PRODUCTION_ROOTS.some(
    (root) => relPath === root || relPath.startsWith(`${root}/`),
  );
}

function walkAst(node: ts.Node, visit: (current: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walkAst(child, visit));
}

function findHostRealmEvalViolations(
  relPath: string,
  sourceText: string,
): string[] {
  const scriptKind = relPath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : relPath.endsWith(".ts")
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const violations: string[] = [];

  walkAst(sourceFile, (node) => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      DYNAMIC_CONSTRUCTOR_NAMES.has(node.expression.text)
    ) {
      violations.push(`${relPath}: new ${node.expression.text}(...)`);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === "eval" ||
        DYNAMIC_CONSTRUCTOR_NAMES.has(node.expression.text))
    ) {
      violations.push(`${relPath}: ${node.expression.text}(...)`);
    }
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      (node.moduleSpecifier.text === "node:vm" ||
        node.moduleSpecifier.text === "vm")
    ) {
      violations.push(
        `${relPath}: import from '${node.moduleSpecifier.text}' host-realm vm`,
      );
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length === 1 &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0]) &&
      (node.arguments[0].text === "node:vm" || node.arguments[0].text === "vm")
    ) {
      violations.push(
        `${relPath}: require('${node.arguments[0].text}') host-realm vm`,
      );
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "constructor" &&
      ts.isCallExpression(node.expression) &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      ts.isIdentifier(node.expression.expression.expression) &&
      node.expression.expression.expression.text === "Object" &&
      node.expression.expression.name.text === "getPrototypeOf" &&
      node.expression.arguments.some(
        (arg) => ts.isFunctionExpression(arg) || ts.isArrowFunction(arg),
      )
    ) {
      violations.push(
        `${relPath}: Object.getPrototypeOf(fn).constructor dynamic host codegen`,
      );
    }
  });

  return violations;
}

describe("code-mode sandbox & host-realm eval repo policy", () => {
  test("production modules ban AsyncFunction/Function/eval/node:vm host-realm execution with zero allowlisted files", () => {
    const proc = Bun.spawnSync(["git", "ls-files"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const trackedFiles = proc.stdout
      .toString()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && isProductionFile(line));

    expect(trackedFiles.length).toBeGreaterThan(50);

    const violations: string[] = [];
    for (const relPath of trackedFiles) {
      if (HOST_REALM_CODEGEN_ALLOWLIST.has(relPath)) continue;
      const sourceText = readFileSync(join(REPO_ROOT, relPath), "utf8");
      violations.push(...findHostRealmEvalViolations(relPath, sourceText));
    }

    // Zero production modules may be allowlisted for host-realm codegen.
    expect(HOST_REALM_CODEGEN_ALLOWLIST.size).toBe(0);
    expect(violations).toEqual([]);
  }, 30_000);

  test("CodeModeRunner and createSportsdeskCodeModeHostRunner execute guest code in an isolated sandbox with no network/fs/env globals", async () => {
    const probeScript = `
        const globals = {};
        for (const name of ${JSON.stringify(FORBIDDEN_SANDBOX_GLOBALS)}) {
          globals[name] = typeof globalThis[name];
        }
        return {
          globals,
          hasTools: typeof tools === "object",
          hasMcp: typeof mcp === "object",
        };
      `;

    for (const runner of [
      new CodeModeRunner(),
      createSportsdeskCodeModeHostRunner(),
    ]) {
      const res = await runner.execute<{
        globals: Record<string, string>;
        hasTools: boolean;
        hasMcp: boolean;
      }>(probeScript);
      expect(res.success).toBe(true);
      expect(res.result?.hasTools).toBe(true);
      expect(res.result?.hasMcp).toBe(true);
      for (const name of FORBIDDEN_SANDBOX_GLOBALS) {
        expect(res.result?.globals[name]).toBe("undefined");
      }
    }
  }, 30_000);

  test("CodeModeRunner enforces timeouts, call budgets, output caps, fail-closed tools, redaction, and read_json_file confinement", async () => {
    const runner = new CodeModeRunner();
    runner.registerTool({
      name: "leaky",
      description: "Throws error containing secret and placeholder home path",
      handler: async () => {
        throw new Error(
          "failed Bearer leaked-secret-token-424242 at /Users/operator/.env and /home/ci/token.json",
        );
      },
    });
    runner.registerTool({
      name: "big",
      description: "Returns large payload",
      handler: () => ({ data: "a".repeat(2048) }),
    });

    // Unknown tool fails closed.
    const unknown = await runner.execute(
      `return await tools.not_registered();`,
    );
    expect(unknown.success).toBe(false);
    expect(unknown.error?.message).toContain("ERR_CODE_MODE_TOOL_NOT_FOUND");

    // Error redaction (placeholder paths only).
    const leaked = await runner.execute(`return await tools.leaky();`);
    expect(leaked.success).toBe(false);
    expect(leaked.error?.message).not.toContain("leaked-secret-token-424242");
    expect(leaked.error?.message).not.toContain("/Users/operator/.env");
    expect(leaked.error?.message).not.toContain("/home/ci/token.json");
    expect(leaked.error?.message).toContain("Bearer [REDACTED]");
    expect(leaked.error?.message).toContain("[REDACTED_PATH]");

    // Output byte cap fails closed.
    const capped = await runner.execute(`return await tools.big();`, {
      maxOutputBytes: 256,
    });
    expect(capped.success).toBe(false);
    expect(capped.error?.code).toBe("ERR_CODE_MODE_OUTPUT_TOO_LARGE");

    // CPU infinite loop interrupted by QuickJS deadline.
    const hung = await runner.execute(`while (true) {}`, { timeoutMs: 80 });
    expect(hung.success).toBe(false);
    expect(hung.error?.message).toContain("ERR_CODE_MODE_TIMEOUT");

    // read_json_file confinement on desk host runner (including secret filenames
    // and non-existent leaves under symlinked parent directories).
    const deskRunner = createSportsdeskCodeModeHostRunner();
    for (const badPath of [
      "../package.json",
      "/etc/passwd",
      "/Users/operator/secret.json",
      "/home/ci/.env",
      "package.json",
      "docs/engineering-standards.md",
      "data/secret-token.json",
      "data/auth.json",
      "data/cookies.json",
      "data/session.json",
      "data/id_rsa.json",
    ]) {
      const res = await deskRunner.execute(
        `return await tools.read_json_file({ path: ${JSON.stringify(badPath)} });`,
      );
      expect(res.success).toBe(false);
      expect(res.error?.message).toContain("ERR_CODE_MODE_PATH_FORBIDDEN");
    }

    // Symlink parent escape for a non-existent file must fail closed on both
    // read_json_file and sportsdesk_terminal_profile.
    const externalTmp = mkdtempSync(join(tmpdir(), "path-guard-escape-"));
    const scratchDir = resolve(REPO_ROOT, "scratch");
    mkdirSync(scratchDir, { recursive: true });
    const symlinkName = `.tmp-escape-link-${process.pid}-${Date.now()}`;
    const symlinkPath = join(scratchDir, symlinkName);
    symlinkSync(externalTmp, symlinkPath);
    const client = new Client({
      name: "path-guard-policy-test",
      version: "1.0.0",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const deskServer = createDeskMcpServer();
    await Promise.all([
      deskServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const symlinkJson = await deskRunner.execute(
        `return await tools.read_json_file({ path: ${JSON.stringify(`scratch/${symlinkName}/missing.json`)} });`,
      );
      expect(symlinkJson.success).toBe(false);
      expect(symlinkJson.error?.message).toContain(
        "ERR_CODE_MODE_PATH_FORBIDDEN",
      );

      for (const badDb of [
        "/etc/passwd",
        "/Users/operator/secret.sqlite",
        "../package.json",
        "package.json",
        "scratch/secret-token.sqlite",
        "scratch/auth.sqlite",
        `scratch/${symlinkName}/missing.sqlite`,
      ]) {
        const res = await client.callTool({
          name: "sportsdesk_terminal_profile",
          arguments: { db: badDb },
        });
        expect(res.isError, `db=${badDb} should fail closed`).toBe(true);
        expect(JSON.stringify(res)).toContain("ERR_MCP_PATH_FORBIDDEN");
      }
    } finally {
      await client.close();
      rmSync(symlinkPath, { force: true });
      rmSync(externalTmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("QuickJS sandboxes share SSOT primitives, ban ctx.resolvePromise handle leaks, redact errors, and cap runGuestCell output", async () => {
    // 1. Static guard: QuickJS sandboxes must poll getPromiseState synchronously
    // (never ctx.resolvePromise, which leaks handles on timeout) and share one SSOT
    // describeRedactedGuestError helper.
    for (const relPath of [
      "lib/codemode_macro_sandbox.ts",
      "lib/quickjs_code_mode.ts",
    ]) {
      const source = readFileSync(join(REPO_ROOT, relPath), "utf8");
      expect(source, `${relPath} must not use resolvePromise`).not.toContain(
        ".resolvePromise(",
      );
      expect(
        source,
        `${relPath} must use QuickJsSandboxPrimitives instead of duplicating describeGuestError`,
      ).not.toContain("function describeGuestError(");
    }

    // 2. Runtime guard: runGuestCell redacts Bearer secrets & placeholder home paths.
    let redactedErr: unknown;
    try {
      await runGuestCell(
        `throw new Error("Bearer secret-guest-token-1234 at /Users/operator/.env and /home/ci/token.txt");`,
      );
    } catch (error) {
      redactedErr = error;
    }
    expect(redactedErr).toBeInstanceOf(Error);
    const msg = (redactedErr as Error).message;
    expect(msg).not.toContain("secret-guest-token-1234");
    expect(msg).not.toContain("/Users/operator/.env");
    expect(msg).not.toContain("/home/ci/token.txt");
    expect(msg).toContain("Bearer [REDACTED]");
    expect(msg).toContain("[REDACTED_PATH]");

    // 3. Runtime guard: runGuestCell enforces maxOutputBytes fail-closed.
    let sizeErr: unknown;
    try {
      await runGuestCell(`return { blob: "x".repeat(2048) };`, {
        maxOutputBytes: 256,
      });
    } catch (error) {
      sizeErr = error;
    }
    expect(sizeErr).toBeInstanceOf(Error);
    expect((sizeErr as Error).message).toContain(
      "ERR_CODE_MODE_OUTPUT_TOO_LARGE",
    );

    // 4. Runtime guard: hanging guest promise times out cleanly without JS_FreeRuntime abort.
    for (let i = 0; i < 3; i += 1) {
      let hangErr: unknown;
      try {
        await runGuestCell(`return new Promise(() => {});`, { timeoutMs: 25 });
      } catch (error) {
        hangErr = error;
      }
      expect(hangErr).toBeInstanceOf(Error);
      expect((hangErr as Error).message).toContain("exceeded 25ms");
    }
  }, 30_000);
});
