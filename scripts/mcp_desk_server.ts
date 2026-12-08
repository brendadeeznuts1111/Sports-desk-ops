#!/usr/bin/env bun
/**
 * @file scripts/mcp_desk_server.ts
 * @description stdio MCP server for the ten read-only desk tools an agent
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
import type { z } from "zod";
import { loadDeskToolDefinitions } from "../dsh-plugin/index.js";
import {
  DEFAULT_MCP_TOOL_TIMEOUT_MS,
  McpToolHandler,
  type JsonSchemaPropertySpec,
} from "../lib/mcp_tool_handler.ts";

const REPO_ROOT = join(import.meta.dir, "..");

/** Path of this server, relative to the checkout. Both MCP configs end with it. */
export const DESK_MCP_RELATIVE_SCRIPT = "scripts/mcp_desk_server.ts";

/**
 * Read-only desk tools on the wire. `loadDeskToolDefinitions` also returns
 * tools that execute gates or read the customer book; those stay in
 * DESK_MCP_CLOSED_TOOLS.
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
    readonly properties?: Readonly<Record<string, JsonSchemaPropertySpec>>;
    readonly required?: readonly string[];
    readonly additionalProperties?: boolean;
  };
  execute(args: Readonly<Record<string, unknown>>): Promise<unknown>;
}

export interface DeskMcpServerOptions {
  readonly repoPath?: string;
  readonly wagersArtifact?: string;
  readonly toolTimeoutMs?: number;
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

export function deskToolInputShape(
  tool: DeskToolDefinition,
): Record<string, z.ZodType> {
  return McpToolHandler.jsonSchemaToZodShape(tool.parameters);
}

export function runDeskTool(
  tool: DeskToolDefinition,
  args: Readonly<Record<string, unknown>>,
  timeoutMs: number = DEFAULT_MCP_TOOL_TIMEOUT_MS,
): Promise<CallToolResult> {
  return McpToolHandler.execute<Readonly<Record<string, unknown>>>(
    {
      toolName: tool.name,
      inputSchema: deskToolInputShape(tool),
      fallbackErrorCode: "ERR_DESK_TOOL_FAILED",
      timeoutMs,
      strictInput: tool.parameters.additionalProperties === false,
      handler: (validated) => tool.execute(validated),
    },
    args,
  );
}

export function createDeskMcpServer(
  options: DeskMcpServerOptions = {},
): McpServer {
  const repoPath = options.repoPath ?? REPO_ROOT;
  const toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_MCP_TOOL_TIMEOUT_MS;
  const config: { repoPath: string; wagersArtifact?: string } = { repoPath };
  if (options.wagersArtifact !== undefined) {
    config.wagersArtifact = options.wagersArtifact;
  }
  const loaded = loadDeskToolDefinitions(config) as DeskToolDefinition[];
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
      (args) => runDeskTool(tool, args, toolTimeoutMs),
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
