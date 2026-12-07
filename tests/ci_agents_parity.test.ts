/**
 * @file tests/ci_agents_parity.test.ts
 * @description Cheap parity check asserting that `AGENTS.md`'s documented PR (`verify-changed`,
 * `lint-native`, `market-index`, `code-mode`) and `main` (`verify`) CI job and gate lists stay in
 * sync with `.github/workflows/ci.yml`.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");

interface WorkflowStep {
  readonly name?: string;
  readonly run?: string;
}

interface WorkflowJob {
  readonly steps?: readonly WorkflowStep[];
}

interface WorkflowDoc {
  readonly jobs?: Readonly<Record<string, WorkflowJob>>;
}

function loadWorkflow(): WorkflowDoc {
  const raw = readFileSync(
    resolve(REPO_ROOT, ".github/workflows/ci.yml"),
    "utf8",
  );
  return Bun.YAML.parse(raw) as WorkflowDoc;
}

function extractBunRunGates(job: WorkflowJob | undefined): string[] {
  const gates = new Set<string>();
  for (const step of job?.steps ?? []) {
    if (typeof step.run !== "string") continue;
    for (const m of step.run.matchAll(/\bbun run\s+([a-zA-Z0-9:._/-]+)/g)) {
      const script = m[1]!;
      if (script === "--filter") continue;
      gates.add(script);
    }
    for (const m of step.run.matchAll(/\bbun\s+(bin\/[a-zA-Z0-9._-]+\.ts)/g)) {
      gates.add(m[1]!);
    }
  }
  return [...gates].sort();
}

describe("AGENTS.md CI job and step parity", () => {
  const workflow = loadWorkflow();
  const agentsMd = readFileSync(resolve(REPO_ROOT, "AGENTS.md"), "utf8");

  const innerLoopSection =
    agentsMd.match(
      /### Inner loop — during development[\s\S]*?(?=### Full `main`-branch chain)/,
    )?.[0] ?? "";
  const fullMainSection =
    agentsMd.match(
      /### Full `main`-branch chain[\s\S]*?(?=### Before a long run)/,
    )?.[0] ?? "";

  test("AGENTS.md inner loop names every PR CI job", () => {
    expect(workflow.jobs).toBeDefined();
    for (const jobName of [
      "market-index",
      "verify-changed",
      "lint-native",
      "code-mode",
    ]) {
      expect(workflow.jobs?.[jobName]).toBeDefined();
      expect(innerLoopSection).toContain(`\`${jobName}\``);
    }
  });

  test("AGENTS.md inner loop lists every bun run / bin check gate executed by verify-changed and lint-native", () => {
    const verifyChangedGates = extractBunRunGates(
      workflow.jobs?.["verify-changed"],
    );
    const lintNativeGates = extractBunRunGates(workflow.jobs?.["lint-native"]);
    const missing: string[] = [];

    for (const gate of [...verifyChangedGates, ...lintNativeGates]) {
      const normalized = gate.startsWith("scripts/")
        ? gate.slice("scripts/".length)
        : gate;
      if (
        !innerLoopSection.includes(gate) &&
        !innerLoopSection.includes(normalized)
      ) {
        missing.push(gate);
      }
    }
    expect(missing).toEqual([]);
  });

  test("AGENTS.md full main-branch chain lists every bun run / bin check gate executed by verify", () => {
    const verifyGates = extractBunRunGates(workflow.jobs?.["verify"]);
    const missing: string[] = [];

    for (const gate of verifyGates) {
      if (!fullMainSection.includes(gate)) {
        missing.push(gate);
      }
    }
    expect(missing).toEqual([]);
  });
});
