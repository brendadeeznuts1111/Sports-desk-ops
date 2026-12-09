import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { sendTelegram as sendF402Telegram } from "../scripts/f402_session_watch.ts";
import { sendTelegram as sendR2Telegram } from "../scripts/r2_staleness_alerter.ts";
import { DEFAULT_TELEGRAM_TIMEOUT_MS } from "../lib/threshold_alert_engine.ts";

/**
 * Both watchdogs page Telegram from a scheduled runner. A hung Bot API connection used to stall
 * them with no deadline; the POST now carries `AbortSignal.timeout(DEFAULT_TELEGRAM_TIMEOUT_MS)`,
 * the same value `createTelegramThresholdSender` uses. Bun's fetch errors carry the full request
 * URL (bot token included) in `.path`, so a failure must report only the message.
 */

const TOKEN = "123456:SECRET-TOKEN-VALUE";
const senders = [
  ["r2_staleness_alerter", sendR2Telegram],
  ["f402_session_watch", sendF402Telegram],
] as const;

let fetchSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
});

describe.each(senders)("%s sendTelegram", (_name, send) => {
  test("passes a live AbortSignal timeout to fetch", async () => {
    let captured: RequestInit | undefined;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
      _url: unknown,
      init?: RequestInit,
    ) => {
      captured = init;
      return Promise.resolve(Response.json({ ok: true }));
    }) as unknown as typeof fetch);
    const result = await send(TOKEN, "42", "hello");
    expect(result.ok).toBe(true);
    expect(captured?.signal).toBeInstanceOf(AbortSignal);
    expect(captured?.signal?.aborted).toBe(false);
    expect(DEFAULT_TELEGRAM_TIMEOUT_MS).toBe(15_000);
  });

  test("a failed send reports only the message, never the token carried in .path", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((url: unknown) =>
      Promise.reject(
        Object.assign(new Error("The operation timed out."), {
          name: "TimeoutError",
          path: String(url),
        }),
      )) as unknown as typeof fetch);
    const result = await send(TOKEN, "42", "hello");
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("timed out");
    expect(result.detail).not.toContain("SECRET-TOKEN-VALUE");
  });
});
