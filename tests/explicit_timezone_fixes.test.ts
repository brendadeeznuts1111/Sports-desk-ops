import { describe, expect, test } from "bun:test";
import { buildProbeExpression } from "../lib/f402_probe.ts";
import {
  deskDayBounds,
  formatDeskDayYmd,
  groupValue,
  parseDateArgYmd,
  shiftDeskDayYmd,
} from "../lib/wagers_report.ts";
import { resolveStateReportDeskWindow } from "../scripts/wagers_by_state_capture.ts";
import { resolveLast14DeskWindow } from "../scripts/wagers_by_state_last14.ts";
import type { WagerRow } from "../types/wagers";

function makeRow(betTime: Date): WagerRow {
  return {
    ticket: "T1",
    betGroup: "G1",
    state: "win",
    risk: 100,
    toWin: 90,
    result: 90,
    betTime,
    player: "P1",
    agent: "A1",
    event: "E1",
  };
}

describe("explicit timezone fixes (America/Chicago desk day & America/New_York portal)", () => {
  test("lib/wagers_report.ts groupValue(day) uses explicit America/Chicago across UTC midnight and DST", () => {
    // 2026-10-25T04:59:59.999Z = 2026-10-24 23:59:59.999 CDT
    expect(
      groupValue(makeRow(new Date("2026-10-25T04:59:59.999Z")), "day"),
    ).toBe("2026-10-24");
    // 2026-10-25T05:00:00.000Z = 2026-10-25 00:00:00.000 CDT
    expect(
      groupValue(makeRow(new Date("2026-10-25T05:00:00.000Z")), "day"),
    ).toBe("2026-10-25");
    // Standard time (CST = UTC-6): 2026-11-10T05:30:00Z = 2026-11-09 23:30 CST
    expect(
      groupValue(makeRow(new Date("2026-11-10T05:30:00.000Z")), "day"),
    ).toBe("2026-11-09");
    expect(formatDeskDayYmd(new Date("2026-11-10T06:00:00.000Z"))).toBe(
      "2026-11-10",
    );
  });

  test("lib/wagers_report.ts deskDayBounds handles normal, 23h spring-forward, and 25h fall-back days in America/Chicago", () => {
    // Normal CDT day (24h)
    const normal = deskDayBounds("2026-10-24");
    expect(normal.start.toISOString()).toBe("2026-10-24T05:00:00.000Z");
    expect(normal.end.toISOString()).toBe("2026-10-25T04:59:59.999Z");

    // Spring-forward CST -> CDT (23h): 2026-03-08
    const spring = deskDayBounds("2026-03-08");
    expect(spring.start.toISOString()).toBe("2026-03-08T06:00:00.000Z");
    expect(spring.end.toISOString()).toBe("2026-03-09T04:59:59.999Z");
    expect(spring.end.getTime() - spring.start.getTime() + 1).toBe(
      23 * 3_600_000,
    );

    // Fall-back CDT -> CST (25h): 2026-11-01
    const fall = deskDayBounds("2026-11-01");
    expect(fall.start.toISOString()).toBe("2026-11-01T05:00:00.000Z");
    expect(fall.end.toISOString()).toBe("2026-11-02T05:59:59.999Z");
    expect(fall.end.getTime() - fall.start.getTime() + 1).toBe(25 * 3_600_000);

    expect(parseDateArgYmd("10/24/2026")).toBe("2026-10-24");
    expect(parseDateArgYmd("2026-10-24")).toBe("2026-10-24");
    expect(parseDateArgYmd("2026-02-30")).toBeNull();
    expect(shiftDeskDayYmd("2026-11-01", -14)).toBe("2026-10-18");
  });

  test("scripts/wagers_by_state_capture.ts resolveStateReportDeskWindow uses explicit America/Chicago bounds and epoch seconds", () => {
    const window = resolveStateReportDeskWindow("10/24/2026", "10/25/2026");
    expect(window).not.toBeNull();
    expect(window?.fromYmd).toBe("2026-10-24");
    expect(window?.toYmd).toBe("2026-10-25");
    expect(window?.label).toBe("2026-10-24 → 2026-10-25");
    expect(window?.fromDay.toISOString()).toBe("2026-10-24T05:00:00.000Z");
    expect(window?.toDay.toISOString()).toBe("2026-10-26T04:59:59.999Z");
    expect(window?.fromEpoch).toBe(
      Math.floor(Date.parse("2026-10-24T05:00:00.000Z") / 1000),
    );
    expect(window?.toEpoch).toBe(
      Math.floor(Date.parse("2026-10-26T04:59:59.999Z") / 1000),
    );
    expect(resolveStateReportDeskWindow("bad", "10/25/2026")).toBeNull();
  });

  test("scripts/wagers_by_state_last14.ts resolveLast14DeskWindow anchors --days and --from/--to in America/Chicago", () => {
    // 2026-10-25T03:30:00Z is still 2026-10-24 22:30 CDT in America/Chicago!
    const lateEvening = new Date("2026-10-25T03:30:00.000Z");
    const rolling = resolveLast14DeskWindow({
      days: 14,
      defaultDays: 14,
      now: lateEvening,
    });
    expect(rolling).not.toBeNull();
    expect(rolling?.toYmd).toBe("2026-10-24");
    expect(rolling?.fromYmd).toBe("2026-10-10");
    expect(rolling?.label).toBe("last 14 days (2026-10-10 → 2026-10-24)");
    expect(rolling?.fromDay.toISOString()).toBe("2026-10-10T05:00:00.000Z");
    expect(rolling?.toDay.toISOString()).toBe("2026-10-25T04:59:59.999Z");

    const explicit = resolveLast14DeskWindow({
      fromRaw: "2026-11-01",
      toRaw: "2026-11-02",
      defaultDays: 14,
    });
    expect(explicit?.fromDay.toISOString()).toBe("2026-11-01T05:00:00.000Z");
    expect(explicit?.toDay.toISOString()).toBe("2026-11-03T05:59:59.999Z");
    expect(explicit?.label).toBe("2026-11-01 → 2026-11-02");
  });

  test("lib/f402_probe.ts buildProbeExpression resolves yesterday's __DATE__ in America/New_York across UTC midnight and 25h fall-back", async () => {
    const expr = buildProbeExpression({
      operation: "getTransactions",
      url: "https://www.fantasy402.com/cloud/api/Report/getTransactions",
      body: "date=__DATE__&operation=getTransactions",
    });
    expect(expr).toContain('timeZone: "America/New_York"');

    // Execute the generated browser expression in an isolated subprocess under
    // two non-Eastern host TZs (Asia/Tokyo and America/Los_Angeles) at
    // 2026-11-02T04:30:00.000Z (= 2026-11-01 23:30 EST, end of the 25h fall-back day).
    // Portal today is 2026-11-01 -> portal yesterday MUST be "10/31/2026" regardless of host TZ.
    const runner = `
      const fixedNow = Date.parse("2026-11-02T04:30:00.000Z");
      const RealDate = Date;
      globalThis.Date = class MockDate extends RealDate {
        constructor(...args) {
          if (args.length === 0) super(fixedNow);
          else super(...args);
        }
        static now() { return fixedNow; }
      };
      globalThis.sessionStorage = { getItem: (k) => k === "customerID" ? "CUST1" : "tok.abc.def" };
      globalThis.localStorage = { getItem: () => null };
      globalThis.document = { cookie: "", querySelector: () => null, querySelectorAll: () => [] };
      globalThis.window = {};
      let capturedBody = "";
      globalThis.fetch = async (_url, init) => {
        capturedBody = String(init.body ?? "");
        return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
      };
      await (${expr});
      console.log(capturedBody);
    `;

    for (const hostTz of ["UTC", "Asia/Tokyo", "America/Los_Angeles"]) {
      const proc = Bun.spawnSync(["bun", "-e", runner], {
        env: { ...process.env, TZ: hostTz },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      });
      expect(proc.exitCode).toBe(0);
      const out = new TextDecoder().decode(proc.stdout).trim();
      expect(new URLSearchParams(out).get("date")).toBe("10/31/2026");
    }
  });

  test("all three America/Chicago helpers produce identical results across UTC, Asia/Tokyo, and America/Los_Angeles host TZs", () => {
    const script = `
      import { groupValue } from "./lib/wagers_report.ts";
      import { resolveStateReportDeskWindow } from "./scripts/wagers_by_state_capture.ts";
      import { resolveLast14DeskWindow } from "./scripts/wagers_by_state_last14.ts";
      const row = {
        ticket: "T1", betGroup: "G1", state: "win", risk: 10, toWin: 10, result: 10,
        betTime: new Date("2026-10-25T03:30:00.000Z"), player: "P1", agent: "A1", event: "E1",
      };
      const cap = resolveStateReportDeskWindow("10/24/2026", "10/25/2026");
      const last14 = resolveLast14DeskWindow({
        days: 14, defaultDays: 14, now: new Date("2026-10-25T03:30:00.000Z"),
      });
      console.log(JSON.stringify({
        day: groupValue(row, "day"),
        capFrom: cap?.fromEpoch,
        capTo: cap?.toEpoch,
        capLabel: cap?.label,
        last14From: last14?.fromDay.toISOString(),
        last14To: last14?.toDay.toISOString(),
        last14Label: last14?.label,
      }));
    `;
    const outputs: string[] = [];
    for (const hostTz of ["UTC", "Asia/Tokyo", "America/Los_Angeles"]) {
      const proc = Bun.spawnSync(["bun", "-e", script], {
        env: { ...process.env, TZ: hostTz },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      });
      expect(proc.exitCode).toBe(0);
      outputs.push(new TextDecoder().decode(proc.stdout).trim());
    }
    expect(outputs[0]).toBe(outputs[1]);
    expect(outputs[1]).toBe(outputs[2]);
  });
});
