/**
 * @file lib/mcp_tool_handler.ts
 * @description Shared typed MCP tool execution, boundary schema validation,
 * timeout bounding, and redacted result/error envelope helpers used across the
 * stdio (`sportsdesk-desk`, `dx`) and StreamableHTTP (`sportsdesk-ops`) servers.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isRecord } from "./shared_primitives.ts";

export const DEFAULT_MCP_TOOL_TIMEOUT_MS = 30_000 as const;
export const DEFAULT_MCP_MAX_OUTPUT_BYTES = 512 * 1024;

export class McpToolTimeoutError extends Error {
  readonly errorCode = "ERR_MCP_TOOL_TIMEOUT" as const;
  readonly toolName: string;
  readonly timeoutMs: number;

  constructor(toolName: string, timeoutMs: number) {
    super(`MCP tool '${toolName}' timed out after ${timeoutMs}ms`);
    this.name = "McpToolTimeoutError";
    this.toolName = toolName;
    this.timeoutMs = timeoutMs;
  }
}

export interface JsonSchemaPropertySpec {
  readonly type?: string;
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchemaPropertySpec>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: JsonSchemaPropertySpec;
}

export interface McpToolExecutionOptions<
  TInput extends Readonly<Record<string, unknown>>,
> {
  readonly toolName: string;
  readonly inputSchema: z.ZodRawShape;
  readonly fallbackErrorCode: string;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly strictInput?: boolean | undefined;
  readonly handler: (input: TInput) => Promise<unknown> | unknown;
  readonly mapError?:
    ((error: unknown) => CallToolResult | undefined) | undefined;
}

const REDACTION_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, "Bearer [REDACTED]"],
  [/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+):([^/@\s]+)@/giu, "$1[REDACTED]@"],
  [/file:\/\/[^\s"'`)\]}]+/giu, "file://[REDACTED]"],
  [
    /(?:^|(?<=[\s"'`(=]))\/(?:home|Users|root|tmp|var|etc|opt|workspace)\/[^\s"'`)\]}]+/gu,
    "[REDACTED_PATH]",
  ],
  [/\b[0-9a-f]{40,}\b/giu, "[REDACTED_HEX]"],
];

function extractErrorCode(error: unknown, fallbackCode: string): string {
  if (isRecord(error)) {
    if (typeof error.errorCode === "string" && error.errorCode.trim() !== "") {
      return error.errorCode;
    }
    if (typeof error.code === "string" && error.code.trim() !== "") {
      return error.code;
    }
  }
  return fallbackCode;
}

function isCallToolResult(value: unknown): value is CallToolResult {
  return (
    isRecord(value) &&
    Array.isArray(value.content) &&
    value.content.every(
      (part) => isRecord(part) && typeof part.type === "string",
    )
  );
}

/** Shared static-only helper namespace for MCP tool boundary validation, timeouts, and envelopes. */
export class McpToolHandler {
  private constructor() {}

  /** Scrub credential-shaped strings, URL userinfo, and host paths from tool errors. */
  static redactErrorText(raw: string): string {
    let scrubbed = raw;
    for (const [pattern, replacement] of REDACTION_PATTERNS) {
      scrubbed = scrubbed.replace(pattern, replacement);
    }
    return scrubbed;
  }

  /** Standard structured JSON + text CallToolResult envelope with fail-closed output size cap. */
  static ok(
    payload: unknown,
    maxOutputBytes: number = DEFAULT_MCP_MAX_OUTPUT_BYTES,
  ): CallToolResult {
    const serialized = JSON.stringify(payload);
    const byteLength = Buffer.byteLength(serialized, "utf8");
    const cap = Math.max(1, Math.trunc(maxOutputBytes));
    if (byteLength > cap) {
      return McpToolHandler.errorResult(
        new Error(
          `MCP tool output (${byteLength} bytes) exceeds maximum allowed size (${cap} bytes)`,
        ),
        "ERR_MCP_OUTPUT_TOO_LARGE",
      );
    }
    const structured = isRecord(payload) ? payload : { value: payload };
    return {
      structuredContent: structured,
      content: [{ type: "text", text: serialized }],
    };
  }

  /** Uniform redacted error envelope (JSON by default, or plain text when callers require it). */
  static errorResult(
    error: unknown,
    fallbackCode: string,
    options?: { readonly plainText?: string | undefined },
  ): CallToolResult {
    if (options?.plainText !== undefined) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: McpToolHandler.redactErrorText(options.plainText),
          },
        ],
      };
    }
    const errorCode = extractErrorCode(error, fallbackCode);
    const rawMessage = error instanceof Error ? error.message : String(error);
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: false,
            errorCode,
            message: McpToolHandler.redactErrorText(rawMessage),
          }),
        },
      ],
    };
  }

  /** Bound an async or sync tool invocation with an explicit timeout and guaranteed timer cleanup. */
  static async withTimeout<T>(
    toolName: string,
    timeoutMs: number,
    run: () => Promise<T> | T,
  ): Promise<T> {
    const boundedMs = Math.max(1, Math.trunc(timeoutMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new McpToolTimeoutError(toolName, boundedMs));
        }, boundedMs);
        Promise.resolve().then(run).then(resolve, reject);
      });
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /** Recursively compile a JSON Schema property spec (including nested objects/arrays/enums) to Zod. */
  static jsonSchemaPropertyToZod(
    spec: JsonSchemaPropertySpec,
    required: boolean,
  ): z.ZodType {
    let schema: z.ZodType;
    if (Array.isArray(spec.enum) && spec.enum.length > 0) {
      schema = z.enum(spec.enum as [string, ...string[]]);
    } else {
      switch (spec.type) {
        case "boolean":
          schema = z.boolean();
          break;
        case "integer":
          schema = z.number().int();
          break;
        case "number":
          schema = z.number();
          break;
        case "string":
          schema = z.string();
          break;
        case "array":
          schema = z.array(
            spec.items !== undefined
              ? McpToolHandler.jsonSchemaPropertyToZod(spec.items, true)
              : z.unknown(),
          );
          break;
        case "object": {
          const nestedShape = McpToolHandler.jsonSchemaToZodShape({
            properties: spec.properties,
            required: spec.required,
          });
          schema =
            spec.additionalProperties === false
              ? z.strictObject(nestedShape)
              : z.object(nestedShape);
          break;
        }
        default:
          schema = z.unknown();
      }
    }
    if (!required) schema = schema.optional();
    if (typeof spec.description === "string" && spec.description !== "") {
      schema = schema.describe(spec.description);
    }
    return schema;
  }

  /** Compile a JSON Schema object parameter definition into a Zod raw shape for McpServer.registerTool. */
  static jsonSchemaToZodShape(parameters: {
    readonly properties?:
      Readonly<Record<string, JsonSchemaPropertySpec>> | undefined;
    readonly required?: readonly string[] | undefined;
  }): Record<string, z.ZodType> {
    const properties = parameters.properties ?? {};
    const required = new Set(parameters.required ?? []);
    const shape: Record<string, z.ZodType> = {};
    for (const [key, spec] of Object.entries(properties)) {
      shape[key] = McpToolHandler.jsonSchemaPropertyToZod(
        spec,
        required.has(key),
      );
    }
    return shape;
  }

  /**
   * Execute a typed MCP tool handler with boundary Zod validation, bounded timeout,
   * consistent structured result wrapping, and redacted error envelopes.
   */
  static async execute<TInput extends Readonly<Record<string, unknown>>>(
    options: McpToolExecutionOptions<TInput>,
    rawInput: unknown,
  ): Promise<CallToolResult> {
    const baseSchema = z.object(options.inputSchema);
    const schema =
      options.strictInput === false ? baseSchema : baseSchema.strict();
    const parsed = schema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      const summary = parsed.error.issues
        .map((issue) => {
          const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
          return `${path}${issue.message}`;
        })
        .join("; ");
      return McpToolHandler.errorResult(
        new Error(`Invalid arguments for '${options.toolName}': ${summary}`),
        "ERR_MCP_INVALID_INPUT",
      );
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_TOOL_TIMEOUT_MS;
    const maxOutputBytes =
      options.maxOutputBytes ?? DEFAULT_MCP_MAX_OUTPUT_BYTES;
    try {
      const result = await McpToolHandler.withTimeout(
        options.toolName,
        timeoutMs,
        () => options.handler(parsed.data as TInput),
      );
      if (isCallToolResult(result)) {
        const cap = Math.max(1, Math.trunc(maxOutputBytes));
        const byteLength = Buffer.byteLength(JSON.stringify(result), "utf8");
        if (byteLength > cap) {
          return McpToolHandler.errorResult(
            new Error(
              `MCP tool '${options.toolName}' output (${byteLength} bytes) exceeds maximum allowed size (${cap} bytes)`,
            ),
            "ERR_MCP_OUTPUT_TOO_LARGE",
          );
        }
        return result;
      }
      return McpToolHandler.ok(result, maxOutputBytes);
    } catch (error) {
      if (options.mapError !== undefined) {
        const mapped = options.mapError(error);
        if (mapped !== undefined) return mapped;
      }
      return McpToolHandler.errorResult(error, options.fallbackErrorCode);
    }
  }
}
