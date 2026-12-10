/** Section 8 of domain-branded-types.ts: entity identifiers keyed on per-brand unique symbols. */
export const DOMAIN_BRANDED_ENTITY_IDS = `// ============================================================================
// ENTITY IDENTIFIERS KEYED ON PER-BRAND UNIQUE SYMBOLS
// ============================================================================

// Each of these keys its brand on its own module-private \`unique symbol\` instead of a
// \`Brand<T, "Tag">\` string tag: nothing outside this module can name the key, so no other
// module can mint an identical type by repeating the tag, and the three are pairwise (and
// against every \`Brand<>\` identifier) non-assignable.
declare const wagerIdBrand: unique symbol;
declare const eventIdBrand: unique symbol;
declare const traceIdBrand: unique symbol;

/** Fantasy402 \`WagerNumber\`: the per-wager key inside a ticket, as a decimal digit string. */
export type WagerId = string & { readonly [wagerIdBrand]: true };

export function isWagerId(value: unknown): value is WagerId {
  return typeof value === "string" && /^\\d+$/.test(value);
}

export function wagerId(raw: string | number): WagerId {
  const text = String(raw).trim();
  if (!/^\\d+$/.test(text)) {
    throw new TypeError(\`WagerId must be a non-empty digit string: '\${raw}'\`);
  }
  return text as WagerId;
}

/** Feed event id: the unsigned 32-bit \`@id\` stored in \`eventId32Col\`. */
export type EventId = number & { readonly [eventIdBrand]: true };

export function isEventId(value: unknown): value is EventId {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 0xffff_ffff
  );
}

export function eventId(raw: number): EventId {
  if (!isEventId(raw)) {
    throw new RangeError(\`EventId must be an integer in 0..2^32-1: \${raw}\`);
  }
  return raw;
}

/** Trace id from \`Bun.randomUUIDv7()\` (\`withTrace\`, \`probe_log.trace_id\`): a canonical UUID. */
export type TraceId = string & { readonly [traceIdBrand]: true };

const TRACE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isTraceId(value: unknown): value is TraceId {
  return typeof value === "string" && TRACE_ID_PATTERN.test(value);
}

export function traceId(raw: string): TraceId {
  const text = raw.trim().toLowerCase();
  if (!TRACE_ID_PATTERN.test(text)) {
    throw new TypeError(\`TraceId must be a canonical UUID: '\${raw}'\`);
  }
  return text as TraceId;
}
`;
