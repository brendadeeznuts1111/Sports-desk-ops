import path from "node:path";
import {
  assertBuildTarget,
  buildConstantDefines,
  buildTargetFeatures,
} from "../lib/build_constants.ts";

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

// The constants themselves live in `lib/build_constants.ts`, the single registry every build and
// compile entrypoint goes through; re-exported here for existing callers.
export {
  buildConstantDefines,
  NODE_ENV_BY_TARGET,
} from "../lib/build_constants.ts";

/** Raw wrapper around Bun.build for tooling scripts */
export async function runBunBuild(options: BuildConfig) {
  return await Bun.build(options);
}

export async function buildTarget(config: TargetBuildConfig) {
  const target = assertBuildTarget(config.target, "config.target");
  const targetFeatures = buildTargetFeatures(target);
  console.log(
    `[Bun.build] Target "${target}" enabled features: ${targetFeatures.join(", ") || "(none)"}`,
  );

  const buildOptions: Parameters<typeof Bun.build>[0] = {
    entrypoints: config.entrypoints,
    features: targetFeatures,
    minify: config.minify ?? target === "prod",
    define: buildConstantDefines(target),
  };
  if (config.outdir !== undefined) {
    buildOptions.outdir = config.outdir;
  }

  return await Bun.build(buildOptions);
}

// CLI direct execution: bun run scripts/build.ts [prod|dev|test] [entrypoint]
if (import.meta.main) {
  // No argument builds `prod`; anything else must be a real target (no silent cast).
  const target = assertBuildTarget(process.argv[2] ?? "prod", "argv[2]");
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
