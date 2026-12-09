import { describe, expect, spyOn, test } from "bun:test";
import { SportsDeskTelegramService } from "../services/sportsdesk_telegram_bot.ts";

/**
 * A revoked or invalid bot token answers getUpdates with 401 forever. The poll loop used to log
 * and retry every 5s indefinitely, so a dead bot looked like a running one. It must stop on
 * 401/403 with one clear error and expose the reason so the daemon can exit non-zero.
 */

const TOKEN = "123456:SECRET-TOKEN-VALUE";

function botAnswering(
  errorCode: number,
  description: string,
): { bot: SportsDeskTelegramService; methods: string[] } {
  const methods: string[] = [];
  const bot = new SportsDeskTelegramService({
    botToken: TOKEN,
    chatId: "100",
    apiBaseUrl: "http://127.0.0.1:49998",
    activityLogPath: null,
    warmOnInit: false,
    fetchSession: {
      fetch: async (input) => {
        methods.push(new URL(String(input)).pathname.split("/").pop()!);
        return Response.json({
          ok: false,
          error_code: errorCode,
          description,
        });
      },
      close: () => {},
    },
  });
  return { bot, methods };
}

describe("telegram polling on a permanent auth error", () => {
  test.each([
    [401, "Unauthorized"],
    [403, "Forbidden: bot was blocked"],
  ])(
    "%i stops polling after one getUpdates with one clear error log",
    async (code, description) => {
      const errorSpy = spyOn(console, "error").mockImplementation(() => {});
      const logSpy = spyOn(console, "log").mockImplementation(() => {});
      try {
        const { bot, methods } = botAnswering(code, description);
        const started = Date.now();
        // Before the fix this never resolved (5s sleep + retry); give it well under that.
        await Promise.race([
          bot.startPolling(),
          Bun.sleep(3_000).then(() => {
            throw new Error("polling did not stop on a permanent auth error");
          }),
        ]);
        expect(Date.now() - started).toBeLessThan(3_000);
        expect(methods).toEqual(["getUpdates"]);
        expect(bot.pollingState).toBe("idle");
        expect(bot.pollingFatalError).toBe(
          `getUpdates ${code}: ${description}`,
        );
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const message = String(errorSpy.mock.calls[0]?.[0] ?? "");
        expect(message).toContain(String(code));
        expect(message).toContain("TELEGRAM_BOT_TOKEN");
        expect(message).not.toContain("SECRET-TOKEN-VALUE");
      } finally {
        errorSpy.mockRestore();
        logSpy.mockRestore();
      }
    },
  );

  test("a 409 conflict still stops polling without marking the token dead", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      const { bot, methods } = botAnswering(409, "Conflict: webhook is active");
      await bot.startPolling();
      expect(methods).toEqual(["getUpdates"]);
      expect(bot.pollingFatalError).toBeNull();
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
