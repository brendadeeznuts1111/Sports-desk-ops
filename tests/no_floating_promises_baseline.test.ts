import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildBaselineDocument,
  compareNoFloatingPromisesBaseline,
  DEFAULT_BASELINE_REL,
  isTestLikePath,
  type NoFloatingPromisesBaseline,
  parseNoFloatingPromisesOutput,
} from "../scripts/check_no_floating_promises_baseline.ts";

const ROOT = join(import.meta.dir, "..");

describe("no-floating-promises baseline ratchet", () => {
  test("parses only typescript(no-floating-promises) diagnostics and sorts files", () => {
    const sample = [
      "tests/z.test.ts:10:5: error typescript(no-floating-promises): Promises must be awaited.",
      "lib/a.ts:4:1: error typescript(await-thenable): Unexpected await.",
      "./lib/b.ts:12:3: warning typescript(no-floating-promises): Promises must be awaited.",
      "tests/z.test.ts:22:5: error typescript(no-floating-promises): Promises must be awaited.",
    ].join("\n");
    expect(parseNoFloatingPromisesOutput(sample)).toEqual({
      "lib/b.ts": 1,
      "tests/z.test.ts": 2,
    });
  });

  test("passes when counts match or shrink", () => {
    const baseline = buildBaselineDocument({
      "lib/a.ts": 2,
      "tests/b.test.ts": 3,
    });
    const equal = compareNoFloatingPromisesBaseline(baseline, {
      "lib/a.ts": 2,
      "tests/b.test.ts": 3,
    });
    expect(equal.ok).toBe(true);
    expect(equal.growths).toEqual([]);

    const shrunk = compareNoFloatingPromisesBaseline(baseline, {
      "lib/a.ts": 1,
      "tests/b.test.ts": 3,
    });
    expect(shrunk.ok).toBe(true);
    expect(shrunk.shrinks).toEqual([
      { file: "lib/a.ts", baseline: 2, actual: 1 },
    ]);
  });

  test("fails when any file grows or a new file introduces hits even if total shrinks", () => {
    const baseline = buildBaselineDocument({
      "lib/a.ts": 1,
      "tests/b.test.ts": 5,
    });
    const newFile = compareNoFloatingPromisesBaseline(baseline, {
      "lib/a.ts": 1,
      "lib/new.ts": 1,
      "tests/b.test.ts": 2,
    });
    expect(newFile.ok).toBe(false);
    expect(newFile.growths).toEqual([
      { file: "lib/new.ts", baseline: 0, actual: 1 },
    ]);

    const grownExisting = compareNoFloatingPromisesBaseline(baseline, {
      "lib/a.ts": 2,
      "tests/b.test.ts": 1,
    });
    expect(grownExisting.ok).toBe(false);
    expect(grownExisting.growths).toEqual([
      { file: "lib/a.ts", baseline: 1, actual: 2 },
    ]);
  });

  test("committed baseline is internally consistent and sorted", () => {
    const raw = readFileSync(join(ROOT, DEFAULT_BASELINE_REL), "utf8");
    const parsed = JSON.parse(raw) as NoFloatingPromisesBaseline;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.rule).toBe("typescript/no-floating-promises");
    const keys = Object.keys(parsed.counts);
    expect(keys).toEqual([...keys].sort());
    const sum = Object.values(parsed.counts).reduce((acc, n) => acc + n, 0);
    expect(parsed.total).toBe(sum);
    const nonTestSum = Object.entries(parsed.counts).reduce(
      (acc, [file, n]) => acc + (isTestLikePath(file) ? 0 : n),
      0,
    );
    expect(parsed.nonTestTotal).toBe(nonTestSum);
  });
});
