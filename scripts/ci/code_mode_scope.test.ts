import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { CodeModeScope, SKIP_EXIT } from "./code_mode_scope.ts";

const repoRoot = join(import.meta.dir, "../..");
const script = join(import.meta.dir, "code_mode_scope.ts");

async function runScope(stdin: string, cwd = repoRoot) {
  const proc = Bun.spawn(["bun", script], {
    cwd,
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, code] = await Promise.all([
    new Response(proc.stdout).text(),
    proc.exited,
  ]);
  return { stdout, code };
}

describe("code-mode CI scope", () => {
  test("inputs are the import closure of the Code Mode suites plus Stryker targets", async () => {
    const inputs = await CodeModeScope.inputs(repoRoot);
    // Reached only through lib/quickjs_code_mode.ts, never named by a suite.
    expect(inputs.has("lib/quickjs_sandbox_primitives.ts")).toBe(true);
    expect(inputs.has("lib/profile_query_tools.ts")).toBe(true);
    expect(inputs.has("tests/code_mode/oracle.ts")).toBe(true);
    expect(inputs.has("scripts/ci/check_oracle_frozen.ts")).toBe(true);
    expect(inputs.has("data/profile-snapshot.json")).toBe(true);
    expect(inputs.has("bun.lock")).toBe(true);
    expect(inputs.has("lib/alerts.ts")).toBe(false);
    expect(inputs.has("README.md")).toBe(false);
  });

  test("affected keeps only changed inputs, in diff order", () => {
    const inputs = new Set(["lib/a.ts", "package.json"]);
    expect(
      CodeModeScope.affected(["docs/x.md", "package.json", "lib/a.ts"], inputs),
    ).toEqual(["package.json", "lib/a.ts"]);
    expect(CodeModeScope.affected(["lib/b.ts"], inputs)).toEqual([]);
  });

  test("the CLI exits 0 with the hits, or SKIP_EXIT when nothing relevant changed", async () => {
    const hit = await runScope("README.md\nlib/profile_query_tools.ts\n");
    expect(hit.code).toBe(0);
    expect(hit.stdout.trim()).toBe("lib/profile_query_tools.ts");

    const miss = await runScope("README.md\nlib/alerts.ts\n");
    expect(miss.code).toBe(SKIP_EXIT);
    expect(miss.stdout).toBe("");
  });

  test("a scope failure never exits SKIP_EXIT, so changed-code.sh fails open", async () => {
    const empty = mkdtempSync(join(tmpdir(), "code-mode-scope-"));
    try {
      const broken = await runScope("lib/alerts.ts\n", empty);
      expect(broken.code).not.toBe(0);
      expect(broken.code).not.toBe(SKIP_EXIT);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
