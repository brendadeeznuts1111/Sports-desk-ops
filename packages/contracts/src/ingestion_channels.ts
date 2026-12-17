/**
 * @file packages/contracts/src/ingestion_channels.ts
 * @description Runtime view of the token SSOT's `[ingestion.*]` channels for consumers that cannot
 * reach repo-root `design/` (the published package). `src/tokens.toml` is a byte copy of
 * `design/tokens.toml`; `scripts/sync_tokens.ts` refreshes it and
 * `tests/contracts_channel_ssot.test.ts` pins the pair.
 *
 * This module validates the copy at import time: the TOML is untrusted input at the package
 * boundary, so a missing surface/disposition/family, a duplicate `channel_id`, or a channel code
 * absent from `SIGNAL_CHANNEL_CODES` fails here rather than surfacing as a silent `"other"` pill.
 */

import rawTokens from "./tokens.loader.js";

/** `SOURCE_BRIDGE_IDS` in `design/domain-branded-types.ts` (values 0..2). */
export type SourceBridgeId2 = 0 | 1 | 2;

/** Where the ticket was placed. Narrower than the 6-bucket desk family. */
export const PLACEMENT_SURFACES = [
  "gslive",
  "gsbuilder",
  "internet",
  "live_cws",
  "cslevel2",
  "phone",
  "house_book",
  "unknown",
] as const;

export type PlacementSurface = (typeof PLACEMENT_SURFACES)[number];

/** Whether a channel's volume participates in the book. */
export const TICKET_DISPOSITIONS = [
  "counted",
  "alert_mirror",
  "blocked",
  "non_sports_drop",
  "control_plane",
] as const;

export type TicketDisposition = (typeof TICKET_DISPOSITIONS)[number];

/** Desk grouping: the pill the dashboard files a writer under. */
export const WRITER_FAMILIES = [
  "gslive",
  "gsbuilder",
  "internet",
  "alert",
  "blocked",
  "other",
] as const;

export type WriterFamily = (typeof WRITER_FAMILIES)[number];

/**
 * `channel_code` values the dashboard understands. Mirrors the generated `SignalChannelCode`;
 * `tests/contracts_channel_ssot.test.ts` compares both against the parsed SSOT. Adding a channel to
 * `tokens.toml` without deciding its desk family fails module init.
 */
export const SIGNAL_CHANNEL_CODES = [
  "ALERT",
  "BLOCKED",
  "CSLEVEL2",
  "GATEWAY",
  "GSBUILDER",
  "GSLIVE",
  "HOUSE",
  "Internet",
  "LIVEBETTINGCWS",
  "NON_SPORTS",
  "PHONE",
] as const;

export type SignalChannelCode = (typeof SIGNAL_CHANNEL_CODES)[number];

export interface IngestionChannelSpec {
  readonly channel_id: number;
  readonly channel_code: SignalChannelCode;
  readonly wire_aliases: readonly string[];
  readonly layer_id: string;
  readonly sla_tens_of_ms: number;
  readonly source_bridge_id: SourceBridgeId2;
  readonly surface: PlacementSurface;
  readonly disposition: TicketDisposition;
  readonly family: WriterFamily;
}

function fail(message: string): never {
  throw new Error(`[contracts] tokens.toml: ${message}`);
}

function asIngestionRecord(
  value: unknown,
  field: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${field} must be a table`);
  }
  return value as Record<string, unknown>;
}

function oneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof value !== "string") fail(`${field} must be a string`);
  for (const candidate of allowed) {
    if (candidate === value) return candidate;
  }
  fail(
    `${field} must be one of ${allowed.join("|")} (got ${JSON.stringify(value)})`,
  );
}

function int(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    fail(`${field} must be an integer (got ${String(value)})`);
  }
  if (value < min || value > max) {
    fail(`${field} must be in [${min}, ${max}] (got ${value})`);
  }
  return value;
}

function stringArray(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(`${field} must be a non-empty string[]`);
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      fail(`${field}[${i}] must be a non-empty string`);
    }
    out.push(item);
  }
  return out;
}

function bridgeId(value: unknown, field: string): SourceBridgeId2 {
  const id = int(value, 0, 2, field);
  return id === 0 || id === 1 || id === 2
    ? id
    : fail(`${field} must be 0, 1 or 2`);
}

function parseSpec(key: string, value: unknown): IngestionChannelSpec {
  const raw = asIngestionRecord(value, `ingestion.${key}`);
  const layer_id =
    typeof raw.layer_id === "string" && raw.layer_id.length > 0
      ? raw.layer_id
      : key;
  return Object.freeze({
    channel_id: int(raw.channel_id, 0, 15, `ingestion.${key}.channel_id`),
    channel_code: oneOf(
      raw.channel_code,
      SIGNAL_CHANNEL_CODES,
      `ingestion.${key}.channel_code`,
    ),
    wire_aliases: Object.freeze(
      stringArray(raw.wire_aliases, `ingestion.${key}.wire_aliases`),
    ),
    layer_id,
    sla_tens_of_ms: int(
      raw.sla_tens_of_ms,
      0,
      0xff,
      `ingestion.${key}.sla_tens_of_ms`,
    ),
    source_bridge_id: bridgeId(
      raw.source_bridge_id,
      `ingestion.${key}.source_bridge_id`,
    ),
    surface: oneOf(raw.surface, PLACEMENT_SURFACES, `ingestion.${key}.surface`),
    disposition: oneOf(
      raw.disposition,
      TICKET_DISPOSITIONS,
      `ingestion.${key}.disposition`,
    ),
    family: oneOf(raw.family, WRITER_FAMILIES, `ingestion.${key}.family`),
  });
}

const root = asIngestionRecord(rawTokens, "root");
const ingestion = asIngestionRecord(root.ingestion, "ingestion");
const parsed = Object.entries(ingestion).map(([key, value]) =>
  parseSpec(key, value),
);

const seenChannelIds = new Uint8Array(16);
let maxChannelId = 0;
for (const spec of parsed) {
  if (seenChannelIds[spec.channel_id] !== 0) {
    fail(`duplicate channel_id ${spec.channel_id}`);
  }
  seenChannelIds[spec.channel_id] = 1;
  if (spec.channel_id > maxChannelId) maxChannelId = spec.channel_id;
}
const slotCount = maxChannelId + 1;
if (slotCount !== parsed.length) {
  fail(
    `channel_id values must be dense 0..${maxChannelId} (got ${parsed.length} channels)`,
  );
}
for (const code of SIGNAL_CHANNEL_CODES) {
  if (!parsed.some((spec) => spec.channel_code === code)) {
    fail(
      `missing channel_code ${code}; add it to tokens.toml and decide its surface/disposition/family`,
    );
  }
}

/** Indexed by `channel_id`; dense by the check above. */
export const CHANNEL_BY_ID: readonly IngestionChannelSpec[] = Array.from(
  { length: slotCount },
  (_unused, id) => {
    const spec = parsed.find((candidate) => candidate.channel_id === id);
    if (spec === undefined) fail(`missing channel_id ${id}`);
    return spec;
  },
);

const tokenMap = new Map<string, IngestionChannelSpec>();
function registerToken(token: string, spec: IngestionChannelSpec): void {
  const key = token.trim().toUpperCase();
  if (key.length === 0) return;
  const existing = tokenMap.get(key);
  if (existing !== undefined && existing !== spec) {
    fail(`writer token ${JSON.stringify(key)} maps to two channels`);
  }
  tokenMap.set(key, spec);
}
for (const spec of CHANNEL_BY_ID) {
  registerToken(spec.channel_code, spec);
  for (const alias of spec.wire_aliases) registerToken(alias, spec);
}

/**
 * Prototype-safe lookup by uppercase `channel_code` and every `wire_aliases` entry. A `Map` is
 * used deliberately: an object literal would resolve `constructor` / `__proto__`.
 */
export const CHANNEL_TOKEN_MAP: ReadonlyMap<string, IngestionChannelSpec> =
  tokenMap;

const CHANNEL_ID_MASK = 0x0f;
const CHANNEL_ID_SHIFT = 28;
const SLA_TENS_OF_MS_MASK = 0xff;
const SLA_TENS_OF_MS_SHIFT = 20;
const ROW_INDEX_20_MASK = 0x0f_ffff;

/**
 * Packed channel metadata: `[4b channel_id | 8b sla_tens_of_ms | 20b rowIndex]`, row index 0.
 * Bits 0..19 stay zero so `packChannelRowHandle32` can OR a row index without clobbering metadata.
 * Same layout as the generated `CHANNEL_META_PACKED32_COL`; parity is asserted in tests.
 */
export const CHANNEL_META_PACKED32_COL: Uint32Array = new Uint32Array(
  slotCount,
);

/** One byte per channel: `SourceBridgeId2` (0..2), kept parallel to the packed column. */
export const CHANNEL_BRIDGE_ID2_COL: Uint8Array = new Uint8Array(slotCount);

for (const spec of CHANNEL_BY_ID) {
  const id = spec.channel_id;
  CHANNEL_META_PACKED32_COL[id] =
    (((id & CHANNEL_ID_MASK) << CHANNEL_ID_SHIFT) |
      ((spec.sla_tens_of_ms & SLA_TENS_OF_MS_MASK) << SLA_TENS_OF_MS_SHIFT)) >>>
    0;
  CHANNEL_BRIDGE_ID2_COL[id] = spec.source_bridge_id;
}

export const ROW_INDEX_20_MAX = ROW_INDEX_20_MASK;

/**
 * OR a row index into a channel's metadata word. Validates instead of masking silently: a row
 * index beyond 20 bits would corrupt the channel id on the wire.
 */
export function packChannelRowHandle32(
  channelId: number,
  rowIndex20: number,
): number {
  if (
    !Number.isInteger(channelId) ||
    channelId < 0 ||
    channelId >= CHANNEL_META_PACKED32_COL.length
  ) {
    throw new RangeError(
      `channelId must be an integer in [0, ${CHANNEL_META_PACKED32_COL.length - 1}] (got ${String(channelId)})`,
    );
  }
  if (
    !Number.isInteger(rowIndex20) ||
    rowIndex20 < 0 ||
    rowIndex20 > ROW_INDEX_20_MASK
  ) {
    throw new RangeError(
      `rowIndex20 must be an integer in [0, ${ROW_INDEX_20_MASK}] (got ${String(rowIndex20)})`,
    );
  }
  return (CHANNEL_META_PACKED32_COL[channelId]! | rowIndex20) >>> 0;
}
