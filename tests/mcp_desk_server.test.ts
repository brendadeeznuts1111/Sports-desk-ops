import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadDeskTools } from "../dsh-plugin/index.js";
import {
  DESK_MCP_TOOL_NAMES,
  createDeskMcpServer,
  requireDeskTools,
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
  test("lists only the three desk tools, read-only, with the DSH argument names", async () => {
    const client = await connectedClient();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([...DESK_MCP_TOOL_NAMES]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }

    const defined = loadDeskTools({ repoPath: ROOT }) as DeskToolShape[];
    for (const name of DESK_MCP_TOOL_NAMES) {
      const fromDesk = defined.find((tool) => tool.name === name);
      const listed = tools.find((tool) => tool.name === name);
      expect(fromDesk).toBeDefined();
      const listedNames = Object.keys(
        listed?.inputSchema.properties ?? {},
      ).sort();
      expect(listedNames).toEqual(parameterNames(fromDesk!));
    }
    expect(defined.some((tool) => tool.name === "sportsdesk_dev")).toBe(true);
    expect(tools.some((tool) => tool.name === "sportsdesk_dev")).toBe(false);
    expect(tools.some((tool) => tool.name === "sportsdesk_security")).toBe(
      false,
    );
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
  });

  test("requireDeskTools fails closed when an allowlisted name is absent", () => {
    expect(() => requireDeskTools([{ name: "sportsdesk_status" }])).toThrow(
      /sportsdesk_wagers/,
    );
  });

  test("workspace and plugin MCP configs launch the same server", async () => {
    const workspace = await Bun.file(join(ROOT, ".cursor/mcp.json")).json();
    const plugin = await Bun.file(join(ROOT, "mcp.json")).json();
    expect(plugin).toEqual(workspace);
    const server = workspace.mcpServers["sportsdesk-desk"];
    expect(server.command).toBe("bun");
    expect(server.args).toEqual(["run", "scripts/mcp_desk_server.ts"]);
  });
});
