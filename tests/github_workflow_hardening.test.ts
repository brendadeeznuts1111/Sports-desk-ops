/**
 * @file tests/github_workflow_hardening.test.ts
 * @description Keeps the supply-chain posture of `.github/workflows`: every action is pinned to a
 * 40-character commit, every workflow declares `permissions`, every job has a timeout, checkouts do
 * not persist credentials, and Dependabot covers Actions and Bun.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

interface WorkflowStep {
  readonly name?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Readonly<Record<string, unknown>>;
  readonly with?: Readonly<Record<string, unknown>>;
}

interface WorkflowService {
  readonly image?: string;
}

interface WorkflowJob {
  readonly permissions?: unknown;
  readonly "timeout-minutes"?: number;
  readonly services?: Readonly<Record<string, WorkflowService>>;
  readonly steps?: readonly WorkflowStep[];
}

interface WorkflowDocument {
  readonly permissions?: unknown;
  readonly jobs?: Readonly<Record<string, WorkflowJob>>;
}

const workflowFiles = [
  ...new Glob(".github/workflows/*.yml").scanSync({ onlyFiles: true }),
].sort();

describe("GitHub workflow hardening", () => {
  test("workflows are discovered", () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
  });

  for (const file of workflowFiles) {
    test(`${file} pins actions and declares permissions/timeouts`, async () => {
      const text = await Bun.file(file).text();
      const document = Bun.YAML.parse(text) as WorkflowDocument;
      expect(document.permissions).toBeDefined();
      expect(document.permissions).toMatchObject({ contents: "read" });
      expect(text).not.toContain("pull_request_target");
      expect(text).not.toContain("bun install --frozen-lockfile");
      const jobs = Object.entries(document.jobs ?? {});
      expect(jobs.length).toBeGreaterThan(0);

      for (const [name, job] of jobs) {
        expect(
          job["timeout-minutes"],
          `${file} job ${name} needs a timeout`,
        ).toBeNumber();
        for (const [service, spec] of Object.entries(job.services ?? {})) {
          if (spec.image === undefined) continue;
          expect(
            spec.image,
            `${file} service ${name}/${service} must be digest-pinned`,
          ).toMatch(/@sha256:[0-9a-f]{64}$/);
        }
        for (const step of job.steps ?? []) {
          if (step.uses === undefined) continue;
          expect(step.uses, `${file} step must be SHA-pinned`).toMatch(
            /^[^@\s]+@[0-9a-f]{40}$/,
          );
          if (step.uses.startsWith("actions/checkout@")) {
            expect(
              step.with?.["persist-credentials"],
              `${file} checkout must not persist credentials`,
            ).toBe(false);
          }
        }
      }
    });
  }

  test("the ci.yml notify job holds the Telegram secrets with least privilege", async () => {
    const text = await Bun.file(".github/workflows/ci.yml").text();
    const document = Bun.YAML.parse(text) as WorkflowDocument;
    const notify = document.jobs?.["notify"];
    expect(notify).toBeDefined();
    // Explicit, read-only job token.
    expect(notify?.permissions).toEqual({ contents: "read" });
    const steps = notify?.steps ?? [];
    // The notifier comes from the base commit, not the PR head that could replace it.
    const checkout = steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(String(checkout?.with?.["ref"])).toContain(
      "github.event.pull_request.base.sha",
    );
    // Secrets reach exactly one step, as step-level env only.
    const withSecrets = steps.filter((step) =>
      JSON.stringify(step).includes("secrets."),
    );
    expect(withSecrets).toHaveLength(1);
    const [notifyStep] = withSecrets;
    expect(Object.keys(notifyStep?.env ?? {})).toEqual(
      expect.arrayContaining(["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]),
    );
    expect(notifyStep?.run).toContain("--no-env-file");
    // No secret is ever interpolated into a script body or echoed.
    expect(notifyStep?.run).not.toContain("${{");
    expect(notifyStep?.run).not.toMatch(/\b(echo|printf|cat)\b/);
    const notifyJobText = JSON.stringify(notify);
    expect(notifyJobText).not.toContain("secrets.GITHUB_TOKEN");
  });

  test("the notifier's own tests run on the PR head with no secrets and gate notify", async () => {
    const text = await Bun.file(".github/workflows/ci.yml").text();
    const document = Bun.YAML.parse(text) as WorkflowDocument;
    const job = document.jobs?.["notify-script-tests"];
    expect(job).toBeDefined();
    expect(job?.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(job)).not.toContain("secrets.");
    // Unlike `notify`, this job checks out the default ref (the PR head), which is the point.
    const checkout = (job?.steps ?? []).find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with?.["ref"]).toBeUndefined();
    const runs = (job?.steps ?? []).map((step) => step.run ?? "").join("\n");
    expect(runs).toContain("tests/ci_notify_failure.test.ts");
    const notifyJob = document.jobs?.["notify"] as
      { needs?: string[] } | undefined;
    const needs = notifyJob?.needs;
    expect(needs).toContain("notify-script-tests");
  });

  test("Dependabot covers GitHub Actions and Bun", async () => {
    const dependabot = Bun.YAML.parse(
      await Bun.file(".github/dependabot.yml").text(),
    ) as { updates?: readonly { "package-ecosystem"?: string }[] };
    const ecosystems = (dependabot.updates ?? []).map(
      (update) => update["package-ecosystem"],
    );
    expect(ecosystems).toContain("github-actions");
    expect(ecosystems).toContain("bun");
  });
});
