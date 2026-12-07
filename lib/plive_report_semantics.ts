/**
 * @file lib/plive_report_semantics.ts
 * @description Typed, sign-explicit readings of the two Manager Tools money reports.
 *
 * The two reports reuse names with different meanings:
 *
 * | concept            | `getBetReport` row (`POST ajax.php`)            | `summary-report` row (`GET reports/?kind=summary-report`) |
 * | ------------------ | ----------------------------------------------- | --------------------------------------------------------- |
 * | ticket stake       | `bet`                                           | `risk`                                                    |
 * | action amount      | (not sent; derive `min(stake, toWin)`)          | `bet`                                                     |
 * | to-win             | `betGroupToWin`                                 | `toWin`                                                   |
 * | net result         | `betGroupResult`, **player-positive**           | `profit`, **book-positive** (`= -sum(betGroupResult)`)    |
 * | leg / wager counts | one row per leg                                 | `legCount` numeric string; `wagerCount` number (parlays split 1/n) |
 *
 * So `bet` is a stake in one report and an action amount in the other, and the result sign flips.
 * Every amount here is a branded integer-cents bigint with a name that states its meaning, so a
 * stake cannot be passed where an action is expected and a player-positive result cannot be
 * passed where a book-positive profit is expected without going through the conversion helpers.
 *
 * A ticket's `bet`, `betGroupToWin` and `betGroupResult` repeat verbatim on every leg row of
 * that ticket; roll up with `rollUpBetReportTickets`, which counts each `betGroupId` once.
 *
 * Pure functions only: no network, no session, no file access.
 */

import type { Brand } from "./brand.ts";
import { type Cents, parseCentsStrict } from "./gslive_tally_rollup.ts";

/** Ticket stake in cents: `getBetReport.bet`, `summary-report.risk`. Always >= 0. */
export type TicketStakeCents = Brand<Cents, "PliveTicketStakeCents">;
/** Ticket to-win in cents: `getBetReport.betGroupToWin`, `summary-report.toWin`. */
export type ToWinCents = Brand<Cents, "PliveToWinCents">;
/** Action amount in cents: `min(stake, toWin)`; `summary-report.bet`. */
export type ActionCents = Brand<Cents, "PliveActionCents">;
/** Net result from the **player's** side: `getBetReport.betGroupResult` (> 0 = player won). */
export type PlayerNetCents = Brand<Cents, "PlivePlayerNetCents">;
/** Profit from the **book's** side: `summary-report.profit` (> 0 = book won). */
export type BookProfitCents = Brand<Cents, "PliveBookProfitCents">;

/** The `getBetReport` fields this module reads (all dollar strings on the wire). */
export interface BetReportTicketWire {
  readonly betGroupId: string;
  /** Ticket stake. NOT the action amount. */
  readonly bet: unknown;
  readonly betGroupToWin: unknown;
  /** Player-positive net; `null`/absent/empty while the ticket is ungraded. */
  readonly betGroupResult?: unknown;
}

/** One `getBetReport` ticket (leg rows already collapsed), semantic names only. */
export interface BetReportTicket {
  readonly betGroupId: string;
  readonly ticketStake: TicketStakeCents;
  readonly toWin: ToWinCents;
  readonly actionAmount: ActionCents;
  /** `null` while ungraded. Player-positive. */
  readonly playerNet: PlayerNetCents | null;
  /** `null` while ungraded. Book-positive. Always `-playerNet`. */
  readonly bookProfit: BookProfitCents | null;
}

/** Totals over deduplicated tickets, named to line up with a `summary-report` row. */
export interface BetReportTotals {
  readonly ticketCount: number;
  readonly legRowCount: number;
  /** Compares with the sum of `summary-report.risk`. */
  readonly ticketStake: TicketStakeCents;
  /** Compares with the sum of `summary-report.bet`. */
  readonly actionAmount: ActionCents;
  /** Compares with the sum of `summary-report.toWin`. */
  readonly toWin: ToWinCents;
  /** Compares with the sum of `summary-report.profit` (graded tickets only). */
  readonly bookProfit: BookProfitCents;
  /** Graded-ticket sum of `betGroupResult` before the sign flip. */
  readonly playerNet: PlayerNetCents;
  readonly gradedTicketCount: number;
}

/** `summary-report` row as sent on the wire. Note `legCount` is a string. */
export interface SummaryReportRowWire {
  /** Action amount `min(stake, toWin)`, NOT the ticket stake. */
  readonly bet: number;
  /** Ticket stake. */
  readonly risk: number;
  readonly toWin: number;
  /** Book-positive. */
  readonly profit: number;
  /** Numeric string, e.g. `"3"`. */
  readonly legCount: string;
  /** Number; fractional (up to 4 dp) for parlays, which split 1/n per leg row. */
  readonly wagerCount: number;
}

/** `summary-report` row with semantic names. */
export interface SummaryReportRow {
  readonly ticketStake: TicketStakeCents;
  readonly actionAmount: ActionCents;
  readonly toWin: ToWinCents;
  readonly bookProfit: BookProfitCents;
  readonly legCount: number;
  readonly wagerCount: number;
}

/** `min(ticketStake, toWin)`: how `summary-report.bet` is built per ticket. */
export function actionAmountOf(
  ticketStake: TicketStakeCents,
  toWin: ToWinCents,
): ActionCents {
  return (ticketStake < toWin ? ticketStake : toWin) as unknown as ActionCents;
}

/** Player-positive result to book-positive profit (negation; `0n` stays `0n`). */
export function bookProfitFromPlayerNet(net: PlayerNetCents): BookProfitCents {
  return (0n - net) as BookProfitCents;
}

/** Book-positive profit to player-positive result (negation; inverse of the above). */
export function playerNetFromBookProfit(
  profit: BookProfitCents,
): PlayerNetCents {
  return (0n - profit) as PlayerNetCents;
}

function absent(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "string" && value.trim() === "")
  );
}

function nonNegative<T extends Cents>(cents: Cents, label: string): T {
  if (cents < 0n) throw new Error(`plive: ${label} must be >= 0`);
  return cents as T;
}

/** Read one `getBetReport` row (or collapsed ticket) into semantic names. */
export function readBetReportTicket(row: BetReportTicketWire): BetReportTicket {
  if (typeof row.betGroupId !== "string" || row.betGroupId === "") {
    throw new Error("plive: getBetReport row has no betGroupId");
  }
  const ticketStake = nonNegative<TicketStakeCents>(
    parseCentsStrict(row.bet),
    "getBetReport bet (ticket stake)",
  );
  const toWin = nonNegative<ToWinCents>(
    parseCentsStrict(row.betGroupToWin),
    "getBetReport betGroupToWin",
  );
  const playerNet = absent(row.betGroupResult)
    ? null
    : (parseCentsStrict(row.betGroupResult) as PlayerNetCents);
  return {
    betGroupId: row.betGroupId,
    ticketStake,
    toWin,
    actionAmount: actionAmountOf(ticketStake, toWin),
    playerNet,
    bookProfit: playerNet === null ? null : bookProfitFromPlayerNet(playerNet),
  };
}

/** First leg of a ticket: its parsed reading plus the raw wire values it was parsed from. */
interface SeenTicket {
  readonly ticket: BetReportTicket;
  readonly rawBet: unknown;
  readonly rawToWin: unknown;
  readonly rawResult: unknown;
}

/**
 * Collapse leg rows to tickets and total them. Ticket-level values repeat on every leg row, so
 * each `betGroupId` is counted once; legs of one ticket that disagree on a ticket-level value
 * throw instead of being silently averaged or overwritten.
 */
export function rollUpBetReportTickets(
  rows: readonly BetReportTicketWire[],
): BetReportTotals {
  const tickets = new Map<string, SeenTicket>();
  for (const row of rows) {
    const seen =
      typeof row.betGroupId === "string"
        ? tickets.get(row.betGroupId)
        : undefined;
    // Fast path for the repeated leg rows of one ticket: the ticket-level fields are the very
    // same raw values the first leg parsed successfully, so re-parsing them could only give the
    // same cents (no new throw, no disagreement). Any difference in raw form, even one that
    // parses to equal cents (`"100.00"` vs `"100.000"`), takes the full parse-and-compare path.
    if (
      seen !== undefined &&
      row.bet === seen.rawBet &&
      row.betGroupToWin === seen.rawToWin &&
      row.betGroupResult === seen.rawResult
    ) {
      continue;
    }
    const ticket = readBetReportTicket(row);
    if (seen === undefined) {
      tickets.set(ticket.betGroupId, {
        ticket,
        rawBet: row.bet,
        rawToWin: row.betGroupToWin,
        rawResult: row.betGroupResult,
      });
    } else if (
      seen.ticket.ticketStake !== ticket.ticketStake ||
      seen.ticket.toWin !== ticket.toWin ||
      seen.ticket.playerNet !== ticket.playerNet
    ) {
      throw new Error(
        "plive: legs of one betGroupId disagree on stake, toWin or result",
      );
    }
  }
  let ticketStake = 0n;
  let actionAmount = 0n;
  let toWin = 0n;
  let playerNet = 0n;
  let gradedTicketCount = 0;
  for (const { ticket } of tickets.values()) {
    ticketStake += ticket.ticketStake;
    actionAmount += ticket.actionAmount;
    toWin += ticket.toWin;
    if (ticket.playerNet !== null) {
      playerNet += ticket.playerNet;
      gradedTicketCount += 1;
    }
  }
  return {
    ticketCount: tickets.size,
    legRowCount: rows.length,
    ticketStake: ticketStake as TicketStakeCents,
    actionAmount: actionAmount as ActionCents,
    toWin: toWin as ToWinCents,
    bookProfit: bookProfitFromPlayerNet(playerNet as PlayerNetCents),
    playerNet: playerNet as PlayerNetCents,
    gradedTicketCount,
  };
}

function summaryMoney(value: unknown, label: string): Cents {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`plive: summary-report ${label} must be a finite number`);
  }
  return parseCentsStrict(value);
}

/**
 * Read one `summary-report` row. `legCount` must be a numeric string and `wagerCount` a
 * non-negative number (not required to be an integer); anything else throws.
 */
export function readSummaryReportRow(
  row: SummaryReportRowWire,
): SummaryReportRow {
  if (typeof row.legCount !== "string" || !/^\d+$/.test(row.legCount)) {
    throw new Error("plive: summary-report legCount must be a numeric string");
  }
  if (
    typeof row.wagerCount !== "number" ||
    !Number.isFinite(row.wagerCount) ||
    row.wagerCount < 0
  ) {
    throw new Error(
      "plive: summary-report wagerCount must be a non-negative number",
    );
  }
  return {
    ticketStake: nonNegative<TicketStakeCents>(
      summaryMoney(row.risk, "risk"),
      "summary-report risk (ticket stake)",
    ),
    actionAmount: nonNegative<ActionCents>(
      summaryMoney(row.bet, "bet"),
      "summary-report bet (action amount)",
    ),
    toWin: nonNegative<ToWinCents>(
      summaryMoney(row.toWin, "toWin"),
      "summary-report toWin",
    ),
    bookProfit: summaryMoney(row.profit, "profit") as BookProfitCents,
    legCount: Number(row.legCount),
    wagerCount: row.wagerCount,
  };
}
