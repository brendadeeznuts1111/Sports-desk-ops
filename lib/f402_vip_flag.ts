/**
 * @file lib/f402_vip_flag.ts
 * @description The one reading of the Fantasy402 `VIP` wire field. Raw `VIP` is a non-null string
 * (observed: numeric strings, space-padded); no capture yet pins its full value set, so the rule is
 * the one most readers here already used: trimmed, non-empty, not `"0"` and not `"false"`.
 * Booleans pass through and numbers are VIP when non-zero. Absent is never VIP.
 */
export function isF402VipFlag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value !== "string") return false;
  const text = value.trim();
  return text !== "" && text !== "0" && text.toLowerCase() !== "false";
}
