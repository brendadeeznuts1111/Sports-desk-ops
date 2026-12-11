import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "cli", "sportsdesk_combo_cli.ts");
const dir = mkdtempSync(join(tmpdir(), "sportsdesk-combo-cli-"));
/** `derive` takes a bare wire; the checked-in fixture is an ingest batch that nests it. */
const WIRE = join(dir, "internal-wire.json");
const batch = JSON.parse(
  readFileSync(
    join(ROOT, "tests/fixtures/canonical-combo-internal.json"),
    "utf8",
  ),
) as { wire: unknown };
writeFileSync(WIRE, JSON.stringify(batch.wire));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(argv: readonly string[]): { code: number; stdout: string } {
  const proc = Bun.spawnSync([process.execPath, CLI, ...argv], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...Bun.env, NO_COLOR: "1" },
  });
  return { code: proc.exitCode ?? -1, stdout: proc.stdout.toString() };
}

describe("sportsdesk-combo global flags", () => {
  test("derive prints the canonical id and its derivation without --json", () => {
    const result = run(["derive", "--side", "desk", "--fixture", WIRE]);
    expect(result.code).toBe(0);
    const lines = result.stdout.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(lines[1]);
  });

  test("--json is honoured before or after the command and removed from its args", () => {
    const plain = run(["derive", "--side", "desk", "--fixture", WIRE]);
    const canonicalId = plain.stdout.trim().split("\n")[0] ?? "";
    expect(canonicalId).not.toBe("");
    for (const argv of [
      ["--json", "derive", "--side", "desk", "--fixture", WIRE],
      ["derive", "--side", "desk", "--json", "--fixture", WIRE],
    ]) {
      const result = run(argv);
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout) as { canonicalComboId: string };
      expect(parsed.canonicalComboId).toBe(canonicalId);
    }
  });

  test("help exits 0 and an unknown command exits 1", () => {
    expect(run(["--help"]).code).toBe(0);
    expect(run([]).code).toBe(0);
    expect(run(["nope"]).code).toBe(1);
  });
});
