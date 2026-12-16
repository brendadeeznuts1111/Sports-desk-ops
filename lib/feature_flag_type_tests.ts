/**
 * @file lib/feature_flag_type_tests.ts
 * @description Shared generator + checker for the generated bun:bundle Registry type test.
 * Both `scripts/gen_type_tests.ts` and `check:features` use the same positive flag list so a new
 * FEATURES entry cannot leave an old if-condition footer behind.
 */
import { FEATURES } from "../types/features.ts";

/** Render tests/bundle_types.test-d.ts from FEATURES (before bun fmt). */
export function renderFeatureTypeTest(
  features: readonly string[] = FEATURES,
): string {
  const lines: string[] = [
    "// AUTO-GENERATED from types/features.ts — do not edit.",
    "// Run `bun run gen:features` to regenerate.",
    'import { feature } from "bun:bundle";',
    'import { describe, expectTypeOf, test } from "bun:test";',
    "",
    'describe("bun:bundle Registry augmentation", () => {',
    '  test("valid feature flags are narrowed to boolean", () => {',
    "    // NOTE: feature() must appear directly in an if condition or ternary",
    "    // (Bun transpiler AST constraint). Wrap in a ternary when passing to",
    "    // expectTypeOf() so the call site is statically analyzable.",
  ];
  for (const feature of features) {
    lines.push(
      `    expectTypeOf(feature("${feature}") ? true : false).toEqualTypeOf<boolean>();`,
    );
  }
  for (const feature of features) {
    lines.push(
      `    if (feature("${feature}")) {`,
      "      // Type-level check only: the branch body is intentionally empty.",
      "    }",
    );
  }
  lines.push(
    "  });",
    "",
    '  test("invalid feature flags produce compile-time type errors", () => {',
    '    // @ts-expect-error - "DBUG" is a typo, not in Registry["features"]',
    '    if (feature("DBUG")) {',
    "      // Type-level check only: the branch body is intentionally empty.",
    "    }",
    "",
    '    // @ts-expect-error - "UNKNOWN" is not in Registry["features"]',
    '    if (feature("UNKNOWN")) {',
    "      // Type-level check only: the branch body is intentionally empty.",
    "    }",
    "  });",
    "});",
  );
  return lines.join("\n") + "\n";
}

function compactTypeTest(source: string): string {
  return source.replace(/\s+/g, "").replace(/,(?=[)\]])/g, "");
}

const TYPE_LEVEL_COMPACT =
  "//Type-levelcheckonly:thebranchbodyisintentionallyempty.";

/** Return drift errors for tests/bundle_types.test-d.ts; empty means it matches FEATURES. */
export function checkFeatureTypeTest(
  source: string,
  features: readonly string[] = FEATURES,
): string[] {
  const compact = compactTypeTest(source);
  const errors: string[] = [];
  for (const feature of features) {
    const assertion = `expectTypeOf(feature("${feature}")?true:false).toEqualTypeOf<boolean>();`;
    if (!compact.includes(assertion)) {
      errors.push(`missing valid type assertion for ${feature}`);
    }
    if (
      !compact.includes(`if(feature("${feature}")){${TYPE_LEVEL_COMPACT}}`) &&
      !compact.includes(`if(feature("${feature}")){}`)
    ) {
      errors.push(`missing valid if condition for ${feature}`);
    }
  }
  const seen = [
    ...compact.matchAll(/expectTypeOf\(feature\("([^"]+)"\)\?true:false\)/g),
  ].map((match) => match[1] ?? "");
  for (const flag of seen) {
    if (!features.includes(flag))
      errors.push(`unexpected type assertion for ${flag}`);
  }
  for (const [flag, note] of [
    ["DBUG", '@ts-expect-error-"DBUG"isatypo,notinRegistry["features"]'],
    ["UNKNOWN", '@ts-expect-error-"UNKNOWN"isnotinRegistry["features"]'],
  ] as const) {
    if (!compact.includes(note))
      errors.push(`missing @ts-expect-error for ${flag}`);
    if (
      !compact.includes(`if(feature("${flag}")){${TYPE_LEVEL_COMPACT}}`) &&
      !compact.includes(`if(feature("${flag}")){}`)
    ) {
      errors.push(`missing negative if condition for ${flag}`);
    }
  }
  return errors;
}
