import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CodemodeMacroSandbox,
  CodemodeSandboxError,
  MAX_CODEMODE_TOOL_CALLS_CEILING,
} from "../lib/codemode_macro_sandbox.ts";
import {
  CODEMODE_MACRO_TOOL_ALLOWLIST,
  MCP_COMMAND_MACROS,
  MCP_COMMAND_MACROS_SCHEMA_VERSION,
  MCP_COMMAND_MACRO_NAMES,
  McpCommandMacroRegistry,
} from "../lib/mcp_command_macros.ts";
import { createSportsdeskMcpServer } from "../lib/sportsdesk_mcp_server.ts";
import {
  DESK_MCP_CLOSED_TOOLS,
  DESK_MCP_TOOL_NAMES,
  createDeskMcpServer,
} from "../scripts/mcp_desk_server.ts";
import { createDxMcpServer } from "../scripts/mcp_dx_server.ts";

type ListedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

const FORBIDDEN_MACRO_TOOL_PATTERN =
  /(?:write|place|stage|hedge|telegram|send|cred|secret|token|password|keychain|deploy|capture|kill|cron|schedule|customer|downline|sharp|dev|security)/iu;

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

async function listToolsFromServer(server: McpServer): Promise<ListedTool[]> {
  const client = new Client({
    name: "mcp-command-macros-policy-test",
    version: "1.0.0",
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    const { tools } = await client.listTools();
    return tools;
  } finally {
    await client.close();
  }
}

describe("MCP command macros & codemode sandbox repo policy", () => {
  test("every registered macro only references tools in the explicit read-only allowlist", () => {
    expect(MCP_COMMAND_MACROS_SCHEMA_VERSION).toBe(1);
    expect(CODEMODE_MACRO_TOOL_ALLOWLIST.length).toBeGreaterThan(0);

    const deskToolSet = new Set<string>(DESK_MCP_TOOL_NAMES);
    const closedToolSet = new Set<string>(DESK_MCP_CLOSED_TOOLS);
    const allowlistSet = new Set<string>(CODEMODE_MACRO_TOOL_ALLOWLIST);

    // Allowlist must be strictly a subset of live read-only desk tools, never closed,
    // never recursive (`sportsdesk_macro`), and never touching forbidden write/secret paths.
    for (const toolName of CODEMODE_MACRO_TOOL_ALLOWLIST) {
      expect(deskToolSet.has(toolName)).toBe(true);
      expect(closedToolSet.has(toolName)).toBe(false);
      expect(toolName).not.toBe("sportsdesk_macro");
      expect(FORBIDDEN_MACRO_TOOL_PATTERN.test(toolName)).toBe(false);
      expect(McpCommandMacroRegistry.isAllowlistedTool(toolName)).toBe(true);
    }

    expect(MCP_COMMAND_MACROS.map((macro) => macro.name)).toEqual([
      ...MCP_COMMAND_MACRO_NAMES,
    ]);

    for (const macro of MCP_COMMAND_MACROS) {
      expect(macro.readOnly).toBe(true);
      expect(macro.version).toMatch(/^\d+\.\d+\.\d+$/u);
      expect(macro.allowedTools.length).toBeGreaterThan(0);
      expect(macro.maxToolCalls).toBeGreaterThan(0);
      expect(macro.maxToolCalls).toBeLessThanOrEqual(
        MAX_CODEMODE_TOOL_CALLS_CEILING,
      );
      expect(macro.timeoutMs).toBeGreaterThan(0);
      expect(macro.perCallTimeoutMs).toBeGreaterThan(0);
      expect(macro.perCallTimeoutMs).toBeLessThanOrEqual(macro.timeoutMs);
      expect(macro.maxOutputBytes).toBeGreaterThan(0);

      const macroToolSet = new Set<string>(macro.allowedTools);
      for (const toolName of macro.allowedTools) {
        expect(allowlistSet.has(toolName)).toBe(true);
        expect(closedToolSet.has(toolName)).toBe(false);
        expect(FORBIDDEN_MACRO_TOOL_PATTERN.test(toolName)).toBe(false);
      }

      // Every codemode.<tool> call in macro source must be in macro.allowedTools.
      const referencedTools = [
        ...macro.code.matchAll(/\bcodemode\.([A-Za-z0-9_]+)/gu),
      ].map((match) => match[1] as string);
      expect(referencedTools.length).toBeGreaterThan(0);
      for (const referenced of referencedTools) {
        expect(macroToolSet.has(referenced)).toBe(true);
        expect(allowlistSet.has(referenced)).toBe(true);
      }
    }
  }, 30_000);

  test("every MCP tool across sportsdesk-desk, sportsdesk-ops, and dx carries explicit readOnlyHint and destructiveHint annotations", async () => {
    const [deskTools, opsTools, dxTools] = await Promise.all([
      listToolsFromServer(createDeskMcpServer()),
      listToolsFromServer(createSportsdeskMcpServer()),
      listToolsFromServer(createDxMcpServer()),
    ]);

    for (const [serverName, tools] of [
      ["sportsdesk-desk", deskTools],
      ["sportsdesk-ops", opsTools],
      ["dx", dxTools],
    ] as const) {
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(
          typeof tool.annotations?.readOnlyHint,
          `${serverName}.${tool.name} missing readOnlyHint`,
        ).toBe("boolean");
        expect(
          typeof tool.annotations?.destructiveHint,
          `${serverName}.${tool.name} missing destructiveHint`,
        ).toBe("boolean");
      }
    }

    // All sportsdesk-desk and sportsdesk-ops tools (including sportsdesk_macro) must be read-only and non-destructive.
    for (const tool of [...deskTools, ...opsTools]) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }

    // Every allowlisted macro tool must be exposed as readOnlyHint=true, destructiveHint=false on sportsdesk-desk.
    const deskByName = new Map(deskTools.map((tool) => [tool.name, tool]));
    expect(deskByName.has("sportsdesk_macro")).toBe(true);
    for (const allowlisted of CODEMODE_MACRO_TOOL_ALLOWLIST) {
      const tool = deskByName.get(allowlisted);
      expect(tool).toBeDefined();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.destructiveHint).toBe(false);
    }
  }, 30_000);

  test("codemode sandbox exposes no network, fs, or env globals and enforces fail-closed hardening invariants", async () => {
    // 1. No network, fs, env, or host runtime globals inside QuickJS WASM sandbox.
    const probeCode = `
        const globals = {};
        for (const name of ${JSON.stringify(FORBIDDEN_SANDBOX_GLOBALS)}) {
          globals[name] = typeof globalThis[name];
        }
        return { globals, hasCodemode: typeof codemode === "object" };
      `;
    const probe = await CodemodeMacroSandbox.execute(probeCode, {
      ping: async () => ({ pong: true }),
    });
    const probeResult = probe.result as {
      globals: Record<string, string>;
      hasCodemode: boolean;
    };
    expect(probeResult.hasCodemode).toBe(true);
    for (const name of FORBIDDEN_SANDBOX_GLOBALS) {
      expect(probeResult.globals[name]).toBe("undefined");
    }

    // 2. Unknown tool access fails closed with ERR_CODEMODE_UNKNOWN_TOOL.
    let unknownErr: unknown;
    try {
      await CodemodeMacroSandbox.execute(
        `return await codemode.sportsdesk_dev({});`,
        { sportsdesk_status: async () => ({ ok: true }) },
      );
    } catch (error) {
      unknownErr = error;
    }
    expect(unknownErr).toBeInstanceOf(CodemodeSandboxError);
    expect((unknownErr as CodemodeSandboxError).errorCode).toBe(
      "ERR_CODEMODE_UNKNOWN_TOOL",
    );

    // 3. Tool-call budget enforcement fails closed with ERR_CODEMODE_MAX_TOOL_CALLS.
    let budgetErr: unknown;
    try {
      await CodemodeMacroSandbox.execute(
        `await codemode.ping({}); await codemode.ping({}); await codemode.ping({}); return { ok: true };`,
        { ping: async () => ({ ok: true }) },
        { maxToolCalls: 2 },
      );
    } catch (error) {
      budgetErr = error;
    }
    expect(budgetErr).toBeInstanceOf(CodemodeSandboxError);
    expect((budgetErr as CodemodeSandboxError).errorCode).toBe(
      "ERR_CODEMODE_MAX_TOOL_CALLS",
    );

    // 4. Per-call timeout enforcement (via McpToolHandler.withTimeout).
    let callTimeoutErr: unknown;
    try {
      await CodemodeMacroSandbox.execute(
        `return await codemode.slow({});`,
        { slow: () => new Promise(() => {}) },
        { timeoutMs: 500, perCallTimeoutMs: 40 },
      );
    } catch (error) {
      callTimeoutErr = error;
    }
    expect(callTimeoutErr).toBeInstanceOf(CodemodeSandboxError);
    expect((callTimeoutErr as CodemodeSandboxError).errorCode).toBe(
      "ERR_CODEMODE_TIMEOUT",
    );

    // 5. Output size cap fails closed with ERR_CODEMODE_OUTPUT_TOO_LARGE.
    let sizeErr: unknown;
    try {
      await CodemodeMacroSandbox.execute(
        `return { blob: "x".repeat(2048) };`,
        {},
        { maxOutputBytes: 256 },
      );
    } catch (error) {
      sizeErr = error;
    }
    expect(sizeErr).toBeInstanceOf(CodemodeSandboxError);
    expect((sizeErr as CodemodeSandboxError).errorCode).toBe(
      "ERR_CODEMODE_OUTPUT_TOO_LARGE",
    );

    // 6. Thrown secrets & host paths are redacted via McpToolHandler.redactErrorText
    // (placeholder paths only: /Users/operator, /home/ci).
    let redactedErr: unknown;
    try {
      await CodemodeMacroSandbox.execute(`return await codemode.leaky({});`, {
        leaky: async () => {
          throw new Error(
            "auth Bearer super-secret-token-99999 failed reading /Users/operator/.env and /home/ci/token.txt",
          );
        },
      });
    } catch (error) {
      redactedErr = error;
    }
    expect(redactedErr).toBeInstanceOf(CodemodeSandboxError);
    const errMsg = (redactedErr as CodemodeSandboxError).message;
    expect(errMsg).not.toContain("super-secret-token-99999");
    expect(errMsg).not.toContain("/Users/operator/.env");
    expect(errMsg).not.toContain("/home/ci/token.txt");
    expect(errMsg).toContain("Bearer [REDACTED]");
    expect(errMsg).toContain("[REDACTED_PATH]");
  }, 30_000);
});
