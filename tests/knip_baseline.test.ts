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
  test("summarizes unused files, scripts, exports, types, duplicates, and dependency issues while filtering allowlisted false positives", () => {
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
          unlisted: [{ name: "nsh" }, { name: "left-pad" }],
        },
        {
          file: "package.json",
          dependencies: [{ name: "cytoscape-elk" }, { name: "unused-pkg" }],
          devDependencies: [{ name: "semver" }, { name: "unused-dev" }],
        },
      ],
    });
    expect(summary.totals).toEqual({
      files: 1,
      exports: 2,
      types: 1,
      duplicates: 1,
      unusedScripts: 1,
      unusedDependencies: 1,
      unusedDevDependencies: 1,
      unlistedDependencies: 1,
    });
    expect(summary.files).toEqual(["scripts/orphan.ts"]);
    expect(summary.exportsByFile).toEqual({ "lib/util.ts": 2 });
    expect(summary.unusedDependenciesByFile).toEqual({
      "package.json": ["unused-pkg"],
    });
    expect(summary.unusedDevDependenciesByFile).toEqual({
      "package.json": ["unused-dev"],
    });
    expect(summary.unlistedByFile).toEqual({
      "lib/util.ts": ["left-pad"],
    });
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
      unusedDependenciesByFile: { ...baseline.unusedDependenciesByFile },
      unusedDevDependenciesByFile: { ...baseline.unusedDevDependenciesByFile },
      unlistedByFile: { ...baseline.unlistedByFile },
    });
    expect(equal.ok).toBe(true);

    const shrunk = compareKnipBaseline(baseline, {
      totals: { ...baseline.totals, exports: 1 },
      files: [...baseline.files],
      exportsByFile: { "lib/util.ts": 1 },
      unusedDependenciesByFile: {},
      unusedDevDependenciesByFile: {},
      unlistedByFile: {},
    });
    expect(shrunk.ok).toBe(true);
    expect(shrunk.shrinks).toEqual([
      { metric: "exports", baseline: 2, actual: 1 },
    ]);

    const grown = compareKnipBaseline(baseline, {
      totals: {
        ...baseline.totals,
        files: 2,
        exports: 3,
        unusedDependencies: 1,
        unlistedDependencies: 1,
      },
      files: ["lib/new_orphan.ts", "scripts/orphan.ts"],
      exportsByFile: { "lib/util.ts": 3 },
      unusedDependenciesByFile: { "package.json": ["stray-dep"] },
      unusedDevDependenciesByFile: {},
      unlistedByFile: { "lib/util.ts": ["missing-pkg"] },
    });
    expect(grown.ok).toBe(false);
    expect(grown.growths).toEqual([
      { metric: "files", baseline: 1, actual: 2 },
      { metric: "exports", baseline: 2, actual: 3 },
      { metric: "unusedDependencies", baseline: 0, actual: 1 },
      { metric: "unlistedDependencies", baseline: 0, actual: 1 },
    ]);
    expect(grown.addedUnusedFiles).toEqual(["lib/new_orphan.ts"]);
    expect(grown.filesWithExportGrowth).toEqual([
      { file: "lib/util.ts", baseline: 2, actual: 3 },
    ]);
    expect(grown.addedUnusedDependencies).toEqual(["package.json: stray-dep"]);
    expect(grown.addedUnlistedDependencies).toEqual([
      "lib/util.ts: missing-pkg",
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
    expect(parsed.totals.unusedDependencies).toBe(
      Object.values(parsed.unusedDependenciesByFile).reduce(
        (acc, arr) => acc + arr.length,
        0,
      ),
    );
    expect(parsed.totals.unusedDevDependencies).toBe(
      Object.values(parsed.unusedDevDependenciesByFile).reduce(
        (acc, arr) => acc + arr.length,
        0,
      ),
    );
    expect(parsed.totals.unlistedDependencies).toBe(
      Object.values(parsed.unlistedByFile).reduce(
        (acc, arr) => acc + arr.length,
        0,
      ),
    );
  });
});
