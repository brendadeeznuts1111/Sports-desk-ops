/**
 * @file lib/mcp_command_macros.ts
 * @description Typed, versioned registry of read-only MCP command macros
 * executed via the local `@cloudflare/codemode`-pattern QuickJS WASM sandbox
 * (`lib/codemode_macro_sandbox.ts`).
 *
 * Every macro composes a small, explicit subset of allowlisted read-only
 * `sportsdesk-desk` tools and runs inside an isolated QuickJS realm with zero
 * network, filesystem, or environment globals. No macro or binding may reach
 * any write, placement, staging, hedging, Telegram send, or credential path.
 */

import { z } from "zod";
import { AGENT_INDEX_KINDS } from "./agent_search_index.ts";
import {
  CODEMODE_RUNTIME_NOTE,
  CodemodeMacroSandbox,
  CodemodeSandboxError,
  DEFAULT_CODEMODE_CALL_TIMEOUT_MS,
  DEFAULT_CODEMODE_MACRO_TIMEOUT_MS,
  DEFAULT_CODEMODE_MAX_OUTPUT_BYTES,
  type CodemodeToolBinding,
  type CodemodeToolSchemaDescriptor,
} from "./codemode_macro_sandbox.ts";
import { McpToolHandler } from "./mcp_tool_handler.ts";

export const MCP_COMMAND_MACROS_SCHEMA_VERSION = 1 as const;

/**
 * Explicit read-only allowlist of `sportsdesk-desk` MCP tools permitted as
 * bindings inside command macros. Deliberately excludes `sportsdesk_macro`
 * (no recursion), all `DESK_MCP_CLOSED_TOOLS`, and every write, placement,
 * staging, hedging, Telegram, or credential path.
 */
export const CODEMODE_MACRO_TOOL_ALLOWLIST = [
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
  "sportsdesk_search",
] as const;

type CodemodeAllowlistedToolName =
  (typeof CODEMODE_MACRO_TOOL_ALLOWLIST)[number];

const ALLOWLIST_SET = new Set<string>(CODEMODE_MACRO_TOOL_ALLOWLIST);

export const MCP_COMMAND_MACRO_NAMES = [
  "desk_triage_brief",
  "search_and_inspect_surface",
  "customer_investigation_pack",
  "market_and_ops_discovery",
] as const;

export type McpCommandMacroName = (typeof MCP_COMMAND_MACRO_NAMES)[number];

interface McpCommandMacroSpec {
  readonly name: McpCommandMacroName;
  readonly version: string;
  readonly description: string;
  readonly readOnly: true;
  readonly allowedTools: readonly CodemodeAllowlistedToolName[];
  readonly maxToolCalls: number;
  readonly timeoutMs: number;
  readonly perCallTimeoutMs: number;
  readonly maxOutputBytes: number;
  readonly inputSchema: z.ZodObject<z.ZodRawShape>;
  readonly code: string;
}

interface McpCommandMacroDescriptor {
  readonly allowedTools: readonly CodemodeAllowlistedToolName[];
  readonly description: string;
  readonly maxOutputBytes: number;
  readonly maxToolCalls: number;
  readonly name: McpCommandMacroName;
  readonly perCallTimeoutMs: number;
  readonly readOnly: true;
  readonly timeoutMs: number;
  readonly version: string;
}

interface McpCommandMacroListResult {
  readonly allowlistedTools: readonly CodemodeAllowlistedToolName[];
  readonly macros: readonly McpCommandMacroDescriptor[];
  readonly ok: true;
  readonly runtimeNote: string;
  readonly schemaVersion: typeof MCP_COMMAND_MACROS_SCHEMA_VERSION;
  readonly types?: string | undefined;
}

interface McpCommandMacroRunResult {
  readonly allowedTools: readonly CodemodeAllowlistedToolName[];
  readonly logs: readonly string[];
  readonly macro: McpCommandMacroName;
  readonly ok: true;
  readonly outputBytes: number;
  readonly result: unknown;
  readonly schemaVersion: typeof MCP_COMMAND_MACROS_SCHEMA_VERSION;
  readonly toolCalls: number;
  readonly version: string;
}

interface McpCommandMacroRunOverrides {
  readonly timeoutMs?: number | undefined;
  readonly perCallTimeoutMs?: number | undefined;
  readonly maxToolCalls?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
}

export class McpCommandMacroError extends Error {
  readonly errorCode: string;

  constructor(errorCode: string, message: string) {
    super(McpToolHandler.redactErrorText(message));
    this.name = "McpCommandMacroError";
    this.errorCode = errorCode;
  }
}

const DESK_TRIAGE_BRIEF_INPUT = z.strictObject({
  includeService: z
    .boolean()
    .optional()
    .describe(
      "Probe local :4020 webview service (default false for offline triage).",
    ),
  wagersReport: z
    .enum(["summary", "states", "quality", "automation"])
    .optional()
    .describe("Wagers snapshot report (default summary)."),
});

const SEARCH_AND_INSPECT_SURFACE_INPUT = z.strictObject({
  endpointReport: z
    .enum(["summary", "gaps", "surfaces"])
    .optional()
    .describe(
      "Endpoint evidence report to pair with discovery hits (default summary).",
    ),
  kinds: z
    .array(z.enum(AGENT_INDEX_KINDS))
    .max(AGENT_INDEX_KINDS.length)
    .optional()
    .describe("Optional agent-index kind filter."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe("Maximum discovery hits to include (1..20, default 8)."),
  query: z
    .string()
    .min(1)
    .max(200)
    .describe("Search terms for docs/agent-index.json discovery."),
});

const CUSTOMER_INVESTIGATION_PACK_INPUT = z.strictObject({
  agent: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("Optional agent filter for deep links and pending ticker."),
  customerId: z
    .string()
    .min(1)
    .max(64)
    .describe("Customer login for canonical manager deep links."),
  tickerLimit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .optional()
    .describe("Maximum pending ticker rows to include (1..25, default 5)."),
});

const MARKET_AND_OPS_DISCOVERY_INPUT = z.strictObject({
  limit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .optional()
    .describe(
      "Maximum rows per staged market report list (1..25, default 10).",
    ),
  report: z
    .enum(["combo-uniqueness", "bridge", "backtest"])
    .describe(
      "Staged market report to fetch alongside matching runbooks/skills.",
    ),
});

export const MCP_COMMAND_MACROS: readonly McpCommandMacroSpec[] = [
  {
    name: "desk_triage_brief",
    version: "1.0.0",
    description:
      "Compose sportsdesk_status, sportsdesk_data (inventory), and sportsdesk_wagers into a single read-only desk triage snapshot without scraping CLI stdout.",
    readOnly: true,
    allowedTools: ["sportsdesk_status", "sportsdesk_data", "sportsdesk_wagers"],
    maxToolCalls: 3,
    timeoutMs: DEFAULT_CODEMODE_MACRO_TIMEOUT_MS,
    perCallTimeoutMs: DEFAULT_CODEMODE_CALL_TIMEOUT_MS,
    maxOutputBytes: DEFAULT_CODEMODE_MAX_OUTPUT_BYTES,
    inputSchema: DESK_TRIAGE_BRIEF_INPUT,
    code: `
      const status = await codemode.sportsdesk_status({
        service: input.includeService === true,
      });
      const inventory = await codemode.sportsdesk_data({ report: "inventory" });
      const wagers = await codemode.sportsdesk_wagers({
        report: input.wagersReport || "summary",
      });
      const datasets = Array.isArray(inventory?.datasets) ? inventory.datasets : [];
      const missingDatasets = datasets
        .filter((item) => item && item.exists === false)
        .map((item) => String(item.name || item.path || "unknown"))
        .slice(0, 20);
      return {
        repo: status?.repo ?? null,
        service: status?.service ?? null,
        nextStep: status?.nextStep ?? null,
        datasetSummary: {
          total: datasets.length,
          missingCount: missingDatasets.length,
          missingDatasets,
        },
        wagers: {
          available: wagers?.available ?? null,
          reason: wagers?.reason ?? null,
          totals: wagers?.totals ?? null,
        },
      };
    `,
  },
  {
    name: "search_and_inspect_surface",
    version: "1.0.0",
    description:
      "Search the checked-in agent discovery index (sportsdesk_search) and fetch endpoint evidence (sportsdesk_endpoints) in one isolated codemode turn.",
    readOnly: true,
    allowedTools: ["sportsdesk_search", "sportsdesk_endpoints"],
    maxToolCalls: 2,
    timeoutMs: DEFAULT_CODEMODE_MACRO_TIMEOUT_MS,
    perCallTimeoutMs: DEFAULT_CODEMODE_CALL_TIMEOUT_MS,
    maxOutputBytes: DEFAULT_CODEMODE_MAX_OUTPUT_BYTES,
    inputSchema: SEARCH_AND_INSPECT_SURFACE_INPUT,
    code: `
      const searchArgs = {
        query: input.query,
        limit: input.limit || 8,
      };
      if (Array.isArray(input.kinds) && input.kinds.length > 0) {
        searchArgs.kinds = input.kinds;
      }
      const search = await codemode.sportsdesk_search(searchArgs);
      const endpointReport = input.endpointReport || "summary";
      const endpoints = await codemode.sportsdesk_endpoints({
        report: endpointReport,
      });
      const hits = Array.isArray(search?.results)
        ? search.results.map((entry) => ({
            id: entry.id,
            kind: entry.kind,
            name: entry.name,
            path: entry.path,
            score: entry.score,
          }))
        : [];
      return {
        query: input.query,
        totalHits: search?.total ?? 0,
        hits,
        endpointReport,
        endpoints: {
          available: endpoints?.available ?? true,
          counts: endpoints?.counts ?? null,
          sources: endpoints?.sources ?? null,
          gapCount: Array.isArray(endpoints?.gaps) ? endpoints.gaps.length : null,
        },
      };
    `,
  },
  {
    name: "customer_investigation_pack",
    version: "1.0.0",
    description:
      "Return customer-specific manager links with corpus-wide weblog counts and agent or desk pending activity. These counts cannot establish a customer grade.",
    readOnly: true,
    allowedTools: [
      "sportsdesk_links",
      "sportsdesk_weblogs",
      "sportsdesk_ticker",
    ],
    maxToolCalls: 3,
    timeoutMs: DEFAULT_CODEMODE_MACRO_TIMEOUT_MS,
    perCallTimeoutMs: DEFAULT_CODEMODE_CALL_TIMEOUT_MS,
    maxOutputBytes: DEFAULT_CODEMODE_MAX_OUTPUT_BYTES,
    inputSchema: CUSTOMER_INVESTIGATION_PACK_INPUT,
    code: `
      const linkArgs = { customerId: input.customerId };
      if (typeof input.agent === "string" && input.agent.length > 0) {
        linkArgs.filters = { agent: input.agent };
      }
      const links = await codemode.sportsdesk_links(linkArgs);
      const weblogs = await codemode.sportsdesk_weblogs({});
      const tickerArgs = {
        report: "pending",
        limit: input.tickerLimit || 5,
      };
      if (typeof input.agent === "string" && input.agent.length > 0) {
        tickerArgs.agentId = input.agent;
      }
      const ticker = await codemode.sportsdesk_ticker(tickerArgs);
      return {
        customerId: input.customerId,
        agent: input.agent || null,
        links: links?.links ?? links ?? null,
        weblogs: {
          scope: "corpus",
          available: weblogs?.available ?? null,
          corpus: weblogs?.corpus ?? null,
          counts: weblogs?.counts ?? null,
        },
        pendingTicker: {
          scope: input.agent ? "agent" : "desk",
          available: ticker?.available ?? null,
          reason: ticker?.reason ?? null,
          totals: ticker?.available === true ? (ticker.totals ?? { wagered: ticker.wagered ?? null, toWin: ticker.toWin ?? null }) : null,
          rowCount: ticker?.available === true ? (ticker.returnedGames ?? null) : null,
        },
      };
    `,
  },
  {
    name: "market_and_ops_discovery",
    version: "1.0.0",
    description:
      "Search matching skills, runbooks, and scripts (sportsdesk_search) and fetch the requested staged market report (sportsdesk_markets) in one read-only sandbox run.",
    readOnly: true,
    allowedTools: ["sportsdesk_search", "sportsdesk_markets"],
    maxToolCalls: 2,
    timeoutMs: DEFAULT_CODEMODE_MACRO_TIMEOUT_MS,
    perCallTimeoutMs: DEFAULT_CODEMODE_CALL_TIMEOUT_MS,
    maxOutputBytes: DEFAULT_CODEMODE_MAX_OUTPUT_BYTES,
    inputSchema: MARKET_AND_OPS_DISCOVERY_INPUT,
    code: `
      const docs = await codemode.sportsdesk_search({
        query: input.report,
        kinds: ["skill", "runbook", "script"],
        limit: 6,
      });
      const market = await codemode.sportsdesk_markets({
        report: input.report,
        limit: input.limit || 10,
      });
      const relatedDocs = Array.isArray(docs?.results)
        ? docs.results.map((entry) => ({
            id: entry.id,
            kind: entry.kind,
            name: entry.name,
            path: entry.path,
          }))
        : [];
      return {
        report: input.report,
        relatedDocs,
        market: {
          available: market?.available ?? null,
          reason: market?.reason ?? null,
          generatedAtIso: market?.generatedAtIso ?? null,
          totals: market?.totals ?? null,
        },
      };
    `,
  },
] as const;

const MACRO_BY_NAME = new Map<string, McpCommandMacroSpec>(
  MCP_COMMAND_MACROS.map((macro) => [macro.name, macro]),
);

/** Static-only registry and runner for hardened read-only MCP command macros. */
export class McpCommandMacroRegistry {
  private constructor() {}

  /** Return true iff a tool name is inside the explicit read-only macro allowlist. */
  static isAllowlistedTool(name: string): name is CodemodeAllowlistedToolName {
    return ALLOWLIST_SET.has(name);
  }

  /** Resolve a registered macro by name, failing closed on unknown names. */
  static get(name: string): McpCommandMacroSpec {
    const found = MACRO_BY_NAME.get(name);
    if (found === undefined) {
      throw new McpCommandMacroError(
        "ERR_MCP_MACRO_UNKNOWN",
        `Unknown command macro '${name}'. Registered macros: ${MCP_COMMAND_MACRO_NAMES.join(", ")}`,
      );
    }
    return found;
  }

  /** List all registered command macros with optional generated codemode TypeScript declarations. */
  static list(
    toolSchemas?: Readonly<Record<string, CodemodeToolSchemaDescriptor>>,
    includeTypes: boolean = false,
  ): McpCommandMacroListResult {
    const macros: McpCommandMacroDescriptor[] = MCP_COMMAND_MACROS.map(
      (macro) => ({
        allowedTools: [...macro.allowedTools],
        description: macro.description,
        maxOutputBytes: macro.maxOutputBytes,
        maxToolCalls: macro.maxToolCalls,
        name: macro.name,
        perCallTimeoutMs: macro.perCallTimeoutMs,
        readOnly: macro.readOnly,
        timeoutMs: macro.timeoutMs,
        version: macro.version,
      }),
    );

    let types: string | undefined;
    if (includeTypes && toolSchemas !== undefined) {
      const filteredSchemas: Record<string, CodemodeToolSchemaDescriptor> = {};
      for (const name of CODEMODE_MACRO_TOOL_ALLOWLIST) {
        const schema = toolSchemas[name];
        if (schema !== undefined) {
          filteredSchemas[name] = schema;
        }
      }
      types = CodemodeMacroSandbox.generateTypeDeclarations(
        filteredSchemas,
        "codemode",
      );
    }

    return {
      allowlistedTools: [...CODEMODE_MACRO_TOOL_ALLOWLIST],
      macros,
      ok: true,
      runtimeNote: CODEMODE_RUNTIME_NOTE,
      schemaVersion: MCP_COMMAND_MACROS_SCHEMA_VERSION,
      ...(types !== undefined ? { types } : {}),
    };
  }

  /**
   * Validate input params against the macro's strict Zod schema, bind ONLY the
   * macro's least-privilege subset of allowlisted read-only tools, and execute
   * inside the isolated QuickJS WASM sandbox.
   */
  static async execute(
    macroName: string,
    rawParams: Readonly<Record<string, unknown>> | undefined,
    toolBindings: Readonly<Record<string, CodemodeToolBinding>>,
    overrides: McpCommandMacroRunOverrides = {},
  ): Promise<McpCommandMacroRunResult> {
    const macro = McpCommandMacroRegistry.get(macroName);
    const parsed = macro.inputSchema.safeParse(rawParams ?? {});
    if (!parsed.success) {
      const summary = parsed.error.issues
        .map((issue) => {
          const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
          return `${path}${issue.message}`;
        })
        .join("; ");
      throw new McpCommandMacroError(
        "ERR_MCP_INVALID_INPUT",
        `Invalid parameters for macro '${macro.name}': ${summary}`,
      );
    }

    // Bind strictly the intersection of macro.allowedTools and CODEMODE_MACRO_TOOL_ALLOWLIST.
    const scopedBindings: Record<string, CodemodeToolBinding> = {};
    for (const toolName of macro.allowedTools) {
      if (!McpCommandMacroRegistry.isAllowlistedTool(toolName)) {
        throw new CodemodeSandboxError(
          "ERR_CODEMODE_UNKNOWN_TOOL",
          `Tool '${toolName}' declared by macro '${macro.name}' is outside CODEMODE_MACRO_TOOL_ALLOWLIST`,
        );
      }
      const binding = toolBindings[toolName];
      if (binding === undefined) {
        throw new CodemodeSandboxError(
          "ERR_CODEMODE_UNKNOWN_TOOL",
          `Allowlisted tool binding '${toolName}' is unavailable for macro '${macro.name}'`,
        );
      }
      scopedBindings[toolName] = binding;
    }

    const execution = await CodemodeMacroSandbox.execute(
      macro.code,
      scopedBindings,
      {
        input: parsed.data,
        timeoutMs: overrides.timeoutMs ?? macro.timeoutMs,
        perCallTimeoutMs: overrides.perCallTimeoutMs ?? macro.perCallTimeoutMs,
        maxToolCalls: overrides.maxToolCalls ?? macro.maxToolCalls,
        maxOutputBytes: overrides.maxOutputBytes ?? macro.maxOutputBytes,
      },
    );

    return {
      allowedTools: [...macro.allowedTools],
      logs: execution.logs,
      macro: macro.name,
      ok: true,
      outputBytes: execution.outputBytes,
      result: execution.result,
      schemaVersion: MCP_COMMAND_MACROS_SCHEMA_VERSION,
      toolCalls: execution.toolCalls,
      version: macro.version,
    };
  }
}
