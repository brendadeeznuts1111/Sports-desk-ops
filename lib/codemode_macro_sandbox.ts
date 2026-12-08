/**
 * @file lib/codemode_macro_sandbox.ts
 * @description Hardened local `@cloudflare/codemode`-pattern sandbox executor for
 * read-only MCP command macros under Bun 1.4.5.
 *
 * Architectural note on `@cloudflare/codemode@0.5.7`:
 * The upstream `@cloudflare/codemode` package unconditionally imports
 * `DurableObject`, `RpcTarget`, and `WorkerEntrypoint` from the Cloudflare
 * Workers runtime built-in `cloudflare:workers`, and its `DynamicWorkerExecutor`
 * requires a Cloudflare `WorkerLoader` binding (`env.LOADER`). Neither exists
 * in local Bun stdio MCP processes.
 *
 * This module implements the exact same `@cloudflare/codemode` architecture
 * locally using the repository's existing `quickjs-emscripten` WASM isolate:
 *  1. Typed `declare const codemode: { ... }` declarations generated directly
 *     from allowlisted MCP tool JSON Schemas (mirroring `generateTypesFromJsonSchema`).
 *  2. Fresh QuickJS WASM runtime per execution with zero network (`fetch`,
 *     `WebSocket`, `XMLHttpRequest`), zero filesystem (`fs`, `Bun`, `Deno`,
 *     `require`, `module`), and zero environment (`process`, `env`) globals.
 *  3. Frozen `codemode` namespace Proxy exposing ONLY explicitly allowlisted
 *     async read-only tool bindings, failing closed on any unknown tool access.
 *  4. Per-call timeouts (`McpToolHandler.withTimeout`), per-macro timeouts
 *     (both QuickJS interrupt deadline and host `McpToolHandler.withTimeout`),
 *     a strict max tool-call budget, a strict serialized output byte cap, and
 *     `McpToolHandler.redactErrorText` on every error and captured log line.
 */

import {
  getQuickJS,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import {
  McpToolHandler,
  type JsonSchemaPropertySpec,
} from "./mcp_tool_handler.ts";
import { isRecord } from "./shared_primitives.ts";

export const CODEMODE_RUNTIME_NOTE =
  "Local Bun QuickJS-WASM implementation of the @cloudflare/codemode Executor + generated typed codemode namespace pattern; upstream @cloudflare/codemode@0.5.7 imports cloudflare:workers and requires DynamicWorkerExecutor (WorkerLoader), which cannot run in local Bun stdio MCP servers.";

export const DEFAULT_CODEMODE_MACRO_TIMEOUT_MS = 10_000 as const;
export const DEFAULT_CODEMODE_CALL_TIMEOUT_MS = 5_000 as const;
const DEFAULT_CODEMODE_MAX_TOOL_CALLS = 8 as const;
export const MAX_CODEMODE_TOOL_CALLS_CEILING = 20 as const;
export const DEFAULT_CODEMODE_MAX_OUTPUT_BYTES = 24_000 as const;
const MAX_CODEMODE_GUEST_ARG_CHARS = 256_000 as const;
const MAX_CODEMODE_TOOL_RESULT_CHARS = 512_000 as const;
const MAX_CODEMODE_LOG_LINES = 50 as const;

const DEFAULT_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const MIN_MEMORY_LIMIT_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_STACK_BYTES = 1 * 1024 * 1024;

export type CodemodeToolBinding = (
  args: Readonly<Record<string, unknown>>,
) => Promise<unknown> | unknown;

export interface CodemodeToolSchemaDescriptor {
  readonly description?: string | undefined;
  readonly parameters?:
    | {
        readonly properties?:
          Readonly<Record<string, JsonSchemaPropertySpec>> | undefined;
        readonly required?: readonly string[] | undefined;
        readonly additionalProperties?: boolean | undefined;
      }
    | undefined;
}

interface CodemodeSandboxOptions {
  readonly input?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly perCallTimeoutMs?: number | undefined;
  readonly maxToolCalls?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly memoryLimitBytes?: number | undefined;
  readonly namespace?: string | undefined;
}

interface CodemodeExecuteResult {
  readonly result: unknown;
  readonly toolCalls: number;
  readonly outputBytes: number;
  readonly logs: readonly string[];
}

type CodemodeErrorCode =
  | "ERR_CODEMODE_UNKNOWN_TOOL"
  | "ERR_CODEMODE_MAX_TOOL_CALLS"
  | "ERR_CODEMODE_OUTPUT_TOO_LARGE"
  | "ERR_CODEMODE_EXECUTION_FAILED"
  | "ERR_CODEMODE_TIMEOUT"
  | "ERR_CODEMODE_SERIALIZATION_FAILED";

export class CodemodeSandboxError extends Error {
  readonly errorCode: CodemodeErrorCode;

  constructor(errorCode: CodemodeErrorCode, message: string) {
    super(McpToolHandler.redactErrorText(message));
    this.name = "CodemodeSandboxError";
    this.errorCode = errorCode;
  }
}

let quickJSPromise: Promise<QuickJSWASMModule> | undefined;

function loadQuickJS(): Promise<QuickJSWASMModule> {
  quickJSPromise ??= getQuickJS();
  return quickJSPromise;
}

function positiveIntOr(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(1, Math.trunc(value));
}

function formatIdentifierKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? key : JSON.stringify(key);
}

function jsonSchemaPropertyToTs(spec: JsonSchemaPropertySpec): string {
  if (Array.isArray(spec.enum) && spec.enum.length > 0) {
    return spec.enum.map((entry) => JSON.stringify(entry)).join(" | ");
  }
  switch (spec.type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "array":
      return `readonly (${spec.items ? jsonSchemaPropertyToTs(spec.items) : "unknown"})[]`;
    case "object": {
      const properties = spec.properties ?? {};
      const required = new Set(spec.required ?? []);
      const keys = Object.keys(properties).sort();
      if (keys.length === 0) {
        return spec.additionalProperties === false
          ? "Record<string, never>"
          : "Record<string, unknown>";
      }
      const members = keys.map((key) => {
        const prop = properties[key];
        const optional = required.has(key) ? "" : "?";
        const tsType = prop ? jsonSchemaPropertyToTs(prop) : "unknown";
        return `readonly ${formatIdentifierKey(key)}${optional}: ${tsType}`;
      });
      return `{ ${members.join("; ")} }`;
    }
    default:
      return "unknown";
  }
}

function extractErrorCodeFromMessage(message: string): CodemodeErrorCode {
  if (message.includes("ERR_CODEMODE_UNKNOWN_TOOL")) {
    return "ERR_CODEMODE_UNKNOWN_TOOL";
  }
  if (message.includes("ERR_CODEMODE_MAX_TOOL_CALLS")) {
    return "ERR_CODEMODE_MAX_TOOL_CALLS";
  }
  if (message.includes("ERR_CODEMODE_OUTPUT_TOO_LARGE")) {
    return "ERR_CODEMODE_OUTPUT_TOO_LARGE";
  }
  if (
    message.includes("ERR_MCP_TOOL_TIMEOUT") ||
    message.includes("ERR_CODEMODE_TIMEOUT") ||
    message.includes("interrupted") ||
    message.includes("timed out")
  ) {
    return "ERR_CODEMODE_TIMEOUT";
  }
  if (message.includes("ERR_CODEMODE_SERIALIZATION_FAILED")) {
    return "ERR_CODEMODE_SERIALIZATION_FAILED";
  }
  return "ERR_CODEMODE_EXECUTION_FAILED";
}

function formatHostErrorForGuest(error: unknown): string {
  const rawMsg = error instanceof Error ? error.message : String(error);
  const redacted = McpToolHandler.redactErrorText(rawMsg);
  if (
    isRecord(error) &&
    typeof error.errorCode === "string" &&
    error.errorCode.trim() !== "" &&
    !redacted.includes(error.errorCode)
  ) {
    return `${error.errorCode}: ${redacted}`;
  }
  return redacted;
}

function describeGuestError(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
): string {
  const dumped: unknown = ctx.dump(handle);
  if (typeof dumped === "string") {
    return McpToolHandler.redactErrorText(dumped);
  }
  if (isRecord(dumped)) {
    const name = typeof dumped.name === "string" ? dumped.name : "Error";
    const message =
      typeof dumped.message === "string"
        ? dumped.message
        : JSON.stringify(dumped);
    return McpToolHandler.redactErrorText(`${name}: ${message}`);
  }
  return McpToolHandler.redactErrorText(String(dumped));
}

function toGuestValue(
  ctx: QuickJSContext,
  value: unknown,
  maxChars: number,
  label: string,
): QuickJSHandle {
  const encoded = JSON.stringify(value === undefined ? null : value);
  if (encoded === undefined) {
    throw new CodemodeSandboxError(
      "ERR_CODEMODE_SERIALIZATION_FAILED",
      `${label} could not be JSON-serialized`,
    );
  }
  if (encoded.length > maxChars) {
    throw new CodemodeSandboxError(
      "ERR_CODEMODE_OUTPUT_TOO_LARGE",
      `${label} exceeded ${maxChars} serialized chars`,
    );
  }
  const parsed = ctx.evalCode(`(${encoded})`, `${label}.json`);
  if (parsed.error) {
    const msg = describeGuestError(ctx, parsed.error);
    parsed.error.dispose();
    throw new CodemodeSandboxError(
      "ERR_CODEMODE_SERIALIZATION_FAILED",
      `Failed to marshal ${label} into sandbox: ${msg}`,
    );
  }
  return parsed.value;
}

function normalizeGuestArgs(raw: unknown): Readonly<Record<string, unknown>> {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isRecord(raw)) {
    throw new CodemodeSandboxError(
      "ERR_CODEMODE_SERIALIZATION_FAILED",
      "Tool binding arguments must be a plain JSON object",
    );
  }
  const encoded = JSON.stringify(raw);
  if (encoded === undefined || encoded.length > MAX_CODEMODE_GUEST_ARG_CHARS) {
    throw new CodemodeSandboxError(
      "ERR_CODEMODE_SERIALIZATION_FAILED",
      `Tool binding arguments exceeded ${MAX_CODEMODE_GUEST_ARG_CHARS} chars`,
    );
  }
  const cloned: unknown = JSON.parse(encoded);
  return isRecord(cloned) ? cloned : {};
}

type SettledGuestPromise =
  { readonly value: QuickJSHandle } | { readonly error: QuickJSHandle };

/** Static-only `@cloudflare/codemode`-pattern sandbox and type generator backed by QuickJS WASM. */
export class CodemodeMacroSandbox {
  private constructor() {}

  /**
   * Generate `@cloudflare/codemode`-style TypeScript declarations for a set of
   * allowlisted MCP tools from their JSON Schema parameter definitions.
   */
  static generateTypeDeclarations(
    tools: Readonly<Record<string, CodemodeToolSchemaDescriptor>>,
    namespace: string = "codemode",
  ): string {
    const safeNs = /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(namespace)
      ? namespace
      : "codemode";
    const sortedNames = Object.keys(tools).sort();
    const lines: string[] = [
      `// Generated @cloudflare/codemode-pattern declarations for allowlisted read-only tools`,
      `declare const ${safeNs}: {`,
    ];
    for (const name of sortedNames) {
      const descriptor = tools[name];
      if (!descriptor) continue;
      if (
        typeof descriptor.description === "string" &&
        descriptor.description.trim() !== ""
      ) {
        const cleanDesc = descriptor.description
          .replace(/\s+/gu, " ")
          .replace(/\*\//gu, "*\\/")
          .trim();
        lines.push(`  /** ${cleanDesc} */`);
      }
      const params = descriptor.parameters;
      const hasRequired = (params?.required?.length ?? 0) > 0;
      const argSpec: JsonSchemaPropertySpec = {
        type: "object",
        ...(params?.properties !== undefined
          ? { properties: params.properties }
          : {}),
        ...(params?.required !== undefined
          ? { required: params.required }
          : {}),
        ...(params?.additionalProperties !== undefined
          ? { additionalProperties: params.additionalProperties }
          : {}),
      };
      const argType = jsonSchemaPropertyToTs(argSpec);
      const optionalArg = hasRequired ? "" : "?";
      lines.push(
        `  readonly ${formatIdentifierKey(name)}: (args${optionalArg}: ${argType}) => Promise<unknown>;`,
      );
    }
    lines.push("};");
    return lines.join("\n");
  }

  /**
   * Execute JavaScript code inside a fresh isolated QuickJS WASM sandbox with
   * ONLY the explicitly provided async tool bindings under `codemode.*` (or a
   * custom namespace) and a frozen `input` object.
   */
  static async execute(
    code: string,
    bindings: Readonly<Record<string, CodemodeToolBinding>>,
    options: CodemodeSandboxOptions = {},
  ): Promise<CodemodeExecuteResult> {
    const timeoutMs = positiveIntOr(
      options.timeoutMs,
      DEFAULT_CODEMODE_MACRO_TIMEOUT_MS,
    );
    const perCallTimeoutMs = Math.min(
      timeoutMs,
      positiveIntOr(options.perCallTimeoutMs, DEFAULT_CODEMODE_CALL_TIMEOUT_MS),
    );
    const maxToolCalls = Math.min(
      MAX_CODEMODE_TOOL_CALLS_CEILING,
      positiveIntOr(options.maxToolCalls, DEFAULT_CODEMODE_MAX_TOOL_CALLS),
    );
    const maxOutputBytes = positiveIntOr(
      options.maxOutputBytes,
      DEFAULT_CODEMODE_MAX_OUTPUT_BYTES,
    );
    const memoryLimitBytes = Math.max(
      MIN_MEMORY_LIMIT_BYTES,
      positiveIntOr(options.memoryLimitBytes, DEFAULT_MEMORY_LIMIT_BYTES),
    );
    const namespace =
      typeof options.namespace === "string" &&
      /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(options.namespace)
        ? options.namespace
        : "codemode";

    const QuickJS = await loadQuickJS();
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(memoryLimitBytes);
    runtime.setMaxStackSize(DEFAULT_MAX_STACK_BYTES);
    runtime.setInterruptHandler(
      shouldInterruptAfterDeadline(Date.now() + timeoutMs),
    );

    const ctx = runtime.newContext();
    const cleanup: QuickJSHandle[] = [];
    const deferreds = new Set<QuickJSDeferredPromise>();
    const logs: string[] = [];
    let toolCalls = 0;
    let disposed = false;

    const pumpJobsSafe = (): void => {
      if (disposed) return;
      const pumped = runtime.executePendingJobs();
      if ("error" in pumped && pumped.error !== undefined) {
        pumped.error.dispose();
      }
    };

    try {
      // Install redacted in-memory console capture (never writes to host stdout/stderr).
      const consoleObj = ctx.newObject();
      cleanup.push(consoleObj);
      for (const level of ["log", "warn", "error"] as const) {
        const logFn = ctx.newFunction(level, (...argHandles) => {
          if (logs.length >= MAX_CODEMODE_LOG_LINES) return ctx.undefined;
          const parts = argHandles.map((handle) => {
            const dumped: unknown = ctx.dump(handle);
            return typeof dumped === "string" ? dumped : JSON.stringify(dumped);
          });
          logs.push(
            McpToolHandler.redactErrorText(`[${level}] ${parts.join(" ")}`),
          );
          return ctx.undefined;
        });
        cleanup.push(logFn);
        ctx.setProp(consoleObj, level, logFn);
      }
      ctx.setProp(ctx.global, "console", consoleObj);

      // Install allowlisted async tool bindings under a hidden raw bag, then wrap in a
      // frozen fail-closed Proxy on `globalThis[namespace]`.
      const rawBindingsObj = ctx.newObject();
      cleanup.push(rawBindingsObj);
      const allowedNames = Object.keys(bindings).sort();

      for (const toolName of allowedNames) {
        const hostFn = bindings[toolName];
        if (!hostFn) continue;
        const boundFn = ctx.newFunction(toolName, (argHandle) => {
          if (disposed) return ctx.undefined;
          toolCalls += 1;
          if (toolCalls > maxToolCalls) {
            return {
              error: ctx.newError(
                `ERR_CODEMODE_MAX_TOOL_CALLS: exceeded budget of ${maxToolCalls} tool calls`,
              ),
            };
          }

          let argsObj: Readonly<Record<string, unknown>>;
          try {
            const rawArg: unknown =
              argHandle === undefined ? undefined : ctx.dump(argHandle);
            argsObj = normalizeGuestArgs(rawArg);
          } catch (error) {
            return { error: ctx.newError(formatHostErrorForGuest(error)) };
          }

          const deferred = ctx.newPromise();
          deferreds.add(deferred);

          void McpToolHandler.withTimeout(toolName, perCallTimeoutMs, () =>
            hostFn(argsObj),
          ).then(
            (resolved) => {
              if (disposed) return;
              try {
                const guestVal = toGuestValue(
                  ctx,
                  resolved,
                  MAX_CODEMODE_TOOL_RESULT_CHARS,
                  `tool:${toolName}`,
                );
                deferred.resolve(guestVal);
                guestVal.dispose();
              } catch (marshalError) {
                const errHandle = ctx.newError(
                  formatHostErrorForGuest(marshalError),
                );
                deferred.reject(errHandle);
                errHandle.dispose();
              }
              pumpJobsSafe();
            },
            (rejected) => {
              if (disposed) return;
              const errHandle = ctx.newError(formatHostErrorForGuest(rejected));
              deferred.reject(errHandle);
              errHandle.dispose();
              pumpJobsSafe();
            },
          );

          return deferred.handle;
        });
        cleanup.push(boundFn);
        ctx.setProp(rawBindingsObj, toolName, boundFn);
      }

      ctx.setProp(ctx.global, "__codemode_raw__", rawBindingsObj);

      // Install frozen `input` object into the guest realm.
      const inputHandle = toGuestValue(
        ctx,
        options.input ?? {},
        MAX_CODEMODE_GUEST_ARG_CHARS,
        "macro_input",
      );
      cleanup.push(inputHandle);
      ctx.setProp(ctx.global, "__codemode_input__", inputHandle);

      const bootstrap = ctx.evalCode(
        `(function() {
          const deepFreeze = (obj) => {
            if (obj === null || typeof obj !== "object") return obj;
            Object.freeze(obj);
            for (const key of Object.keys(obj)) deepFreeze(obj[key]);
            return obj;
          };
          const raw = globalThis.__codemode_raw__;
          delete globalThis.__codemode_raw__;
          const allowed = Object.freeze(Object.assign(Object.create(null), raw));
          const proxy = new Proxy(allowed, {
            get(target, prop) {
              if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(target, prop)) {
                return target[prop];
              }
              if (prop === "then" || typeof prop === "symbol") return undefined;
              throw new Error("ERR_CODEMODE_UNKNOWN_TOOL: tool '" + String(prop) + "' is not allowlisted in this sandbox");
            },
            set() {
              throw new Error("ERR_CODEMODE_EXECUTION_FAILED: codemode namespace is read-only");
            },
            deleteProperty() {
              throw new Error("ERR_CODEMODE_EXECUTION_FAILED: codemode namespace is read-only");
            }
          });
          Object.defineProperty(globalThis, ${JSON.stringify(namespace)}, {
            value: proxy,
            writable: false,
            enumerable: true,
            configurable: false
          });
          const frozenInput = deepFreeze(globalThis.__codemode_input__);
          delete globalThis.__codemode_input__;
          Object.defineProperty(globalThis, "input", {
            value: frozenInput,
            writable: false,
            enumerable: true,
            configurable: false
          });
          Object.freeze(globalThis.console);
        })()`,
        "codemode-bootstrap.js",
      );
      if (bootstrap.error) {
        const msg = describeGuestError(ctx, bootstrap.error);
        bootstrap.error.dispose();
        throw new CodemodeSandboxError(
          "ERR_CODEMODE_EXECUTION_FAILED",
          `Sandbox bootstrap failed: ${msg}`,
        );
      }
      bootstrap.value.dispose();

      const evalResult = ctx.evalCode(
        `(async function() {\n${code}\n})()`,
        "codemode-macro.js",
      );
      if (evalResult.error) {
        const msg = describeGuestError(ctx, evalResult.error);
        evalResult.error.dispose();
        throw new CodemodeSandboxError(extractErrorCodeFromMessage(msg), msg);
      }

      const outcomes: SettledGuestPromise[] = [];
      const settling = ctx.resolvePromise(evalResult.value);
      settling.then(
        (outcome) => {
          outcomes.push(outcome);
        },
        () => {
          // Expected if runtime is disposed after timeout.
        },
      );

      try {
        await McpToolHandler.withTimeout(
          "codemode_macro",
          timeoutMs,
          async () => {
            const deadline = Date.now() + timeoutMs;
            while (outcomes.length === 0) {
              const jobs = runtime.executePendingJobs();
              if ("error" in jobs && jobs.error !== undefined) {
                const msg = describeGuestError(ctx, jobs.error);
                jobs.error.dispose();
                throw new CodemodeSandboxError(
                  extractErrorCodeFromMessage(msg),
                  msg,
                );
              }
              if (outcomes.length > 0) break;
              if (Date.now() > deadline) {
                throw new CodemodeSandboxError(
                  "ERR_CODEMODE_TIMEOUT",
                  `Macro sandbox execution timed out after ${timeoutMs}ms`,
                );
              }
              await Bun.sleep(1);
            }
          },
        );
      } catch (error) {
        if (error instanceof CodemodeSandboxError) throw error;
        const msg = McpToolHandler.redactErrorText(
          error instanceof Error ? error.message : String(error),
        );
        throw new CodemodeSandboxError(extractErrorCodeFromMessage(msg), msg);
      } finally {
        evalResult.value.dispose();
      }

      const settled = outcomes[0];
      if (settled === undefined) {
        throw new CodemodeSandboxError(
          "ERR_CODEMODE_TIMEOUT",
          `Macro sandbox promise did not settle within ${timeoutMs}ms`,
        );
      }
      if ("error" in settled) {
        const msg = describeGuestError(ctx, settled.error);
        settled.error.dispose();
        throw new CodemodeSandboxError(extractErrorCodeFromMessage(msg), msg);
      }

      let rawValue: unknown;
      try {
        rawValue = ctx.dump(settled.value);
      } finally {
        settled.value.dispose();
      }

      if (typeof rawValue === "function" || typeof rawValue === "symbol") {
        throw new CodemodeSandboxError(
          "ERR_CODEMODE_SERIALIZATION_FAILED",
          "Macro sandbox returned a non-JSON value",
        );
      }

      const serialized = JSON.stringify(
        rawValue === undefined ? null : rawValue,
      );
      if (serialized === undefined) {
        throw new CodemodeSandboxError(
          "ERR_CODEMODE_SERIALIZATION_FAILED",
          "Macro sandbox output could not be serialized to JSON",
        );
      }
      const outputBytes = Buffer.byteLength(serialized, "utf8");
      if (outputBytes > maxOutputBytes) {
        throw new CodemodeSandboxError(
          "ERR_CODEMODE_OUTPUT_TOO_LARGE",
          `Macro output (${outputBytes} bytes) exceeded cap of ${maxOutputBytes} bytes`,
        );
      }

      return {
        result: JSON.parse(serialized),
        toolCalls,
        outputBytes,
        logs,
      };
    } finally {
      disposed = true;
      for (const deferred of deferreds) {
        deferred.dispose();
      }
      deferreds.clear();
      for (const handle of cleanup) {
        handle.dispose();
      }
      ctx.dispose();
      runtime.dispose();
    }
  }
}
