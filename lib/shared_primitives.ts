/**
 * @file lib/shared_primitives.ts
 * @description Canonical shared runtime primitives (`isRecord`, `sha256Hex`, `errorMessage`,
 * `escapeRegExp`, `escapeMarkdownTableCell`,
 * `escapeCsvCell`, `escapeXmlText`, `trimmedTextOrNull`, `trimmedText`, `scalarTextOrNull`,
 * `isTimeoutOrAbortError`) so desk modules share one implementation instead of duplicating
 * local copies.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sha256Hex(input: string | Uint8Array | ArrayBuffer): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex");
}

/** `Error#message` for an `Error`, otherwise `String(error)`. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Escapes every RegExp metacharacter so `value` matches literally inside `new RegExp(...)`. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Makes `value` safe inside one Markdown table cell: escapes `|` and joins lines with a space. */
export function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** RFC 4180 cell: quoted (with `"` doubled) only when it contains `"`, `,`, `\n` or `\r`. */
export function escapeCsvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * XML text-node and attribute escape: all five predefined entities, `'` as `&apos;` (not the
 * `&#x27;` that `Bun.escapeHTML` emits), so committed SVGs and XMP packets keep their bytes.
 */
export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** A string trimmed, or `null` when it is not a string or is blank after trimming. */
export function trimmedTextOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** A string trimmed, or `""` when it is not a string. */
export function trimmedText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A non-blank trimmed string, or a finite number as its `String()`; otherwise `null`. */
export function scalarTextOrNull(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/** True for an `Error` named `TimeoutError` (`AbortSignal.timeout`) or `AbortError`. */
export function isTimeoutOrAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}
