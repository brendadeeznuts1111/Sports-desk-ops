/**
 * @file tests/notify_workflow_contract.test.ts
 * @description The failure notifier runs from `.github/workflows/notify.yml` under `workflow_run`,
 * so no PR branch can edit what holds the Telegram secrets. This keeps that shape: the right
 * trigger, least privilege, the default-branch checkout, secrets in one step only, and the
 * `ci-notify` environment on every job that reads the Telegram or R2 secrets.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

interface Step {
  readonly name?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly with?: Readonly<Record<string, unknown>>;
}
interface Job {
  readonly if?: string;
  readonly environment?: unknown;
  readonly permissions?: unknown;
  readonly needs?: unknown;
  readonly steps?: readonly Step[];
}
interface Doc {
  readonly name?: string;
  readonly on?: Record<string, unknown>;
  readonly permissions?: unknown;
  readonly jobs?: Readonly<Record<string, Job>>;
}

async function load(file: string): Promise<{ text: string; doc: Doc }> {
  const text = await Bun.file(file).text();
  return { text, doc: Bun.YAML.parse(text) as Doc };
}

describe("notify.yml", () => {
  test("watches the ci workflow by its exact name, on completion only", async () => {
    const ci = await load(".github/workflows/ci.yml");
    const notify = await load(".github/workflows/notify.yml");
    expect(ci.doc.name).toBe("sportsdesk-ops-ci");
    expect(Object.keys(notify.doc.on ?? {})).toEqual(["workflow_run"]);
    expect(notify.doc.on?.["workflow_run"]).toEqual({
      workflows: [ci.doc.name],
      types: ["completed"],
    });
  });

  test("only a failed run pages, with least privilege and the ci-notify environment", async () => {
    const { doc } = await load(".github/workflows/notify.yml");
    expect(Object.keys(doc.jobs ?? {})).toEqual(["notify"]);
    const job = doc.jobs?.["notify"];
    expect(job?.if).toBe("github.event.workflow_run.conclusion == 'failure'");
    expect(job?.environment).toBe("ci-notify");
    expect(job?.permissions).toEqual({ contents: "read", actions: "read" });
    expect(doc.permissions).toEqual({ contents: "read" });
  });

  test("checks out the default branch only and never the watched run's code", async () => {
    const { doc, text } = await load(".github/workflows/notify.yml");
    const steps = doc.jobs?.["notify"]?.steps ?? [];
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout).toBeDefined();
    expect(checkout?.with?.["ref"]).toBeUndefined();
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(checkout?.with?.["repository"]).toBeUndefined();
    expect(text).not.toContain("workflow_run.head_sha");
    expect(text).not.toContain("pull_request_target");
    const runs = steps.map((step) => step.run ?? "").join("\n");
    expect(runs).not.toMatch(/bun (install|ci)/);
  });

  test("the Telegram secrets reach exactly one step, as env, with no echo", async () => {
    const { doc } = await load(".github/workflows/notify.yml");
    const steps = doc.jobs?.["notify"]?.steps ?? [];
    const withSecrets = steps.filter((s) =>
      JSON.stringify(s).includes("secrets."),
    );
    expect(withSecrets).toHaveLength(1);
    const [step] = withSecrets;
    expect(Object.keys(step?.env ?? {})).toEqual(
      expect.arrayContaining([
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_CHAT_ID",
        "GH_TOKEN",
        "WATCHED_RUN_ID",
        "WATCHED_RUN_URL",
        "WATCHED_EVENT",
        "WATCHED_BRANCH",
        "WATCHED_ACTOR",
        "PR_NUMBER",
        "IS_FORK",
      ]),
    );
    expect(step?.run).toBe(
      "bun run --no-env-file scripts/ci/notify_failure.ts",
    );
    expect(step?.run).not.toContain("${{");
    expect(step?.run).not.toMatch(/\b(echo|printf|cat)\b/);
    // The GitHub token is the job token only; no PAT or other secret rides along.
    expect(step?.env?.["GH_TOKEN"]).toBe("${{ github.token }}");
  });

  test("watched-run context is passed as env, never interpolated into a script body", async () => {
    const { doc } = await load(".github/workflows/notify.yml");
    for (const step of doc.jobs?.["notify"]?.steps ?? []) {
      expect(step.run ?? "").not.toContain("github.event");
    }
  });
});

describe("ci.yml and the other secret users", () => {
  test("ci.yml no longer has an in-workflow notify job or a secrets-bearing PR job", async () => {
    const { doc, text } = await load(".github/workflows/ci.yml");
    expect(doc.jobs?.["notify"]).toBeUndefined();
    for (const [name, job] of Object.entries(doc.jobs ?? {})) {
      if (name === "telegram-health") continue;
      expect(
        JSON.stringify(job),
        `${name} must not read secrets`,
      ).not.toContain("secrets.");
    }
    expect(text).not.toContain("notify_failure.ts\n        env");
  });

  test("notify-script-tests runs the notifier tests on the PR head with no secrets", async () => {
    const { doc } = await load(".github/workflows/ci.yml");
    const job = doc.jobs?.["notify-script-tests"];
    expect(job).toBeDefined();
    expect(job?.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(job)).not.toContain("secrets.");
    const checkout = (job?.steps ?? []).find((s) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with?.["ref"]).toBeUndefined();
    const runs = (job?.steps ?? []).map((s) => s.run ?? "").join("\n");
    expect(runs).toContain("tests/ci_notify_failure.test.ts");
    expect(runs).toContain("tests/ci_notify_watched_run.test.ts");
    expect(runs).toContain("tests/notify_workflow_contract.test.ts");
  });

  test("every job that reads Telegram or R2 secrets is in the ci-notify environment", async () => {
    const holders: string[] = [];
    for (const file of new Glob(".github/workflows/*.yml").scanSync({
      onlyFiles: true,
    })) {
      const { doc } = await load(file);
      for (const [name, job] of Object.entries(doc.jobs ?? {})) {
        const text = JSON.stringify(job);
        if (/secrets\.(TELEGRAM_|R2_)/.test(text)) {
          holders.push(`${file}#${name}`);
          expect(job.environment, `${file}#${name}`).toBe("ci-notify");
        }
      }
    }
    expect(holders.sort()).toEqual([
      ".github/workflows/ci.yml#telegram-health",
      ".github/workflows/notify.yml#notify",
      ".github/workflows/r2-staleness-alert.yml#check-r2-freshness",
    ]);
  });
});
