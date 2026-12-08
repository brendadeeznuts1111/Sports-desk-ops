import { z } from "zod";
import {
  CodemodeMacroSandbox,
  CodemodeSandboxError,
  DEFAULT_CODE_MODE_MAX_OUTPUT_BYTES,
  type CodemodeToolBinding,
} from "./codemode_macro_sandbox.ts";
import { McpToolHandler } from "./mcp_tool_handler.ts";

/**
 * @file lib/code_mode.ts
 * @description Sandboxed Bun Code Mode engine for programmatic tool orchestration.
 *
 * Guest TypeScript/JavaScript is stripped with `Bun.Transpiler` on the host and
 * executed inside an isolated QuickJS WASM sandbox (`lib/codemode_macro_sandbox.ts`)
 * with zero network, filesystem, or environment globals (`fetch`, `Bun`, `process`,
 * `require`, `module`, `fs`, `env` are all absent). Guest code can only invoke
 * explicitly registered `tools.*` and `mcp.<server>.*` host bindings under bounded
 * timeouts, tool-call budgets, output size caps, and error/log redaction.
 */

/**
 * Sandboxed desk-spine factory: `lib/code_mode_host.ts`.
 * Profile cells: `lib/code_mode_profile.ts` + `lib/quickjs_code_mode.ts`.
 */
export {
  createSportsdeskCodeModeHostRunner,
  createSportsdeskCodeModeRunner,
} from "./code_mode_host.ts";

export interface CodeModeTool<
  TArgs = Record<string, unknown>,
  TResult = unknown,
> {
  readonly name: string;
  readonly description: string;
  readonly parameters?: z.ZodType<TArgs> | Record<string, unknown>;
  readonly handler: (args: TArgs) => Promise<TResult> | TResult;
}

export interface ToolCallTelemetry {
  readonly tool: string;
  readonly args: unknown;
  readonly durationMs: number;
  readonly success: boolean;
  readonly rawBytes: number;
}

export interface CodeModeTelemetry {
  readonly durationMs: number;
  readonly toolCalls: readonly ToolCallTelemetry[];
  readonly totalToolCalls: number;
  readonly rawToolBytes: number;
  readonly outputBytes: number;
  readonly tokenSavingsRatio: number;
}

export interface CodeModeExecutionResult<T = unknown> {
  readonly success: boolean;
  readonly result?: T;
  readonly error?: {
    readonly message: string;
    readonly stack?: string | undefined;
    readonly code?: string | undefined;
  };
  readonly logs: readonly string[];
  readonly telemetry: CodeModeTelemetry;
}

export interface CodeModeOptions {
  /** Maximum execution duration before timing out (default 30,000ms). */
  readonly timeoutMs?: number;
  /** Maximum duration for a single tool invocation (default min(timeoutMs, 10,000ms)). */
  readonly perCallTimeoutMs?: number;
  /** Maximum tool invocations allowed within one script (default 100). */
  readonly maxToolCalls?: number;
  /** Maximum serialized JSON return size in bytes (default 256,000). */
  readonly maxOutputBytes?: number;
  /** Cancellation signal. */
  readonly signal?: AbortSignal;
}

export class CodeModeRunner {
  private readonly tools = new Map<string, CodeModeTool>();
  private readonly mcpServers = new Map<string, Map<string, CodeModeTool>>();
  private readonly transpiler = new Bun.Transpiler({ loader: "ts" });

  /** Registers a tool under the global `tools.<name>` namespace. */
  public registerTool<TArgs = Record<string, unknown>, TResult = unknown>(
    tool: CodeModeTool<TArgs, TResult>,
  ): this {
    this.tools.set(tool.name, tool as CodeModeTool);
    return this;
  }

  /** Registers a namespaced set of tools under `mcp.<serverName>.<toolName>`. */
  public registerMcpServer(
    serverName: string,
    tools: readonly CodeModeTool[],
  ): this {
    const serverMap = new Map<string, CodeModeTool>();
    for (const tool of tools) {
      serverMap.set(tool.name, tool);
    }
    this.mcpServers.set(serverName, serverMap);
    return this;
  }

  public getTool(name: string): CodeModeTool | undefined {
    return this.tools.get(name);
  }

  public listTools(): readonly CodeModeTool[] {
    return Array.from(this.tools.values());
  }

  /**
   * Generates TypeScript ambient declarations (.d.ts) describing all registered tools.
   * Can be injected directly into LLM system prompts so the model writes valid typed code.
   */
  public generateTypeDeclarations(): string {
    const lines: string[] = [
      "// TypeScript Definitions for Code Mode Ingestion & Tool Orchestration",
      "// SPDX-License-Identifier: MIT",
      "",
      "declare namespace tools {",
    ];

    for (const tool of this.tools.values()) {
      lines.push(`  /** ${tool.description.replace(/\n/g, " ")} */`);
      lines.push(
        `  function ${tool.name}(args?: Record<string, unknown>): Promise<any>;`,
      );
      lines.push("");
    }
    lines.push("}");
    lines.push("");

    if (this.mcpServers.size > 0) {
      lines.push("declare namespace mcp {");
      for (const [serverName, serverTools] of this.mcpServers.entries()) {
        lines.push(`  namespace ${serverName} {`);
        for (const tool of serverTools.values()) {
          lines.push(`    /** ${tool.description.replace(/\n/g, " ")} */`);
          lines.push(
            `    function ${tool.name}(args?: Record<string, unknown>): Promise<any>;`,
          );
        }
        lines.push("  }");
      }
      lines.push("}");
    }

    return lines.join("\n");
  }

  /**
   * Executes a TypeScript/JavaScript script inside an isolated QuickJS WASM
   * sandbox with injected read-only `tools` and `mcp` proxies.
   */
  public async execute<T = unknown>(
    code: string,
    options: CodeModeOptions = {},
  ): Promise<CodeModeExecutionResult<T>> {
    const startTime = performance.now();
    const timeoutMs = options.timeoutMs ?? 30_000;
    const perCallTimeoutMs =
      options.perCallTimeoutMs ?? Math.min(timeoutMs, 10_000);
    const maxToolCalls = options.maxToolCalls ?? 100;
    const maxOutputBytes =
      options.maxOutputBytes ?? DEFAULT_CODE_MODE_MAX_OUTPUT_BYTES;
    const toolCalls: ToolCallTelemetry[] = [];
    let totalRawToolBytes = 0;

    let transformedBody: string;
    try {
      const wrapped = `export const __code_mode_entry = async () => {\n${code}\n};`;
      const transformedModule = this.transpiler.transformSync(wrapped);
      const start = transformedModule.indexOf("{");
      const end = transformedModule.lastIndexOf("}");
      if (start < 0 || end <= start) {
        throw new Error(
          "Cannot extract function body from transformed module.",
        );
      }
      transformedBody = transformedModule.slice(start + 1, end);
    } catch (err) {
      const durationMs = performance.now() - startTime;
      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: {
          code: "ERR_CODE_MODE_TRANSPILE",
          message: McpToolHandler.redactErrorText(
            `ERR_CODE_MODE_TRANSPILE: ${rawMessage}`,
          ),
        },
        logs: [],
        telemetry: {
          durationMs,
          toolCalls,
          totalToolCalls: 0,
          rawToolBytes: 0,
          outputBytes: 0,
          tokenSavingsRatio: 1,
        },
      };
    }

    const wrapToolBinding = (
      label: string,
      tool: CodeModeTool,
      validateZod: boolean,
    ): CodemodeToolBinding => {
      return async (args: Readonly<Record<string, unknown>>) => {
        const toolStart = performance.now();
        let success = false;
        let rawBytes = 0;
        try {
          if (validateZod && tool.parameters instanceof z.ZodType) {
            tool.parameters.parse(args);
          }
          const output = await tool.handler(args as Record<string, unknown>);
          success = true;
          try {
            rawBytes = JSON.stringify(output)?.length ?? 0;
          } catch {
            // Non-JSON-serializable intermediate return reports 0 raw bytes before sandbox marshaling rejects it.
            rawBytes = 0;
          }
          totalRawToolBytes += rawBytes;
          return output;
        } finally {
          const toolDuration = performance.now() - toolStart;
          toolCalls.push({
            tool: label,
            args,
            durationMs: toolDuration,
            success,
            rawBytes,
          });
        }
      };
    };

    const toolBindings: Record<string, CodemodeToolBinding> = {};
    for (const [name, tool] of this.tools.entries()) {
      toolBindings[name] = wrapToolBinding(`tools.${name}`, tool, true);
    }

    const mcpBindings: Record<string, Record<string, CodemodeToolBinding>> = {};
    for (const [serverName, serverTools] of this.mcpServers.entries()) {
      const boundServer: Record<string, CodemodeToolBinding> = {};
      for (const [toolName, tool] of serverTools.entries()) {
        boundServer[toolName] = wrapToolBinding(
          `mcp.${serverName}.${toolName}`,
          tool,
          false,
        );
      }
      mcpBindings[serverName] = boundServer;
    }

    try {
      const execution = await CodemodeMacroSandbox.executeCodeMode(
        transformedBody,
        { tools: toolBindings, mcp: mcpBindings },
        {
          timeoutMs,
          perCallTimeoutMs,
          maxToolCalls,
          maxOutputBytes,
          signal: options.signal,
        },
      );
      const durationMs = performance.now() - startTime;
      const outputBytes = execution.outputBytes;
      const tokenSavingsRatio =
        totalRawToolBytes > 0 && outputBytes > 0
          ? Number((totalRawToolBytes / outputBytes).toFixed(2))
          : 1;

      return {
        success: true,
        result: execution.result as T,
        logs: execution.logs,
        telemetry: {
          durationMs,
          toolCalls,
          totalToolCalls: toolCalls.length,
          rawToolBytes: totalRawToolBytes,
          outputBytes,
          tokenSavingsRatio,
        },
      };
    } catch (err) {
      const durationMs = performance.now() - startTime;
      const codeName =
        err instanceof CodemodeSandboxError ? err.errorCode : undefined;
      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: {
          ...(codeName !== undefined ? { code: codeName } : {}),
          message: McpToolHandler.redactErrorText(rawMessage),
        },
        logs: [],
        telemetry: {
          durationMs,
          toolCalls,
          totalToolCalls: toolCalls.length,
          rawToolBytes: totalRawToolBytes,
          outputBytes: 0,
          tokenSavingsRatio: 1,
        },
      };
    }
  }
}
