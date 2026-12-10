import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FEATURES } from "../types/features.ts";

const out = join(
  dirname(Bun.fileURLToPath(import.meta.url)),
  "../tests/bundle_types.test-d.ts",
);

const header = `// AUTO-GENERATED from types/features.ts — do not edit.
// Run \`bun run gen:features\` to regenerate.
import { feature } from "bun:bundle";
import { describe, expectTypeOf, test } from "bun:test";

describe("bun:bundle Registry augmentation", () => {
  test("valid feature flags are narrowed to boolean", () => {
    // NOTE: feature() must appear directly in an if condition or ternary
    // (Bun transpiler AST constraint). Wrap in a ternary when passing to
    // expectTypeOf() so the call site is statically analyzable.
`;

const positives = FEATURES.map(
  (f) =>
    `    expectTypeOf(feature("${f}") ? true : false).toEqualTypeOf<boolean>();`,
).join("\n");

const footer = `
    if (feature("DEBUG")) {
      // Type-level check only: the branch body is intentionally empty.
    }
    if (feature("PROD")) {
      // Type-level check only: the branch body is intentionally empty.
    }
    if (feature("TEST")) {
      // Type-level check only: the branch body is intentionally empty.
    }
    if (feature("ANALYTICS")) {
      // Type-level check only: the branch body is intentionally empty.
    }
    if (feature("EXPERIMENTAL")) {
      // Type-level check only: the branch body is intentionally empty.
    }
  });

  test("invalid feature flags produce compile-time type errors", () => {
    // @ts-expect-error - "DBUG" is a typo, not in Registry["features"]
    if (feature("DBUG")) {
      // Type-level check only: the branch body is intentionally empty.
    }

    // @ts-expect-error - "UNKNOWN" is not in Registry["features"]
    if (feature("UNKNOWN")) {
      // Type-level check only: the branch body is intentionally empty.
    }
  });
});
`;

writeFileSync(out, `${header}${positives}${footer}`);
