/**
 * Compile-time build constants: every target build inlines `process.env.NODE_ENV` (and the
 * `bun:bundle` features) so the minifier removes the branches a target never runs.
 *
 * Without the define, Bun's browser bundler inlines `NODE_ENV` as `"development"` even when
 * minifying: the `prod` dashboard bundle carried React's development build (~890 KB instead of
 * ~620 KB, `validateDOMNesting` warnings included).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildConstantDefines,
  buildTarget,
  NODE_ENV_BY_TARGET,
} from "../scripts/build.ts";
import { buildEnhancedDashboard } from "../scripts/build_dashboard.ts";

const dir = mkdtempSync(join(tmpdir(), "sd-build-constants-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ENTRY = join(dir, "entry.ts");
writeFileSync(
  ENTRY,
  `import { feature } from "bun:bundle";
if (process.env.NODE_ENV !== "production") console.log("BRANCH_NOT_PRODUCTION");
if (process.env.NODE_ENV === "production") console.log("BRANCH_PRODUCTION");
if (process.env.NODE_ENV === "test") console.log("BRANCH_TEST_ENV");
if (feature("DEBUG")) console.log("BRANCH_DEBUG_FEATURE");
if (feature("PROD")) console.log("BRANCH_PROD_FEATURE");
console.log("BRANCH_ALWAYS");
`,
);

async function compiled(target: "prod" | "dev" | "test"): Promise<string> {
  const result = await buildTarget({ target, entrypoints: [ENTRY] });
  expect(result.success).toBe(true);
  return result.outputs[0]!.text();
}

describe("buildConstantDefines", () => {
  test("maps each target to its NODE_ENV as a JSON literal", () => {
    expect(NODE_ENV_BY_TARGET).toEqual({
      prod: "production",
      dev: "development",
      test: "test",
    });
    for (const target of ["prod", "dev", "test"] as const) {
      expect(buildConstantDefines(target)).toEqual({
        "process.env.NODE_ENV": JSON.stringify(NODE_ENV_BY_TARGET[target]),
      });
    }
  });
});

describe("buildTarget compile-time replacement and dead-branch elimination", () => {
  test("prod keeps only production branches", async () => {
    const code = await compiled("prod");
    expect(code).toContain("BRANCH_PRODUCTION");
    expect(code).toContain("BRANCH_PROD_FEATURE");
    expect(code).toContain("BRANCH_ALWAYS");
    expect(code).not.toContain("BRANCH_NOT_PRODUCTION");
    expect(code).not.toContain("BRANCH_TEST_ENV");
    expect(code).not.toContain("BRANCH_DEBUG_FEATURE");
    expect(code).not.toContain("process.env.NODE_ENV");
  });

  test("dev keeps development branches and drops production ones", async () => {
    const code = await compiled("dev");
    expect(code).toContain("BRANCH_NOT_PRODUCTION");
    expect(code).toContain("BRANCH_DEBUG_FEATURE");
    expect(code).not.toContain('BRANCH_PRODUCTION"');
    expect(code).not.toContain("BRANCH_PROD_FEATURE");
    expect(code).not.toContain("BRANCH_TEST_ENV");
  });

  test("test inlines NODE_ENV=test", async () => {
    const code = await compiled("test");
    expect(code).toContain("BRANCH_TEST_ENV");
    expect(code).toContain("BRANCH_NOT_PRODUCTION");
    expect(code).not.toContain("BRANCH_PROD_FEATURE");
  });
});

describe("dashboard prod build", () => {
  test("ships React's production build, not its development build", async () => {
    const outdir = join(dir, "dashboard-prod");
    const manifest = await buildEnhancedDashboard({ target: "prod", outdir });
    const js = manifest.artifacts.filter((a) => a.fileName.endsWith(".js"));
    expect(js.length).toBeGreaterThan(0);
    const code = (
      await Promise.all(
        js.map((a) => Bun.file(join(outdir, a.fileName)).text()),
      )
    ).join("");
    expect(code).not.toContain("validateDOMNesting");
    expect(code).not.toContain("process.env.NODE_ENV");
  });
});
