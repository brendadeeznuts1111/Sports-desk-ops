import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "check_feature_flags.ts");

describe("check_feature_flags script", () => {
  test("reports all generated feature-flag docs in sync and exits zero", () => {
    const run = Bun.spawnSync([process.execPath, SCRIPT], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const output = run.stdout.toString();
    expect(output).toContain("SSOT OK");
    expect(output).toContain("FLAGS block OK (5 flags)");
    expect(output).toContain("dashboard SSOT config OK");
    expect(output).toContain("target matrix OK");
    expect(output).toContain("type test OK");
  });

  test("check:features validates existing outputs without running gen:features first", () => {
    const pkg = JSON.parse(
      readFileSync(join(ROOT, "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["check:features"]).toBe(
      "bun run scripts/check_feature_flags.ts",
    );
  });
});
