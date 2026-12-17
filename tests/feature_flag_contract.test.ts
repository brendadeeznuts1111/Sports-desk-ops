import { describe, expect, test } from "bun:test";
import { checkFeatureFlagContract } from "../lib/feature_flag_contract.ts";
import { DESCRIPTIONS, FEATURES } from "../types/features.ts";

describe("feature flag SSOT contract", () => {
  test("current FEATURES, DESCRIPTIONS and BUILD_FEATURES are coherent", () => {
    expect(checkFeatureFlagContract()).toEqual([]);
  });

  test("reports duplicate and empty feature definitions", () => {
    expect(checkFeatureFlagContract(["DEBUG", "DEBUG"])).toContain(
      "duplicate FEATURES entry DEBUG",
    );
    expect(checkFeatureFlagContract(["DEBUG", " "])).toContain(
      "FEATURES contains an empty flag name",
    );
    expect(checkFeatureFlagContract([])).toContain("FEATURES is empty");
  });

  test("reports missing and unknown descriptions", () => {
    const errors = checkFeatureFlagContract(FEATURES, {
      ...DESCRIPTIONS,
      DEBUG: "",
    });
    expect(errors).toContain("missing DESCRIPTIONS purpose for DEBUG");
    expect(
      checkFeatureFlagContract(FEATURES, {
        ...DESCRIPTIONS,
        GHOST: "not a flag",
      }),
    ).toContain("DESCRIPTIONS has unknown flag GHOST");
  });

  test("reports unknown, duplicate and empty target flag lists", () => {
    expect(
      checkFeatureFlagContract(FEATURES, DESCRIPTIONS, { dev: ["DEV"] }),
    ).toContain("BUILD_FEATURES.dev has unknown flag DEV");
    expect(
      checkFeatureFlagContract(FEATURES, DESCRIPTIONS, {
        dev: ["DEBUG", "DEBUG"],
      }),
    ).toContain("BUILD_FEATURES.dev has duplicate flag DEBUG");
    expect(
      checkFeatureFlagContract(FEATURES, DESCRIPTIONS, { dev: [] }),
    ).toContain("BUILD_FEATURES.dev is empty");
    expect(checkFeatureFlagContract(FEATURES, DESCRIPTIONS, {})).toContain(
      "BUILD_FEATURES has no targets",
    );
  });
});
