import { describe, expect, test } from "bun:test";

import {
  getDashboardRuntimeFlags,
  resolveSliceMetricsFeatureDefault,
} from "../packages/ui/src/runtime_flags.ts";

describe("runtime_flags (unbundled test runtime)", () => {
  test("getDashboardRuntimeFlags reports unbundled-hmr with no features", () => {
    const flags = getDashboardRuntimeFlags();
    expect(flags.target).toBe("unbundled-hmr");
    expect(flags.isProd).toBe(false);
    expect(flags.isDebug).toBe(false);
    expect(flags.isTest).toBe(false);
    expect(flags.isAnalytics).toBe(false);
    expect(flags.isExperimental).toBe(false);
    expect(flags.enabledFeatures).toEqual([]);
    expect(flags.dceMarker).toBe("[DCE_UNBUNDLED_HMR]");
    expect(flags.sentinels).toEqual([]);
  });

  test("sliceMetrics query override wins over feature defaults, case-sensitive", () => {
    // No query: unbundled default is enabled (fall-through past PROD check).
    expect(resolveSliceMetricsFeatureDefault()).toBe(true);
    expect(resolveSliceMetricsFeatureDefault("")).toBe(true);
    expect(resolveSliceMetricsFeatureDefault("?other=1")).toBe(true);
    // Exact-match values.
    expect(resolveSliceMetricsFeatureDefault("?sliceMetrics=0")).toBe(false);
    expect(resolveSliceMetricsFeatureDefault("?sliceMetrics=false")).toBe(
      false,
    );
    expect(resolveSliceMetricsFeatureDefault("?sliceMetrics=1")).toBe(true);
    expect(resolveSliceMetricsFeatureDefault("?sliceMetrics=true")).toBe(true);
    // Strict === comparison: casings fall through to the default (true here).
    expect(resolveSliceMetricsFeatureDefault("?sliceMetrics=TRUE")).toBe(true);
    expect(resolveSliceMetricsFeatureDefault("?sliceMetrics=True")).toBe(true);
    expect(resolveSliceMetricsFeatureDefault("?sliceMetrics=FALSE")).toBe(true);
    expect(resolveSliceMetricsFeatureDefault("?SliceMetrics=0")).toBe(true);
  });
});
