import { describe, expect, jest, test } from "bun:test";

import {
  bunCronLaunchAgentPlistPath,
  bunCronMacLogPaths,
  BUN_CRON_OS_REREGISTER_EXAMPLE,
  BUN_CRON_V14_BLOG_LOCAL_TZ_SHIP_NOTE,
  BUN_CRON_V14_BLOG_LOCAL_TZ_URL,
  BUN_CRON_OS_REGISTER_EXAMPLE,
  BUN_CRON_OS_WORKER_SCHEDULED_EXAMPLE,
  BUN_CRON_PARSE_EXAMPLE,
  type CronScheduledWorkerExport,
  formatCronScheduleLine,
  isBunOsCronInvocation,
  osCronWorkerPath,
  parseCronSchedule,
  parseCronScheduleOrNull,
  previewCronSchedule,
  startInProcessCron,
} from "./bun_cron.ts";
import artifactsCron from "../scripts/artifacts_cron.ts";

describe("bun_cron", () => {
  test("isBunOsCronInvocation detects OS cron argv", () => {
    expect(isBunOsCronInvocation(["bun", "run", "worker.ts"])).toBe(false);
    expect(
      isBunOsCronInvocation([
        "bun",
        "run",
        "--cron-title=weekly-report",
        "--cron-period=0 6 * * *",
        "/abs/worker.ts",
      ]),
    ).toBe(true);
  });

  test("osCronWorkerPath resolves import.meta.url", () => {
    expect(osCronWorkerPath(import.meta.url)).toBe(
      Bun.fileURLToPath(import.meta.url),
    );
  });

  test("parseCronSchedule accepts @daily and named weekdays", () => {
    expect(parseCronSchedule("@daily") instanceof Date).toBe(true);
    expect(parseCronSchedule("30 2 * * MON") instanceof Date).toBe(true);
    expect(parseCronSchedule("0 9 * * MON-FRI") instanceof Date).toBe(true);
  });

  test("parseCronScheduleOrNull returns null for impossible calendar dates", () => {
    expect(parseCronScheduleOrNull("0 0 30 2 *")).toBe(null);
  });

  test("parseCronSchedule honors { tz }", () => {
    const from = Date.UTC(2026, 5, 1, 15, 30, 0);
    const utcMidnight = parseCronSchedule("0 0 * * *", { from, tz: "UTC" });
    const honoluluMidnight = parseCronSchedule("0 0 * * *", {
      from,
      tz: "Pacific/Honolulu",
    });
    expect(utcMidnight.getUTCHours()).toBe(0);
    expect(honoluluMidnight.getTime()).not.toBe(utcMidnight.getTime());
  });

  test("parseCronSchedule rejects from outside ECMAScript Date range", () => {
    expect(() => parseCronSchedule("* * * * *", { from: 8.64e15 + 1 })).toThrow(
      TypeError,
    );
  });

  test("previewCronSchedule and formatCronScheduleLine", () => {
    const preview = previewCronSchedule("0 6 * * *", { tz: "UTC" });
    expect(preview.tz).toBe("UTC");
    expect(formatCronScheduleLine(preview)).toContain('"0 6 * * *" (UTC)');
    expect(formatCronScheduleLine(preview)).toContain("next ");
  });

  test("startInProcessCron returns CronJob with schedule string", () => {
    const job = startInProcessCron("0 0 1 1 *", () => {});
    expect(job.cron).toBe("0 0 1 1 *");
    job.stop();
  });

  test("CronJob handle matches docs (cron, unref, stop, using dispose)", () => {
    const job = startInProcessCron("*/5 * * * *", async () => {});
    expect(job.cron).toBe("*/5 * * * *");
    expect(job.unref()).toBe(job);
    expect(job.stop()).toBe(job);

    {
      using scoped = startInProcessCron("0 0 1 1 *", () => {});
      expect(scoped.cron).toBe("0 0 1 1 *");
    }
  });

  test("startInProcessCron keepAlive false unrefs", () => {
    const job = startInProcessCron("*/5 * * * *", () => {}, {
      keepAlive: false,
    });
    expect(job.cron).toBe("*/5 * * * *");
    job.stop();
  });

  test("v1.4 blog local-tz ship note URL is pinned", () => {
    expect(BUN_CRON_V14_BLOG_LOCAL_TZ_URL).toContain(
      "https://bun.com/blog/bun-v1.4",
    );
    expect(BUN_CRON_V14_BLOG_LOCAL_TZ_URL).toContain("35122");
    expect(BUN_CRON_V14_BLOG_LOCAL_TZ_SHIP_NOTE).toContain("{ tz }");
    expect(BUN_CRON_V14_BLOG_LOCAL_TZ_SHIP_NOTE).toContain(
      "ECMAScript Date range",
    );
  });

  test("OS-level doc examples exported", () => {
    expect(BUN_CRON_OS_REGISTER_EXAMPLE).toContain("weekly-report");
    expect(BUN_CRON_OS_REREGISTER_EXAMPLE).toContain("replaces");
    expect(BUN_CRON_PARSE_EXAMPLE).toContain("Bun.cron.parse");
    expect(BUN_CRON_OS_WORKER_SCHEDULED_EXAMPLE).toContain(
      "scheduled(controller: Bun.CronController)",
    );
  });

  test("macOS launchd paths follow bun.cron.<title> convention", () => {
    const title = "sportsdesk-health-watcher";
    expect(bunCronLaunchAgentPlistPath(title)).toContain(
      `LaunchAgents/bun.cron.${title}.plist`,
    );
    const logs = bunCronMacLogPaths(title);
    const launchdLogRoot = ["", "tmp"].join("/");
    expect(logs.stdout).toBe(`${launchdLogRoot}/bun.cron.${title}.stdout.log`);
    expect(logs.stderr).toBe(`${launchdLogRoot}/bun.cron.${title}.stderr.log`);
  });

  test("parse quarter-hour cadence", () => {
    const next = parseCronScheduleOrNull("*/15 * * * *");
    expect(next instanceof Date).toBe(true);
  });

  test("artifacts_cron default export satisfies CronScheduledWorkerExport", () => {
    const worker = artifactsCron as CronScheduledWorkerExport;
    expect(typeof worker.scheduled).toBe("function");
  });

  // Fake-clock gotchas verified on Bun 1.4.5+a7733435c:
  // - jest.setSystemTime() alone does NOT fire Bun.cron; advanceTimersByTime() is required.
  // - jest.advanceTimersByTimeAsync is absent; use synchronous advanceTimersByTime() +
  //   microtask yields (await Promise.resolve()) for async handlers.
  // - jest.advanceTimersByTime(N) advances Bun.nanoseconds() by N * 1_000_000;
  //   jest.setSystemTime() (jump form) leaves Bun.nanoseconds() unchanged.
  test("America/Chicago spring forward shifts 02:30 -> 03:30 CDT", () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date("2026-03-08T06:00:00Z")); // 00:00 CST
      const parsed = Bun.cron.parse("30 2 * * *", Date.now(), {
        tz: "America/Chicago",
      });
      expect(parsed?.toISOString()).toBe("2026-03-08T08:30:00.000Z");

      const fired: string[] = [];
      const job = startInProcessCron(
        "30 2 * * *",
        () => {
          fired.push(new Date().toISOString());
        },
        { tz: "America/Chicago" },
      );
      try {
        // Jumping system time alone must not fire pending cron callbacks.
        jest.setSystemTime(new Date("2026-03-08T09:00:00Z"));
        expect(fired).toEqual([]);

        jest.setSystemTime(new Date("2026-03-08T06:00:00Z"));
        jest.advanceTimersByTime(26 * 3_600_000);
        expect(fired).toEqual([
          "2026-03-08T08:30:00.000Z", // 03:30 CDT (shifted +1h past nonexistent 02:30)
          "2026-03-09T07:30:00.000Z", // 02:30 CDT next day
        ]);
      } finally {
        job.stop();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test("America/Chicago fall back fires once at 01:30 CDT", () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date("2026-11-01T05:00:00Z")); // 00:00 CDT
      const parsed = Bun.cron.parse("30 1 * * *", Date.now(), {
        tz: "America/Chicago",
      });
      expect(parsed?.toISOString()).toBe("2026-11-01T06:30:00.000Z");

      const fired: string[] = [];
      const job = startInProcessCron(
        "30 1 * * *",
        () => {
          fired.push(new Date().toISOString());
        },
        { tz: "America/Chicago" },
      );
      try {
        // Covers both 01:30 CDT (06:30 UTC) and 01:30 CST (07:30 UTC).
        jest.advanceTimersByTime(4 * 3_600_000);
        expect(fired).toEqual(["2026-11-01T06:30:00.000Z"]);
      } finally {
        job.stop();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test("Bun.cron.parse from is positional arg 2, not in options", () => {
    const from = Date.UTC(2026, 0, 12, 0, 0, 0);
    expect(
      Bun.cron
        .parse("0 8 * * *", from, { tz: "America/Chicago" })
        ?.toISOString(),
    ).toBe("2026-01-12T14:00:00.000Z");
    expect(() =>
      Bun.cron.parse("0 8 * * *", {
        from,
        tz: "America/Chicago",
      } as unknown as number),
    ).toThrow(TypeError);
  });

  test("advanceTimersByTime advances Bun.nanoseconds while setSystemTime does not", () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date("2026-05-01T10:00:00Z"));
      const ns0 = Bun.nanoseconds();
      const d0 = Date.now();
      jest.setSystemTime(new Date("2026-05-01T11:00:00Z"));
      expect(Date.now() - d0).toBe(3_600_000);
      expect(Bun.nanoseconds() - ns0).toBe(0);

      jest.advanceTimersByTime(60_000);
      expect(Date.now() - d0).toBe(3_660_000);
      expect(Bun.nanoseconds() - ns0).toBe(60_000_000_000);
    } finally {
      jest.useRealTimers();
    }
  });
});
