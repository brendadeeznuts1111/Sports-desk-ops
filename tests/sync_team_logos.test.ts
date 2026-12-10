import { afterAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "sync_team_logos.ts");
const dir = mkdtempSync(join(tmpdir(), "sync-team-logos-"));
const liveBets = join(dir, "live-bets.json");
const registry = join(dir, "registry.json");

writeFileSync(liveBets, "[]\n");
copyFileSync(join(ROOT, "data", "unified_team_registry.json"), registry);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(argv: readonly string[]): {
  code: number;
  stdout: string;
  stderr: string;
} {
  const proc = Bun.spawnSync([process.execPath, SCRIPT, ...argv], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode ?? -1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("sync_team_logos flags", () => {
  test("--dry-run reads the given paths and leagues and writes nothing", () => {
    const before = readFileSync(registry, "utf8");
    const result = run([
      "--dry-run",
      "--live-bets",
      liveBets,
      "--registry",
      registry,
      "--leagues",
      " cfb ",
    ]);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report).toMatchObject({
      dryRun: true,
      liveBetsPath: liveBets,
      registryPath: registry,
      leagues: ["CFB"],
      collegeOnly: true,
      logoFiles: 0,
      updated: 0,
      aliased: 0,
    });
    expect(readFileSync(registry, "utf8")).toBe(before);
  });

  test("a flag given as the last argument has no value and falls back to the default", () => {
    const result = run([
      "--dry-run",
      "--live-bets",
      liveBets,
      "--registry",
      registry,
      "--leagues",
    ]);
    expect(result.code).toBe(0);
    expect(
      (JSON.parse(result.stdout) as { leagues: string[] }).leagues,
    ).toEqual(["CFB"]);
  });

  test("unknown leagues exit 2", () => {
    const result = run([
      "--dry-run",
      "--live-bets",
      liveBets,
      "--registry",
      registry,
      "--leagues",
      "XYZ",
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--leagues must name at least one of");
  });
});
