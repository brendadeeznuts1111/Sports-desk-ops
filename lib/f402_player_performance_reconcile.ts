/**
 * @file lib/f402_player_performance_reconcile.ts
 * @description Daily reconciliation between the manager performance series and the graded
 * ticket ledger for the same figure date.
 *
 * Wire facts this rests on:
 * - `getPerformancePlayer` rows are `{ Date: "MM/DD/YYYY Weekday", Won, Lost }` in cents with
 *   `Won`/`Lost` non-negative, so the customer net is `Won - Lost`
 *   (`lib/f402_player_performance.ts`, observed 2026-11-13).
 * - `getWagersByFigureDate` rows carry `AmountWon` as settled PROFIT in cents and `AmountLost` as
 *   the settled stake in cents (`lib/customer_wager_artifacts.ts`), so the same day's customer net
 *   is `Σ AmountWon - Σ AmountLost` over DISTINCT wagers.
 * - A parlay ticket repeats one row per leg and repeats the ticket-level money on every leg.
 *   Observed 2026-11-28 on BRT106/2026-11-24: 26 rows, 22 distinct `(TicketNumber, WagerNumber)`,
 *   one five-leg ticket carrying `AmountLost 150000` five times. Raw row sum gave 1,425,000¢
 *   against the performance row's 2,025,000¢; deduping to ticket+wager reproduced 2,025,000¢, and
 *   the same dedupe reproduced 2026-11-25 (−6,750,000¢) and 2026-11-26 (−380,000¢) exactly.
 * - Validated 2026-11-28 on BB55103 / 2026-10-30: 3 winning wagers, `Σ AmountWon = 960000` cents,
 *   equals that day's performance `Won` (960000) with `Lost` 0.
 *
 * A mismatch is reported as a signed delta, never smoothed: the caller decides whether the cause
 * is an open/pending wager, a graded row missing from the ticket read, or a figure-date cutover.
 */
import type { ParsedPerformancePlayerDay } from "./f402_figure_date_enricher.ts";

/**
 * The money/status shape this module reads. Structural, not nominal: a `FigureDateWager`
 * satisfies it, and the tests can hand it a malformed record without lying to the compiler.
 */
export interface WagerMoneyRow {
  readonly AmountWon?: unknown;
  readonly AmountLost?: unknown;
  readonly WagerStatus?: unknown;
  readonly TicketNumber?: unknown;
  readonly WagerNumber?: unknown;
}

/** A figure date's ticket-side net, plus the shape facts needed to judge it. */
export interface WagerDayNet {
  readonly wagerWonCents: number;
  readonly wagerLostCents: number;
  readonly wagerNetCents: number;
  /** Rows read from the response, before ticket+wager dedupe. */
  readonly rawRows: number;
  /** Rows skipped because the same `(TicketNumber, WagerNumber)` was already counted. */
  readonly duplicateRows: number;
  /** Rows with no usable ticket/wager key; each is counted, never deduped. */
  readonly unkeyedRows: number;
  /** Distinct wagers counted into the money sums. */
  readonly wagerRows: number;
  /** `WagerStatus` counts as sent (`W`, `L`, `P`, …); `(unlabelled)` when the field is empty. */
  readonly statuses: Readonly<Record<string, number>>;
  /** Rows whose `AmountWon` and `AmountLost` are both zero (open, pushed on a no-action basis). */
  readonly zeroAmountRows: number;
  /** Rows whose money fields are not a finite number/numeric string; excluded from the sums. */
  readonly unreadableAmountRows: number;
}

export interface FigureDateReconciliation extends WagerDayNet {
  readonly figureDate: string;
  /** `Won - Lost` from the performance series, in cents. */
  readonly performanceNetCents: number;
  /** `wagerNetCents - performanceNetCents`; `0` means the day reconciled exactly. */
  readonly deltaCents: number;
  readonly reconciled: boolean;
}

export interface ReconciliationTotals {
  readonly days: number;
  readonly reconciledDays: number;
  readonly mismatchedDays: number;
  /** Signed sum of every day's delta; offsetting mismatches can net to zero, so read it with the absolute. */
  readonly totalDeltaCents: number;
  /** Σ |delta|; the honest mismatch magnitude. */
  readonly totalAbsoluteDeltaCents: number;
  readonly totalWagerRows: number;
}

export interface PerformanceReconciliation {
  /** Chronological (oldest first), one entry per performance day the caller supplied. */
  readonly days: readonly FigureDateReconciliation[];
  readonly totals: ReconciliationTotals;
}

/** Read a wire money field (`number` or numeric `string`) as integer cents, or `null`. */
export function readWireCents(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.round(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? Math.round(parsed) : null;
  }
  return null;
}

function statusOf(wager: WagerMoneyRow): string {
  const raw =
    typeof wager.WagerStatus === "string" ? wager.WagerStatus.trim() : "";
  return raw === "" ? "(unlabelled)" : raw;
}

/** `TicketNumber|WagerNumber` when both are present, else `null` (counted, never deduped). */
function wagerKey(wager: WagerMoneyRow): string | null {
  const ticket = wager.TicketNumber;
  const wagerNumber = wager.WagerNumber;
  const ticketText =
    typeof ticket === "number" || typeof ticket === "string"
      ? String(ticket).trim()
      : "";
  const wagerText =
    typeof wagerNumber === "number" || typeof wagerNumber === "string"
      ? String(wagerNumber).trim()
      : "";
  return ticketText !== "" && wagerText !== ""
    ? `${ticketText}|${wagerText}`
    : null;
}

/** Sum one figure date's ticket rows and describe them. */
export function summarizeWagerDay(
  wagers: readonly WagerMoneyRow[],
): WagerDayNet {
  let wagerWonCents = 0;
  let wagerLostCents = 0;
  let zeroAmountRows = 0;
  let unreadableAmountRows = 0;
  let duplicateRows = 0;
  let unkeyedRows = 0;
  let wagerRows = 0;
  const seen = new Set<string>();
  const statusCounts = new Map<string, number>();

  for (const wager of wagers) {
    const key = wagerKey(wager);
    if (key === null) {
      unkeyedRows += 1;
    } else if (seen.has(key)) {
      // A parlay leg repeats the ticket-level money; count the ticket once.
      duplicateRows += 1;
      continue;
    } else {
      seen.add(key);
    }
    wagerRows += 1;

    const status = statusOf(wager);
    statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);

    const wonCents = readWireCents(wager.AmountWon);
    const lostCents = readWireCents(wager.AmountLost);
    if (wonCents === null || lostCents === null) {
      unreadableAmountRows += 1;
      continue;
    }
    if (wonCents === 0 && lostCents === 0) zeroAmountRows += 1;
    wagerWonCents += wonCents;
    wagerLostCents += lostCents;
  }

  const statuses: Record<string, number> = {};
  for (const [status, count] of statusCounts) statuses[status] = count;

  return {
    wagerWonCents,
    wagerLostCents,
    wagerNetCents: wagerWonCents - wagerLostCents,
    rawRows: wagers.length,
    duplicateRows,
    unkeyedRows,
    wagerRows,
    statuses,
    zeroAmountRows,
    unreadableAmountRows,
  };
}

/** Reconcile one performance day against that figure date's ticket rows. */
export function reconcileFigureDate(
  day: ParsedPerformancePlayerDay,
  wagers: readonly WagerMoneyRow[],
): FigureDateReconciliation {
  const wagerNet = summarizeWagerDay(wagers);
  const performanceNetCents: number = day.customerNetCents;
  const deltaCents = wagerNet.wagerNetCents - performanceNetCents;
  return {
    figureDate: day.figureDate,
    performanceNetCents,
    ...wagerNet,
    deltaCents,
    reconciled: deltaCents === 0,
  };
}

/**
 * Reconcile a caller-selected set of days. Only the days passed are counted, so a partial
 * drill-down cannot report "31/31 reconciled" for days it never fetched.
 */
export function reconcilePerformanceDays(
  performanceDays: readonly ParsedPerformancePlayerDay[],
  wagersByFigureDate: ReadonlyMap<string, readonly WagerMoneyRow[]>,
): PerformanceReconciliation {
  const days = [...performanceDays]
    .sort((a, b) => a.figureDate.localeCompare(b.figureDate))
    .map((day) =>
      reconcileFigureDate(day, wagersByFigureDate.get(day.figureDate) ?? []),
    );

  let reconciledDays = 0;
  let mismatchedDays = 0;
  let totalDeltaCents = 0;
  let totalAbsoluteDeltaCents = 0;
  let totalWagerRows = 0;
  for (const day of days) {
    if (day.reconciled) reconciledDays += 1;
    else mismatchedDays += 1;
    totalDeltaCents += day.deltaCents;
    totalAbsoluteDeltaCents += Math.abs(day.deltaCents);
    totalWagerRows += day.wagerRows;
  }

  return {
    days,
    totals: {
      days: days.length,
      reconciledDays,
      mismatchedDays,
      totalDeltaCents,
      totalAbsoluteDeltaCents,
      totalWagerRows,
    },
  };
}
