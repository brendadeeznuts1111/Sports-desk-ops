/**
 * @file lib/plive_date_filter.ts
 * @description The one `dateFilterBy` contract for the Manager Tools `getBetReport` body.
 *
 * Live captures prove two body values: `calcTime` filters by grade time and `logTime` filters
 * by bet (placement) time. `betTime` is NOT a body value; it only appears as the SPA hash-route
 * parameter on `#/events/bet-history` links, so every body builder rejects it here instead of
 * sending it to the endpoint.
 *
 * Pure: no network, no session, no file access.
 */

export const BET_REPORT_DATE_FILTERS = ["calcTime", "logTime"] as const;

export type DateFilterBy = (typeof BET_REPORT_DATE_FILTERS)[number];

/** Body default when a builder is given no basis: grade time, as the bet-history view sends. */
export const DEFAULT_BET_REPORT_DATE_FILTER: DateFilterBy = "calcTime";

export class DateFilterByError extends Error {
  override readonly name = "DateFilterByError";
  readonly value: unknown;
  constructor(value: unknown, label: string) {
    super(
      `${label}: unknown dateFilterBy ${JSON.stringify(value) ?? String(value)}; expected ${BET_REPORT_DATE_FILTERS.join(" | ")}`,
    );
    this.value = value;
  }
}

/** True when `value` is a proven `getBetReport` `dateFilterBy` token. */
export function isDateFilterBy(value: unknown): value is DateFilterBy {
  return (
    typeof value === "string" &&
    (BET_REPORT_DATE_FILTERS as readonly string[]).includes(value)
  );
}

/**
 * Returns `value` when it is `calcTime` or `logTime`. `undefined` selects `fallback` only when
 * the caller names one; any other value (including `betTime`, `""` or `null`) throws.
 */
export function assertDateFilterBy(
  value: unknown,
  label = "getBetReport",
  fallback?: DateFilterBy,
): DateFilterBy {
  if (value === undefined && fallback !== undefined) return fallback;
  if (isDateFilterBy(value)) return value;
  throw new DateFilterByError(value, label);
}
