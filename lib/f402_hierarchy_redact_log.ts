/**
 * Redacting capture log lines (File I/O: `Bun.file().writer()`).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { redactUnknown } from "./f402_hierarchy_redact.ts";

export { redactUnknown };

let sink: Bun.FileSink | null = null;
let sinkPath: string | null = null;

/** `FileSink.write`/`flush`/`end` return a number for files or a Promise for pipes. */
function observeSinkResult(result: number | Promise<number>): void {
  if (typeof result !== "number") void result.catch(() => undefined);
}

function captureSink(path: string): Bun.FileSink {
  const resolved = resolve(path);
  if (sink !== null && sinkPath === resolved) return sink;
  // Close the previous sink so buffered bytes flush, then truncate explicitly: on Bun 1.4.5+,
  // `Bun.file(path).writer()` overwrites from offset 0 without truncating longer prior files.
  if (sink !== null) observeSinkResult(sink.end());
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, "");
  sink = Bun.file(resolved).writer();
  sinkPath = resolved;
  return sink;
}

export function logCaptureEvent(
  path: string | undefined,
  event: Record<string, unknown>,
): void {
  if (path === undefined || path === "") return;
  const line = `${JSON.stringify({ ts: Date.now(), ...(redactUnknown(event) as Record<string, unknown>) })}\n`;
  observeSinkResult(captureSink(path).write(line));
}

export function flushCaptureLog(): void {
  if (sink === null) return;
  observeSinkResult(sink.flush());
}
