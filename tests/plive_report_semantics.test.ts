import { describe, expect, test } from "bun:test";

import {
  actionAmountOf,
  bookProfitFromPlayerNet,
  playerNetFromBookProfit,
  readBetReportTicket,
  readSummaryReportRow,
  rollUpBetReportTickets,
  type ActionCents,
  type BetReportTicketWire,
  type PlayerNetCents,
  type SummaryReportRowWire,
  type TicketStakeCents,
  type ToWinCents,
} from "../lib/plive_report_semantics.ts";

// Synthetic fixtures only: ids are made up, amounts are chosen for easy arithmetic.
// Straight bet at -110: stake 110.00 to win 100.00, player wins => player +100.00.
const STRAIGHT_WON: BetReportTicketWire = {
  betGroupId: "T-STRAIGHT",
  bet: "110.00",
  betGroupToWin: "100.00",
  betGroupResult: "100.00",
};
// 3-leg parlay, $30 stake to win $180, player loses => player -30.00. Ticket values repeat per leg.
const PARLAY_LOST_LEGS: readonly BetReportTicketWire[] = [1, 2, 3].map(() => ({
  betGroupId: "T-PARLAY",
  bet: "30.00",
  betGroupToWin: "180.00",
  betGroupResult: "-30.00",
}));
// Underdog straight: stake 50.00 to win 120.00, graded push => result 0.
const UNDERDOG_PUSH: BetReportTicketWire = {
  betGroupId: "T-DOG",
  bet: "50.00",
  betGroupToWin: "120.00",
  betGroupResult: "-0",
};
const PENDING: BetReportTicketWire = {
  betGroupId: "T-OPEN",
  bet: "20.00",
  betGroupToWin: "20.00",
  betGroupResult: null,
};

const cents = (n: number) => BigInt(n);

describe("getBetReport ticket reading", () => {
  test("`bet` is the ticket stake and action is min(stake, toWin)", () => {
    const ticket = readBetReportTicket(STRAIGHT_WON);
    expect(ticket.ticketStake).toBe(cents(11_000) as TicketStakeCents);
    expect(ticket.toWin).toBe(cents(10_000) as ToWinCents);
    // stake 110.00 > toWin 100.00, so the action amount is the smaller to-win.
    expect(ticket.actionAmount).toBe(cents(10_000) as ActionCents);
    expect(ticket.ticketStake).not.toBe(ticket.actionAmount);
  });

  test("action equals the stake when stake <= toWin", () => {
    const ticket = readBetReportTicket(UNDERDOG_PUSH);
    expect(ticket.ticketStake).toBe(cents(5_000) as TicketStakeCents);
    expect(ticket.actionAmount).toBe(cents(5_000) as ActionCents);
  });

  test("betGroupResult is player-positive; bookProfit is its negation", () => {
    const won = readBetReportTicket(STRAIGHT_WON);
    expect(won.playerNet).toBe(cents(10_000) as PlayerNetCents);
    expect(won.bookProfit).toBe(cents(-10_000) as never);

    const lost = readBetReportTicket(
      PARLAY_LOST_LEGS[0] as BetReportTicketWire,
    );
    expect(lost.playerNet).toBe(cents(-3_000) as PlayerNetCents);
    expect(lost.bookProfit).toBe(cents(3_000) as never);
  });

  test("a graded push (-0) is zero on both sides; ungraded is null on both", () => {
    const push = readBetReportTicket(UNDERDOG_PUSH);
    expect(push.playerNet).toBe(0n as PlayerNetCents);
    expect(push.bookProfit).toBe(0n as never);
    const open = readBetReportTicket(PENDING);
    expect(open.playerNet).toBeNull();
    expect(open.bookProfit).toBeNull();
  });

  test("sign helpers are exact inverses", () => {
    for (const n of [-12_345n, 0n, 7n, 10_000n]) {
      const net = n as PlayerNetCents;
      expect(playerNetFromBookProfit(bookProfitFromPlayerNet(net))).toBe(net);
    }
    expect(bookProfitFromPlayerNet(500n as PlayerNetCents)).toBe(
      -500n as never,
    );
  });

  test("actionAmountOf takes the smaller side", () => {
    expect(actionAmountOf(100n as TicketStakeCents, 40n as ToWinCents)).toBe(
      40n as ActionCents,
    );
    expect(actionAmountOf(40n as TicketStakeCents, 100n as ToWinCents)).toBe(
      40n as ActionCents,
    );
    expect(actionAmountOf(40n as TicketStakeCents, 40n as ToWinCents)).toBe(
      40n as ActionCents,
    );
  });

  test("rejects a row with no betGroupId or a negative stake", () => {
    expect(() =>
      readBetReportTicket({ ...STRAIGHT_WON, betGroupId: "" }),
    ).toThrow(/betGroupId/);
    expect(() => readBetReportTicket({ ...STRAIGHT_WON, bet: "-1" })).toThrow(
      /ticket stake/,
    );
  });
});

describe("rollUpBetReportTickets", () => {
  test("a 3-leg parlay is one ticket: stake, toWin and result are counted once", () => {
    const totals = rollUpBetReportTickets(PARLAY_LOST_LEGS);
    expect(totals.ticketCount).toBe(1);
    expect(totals.legRowCount).toBe(3);
    expect(totals.ticketStake).toBe(cents(3_000) as TicketStakeCents);
    expect(totals.toWin).toBe(cents(18_000) as ToWinCents);
    expect(totals.actionAmount).toBe(cents(3_000) as ActionCents);
    expect(totals.playerNet).toBe(cents(-3_000) as PlayerNetCents);
    expect(totals.bookProfit).toBe(cents(3_000) as never);
  });

  test("mixed straight + parlay + push + pending totals", () => {
    const totals = rollUpBetReportTickets([
      STRAIGHT_WON,
      ...PARLAY_LOST_LEGS,
      UNDERDOG_PUSH,
      PENDING,
    ]);
    expect(totals.ticketCount).toBe(4);
    expect(totals.legRowCount).toBe(6);
    expect(totals.gradedTicketCount).toBe(3);
    // stakes 110 + 30 + 50 + 20
    expect(totals.ticketStake).toBe(cents(21_000) as TicketStakeCents);
    // action 100 + 30 + 50 + 20
    expect(totals.actionAmount).toBe(cents(20_000) as ActionCents);
    // toWin 100 + 180 + 120 + 20
    expect(totals.toWin).toBe(cents(42_000) as ToWinCents);
    // player: +100 - 30 + 0 (pending excluded) => book -70
    expect(totals.playerNet).toBe(cents(7_000) as PlayerNetCents);
    expect(totals.bookProfit).toBe(cents(-7_000) as never);
  });

  test("summing leg rows without dedupe would overstate: guard the difference", () => {
    const naiveStake = PARLAY_LOST_LEGS.length * 3_000;
    const totals = rollUpBetReportTickets(PARLAY_LOST_LEGS);
    expect(Number(totals.ticketStake)).not.toBe(naiveStake);
  });

  test("legs of one ticket that disagree throw instead of being merged", () => {
    expect(() =>
      rollUpBetReportTickets([
        PARLAY_LOST_LEGS[0] as BetReportTicketWire,
        { ...(PARLAY_LOST_LEGS[1] as BetReportTicketWire), bet: "31.00" },
      ]),
    ).toThrow(/disagree/);
    expect(() =>
      rollUpBetReportTickets([
        PARLAY_LOST_LEGS[0] as BetReportTicketWire,
        {
          ...(PARLAY_LOST_LEGS[1] as BetReportTicketWire),
          betGroupResult: "30.00",
        },
      ]),
    ).toThrow(/disagree/);
  });

  test("repeated legs with byte-identical raw values total the same as parsing every leg", () => {
    const legs = (n: number): BetReportTicketWire[] =>
      Array.from({ length: n }, () => ({
        betGroupId: "T-MANY",
        bet: "30.00",
        betGroupToWin: "180.00",
        betGroupResult: "-30.00",
      }));
    const many = rollUpBetReportTickets(legs(25));
    expect(many.ticketCount).toBe(1);
    expect(many.legRowCount).toBe(25);
    expect({ ...many, legRowCount: 0 }).toEqual({
      ...rollUpBetReportTickets(legs(1)),
      legRowCount: 0,
    });
  });

  test("legs written differently but equal in cents are one ticket, not a disagreement", () => {
    const first = PARLAY_LOST_LEGS[0] as BetReportTicketWire;
    const totals = rollUpBetReportTickets([
      first,
      { ...first, bet: "30.000" },
      { ...first, betGroupToWin: "180.0", betGroupResult: "-30" },
      { ...first, bet: 30, betGroupToWin: 180, betGroupResult: -30 },
      first,
    ]);
    expect(totals.ticketCount).toBe(1);
    expect(totals.legRowCount).toBe(5);
    expect(totals.ticketStake).toBe(cents(3_000) as TicketStakeCents);
    expect(totals.toWin).toBe(cents(18_000) as ToWinCents);
    expect(totals.playerNet).toBe(cents(-3_000) as PlayerNetCents);
  });

  test("legs that differ in cents still throw, wherever the leg sits and whatever the first leg matched", () => {
    const first = PARLAY_LOST_LEGS[0] as BetReportTicketWire;
    for (const odd of [
      { bet: "31.00" },
      { betGroupToWin: "181.00" },
      { betGroupResult: "-31.00" },
      { betGroupResult: null }, // graded on one leg, ungraded on another
      { betGroupResult: "" },
      { bet: "30.00", betGroupResult: "30.00" }, // sign flip
    ]) {
      expect(() =>
        rollUpBetReportTickets([first, first, first, { ...first, ...odd }]),
      ).toThrow(/disagree/);
      // A disagreeing leg right after an equal-cents-but-differently-formatted one.
      expect(() =>
        rollUpBetReportTickets([
          first,
          { ...first, bet: "30.000" },
          { ...first, ...odd },
        ]),
      ).toThrow(/disagree/);
    }
  });

  test("a repeated raw value that cannot parse is still rejected on the first leg", () => {
    const bad: BetReportTicketWire = {
      betGroupId: "T-BAD",
      bet: "abc",
      betGroupToWin: "10.00",
      betGroupResult: null,
    };
    expect(() => rollUpBetReportTickets([bad, bad])).toThrow();
    // A later leg with an unparseable value that differs from the first leg also throws.
    expect(() =>
      rollUpBetReportTickets([
        PARLAY_LOST_LEGS[0] as BetReportTicketWire,
        { ...(PARLAY_LOST_LEGS[0] as BetReportTicketWire), bet: "abc" },
      ]),
    ).toThrow();
    // A later leg with a missing betGroupId is never skipped by the fast path.
    expect(() =>
      rollUpBetReportTickets([
        PARLAY_LOST_LEGS[0] as BetReportTicketWire,
        { ...(PARLAY_LOST_LEGS[0] as BetReportTicketWire), betGroupId: "" },
      ]),
    ).toThrow(/betGroupId/);
  });

  test("an empty report totals to zero", () => {
    const totals = rollUpBetReportTickets([]);
    expect(totals.ticketCount).toBe(0);
    expect(totals.bookProfit).toBe(0n as never);
  });
});

describe("summary-report row reading", () => {
  // Summary row for the synthetic straight (won) + parlay (lost) + push, as the book sees it.
  const SUMMARY: SummaryReportRowWire = {
    bet: 180, // action: 100 + 30 + 50
    risk: 190, // stake: 110 + 30 + 50
    toWin: 400, // 100 + 180 + 120
    profit: -70, // book-positive: player net +70
    legCount: "5",
    wagerCount: 3,
  };

  test("risk is the stake, bet is the action, profit is book-positive", () => {
    const row = readSummaryReportRow(SUMMARY);
    expect(row.ticketStake).toBe(cents(19_000) as TicketStakeCents);
    expect(row.actionAmount).toBe(cents(18_000) as ActionCents);
    expect(row.toWin).toBe(cents(40_000) as ToWinCents);
    expect(row.bookProfit).toBe(cents(-7_000) as never);
    expect(row.legCount).toBe(5);
    expect(row.wagerCount).toBe(3);
  });

  test("a summary row reconciles with the ticket roll-up of the same tickets", () => {
    const totals = rollUpBetReportTickets([
      STRAIGHT_WON,
      ...PARLAY_LOST_LEGS,
      UNDERDOG_PUSH,
    ]);
    const row = readSummaryReportRow(SUMMARY);
    expect(row.ticketStake).toBe(totals.ticketStake);
    expect(row.actionAmount).toBe(totals.actionAmount);
    expect(row.toWin).toBe(totals.toWin);
    expect(row.bookProfit).toBe(totals.bookProfit);
    // The raw numbers are NOT interchangeable: summary `bet` != ticket `bet` sum.
    expect(row.actionAmount).not.toBe(totals.ticketStake);
  });

  test("wagerCount keeps fractional parlay shares; legCount stays a count", () => {
    const row = readSummaryReportRow({
      ...SUMMARY,
      wagerCount: 0.3333,
      legCount: "1",
    });
    expect(row.wagerCount).toBe(0.3333);
    expect(row.legCount).toBe(1);
  });

  test("float noise on money is truncated to 3 dp then rounded to cents", () => {
    const row = readSummaryReportRow({
      ...SUMMARY,
      profit: -2615.3200000000002,
    });
    expect(row.bookProfit).toBe(cents(-261_532) as never);
  });

  test("rejects a numeric legCount, bad wagerCount and non-number money", () => {
    expect(() =>
      readSummaryReportRow({ ...SUMMARY, legCount: 5 as unknown as string }),
    ).toThrow(/legCount/);
    expect(() => readSummaryReportRow({ ...SUMMARY, legCount: "2.5" })).toThrow(
      /legCount/,
    );
    expect(() => readSummaryReportRow({ ...SUMMARY, wagerCount: -1 })).toThrow(
      /wagerCount/,
    );
    expect(() =>
      readSummaryReportRow({ ...SUMMARY, wagerCount: Number.NaN }),
    ).toThrow(/wagerCount/);
    expect(() =>
      readSummaryReportRow({ ...SUMMARY, risk: "190" as unknown as number }),
    ).toThrow(/risk/);
    expect(() => readSummaryReportRow({ ...SUMMARY, risk: -1 })).toThrow(
      /ticket stake/,
    );
  });
});

describe("type-level separation", () => {
  test("branded amounts do not mix", () => {
    const stake = 10n as TicketStakeCents;
    const action = 10n as ActionCents;
    // @ts-expect-error a ticket stake is not an action amount
    const wrongAction: ActionCents = stake;
    // @ts-expect-error an action amount is not a ticket stake
    const wrongStake: TicketStakeCents = action;
    // @ts-expect-error a player-positive result is not a book-positive profit
    bookProfitFromPlayerNet(bookProfitFromPlayerNet(5n as PlayerNetCents));
    expect([wrongAction, wrongStake]).toHaveLength(2);
  });
});
