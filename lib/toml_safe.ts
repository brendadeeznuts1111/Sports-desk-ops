/**
 * TOML-safe projection helpers around `Bun.TOML.stringify`.
 *
 * TOML cannot represent `null` (stringify throws) and drops `undefined` object fields itself, but
 * throws on `undefined` array entries. Most report documents are JSON-shaped (nullable fields), so
 * they are projected first: null/undefined object fields are omitted, null/undefined array entries
 * are dropped. Values TOML can hold (strings, booleans, finite numbers, Temporal/Date, nested
 * objects/arrays) pass through unchanged.
 *
 * @file lib/toml_safe.ts
 */

const TOML_TEMPORAL_TAGS = new Set([
  "[object Temporal.Instant]",
  "[object Temporal.PlainDateTime]",
  "[object Temporal.PlainDate]",
  "[object Temporal.PlainTime]",
  "[object Temporal.ZonedDateTime]",
]);

/** Strip `null`/`undefined` entries because `Bun.TOML.stringify` rejects `null`. */
export function stripNullishForToml(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return value;
  if (TOML_TEMPORAL_TAGS.has(Object.prototype.toString.call(value))) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(stripNullishForToml).filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const cleaned = stripNullishForToml(entry);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  return value;
}

/**
 * Serialize an object as a TOML document (optionally prefixed with a `#` comment header). Throws a
 * TypeError when the sanitized top level is not a table, mirroring Bun.TOML.stringify's requirement.
 */
export function toTomlDocument(
  value: unknown,
  options: { readonly header?: string } = {},
): string {
  const cleaned = stripNullishForToml(value);
  if (
    cleaned === null ||
    cleaned === undefined ||
    typeof cleaned !== "object" ||
    Array.isArray(cleaned)
  ) {
    throw new TypeError(
      "toTomlDocument expects an object at the top level (a TOML document is a table)",
    );
  }
  const body = Bun.TOML.stringify(cleaned as Record<string, unknown>) ?? "";
  const text = body.endsWith("\n") ? body : `${body}\n`;
  const header = options.header?.trim();
  return header ? `# ${header}\n${text}` : text;
}
