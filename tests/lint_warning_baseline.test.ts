import { describe, expect, test } from "bun:test";
import {
  buildLintWarningBaseline,
  compareLintWarningBaseline,
} from "../scripts/check_lint_warning_baseline.ts";

const WARNING = {
  filename: "example.ts",
  code: "eslint(no-unused-vars)",
  severity: "warning",
  message: "Example warning",
};

describe("lint warning baseline", () => {
  test("groups duplicate diagnostics into one entry with a count", () => {
    const baseline = buildLintWarningBaseline([WARNING, { ...WARNING }]);
    expect(baseline.diagnostics).toEqual([
      {
        file: "example.ts",
        code: "eslint(no-unused-vars)",
        severity: "warning",
        message: "Example warning",
        count: 2,
      },
    ]);
  });

  test("exact match is ok and reports totals", () => {
    const baseline = buildLintWarningBaseline([WARNING]);
    const diff = compareLintWarningBaseline(baseline, baseline);
    expect(diff.ok).toBe(true);
    expect(diff.actualCount).toBe(1);
    expect(diff.expectedCount).toBe(1);
    expect(diff.newFindings).toEqual([]);
    expect(diff.staleFindings).toEqual([]);
  });

  test("a new diagnostic fails the gate with its count", () => {
    const expected = buildLintWarningBaseline([WARNING]);
    const actual = buildLintWarningBaseline([
      WARNING,
      { ...WARNING, message: "New warning" },
    ]);
    const diff = compareLintWarningBaseline(actual, expected);
    expect(diff.ok).toBe(false);
    expect(diff.newFindings).toHaveLength(1);
    expect(diff.newFindings[0]?.message).toBe("New warning");
    expect(diff.newFindings[0]?.count).toBe(1);
    expect(diff.staleFindings).toEqual([]);
  });

  test("a removed diagnostic is reported as stale", () => {
    const expected = buildLintWarningBaseline([WARNING]);
    const diff = compareLintWarningBaseline(
      buildLintWarningBaseline([]),
      expected,
    );
    expect(diff.ok).toBe(false);
    expect(diff.newFindings).toEqual([]);
    expect(diff.staleFindings).toHaveLength(1);
    expect(diff.staleFindings[0]?.count).toBe(1);
  });

  test("additional occurrences of a known diagnostic fail with the delta count", () => {
    const expected = buildLintWarningBaseline([WARNING]);
    const actual = buildLintWarningBaseline([WARNING, WARNING]);
    const diff = compareLintWarningBaseline(actual, expected);
    expect(diff.ok).toBe(false);
    expect(diff.newFindings[0]?.count).toBe(1);
  });
});
