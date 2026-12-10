/**
 * @file scripts/build_plugins/slab_config_guard.ts
 * @description Build-time guard for the frontend slab TOML config.
 *
 * The browser bundle must never inherit `unsafe.allowed = true` from the server
 * slab policy. `packages/ui/src/config/slab.ts` also throws at module load, but
 * that is a runtime failure in the browser; this plugin moves the same assertion
 * to the build.
 *
 * The callback returns `undefined` after validation. Bun then falls back to the
 * built-in TOML loader, which preserves the default export and named top-level
 * exports, and the plugin never returns `contents`. That keeps the guard usable
 * under `--disallow-code-generation-from-strings=strict`, which refuses
 * contents-returning plugins.
 *
 * Scope note: this is a BUILD-time plugin; the runtime `Bun.plugin()` path is
 * not used here.
 */
import type { BunPlugin } from "bun";

const FRONTEND_CONFIG = /packages\/ui\/src\/config\/[^/]+\.toml$/;

export const slabConfigGuard: BunPlugin = {
  name: "slab-config-guard",
  setup(build) {
    build.onLoad({ filter: FRONTEND_CONFIG }, async ({ path }) => {
      const text = await Bun.file(path).text();
      const config = Bun.TOML.parse(text) as Record<string, unknown>;
      const unsafe = config["unsafe"];
      if (unsafe !== undefined) {
        if (
          typeof unsafe !== "object" ||
          unsafe === null ||
          (unsafe as Record<string, unknown>)["allowed"] !== false
        ) {
          const name = path.split("/").pop() ?? path;
          throw new Error(
            `slab-config-guard: ${name} must set unsafe.allowed = false for the frontend bundle (found ${JSON.stringify((unsafe as Record<string, unknown>)?.["allowed"])})`,
          );
        }
      }
      // Fall through to Bun's TOML loader after validation.
      return undefined;
    });
  },
};
