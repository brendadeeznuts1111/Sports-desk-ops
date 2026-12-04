#!/usr/bin/env bun
/**
 * @file scripts/mcp_desk_server.ts
 * @description stdio MCP server for the three read-only desk tools an agent
 * should call instead of scraping `./bin/dx` stdout.
 *
 * Launch (Cursor expands the prefix; do not use `bun run`, which resolves
 * the script from the process cwd and closes the connection when that cwd
 * is not the checkout):
 *   bun ${workspaceFolder}/scripts/mcp_desk_server.ts
 *   bun ${CURSOR_PLUGIN_ROOT}/scripts/mcp_desk_server.ts
 *
 * The checkout is this file's parent directory, so either launch reads the
 * same repo. Stdout carries the protocol. Startup failures go to stderr.
 */

import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { loadDeskTools } from "../dsh-plugin/index.js";

const REPO_ROOT = join(import.meta.dir, "..");

/** Path of this server, relative to the checkout. Both MCP configs end with it. */
export const DESK_MCP_RELATIVE_SCRIPT = "scripts/mcp_desk_server.ts";

/**
 * Read-only desk tools on the wire. `loadDeskTools` also returns tools that
 * execute gates or read the customer book; those stay in DESK_MCP_CLOSED_TOOLS.
 */
export const DESK_MCP_TOOL_NAMES = [
  "sportsdesk_status",
  "sportsdesk_data",
  "sportsdesk_wagers",
  "sportsdesk_markets",
  "sportsdesk_ticker",
  "sportsdesk_links",
  "sportsdesk_endpoints",
  "sportsdesk_weblogs",
  "sportsdesk_console_depth",
  "sportsdesk_terminal_profile",
] as const;

/** Present in the Harness plugin, deliberately absent from this server. */
export const DESK_MCP_CLOSED_TOOLS = [
  "sportsdesk_dev",
  "sportsdesk_security",
  "sportsdesk_customer",
  "sportsdesk_downline",
  "sportsdesk_sharp",
] as const;

const OPEN_WORLD_TOOLS = new Set<string>([
  "sportsdesk_status",
  "sportsdesk_console_depth",
  "sportsdesk_terminal_profile",
]);

export interface DeskToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: {
    readonly properties?: Readonly<
      Record<string, { readonly type?: string; readonly description?: string }>
    >;
    readonly required?: readonly string[];
  };
  execute(args: Readonly<Record<string, unknown>>): Promise<unknown>;
}

export interface DeskMcpServerOptions {
  readonly repoPath?: string;
  readonly wagersArtifact?: string;
}

export function requireDeskTools(
  tools: readonly { readonly name: string }[],
  names: readonly string[] = DESK_MCP_TOOL_NAMES,
): void {
  const present = new Set(tools.map((tool) => tool.name));
  const missing = names.filter((name) => !present.has(name));
  if (missing.length > 0) {
    throw new Error(
      `sportsdesk-desk MCP is missing tools: ${missing.join(", ")}`,
    );
  }
}

function zodForProperty(
  spec: { readonly type?: string; readonly description?: string },
  required: boolean,
): z.ZodType {
  let schema: z.ZodType;
  switch (spec.type) {
    case "boolean":
      schema = z.boolean();
      break;
    case "number":
      schema = z.number();
      break;
    case "string":
      schema = z.string();
      break;
    default:
      schema = z.unknown();
  }
  if (!required) schema = schema.optional();
  if (typeof spec.description === "string" && spec.description !== "") {
    schema = schema.describe(spec.description);
  }
  return schema;
}

export function deskToolInputShape(
  tool: DeskToolDefinition,
): Record<string, z.ZodType> {
  const properties = tool.parameters.properties ?? {};
  const required = new Set(tool.parameters.required ?? []);
  const shape: Record<string, z.ZodType> = {};
  for (const [key, spec] of Object.entries(properties)) {
    shape[key] = zodForProperty(spec, required.has(key));
  }
  return shape;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function runDeskTool(
  tool: DeskToolDefinition,
  args: Readonly<Record<string, unknown>>,
): Promise<CallToolResult> {
  const value = await tool.execute(args);
  const structured = isRecord(value) ? value : { value };
  return {
    structuredContent: structured,
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

export function createDeskMcpServer(
  options: DeskMcpServerOptions = {},
): McpServer {
  const repoPath = options.repoPath ?? REPO_ROOT;
  const config: { repoPath: string; wagersArtifact?: string } = { repoPath };
  if (options.wagersArtifact !== undefined) {
    config.wagersArtifact = options.wagersArtifact;
  }
  const loaded = loadDeskTools(config) as DeskToolDefinition[];
  requireDeskTools(loaded);
  const selected = DESK_MCP_TOOL_NAMES.map((name) => {
    const tool = loaded.find((candidate) => candidate.name === name);
    if (tool === undefined) {
      throw new Error(`sportsdesk-desk MCP is missing tools: ${name}`);
    }
    return tool;
  });

  const server = new McpServer({
    name: "sportsdesk-desk",
    version: "1.0.0",
    title: "Sportsdesk desk",
  });
  for (const tool of selected) {
    server.registerTool(
      tool.name,
      {
        title: tool.name,
        description: tool.description,
        inputSchema: deskToolInputShape(tool),
        annotations: {
          title: tool.name,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: OPEN_WORLD_TOOLS.has(tool.name),
        },
      },
      (args) => runDeskTool(tool, args),
    );
  }
  return server;
}

if (import.meta.main) {
  try {
    await createDeskMcpServer().connect(new StdioServerTransport());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`sportsdesk-desk MCP failed to start: ${message}`);
    process.exit(1);
  }
}
