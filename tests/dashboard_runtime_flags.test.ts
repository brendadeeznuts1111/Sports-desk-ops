/**
 * The probe matrix spawns the UNBUNDLED runtime_flags module with --feature flags, covering the
 * module-init env/flag -> DashboardRuntimeFlags path. A Bun.build + data-URL import test below
 * covers the built/DCE runtime_flags bundle; full dashboard artifacts and rows are covered by
 * tests/enhanced_dashboard_builder.test.ts.
 * BUILD_FEATURES is imported from the same types/features.ts SSOT read by scripts/build.ts
 * and scripts/build_dashboard.ts (it is not a test copy).
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BUILD_FEATURES, FEATURES } from "../types/features.ts";
import type { DashboardRuntimeFlags } from "../packages/ui/src/runtime_flags.ts";

const ROOT = join(import.meta.dir, "..");

const SENTINEL_BY_FEATURE = {
  DEBUG: "[DCE_DEBUG_TRACE_ACTIVE]",
  PROD: "[DCE_PROD_TARGET_ACTIVE]",
  TEST: "[DCE_TEST_HARNESS_ACTIVE]",
  ANALYTICS: "[DCE_ANALYTICS_TELEMETRY_ACTIVE]",
  EXPERIMENTAL: "[DCE_EXPERIMENTAL_MATRIX_ACTIVE]",
} as const satisfies Record<(typeof FEATURES)[number], string>;

const QUERY_CASES = [
  "",
  "?sliceMetrics=",
  "?sliceMetrics=true",
  "?sliceMetrics=TRUE",
  "?sliceMetrics=True",
  "?sliceMetrics=2",
  "?sliceMetrics",
  "?sliceMetrics=0",
  "?sliceMetrics=false",
  "?sliceMetrics=1",
] as const;

const PROBE_SCRIPT = [
  'import { getDashboardRuntimeFlags, resolveSliceMetricsFeatureDefault } from "./packages/ui/src/runtime_flags.ts";',
  "const queries = " + JSON.stringify(QUERY_CASES) + ";",
  "console.log(JSON.stringify({",
  "  flags: getDashboardRuntimeFlags(),",
  "  sliceByQuery: Object.fromEntries(queries.map((query) => [query, resolveSliceMetricsFeatureDefault(query)])),",
  "}));",
].join("\n");

interface RuntimeProbe {
  readonly flags: DashboardRuntimeFlags;
  readonly sliceByQuery: Readonly<Record<string, boolean>>;
}

// runtime_flags reads no env at all; clear common feature/target env markers defensively so a
// future env fallback cannot leak parent values and the only active input stays --feature.
const FEATURE_ENV_KEYS = [
  "BUN_FEATURES",
  "BUN_ENV",
  "BUILD_TARGET",
  "BUN_TARGET",
  "NODE_ENV",
] as const;

function cleanProbeEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  for (const key of FEATURE_ENV_KEYS) delete env[key];
  return env;
}

function runProbeProcess(script: string, features: readonly string[]) {
  const args = features.map((feature) => `--feature=${feature}`);
  return Bun.spawnSync([process.execPath, ...args, "-e", script], {
    cwd: ROOT,
    env: cleanProbeEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
}

function parseProbeResult(
  run: ReturnType<typeof runProbeProcess>,
): RuntimeProbe {
  if (run.exitCode !== 0) {
    throw new Error(
      `dashboard runtime probe failed (exit=${run.exitCode}, signal=${run.signalCode}): ${run.stderr.toString()}`,
    );
  }
  try {
    return JSON.parse(run.stdout.toString().trim()) as RuntimeProbe;
  } catch (error) {
    throw new Error(
      `dashboard runtime probe returned invalid JSON (${String(error)}); stderr=${run.stderr.toString()}`,
      { cause: error },
    );
  }
}

function probe(features: readonly string[]): RuntimeProbe {
  return parseProbeResult(runProbeProcess(PROBE_SCRIPT, features));
}

describe("dashboard runtime feature flags", () => {
  test("each target reports exactly BUILD_FEATURES, named sentinels and booleans", () => {
    for (const target of ["dev", "prod", "test"] as const) {
      const probeResult = probe(BUILD_FEATURES[target]);
      const flags = probeResult.flags;
      expect(flags.target).toBe(target);
      expect(flags.enabledFeatures).toEqual([...BUILD_FEATURES[target]]);
      expect(flags.sentinels).toEqual(
        BUILD_FEATURES[target].map((flag) => SENTINEL_BY_FEATURE[flag]),
      );
      expect(new Set(flags.sentinels).size).toBe(flags.sentinels.length);
      expect(flags.isProd).toBe(BUILD_FEATURES[target].includes("PROD"));
      expect(flags.isDebug).toBe(BUILD_FEATURES[target].includes("DEBUG"));
      expect(flags.isTest).toBe(BUILD_FEATURES[target].includes("TEST"));
      expect(flags.isAnalytics).toBe(
        BUILD_FEATURES[target].includes("ANALYTICS"),
      );
      expect(flags.isExperimental).toBe(
        BUILD_FEATURES[target].includes("EXPERIMENTAL"),
      );

      expect(probeResult.sliceByQuery[""]).toBe(target !== "prod");
    }
  });

  test("unbundled runtime reports no enabled flags and slice metrics default on", () => {
    const probeResult = probe([]);
    const { flags } = probeResult;
    expect(flags.target).toBe("unbundled-hmr");
    expect(flags.enabledFeatures).toEqual([]);
    expect(flags.sentinels).toEqual([]);
    expect(flags.dceMarker).toBe("[DCE_UNBUNDLED_HMR]");
    expect(flags.isProd).toBe(false);
    expect(probeResult.sliceByQuery[""]).toBe(true);
    expect(probeResult.sliceByQuery["?sliceMetrics=1"]).toBe(true);
    expect(probeResult.sliceByQuery["?sliceMetrics=0"]).toBe(false);
  });

  test("slice metrics explicit true/false/1/0 override wins in every target", () => {
    for (const target of ["dev", "prod", "test"] as const) {
      const { sliceByQuery } = probe(BUILD_FEATURES[target]);
      expect(sliceByQuery["?sliceMetrics=1"]).toBe(true);
      expect(sliceByQuery["?sliceMetrics=true"]).toBe(true);
      expect(sliceByQuery["?sliceMetrics=0"]).toBe(false);
      expect(sliceByQuery["?sliceMetrics=false"]).toBe(false);
    }
  });

  test("empty, blank and non-matching sliceMetrics values fall back to target default", () => {
    for (const target of ["dev", "prod", "test"] as const) {
      const { sliceByQuery } = probe(BUILD_FEATURES[target]);
      const fallback = target !== "prod";
      expect(sliceByQuery["?sliceMetrics="]).toBe(fallback);
      expect(sliceByQuery["?sliceMetrics=2"]).toBe(fallback);
      expect(sliceByQuery["?sliceMetrics=TRUE"]).toBe(fallback);
      expect(sliceByQuery["?sliceMetrics=True"]).toBe(fallback);
      expect(sliceByQuery["?sliceMetrics"]).toBe(fallback);
    }
  });

  test("built runtime_flags bundle resolves the same target flags after DCE", async () => {
    for (const target of ["dev", "prod", "test"] as const) {
      const build = await Bun.build({
        entrypoints: [join(ROOT, "packages/ui/src/runtime_flags.ts")],
        target: "bun",
        minify: true,
        features: [...BUILD_FEATURES[target]],
      });
      expect(build.success).toBe(true);
      const output = build.outputs[0];
      if (output === undefined)
        throw new Error(`no bundle output for ${target}`);
      const code = await output.text();
      expect(code).not.toContain("bun:bundle");
      const module = (await import(
        "data:text/javascript;base64," + Buffer.from(code).toString("base64")
      )) as { getDashboardRuntimeFlags(): DashboardRuntimeFlags };
      const flags = module.getDashboardRuntimeFlags();
      expect(flags.target).toBe(target);
      expect(flags.enabledFeatures).toEqual([...BUILD_FEATURES[target]]);
      expect(flags.sentinels).toEqual(
        BUILD_FEATURES[target].map((flag) => SENTINEL_BY_FEATURE[flag]),
      );
    }
  });

  test("invalid probe JSON surfaces stderr and keeps the JSON error as cause", () => {
    const script =
      'console.error("probe-stderr-marker"); console.log("not-json");';
    const run = runProbeProcess(script, []);
    let caught: unknown;
    try {
      parseProbeResult(run);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.message).toContain("invalid JSON");
    expect(error.message).toContain("probe-stderr-marker");
    expect(error.cause).toBeInstanceOf(SyntaxError);
  });
});
