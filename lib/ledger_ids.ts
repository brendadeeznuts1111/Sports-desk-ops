import type { Brand } from "./brand.ts";

// Preserve source casing and leading zeroes on the wire. A stream wager
// number is distinct from both a customer login and a report ticket number.
export type LedgerCustomerId = Brand<string, "LedgerCustomerId">;
export type LedgerWagerId = Brand<string, "LedgerWagerId">;

export function ledgerCustomerId(raw: string): LedgerCustomerId {
  const value = raw.trim();
  if (!value) throw new TypeError("Empty ledger customer ID");
  return value as LedgerCustomerId;
}

export function ledgerWagerId(raw: string | number): LedgerWagerId {
  const value = String(raw).trim();
  if (!value) throw new TypeError("Empty ledger wager ID");
  return value as LedgerWagerId;
}
