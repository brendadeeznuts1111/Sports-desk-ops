/**
 * @file tests/pr_duplicate_commits.test.ts
 * @description Unit and temp-repo integration tests for `scripts/check_pr_duplicate_commits.ts`.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { PrDuplicateCommitGuard } from "../scripts/check_pr_duplicate_commits.ts";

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

describe("PrDuplicateCommitGuard", () => {
  test("detects intra-PR, already-on-base, and sibling-PR duplicate patch hashes", () => {
    const result = PrDuplicateCommitGuard.evaluatePatchSets(
      [
        { sha: "aaaa1111", subject: "feat: first", patchHash: "hash1" },
        { sha: "aaaa2222", subject: "feat: first dup", patchHash: "hash1" },
        { sha: "bbbb1111", subject: "feat: on base", patchHash: "hash_base" },
        { sha: "cccc1111", subject: "feat: in sibling", patchHash: "hash_sib" },
      ],
      [{ sha: "0000base", subject: "feat: landed", patchHash: "hash_base" }],
      [
        {
          label: "PR #653",
          commits: [
            {
              sha: "9999sibb",
              subject: "feat: original",
              patchHash: "hash_sib",
            },
          ],
        },
      ],
    );

    expect(result.ok).toBe(false);
    expect(result.code).toBe("ERR_PR_DUPLICATE_COMMITS");
    expect(result.findings.map((f) => f.kind)).toEqual([
      "intra-pr",
      "already-on-base",
      "sibling-pr",
    ]);
    expect(result.message).toContain("PR #653");
  });

  test("catches rebased duplicate sibling branch while allowing legitimate stacked ancestor", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dup-commits-guard-"));
    try {
      gitIn(dir, ["init", "-b", "main"]);
      writeFileSync(path.join(dir, "base.txt"), "v1\n");
      gitIn(dir, ["add", "base.txt"]);
      gitIn(dir, ["commit", "-m", "chore: initial"]);

      // Stack branch A -> B off initial main
      gitIn(dir, ["checkout", "-b", "stack-a"]);
      writeFileSync(path.join(dir, "a.txt"), "feature a\n");
      gitIn(dir, ["add", "a.txt"]);
      gitIn(dir, ["commit", "-m", "feat: a"]);
      const commitA = gitIn(dir, ["rev-parse", "HEAD"]);

      gitIn(dir, ["checkout", "-b", "stack-b"]);
      writeFileSync(path.join(dir, "b.txt"), "feature b\n");
      gitIn(dir, ["add", "b.txt"]);
      gitIn(dir, ["commit", "-m", "feat: b"]);
      const commitB = gitIn(dir, ["rev-parse", "HEAD"]);

      // Legitimate stack check: stack-b compared against its ancestor stack-a must PASS
      const stackedOk = PrDuplicateCommitGuard.runCheck({
        baseRef: "main",
        headRef: "stack-b",
        baseWindow: 50,
        siblings: [{ label: "PR #644", ref: "stack-a" }],
        cwd: dir,
      });
      expect(stackedOk.ok).toBe(true);
      expect(stackedOk.skippedStackedRefs).toEqual(["PR #644"]);

      // Advance main, then create a consolidated branch replaying A + B + C (like #654)
      gitIn(dir, ["checkout", "main"]);
      writeFileSync(path.join(dir, "main-advance.txt"), "main move\n");
      gitIn(dir, ["add", "main-advance.txt"]);
      gitIn(dir, ["commit", "-m", "chore: main advances"]);

      gitIn(dir, ["checkout", "-b", "consolidated"]);
      gitIn(dir, ["cherry-pick", commitA, commitB]);
      writeFileSync(path.join(dir, "c.txt"), "feature c\n");
      gitIn(dir, ["add", "c.txt"]);
      gitIn(dir, ["commit", "-m", "feat: c"]);

      // Comparing consolidated against superseded stack-b MUST FAIL with 2 duplicates
      const dupResult = PrDuplicateCommitGuard.runCheck({
        baseRef: "main",
        headRef: "consolidated",
        baseWindow: 50,
        siblings: [{ label: "PR #653", ref: "stack-b" }],
        cwd: dir,
      });
      expect(dupResult.ok).toBe(false);
      expect(dupResult.code).toBe("ERR_PR_DUPLICATE_COMMITS");
      expect(dupResult.findings).toHaveLength(2);
      expect(dupResult.findings.every((f) => f.kind === "sibling-pr")).toBe(
        true,
      );

      // Once consolidated is treated as base, checking stack-b catches both already-landed commits
      const landedResult = PrDuplicateCommitGuard.runCheck({
        baseRef: "consolidated",
        headRef: "stack-b",
        baseWindow: 50,
        siblings: [],
        cwd: dir,
      });
      expect(landedResult.ok).toBe(false);
      expect(landedResult.findings).toHaveLength(2);
      expect(
        landedResult.findings.every((f) => f.kind === "already-on-base"),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
