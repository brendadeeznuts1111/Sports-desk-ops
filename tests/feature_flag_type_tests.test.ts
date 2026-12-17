import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  checkFeatureTypeTest,
  renderFeatureTypeTest,
} from "../lib/feature_flag_type_tests.ts";
import { FEATURES } from "../types/features.ts";

const SOURCE = renderFeatureTypeTest();

describe("bun:bundle Registry type-test helper", () => {
  test("rendered type test and current bundle_types.test-d.ts are in sync", async () => {
    expect(checkFeatureTypeTest(SOURCE)).toEqual([]);
    const current = await Bun.file(
      join(import.meta.dir, "bundle_types.test-d.ts"),
    ).text();
    expect(checkFeatureTypeTest(current)).toEqual([]);
    const compact = (value: string) =>
      value.replace(/\s+/g, "").replace(/,(?=[)\]])/g, "");
    expect(compact(current)).toBe(compact(SOURCE));
  });

  test("reports a missing valid type assertion and missing if condition", () => {
    const missingAssertion = SOURCE.replace(
      '    expectTypeOf(feature("EXPERIMENTAL") ? true : false).toEqualTypeOf<boolean>();\n',
      "",
    );
    expect(checkFeatureTypeTest(missingAssertion)).toContain(
      "missing valid type assertion for EXPERIMENTAL",
    );
    const missingIf = SOURCE.replace(
      '    if (feature("DEBUG")) {\n      // Type-level check only: the branch body is intentionally empty.\n    }\n',
      "",
    );
    expect(checkFeatureTypeTest(missingIf)).toContain(
      "missing valid if condition for DEBUG",
    );
  });

  test("reports an unexpected flag assertion", () => {
    const extra = SOURCE.replace(
      '    expectTypeOf(feature("DEBUG") ? true : false).toEqualTypeOf<boolean>();',
      '    expectTypeOf(feature("DEBUG") ? true : false).toEqualTypeOf<boolean>();\n    expectTypeOf(feature("DEV") ? true : false).toEqualTypeOf<boolean>();',
    );
    expect(checkFeatureTypeTest(extra)).toContain(
      "unexpected type assertion for DEV",
    );
  });

  test("reports a missing negative ts-expect-error note", () => {
    const missing = SOURCE.replace(
      '// @ts-expect-error - "DBUG" is a typo, not in Registry["features"]',
      "",
    );
    expect(checkFeatureTypeTest(missing)).toContain(
      "missing @ts-expect-error for DBUG",
    );
    expect(FEATURES).toContain("DEBUG");
  });
});
