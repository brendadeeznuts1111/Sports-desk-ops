import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadDeskToolDefinitions } from "../dsh-plugin/index.js";
import {
  DESK_MCP_CLOSED_TOOLS,
  DESK_MCP_RELATIVE_SCRIPT,
  DESK_MCP_TOOL_NAMES,
  DSH_DESK_TOOL_NAMES,
  createDeskMcpServer,
  requireDeskTools,
  runDeskSearchTool,
  runDeskTool,
  type DeskMcpServerOptions,
} from "../scripts/mcp_desk_server.ts";

const ROOT = join(import.meta.dir, "..");
const MISSING_WAGERS = "scratch/mcp-desk-missing-wagers.summary.json";

interface DeskToolShape {
  readonly name: string;
  readonly parameters?: {
    readonly properties?: Readonly<Record<string, unknown>>;
  };
}

async function connectedClient(
  options?: DeskMcpServerOptions,
): Promise<Client> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await createDeskMcpServer(options).connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

type ToolCall = Awaited<ReturnType<Client["callTool"]>>;

function jsonObject(result: ToolCall): Record<string, unknown> {
  const content = "content" in result ? result.content : undefined;
  const block: unknown = Array.isArray(content) ? content[0] : undefined;
  if (
    typeof block !== "object" ||
    block === null ||
    !("type" in block) ||
    block.type !== "text" ||
    !("text" in block) ||
    typeof block.text !== "string"
  ) {
    throw new Error("expected a text tool result");
  }
  const parsed: unknown = JSON.parse(block.text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("expected a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function parameterNames(tool: DeskToolShape): string[] {
  return Object.keys(tool.parameters?.properties ?? {}).sort();
}

describe("sportsdesk-desk MCP server", () => {
  test("lists the read-only desk tools, with the DSH argument names", async () => {
    const client = await connectedClient();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([...DESK_MCP_TOOL_NAMES]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }

    const defined = loadDeskToolDefinitions({
      repoPath: ROOT,
    }) as DeskToolShape[];
    for (const name of DSH_DESK_TOOL_NAMES) {
      const fromDesk = defined.find((tool) => tool.name === name);
      const listed = tools.find((tool) => tool.name === name);
      expect(fromDesk).toBeDefined();
      const listedNames = Object.keys(
        listed?.inputSchema.properties ?? {},
      ).sort();
      expect(listedNames).toEqual(parameterNames(fromDesk!));
    }
    const searchTool = tools.find((tool) => tool.name === "sportsdesk_search");
    expect(searchTool).toBeDefined();
    expect(
      Object.keys(searchTool?.inputSchema.properties ?? {}).sort(),
    ).toEqual(["kinds", "limit", "offset", "query", "server"]);
    expect(searchTool?.outputSchema).toBeDefined();
    for (const name of DESK_MCP_CLOSED_TOOLS) {
      expect(defined.some((tool) => tool.name === name)).toBe(true);
      expect(tools.some((tool) => tool.name === name)).toBe(false);
    }
  });

  test("a missing wagers artifact is MISSING, not a zero table", async () => {
    const client = await connectedClient({ wagersArtifact: MISSING_WAGERS });
    const result = await client.callTool({
      name: "sportsdesk_wagers",
      arguments: {},
    });
    expect(result.isError).not.toBe(true);
    const body = jsonObject(result);
    expect(body.available).toBe(false);
    expect(body.reason).toBe("artifact_missing");
    expect(body.message).toContain("MISSING");
    expect(body.states).toBeUndefined();
    expect(body.totals).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('"wagers":0');
    expect(result.structuredContent).toEqual(body);
  });

  test("an unknown markets report is refused", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "sportsdesk_markets",
      arguments: { report: "not-a-report" },
    });
    expect(result.isError).not.toBe(true);
    const body = jsonObject(result);
    expect(body.available).toBe(false);
    expect(body.reason).toBe("unknown_report");
    expect(body.message).toContain("combo-uniqueness");
    expect(body.gates).toBeUndefined();
    expect(body.leads).toBeUndefined();
    expect(body.totals).toBeUndefined();
  });

  test("status with the service probe skipped does not require :4020", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "sportsdesk_status",
      arguments: { service: false },
    });
    expect(result.isError).not.toBe(true);
    const body = jsonObject(result);
    const service = body.service as Record<string, unknown>;
    expect(service.skipped).toBe(true);
    expect(service.reachable).toBeNull();
    expect(service).not.toHaveProperty("error");
    expect(typeof body.nextStep).toBe("string");
    expect((body.nextStep as string).length).toBeGreaterThan(0);
    await client.close();
  });

  test("exercises the remaining read-only desk tools over MCP", async () => {
    const client = await connectedClient();
    try {
      for (const [name, args] of [
        ["sportsdesk_data", { report: "inventory" }],
        ["sportsdesk_ticker", { report: "pending", limit: 2 }],
        [
          "sportsdesk_links",
          { customerId: "DEMO001", filters: { agent: "AGENT_DEMO" } },
        ],
        ["sportsdesk_endpoints", { report: "summary" }],
        ["sportsdesk_weblogs", {}],
        ["sportsdesk_console_depth", {}],
        [
          "sportsdesk_terminal_profile",
          { db: "scratch/mcp-desk-missing.sqlite" },
        ],
        [
          "sportsdesk_search",
          { query: "weblog", kinds: ["runbook", "mcp_tool"], limit: 5 },
        ],
      ] as const) {
        const result = await client.callTool({
          name,
          arguments: { ...args },
        });
        expect(result.isError).not.toBe(true);
        const body = jsonObject(result);
        expect(result.structuredContent).toEqual(body);
      }
    } finally {
      await client.close();
    }
  });

  test("sportsdesk_links strictly validates nested filters schema at the MCP boundary", async () => {
    const client = await connectedClient();
    try {
      const { tools } = await client.listTools();
      const linksTool = tools.find((tool) => tool.name === "sportsdesk_links");
      const filtersSchema = (
        linksTool?.inputSchema.properties as
          Record<string, Record<string, unknown>> | undefined
      )?.filters;
      expect(filtersSchema?.type).toBe("object");
      expect(filtersSchema?.additionalProperties).toBe(false);
      expect(
        Object.keys(
          (filtersSchema?.properties as Record<string, unknown> | undefined) ??
            {},
        ),
      ).toContain("agent");

      const badKey = await client.callTool({
        name: "sportsdesk_links",
        arguments: {
          customerId: "DEMO001",
          filters: { unknownFilterKey: "x" },
        },
      });
      expect(badKey.isError).toBe(true);
      expect(JSON.stringify(badKey.content)).toContain(
        "Input validation error",
      );

      const badType = await client.callTool({
        name: "sportsdesk_links",
        arguments: {
          customerId: "DEMO001",
          filters: { agent: 12345 },
        },
      });
      expect(badType.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  test("runDeskTool bounds slow tools with a timeout and redacts thrown errors", async () => {
    const timedOut = await runDeskTool(
      {
        name: "sportsdesk_slow",
        description: "slow tool",
        parameters: { properties: {}, additionalProperties: false },
        execute: () => new Promise(() => {}),
      },
      {},
      25,
    );
    expect(timedOut.isError).toBe(true);
    const timeoutBody = jsonObject(timedOut);
    expect(timeoutBody.ok).toBe(false);
    expect(timeoutBody.errorCode).toBe("ERR_MCP_TOOL_TIMEOUT");

    const failed = await runDeskTool(
      {
        name: "sportsdesk_fail",
        description: "failing tool",
        parameters: { properties: {}, additionalProperties: false },
        execute: async () => {
          throw new Error(
            "upstream failed with Bearer secret-token-value-12345 at /Users/someone/private.env",
          );
        },
      },
      {},
    );
    expect(failed.isError).toBe(true);
    const failedBody = jsonObject(failed);
    expect(failedBody.ok).toBe(false);
    expect(failedBody.errorCode).toBe("ERR_DESK_TOOL_FAILED");
    expect(String(failedBody.message)).not.toContain(
      "secret-token-value-12345",
    );
    expect(String(failedBody.message)).not.toContain(
      "/Users/someone/private.env",
    );
    expect(String(failedBody.message)).toContain("Bearer [REDACTED]");
    expect(String(failedBody.message)).toContain("[REDACTED_PATH]");
  });

  test("sportsdesk_search paginates ranked hits and fails closed when index is missing", async () => {
    const page1 = await runDeskSearchTool(
      { query: "bun", kinds: ["skill", "runbook"], limit: 2, offset: 0 },
      ROOT,
    );
    expect(page1.isError).not.toBe(true);
    const body1 = jsonObject(page1);
    expect(body1.ok).toBe(true);
    expect(body1.limit).toBe(2);
    expect(body1.offset).toBe(0);
    expect(Array.isArray(body1.results)).toBe(true);
    expect((body1.results as unknown[]).length).toBeGreaterThan(0);

    const invalid = await runDeskSearchTool({ limit: 999 }, ROOT);
    expect(invalid.isError).toBe(true);
    expect(jsonObject(invalid).errorCode).toBe("ERR_MCP_INVALID_INPUT");

    const missing = await runDeskSearchTool(
      { query: "weblog" },
      join(ROOT, "scratch", "nonexistent-agent-index-root"),
    );
    expect(missing.isError).toBe(true);
    expect(jsonObject(missing).errorCode).toBe("ERR_AGENT_INDEX_MISSING");
  });

  test("sportsdesk_macro lists typed codemode declarations and runs read-only macros over MCP", async () => {
    const client = await connectedClient({ wagersArtifact: MISSING_WAGERS });
    try {
      const listed = await client.callTool({
        name: "sportsdesk_macro",
        arguments: { action: "list", includeTypes: true },
      });
      expect(listed.isError).not.toBe(true);
      const listBody = jsonObject(listed);
      expect(listBody.ok).toBe(true);
      expect(listBody.schemaVersion).toBe(1);
      expect(typeof listBody.types).toBe("string");
      expect(String(listBody.types)).toContain("declare const codemode:");
      expect(String(listBody.types)).toContain("sportsdesk_search");
      expect(String(listBody.types)).not.toContain("sportsdesk_dev");

      const runSearchSurface = await client.callTool({
        name: "sportsdesk_macro",
        arguments: {
          action: "run",
          macro: "search_and_inspect_surface",
          params: { query: "weblog", endpointReport: "summary", limit: 3 },
        },
      });
      expect(runSearchSurface.isError).not.toBe(true);
      const surfaceBody = jsonObject(runSearchSurface);
      expect(surfaceBody.ok).toBe(true);
      expect(surfaceBody.macro).toBe("search_and_inspect_surface");
      expect(surfaceBody.toolCalls).toBe(2);
      expect(surfaceBody.outputBytes).toBeGreaterThan(0);

      const runTriage = await client.callTool({
        name: "sportsdesk_macro",
        arguments: {
          action: "run",
          macro: "desk_triage_brief",
          params: { includeService: false, wagersReport: "summary" },
        },
      });
      expect(runTriage.isError).not.toBe(true);
      const triageBody = jsonObject(runTriage);
      expect(triageBody.ok).toBe(true);
      expect(triageBody.toolCalls).toBe(3);
      const triageResult = triageBody.result as {
        wagers?: { available?: boolean; reason?: string };
      };
      expect(triageResult.wagers?.available).toBe(false);
      expect(triageResult.wagers?.reason).toBe("artifact_missing");

      const missingMacro = await client.callTool({
        name: "sportsdesk_macro",
        arguments: { action: "run" },
      });
      expect(missingMacro.isError).toBe(true);
      expect(jsonObject(missingMacro).errorCode).toBe("ERR_MCP_INVALID_INPUT");
    } finally {
      await client.close();
    }
  });

  test("requireDeskTools fails closed when an allowlisted name is absent", () => {
    expect(() => requireDeskTools([{ name: "sportsdesk_status" }])).toThrow(
      /sportsdesk_wagers/,
    );
  });

  test("workspace and plugin MCP configs are stdio launches of this script", async () => {
    const workspace = await Bun.file(join(ROOT, ".cursor/mcp.json")).json();
    const plugin = await Bun.file(join(ROOT, "mcp.json")).json();
    const manifest = await Bun.file(
      join(ROOT, ".cursor-plugin/plugin.json"),
    ).json();
    expect(manifest.mcpServers).toBe("./mcp.json");
    expect(workspace.mcpServers["sportsdesk-desk"]).toEqual({
      type: "stdio",
      command: "bun",
      args: [`\${workspaceFolder}/${DESK_MCP_RELATIVE_SCRIPT}`],
    });
    expect(plugin.mcpServers["sportsdesk-desk"]).toEqual({
      type: "stdio",
      command: "bun",
      args: [`\${CURSOR_PLUGIN_ROOT}/${DESK_MCP_RELATIVE_SCRIPT}`],
    });
  });

  test("a stdio client started outside the checkout completes the handshake", async () => {
    const stderr: Uint8Array[] = [];
    const transport = new StdioClientTransport({
      command: "bun",
      args: [join(ROOT, DESK_MCP_RELATIVE_SCRIPT)],
      cwd: tmpdir(),
      stderr: "pipe",
      env: childEnv(),
    });
    transport.stderr?.on("data", (chunk: Uint8Array) => {
      stderr.push(chunk);
    });
    const client = new Client({ name: "stdio-test", version: "0.0.0" });
    try {
      await client.connect(transport);
      expect(client.getServerVersion()?.name).toBe("sportsdesk-desk");
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([...DESK_MCP_TOOL_NAMES]);
      const result = await client.callTool({
        name: "sportsdesk_status",
        arguments: { service: false },
      });
      const body = jsonObject(result);
      const repo = body.repo as {
        path?: string;
        git?: { available?: boolean };
      };
      expect(repo.path).toBe(ROOT);
      expect(repo.git?.available).toBe(true);
      const service = body.service as {
        skipped?: boolean;
        reachable?: unknown;
      };
      expect(service.skipped).toBe(true);
      expect(service.reachable).toBeNull();
    } finally {
      await client.close();
    }
    expect(Buffer.concat(stderr).toString()).toBe("");
  });
});

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  return env;
}
