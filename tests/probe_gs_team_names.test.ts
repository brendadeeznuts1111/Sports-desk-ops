import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "probe_gs_team_names.ts");

describe("probe_gs_team_names without feed credentials", () => {
  test("fails closed with exit 2 before connecting or sampling", () => {
    const proc = Bun.spawnSync(
      [process.execPath, SCRIPT, "--seconds", "1", "--registry", "unused.json"],
      {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...Bun.env,
          GS_DIFFUSION_URL: "",
          GS_DIFFUSION_USERNAME: "",
          GS_DIFFUSION_PASSWORD: "",
        },
      },
    );
    expect(proc.exitCode).toBe(2);
    expect(proc.stdout.toString()).toBe("");
    const stderr = proc.stderr.toString();
    expect(stderr).toContain(
      "the Diffusion feed is not configured; nothing was sampled.",
    );
    expect(stderr).toContain("GS_DIFFUSION_URL");
  });
});
