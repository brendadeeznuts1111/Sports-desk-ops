/**
 * @file lib/quickjs_sandbox_primitives.ts
 * @description Shared QuickJS WASM sandbox primitives used by both
 * `lib/codemode_macro_sandbox.ts` and `lib/quickjs_code_mode.ts`:
 *  - Single cached `getQuickJS()` WASM module loader
 *  - Single redacted guest error extractor (`McpToolHandler.redactErrorText`)
 *  - Single serialized output byte-cap guard
 */

import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import { McpToolHandler } from "./mcp_tool_handler.ts";
import { isRecord } from "./shared_primitives.ts";

let quickJsModulePromise: Promise<QuickJSWASMModule> | undefined;

/** Static-only SSOT helpers for QuickJS WASM sandboxes. */
export class QuickJsSandboxPrimitives {
  private constructor() {}

  /** Load and cache the QuickJS WASM module once per process. */
  static loadQuickJs(): Promise<QuickJSWASMModule> {
    quickJsModulePromise ??= getQuickJS();
    return quickJsModulePromise;
  }

  /**
   * Read a QuickJS error handle (Error instances dump as `{}` without reading
   * `name`/`message` properties) and redact secrets/paths with
   * `McpToolHandler.redactErrorText`.
   */
  static describeRedactedGuestError(
    ctx: QuickJSContext,
    handle: QuickJSHandle,
  ): string {
    const readProp = (prop: string): string | null => {
      const propHandle = ctx.getProp(handle, prop);
      if (!propHandle) return null;
      try {
        const value: unknown = ctx.dump(propHandle);
        return typeof value === "string" ? value : null;
      } finally {
        propHandle.dispose();
      }
    };

    const name = readProp("name");
    const message = readProp("message");
    if (name !== null || message !== null) {
      return McpToolHandler.redactErrorText(
        `${name ?? "Error"}: ${message ?? ""}`.trim(),
      );
    }

    const dumped: unknown = ctx.dump(handle);
    if (typeof dumped === "string") {
      return McpToolHandler.redactErrorText(dumped);
    }
    if (isRecord(dumped)) {
      const dumpName = typeof dumped.name === "string" ? dumped.name : "Error";
      const dumpMsg =
        typeof dumped.message === "string"
          ? dumped.message
          : JSON.stringify(dumped);
      return McpToolHandler.redactErrorText(`${dumpName}: ${dumpMsg}`);
    }
    return McpToolHandler.redactErrorText(String(dumped));
  }

  /**
   * Verify a guest return value serializes within `maxOutputBytes` UTF-8 bytes
   * and return its serialized byte length. Fails closed when exceeded.
   */
  static assertBoundedOutputBytes(
    value: unknown,
    maxOutputBytes: number,
    errorCode: string,
  ): number {
    const serialized = JSON.stringify(value === undefined ? null : value);
    if (serialized === undefined) {
      throw new Error(
        `${errorCode}: guest return value is not JSON-serializable`,
      );
    }
    const byteLength = Buffer.byteLength(serialized, "utf8");
    const cap = Math.max(1, Math.trunc(maxOutputBytes));
    if (byteLength > cap) {
      throw new Error(
        `${errorCode}: guest output (${byteLength} bytes) exceeds limit (${cap} bytes)`,
      );
    }
    return byteLength;
  }
}
