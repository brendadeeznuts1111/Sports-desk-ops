import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  recordCaptureRun,
  type CaptureRun,
} from "../scripts/gslive_wagers_by_state.ts";

function run(dateFilterBy: CaptureRun["dateFilterBy"]): CaptureRun {
  return {
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    ok: true,
    sourceKind: "live-ajax.php",
    ajaxUrl: null,
    fromEpochSec: 1,
    toEpochSec: 2,
    dateFilterBy,
    legs: 1,
    wagers: 1,
    states: 1,
    error: null,
  };
}

describe("capture journal and the removed betTime token", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "journal-datefilter-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a legacy journal run keeps its place but loses the betTime token", async () => {
    const statusPath = join(dir, "status.json");
    writeFileSync(
      statusPath,
      JSON.stringify({
        schemaVersion: 1,
        runs: [{ ...run(null), dateFilterBy: "betTime" }],
      }),
    );
    const journal = await recordCaptureRun(statusPath, run("logTime"));
    expect(journal.runs).toHaveLength(2);
    expect(journal.runs[0]?.dateFilterBy).toBeNull();
    expect(journal.runs[1]?.dateFilterBy).toBe("logTime");
  });

  test("proven values round-trip unchanged", async () => {
    const statusPath = join(dir, "status.json");
    await recordCaptureRun(statusPath, run("calcTime"));
    const journal = await recordCaptureRun(statusPath, run("logTime"));
    expect(journal.runs.map((entry) => entry.dateFilterBy)).toEqual([
      "calcTime",
      "logTime",
    ]);
  });
});
