#!/usr/bin/env bun
/**
 * @file scripts/check_pr_duplicate_commits.ts
 * @description Detects duplicate commits (by `git patch-id --stable`) inside a PR branch,
 * already-landed commits on the target base branch, and duplicated non-ancestor sibling PR refs.
 *
 * Usage:
 *   bun scripts/check_pr_duplicate_commits.ts [--base <ref>] [--head <ref>]
 *     [--base-window <N>] [--compare-ref <label=ref>] [--compare-ref-glob <pattern>] [--json]
 *
 * Exit codes: 0 clean, 1 duplicate commits found, 2 usage/git error.
 */

import path from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const EMPTY_PATCH_HASH = "0000000000000000000000000000000000000000";

export interface CommitPatchInfo {
  readonly sha: string;
  readonly subject: string;
  readonly patchHash: string;
}

export interface DuplicateFinding {
  readonly kind: "intra-pr" | "already-on-base" | "sibling-pr";
  readonly patchHash: string;
  readonly prCommitSha: string;
  readonly prCommitSubject: string;
  readonly otherSource: string;
  readonly otherCommitSha: string;
  readonly otherCommitSubject: string;
}

export interface DuplicateCommitCheckResult {
  readonly ok: boolean;
  readonly code: "OK" | "ERR_PR_DUPLICATE_COMMITS";
  readonly prCommitCount: number;
  readonly comparedSiblings: readonly string[];
  readonly skippedStackedRefs: readonly string[];
  readonly findings: readonly DuplicateFinding[];
  readonly message: string;
}

export interface SiblingRefSpec {
  readonly label: string;
  readonly ref: string;
}

function runGit(
  args: readonly string[],
  cwd: string,
  allowFailure = false,
): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const res = spawnSyncBounded(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const stdout = new TextDecoder().decode(res.stdout);
  const stderr = new TextDecoder().decode(res.stderr);
  if (!allowFailure && res.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${res.exitCode}): ${stderr.trim()}`,
    );
  }
  return { exitCode: res.exitCode, stdout, stderr };
}

export class PrDuplicateCommitGuard {
  static parsePatchIdOutput(
    patchIdStdout: string,
    subjectsBySha: ReadonlyMap<string, string>,
  ): CommitPatchInfo[] {
    const out: CommitPatchInfo[] = [];
    for (const rawLine of patchIdStdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "") continue;
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      const patchHash = line.slice(0, space).trim();
      const sha = line.slice(space + 1).trim();
      if (patchHash === "" || patchHash === EMPTY_PATCH_HASH || sha === "") {
        continue;
      }
      out.push({
        sha,
        subject: subjectsBySha.get(sha) ?? "",
        patchHash,
      });
    }
    return out;
  }

  static collectPatchInfos(
    revRange: string,
    cwd = REPO_ROOT,
    maxCount?: number,
  ): CommitPatchInfo[] {
    const logArgs = ["log", "--no-merges", "--format=%H%x09%s"];
    if (maxCount !== undefined && maxCount > 0) {
      logArgs.push(`-n`, String(maxCount));
    }
    logArgs.push(revRange);
    const meta = runGit(logArgs, cwd);
    const subjectsBySha = new Map<string, string>();
    const shas: string[] = [];
    for (const line of meta.stdout.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      const tab = line.indexOf("\t");
      if (tab <= 0) continue;
      const sha = line.slice(0, tab).trim();
      const subject = line.slice(tab + 1).trim();
      subjectsBySha.set(sha, subject);
      shas.push(sha);
    }
    if (shas.length === 0) return [];

    const diffArgs = [
      "log",
      "--no-merges",
      "--patch",
      "--format=commit %H",
      "--no-color",
      "--no-ext-diff",
    ];
    if (maxCount !== undefined && maxCount > 0) {
      diffArgs.push("-n", String(maxCount));
    }
    diffArgs.push(revRange);
    const diffRes = spawnSyncBounded(["git", ...diffArgs], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    if (diffRes.exitCode !== 0) {
      const stderr = new TextDecoder().decode(diffRes.stderr).trim();
      throw new Error(
        `git ${diffArgs.join(" ")} failed (exit ${diffRes.exitCode}): ${stderr}`,
      );
    }

    const patchIdRes = spawnSyncBounded(["git", "patch-id", "--stable"], {
      cwd,
      stdin: diffRes.stdout,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    if (patchIdRes.exitCode !== 0) {
      const stderr = new TextDecoder().decode(patchIdRes.stderr).trim();
      throw new Error(
        `git patch-id --stable failed (exit ${patchIdRes.exitCode}): ${stderr}`,
      );
    }
    return PrDuplicateCommitGuard.parsePatchIdOutput(
      new TextDecoder().decode(patchIdRes.stdout),
      subjectsBySha,
    );
  }

  static isAncestor(
    ancestorRef: string,
    descendantRef: string,
    cwd = REPO_ROOT,
  ): boolean {
    const res = runGit(
      ["merge-base", "--is-ancestor", ancestorRef, descendantRef],
      cwd,
      true,
    );
    return res.exitCode === 0;
  }

  static evaluatePatchSets(
    prCommits: readonly CommitPatchInfo[],
    baseCommits: readonly CommitPatchInfo[],
    siblingCommitSets: ReadonlyArray<{
      readonly label: string;
      readonly commits: readonly CommitPatchInfo[];
    }>,
    skippedStackedRefs: readonly string[] = [],
  ): DuplicateCommitCheckResult {
    const findings: DuplicateFinding[] = [];
    const seenInPr = new Map<string, CommitPatchInfo>();

    for (const commit of prCommits) {
      const prior = seenInPr.get(commit.patchHash);
      if (prior !== undefined) {
        findings.push({
          kind: "intra-pr",
          patchHash: commit.patchHash,
          prCommitSha: commit.sha,
          prCommitSubject: commit.subject,
          otherSource: "same PR branch",
          otherCommitSha: prior.sha,
          otherCommitSubject: prior.subject,
        });
      } else {
        seenInPr.set(commit.patchHash, commit);
      }
    }

    const baseByPatch = new Map<string, CommitPatchInfo>();
    for (const commit of baseCommits) {
      if (!baseByPatch.has(commit.patchHash)) {
        baseByPatch.set(commit.patchHash, commit);
      }
    }
    for (const commit of prCommits) {
      const landed = baseByPatch.get(commit.patchHash);
      if (landed !== undefined) {
        findings.push({
          kind: "already-on-base",
          patchHash: commit.patchHash,
          prCommitSha: commit.sha,
          prCommitSubject: commit.subject,
          otherSource: "target base branch",
          otherCommitSha: landed.sha,
          otherCommitSubject: landed.subject,
        });
      }
    }

    const comparedSiblings: string[] = [];
    for (const sibling of siblingCommitSets) {
      comparedSiblings.push(sibling.label);
      const siblingByPatch = new Map<string, CommitPatchInfo>();
      for (const commit of sibling.commits) {
        if (!siblingByPatch.has(commit.patchHash)) {
          siblingByPatch.set(commit.patchHash, commit);
        }
      }
      for (const commit of prCommits) {
        const dup = siblingByPatch.get(commit.patchHash);
        if (dup !== undefined) {
          findings.push({
            kind: "sibling-pr",
            patchHash: commit.patchHash,
            prCommitSha: commit.sha,
            prCommitSubject: commit.subject,
            otherSource: sibling.label,
            otherCommitSha: dup.sha,
            otherCommitSubject: dup.subject,
          });
        }
      }
    }

    if (findings.length === 0) {
      return {
        ok: true,
        code: "OK",
        prCommitCount: prCommits.length,
        comparedSiblings,
        skippedStackedRefs,
        findings,
        message: `pr-duplicate-commits OK: ${prCommits.length} non-empty PR commit(s) checked against base and ${comparedSiblings.length} sibling ref(s) (${skippedStackedRefs.length} ancestor/descendant stacked ref(s) skipped).`,
      };
    }

    const preview = findings
      .slice(0, 20)
      .map(
        (f) =>
          `  - [${f.kind}] ${f.prCommitSha.slice(0, 8)} "${f.prCommitSubject}" duplicates ${f.otherSource} ${f.otherCommitSha.slice(0, 8)} "${f.otherCommitSubject}"`,
      );
    if (findings.length > 20) {
      preview.push(
        `  ... and ${findings.length - 20} more duplicate commit(s)`,
      );
    }

    return {
      ok: false,
      code: "ERR_PR_DUPLICATE_COMMITS",
      prCommitCount: prCommits.length,
      comparedSiblings,
      skippedStackedRefs,
      findings,
      message: [
        `ERR_PR_DUPLICATE_COMMITS: found ${findings.length} duplicated commit(s) by stable patch-id:`,
        ...preview,
        "Fix: close superseded PRs if this branch consolidates a stack, or drop already-landed commits by rebasing onto the latest base/parent branch.",
      ].join("\n"),
    };
  }

  static runCheck(options: {
    readonly baseRef: string;
    readonly headRef: string;
    readonly baseWindow: number;
    readonly siblings: readonly SiblingRefSpec[];
    readonly cwd?: string;
  }): DuplicateCommitCheckResult {
    const cwd = options.cwd ?? REPO_ROOT;
    const mergeBase = runGit(
      ["merge-base", options.baseRef, options.headRef],
      cwd,
    ).stdout.trim();
    const prCommits = PrDuplicateCommitGuard.collectPatchInfos(
      `${mergeBase}..${options.headRef}`,
      cwd,
    );
    const baseCommits =
      options.baseWindow > 0 && prCommits.length > 0
        ? PrDuplicateCommitGuard.collectPatchInfos(
            options.baseRef,
            cwd,
            options.baseWindow,
          )
        : [];

    const siblingSets: Array<{
      readonly label: string;
      readonly commits: readonly CommitPatchInfo[];
    }> = [];
    const skippedStackedRefs: string[] = [];

    for (const sibling of options.siblings) {
      if (
        PrDuplicateCommitGuard.isAncestor(options.headRef, sibling.ref, cwd) ||
        PrDuplicateCommitGuard.isAncestor(sibling.ref, options.headRef, cwd)
      ) {
        skippedStackedRefs.push(sibling.label);
        continue;
      }
      const sibBase = runGit(
        ["merge-base", options.baseRef, sibling.ref],
        cwd,
      ).stdout.trim();
      const sibCommits = PrDuplicateCommitGuard.collectPatchInfos(
        `${sibBase}..${sibling.ref}`,
        cwd,
      );
      siblingSets.push({ label: sibling.label, commits: sibCommits });
    }

    return PrDuplicateCommitGuard.evaluatePatchSets(
      prCommits,
      baseCommits,
      siblingSets,
      skippedStackedRefs,
    );
  }
}

function expandRefGlob(pattern: string, cwd: string): SiblingRefSpec[] {
  const res = runGit(["for-each-ref", "--format=%(refname)", pattern], cwd);
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((ref) => ({ label: ref.replace(/^refs\/remotes\//, ""), ref }));
}

function parseCompareRef(raw: string): SiblingRefSpec {
  const eq = raw.indexOf("=");
  if (eq <= 0 || eq === raw.length - 1) {
    return { label: raw, ref: raw };
  }
  return { label: raw.slice(0, eq), ref: raw.slice(eq + 1) };
}

function nextArg(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function main(): void {
  const args = Bun.argv.slice(2);
  let baseRef = `origin/${Bun.env.CI_BASE_BRANCH?.trim() || "main"}`;
  let headRef = "HEAD";
  let baseWindow = 200;
  let json = false;
  const siblings: SiblingRefSpec[] = [];

  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--") continue;
      if (arg === "--base") {
        baseRef = nextArg(args, i, arg);
        i++;
      } else if (arg === "--head") {
        headRef = nextArg(args, i, arg);
        i++;
      } else if (arg === "--base-window") {
        const parsed = Number.parseInt(nextArg(args, i, arg), 10);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new Error("--base-window must be a non-negative integer");
        }
        baseWindow = parsed;
        i++;
      } else if (arg === "--compare-ref") {
        siblings.push(parseCompareRef(nextArg(args, i, arg)));
        i++;
      } else if (arg === "--compare-ref-glob") {
        siblings.push(...expandRefGlob(nextArg(args, i, arg), REPO_ROOT));
        i++;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown flag: ${arg}`);
      }
    }

    const result = PrDuplicateCommitGuard.runCheck({
      baseRef,
      headRef,
      baseWindow,
      siblings,
    });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      console.log(result.message);
    } else {
      console.error(result.message);
    }
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    console.error(
      `[pr-duplicate-commits] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }
}

if (import.meta.main) {
  main();
}
