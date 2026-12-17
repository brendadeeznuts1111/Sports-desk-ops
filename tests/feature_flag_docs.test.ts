import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  checkFeatureFlagDashboard,
  checkFeatureFlagsBlock,
  checkFeatureTargetsBlock,
  FEATURE_TARGETS_END,
  FEATURE_TARGETS_START,
  renderFeatureTargetsBlock,
  FEATURE_FLAGS_END,
  FEATURE_FLAGS_START,
  parseFeatureFlagRows,
  renderFeatureFlagTable,
} from "../lib/feature_flag_docs.ts";
import { BUILD_FEATURES, DESCRIPTIONS, FEATURES } from "../types/features.ts";

const TABLE = renderFeatureFlagTable();

function readmeWith(block: string, outside = "unrelated docs line"): string {
  return [
    "# Ambient TypeScript",
    outside,
    FEATURE_FLAGS_START,
    block,
    FEATURE_FLAGS_END,
    "",
  ].join("\n");
}

describe("feature flag docs helper", () => {
  test("renders one row per FEATURES entry with its DESCRIPTIONS purpose", () => {
    const rows = parseFeatureFlagRows(TABLE);
    expect(rows).toEqual(
      FEATURES.map((flag) => ({ flag, purpose: DESCRIPTIONS[flag] })),
    );
  });

  test("accepts the generated block and ignores unrelated README docs outside markers", () => {
    expect(
      checkFeatureFlagsBlock(readmeWith(TABLE, "bun_dns.d.ts docs")),
    ).toEqual([]);
  });

  test("reports a missing flag and row-count drift", () => {
    const missing = TABLE.split("\n")
      .filter((line) => !line.includes("`EXPERIMENTAL`"))
      .join("\n");
    const errors = checkFeatureFlagsBlock(readmeWith(missing));
    expect(errors).toContain("missing flag EXPERIMENTAL");
    expect(errors).toContain("expected 5 flag rows; found 4");
  });

  test("reports description drift for a flag", () => {
    const drifted = TABLE.replace(DESCRIPTIONS.DEBUG, "Wrong purpose");
    const errors = checkFeatureFlagsBlock(readmeWith(drifted));
    expect(
      errors.some((error) => error.startsWith("description drift for DEBUG")),
    ).toBe(true);
  });

  test("reports an unexpected flag row", () => {
    const extra = TABLE + "\n| `DEV` | should not exist |";
    const errors = checkFeatureFlagsBlock(readmeWith(extra));
    expect(errors).toContain('unexpected flag row "DEV"');
    expect(errors).toContain("expected 5 flag rows; found 6");
  });

  test("reports missing or misordered FLAGS markers", () => {
    expect(checkFeatureFlagsBlock("no markers here")).toEqual([
      "missing or misordered FLAGS markers in types/README.md",
    ]);
  });

  test("current types/README.md FLAGS block is in sync", async () => {
    const readme = await Bun.file(
      join(import.meta.dir, "..", "types", "README.md"),
    ).text();
    expect(checkFeatureFlagsBlock(readme)).toEqual([]);
  });

  test("dashboard SSOT config block is in sync", async () => {
    const html = await Bun.file(
      join(
        import.meta.dir,
        "..",
        "examples",
        "feature_flags",
        "dashboard.html",
      ),
    ).text();
    expect(checkFeatureFlagDashboard(html)).toEqual([]);
  });

  test("dashboard checker reports missing script, feature drift and build-target drift", () => {
    expect(checkFeatureFlagDashboard("<html></html>")).toEqual([
      "missing sportsdesk-ssot-config script block",
    ]);
    const make = (
      features: readonly string[],
      build: Readonly<Record<string, readonly string[]>>,
    ) =>
      [
        '<script id="sportsdesk-ssot-config">',
        `window.CANONICAL_FEATURES = ${JSON.stringify(features)};`,
        `window.CANONICAL_BUILD_FEATURES = ${JSON.stringify(build)};`,
        `window.CANONICAL_DESCRIPTIONS = ${JSON.stringify(DESCRIPTIONS)};`,
        "</script>",
      ].join("\n");
    expect(checkFeatureFlagDashboard(make(FEATURES, BUILD_FEATURES))).toEqual(
      [],
    );
    const missingFeature = make(
      FEATURES.filter((flag) => flag !== "DEBUG"),
      BUILD_FEATURES,
    );
    expect(checkFeatureFlagDashboard(missingFeature)).toContain(
      "CANONICAL_FEATURES out of sync with feature SSOT",
    );
    const badBuild = { ...BUILD_FEATURES, prod: ["PROD"] };
    expect(checkFeatureFlagDashboard(make(FEATURES, badBuild))).toContain(
      "CANONICAL_BUILD_FEATURES out of sync with feature SSOT",
    );
  });

  test("target matrix renderer/checker matches BUILD_FEATURES and ignores outside docs", async () => {
    const block = renderFeatureTargetsBlock();
    expect(
      checkFeatureTargetsBlock(
        `before\n${FEATURE_TARGETS_START}\n${block}\n${FEATURE_TARGETS_END}\nafter`,
      ),
    ).toEqual([]);
    const readme = await Bun.file(
      join(import.meta.dir, "..", "examples", "feature_flags", "README.md"),
    ).text();
    expect(checkFeatureTargetsBlock(readme)).toEqual([]);
  });

  test("target checker reports missing, drifted and unexpected targets", () => {
    const withoutTest = { dev: BUILD_FEATURES.dev, prod: BUILD_FEATURES.prod };
    expect(
      checkFeatureTargetsBlock(
        `${FEATURE_TARGETS_START}\n${renderFeatureTargetsBlock(withoutTest)}\n${FEATURE_TARGETS_END}`,
      ),
    ).toContain("missing target test");
    const wrongProd = { ...BUILD_FEATURES, prod: ["PROD"] };
    expect(
      checkFeatureTargetsBlock(
        `${FEATURE_TARGETS_START}\n${renderFeatureTargetsBlock(wrongProd)}\n${FEATURE_TARGETS_END}`,
      ),
    ).toContain("target prod flags out of sync with BUILD_FEATURES");
    const extra = `${renderFeatureTargetsBlock()}\n- \`qa\`: \`["DEBUG"]\``;
    expect(
      checkFeatureTargetsBlock(
        `${FEATURE_TARGETS_START}\n${extra}\n${FEATURE_TARGETS_END}`,
      ),
    ).toContain("unexpected target qa");
    expect(checkFeatureTargetsBlock("no markers")).toEqual([
      "missing or misordered TARGETS markers in examples/feature_flags/README.md",
    ]);
  });
});
