import { isRecord } from "./shared_primitives.ts";

/** Validate report observations before publishing distinct ticket-wager money. */
class GradingReport {
  static reject(field: string): never {
    throw new Error(`ERR_LEDGER_GRADING_INVALID: ${field}`);
  }

  static readText(value: unknown, field: string): string {
    if (typeof value !== "string" || value.trim() === "")
      return GradingReport.reject(field);
    return value.trim();
  }

  static readCents(value: unknown, field: string): number {
    if (typeof value !== "string" || !/^[+-]?\d+(?:\.\d+)?$/.test(value.trim()))
      return GradingReport.reject(field);
    const cents = Number(value);
    if (!Number.isFinite(cents) || Math.abs(cents) > Number.MAX_SAFE_INTEGER)
      return GradingReport.reject(field);
    return cents;
  }

  static readTime(value: unknown, field: string): string {
    const time = GradingReport.readText(value, field);
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(time))
      return GradingReport.reject(field);
    const parsed = new Date(`${time.replace(" ", "T")}Z`);
    if (
      !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0, 19) !== time.replace(" ", "T").slice(0, 19)
    )
      return GradingReport.reject(field);
    return time.includes(".") ? time.padEnd(23, "0") : time;
  }

  static readRow(raw: unknown) {
    if (!isRecord(raw)) return GradingReport.reject("row");
    const ticket = GradingReport.readText(raw.TicketNumber, "TicketNumber");
    const wager = GradingReport.readText(raw.WagerNumber, "WagerNumber");
    if (!/^\d+$/.test(ticket) || !/^\d+$/.test(wager))
      return GradingReport.reject("identity");
    const customer = GradingReport.readText(
      raw.CustomerID,
      "CustomerID",
    ).toUpperCase();
    const status = GradingReport.readText(raw.WagerStatus, "WagerStatus");
    if (!/^[WLXP]$/.test(status)) return GradingReport.reject("WagerStatus");
    const amount = GradingReport.readCents(raw.Amount, "Amount");
    const stake = GradingReport.readCents(raw.AmountWagered, "AmountWagered");
    const freePlay = GradingReport.readText(raw.FreePlayFlag, "FreePlayFlag");
    if (freePlay !== "Y" && freePlay !== "N")
      return GradingReport.reject("FreePlayFlag");
    if (
      stake <= 0 ||
      (status === "W" && amount <= 0) ||
      (status === "L" && (amount > 0 || (amount === 0 && freePlay !== "Y"))) ||
      ((status === "X" || status === "P") && amount !== 0)
    )
      return GradingReport.reject("status amounts");
    const description = raw.Description;
    if (description !== undefined && typeof description !== "string")
      return GradingReport.reject("Description");
    return {
      TicketNumber: ticket,
      WagerNumber: wager,
      CustomerID: customer,
      WagerStatus: status,
      AmountWagered: stake,
      AmountWon: amount > 0 ? amount : 0,
      AmountLost: amount < 0 ? -amount : 0,
      FreePlayFlag: freePlay,
      WagerType: GradingReport.readText(raw.WagerType, "WagerType"),
      AcceptedDateTime: GradingReport.readTime(
        raw.AcceptedDateTime,
        "AcceptedDateTime",
      ),
      GradeDateTime: GradingReport.readTime(raw.GradeDateTime, "GradeDateTime"),
      ...(description === undefined ? {} : { Description: description }),
    };
  }
}

/** No wall-clock timestamp is converted into a claimed UTC observation time. */
export function normalizeGradingReport(input: unknown): {
  rows: Array<Record<string, unknown>>;
  accountCount: number;
  latestAcceptedDate: string | null;
  latestGradeTime: string | null;
} {
  if (!Array.isArray(input) || input.length > 1_000_000)
    return GradingReport.reject("report");
  // Boundary projection and final result use fixed-capacity arrays. Grouping
  // uses sorted typed indexes, without Map/Set or growing aggregation arrays.
  const projected = input.map(GradingReport.readRow);
  const indexes = new Uint32Array(input.length);
  let latestAcceptedDate: string | null = null;
  let latestGradeTime: string | null = null;
  for (let index = 0; index < input.length; index++) {
    const row = projected[index]!;
    indexes[index] = index;
    const accepted = row.AcceptedDateTime.slice(0, 10);
    const graded = row.GradeDateTime;
    if (latestAcceptedDate === null || accepted > latestAcceptedDate)
      latestAcceptedDate = accepted;
    if (latestGradeTime === null || graded > latestGradeTime)
      latestGradeTime = graded;
  }
  indexes.sort((left, right) => {
    const first = projected[left]!;
    const second = projected[right]!;
    return (
      first.TicketNumber.localeCompare(second.TicketNumber) ||
      first.WagerNumber.localeCompare(second.WagerNumber)
    );
  });
  const rows = projected.slice();
  let count = 0;
  let previous: (typeof projected)[number] | undefined;
  for (const index of indexes) {
    const row = projected[index]!;
    if (previous !== undefined && previous.TicketNumber === row.TicketNumber) {
      if (previous.CustomerID !== row.CustomerID)
        GradingReport.reject("ticket customer conflict");
      if (previous.WagerNumber === row.WagerNumber) {
        if (
          previous.WagerStatus !== row.WagerStatus ||
          previous.AmountWagered !== row.AmountWagered ||
          previous.AmountWon !== row.AmountWon ||
          previous.AmountLost !== row.AmountLost ||
          previous.FreePlayFlag !== row.FreePlayFlag ||
          previous.WagerType !== row.WagerType ||
          previous.AcceptedDateTime !== row.AcceptedDateTime
        )
          GradingReport.reject("repeated wager conflict");
        continue;
      }
    }
    rows[count++] = row;
    previous = row;
  }
  rows.length = count;
  indexes.sort((left, right) =>
    projected[left]!.CustomerID.localeCompare(projected[right]!.CustomerID),
  );
  let accountCount = 0;
  let previousCustomer: unknown;
  for (const index of indexes) {
    const customer = projected[index]!.CustomerID;
    if (customer !== previousCustomer) accountCount++;
    previousCustomer = customer;
  }
  return { rows, accountCount, latestAcceptedDate, latestGradeTime };
}
