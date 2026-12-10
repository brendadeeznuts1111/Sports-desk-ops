/**
 * @file scripts/ci/notify_failure.ts
 * @description Pages the desk Telegram chat when a CI run fails (issue #248).
 *
 * The repo has one collaborator and zero watchers, so a red check reaches nobody until someone
 * opens the PR. This posts the failure to the same chat `r2-staleness-alert.yml` already uses.
 *
 * Deliberately dependency-free — no imports, `fetch` only. The moments this matters most are the
 * ones where `bun ci` fails (a broken lockfile, a bad pin, a removed
 * dependency), and a notifier that needs `node_modules` cannot report the failure that removed
 * them. `lib/telegram.ts` exists but is coupled to wager alert rendering; sharing it would pull in
 * the wager shapes and still need an install step.
 *
 * Credential policy: fork pull requests never receive repository secrets, so a missing secret
 * there is expected — it is skipped with a notice so fork PRs do not fail on something they
 * cannot fix. Anywhere else a missing secret is a misconfiguration and FAILS the job, because a
 * notifier that silently cannot notify is the bug this file exists to fix.
 *
 * Delivery is retried on 429 (honouring `retry_after`) and on 5xx; 4xx other than 429 is not
 * retried, because a bad token or chat id does not become correct on the second attempt.
 *
 * Two input modes, chosen by the environment:
 *  - `WATCHED_RUN_ID` set (`.github/workflows/notify.yml`, a `workflow_run` job): the failed run is
 *    another workflow run. Its identity comes from `WATCHED_*` and `PR_NUMBER`/`IS_FORK`, and the
 *    failed jobs are listed through the Actions jobs API with `GH_TOKEN`.
 *  - otherwise: the original in-workflow mode, where `NEEDS_JSON` carries `toJSON(needs)`.
 */

import { appendFile } from "node:fs/promises";

export const TELEGRAM_TEXT_LIMIT = 4096;
export const MAX_LISTED_JOBS = 6;
const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 750;

export interface RunContext {
  readonly repo: string;
  readonly workflow: string;
  readonly runUrl: string;
  readonly event: string;
  readonly refName: string;
  readonly prNumber: string | null;
  readonly actor: string;
  readonly failedJobs: readonly string[];
}

export type CredentialDecision =
  | { readonly kind: "send" }
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "misconfigured"; readonly reason: string };

export type DeliveryResult =
  | { readonly ok: true; readonly messageId: number | null }
  | { readonly ok: false; readonly detail: string; readonly status?: number };

/* ------------------------------- parsing -------------------------------- */

/** Reads `result` off one `needs` entry without casting through `any`. */
function readJobResult(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("result" in value)) return null;
  const result: unknown = value.result;
  return typeof result === "string" ? result : null;
}

/**
 * Extracts the failed job names from `toJSON(needs)`.
 *
 * Anything unparseable yields an empty list rather than throwing: a malformed needs payload must
 * not turn a reportable failure into a crash the reporter cannot explain.
 */
export function parseNeeds(raw: string): readonly string[] {
  if (raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn(
      "[notify_failure] failed to parse failed-jobs JSON payload:",
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];

  const failed: string[] = [];
  for (const [job, value] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    if (readJobResult(value) === "failure") failed.push(job);
  }
  return failed.sort();
}

/* ------------------------------ rendering -------------------------------- */

/** Builds the Telegram HTML body. Pure, so the wording is testable without a network. */
export function renderFailureMessage(ctx: RunContext): string {
  const esc = (value: string): string => Bun.escapeHTML(value);

  const listed = ctx.failedJobs.slice(0, MAX_LISTED_JOBS);
  const overflow = ctx.failedJobs.length - listed.length;
  const failed =
    listed.length === 0
      ? "unknown"
      : listed.map((job) => `<code>${esc(job)}</code>`).join(", ") +
        (overflow > 0 ? ` and ${overflow} more` : "");

  const ref =
    ctx.prNumber === null
      ? ctx.refName
      : `${ctx.refName} · PR #${ctx.prNumber}`;

  const lines = [
    `<b>CI failed</b> — ${esc(ctx.repo)}`,
    `<b>Workflow:</b> <code>${esc(ctx.workflow)}</code>`,
    `<b>Failed:</b> ${failed}`,
    `<b>Ref:</b> <code>${esc(ref)}</code> (${esc(ctx.event)})`,
    `<a href="${esc(ctx.runUrl)}">Open the failed run</a> · by ${esc(ctx.actor)}`,
  ];

  const text = lines.join("\n");
  // Backstop only: the job list is already capped, so this should not truncate mid-entity.
  return text.length <= TELEGRAM_TEXT_LIMIT
    ? text
    : `${text.slice(0, TELEGRAM_TEXT_LIMIT - 1)}…`;
}

/* ----------------------------- credentials ------------------------------- */

export function decideCredentials(input: {
  readonly hasToken: boolean;
  readonly hasChatId: boolean;
  readonly isFork: boolean;
  readonly isDraft: boolean;
}): CredentialDecision {
  // A draft PR is the author telling GitHub "not ready for review or action". Paging on it
  // contradicts the state they deliberately recorded, so this short-circuits every other
  // consideration — a draft is not a failure that needs attention, it is work in progress.
  if (input.isDraft) {
    return {
      kind: "skip",
      reason: "draft pull request: not ready for review or action",
    };
  }

  // A fork PR never pages. In the old in-workflow mode it simply had no secrets; the
  // `workflow_run` notifier runs in the base repository WITH secrets, so the rule is explicit here.
  if (input.isFork) {
    return {
      kind: "skip",
      reason:
        "fork pull request: not paged, and never given repository secrets",
    };
  }

  if (input.hasToken && input.hasChatId) return { kind: "send" };

  const missing: string[] = [];
  if (!input.hasToken) missing.push("TELEGRAM_BOT_TOKEN");
  if (!input.hasChatId) missing.push("TELEGRAM_CHAT_ID");
  return { kind: "misconfigured", reason: `missing ${missing.join(" and ")}` };
}

/* ------------------------------- delivery -------------------------------- */

const sleep = (ms: number): Promise<void> => Bun.sleep(ms);

/** Reads `retry_after` from a 429 body when Telegram sends one. */
async function retryAfterMs(res: Response): Promise<number | null> {
  try {
    const body: unknown = await res.json();
    if (typeof body !== "object" || body === null || !("parameters" in body))
      return null;
    const params: unknown = body.parameters;
    if (
      typeof params !== "object" ||
      params === null ||
      !("retry_after" in params)
    )
      return null;
    const retryAfter: unknown = params.retry_after;
    if (typeof retryAfter !== "number" || !Number.isFinite(retryAfter))
      return null;
    return Math.min(60_000, Math.max(0, retryAfter * 1000));
  } catch {
    // ignore: non-JSON Telegram retry response has no retry_after field
    return null;
  }
}

/** Replace every occurrence of `secret` so an error detail can never carry the bot token. */
export function scrubSecret(text: string, secret: string): string {
  return secret.length >= 4 ? text.split(secret).join("***") : text;
}

export interface PostOptions {
  readonly botToken: string;
  readonly chatId: string;
  readonly fetchFn?: typeof fetch;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

/** POSTs one message, retrying 429/5xx. Returns a value rather than throwing. */
export async function postMessage(
  text: string,
  opts: PostOptions,
): Promise<DeliveryResult> {
  const fetcher = opts.fetchFn ?? fetch;
  const pause = opts.sleepFn ?? sleep;
  const endpoint = `https://api.telegram.org/bot${opts.botToken}/sendMessage`;

  let detail = "no attempt made";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    let res: Response;
    try {
      res = await fetcher(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: opts.chatId,
          text,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        }),
      });
    } catch (error) {
      detail = scrubSecret(
        `network error: ${error instanceof Error ? error.message : String(error)}`,
        opts.botToken,
      );
      if (attempt < MAX_ATTEMPTS) await pause(RETRY_BASE_MS * attempt);
      continue;
    }

    if (res.ok) {
      try {
        const body: unknown = await res.json();
        if (typeof body === "object" && body !== null && "result" in body) {
          const result: unknown = body.result;
          if (
            typeof result === "object" &&
            result !== null &&
            "message_id" in result
          ) {
            const id: unknown = result.message_id;
            return { ok: true, messageId: typeof id === "number" ? id : null };
          }
        }
        return { ok: true, messageId: null };
      } catch {
        // ignore: HTTP 2xx Telegram response with non-JSON body still succeeded without message_id
        return { ok: true, messageId: null };
      }
    }

    detail = `HTTP ${res.status}`;
    if (res.status === 429) {
      const wait = (await retryAfterMs(res)) ?? RETRY_BASE_MS * attempt * 2;
      if (attempt < MAX_ATTEMPTS) await pause(wait);
      continue;
    }
    if (res.status >= 500) {
      if (attempt < MAX_ATTEMPTS) await pause(RETRY_BASE_MS * attempt);
      continue;
    }
    // 4xx other than 429 cannot be fixed by retrying.
    return { ok: false, detail, status: res.status };
  }

  return { ok: false, detail: `${detail} after ${MAX_ATTEMPTS} attempts` };
}

function isUnauthorized401(detail: string, status?: number): boolean {
  return status === 401 || /\b401\b/.test(detail);
}

export function formatFailureAnnotation(
  detail: string,
  status?: number,
): string {
  if (isUnauthorized401(detail, status)) {
    return `::error::TELEGRAM_BOT_TOKEN rejected (401) (${detail}) — rotate or verify repository secret TELEGRAM_BOT_TOKEN (value not printed). Refs #672`;
  }
  return `::error::notify_failure Telegram send failed (${detail}) — verify repository secrets TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID (values not printed).`;
}

export function formatFailureSummary(
  ctx: RunContext,
  detail: string,
  status?: number,
): string {
  const ref =
    ctx.prNumber === null
      ? ctx.refName
      : `${ctx.refName} (PR #${ctx.prNumber})`;
  const jobs =
    ctx.failedJobs.length === 0 ? "unknown" : ctx.failedJobs.join(", ");
  const headline = isUnauthorized401(detail, status)
    ? `TELEGRAM_BOT_TOKEN rejected (401) (\`${detail}\`). Rotate or verify repository secret \`TELEGRAM_BOT_TOKEN\` (values are never logged; Refs #672).`
    : `Telegram delivery failed (\`${detail}\`). Verify repository secrets \`TELEGRAM_BOT_TOKEN\` and \`TELEGRAM_CHAT_ID\` (values are never logged).`;
  return [
    "## Telegram notification fallback",
    "",
    headline,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Repository | \`${ctx.repo}\` |`,
    `| Workflow | \`${ctx.workflow}\` |`,
    `| Ref | \`${ref}\` (${ctx.event}) |`,
    `| Failed jobs | \`${jobs}\` |`,
    `| Actor | \`${ctx.actor}\` |`,
    `| Run | ${ctx.runUrl} |`,
    "",
  ].join("\n");
}

export async function writeStepSummary(
  markdown: string,
  summaryPath: string | undefined = Bun.env.GITHUB_STEP_SUMMARY,
): Promise<boolean> {
  if (!summaryPath) return false;
  try {
    await appendFile(summaryPath, markdown);
    return true;
  } catch (err) {
    console.warn(
      "[notify_failure] failed to write GITHUB_STEP_SUMMARY:",
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/* ------------------------- watched run (workflow_run) --------------------- */

/** True when the notifier was started for another workflow run (`workflow_run`). */
export function isWatchedRun(env: Record<string, string | undefined>): boolean {
  return (env.WATCHED_RUN_ID ?? "").trim() !== "";
}

/**
 * Names of the jobs that concluded `failure` in one `GET .../actions/runs/{id}/jobs` page.
 * Anything that is not the documented shape yields an empty list.
 */
export function parseJobsPage(body: unknown): readonly string[] {
  if (typeof body !== "object" || body === null || !("jobs" in body)) return [];
  const jobs: unknown = body.jobs;
  if (!Array.isArray(jobs)) return [];
  const failed: string[] = [];
  for (const job of jobs as unknown[]) {
    if (typeof job !== "object" || job === null) continue;
    if (!("name" in job) || !("conclusion" in job)) continue;
    if (job.conclusion === "failure" && typeof job.name === "string") {
      failed.push(job.name);
    }
  }
  return failed;
}

export interface JobsLookup {
  readonly repo: string;
  readonly runId: string;
  readonly token: string;
  readonly apiUrl?: string | undefined;
  readonly fetchFn?: typeof fetch;
}

const JOBS_PER_PAGE = 100;
const MAX_JOB_PAGES = 5;

/**
 * Lists the failed jobs of a run through the Actions API. Never throws and never prints the
 * token: a lookup failure returns an empty list, and the caller reports "unknown" instead of
 * dropping a page the run's `failure` conclusion already justified.
 */
export async function fetchFailedJobs(
  lookup: JobsLookup,
): Promise<readonly string[]> {
  const fetcher = lookup.fetchFn ?? fetch;
  const api = (lookup.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const failed: string[] = [];
  try {
    for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
      const url = `${api}/repos/${lookup.repo}/actions/runs/${encodeURIComponent(lookup.runId)}/jobs?per_page=${JOBS_PER_PAGE}&page=${page}`;
      const res = await fetcher(url, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${lookup.token}`,
          "x-github-api-version": "2022-11-28",
        },
      });
      if (!res.ok) {
        console.warn(`[notify_failure] jobs API answered HTTP ${res.status}`);
        break;
      }
      const body: unknown = await res.json();
      failed.push(...parseJobsPage(body));
      const total =
        typeof body === "object" && body !== null && "total_count" in body
          ? Number(body.total_count)
          : 0;
      if (!Number.isFinite(total) || page * JOBS_PER_PAGE >= total) break;
    }
  } catch (err) {
    console.warn(
      "[notify_failure] jobs API lookup failed:",
      scrubSecret(
        err instanceof Error ? err.message : String(err),
        lookup.token,
      ),
    );
  }
  return [...new Set(failed)].sort();
}

/**
 * Whether the watched PR is a draft, from `GET /repos/{repo}/pulls/{n}`. The `workflow_run`
 * payload does not carry the draft flag. Unknown (no PR, API error) is "not a draft": the run did
 * fail, and a missed page costs more than an extra one.
 */
export async function lookupIsDraft(lookup: {
  readonly repo: string;
  readonly prNumber: string;
  readonly token: string;
  readonly apiUrl?: string | undefined;
  readonly fetchFn?: typeof fetch;
}): Promise<boolean> {
  const fetcher = lookup.fetchFn ?? fetch;
  const api = (lookup.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  try {
    const res = await fetcher(
      `${api}/repos/${lookup.repo}/pulls/${encodeURIComponent(lookup.prNumber)}`,
      {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${lookup.token}`,
          "x-github-api-version": "2022-11-28",
        },
      },
    );
    if (!res.ok) return false;
    const body: unknown = await res.json();
    return (
      typeof body === "object" &&
      body !== null &&
      "draft" in body &&
      body.draft === true
    );
  } catch {
    // ignore: an unreachable API leaves the draft flag unknown, which pages rather than hides
    return false;
  }
}

/* --------------------------------- main ---------------------------------- */

function runUrlFrom(env: Record<string, string | undefined>): string {
  const server = env.GITHUB_SERVER_URL ?? "https://github.com";
  const repo = env.GITHUB_REPOSITORY ?? "unknown/unknown";
  const runId = env.GITHUB_RUN_ID ?? "";
  return `${server}/${repo}/actions/runs/${runId}`;
}

export function contextFromEnv(
  env: Record<string, string | undefined>,
): RunContext {
  const prNumber = env.PR_NUMBER;
  if (isWatchedRun(env)) {
    // Failed jobs are filled in from the jobs API by `main`; this stays synchronous and pure.
    return {
      repo: env.GITHUB_REPOSITORY ?? "unknown/unknown",
      workflow: env.WATCHED_WORKFLOW || "unknown",
      runUrl:
        env.WATCHED_RUN_URL ||
        `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY ?? "unknown/unknown"}/actions/runs/${env.WATCHED_RUN_ID ?? ""}`,
      event: env.WATCHED_EVENT || "unknown",
      refName: env.WATCHED_BRANCH || "unknown",
      prNumber: prNumber !== undefined && prNumber !== "" ? prNumber : null,
      actor: env.WATCHED_ACTOR || "unknown",
      failedJobs: [],
    };
  }
  return {
    repo: env.GITHUB_REPOSITORY ?? "unknown/unknown",
    workflow: env.GITHUB_WORKFLOW ?? "unknown",
    runUrl: runUrlFrom(env),
    event: env.GITHUB_EVENT_NAME ?? "unknown",
    refName: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || "unknown",
    prNumber: prNumber !== undefined && prNumber !== "" ? prNumber : null,
    actor: env.GITHUB_ACTOR ?? "unknown",
    failedJobs: parseNeeds(env.NEEDS_JSON ?? ""),
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const dryRun = argv.includes("--dry-run");
  const watched = isWatchedRun(Bun.env);
  const baseCtx = contextFromEnv(Bun.env);
  const token = Bun.env.TELEGRAM_BOT_TOKEN ?? "";
  const chatId = Bun.env.TELEGRAM_CHAT_ID ?? "";
  const isFork = (Bun.env.IS_FORK ?? "").toLowerCase() === "true";
  let isDraft = (Bun.env.IS_DRAFT ?? "").toLowerCase() === "true";

  const ghToken = Bun.env.GH_TOKEN ?? "";
  const apiUrl = Bun.env.GITHUB_API_URL;
  let ctx = baseCtx;
  if (watched && ghToken !== "") {
    const failedJobs = await fetchFailedJobs({
      repo: baseCtx.repo,
      runId: Bun.env.WATCHED_RUN_ID ?? "",
      token: ghToken,
      apiUrl,
    });
    ctx = { ...baseCtx, failedJobs };
    if (baseCtx.prNumber !== null && !isFork) {
      isDraft ||= await lookupIsDraft({
        repo: baseCtx.repo,
        prNumber: baseCtx.prNumber,
        token: ghToken,
        apiUrl,
      });
    }
  }

  // The watched run already concluded `failure` (notify.yml gates on it), so an empty job list there
  // means the lookup failed, not that nothing failed: page with "unknown" rather than stay silent.
  if (!watched && ctx.failedJobs.length === 0) {
    console.log(
      "notify_failure: no failed jobs in the needs payload; nothing to report",
    );
    return 0;
  }

  const decision = decideCredentials({
    hasToken: token !== "",
    hasChatId: chatId !== "",
    isFork,
    isDraft,
  });

  // A dry run never sends, so it is not gated on credentials — the point is to inspect the
  // message. It still reports the credential state, so a broken config is visible when previewing.
  if (dryRun) {
    console.log(`notify_failure: dry run — credentials: ${decision.kind}`);
    if (decision.kind !== "send")
      console.log(`notify_failure: ${decision.reason}`);
    console.log(renderFailureMessage(ctx));
    return 0;
  }

  if (decision.kind === "skip") {
    console.log(`::notice::notify_failure skipped — ${decision.reason}`);
    return 0;
  }
  if (decision.kind === "misconfigured") {
    await writeStepSummary(formatFailureSummary(ctx, decision.reason));
    console.log(`::error::notify_failure cannot run — ${decision.reason}`);
    return 1;
  }

  const text = renderFailureMessage(ctx);

  const result = await postMessage(text, { botToken: token, chatId });
  if (!result.ok) {
    await writeStepSummary(
      formatFailureSummary(ctx, result.detail, result.status),
    );
    console.log(formatFailureAnnotation(result.detail, result.status));
    return 1;
  }
  console.log(
    `notify_failure: delivered (message_id=${result.messageId ?? "unknown"}) for ${ctx.failedJobs.join(", ")}`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
