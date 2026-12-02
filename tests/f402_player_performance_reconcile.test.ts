/**
 * @file tests/f402_player_performance_reconcile.test.ts
 * @description Reconciliation math between `getPerformancePlayer` (daily P&L) and
 * `getWagersByFigureDate` (graded tickets).
 *
 * The one live number pinned here is the 2026-10-30 BB55103 day observed 2026-11-28:
 * the performance row is `Won 960000 / Lost 0` cents and the ticket read returned three
 * winning wagers summing `AmountWon 960000`. Every other wager row below is synthetic —
 * no live customer ticket is stored in this fixture.
 */
import { describe, expect, it } from "bun:test";
import { summarizePerformancePlayer } from "../lib/f402_figure_date_enricher.ts";
import {
  readWireCents,
  reconcileFigureDate,
  reconcilePerformanceDays,
  summarizeWagerDay,
  type WagerMoneyRow,
} from "../lib/f402_player_performance_reconcile.ts";

function dayOf(dateLabel: string, won: number, lost: number) {
  const summary = summarizePerformancePlayer([
    { Date: dateLabel, Won: won, Lost: lost },
  ]);
  return summary.days[0]!;
}

function winningWager(amountWon: number): WagerMoneyRow {
  return { AmountWon: amountWon, AmountLost: 0, WagerStatus: "W" };
}

describe("readWireCents", () => {
  it("reads numbers and numeric strings, rejects everything else", () => {
    expect(readWireCents(960000)).toBe(960000);
    expect(readWireCents("960000")).toBe(960000);
    expect(readWireCents(" 12.6 ")).toBe(13);
    expect(readWireCents(-500)).toBe(-500);
    expect(readWireCents("")).toBeNull();
    expect(readWireCents("abc")).toBeNull();
    expect(readWireCents("1,000")).toBeNull();
    expect(readWireCents(Number.NaN)).toBeNull();
    expect(readWireCents(null)).toBeNull();
    expect(readWireCents(undefined)).toBeNull();
  });
});

describe("summarizeWagerDay", () => {
  it("sums tickets and counts statuses", () => {
    const net = summarizeWagerDay([
      winningWager(320000),
      winningWager(400000),
      { AmountWon: 0, AmountLost: 240000, WagerStatus: "L" },
      { AmountWon: 0, AmountLost: 0, WagerStatus: "P" },
    ]);
    expect(net.wagerRows).toBe(4);
    expect(net.wagerWonCents).toBe(720000);
    expect(net.wagerLostCents).toBe(240000);
    expect(net.wagerNetCents).toBe(480000);
    expect(net.statuses).toEqual({ W: 2, L: 1, P: 1 });
    expect(net.zeroAmountRows).toBe(1);
    expect(net.unreadableAmountRows).toBe(0);
  });

  it("excludes unreadable money instead of zero-filling it", () => {
    const net = summarizeWagerDay([
      winningWager(100000),
      { AmountWon: "abc", AmountLost: 0, WagerStatus: "W" },
      { AmountWon: 0, WagerStatus: "L" },
    ]);
    expect(net.wagerRows).toBe(3);
    expect(net.wagerWonCents).toBe(100000);
    expect(net.wagerLostCents).toBe(0);
    expect(net.unreadableAmountRows).toBe(2);
    expect(net.statuses).toEqual({ W: 2, L: 1 });
  });

  it("counts a parlay ticket once, not once per leg (BRT106 2026-11-24 shape)", () => {
    const legs = Array.from({ length: 5 }, () => ({
      TicketNumber: 1084845953,
      WagerNumber: 1,
      AmountWon: 0,
      AmountLost: 150000,
      WagerStatus: "L",
    }));
    const winner = {
      TicketNumber: 1084828477,
      WagerNumber: 1,
      AmountWon: 500000,
      AmountLost: 0,
      WagerStatus: "W",
    };
    const net = summarizeWagerDay([...legs, winner]);
    expect(net.rawRows).toBe(6);
    expect(net.wagerRows).toBe(2);
    expect(net.duplicateRows).toBe(4);
    expect(net.unkeyedRows).toBe(0);
    expect(net.wagerWonCents).toBe(500000);
    expect(net.wagerLostCents).toBe(150000);
    expect(net.wagerNetCents).toBe(350000);
    expect(net.statuses).toEqual({ L: 1, W: 1 });
  });

  it("labels an empty status rather than inventing one", () => {
    const net = summarizeWagerDay([
      { AmountWon: 0, AmountLost: 0, WagerStatus: "   " },
    ]);
    expect(net.statuses).toEqual({ "(unlabelled)": 1 });
  });
});

describe("reconcileFigureDate", () => {
  it("reconciles the observed 2026-10-30 BB55103 day exactly", () => {
    const day = dayOf("10/30/2026 Thursday", 960000, 0);
    const result = reconcileFigureDate(day, [
      winningWager(320000),
      winningWager(400000),
      winningWager(240000),
    ]);
    expect(day.figureDate).toBe("2026-10-30");
    expect(result.performanceNetCents).toBe(960000);
    expect(result.wagerNetCents).toBe(960000);
    expect(result.deltaCents).toBe(0);
    expect(result.reconciled).toBe(true);
    expect(result.statuses).toEqual({ W: 3 });
  });

  it("reports a signed delta instead of smoothing a mismatch", () => {
    const day = dayOf("10/30/2026 Thursday", 960000, 0);
    const result = reconcileFigureDate(day, [winningWager(950000)]);
    expect(result.deltaCents).toBe(-10000);
    expect(result.reconciled).toBe(false);
  });

  it("treats a day with no returned wagers as fully unmatched, not as zero", () => {
    const day = dayOf("11/06/2026 Friday", 0, 880000);
    const result = reconcileFigureDate(day, []);
    expect(result.performanceNetCents).toBe(-880000);
    expect(result.wagerNetCents).toBe(0);
    expect(result.deltaCents).toBe(880000);
    expect(result.reconciled).toBe(false);
    expect(result.wagerRows).toBe(0);
  });
});

describe("reconcilePerformanceDays", () => {
  it("sorts chronologically and totals signed and absolute deltas separately", () => {
    const late = dayOf("11/06/2026 Friday", 0, 880000);
    const early = dayOf("10/30/2026 Thursday", 960000, 0);
    const wagers = new Map<string, readonly WagerMoneyRow[]>([
      ["2026-10-30", [winningWager(960000)]],
      ["2026-11-06", [{ AmountWon: 0, AmountLost: 870000, WagerStatus: "L" }]],
    ]);

    const reconciliation = reconcilePerformanceDays([late, early], wagers);
    expect(reconciliation.days.map((day) => day.figureDate)).toEqual([
      "2026-10-30",
      "2026-11-06",
    ]);
    expect(reconciliation.totals).toEqual({
      days: 2,
      reconciledDays: 1,
      mismatchedDays: 1,
      totalDeltaCents: 10000,
      totalAbsoluteDeltaCents: 10000,
      totalWagerRows: 2,
    });
  });

  it("counts only the days it was given, so a partial drill-down cannot read as complete", () => {
    const reconciliation = reconcilePerformanceDays(
      [dayOf("10/30/2026 Thursday", 960000, 0)],
      new Map<string, readonly WagerMoneyRow[]>(),
    );
    expect(reconciliation.totals.days).toBe(1);
    expect(reconciliation.totals.reconciledDays).toBe(0);
  });
});
