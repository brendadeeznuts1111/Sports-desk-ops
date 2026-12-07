import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClosingKeywords } from "../lib/closing_keywords.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_SCRIPT = path.join(REPO_ROOT, "scripts", "check_closing_keywords.ts");
const COMMIT_MSG_HOOK = path.join(REPO_ROOT, ".githooks", "commit-msg");
const SCRATCH = mkdtempSync(path.join(tmpdir(), "closing-keywords-"));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

describe("ClosingKeywords", () => {
  test("a keyword paired with a reference anywhere but its own line is accidental", () => {
    expect(
      ClosingKeywords.accidental("This does not close #248 yet."),
    ).toHaveLength(1);
    expect(
      ClosingKeywords.accidental("Explain why `fixes #12` was wrong"),
    ).toHaveLength(1);
    expect(ClosingKeywords.accidental("resolved GH-9 elsewhere")).toHaveLength(
      1,
    );
    expect(
      ClosingKeywords.accidental(
        "see https://x\nCloses https://github.com/o/r/issues/7 too",
      ),
    ).toHaveLength(1);
  });

  test("a deliberate close on its own line and plain references pass", () => {
    expect(
      ClosingKeywords.accidental("Body.\n\nCloses #248\nFixes o/r#3"),
    ).toEqual([]);
    expect(
      ClosingKeywords.accidental("Part of #248; see #12. Fixed the parser."),
    ).toEqual([]);
    expect(ClosingKeywords.accidental("# git comment: fixes #1")).toEqual([]);
  });
});

describe("scripts/check_closing_keywords.ts CLI and .githooks/commit-msg", () => {
  function runCli(
    args: readonly string[],
    env: Record<string, string | undefined> = {},
  ) {
    const proc = Bun.spawnSync([process.execPath, CLI_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    return {
      code: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    };
  }

  test("accepts a clean PR body via --env and rejects an accidental mid-sentence close", () => {
    const clean = runCli(["--env", "TEST_PR_BODY"], {
      TEST_PR_BODY: "Part of #248; follow-up without closing.\n\nCloses #999",
    });
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain("check:closing-keywords: ok");

    const dirty = runCli(["--env", "TEST_PR_BODY"], {
      TEST_PR_BODY: "Note: this PR does not close #248 yet.",
    });
    expect(dirty.code).toBe(1);
    expect(dirty.stderr).toContain("$TEST_PR_BODY:1");
  });

  test(".githooks/commit-msg refuses accidental closing keywords and allows clean commit messages", () => {
    const badMsg = path.join(SCRATCH, "BAD_COMMIT_MSG");
    writeFileSync(badMsg, "chore: explain why `fixes #42` was accidental\n");
    const badProc = Bun.spawnSync(["sh", COMMIT_MSG_HOOK, badMsg], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(badProc.exitCode).toBe(1);
    expect(badProc.stderr.toString()).toContain("BAD_COMMIT_MSG:1");

    const goodMsg = path.join(SCRATCH, "GOOD_COMMIT_MSG");
    writeFileSync(goodMsg, "chore: reference #42 without auto-closing\n");
    const goodProc = Bun.spawnSync(["sh", COMMIT_MSG_HOOK, goodMsg], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(goodProc.exitCode).toBe(0);
    expect(goodProc.stdout.toString()).toContain("check:closing-keywords: ok");
  });

  test("exits 2 when invoked without --message-file, --range, or --env", () => {
    const res = runCli([]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--message-file");
  });
});
