import path from "node:path";
import { BUILD_FEATURES } from "../types/features.ts";

/**
 * SportsDesk Target Bundler
 * Compiles application entrypoints with target-specific compile-time features.
 */
export interface TargetBuildConfig {
  target: "prod" | "dev" | "test";
  entrypoints: string[];
  outdir?: string;
  minify?: boolean;
}

export type BuildConfig = Parameters<typeof Bun.build>[0];

/** `process.env.NODE_ENV` value each build target compiles in. */
export const NODE_ENV_BY_TARGET = {
  prod: "production",
  dev: "development",
  test: "test",
} as const satisfies Record<TargetBuildConfig["target"], string>;

/**
 * Compile-time constants every target build inlines.
 *
 * Bun's browser bundler otherwise inlines `process.env.NODE_ENV` as `"development"` even when
 * minifying, so a `prod` bundle kept React's development build (`validateDOMNesting`, prop-type
 * warnings) and every `NODE_ENV !== "production"` branch. Defining it per target lets the
 * minifier drop those branches the same way `feature()` drops `bun:bundle` flags.
 */
export function buildConstantDefines(
  target: TargetBuildConfig["target"],
): Record<string, string> {
  return { "process.env.NODE_ENV": JSON.stringify(NODE_ENV_BY_TARGET[target]) };
}

/** Raw wrapper around Bun.build for tooling scripts */
export async function runBunBuild(options: BuildConfig) {
  return await Bun.build(options);
}

export async function buildTarget(config: TargetBuildConfig) {
  const targetFeatures = BUILD_FEATURES[config.target];
  console.log(
    `[Bun.build] Target "${config.target}" enabled features: ${targetFeatures.join(", ") || "(none)"}`,
  );

  const buildOptions: Parameters<typeof Bun.build>[0] = {
    entrypoints: config.entrypoints,
    features: [...targetFeatures],
    minify: config.minify ?? config.target === "prod",
    define: buildConstantDefines(config.target),
  };
  if (config.outdir !== undefined) {
    buildOptions.outdir = config.outdir;
  }

  return await Bun.build(buildOptions);
}

// CLI direct execution: bun run scripts/build.ts [prod|dev|test] [entrypoint]
if (import.meta.main) {
  const target = (process.argv[2] as "prod" | "dev" | "test") || "prod";
  const defaultEntry = path.join(
    import.meta.dir,
    "../examples/feature_flags/risk_engine.ts",
  );
  const entrypoint = process.argv[3] || defaultEntry;

  const result = await buildTarget({
    target,
    entrypoints: [entrypoint],
  });

  if (!result.success) {
    console.error("Build failed:", result.logs);
    process.exit(1);
  }

  const output = result.outputs[0];
  if (output) {
    const code = await output.text();
    console.log(
      `\nBuild succeeded (${Buffer.byteLength(code, "utf8")} bytes):`,
    );
    console.log(code.trim());
  }
}
