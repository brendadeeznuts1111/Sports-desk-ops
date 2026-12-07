/**
 * @file tests/changed_test_coverage.test.ts
 * @description Unit and temp-repo integration tests for `scripts/check_changed_test_coverage.ts`.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import {
  ChangedTestCoverageGuard,
  type CoverageGuardOptions,
  type DiffNumstatEntry,
} from "../scripts/check_changed_test_coverage.ts";

const DEFAULT_OPTS: CoverageGuardOptions = {
  minProdLines: 200,
  minRatio: 0.5,
  minModuleLines: 40,
};

function gitIn(cwd: string, args: readonly string[]): string {
  const res = spawnSyncBounded(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(res.stderr)}`,
    );
  }
  return new TextDecoder().decode(res.stdout).trim();
}

describe("ChangedTestCoverageGuard.classifyFile", () => {
  test("classifies production, test, and ignored paths accurately", () => {
    expect(ChangedTestCoverageGuard.classifyFile("lib/foo.ts")).toBe("prod");
    expect(ChangedTestCoverageGuard.classifyFile("src/bar/baz.tsx")).toBe(
      "prod",
    );
    expect(ChangedTestCoverageGuard.classifyFile("functions/_proof.ts")).toBe(
      "prod",
    );
    expect(
      ChangedTestCoverageGuard.classifyFile("workers/ppm/src/proof.ts"),
    ).toBe("prod");
    expect(ChangedTestCoverageGuard.classifyFile("scripts/tool.ts")).toBe(
      "prod",
    );

    expect(ChangedTestCoverageGuard.classifyFile("tests/foo.test.ts")).toBe(
      "test",
    );
    expect(ChangedTestCoverageGuard.classifyFile("lib/foo.test.ts")).toBe(
      "test",
    );
    expect(
      ChangedTestCoverageGuard.classifyFile("scripts/capture/webview.test.ts"),
    ).toBe("test");

    expect(
      ChangedTestCoverageGuard.classifyFile("lib/gen_tokens/tokens_ssot.ts"),
    ).toBe("ignore");
    expect(
      ChangedTestCoverageGuard.classifyFile("lib/bun_shapes.generated.ts"),
    ).toBe("ignore");
    expect(ChangedTestCoverageGuard.classifyFile("lib/types.d.ts")).toBe(
      "ignore",
    );
    expect(ChangedTestCoverageGuard.classifyFile("docs/readme.md")).toBe(
      "ignore",
    );
    expect(ChangedTestCoverageGuard.classifyFile("design/tokens.toml")).toBe(
      "ignore",
    );
  });
});

describe("ChangedTestCoverageGuard.parseDiffEntries", () => {
  test("joins numstat counts with name-status flags including renames and binary files", () => {
    const numstat = [
      "120\t5\tlib/new_engine.ts",
      "60\t0\ttests/new_engine.test.ts",
      "-\t-\tdocs/diagram.png",
    ].join("\n");
    const nameStatus = [
      "A\tlib/new_engine.ts",
      "A\ttests/new_engine.test.ts",
      "A\tdocs/diagram.png",
    ].join("\n");

    const parsed = ChangedTestCoverageGuard.parseDiffEntries(
      numstat,
      nameStatus,
    );
    expect(parsed).toEqual([
      { path: "lib/new_engine.ts", added: 120, deleted: 5, status: "A" },
      { path: "tests/new_engine.test.ts", added: 60, deleted: 0, status: "A" },
      { path: "docs/diagram.png", added: 0, deleted: 0, status: "A" },
    ]);
  });
});

describe("ChangedTestCoverageGuard.evaluate", () => {
  test("fails when a large PR has a thin test-to-prod ratio", () => {
    const entries: DiffNumstatEntry[] = [
      {
        path: "lib/deployment_lab/lease.ts",
        added: 800,
        deleted: 0,
        status: "A",
      },
      { path: "scripts/deploy_gate.ts", added: 290, deleted: 0, status: "A" },
      {
        path: "tests/deployment_lab_lease.test.ts",
        added: 400,
        deleted: 0,
        status: "A",
      },
    ];
    const result = ChangedTestCoverageGuard.evaluate({
      entries,
      options: DEFAULT_OPTS,
      testCorpusText:
        'import { x } from "../lib/deployment_lab/lease.ts"; // deploy_gate.ts',
      changedProdCorpusByPath: new Map(),
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("ERR_THIN_TEST_COVERAGE");
    expect(result.ratioViolated).toBe(true);
    expect(result.addedProdLines).toBe(1090);
    expect(result.addedTestLines).toBe(400);
    expect(result.unreferencedNewModules).toEqual([]);
    expect(result.message).toContain("0.37");
    expect(result.message).toContain("0.50");
  });

  test("fails when a newly added non-trivial production module is never referenced by tests", () => {
    const entries: DiffNumstatEntry[] = [
      { path: "lib/feature/core.ts", added: 100, deleted: 0, status: "A" },
      { path: "scripts/orphan_server.ts", added: 180, deleted: 0, status: "A" },
      {
        path: "tests/feature_core.test.ts",
        added: 200,
        deleted: 0,
        status: "A",
      },
    ];
    const result = ChangedTestCoverageGuard.evaluate({
      entries,
      options: DEFAULT_OPTS,
      testCorpusText: 'import { run } from "../lib/feature/core.ts";',
      changedProdCorpusByPath: new Map([
        ["lib/feature/core.ts", "export function run() { return 1; }"],
        ["scripts/orphan_server.ts", "export function serve() {}"],
      ]),
    });
    expect(result.ok).toBe(false);
    expect(result.ratioViolated).toBe(false);
    expect(result.unreferencedNewModules.map((m) => m.path)).toEqual([
      "scripts/orphan_server.ts",
    ]);
  });

  test("counts transitive imports from a tested changed production module as covered", () => {
    const entries: DiffNumstatEntry[] = [
      { path: "lib/feature/api.ts", added: 120, deleted: 0, status: "A" },
      { path: "lib/feature/helper.ts", added: 90, deleted: 0, status: "A" },
      {
        path: "tests/feature_api.test.ts",
        added: 140,
        deleted: 0,
        status: "A",
      },
    ];
    const result = ChangedTestCoverageGuard.evaluate({
      entries,
      options: DEFAULT_OPTS,
      testCorpusText: 'import { api } from "../lib/feature/api.ts";',
      changedProdCorpusByPath: new Map([
        ["lib/feature/api.ts", 'import { helper } from "./helper.ts";'],
        ["lib/feature/helper.ts", "export const helper = 1;"],
      ]),
    });
    expect(result.ok).toBe(true);
    expect(result.unreferencedNewModules).toEqual([]);
  });

  test("allows small PRs below minProdLines and barrel index/types files", () => {
    const entries: DiffNumstatEntry[] = [
      { path: "lib/feature/types.ts", added: 80, deleted: 0, status: "A" },
      { path: "lib/feature/small.ts", added: 35, deleted: 0, status: "A" },
    ];
    const result = ChangedTestCoverageGuard.evaluate({
      entries,
      options: DEFAULT_OPTS,
      testCorpusText: "",
      changedProdCorpusByPath: new Map(),
    });
    expect(result.ok).toBe(true);
    expect(result.code).toBe("OK");
  });

  test("runCheck executes end-to-end against a real temp git repository", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "changed-cov-guard-"));
    try {
      gitIn(dir, ["init", "-b", "main"]);
      writeFileSync(path.join(dir, "README.md"), "init\n");
      gitIn(dir, ["add", "README.md"]);
      gitIn(dir, ["commit", "-m", "chore: init"]);

      gitIn(dir, ["checkout", "-b", "feature"]);
      mkdirSync(path.join(dir, "lib"), { recursive: true });
      mkdirSync(path.join(dir, "tests"), { recursive: true });

      const prodLines = Array.from(
        { length: 60 },
        (_, i) => `export const v${i} = ${i};`,
      ).join("\n");
      writeFileSync(path.join(dir, "lib/untested_mod.ts"), `${prodLines}\n`);
      gitIn(dir, ["add", "lib/untested_mod.ts"]);
      gitIn(dir, ["commit", "-m", "feat: add untested module"]);

      const failed = ChangedTestCoverageGuard.runCheck({
        baseRef: "main",
        headRef: "feature",
        minProdLines: 200,
        minRatio: 0.5,
        minModuleLines: 40,
        cwd: dir,
      });
      expect(failed.ok).toBe(false);
      expect(failed.unreferencedNewModules.map((m) => m.path)).toEqual([
        "lib/untested_mod.ts",
      ]);

      writeFileSync(
        path.join(dir, "tests/untested_mod.test.ts"),
        'import { v0 } from "../lib/untested_mod.ts";\nconsole.log(v0);\n',
      );
      gitIn(dir, ["add", "tests/untested_mod.test.ts"]);
      gitIn(dir, ["commit", "-m", "test: cover module"]);

      const passed = ChangedTestCoverageGuard.runCheck({
        baseRef: "main",
        headRef: "feature",
        minProdLines: 200,
        minRatio: 0.5,
        minModuleLines: 40,
        cwd: dir,
      });
      expect(passed.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
