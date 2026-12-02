import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  f402ServerDateYmd,
  parseF402ServerTimestampMs,
} from "../lib/f402_eastern_time.ts";
import {
  detectSynchronizedOfficeBursts,
  evaluateTicketTimingEvidence,
  parseBookWallClockMs,
  type TimedTicketRow,
} from "../lib/f402_customer_ranking_evidence_gates.ts";
import { computeLeadTimeHours } from "../lib/f402_report_player_analysis.ts";
import { buildF402PendingRollup } from "../lib/f402_pending_rollup.ts";
import { computeExecutionLatency } from "../lib/f402_figure_date_enricher.ts";

function withHostZone(zones: readonly string[], run: () => void): void {
  const saved = process.env.TZ;
  try {
    for (const zone of zones) {
      process.env.TZ = zone;
      run();
    }
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
}

const HOST_ZONES = ["UTC", "Asia/Tokyo", "America/Chicago"] as const;

const timed = (postedAt: string, ticketNumber: string): TimedTicketRow => ({
  ticketNumber,
  legKey: "1|1",
  ticketWriter: "",
  postedAt,
});

describe("f402ServerDateYmd", () => {
  test("is the portal calendar date, across the UTC day boundary", () => {
    expect(f402ServerDateYmd(Date.parse("2026-11-03T02:00:00Z"))).toBe(
      "2026-11-02",
    );
    expect(f402ServerDateYmd(Date.parse("2026-07-03T03:59:59Z"))).toBe(
      "2026-07-02",
    );
    expect(f402ServerDateYmd(Date.parse("2026-07-03T04:00:00Z"))).toBe(
      "2026-07-03",
    );
  });
});

describe("ranking evidence gates read book stamps as America/New_York", () => {
  test("winter and summer stamps map to EST and EDT instants", () => {
    expect(parseBookWallClockMs("2026-01-15 12:00:00")).toBe(
      Date.parse("2026-01-15T17:00:00Z"),
    );
    expect(parseBookWallClockMs("2026-07-04T12:00:00.250")).toBe(
      Date.parse("2026-07-04T16:00:00.250Z"),
    );
  });

  test("explicit Z or offset is not a book wall clock", () => {
    expect(parseBookWallClockMs("2026-07-04 12:00:00Z")).toBeNull();
    expect(parseBookWallClockMs("2026-07-04T12:00:00-04:00")).toBeNull();
  });

  test("invalid or empty stamps return null, never NaN", () => {
    for (const value of ["", "  ", "garbage", "2026-02-30 10:00:00"]) {
      expect(parseBookWallClockMs(value)).toBeNull();
    }
  });

  test("a gap across the spring-forward switch is the real elapsed time", () => {
    const ev = evaluateTicketTimingEvidence("DETAIL_ROWS", [
      timed("2026-03-08 01:59:58.000", "T1"),
      timed("2026-03-08 03:00:01.000", "T2"),
    ]);
    expect(ev.minDistinctTicketGapSeconds).toBe(3);
    expect(ev.distinctTicketSub5SecBurstsCount).toBe(1);
  });

  test("results do not depend on the host zone", () => {
    withHostZone(HOST_ZONES, () => {
      const ev = evaluateTicketTimingEvidence("DETAIL_ROWS", [
        timed("2026-03-08 01:59:58.000", "T1"),
        timed("2026-03-08 03:00:01.000", "T2"),
      ]);
      expect(ev.minDistinctTicketGapSeconds).toBe(3);
      expect(parseBookWallClockMs("2026-01-15 12:00:00")).toBe(
        Date.parse("2026-01-15T17:00:00Z"),
      );
    });
  });

  test("office bursts across the switch group by the real window and skip bad stamps", () => {
    const event = (playerLogin: string, postedAt: string) => ({
      agentId: "A1",
      playerLogin,
      description: "Football #101 Team",
      periodNumber: "2",
      postedAt,
    });
    const summary = detectSynchronizedOfficeBursts(
      [
        event("L1", "2026-03-08 01:59:30.000"),
        event("L2", "2026-03-08 03:00:10.000"),
        event("L3", "not-a-time"),
      ],
      60,
    );
    expect(summary.unparseableTimestampRowsCount).toBe(1);
    expect(summary.burstGamesByAgent.get("A1")).toBe(1);
  });
});

describe("computeLeadTimeHours", () => {
  test("counts portal calendar days for zone-less stamps", () => {
    expect(computeLeadTimeHours("2026-11-03 23:30:00.000", "2026-11-08")).toBe(
      120,
    );
    expect(
      computeLeadTimeHours("2026-11-03 00:05:00", "2026-11-08 00:00:00.000"),
    ).toBe(120);
  });

  test("an explicit Z stamp is converted to the portal date first", () => {
    // 02:00Z on Nov 3 is 21:00 on Nov 2 in New York.
    expect(computeLeadTimeHours("2026-11-03T02:00:00Z", "2026-11-08")).toBe(
      144,
    );
    expect(
      computeLeadTimeHours("2026-11-03T20:00:00-05:00", "2026-11-08"),
    ).toBe(120);
  });

  test("floors at zero and returns null for empty or invalid input", () => {
    expect(computeLeadTimeHours("2026-11-09 10:00:00", "2026-11-08")).toBe(0);
    expect(computeLeadTimeHours("", "2026-11-08")).toBeNull();
    expect(computeLeadTimeHours("2026-11-03 10:00:00", "")).toBeNull();
    expect(computeLeadTimeHours("garbage", "2026-11-08")).toBeNull();
    expect(computeLeadTimeHours("2026-11-03", "2026-11-08")).toBeNull();
    expect(computeLeadTimeHours("2026-11-03 10:00:00", "nope")).toBeNull();
  });

  test("does not depend on the host zone", () => {
    withHostZone(HOST_ZONES, () => {
      expect(computeLeadTimeHours("2026-11-03T02:00:00Z", "2026-11-08")).toBe(
        144,
      );
      expect(computeLeadTimeHours("2026-11-03 23:30:00", "2026-11-08")).toBe(
        120,
      );
    });
  });
});

describe("computeExecutionLatency", () => {
  test("seconds between two zone-less stamps", () => {
    expect(
      computeExecutionLatency("2026-11-06 20:09:10", "2026-11-06 20:09:35"),
    ).toBe(25);
  });

  test("is the real elapsed time across both daylight saving switches, in any host zone", () => {
    withHostZone(HOST_ZONES, () => {
      expect(
        computeExecutionLatency("2026-03-08 01:59:50", "2026-03-08 03:00:10"),
      ).toBe(20);
      expect(
        computeExecutionLatency("2026-11-01 00:59:50", "2026-11-01 02:00:10"),
      ).toBe(7220);
    });
  });

  test("keeps explicit Z and offsets as written and allows negative latency", () => {
    expect(
      computeExecutionLatency("2026-11-06T20:00:00Z", "2026-11-06T20:01:00Z"),
    ).toBe(60);
    // 15:00 New York in November is 20:00Z, so the game starts 30 s before the bet.
    expect(
      computeExecutionLatency("2026-11-06T20:00:30Z", "2026-11-06 15:00:00"),
    ).toBe(-30);
    expect(
      computeExecutionLatency(
        "2026-11-06T15:00:00-05:00",
        "2026-11-06T20:00:45Z",
      ),
    ).toBe(45);
  });

  test("returns 0 for empty or invalid stamps", () => {
    expect(computeExecutionLatency("", "2026-11-06 20:00:00")).toBe(0);
    expect(computeExecutionLatency("2026-11-06 20:00:00", "")).toBe(0);
    expect(computeExecutionLatency("garbage", "2026-11-06 20:00:00")).toBe(0);
    expect(computeExecutionLatency("2026-11-06", "2026-11-06")).toBe(0);
  });
});

describe("pending rollup desk date", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0))
      await rm(d, { recursive: true, force: true });
  });
  const deskDateFor = async (accepted: readonly unknown[]) => {
    const dir = await mkdtemp(join(tmpdir(), "bridge3b-tz-"));
    dirs.push(dir);
    const path = join(dir, "pending.json");
    const rows = accepted.map((AcceptedDateTime, n) => ({
      Login: "L",
      WagerNumber: 1,
      TicketNumber: 2000 + n,
      AmountWagered: 1_000_000,
      ToWinAmount: 2_000_000,
      AdjSpread: -4,
      TeaserPoints: 0,
      SportType: "Football",
      PeriodDescription: "Game",
      AcceptedDateTime,
      ChosenTeamID: "Away",
      Team1ID: "Home",
      Team2ID: "Away",
      Team1RotNum: 243,
      Team2RotNum: 244,
    }));
    await writeFile(path, JSON.stringify({ Pending: rows }));
    return (await buildF402PendingRollup(path)).deskDate;
  };

  test("converts the New York stamp to the Chicago desk date, not the UTC reading", async () => {
    // 03:00 New York is 02:00 Chicago the same day; read as UTC it was 21:00 the day before.
    expect(await deskDateFor(["2026-11-03 03:00:00.000"])).toBe("2026-11-03");
    expect(await deskDateFor(["2026-11-03 23:30:00.000"])).toBe("2026-11-03");
    // 00:30 New York in July is 23:30 Chicago the previous day.
    expect(await deskDateFor(["2026-07-04 00:30:00"])).toBe("2026-07-03");
  });

  test("takes the latest instant and keeps an explicit Z as written", async () => {
    expect(
      await deskDateFor(["2026-11-03 03:00:00", "2026-11-03 10:00:00"]),
    ).toBe("2026-11-03");
    expect(
      await deskDateFor(["2026-11-03 10:00:00", "2026-11-04T05:30:00Z"]),
    ).toBe("2026-11-03");
  });

  test("skips unparseable stamps and falls back to unknown when none parse", async () => {
    expect(await deskDateFor(["garbage", "2026-11-03 03:00:00"])).toBe(
      "2026-11-03",
    );
    expect(await deskDateFor(["garbage", "", null])).toBe("unknown");
  });

  test("does not depend on the host zone", async () => {
    const saved = process.env.TZ;
    try {
      for (const zone of HOST_ZONES) {
        process.env.TZ = zone;
        expect(await deskDateFor(["2026-11-03 03:00:00"])).toBe("2026-11-03");
      }
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});

describe("shared parser contract used by all four sites", () => {
  test("NaN for non-stamps keeps callers' finite guards valid", () => {
    expect(Number.isNaN(parseF402ServerTimestampMs(null))).toBe(true);
    expect(Number.isNaN(parseF402ServerTimestampMs(undefined))).toBe(true);
  });
});
