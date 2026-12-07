import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildKnipBaseline,
  compareKnipBaseline,
  DEFAULT_KNIP_BASELINE_REL,
  type KnipBaselineDocument,
  summarizeKnipReport,
} from "../scripts/check_knip_baseline.ts";

const ROOT = join(import.meta.dir, "..");

describe("knip dead-code baseline ratchet", () => {
  test("summarizes unused files, scripts, exports, types, and duplicates", () => {
    const summary = summarizeKnipReport({
      issues: [
        {
          file: "scripts/orphan.ts",
          files: [{ name: "scripts/orphan.ts" }],
          exports: [],
          types: [],
          duplicates: [],
        },
        {
          file: "lib/util.ts",
          files: [],
          exports: [{ name: "unusedA" }, { name: "unusedB" }],
          types: [{ name: "UnusedType" }],
          duplicates: [[{ name: "dup" }]],
        },
      ],
    });
    expect(summary.totals).toEqual({
      files: 1,
      exports: 2,
      types: 1,
      duplicates: 1,
      unusedScripts: 1,
    });
    expect(summary.files).toEqual(["scripts/orphan.ts"]);
    expect(summary.exportsByFile).toEqual({ "lib/util.ts": 2 });
  });

  test("passes when counts match or shrink and fails when any metric grows", () => {
    const baseline = buildKnipBaseline(
      summarizeKnipReport({
        issues: [
          {
            file: "scripts/orphan.ts",
            files: [{ name: "scripts/orphan.ts" }],
          },
          {
            file: "lib/util.ts",
            exports: [{ name: "a" }, { name: "b" }],
            types: [{ name: "T" }],
          },
        ],
      }),
    );

    const equal = compareKnipBaseline(baseline, {
      totals: { ...baseline.totals },
      files: [...baseline.files],
      exportsByFile: { ...baseline.exportsByFile },
    });
    expect(equal.ok).toBe(true);

    const shrunk = compareKnipBaseline(baseline, {
      totals: { ...baseline.totals, exports: 1 },
      files: [...baseline.files],
      exportsByFile: { "lib/util.ts": 1 },
    });
    expect(shrunk.ok).toBe(true);
    expect(shrunk.shrinks).toEqual([
      { metric: "exports", baseline: 2, actual: 1 },
    ]);

    const grown = compareKnipBaseline(baseline, {
      totals: { ...baseline.totals, files: 2, exports: 3 },
      files: ["lib/new_orphan.ts", "scripts/orphan.ts"],
      exportsByFile: { "lib/util.ts": 3 },
    });
    expect(grown.ok).toBe(false);
    expect(grown.growths).toEqual([
      { metric: "files", baseline: 1, actual: 2 },
      { metric: "exports", baseline: 2, actual: 3 },
    ]);
    expect(grown.addedUnusedFiles).toEqual(["lib/new_orphan.ts"]);
    expect(grown.filesWithExportGrowth).toEqual([
      { file: "lib/util.ts", baseline: 2, actual: 3 },
    ]);
  });

  test("committed knip baseline is internally consistent and sorted", () => {
    const raw = readFileSync(join(ROOT, DEFAULT_KNIP_BASELINE_REL), "utf8");
    const parsed = JSON.parse(raw) as KnipBaselineDocument;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.tool).toBe("knip");
    expect(parsed.files).toEqual([...parsed.files].sort());
    expect(parsed.totals.files).toBe(parsed.files.length);
    expect(parsed.totals.unusedScripts).toBe(
      parsed.files.filter((f) => f.startsWith("scripts/")).length,
    );
    const expKeys = Object.keys(parsed.exportsByFile);
    expect(expKeys).toEqual([...expKeys].sort());
    const expSum = Object.values(parsed.exportsByFile).reduce(
      (acc, n) => acc + n,
      0,
    );
    expect(parsed.totals.exports).toBe(expSum);
  });
});
