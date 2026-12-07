/**
 * @file lib/shared_primitives.ts
 * @description Canonical shared runtime primitives (`isRecord`, `sha256Hex`) so desk modules
 * share one type guard and one synchronous SHA-256 helper instead of duplicating local copies.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sha256Hex(input: string | Uint8Array | ArrayBuffer): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex");
}
