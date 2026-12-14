/** Strict report checks shared by the private ledger and live reconciliation. */
import { isRecord } from "./shared_primitives.ts";

export function isRawPendingReport(
  value: unknown,
): value is { Pending: unknown[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.Pending) &&
    Object.keys(value).length === 1
  );
}

export function pendingCents(value: unknown): number | null {
  const n =
    typeof value === "string" && /^\d+$/.test(value.trim())
      ? Number(value)
      : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// Deleted legs can retain P on both status fields. A refund or a settled
// amount also contradicts P, including when another leg looks open.
export function hasOpenAmounts(row: Record<string, unknown>) {
  return (
    !("DeleteDateTime" in row || "DeletedBy" in row) &&
    (row.AmountWon == null || pendingCents(row.AmountWon) === 0) &&
    (row.AmountLost == null || pendingCents(row.AmountLost) === 0) &&
    (row.AmountRefunded == null || pendingCents(row.AmountRefunded) === 0) &&
    (row.netResultCents === undefined || row.netResultCents === 0)
  );
}
