#!/usr/bin/env bun
/**
 * @file scripts/mcp_desk_server.ts
 * @description stdio MCP server for the three read-only desk tools an agent
 * should call instead of scraping `./bin/dx` stdout.
 *
 * Usage (MCP client config):
 *   { "command": "bun", "args": ["run", "<repo>/scripts/mcp_desk_server.ts"] }
 *
 * The checkout is this file's parent directory, not the process cwd, so a
 * plugin launch still reads the same repo. Stdout carries the protocol;
 * nothing else may write to it.
 */

import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { loadDeskTools } from "../dsh-plugin/index.js";

const REPO_ROOT = join(import.meta.dir, "..");

/**
 * Tools this server exposes. Anything else `loadDeskTools` returns stays off
 * the wire.
 */
export const DESK_MCP_TOOL_NAMES = [
  "sportsdesk_status",
  "sportsdesk_wagers",
  "sportsdesk_markets",
] as const;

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
          openWorldHint: tool.name === "sportsdesk_status",
        },
      },
      (args) => runDeskTool(tool, args),
    );
  }
  return server;
}

if (import.meta.main) {
  await createDeskMcpServer().connect(new StdioServerTransport());
}
