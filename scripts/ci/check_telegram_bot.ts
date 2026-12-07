#!/usr/bin/env bun
/**
 * @file scripts/ci/check_telegram_bot.ts
 * @description Cheap daily Telegram `getMe` liveness check for CI.
 *
 * Calls `GET /getMe` without sending any chat message and without ever logging secret values.
 * On missing secrets or non-2xx responses, writes a GitHub Step Summary and emits an `::error`
 * annotation naming the secret (`TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`).
 *
 * Deliberately dependency-free (no external packages) so it runs in seconds without `bun ci`.
 */

import { appendFile } from "node:fs/promises";

export type GetMeCheckResult =
  | {
      readonly ok: true;
      readonly botId: number | null;
      readonly username: string | null;
    }
  | { readonly ok: false; readonly detail: string; readonly status?: number };

export async function checkTelegramGetMe(options: {
  readonly botToken: string;
  readonly fetchFn?: typeof fetch;
}): Promise<GetMeCheckResult> {
  const fetcher = options.fetchFn ?? fetch;
  const endpoint = `https://api.telegram.org/bot${options.botToken}/getMe`;

  let res: Response;
  try {
    res = await fetcher(endpoint, { method: "GET" });
  } catch (err) {
    return {
      ok: false,
      detail: `network error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let body: {
    ok?: boolean;
    description?: string;
    result?: { id?: number; username?: string };
  } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // ignore: non-JSON response still reports HTTP status
  }

  if (res.ok && body.ok === true) {
    return {
      ok: true,
      botId: typeof body.result?.id === "number" ? body.result.id : null,
      username:
        typeof body.result?.username === "string" ? body.result.username : null,
    };
  }

  const desc = body.description ? ` (${body.description})` : "";
  return {
    ok: false,
    status: res.status,
    detail: `HTTP ${res.status}${desc}`,
  };
}

function isUnauthorized401(detail: string, status?: number): boolean {
  return status === 401 || /\b401\b/.test(detail);
}

export function formatGetMeAnnotation(detail: string, status?: number): string {
  if (isUnauthorized401(detail, status)) {
    return `::error::TELEGRAM_BOT_TOKEN rejected (401) (${detail}) — rotate or verify repository secret TELEGRAM_BOT_TOKEN (value not printed). Refs #672`;
  }
  return `::error::telegram-health getMe check failed (${detail}) — verify repository secret TELEGRAM_BOT_TOKEN (value not printed).`;
}

export function formatGetMeSummary(result: GetMeCheckResult): string {
  if (result.ok) {
    const label = result.username
      ? `@${result.username}`
      : `id=${result.botId ?? "unknown"}`;
    return `## Telegram bot health\n\n- Status: OK (\`getMe\` 200, bot \`${label}\`)\n`;
  }
  const statusLine = isUnauthorized401(result.detail, result.status)
    ? `- Status: TELEGRAM_BOT_TOKEN rejected (401) (\`${result.detail}\`)`
    : `- Status: FAILED (\`${result.detail}\`)`;
  return [
    "## Telegram bot health",
    "",
    statusLine,
    "- Action: verify repository secret `TELEGRAM_BOT_TOKEN` (and `TELEGRAM_CHAT_ID` for delivery); values are never printed.",
    "",
  ].join("\n");
}

async function appendSummary(
  markdown: string,
  summaryPath: string | undefined = Bun.env.GITHUB_STEP_SUMMARY,
): Promise<void> {
  if (!summaryPath) return;
  try {
    await appendFile(summaryPath, markdown);
  } catch (err) {
    console.warn(
      "[check_telegram_bot] failed to write GITHUB_STEP_SUMMARY:",
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function main(): Promise<number> {
  const token = Bun.env.TELEGRAM_BOT_TOKEN ?? "";
  const chatId = Bun.env.TELEGRAM_CHAT_ID ?? "";
  const missing: string[] = [];
  if (token === "") missing.push("TELEGRAM_BOT_TOKEN");
  if (chatId === "") missing.push("TELEGRAM_CHAT_ID");
  if (missing.length > 0) {
    const detail = `missing ${missing.join(" and ")}`;
    await appendSummary(formatGetMeSummary({ ok: false, detail }));
    console.log(formatGetMeAnnotation(detail));
    return 1;
  }

  const result = await checkTelegramGetMe({ botToken: token });
  await appendSummary(formatGetMeSummary(result));
  if (!result.ok) {
    console.log(formatGetMeAnnotation(result.detail, result.status));
    return 1;
  }
  console.log(
    `telegram-health: OK (bot=${result.username ? `@${result.username}` : (result.botId ?? "unknown")})`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
