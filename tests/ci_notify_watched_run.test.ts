/**
 * @file tests/ci_notify_watched_run.test.ts
 * @description The `workflow_run` input path of scripts/ci/notify_failure.ts: identity from
 * `WATCHED_*`, failed jobs from the Actions jobs API, draft lookup, fork skip, token scrubbing,
 * and an end-to-end dry run against a local fake API. Fake values only; no real network or token.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import {
  contextFromEnv,
  decideCredentials,
  fetchFailedJobs,
  isWatchedRun,
  lookupIsDraft,
  parseJobsPage,
  postMessage,
  scrubSecret,
} from "../scripts/ci/notify_failure.ts";

const FAKE_BOT_TOKEN = "123456:FAKE-bot-token-for-tests";
const FAKE_GH_TOKEN = "ghs_FAKEgithubtoken0000000000000000";

const watchedEnv = {
  GITHUB_REPOSITORY: "o/r",
  GITHUB_SERVER_URL: "https://github.com",
  WATCHED_RUN_ID: "4242",
  WATCHED_RUN_URL: "https://github.com/o/r/actions/runs/4242",
  WATCHED_WORKFLOW: "sportsdesk-ops-ci",
  WATCHED_EVENT: "pull_request",
  WATCHED_BRANCH: "feature/x",
  WATCHED_ACTOR: "someone",
  PR_NUMBER: "77",
  IS_FORK: "false",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("watched run context", () => {
  test("is chosen by WATCHED_RUN_ID and reads identity from WATCHED_*", () => {
    expect(isWatchedRun(watchedEnv)).toBe(true);
    expect(isWatchedRun({})).toBe(false);
    expect(isWatchedRun({ WATCHED_RUN_ID: "  " })).toBe(false);
    expect(contextFromEnv(watchedEnv)).toEqual({
      repo: "o/r",
      workflow: "sportsdesk-ops-ci",
      runUrl: "https://github.com/o/r/actions/runs/4242",
      event: "pull_request",
      refName: "feature/x",
      prNumber: "77",
      actor: "someone",
      failedJobs: [],
    });
  });

  test("ignores the notifier's own GITHUB_* run identity and NEEDS_JSON", () => {
    const built = contextFromEnv({
      ...watchedEnv,
      GITHUB_RUN_ID: "1",
      GITHUB_WORKFLOW: "notify",
      GITHUB_EVENT_NAME: "workflow_run",
      GITHUB_ACTOR: "github-actions",
      NEEDS_JSON: JSON.stringify({ x: { result: "failure" } }),
    });
    expect(built.workflow).toBe("sportsdesk-ops-ci");
    expect(built.event).toBe("pull_request");
    expect(built.actor).toBe("someone");
    expect(built.failedJobs).toEqual([]);
  });

  test("builds the run URL when WATCHED_RUN_URL is absent and treats an empty PR number as none", () => {
    const { WATCHED_RUN_URL: _omit, ...rest } = watchedEnv;
    const built = contextFromEnv({ ...rest, PR_NUMBER: "" });
    expect(built.runUrl).toBe("https://github.com/o/r/actions/runs/4242");
    expect(built.prNumber).toBeNull();
  });

  test("the old NEEDS_JSON path still works without WATCHED_RUN_ID", () => {
    const built = contextFromEnv({
      GITHUB_REPOSITORY: "o/r",
      NEEDS_JSON: JSON.stringify({ verify: { result: "failure" } }),
    });
    expect(built.failedJobs).toEqual(["verify"]);
  });
});

describe("parseJobsPage", () => {
  test("keeps only failed job names", () => {
    expect(
      parseJobsPage({
        jobs: [
          { name: "verify-changed", conclusion: "failure" },
          { name: "lint-native", conclusion: "success" },
          { name: "verify", conclusion: "skipped" },
          { name: "code-mode", conclusion: "cancelled" },
          { name: "market-index", conclusion: null },
        ],
      }),
    ).toEqual(["verify-changed"]);
  });

  test("returns empty for any other shape", () => {
    expect(parseJobsPage(null)).toEqual([]);
    expect(parseJobsPage({})).toEqual([]);
    expect(parseJobsPage({ jobs: "no" })).toEqual([]);
    expect(
      parseJobsPage({ jobs: [null, 3, { name: 1, conclusion: "failure" }] }),
    ).toEqual([]);
  });
});

describe("fetchFailedJobs", () => {
  test("requests the watched run with a bearer token and sorts and dedupes the failures", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
      });
      return jsonResponse({
        total_count: 3,
        jobs: [
          { name: "verify-changed", conclusion: "failure" },
          { name: "code-mode", conclusion: "failure" },
          { name: "verify-changed", conclusion: "failure" },
        ],
      });
    }) as unknown as typeof fetch;
    const failed = await fetchFailedJobs({
      repo: "o/r",
      runId: "4242",
      token: FAKE_GH_TOKEN,
      apiUrl: "https://api.example.test/",
      fetchFn,
    });
    expect(failed).toEqual(["code-mode", "verify-changed"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(
      "https://api.example.test/repos/o/r/actions/runs/4242/jobs?per_page=100&page=1",
    );
    expect(seen[0]?.auth).toBe(`Bearer ${FAKE_GH_TOKEN}`);
  });

  test("follows pagination until total_count is covered", async () => {
    const pages = [
      jsonResponse({
        total_count: 101,
        jobs: Array.from({ length: 100 }, (_, i) => ({
          name: `job-${String(i).padStart(3, "0")}`,
          conclusion: "success",
        })),
      }),
      jsonResponse({
        total_count: 101,
        jobs: [{ name: "last", conclusion: "failure" }],
      }),
    ];
    let call = 0;
    const fetchFn = (async () => pages[call++]) as unknown as typeof fetch;
    expect(
      await fetchFailedJobs({
        repo: "o/r",
        runId: "1",
        token: FAKE_GH_TOKEN,
        fetchFn,
      }),
    ).toEqual(["last"]);
    expect(call).toBe(2);
  });

  test("an API error or a thrown fetch yields an empty list and never leaks the token", async () => {
    const httpError = (async () =>
      jsonResponse({ message: "nope" }, 403)) as unknown as typeof fetch;
    expect(
      await fetchFailedJobs({
        repo: "o/r",
        runId: "1",
        token: FAKE_GH_TOKEN,
        fetchFn: httpError,
      }),
    ).toEqual([]);

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
    try {
      const thrown = (async () => {
        throw new Error(`connect failed for ${FAKE_GH_TOKEN}`);
      }) as unknown as typeof fetch;
      expect(
        await fetchFailedJobs({
          repo: "o/r",
          runId: "1",
          token: FAKE_GH_TOKEN,
          fetchFn: thrown,
        }),
      ).toEqual([]);
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings.join("\n")).not.toContain(FAKE_GH_TOKEN);
    expect(warnings.join("\n")).toContain("***");
  });
});

describe("lookupIsDraft", () => {
  const lookup = { repo: "o/r", prNumber: "77", token: FAKE_GH_TOKEN };

  test("reads the draft flag", async () => {
    const yes = (async () =>
      jsonResponse({ draft: true })) as unknown as typeof fetch;
    const no = (async () =>
      jsonResponse({ draft: false })) as unknown as typeof fetch;
    expect(await lookupIsDraft({ ...lookup, fetchFn: yes })).toBe(true);
    expect(await lookupIsDraft({ ...lookup, fetchFn: no })).toBe(false);
  });

  test("an unknown answer counts as not a draft, so the failure still pages", async () => {
    const down = (async () => jsonResponse({}, 502)) as unknown as typeof fetch;
    const boom = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await lookupIsDraft({ ...lookup, fetchFn: down })).toBe(false);
    expect(await lookupIsDraft({ ...lookup, fetchFn: boom })).toBe(false);
  });
});

describe("fork and secret handling for workflow_run", () => {
  const base = {
    hasToken: true,
    hasChatId: true,
    isFork: false,
    isDraft: false,
  };

  test("a fork PR is skipped even though workflow_run holds the secrets", () => {
    expect(decideCredentials({ ...base, isFork: true }).kind).toBe("skip");
  });

  test("a draft still outranks everything", () => {
    const decision = decideCredentials({
      ...base,
      isFork: true,
      isDraft: true,
    });
    expect(decision.kind).toBe("skip");
    if (decision.kind === "skip") expect(decision.reason).toContain("draft");
  });

  test("scrubSecret removes every occurrence and ignores trivially short secrets", () => {
    expect(
      scrubSecret(`a ${FAKE_BOT_TOKEN} b ${FAKE_BOT_TOKEN}`, FAKE_BOT_TOKEN),
    ).toBe("a *** b ***");
    expect(scrubSecret("abc", "")).toBe("abc");
    expect(scrubSecret("abc", "ab")).toBe("abc");
  });

  test("a network error detail from postMessage never contains the bot token", async () => {
    const fetchFn = (async (url: string) => {
      throw new Error(`getaddrinfo failed for ${url}`);
    }) as unknown as typeof fetch;
    const result = await postMessage("hi", {
      botToken: FAKE_BOT_TOKEN,
      chatId: "1",
      fetchFn,
      sleepFn: async () => {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.detail).not.toContain(FAKE_BOT_TOKEN);
      expect(result.detail).toContain("***");
    }
  });
});

describe("scripts/ci/notify_failure.ts --dry-run for a watched run", () => {
  const requests: string[] = [];
  let server: ReturnType<typeof Bun.serve>;
  let draft = false;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const { pathname } = new URL(req.url);
        requests.push(`${req.method} ${pathname}`);
        if (req.headers.get("authorization") !== `Bearer ${FAKE_GH_TOKEN}`) {
          return jsonResponse({ message: "bad credentials" }, 401);
        }
        if (pathname === "/repos/o/r/actions/runs/4242/jobs") {
          return jsonResponse({
            total_count: 2,
            jobs: [
              { name: "verify-changed", conclusion: "failure" },
              { name: "lint-native", conclusion: "success" },
            ],
          });
        }
        if (pathname === "/repos/o/r/pulls/77") {
          return jsonResponse({ draft });
        }
        return jsonResponse({ message: "not found" }, 404);
      },
    });
  });

  afterAll(() => {
    void server.stop(true);
  });

  async function dryRun(extra: Record<string, string>): Promise<string> {
    const proc = Bun.spawn(
      [
        process.execPath,
        "run",
        "--no-env-file",
        "scripts/ci/notify_failure.ts",
        "--dry-run",
      ],
      {
        cwd: resolve(import.meta.dir, ".."),
        env: {
          PATH: process.env.PATH ?? "",
          ...watchedEnv,
          GH_TOKEN: FAKE_GH_TOKEN,
          GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
          TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN,
          TELEGRAM_CHAT_ID: "1",
          ...extra,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    await proc.exited;
    return out;
  }

  test("lists the failed jobs from the API and never prints a token", async () => {
    draft = false;
    const out = await dryRun({});
    expect(out).toContain("credentials: send");
    expect(out).toContain("<code>verify-changed</code>");
    expect(out).not.toContain("lint-native");
    expect(out).toContain("PR #77");
    expect(out).toContain("https://github.com/o/r/actions/runs/4242");
    expect(out).not.toContain(FAKE_BOT_TOKEN);
    expect(out).not.toContain(FAKE_GH_TOKEN);
    expect(requests).toContain("GET /repos/o/r/actions/runs/4242/jobs");
  });

  test("a draft PR is skipped", async () => {
    draft = true;
    const out = await dryRun({});
    expect(out).toContain("credentials: skip");
    expect(out).toContain("draft");
  });

  test("a fork PR is skipped without any draft lookup", async () => {
    draft = false;
    requests.length = 0;
    const out = await dryRun({ IS_FORK: "true" });
    expect(out).toContain("credentials: skip");
    expect(requests).not.toContain("GET /repos/o/r/pulls/77");
  });

  test("an unreachable API still reports the failure with 'unknown' jobs", async () => {
    const out = await dryRun({ GITHUB_API_URL: "http://127.0.0.1:1" });
    expect(out).toContain("credentials: send");
    expect(out).toContain("<b>Failed:</b> unknown");
  });
});
