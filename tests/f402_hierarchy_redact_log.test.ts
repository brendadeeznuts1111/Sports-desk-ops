import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  flushCaptureLog,
  logCaptureEvent,
} from "../lib/f402_hierarchy_redact_log.ts";

describe("capture log sink", () => {
  test("switching paths ends the previous FileSink without losing its line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capture-log-"));
    const first = join(dir, "first.jsonl");
    const second = join(dir, "second.jsonl");
    try {
      logCaptureEvent(first, { event: "first" });
      logCaptureEvent(second, { event: "second" });
      flushCaptureLog();

      expect(await Bun.file(first).text()).toContain('"event":"first"');
      expect(await Bun.file(second).text()).toContain('"event":"second"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reopening an existing longer path truncates cleanly instead of leaving stale tail bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capture-log-trunc-"));
    const target = join(dir, "reuse.jsonl");
    const other = join(dir, "other.jsonl");
    try {
      await Bun.write(target, `${"X".repeat(200)}\n`);
      logCaptureEvent(target, { event: "short" });
      logCaptureEvent(other, { event: "switch" });
      flushCaptureLog();

      const lines = (await Bun.file(target).text()).split("\n").filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!) as { event: string }).toMatchObject({
        event: "short",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("relative and absolute paths to the same log share one sink without truncating", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capture-log-rel-"));
    const abs = join(dir, "same.jsonl");
    const rel = relative(process.cwd(), abs);
    try {
      logCaptureEvent(rel, { event: "first-rel" });
      logCaptureEvent(abs, { event: "second-abs" });
      flushCaptureLog();

      const lines = (await Bun.file(abs).text()).split("\n").filter(Boolean);
      expect(lines).toHaveLength(2);
      expect(
        lines.map((line) => (JSON.parse(line) as { event: string }).event),
      ).toEqual(["first-rel", "second-abs"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
