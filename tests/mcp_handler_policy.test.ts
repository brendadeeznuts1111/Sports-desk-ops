import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { formatStandaloneMcpHelp } from "../cli/sportsdesk_mcp_cli.ts";
import { McpToolHandler } from "../lib/mcp_tool_handler.ts";
import {
  SPORTSDESK_MCP_TOOL_NAMES,
  createSportsdeskMcpServer,
} from "../lib/sportsdesk_mcp_server.ts";
import { MCP_TOOL_NAMES as BUN_DOCS_MCP_TOOL_NAMES } from "../scripts/bun_docs_mcp.ts";
import {
  DESK_MCP_TOOL_NAMES,
  createDeskMcpServer,
} from "../scripts/mcp_desk_server.ts";
import {
  DX_MCP_TOOL_NAMES,
  createDxMcpServer,
} from "../scripts/mcp_dx_server.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

type ListedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

async function listServerTools(server: McpServer): Promise<ListedTool[]> {
  const client = new Client({
    name: "mcp-handler-policy-test",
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

function findUntypedSchemaProperties(
  schema: Record<string, unknown>,
  path: string,
  offenders: string[],
): void {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object") return;
  for (const [key, rawChild] of Object.entries(
    properties as Record<string, unknown>,
  )) {
    const childPath = `${path}.${key}`;
    if (!rawChild || typeof rawChild !== "object") {
      offenders.push(`${childPath}: missing schema object`);
      continue;
    }
    const child = rawChild as Record<string, unknown>;
    const hasConstraint =
      typeof child.type === "string" ||
      Array.isArray(child.type) ||
      Array.isArray(child.enum) ||
      Array.isArray(child.anyOf) ||
      Array.isArray(child.oneOf) ||
      Array.isArray(child.allOf) ||
      child.const !== undefined;
    if (!hasConstraint) {
      offenders.push(`${childPath}: untyped property schema {}`);
      continue;
    }
    if (child.type === "object") {
      if (
        !child.properties ||
        typeof child.properties !== "object" ||
        Object.keys(child.properties as Record<string, unknown>).length === 0
      ) {
        if (child.additionalProperties === undefined) {
          offenders.push(`${childPath}: object schema has no properties`);
        }
      } else {
        findUntypedSchemaProperties(child, childPath, offenders);
      }
    }
  }
}

function assertToolContracts(
  serverLabel: string,
  tools: ListedTool[],
  expectedNames: readonly string[],
): void {
  const actualNames = tools.map((tool) => tool.name).sort();
  expect(actualNames).toEqual([...expectedNames].sort());

  const untypedOffenders: string[] = [];
  for (const tool of tools) {
    expect(
      typeof tool.description === "string" &&
        tool.description.trim().length > 0,
    ).toBe(true);
    expect(tool.inputSchema.type).toBe("object");
    expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
    expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
    findUntypedSchemaProperties(
      tool.inputSchema as Record<string, unknown>,
      `${serverLabel}.${tool.name}`,
      untypedOffenders,
    );
  }
  expect(untypedOffenders).toEqual([]);
}

describe("MCP handler policy", () => {
  test("all three local MCP servers expose typed schemas, explicit annotations, and match their SSOT tool tuples", async () => {
    const [deskTools, dxTools, opsTools] = await Promise.all([
      listServerTools(createDeskMcpServer()),
      listServerTools(createDxMcpServer()),
      listServerTools(createSportsdeskMcpServer()),
    ]);

    assertToolContracts("sportsdesk-desk", deskTools, DESK_MCP_TOOL_NAMES);
    assertToolContracts("dx", dxTools, DX_MCP_TOOL_NAMES);
    assertToolContracts("sportsdesk-ops", opsTools, SPORTSDESK_MCP_TOOL_NAMES);

    const helpText = formatStandaloneMcpHelp();
    for (const tool of opsTools) {
      expect(helpText).toContain(tool.name);
    }
  });

  test("every registered MCP tool is documented in its owning reference doc", () => {
    const deskSkill = readFileSync(
      resolve(REPO_ROOT, "skills/sportsdesk-desk-tools/SKILL.md"),
      "utf8",
    );
    const standardsDoc = readFileSync(
      resolve(REPO_ROOT, "docs/engineering-standards.md"),
      "utf8",
    );
    const bunMcpDoc = readFileSync(
      resolve(REPO_ROOT, "docs/bun-mcp.md"),
      "utf8",
    );

    const missingDeskDocs = DESK_MCP_TOOL_NAMES.filter(
      (name) => !deskSkill.includes(`\`${name}\``),
    );
    expect(missingDeskDocs).toEqual([]);

    const missingOpsDocs = SPORTSDESK_MCP_TOOL_NAMES.filter(
      (name) => !standardsDoc.includes(`\`${name}\``),
    );
    expect(missingOpsDocs).toEqual([]);

    const missingDxDocs = DX_MCP_TOOL_NAMES.filter(
      (name) => !standardsDoc.includes(`\`${name}\``),
    );
    expect(missingDxDocs).toEqual([]);

    const missingBunDocs = BUN_DOCS_MCP_TOOL_NAMES.filter(
      (name) => !bunMcpDoc.includes(name),
    );
    expect(missingBunDocs).toEqual([]);
  });

  test("every registered local MCP tool is exercised in its server test suite", () => {
    const deskTest = readFileSync(
      resolve(REPO_ROOT, "tests/mcp_desk_server.test.ts"),
      "utf8",
    );
    const dxTest = readFileSync(
      resolve(REPO_ROOT, "tests/mcp_dx_server.test.ts"),
      "utf8",
    );
    const opsTests = [
      readFileSync(
        resolve(REPO_ROOT, "tests/sportsdesk_mcp_server.test.ts"),
        "utf8",
      ),
      readFileSync(
        resolve(REPO_ROOT, "tests/sportsdesk_mcp_core_helper_tools.test.ts"),
        "utf8",
      ),
    ].join("\n");

    const untestedDeskTools = DESK_MCP_TOOL_NAMES.filter(
      (name) => !deskTest.includes(`"${name}"`),
    );
    expect(untestedDeskTools).toEqual([]);

    const untestedDxTools = DX_MCP_TOOL_NAMES.filter(
      (name) => !dxTest.includes(`"${name}"`),
    );
    expect(untestedDxTools).toEqual([]);

    const untestedOpsTools = SPORTSDESK_MCP_TOOL_NAMES.filter(
      (name) => !opsTests.includes(`"${name}"`),
    );
    expect(untestedOpsTools).toEqual([]);
  });

  test("McpToolHandler.errorResult redacts sensitive credential and path patterns", () => {
    const res = McpToolHandler.errorResult(
      new Error(
        "upstream rejected Bearer secret-live-token-xyz from /Users/operator/.env",
      ),
      "ERR_MCP_TEST",
    );
    expect(res.isError).toBe(true);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("secret-live-token-xyz");
    expect(serialized).not.toContain("/Users/operator/.env");
    expect(serialized).toContain("Bearer [REDACTED]");
    expect(serialized).toContain("[REDACTED_PATH]");
  });

  test("MCP config files resolve to tracked repo scripts without bun run or hardcoded home paths", () => {
    const configFiles = [
      ".cursor/mcp.json",
      "mcp.json",
      ".cursor-plugin/plugin.json",
    ];
    for (const relPath of configFiles) {
      const parsed = JSON.parse(
        readFileSync(resolve(REPO_ROOT, relPath), "utf8"),
      ) as {
        mcpServers?:
          | string
          | Record<string, { command?: string; args?: string[]; url?: string }>;
      };
      if (typeof parsed.mcpServers === "string") {
        expect(existsSync(resolve(REPO_ROOT, parsed.mcpServers))).toBe(true);
        continue;
      }
      const servers = parsed.mcpServers ?? {};
      for (const [serverName, entry] of Object.entries(servers)) {
        if (entry.url) continue;
        expect(entry.command).toBe("bun");
        const args = entry.args ?? [];
        expect(args[0]).not.toBe("run");
        for (const arg of args) {
          expect(arg).not.toMatch(/^\/(?:Users|home)\//);
          const resolvedRel = arg
            .replace(/^\$\{workspaceFolder\}\//, "")
            .replace(/^\$\{CURSOR_PLUGIN_ROOT\}\//, "");
          if (resolvedRel.endsWith(".ts") || resolvedRel.endsWith(".js")) {
            expect(existsSync(resolve(REPO_ROOT, resolvedRel))).toBe(true);
          }
        }
        expect(serverName.length).toBeGreaterThan(0);
      }
    }
  });
});
