import { describe, expect, test } from "bun:test";
import {
  F402_SERVER_TIME_ZONE,
  parseF402ServerTimestampMs,
} from "../lib/f402_eastern_time.ts";
import { portalIso } from "../lib/bet_flags.ts";
import { Bridge3aTicketColumnStore } from "../lib/f402_bet_ticker_delta.ts";
import type { F402TickerRow } from "../lib/f402_ingest.ts";
import { parseAccessMs } from "../lib/f402_weblog.ts";

const iso = (value: unknown): string =>
  new Date(parseF402ServerTimestampMs(value)).toISOString();

describe("parseF402ServerTimestampMs", () => {
  test("reads a zone-less stamp as America/New_York, not UTC", () => {
    expect(F402_SERVER_TIME_ZONE).toBe("America/New_York");
    expect(iso("2026-01-15 12:00:00")).toBe("2026-01-15T17:00:00.000Z");
    expect(iso("2026-07-04 12:00:00")).toBe("2026-07-04T16:00:00.000Z");
    expect(iso("2026-11-06 20:09:35.080")).toBe("2026-11-07T01:09:35.080Z");
  });

  test("accepts the T separator, padding, minute precision and long fractions", () => {
    expect(iso("  2026-11-06T20:09:35.08  ")).toBe("2026-11-07T01:09:35.080Z");
    expect(iso("2026-11-06 20:09")).toBe("2026-11-07T01:09:00.000Z");
    expect(iso("2026-11-06 20:09:35.0801239")).toBe("2026-11-07T01:09:35.080Z");
  });

  test("honors an explicit Z or UTC offset as written", () => {
    expect(iso("2026-11-06T20:09:35.080Z")).toBe("2026-11-06T20:09:35.080Z");
    expect(iso("2026-11-06 20:09:35Z")).toBe("2026-11-06T20:09:35.000Z");
    expect(iso("2026-11-06T20:09:35-05:00")).toBe("2026-11-07T01:09:35.000Z");
    expect(iso("2026-11-06T20:09:35+0530")).toBe("2026-11-06T14:39:35.000Z");
  });

  test("crosses the spring-forward boundary (2026-03-08)", () => {
    expect(iso("2026-03-08 01:59:59")).toBe("2026-03-08T06:59:59.000Z");
    expect(iso("2026-03-08 03:00:00")).toBe("2026-03-08T07:00:00.000Z");
    expect(
      parseF402ServerTimestampMs("2026-03-08 03:00:00") -
        parseF402ServerTimestampMs("2026-03-08 01:59:59"),
    ).toBe(1000);
  });

  test("crosses the fall-back boundary (2026-11-01)", () => {
    expect(iso("2026-11-01 00:30:00")).toBe("2026-11-01T04:30:00.000Z");
    expect(iso("2026-11-01 03:00:00")).toBe("2026-11-01T08:00:00.000Z");
    expect(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]).toContain(
      iso("2026-11-01 01:30:00"),
    );
  });

  test("does not depend on the host zone", () => {
    const saved = process.env.TZ;
    try {
      for (const zone of ["UTC", "Asia/Tokyo", "America/Chicago"]) {
        process.env.TZ = zone;
        expect(iso("2026-01-15 12:00:00")).toBe("2026-01-15T17:00:00.000Z");
      }
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  test("returns NaN for anything that is not a server timestamp", () => {
    for (const value of [
      "",
      "   ",
      "garbage",
      "2026-11-06",
      "11/06/2026 20:09:35",
      "2026-02-30 10:00:00",
      "2026-13-01 00:00:00",
      "2026-11-06 24:00:00",
      "2026-11-06 20:60:00",
      null,
      undefined,
      1_762_000_000_000,
      {},
    ]) {
      expect(parseF402ServerTimestampMs(value)).toBeNaN();
    }
  });
});

describe("Eastern-aware call sites", () => {
  test("parseAccessMs reads WebLog AccessDateTime as Eastern", () => {
    expect(
      new Date(parseAccessMs("2026-11-06 20:09:35.080")).toISOString(),
    ).toBe("2026-11-07T01:09:35.080Z");
    expect(parseAccessMs("2026-11-06T20:09:35Z")).toBe(
      Date.parse("2026-11-06T20:09:35Z"),
    );
    expect(parseAccessMs("not a time")).toBeNaN();
  });

  test("portalIso shares the parser and keeps its Date.parse fallback", () => {
    expect(portalIso("2026-07-04 12:00:00")).toBe("2026-07-04T16:00:00.000Z");
    expect(portalIso("2026-11-06T20:09:35Z")).toBe("2026-11-06T20:09:35.000Z");
    expect(portalIso("")).toBeNull();
    expect(portalIso("garbage")).toBeNull();
    expect(portalIso(42)).toBeNull();
  });

  test("the bet-ticker data window reads zone-less insertedAt as Eastern", () => {
    const base: F402TickerRow = {
      login: "TESTLOGIN",
      customerId: "TESTCUST",
      agentId: "TESTAGENT",
      agentLogin: "TESTAGENTLOGIN",
      ticketWriter: "Internet",
      wagerNumber: "100",
      ticketNumber: "",
      wagerType: "S",
      shortDesc: "S.Basketball #546 Team +1 -115",
      insertedAt: "2026-11-06 20:09:35.080",
      vip: "0",
      amountWagered: 100,
      toWinAmount: 90,
      volumeAmount: 100,
    };
    const store = new Bridge3aTicketColumnStore(4);
    store.insertOrUpdate(base);
    expect(store.dataWindowMaxEpochMs).toBe(
      Date.parse("2026-11-07T01:09:35.080Z"),
    );
    store.insertOrUpdate({
      ...base,
      wagerNumber: "101",
      insertedAt: "2026-11-07T02:00:00.000Z",
    });
    expect(store.dataWindowMaxEpochMs).toBe(
      Date.parse("2026-11-07T02:00:00.000Z"),
    );
  });
});
