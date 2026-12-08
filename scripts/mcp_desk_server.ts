#!/usr/bin/env bun
/**
 * @file scripts/mcp_desk_server.ts
 * @description stdio MCP server for the read-only desk tools an agent should
 * call instead of scraping `./bin/dx` stdout, including `sportsdesk_search`
 * (`docs/agent-index.json`) and sandboxed `@cloudflare/codemode`-pattern
 * read-only command macros (`sportsdesk_macro`).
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
import { loadDeskToolDefinitions } from "../dsh-plugin/index.js";
import {
  AGENT_INDEX_KINDS,
  AGENT_MCP_SERVERS,
  AgentSearchIndex,
  MAX_AGENT_SEARCH_LIMIT,
  type AgentIndexKind,
  type AgentMcpServer,
} from "../lib/agent_search_index.ts";
import type {
  CodemodeToolBinding,
  CodemodeToolSchemaDescriptor,
} from "../lib/codemode_macro_sandbox.ts";
import {
  MCP_COMMAND_MACRO_NAMES,
  McpCommandMacroError,
  McpCommandMacroRegistry,
  type McpCommandMacroName,
} from "../lib/mcp_command_macros.ts";
import {
  DEFAULT_MCP_TOOL_TIMEOUT_MS,
  McpToolHandler,
  type JsonSchemaPropertySpec,
} from "../lib/mcp_tool_handler.ts";
import { WorkspacePathGuard } from "../lib/workspace_path_guard.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const TERMINAL_PROFILE_ALLOWED_DIRS = [
  "scratch",
  "data",
  "tests/fixtures",
] as const;

function validateDeskToolPathArgs(
  toolName: string,
  validated: Readonly<Record<string, unknown>>,
  repoPath: string,
): void {
  if (
    toolName === "sportsdesk_terminal_profile" &&
    typeof validated.db === "string"
  ) {
    WorkspacePathGuard.resolveAllowlistedPath(validated.db, {
      repoRoot: repoPath,
      allowedDirs: TERMINAL_PROFILE_ALLOWED_DIRS,
      allowedExtensions: [".sqlite", ".db"],
      bindingName: "sportsdesk_terminal_profile",
      errorCode: "ERR_MCP_PATH_FORBIDDEN",
    });
  }
}

/** Path of this server, relative to the checkout. Both MCP configs end with it. */
export const DESK_MCP_RELATIVE_SCRIPT = "scripts/mcp_desk_server.ts";

/** Read-only desk tools loaded from `dsh-plugin/index.js`. */
export const DSH_DESK_TOOL_NAMES = [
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

/**
 * All read-only desk tools exposed on the wire (`DSH_DESK_TOOL_NAMES` plus the
 * native `sportsdesk_search` tool backed by `docs/agent-index.json` and the
 * sandboxed `sportsdesk_macro` codemode command-macro runner).
 * `loadDeskToolDefinitions` also returns tools that execute gates or read the
 * customer book; those stay in DESK_MCP_CLOSED_TOOLS.
 */
export const DESK_MCP_TOOL_NAMES = [
  ...DSH_DESK_TOOL_NAMES,
  "sportsdesk_search",
  "sportsdesk_macro",
] as const;

const SPORTSDESK_SEARCH_INPUT_SHAPE = {
  kinds: z
    .array(z.enum(AGENT_INDEX_KINDS))
    .max(AGENT_INDEX_KINDS.length)
    .optional()
    .describe("Optional filter restricting results to specific entry kinds."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_AGENT_SEARCH_LIMIT)
    .optional()
    .describe("Maximum results per page (1..50, default 15)."),
  offset: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .optional()
    .describe("Zero-based pagination offset (0..10000, default 0)."),
  query: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Search terms used to rank skills, runbooks, docs, scripts, dx commands, and MCP tools. Omit to browse paginated entries.",
    ),
  server: z
    .enum(AGENT_MCP_SERVERS)
    .optional()
    .describe("Optional MCP server filter (applies to mcp_tool entries)."),
} as const;

const SPORTSDESK_SEARCH_COUNTS_SCHEMA = z.object({
  doc: z.number().int().min(0),
  dx_command: z.number().int().min(0),
  mcp_tool: z.number().int().min(0),
  runbook: z.number().int().min(0),
  script: z.number().int().min(0),
  skill: z.number().int().min(0),
});

const SPORTSDESK_SEARCH_OUTPUT_SHAPE = {
  countsByKind: SPORTSDESK_SEARCH_COUNTS_SCHEMA,
  filters: z.object({
    kinds: z.array(z.enum(AGENT_INDEX_KINDS)),
    server: z.enum(AGENT_MCP_SERVERS).nullable(),
  }),
  hasMore: z.boolean(),
  indexPath: z.string(),
  limit: z.number().int().min(1).max(MAX_AGENT_SEARCH_LIMIT),
  nextOffset: z.number().int().min(0).nullable(),
  offset: z.number().int().min(0),
  ok: z.literal(true),
  query: z.string(),
  results: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(AGENT_INDEX_KINDS),
      name: z.string(),
      path: z.string(),
      score: z.number(),
      server: z.enum(AGENT_MCP_SERVERS).optional(),
      summary: z.string(),
      surface: z.string().optional(),
    }),
  ),
  schemaVersion: z.number().int(),
  total: z.number().int().min(0),
} as const;

const SPORTSDESK_MACRO_PARAM_VALUE_SCHEMA = z.union([
  z.string().max(512),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(256)).max(32),
]);

const SPORTSDESK_MACRO_INPUT_SHAPE = {
  action: z
    .enum(["list", "run"])
    .describe(
      "Action to perform: 'list' registered read-only command macros (optionally with generated codemode TypeScript declarations) or 'run' one macro inside the isolated QuickJS WASM sandbox.",
    ),
  includeTypes: z
    .boolean()
    .optional()
    .describe(
      "When action='list', include generated @cloudflare/codemode-style TypeScript declarations for the allowlisted read-only desk tools.",
    ),
  macro: z
    .enum(MCP_COMMAND_MACRO_NAMES)
    .optional()
    .describe(
      "Required when action='run': name of the registered read-only command macro to execute.",
    ),
  params: z
    .record(z.string().min(1).max(64), SPORTSDESK_MACRO_PARAM_VALUE_SCHEMA)
    .refine(
      (record) => Object.keys(record).length <= 32,
      "params may contain at most 32 keys",
    )
    .optional()
    .describe(
      "Optional typed parameters validated against the target macro's strict Zod schema (max 32 keys).",
    ),
} as const;

const SPORTSDESK_SEARCH_SCHEMA_DESCRIPTOR: CodemodeToolSchemaDescriptor = {
  description:
    "Ranked, paginated, read-only search over docs/agent-index.json (skills, runbooks, docs, scripts, dx commands, and MCP tools).",
  parameters: {
    properties: {
      kinds: {
        type: "array",
        items: { type: "string", enum: [...AGENT_INDEX_KINDS] },
        description:
          "Optional filter restricting results to specific entry kinds.",
      },
      limit: {
        type: "integer",
        description: "Maximum results per page (1..50, default 15).",
      },
      offset: {
        type: "integer",
        description: "Zero-based pagination offset (default 0).",
      },
      query: {
        type: "string",
        description: "Search terms for ranking discovery entries.",
      },
      server: {
        type: "string",
        enum: [...AGENT_MCP_SERVERS],
        description: "Optional MCP server filter.",
      },
    },
    additionalProperties: false,
  },
};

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
  names: readonly string[] = DSH_DESK_TOOL_NAMES,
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
  repoPath: string = REPO_ROOT,
): Promise<CallToolResult> {
  return McpToolHandler.execute<Readonly<Record<string, unknown>>>(
    {
      toolName: tool.name,
      inputSchema: deskToolInputShape(tool),
      fallbackErrorCode: "ERR_DESK_TOOL_FAILED",
      timeoutMs,
      strictInput: tool.parameters.additionalProperties === false,
      handler: (validated) => {
        validateDeskToolPathArgs(tool.name, validated, repoPath);
        return tool.execute(validated);
      },
    },
    args,
  );
}

export function runDeskSearchTool(
  args: Readonly<Record<string, unknown>>,
  repoPath: string = REPO_ROOT,
  timeoutMs: number = DEFAULT_MCP_TOOL_TIMEOUT_MS,
): Promise<CallToolResult> {
  return McpToolHandler.execute<{
    readonly query?: string | undefined;
    readonly kinds?: readonly AgentIndexKind[] | undefined;
    readonly server?: AgentMcpServer | undefined;
    readonly limit?: number | undefined;
    readonly offset?: number | undefined;
  }>(
    {
      toolName: "sportsdesk_search",
      inputSchema: SPORTSDESK_SEARCH_INPUT_SHAPE,
      fallbackErrorCode: "ERR_DESK_SEARCH_FAILED",
      timeoutMs,
      strictInput: true,
      handler: (validated) => {
        const { document } = AgentSearchIndex.load(repoPath);
        return AgentSearchIndex.search(document, validated);
      },
    },
    args,
  );
}

function buildDeskMacroContext(
  selected: readonly DeskToolDefinition[],
  repoPath: string,
): {
  readonly schemas: Record<string, CodemodeToolSchemaDescriptor>;
  readonly bindings: Record<string, CodemodeToolBinding>;
} {
  const schemas: Record<string, CodemodeToolSchemaDescriptor> = {
    sportsdesk_search: SPORTSDESK_SEARCH_SCHEMA_DESCRIPTOR,
  };
  const searchValidator = z.strictObject(SPORTSDESK_SEARCH_INPUT_SHAPE);
  const bindings: Record<string, CodemodeToolBinding> = {
    sportsdesk_search: (rawArgs) => {
      const parsed = searchValidator.safeParse(rawArgs);
      if (!parsed.success) {
        throw new McpCommandMacroError(
          "ERR_MCP_INVALID_INPUT",
          `Invalid arguments for 'sportsdesk_search': ${parsed.error.message}`,
        );
      }
      const { document } = AgentSearchIndex.load(repoPath);
      return AgentSearchIndex.search(document, parsed.data);
    },
  };

  for (const tool of selected) {
    schemas[tool.name] = {
      description: tool.description,
      parameters: tool.parameters,
    };
    const base = z.object(deskToolInputShape(tool));
    const validator =
      tool.parameters.additionalProperties === false ? base.strict() : base;
    bindings[tool.name] = (rawArgs) => {
      const parsed = validator.safeParse(rawArgs);
      if (!parsed.success) {
        throw new McpCommandMacroError(
          "ERR_MCP_INVALID_INPUT",
          `Invalid arguments for '${tool.name}': ${parsed.error.message}`,
        );
      }
      validateDeskToolPathArgs(tool.name, parsed.data, repoPath);
      return tool.execute(parsed.data);
    };
  }

  return { schemas, bindings };
}

export function runDeskMacroTool(
  args: Readonly<Record<string, unknown>>,
  context: {
    readonly schemas: Readonly<Record<string, CodemodeToolSchemaDescriptor>>;
    readonly bindings: Readonly<Record<string, CodemodeToolBinding>>;
  },
  timeoutMs: number = DEFAULT_MCP_TOOL_TIMEOUT_MS,
): Promise<CallToolResult> {
  return McpToolHandler.execute<{
    readonly action: "list" | "run";
    readonly includeTypes?: boolean | undefined;
    readonly macro?: McpCommandMacroName | undefined;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
  }>(
    {
      toolName: "sportsdesk_macro",
      inputSchema: SPORTSDESK_MACRO_INPUT_SHAPE,
      fallbackErrorCode: "ERR_DESK_MACRO_FAILED",
      timeoutMs,
      strictInput: true,
      handler: async (validated) => {
        if (validated.action === "list") {
          return McpCommandMacroRegistry.list(
            context.schemas,
            validated.includeTypes === true,
          );
        }
        if (validated.macro === undefined) {
          throw new McpCommandMacroError(
            "ERR_MCP_INVALID_INPUT",
            "Parameter 'macro' is required when action='run'",
          );
        }
        return McpCommandMacroRegistry.execute(
          validated.macro,
          validated.params,
          context.bindings,
        );
      },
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
  requireDeskTools(loaded, DSH_DESK_TOOL_NAMES);
  const selected = DSH_DESK_TOOL_NAMES.map((name) => {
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
      (args) => runDeskTool(tool, args, toolTimeoutMs, repoPath),
    );
  }

  server.registerTool(
    "sportsdesk_search",
    {
      title: "sportsdesk_search",
      description:
        "Ranked, paginated, read-only search over the checked-in agent discovery index (docs/agent-index.json): skills, runbooks, docs, package.json scripts, ./bin/dx commands, and MCP tools. Fails closed when the index is missing.",
      inputSchema: SPORTSDESK_SEARCH_INPUT_SHAPE,
      outputSchema: SPORTSDESK_SEARCH_OUTPUT_SHAPE,
      annotations: {
        title: "sportsdesk_search",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => runDeskSearchTool(args, repoPath, toolTimeoutMs),
  );

  const macroContext = buildDeskMacroContext(selected, repoPath);
  server.registerTool(
    "sportsdesk_macro",
    {
      title: "sportsdesk_macro",
      description:
        "List or run typed, versioned, read-only command macros composed from allowlisted sportsdesk-desk tools inside an isolated @cloudflare/codemode-pattern QuickJS WASM sandbox (no network, fs, or env globals; bounded calls, timeouts, output cap, and error redaction).",
      inputSchema: SPORTSDESK_MACRO_INPUT_SHAPE,
      annotations: {
        title: "sportsdesk_macro",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => runDeskMacroTool(args, macroContext, toolTimeoutMs),
  );
  return server;
}

if (import.meta.main) {
  try {
    await createDeskMcpServer().connect(new StdioServerTransport());
  } catch (error) {
    const message = McpToolHandler.redactErrorText(
      error instanceof Error ? error.message : String(error),
    );
    console.error(`sportsdesk-desk MCP failed to start: ${message}`);
    process.exit(1);
  }
}
