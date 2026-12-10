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

describe("r2_staleness_alerter sendTelegram failure cause", () => {
  test("a deadline that fires while the body streams is reported as a timeout, not HTTP 200", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.reject(
            new DOMException("The operation timed out.", "TimeoutError"),
          ),
      })) as unknown as typeof fetch);
    const result = await sendR2Telegram(TOKEN, "42", "hello");
    expect(result.ok).toBe(false);
    expect(result.detail).toBe(
      `telegram request timed out after ${DEFAULT_TELEGRAM_TIMEOUT_MS}ms`,
    );
    expect(result.status).toBeUndefined();
  });

  test("a connect-phase timeout is reported as a timeout", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() =>
      Promise.reject(
        new DOMException("The operation timed out.", "TimeoutError"),
      )) as unknown as typeof fetch);
    const result = await sendR2Telegram(TOKEN, "42", "hello");
    expect(result.detail).toContain("timed out after");
  });

  test("a network error keeps its own cause and is not called a timeout", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() =>
      Promise.reject(
        new Error("Unable to connect. Is the computer able to access the url?"),
      )) as unknown as typeof fetch);
    const result = await sendR2Telegram(TOKEN, "42", "hello");
    expect(result.detail).toBe(
      "telegram fetch threw: Unable to connect. Is the computer able to access the url?",
    );
  });

  test("a non-JSON error body still reports the HTTP status", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() =>
      Promise.resolve(
        new Response("<html>bad gateway</html>", { status: 502 }),
      )) as unknown as typeof fetch);
    const result = await sendR2Telegram(TOKEN, "42", "hello");
    expect(result.status).toBe(502);
    expect(result.detail).toBe("telegram HTTP 502 (no description)");
  });
});
