/**
 * Fail-closed Cloudflare R2 reader and parser for PPM reference catalogs
 * (`sports`, `leagues`, `markets`, `events`) and line tick NDJSON chunks.
 *
 * All core validation accepts any valid `PpmR2Taxonomy` without embedding
 * brand/office literals, verifies SHA-256 content digests on immutable objects,
 * and rejects invalid UTF-8 / UTF-8 BOM payloads before JSON parsing.
 *
 * @file lib/ppm_r2_catalog_reader.ts
 */

import { readStrictUtf8R2Object, type R2ObjectBytesSource } from "./r2_text.ts";
import {
  errorMessage,
  isRecord,
  sha256Hex,
  trimmedTextOrNull,
} from "./shared_primitives.ts";
import type { BoardFixtureRef } from "./wager_board_join.ts";

export const PPM_R2_CATALOG_MANIFEST_KEYS = {
  live: "manifests/ppm-catalog/latest",
  prematch: "manifests/ppm-catalog-prematch/latest",
} as const;

export const PPM_R2_LINES_MANIFEST_KEYS = {
  live: "manifests/ppm-live-lines/latest",
  prematch: "manifests/ppm-prematch-lines/latest",
} as const;

export const DEFAULT_MAX_LINE_CHUNKS = 4;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export type PpmR2Flavor = "live" | "prematch";
export type PpmCatalogSinkId = "ppm-catalog" | "ppm-catalog-prematch";
export type PpmLinesSinkId = "ppm-live-lines" | "ppm-prematch-lines";

export type PpmR2ReaderErrorCode =
  | "ERR_PPM_R2_MISSING"
  | "ERR_PPM_R2_MANIFEST_CORRUPT"
  | "ERR_PPM_R2_SNAPSHOT_CORRUPT"
  | "ERR_PPM_R2_CHUNK_CORRUPT"
  | "ERR_PPM_R2_SHA_MISMATCH"
  | "ERR_PPM_R2_UTF8_INVALID";

export class PpmR2ReaderError extends Error {
  readonly code: PpmR2ReaderErrorCode;

  constructor(
    code: PpmR2ReaderErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PpmR2ReaderError";
    this.code = code;
  }
}

export interface PpmR2Taxonomy {
  readonly office: string;
  readonly supplier: string;
  readonly partnerId: number;
  readonly endpoint: string;
  readonly provenance: string;
}

export interface PpmCatalogCounts {
  readonly sports: number;
  readonly leagues: number;
  readonly markets: number;
  readonly events: number;
}

export interface PpmCatalogSportRow {
  readonly sport_id: number;
  readonly name: string;
  readonly sort_order: number | null;
  readonly period_order: string | null;
}

export interface PpmCatalogLeagueRow {
  readonly league_id: number;
  readonly name: string | null;
  readonly slug: string | null;
}

export interface PpmCatalogMarketRow {
  readonly market_id: number;
  readonly name: string | null;
  readonly short_name: string | null;
  readonly tp: number | null;
  readonly mc_id: number | null;
  readonly mc_name: string | null;
  readonly codec: string;
  readonly line_subtype: string | null;
  readonly is_standard_line: boolean;
  readonly is_binary_packed: boolean;
  readonly is_destroyed: boolean;
  readonly flavor_divergent: boolean;
}

export interface PpmCatalogEventRow {
  readonly event_id: number;
  readonly sport_id: number;
  readonly league_id: number;
  readonly team1: string | null;
  readonly team2: string | null;
  readonly team1_id: number | null;
  readonly team2_id: number | null;
  readonly start_time_unix: number | null;
  readonly in_play: boolean;
}

export interface PpmCatalogRecentSnapshot {
  readonly key: string;
  readonly sha256: string;
  readonly counts: PpmCatalogCounts;
  readonly published_at_ms: number;
}

export interface PpmCatalogManifest {
  readonly schema_version: 1;
  readonly sink_id: PpmCatalogSinkId;
  readonly generation_u32: number;
  readonly taxonomy: PpmR2Taxonomy;
  readonly flavor: PpmR2Flavor;
  readonly line_set: string;
  readonly latest_snapshot_key: string;
  readonly latest_snapshot_sha256: string;
  readonly counts: PpmCatalogCounts;
  readonly r2_published_at_epoch_ms: number;
  readonly recent_snapshots: readonly PpmCatalogRecentSnapshot[];
}

export interface PpmCatalogSnapshot {
  readonly schema_version: 1;
  readonly flavor: PpmR2Flavor;
  readonly line_set: string;
  readonly taxonomy: PpmR2Taxonomy;
  readonly counts: PpmCatalogCounts;
  readonly sports: readonly PpmCatalogSportRow[];
  readonly leagues: readonly PpmCatalogLeagueRow[];
  readonly markets: readonly PpmCatalogMarketRow[];
  readonly events: readonly PpmCatalogEventRow[];
}

export interface PpmCatalogReadResult {
  readonly manifestKey: string;
  readonly manifest: PpmCatalogManifest;
  readonly snapshot: PpmCatalogSnapshot;
}

export interface PpmCatalogFixtureRef extends BoardFixtureRef {
  readonly sportId: number;
  readonly sportName: string | null;
  readonly leagueId: number;
  readonly leagueName: string | null;
  readonly startTimeUnix: number | null;
  readonly inPlay: boolean;
  readonly flavor: PpmR2Flavor;
}

export interface PpmCombinedCatalogResult {
  readonly live: PpmCatalogReadResult | null;
  readonly prematch: PpmCatalogReadResult | null;
  readonly sports: readonly PpmCatalogSportRow[];
  readonly leagues: readonly PpmCatalogLeagueRow[];
  readonly markets: readonly PpmCatalogMarketRow[];
  readonly events: readonly (PpmCatalogEventRow & {
    readonly flavor: PpmR2Flavor;
  })[];
  readonly fixtures: readonly PpmCatalogFixtureRef[];
  readonly skippedIncompleteEvents: number;
}

export interface PpmLineChunkRef {
  readonly key: string;
  readonly sha256: string;
  readonly rows: number;
  readonly min_ts_ms: number;
  readonly max_ts_ms: number;
}

export interface PpmLineTicksManifest {
  readonly schema_version: 1;
  readonly sink_id: PpmLinesSinkId;
  readonly generation_u32: number;
  readonly taxonomy: PpmR2Taxonomy;
  readonly latest_chunk_key: string;
  readonly latest_chunk_sha256: string;
  readonly latest_chunk_rows: number;
  readonly total_flushed_rows: number;
  readonly data_window_min_epoch_ms: number;
  readonly data_window_max_epoch_ms: number;
  readonly r2_published_at_epoch_ms: number;
  readonly recent_chunks: readonly PpmLineChunkRef[];
}

export interface PpmR2LineTickRow {
  readonly office: string;
  readonly supplier: string;
  readonly partnerId: number;
  readonly endpoint: string;
  readonly provenance: string;
  readonly id: string;
  readonly event_id: number;
  readonly ts_ms: number;
  readonly line_set: string;
  readonly flavor: PpmR2Flavor;
  readonly sport_id: number;
  readonly league_id: number;
  readonly market_id: number;
  readonly market_kind: string;
  readonly period_kind: string;
  readonly line: number | null;
  readonly odds_a: number | null;
  readonly odds_b: number | null;
  readonly is_closing: boolean;
  readonly source_topic: string;
  readonly raw_sha256: string;
}

export interface PpmLineTicksReadResult {
  readonly manifests: readonly PpmLineTicksManifest[];
  readonly chunksRead: number;
  readonly rows: readonly PpmR2LineTickRow[];
}

export interface PpmClosingLineLookupEntry {
  readonly key: string;
  readonly eventId: number;
  readonly marketKind: string;
  readonly periodKind: string;
  readonly latestClosingTick: PpmR2LineTickRow | null;
  readonly latestTick: PpmR2LineTickRow;
  readonly closingTicks: readonly PpmR2LineTickRow[];
  readonly allTicks: readonly PpmR2LineTickRow[];
}

export interface PpmClosingLineIndex {
  readonly rowCount: number;
  readonly closingRowCount: number;
  readonly byKey: ReadonlyMap<string, PpmClosingLineLookupEntry>;
}

/**
 * Minimal object-store interface satisfied by `R2S3Client`, Cloudflare `R2Bucket`
 * wrappers, or lightweight test doubles.
 */
export type PpmR2ReadObjectLike =
  | R2ObjectBytesSource
  | { readonly arrayBuffer: () => Promise<ArrayBuffer> }
  | { readonly text: () => Promise<string> };

export interface PpmR2ReadClient {
  get?(key: string): Promise<PpmR2ReadObjectLike | null>;
  getObject?(
    key: string,
  ): Promise<{ readonly status: number; readonly body: Uint8Array | null }>;
  file?(
    key: string,
  ): R2ObjectBytesSource & { readonly exists?: () => Promise<boolean> };
}

function isSafeNonNegInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    Number.isFinite(value) &&
    value >= 0
  );
}

function isFiniteInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isFinite(value)
  );
}

function isNullableFiniteInt(value: unknown): value is number | null {
  return value === null || isFiniteInt(value);
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableFiniteNum(value: unknown): value is number | null {
  return value === null || isFiniteNum(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function requireNonEmptyString(
  value: unknown,
  field: string,
  code: PpmR2ReaderErrorCode,
): string {
  const trimmed = trimmedTextOrNull(value);
  if (trimmed === null) {
    throw new PpmR2ReaderError(code, `${field} must be a non-empty string`);
  }
  return trimmed;
}

function requireSha256Hex(
  value: unknown,
  field: string,
  code: PpmR2ReaderErrorCode,
): string {
  const text = requireNonEmptyString(value, field, code);
  if (!SHA256_HEX_RE.test(text)) {
    throw new PpmR2ReaderError(
      code,
      `${field} must be a 64-character hex SHA-256 digest`,
    );
  }
  return text.toLowerCase();
}

function parseTaxonomyStrict(
  raw: unknown,
  context: string,
  code: PpmR2ReaderErrorCode,
): PpmR2Taxonomy {
  if (!isRecord(raw)) {
    throw new PpmR2ReaderError(code, `${context}: taxonomy must be an object`);
  }
  const office = requireNonEmptyString(raw.office, `${context}.office`, code);
  const supplier = requireNonEmptyString(
    raw.supplier,
    `${context}.supplier`,
    code,
  );
  const endpoint = requireNonEmptyString(
    raw.endpoint,
    `${context}.endpoint`,
    code,
  );
  const provenance = requireNonEmptyString(
    raw.provenance,
    `${context}.provenance`,
    code,
  );
  if (!isFiniteInt(raw.partnerId) || raw.partnerId <= 0) {
    throw new PpmR2ReaderError(
      code,
      `${context}.partnerId must be a positive finite integer`,
    );
  }
  return {
    office,
    supplier,
    partnerId: raw.partnerId,
    endpoint,
    provenance,
  };
}

function parseCatalogCounts(
  raw: unknown,
  context: string,
  code: PpmR2ReaderErrorCode,
): PpmCatalogCounts {
  if (
    !isRecord(raw) ||
    !isSafeNonNegInt(raw.sports) ||
    !isSafeNonNegInt(raw.leagues) ||
    !isSafeNonNegInt(raw.markets) ||
    !isSafeNonNegInt(raw.events)
  ) {
    throw new PpmR2ReaderError(
      code,
      `${context}: counts must contain non-negative safe integers`,
    );
  }
  return {
    sports: raw.sports,
    leagues: raw.leagues,
    markets: raw.markets,
    events: raw.events,
  };
}

function expectedSinkIdForFlavor(flavor: PpmR2Flavor): PpmCatalogSinkId {
  return flavor === "live" ? "ppm-catalog" : "ppm-catalog-prematch";
}

function parseJsonStrict(
  rawText: string,
  context: string,
  code: PpmR2ReaderErrorCode,
): unknown {
  if (rawText.startsWith("\uFEFF")) {
    throw new PpmR2ReaderError(
      "ERR_PPM_R2_UTF8_INVALID",
      `${context}: unexpected UTF-8 BOM`,
    );
  }
  if (rawText.trim() === "") {
    throw new PpmR2ReaderError(code, `${context}: payload is empty`);
  }
  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw new PpmR2ReaderError(
      code,
      `${context}: invalid JSON (${errorMessage(err)})`,
      { cause: err },
    );
  }
}

function hasUtf8Bom(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  );
}

function isMissingObjectError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  return (
    /\b404\b/.test(msg) ||
    msg.includes("NoSuchKey") ||
    msg.includes("ENOENT") ||
    msg.includes("not found")
  );
}

async function decodeBytesStrict(
  bytes: Uint8Array,
  key: string,
): Promise<string> {
  if (bytes.byteLength === 0) {
    throw new PpmR2ReaderError(
      "ERR_PPM_R2_UTF8_INVALID",
      `R2 object ${key} is empty`,
    );
  }
  if (hasUtf8Bom(bytes)) {
    throw new PpmR2ReaderError(
      "ERR_PPM_R2_UTF8_INVALID",
      `R2 object ${key} starts with disallowed UTF-8 BOM`,
    );
  }
  try {
    return await readStrictUtf8R2Object({
      bytes: () => Promise.resolve(bytes),
    });
  } catch (err) {
    throw new PpmR2ReaderError(
      "ERR_PPM_R2_UTF8_INVALID",
      `R2 object ${key} failed strict UTF-8 decode: ${errorMessage(err)}`,
      { cause: err },
    );
  }
}

async function readOptionalR2Text(
  client: PpmR2ReadClient,
  key: string,
): Promise<string | null> {
  if (typeof client.getObject === "function") {
    const res = await client.getObject(key);
    if (res.status === 404 || res.body === null) return null;
    if (res.status !== 200) {
      throw new PpmR2ReaderError(
        "ERR_PPM_R2_MISSING",
        `R2 GET ${key} returned status ${res.status}`,
      );
    }
    return decodeBytesStrict(res.body, key);
  }

  if (typeof client.get === "function") {
    const obj = await client.get(key);
    if (obj === null) return null;
    if ("bytes" in obj && typeof obj.bytes === "function") {
      const rawBytes = await obj.bytes();
      return decodeBytesStrict(rawBytes, key);
    }
    if ("arrayBuffer" in obj && typeof obj.arrayBuffer === "function") {
      const buf = await obj.arrayBuffer();
      return decodeBytesStrict(new Uint8Array(buf), key);
    }
    if ("text" in obj && typeof obj.text === "function") {
      const text = await obj.text();
      if (text.length === 0) {
        throw new PpmR2ReaderError(
          "ERR_PPM_R2_UTF8_INVALID",
          `R2 object ${key} is empty`,
        );
      }
      if (text.startsWith("\uFEFF")) {
        throw new PpmR2ReaderError(
          "ERR_PPM_R2_UTF8_INVALID",
          `R2 object ${key} starts with disallowed UTF-8 BOM`,
        );
      }
      return text;
    }
  }

  if (typeof client.file === "function") {
    const file = client.file(key);
    if (typeof file.exists === "function") {
      const exists = await file.exists();
      if (!exists) return null;
    }
    try {
      const bytes = await file.bytes();
      return await decodeBytesStrict(bytes, key);
    } catch (err) {
      if (err instanceof PpmR2ReaderError) throw err;
      if (isMissingObjectError(err)) return null;
      throw new PpmR2ReaderError(
        "ERR_PPM_R2_UTF8_INVALID",
        `R2 read ${key} failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  throw new PpmR2ReaderError(
    "ERR_PPM_R2_MISSING",
    "R2 read client must implement getObject, get, or file",
  );
}

async function readRequiredR2Text(
  client: PpmR2ReadClient,
  key: string,
  description: string,
): Promise<string> {
  const text = await readOptionalR2Text(client, key);
  if (text === null) {
    throw new PpmR2ReaderError(
      "ERR_PPM_R2_MISSING",
      `Missing required R2 ${description} at ${key}`,
    );
  }
  return text;
}

function projectBoardFixtures(
  events: readonly (PpmCatalogEventRow & { readonly flavor: PpmR2Flavor })[],
  sportNameById: ReadonlyMap<number, string>,
  leagueNameById: ReadonlyMap<number, string | null>,
): {
  readonly fixtures: readonly PpmCatalogFixtureRef[];
  readonly skippedIncompleteEvents: number;
} {
  const fixtures: PpmCatalogFixtureRef[] = [];
  let skippedIncompleteEvents = 0;

  for (const ev of events) {
    const team1 = trimmedTextOrNull(ev.team1);
    const team2 = trimmedTextOrNull(ev.team2);
    if (team1 === null || team2 === null) {
      skippedIncompleteEvents += 1;
      continue;
    }
    // Positional team1/team2 mapping: structural projection without assuming venue roles.
    fixtures.push({
      eventId: ev.event_id,
      home: { name: team1 },
      away: { name: team2 },
      sportId: ev.sport_id,
      sportName: sportNameById.get(ev.sport_id) ?? null,
      leagueId: ev.league_id,
      leagueName: leagueNameById.get(ev.league_id) ?? null,
      startTimeUnix: ev.start_time_unix,
      inPlay: ev.in_play,
      flavor: ev.flavor,
    });
  }

  return { fixtures, skippedIncompleteEvents };
}

const PPM_QUARTER_SPORT_IDS: ReadonlySet<number> = new Set([
  2, 3, 102, 165, 217,
]);

const PPM_HOCKEY_PERIOD_SPORT_IDS: ReadonlySet<number> = new Set([4, 202]);

export class PpmR2CatalogReader {
  static manifestKeyForFlavor(flavor: PpmR2Flavor): string {
    return PPM_R2_CATALOG_MANIFEST_KEYS[flavor];
  }

  static linesManifestKeyForFlavor(flavor: PpmR2Flavor): string {
    return PPM_R2_LINES_MANIFEST_KEYS[flavor];
  }

  static normalizePeriodKind(periodKind: string, sportId?: number): string {
    const clean = periodKind.trim().toUpperCase().replace(/\s+/g, " ");
    if (
      clean === "" ||
      clean === "M" ||
      clean === "FULL" ||
      clean === "FG" ||
      clean === "GAME" ||
      clean === "FULL_GAME"
    ) {
      return "FG";
    }
    if (
      clean === "REG" ||
      clean === "REGULATION" ||
      clean === "REGULATION_TIME" ||
      clean === "REGULATION TIME" ||
      clean === "REG_TIME" ||
      clean === "REG TIME" ||
      clean === "REGULAR_TIME" ||
      clean === "REGULAR TIME" ||
      clean === "60M" ||
      clean === "60_MIN" ||
      clean === "60 MIN" ||
      clean === "60 MINUTES"
    ) {
      return "REG";
    }

    if (sportId !== undefined && PPM_HOCKEY_PERIOD_SPORT_IDS.has(sportId)) {
      if (clean === "H1" || clean === "1H" || clean === "FIRST_HALF") {
        return "REG";
      }
      if (clean === "S1") return "1P";
      if (clean === "S2") return "2P";
      if (clean === "S3") return "3P";
    }

    if (sportId !== undefined && PPM_QUARTER_SPORT_IDS.has(sportId)) {
      if (clean === "S1") return "Q1";
      if (clean === "S2") return "Q2";
      if (clean === "S3") return "Q3";
      if (clean === "S4") return "Q4";
    }

    if (clean === "H1" || clean === "1H" || clean === "FIRST_HALF") {
      return "H1";
    }
    if (clean === "H2" || clean === "2H" || clean === "SECOND_HALF") {
      return "H2";
    }
    if (clean === "Q1" || clean === "1Q" || clean === "FIRST_QUARTER") {
      return "Q1";
    }
    if (clean === "Q2" || clean === "2Q" || clean === "SECOND_QUARTER") {
      return "Q2";
    }
    if (clean === "Q3" || clean === "3Q" || clean === "THIRD_QUARTER") {
      return "Q3";
    }
    if (clean === "Q4" || clean === "4Q" || clean === "FOURTH_QUARTER") {
      return "Q4";
    }
    if (clean === "P1" || clean === "1P" || clean === "FIRST_PERIOD") {
      return "1P";
    }
    if (clean === "P2" || clean === "2P" || clean === "SECOND_PERIOD") {
      return "2P";
    }
    if (clean === "P3" || clean === "3P" || clean === "THIRD_PERIOD") {
      return "3P";
    }
    return clean;
  }

  static closingLineKey(
    eventId: number,
    marketKind: string,
    periodKind: string,
    sportId?: number,
  ): string {
    return `${eventId}:${marketKind.trim().toUpperCase()}:${PpmR2CatalogReader.normalizePeriodKind(periodKind, sportId)}`;
  }

  static parseCatalogManifest(
    rawText: string,
    expectedFlavor?: PpmR2Flavor,
    manifestKey = "catalog_manifest",
  ): PpmCatalogManifest {
    const code: PpmR2ReaderErrorCode = "ERR_PPM_R2_MANIFEST_CORRUPT";
    const parsed = parseJsonStrict(rawText, manifestKey, code);
    if (!isRecord(parsed) || parsed.schema_version !== 1) {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: schema_version must be 1`,
      );
    }
    if (parsed.flavor !== "live" && parsed.flavor !== "prematch") {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: invalid flavor (${String(parsed.flavor)})`,
      );
    }
    if (expectedFlavor !== undefined && parsed.flavor !== expectedFlavor) {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: expected flavor ${expectedFlavor}, got ${parsed.flavor}`,
      );
    }
    const expectedSink = expectedSinkIdForFlavor(parsed.flavor);
    if (parsed.sink_id !== expectedSink) {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: expected sink_id ${expectedSink}, got ${String(parsed.sink_id)}`,
      );
    }
    if (!isSafeNonNegInt(parsed.generation_u32)) {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: invalid generation_u32`,
      );
    }
    if (!isSafeNonNegInt(parsed.r2_published_at_epoch_ms)) {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: invalid r2_published_at_epoch_ms`,
      );
    }
    if (!Array.isArray(parsed.recent_snapshots)) {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: recent_snapshots must be an array`,
      );
    }

    const recentSnapshots: PpmCatalogRecentSnapshot[] = [];
    for (let i = 0; i < parsed.recent_snapshots.length; i += 1) {
      const entry = parsed.recent_snapshots[i];
      if (!isRecord(entry)) {
        throw new PpmR2ReaderError(
          code,
          `${manifestKey}: recent_snapshots[${i}] must be an object`,
        );
      }
      if (!isSafeNonNegInt(entry.published_at_ms)) {
        throw new PpmR2ReaderError(
          code,
          `${manifestKey}: recent_snapshots[${i}].published_at_ms invalid`,
        );
      }
      recentSnapshots.push({
        key: requireNonEmptyString(
          entry.key,
          `${manifestKey}.recent_snapshots[${i}].key`,
          code,
        ),
        sha256: requireSha256Hex(
          entry.sha256,
          `${manifestKey}.recent_snapshots[${i}].sha256`,
          code,
        ),
        counts: parseCatalogCounts(
          entry.counts,
          `${manifestKey}.recent_snapshots[${i}].counts`,
          code,
        ),
        published_at_ms: entry.published_at_ms,
      });
    }

    return {
      schema_version: 1,
      sink_id: expectedSink,
      generation_u32: parsed.generation_u32,
      taxonomy: parseTaxonomyStrict(
        parsed.taxonomy,
        `${manifestKey}.taxonomy`,
        code,
      ),
      flavor: parsed.flavor,
      line_set: requireNonEmptyString(
        parsed.line_set,
        `${manifestKey}.line_set`,
        code,
      ),
      latest_snapshot_key: requireNonEmptyString(
        parsed.latest_snapshot_key,
        `${manifestKey}.latest_snapshot_key`,
        code,
      ),
      latest_snapshot_sha256: requireSha256Hex(
        parsed.latest_snapshot_sha256,
        `${manifestKey}.latest_snapshot_sha256`,
        code,
      ),
      counts: parseCatalogCounts(parsed.counts, `${manifestKey}.counts`, code),
      r2_published_at_epoch_ms: parsed.r2_published_at_epoch_ms,
      recent_snapshots: recentSnapshots,
    };
  }

  static parseCatalogSnapshot(
    rawText: string,
    expectedSha256?: string,
    snapshotKey = "catalog_snapshot",
  ): PpmCatalogSnapshot {
    const code: PpmR2ReaderErrorCode = "ERR_PPM_R2_SNAPSHOT_CORRUPT";
    if (expectedSha256 !== undefined) {
      const normalizedExpected = requireSha256Hex(
        expectedSha256,
        `${snapshotKey}.expectedSha256`,
        code,
      );
      const actualSha = sha256Hex(rawText).toLowerCase();
      if (actualSha !== normalizedExpected) {
        throw new PpmR2ReaderError(
          "ERR_PPM_R2_SHA_MISMATCH",
          `${snapshotKey}: SHA-256 mismatch (expected ${normalizedExpected}, got ${actualSha})`,
        );
      }
    }

    const parsed = parseJsonStrict(rawText, snapshotKey, code);
    if (!isRecord(parsed) || parsed.schema_version !== 1) {
      throw new PpmR2ReaderError(
        code,
        `${snapshotKey}: schema_version must be 1`,
      );
    }
    if (parsed.flavor !== "live" && parsed.flavor !== "prematch") {
      throw new PpmR2ReaderError(
        code,
        `${snapshotKey}: invalid flavor (${String(parsed.flavor)})`,
      );
    }
    const lineSet = requireNonEmptyString(
      parsed.line_set,
      `${snapshotKey}.line_set`,
      code,
    );
    const taxonomy = parseTaxonomyStrict(
      parsed.taxonomy,
      `${snapshotKey}.taxonomy`,
      code,
    );
    const counts = parseCatalogCounts(
      parsed.counts,
      `${snapshotKey}.counts`,
      code,
    );

    if (
      !Array.isArray(parsed.sports) ||
      !Array.isArray(parsed.leagues) ||
      !Array.isArray(parsed.markets) ||
      !Array.isArray(parsed.events)
    ) {
      throw new PpmR2ReaderError(
        code,
        `${snapshotKey}: sports, leagues, markets, and events must be arrays`,
      );
    }

    const sports: PpmCatalogSportRow[] = [];
    for (let i = 0; i < parsed.sports.length; i += 1) {
      const row = parsed.sports[i];
      if (
        !isRecord(row) ||
        !isFiniteInt(row.sport_id) ||
        typeof row.name !== "string" ||
        !isNullableFiniteNum(row.sort_order) ||
        !isNullableString(row.period_order)
      ) {
        throw new PpmR2ReaderError(
          code,
          `${snapshotKey}: invalid sport row at index ${i}`,
        );
      }
      sports.push({
        sport_id: row.sport_id,
        name: row.name,
        sort_order: row.sort_order,
        period_order: row.period_order,
      });
    }

    const leagues: PpmCatalogLeagueRow[] = [];
    for (let i = 0; i < parsed.leagues.length; i += 1) {
      const row = parsed.leagues[i];
      if (
        !isRecord(row) ||
        !isFiniteInt(row.league_id) ||
        !isNullableString(row.name) ||
        !isNullableString(row.slug)
      ) {
        throw new PpmR2ReaderError(
          code,
          `${snapshotKey}: invalid league row at index ${i}`,
        );
      }
      leagues.push({
        league_id: row.league_id,
        name: row.name,
        slug: row.slug,
      });
    }

    const markets: PpmCatalogMarketRow[] = [];
    for (let i = 0; i < parsed.markets.length; i += 1) {
      const row = parsed.markets[i];
      if (
        !isRecord(row) ||
        !isFiniteInt(row.market_id) ||
        !isNullableString(row.name) ||
        !isNullableString(row.short_name) ||
        !isNullableFiniteInt(row.tp) ||
        !isNullableFiniteInt(row.mc_id) ||
        !isNullableString(row.mc_name) ||
        typeof row.codec !== "string" ||
        !isNullableString(row.line_subtype) ||
        typeof row.is_standard_line !== "boolean" ||
        typeof row.is_binary_packed !== "boolean" ||
        typeof row.is_destroyed !== "boolean" ||
        typeof row.flavor_divergent !== "boolean"
      ) {
        throw new PpmR2ReaderError(
          code,
          `${snapshotKey}: invalid market row at index ${i}`,
        );
      }
      markets.push({
        market_id: row.market_id,
        name: row.name,
        short_name: row.short_name,
        tp: row.tp,
        mc_id: row.mc_id,
        mc_name: row.mc_name,
        codec: row.codec,
        line_subtype: row.line_subtype,
        is_standard_line: row.is_standard_line,
        is_binary_packed: row.is_binary_packed,
        is_destroyed: row.is_destroyed,
        flavor_divergent: row.flavor_divergent,
      });
    }

    const events: PpmCatalogEventRow[] = [];
    for (let i = 0; i < parsed.events.length; i += 1) {
      const row = parsed.events[i];
      if (
        !isRecord(row) ||
        !isFiniteInt(row.event_id) ||
        !isFiniteInt(row.sport_id) ||
        !isFiniteInt(row.league_id) ||
        !isNullableString(row.team1) ||
        !isNullableString(row.team2) ||
        !isNullableFiniteInt(row.team1_id) ||
        !isNullableFiniteInt(row.team2_id) ||
        !isNullableFiniteNum(row.start_time_unix) ||
        typeof row.in_play !== "boolean"
      ) {
        throw new PpmR2ReaderError(
          code,
          `${snapshotKey}: invalid event row at index ${i}`,
        );
      }
      events.push({
        event_id: row.event_id,
        sport_id: row.sport_id,
        league_id: row.league_id,
        team1: row.team1,
        team2: row.team2,
        team1_id: row.team1_id,
        team2_id: row.team2_id,
        start_time_unix: row.start_time_unix,
        in_play: row.in_play,
      });
    }

    if (
      counts.sports !== sports.length ||
      counts.leagues !== leagues.length ||
      counts.markets !== markets.length ||
      counts.events !== events.length
    ) {
      throw new PpmR2ReaderError(
        code,
        `${snapshotKey}: counts mismatch with array lengths`,
      );
    }

    return {
      schema_version: 1,
      flavor: parsed.flavor,
      line_set: lineSet,
      taxonomy,
      counts,
      sports,
      leagues,
      markets,
      events,
    };
  }

  static parseLineTicksManifest(
    rawText: string,
    expectedSinkId?: PpmLinesSinkId,
    manifestKey = "lines_manifest",
  ): PpmLineTicksManifest {
    const code: PpmR2ReaderErrorCode = "ERR_PPM_R2_MANIFEST_CORRUPT";
    const parsed = parseJsonStrict(rawText, manifestKey, code);
    if (!isRecord(parsed) || parsed.schema_version !== 1) {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: schema_version must be 1`,
      );
    }
    if (
      parsed.sink_id !== "ppm-live-lines" &&
      parsed.sink_id !== "ppm-prematch-lines"
    ) {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: invalid lines sink_id (${String(parsed.sink_id)})`,
      );
    }
    if (expectedSinkId !== undefined && parsed.sink_id !== expectedSinkId) {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: expected sink_id ${expectedSinkId}, got ${parsed.sink_id}`,
      );
    }
    if (
      !isSafeNonNegInt(parsed.generation_u32) ||
      !isSafeNonNegInt(parsed.latest_chunk_rows) ||
      !isSafeNonNegInt(parsed.total_flushed_rows) ||
      !isSafeNonNegInt(parsed.data_window_min_epoch_ms) ||
      !isSafeNonNegInt(parsed.data_window_max_epoch_ms) ||
      !isSafeNonNegInt(parsed.r2_published_at_epoch_ms) ||
      !Array.isArray(parsed.recent_chunks)
    ) {
      throw new PpmR2ReaderError(
        code,
        `${manifestKey}: invalid numeric counters or recent_chunks`,
      );
    }

    const recentChunks: PpmLineChunkRef[] = [];
    for (let i = 0; i < parsed.recent_chunks.length; i += 1) {
      const chunk = parsed.recent_chunks[i];
      if (
        !isRecord(chunk) ||
        !isSafeNonNegInt(chunk.rows) ||
        !isSafeNonNegInt(chunk.min_ts_ms) ||
        !isSafeNonNegInt(chunk.max_ts_ms)
      ) {
        throw new PpmR2ReaderError(
          code,
          `${manifestKey}: invalid recent_chunks[${i}]`,
        );
      }
      recentChunks.push({
        key: requireNonEmptyString(
          chunk.key,
          `${manifestKey}.recent_chunks[${i}].key`,
          code,
        ),
        sha256: requireSha256Hex(
          chunk.sha256,
          `${manifestKey}.recent_chunks[${i}].sha256`,
          code,
        ),
        rows: chunk.rows,
        min_ts_ms: chunk.min_ts_ms,
        max_ts_ms: chunk.max_ts_ms,
      });
    }

    return {
      schema_version: 1,
      sink_id: parsed.sink_id,
      generation_u32: parsed.generation_u32,
      taxonomy: parseTaxonomyStrict(
        parsed.taxonomy,
        `${manifestKey}.taxonomy`,
        code,
      ),
      latest_chunk_key: requireNonEmptyString(
        parsed.latest_chunk_key,
        `${manifestKey}.latest_chunk_key`,
        code,
      ),
      latest_chunk_sha256: requireSha256Hex(
        parsed.latest_chunk_sha256,
        `${manifestKey}.latest_chunk_sha256`,
        code,
      ),
      latest_chunk_rows: parsed.latest_chunk_rows,
      total_flushed_rows: parsed.total_flushed_rows,
      data_window_min_epoch_ms: parsed.data_window_min_epoch_ms,
      data_window_max_epoch_ms: parsed.data_window_max_epoch_ms,
      r2_published_at_epoch_ms: parsed.r2_published_at_epoch_ms,
      recent_chunks: recentChunks,
    };
  }

  static parseLineTicksNdjson(
    rawText: string,
    expectedSha256?: string,
    chunkKey = "lines_chunk",
  ): readonly PpmR2LineTickRow[] {
    const code: PpmR2ReaderErrorCode = "ERR_PPM_R2_CHUNK_CORRUPT";
    if (rawText.startsWith("\uFEFF")) {
      throw new PpmR2ReaderError(
        "ERR_PPM_R2_UTF8_INVALID",
        `${chunkKey}: unexpected UTF-8 BOM`,
      );
    }
    if (expectedSha256 !== undefined) {
      const normalizedExpected = requireSha256Hex(
        expectedSha256,
        `${chunkKey}.expectedSha256`,
        code,
      );
      const actualSha = sha256Hex(rawText).toLowerCase();
      if (actualSha !== normalizedExpected) {
        throw new PpmR2ReaderError(
          "ERR_PPM_R2_SHA_MISMATCH",
          `${chunkKey}: SHA-256 mismatch (expected ${normalizedExpected}, got ${actualSha})`,
        );
      }
    }

    const rawLines = rawText.split(/\r?\n/);
    while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }
    if (rawLines.length === 0) {
      throw new PpmR2ReaderError(
        code,
        `${chunkKey}: NDJSON chunk has zero rows`,
      );
    }

    const out: PpmR2LineTickRow[] = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i] ?? "";
      if (line.trim() === "") {
        throw new PpmR2ReaderError(
          code,
          `${chunkKey}: empty NDJSON line at line ${i + 1}`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        throw new PpmR2ReaderError(
          code,
          `${chunkKey}: invalid JSON at line ${i + 1} (${errorMessage(err)})`,
          { cause: err },
        );
      }
      if (!isRecord(parsed)) {
        throw new PpmR2ReaderError(
          code,
          `${chunkKey}: line ${i + 1} must be a JSON object`,
        );
      }
      const taxonomy = parseTaxonomyStrict(
        parsed,
        `${chunkKey}:line_${i + 1}`,
        code,
      );
      if (parsed.flavor !== "live" && parsed.flavor !== "prematch") {
        throw new PpmR2ReaderError(
          code,
          `${chunkKey}: line ${i + 1} has invalid flavor`,
        );
      }
      if (
        typeof parsed.id !== "string" ||
        parsed.id === "" ||
        !isFiniteInt(parsed.event_id) ||
        !isSafeNonNegInt(parsed.ts_ms) ||
        typeof parsed.line_set !== "string" ||
        !isFiniteInt(parsed.sport_id) ||
        !isFiniteInt(parsed.league_id) ||
        !isFiniteInt(parsed.market_id) ||
        typeof parsed.market_kind !== "string" ||
        typeof parsed.period_kind !== "string" ||
        !isNullableFiniteNum(parsed.line) ||
        !isNullableFiniteNum(parsed.odds_a) ||
        !isNullableFiniteNum(parsed.odds_b) ||
        typeof parsed.is_closing !== "boolean" ||
        typeof parsed.source_topic !== "string" ||
        typeof parsed.raw_sha256 !== "string"
      ) {
        throw new PpmR2ReaderError(
          code,
          `${chunkKey}: invalid line tick schema at line ${i + 1}`,
        );
      }

      out.push({
        office: taxonomy.office,
        supplier: taxonomy.supplier,
        partnerId: taxonomy.partnerId,
        endpoint: taxonomy.endpoint,
        provenance: taxonomy.provenance,
        id: parsed.id,
        event_id: parsed.event_id,
        ts_ms: parsed.ts_ms,
        line_set: parsed.line_set,
        flavor: parsed.flavor,
        sport_id: parsed.sport_id,
        league_id: parsed.league_id,
        market_id: parsed.market_id,
        market_kind: parsed.market_kind,
        period_kind: parsed.period_kind,
        line: parsed.line,
        odds_a: parsed.odds_a,
        odds_b: parsed.odds_b,
        is_closing: parsed.is_closing,
        source_topic: parsed.source_topic,
        raw_sha256: parsed.raw_sha256,
      });
    }

    return out;
  }

  static async readCatalog(
    client: PpmR2ReadClient,
    flavor: PpmR2Flavor,
  ): Promise<PpmCatalogReadResult> {
    const manifestKey = PpmR2CatalogReader.manifestKeyForFlavor(flavor);
    const manifestRaw = await readRequiredR2Text(
      client,
      manifestKey,
      `${flavor} catalog manifest`,
    );
    const manifest = PpmR2CatalogReader.parseCatalogManifest(
      manifestRaw,
      flavor,
      manifestKey,
    );
    const snapshotRaw = await readRequiredR2Text(
      client,
      manifest.latest_snapshot_key,
      `${flavor} catalog snapshot`,
    );
    const snapshot = PpmR2CatalogReader.parseCatalogSnapshot(
      snapshotRaw,
      manifest.latest_snapshot_sha256,
      manifest.latest_snapshot_key,
    );
    if (snapshot.flavor !== flavor) {
      throw new PpmR2ReaderError(
        "ERR_PPM_R2_SNAPSHOT_CORRUPT",
        `${manifest.latest_snapshot_key}: expected flavor ${flavor}, got ${snapshot.flavor}`,
      );
    }
    return { manifestKey, manifest, snapshot };
  }

  static async readCombinedCatalogs(
    client: PpmR2ReadClient,
    options: { readonly allowMissingFlavor?: boolean } = {},
  ): Promise<PpmCombinedCatalogResult> {
    const allowMissingFlavor = options.allowMissingFlavor ?? true;

    const readFlavorOrNull = async (
      flavor: PpmR2Flavor,
    ): Promise<PpmCatalogReadResult | null> => {
      const manifestKey = PpmR2CatalogReader.manifestKeyForFlavor(flavor);
      const manifestRaw = await readOptionalR2Text(client, manifestKey);
      if (manifestRaw === null) {
        if (allowMissingFlavor) return null;
        throw new PpmR2ReaderError(
          "ERR_PPM_R2_MISSING",
          `Missing required R2 ${flavor} catalog manifest at ${manifestKey}`,
        );
      }
      const manifest = PpmR2CatalogReader.parseCatalogManifest(
        manifestRaw,
        flavor,
        manifestKey,
      );
      const snapshotRaw = await readRequiredR2Text(
        client,
        manifest.latest_snapshot_key,
        `${flavor} catalog snapshot`,
      );
      const snapshot = PpmR2CatalogReader.parseCatalogSnapshot(
        snapshotRaw,
        manifest.latest_snapshot_sha256,
        manifest.latest_snapshot_key,
      );
      if (snapshot.flavor !== flavor) {
        throw new PpmR2ReaderError(
          "ERR_PPM_R2_SNAPSHOT_CORRUPT",
          `${manifest.latest_snapshot_key}: expected flavor ${flavor}, got ${snapshot.flavor}`,
        );
      }
      return { manifestKey, manifest, snapshot };
    };

    const [live, prematch] = await Promise.all([
      readFlavorOrNull("live"),
      readFlavorOrNull("prematch"),
    ]);

    if (live === null && prematch === null) {
      throw new PpmR2ReaderError(
        "ERR_PPM_R2_MISSING",
        "Neither live nor prematch PPM catalog manifest exists in R2",
      );
    }

    const sportsById = new Map<number, PpmCatalogSportRow>();
    const leaguesById = new Map<number, PpmCatalogLeagueRow>();
    const marketsById = new Map<number, PpmCatalogMarketRow>();
    const eventsById = new Map<
      number,
      PpmCatalogEventRow & { readonly flavor: PpmR2Flavor }
    >();

    // Merge prematch first, then let live override matching primary keys.
    for (const part of [prematch, live]) {
      if (part === null) continue;
      for (const s of part.snapshot.sports) sportsById.set(s.sport_id, s);
      for (const l of part.snapshot.leagues) leaguesById.set(l.league_id, l);
      for (const m of part.snapshot.markets) marketsById.set(m.market_id, m);
      for (const ev of part.snapshot.events) {
        eventsById.set(ev.event_id, { ...ev, flavor: part.snapshot.flavor });
      }
    }

    const sportNameById = new Map<number, string>();
    for (const [id, row] of sportsById) {
      const cleanName = trimmedTextOrNull(row.name);
      if (cleanName !== null) sportNameById.set(id, cleanName);
    }
    const leagueNameById = new Map<number, string | null>();
    for (const [id, row] of leaguesById) {
      leagueNameById.set(id, trimmedTextOrNull(row.name));
    }

    const events = [...eventsById.values()].sort(
      (a, b) => a.event_id - b.event_id,
    );
    const { fixtures, skippedIncompleteEvents } = projectBoardFixtures(
      events,
      sportNameById,
      leagueNameById,
    );

    return {
      live,
      prematch,
      sports: [...sportsById.values()].sort((a, b) => a.sport_id - b.sport_id),
      leagues: [...leaguesById.values()].sort(
        (a, b) => a.league_id - b.league_id,
      ),
      markets: [...marketsById.values()].sort(
        (a, b) => a.market_id - b.market_id,
      ),
      events,
      fixtures,
      skippedIncompleteEvents,
    };
  }

  static toBoardFixtures(
    snapshot: PpmCatalogSnapshot,
  ): readonly PpmCatalogFixtureRef[] {
    const sportNameById = new Map<number, string>();
    for (const row of snapshot.sports) {
      const cleanName = trimmedTextOrNull(row.name);
      if (cleanName !== null) sportNameById.set(row.sport_id, cleanName);
    }
    const leagueNameById = new Map<number, string | null>();
    for (const row of snapshot.leagues) {
      leagueNameById.set(row.league_id, trimmedTextOrNull(row.name));
    }
    const eventsWithFlavor = snapshot.events.map((ev) => ({
      ...ev,
      flavor: snapshot.flavor,
    }));
    return projectBoardFixtures(eventsWithFlavor, sportNameById, leagueNameById)
      .fixtures;
  }

  static async readRecentLineTicks(
    client: PpmR2ReadClient,
    options: {
      readonly flavor?: PpmR2Flavor | "both";
      readonly maxChunks?: number;
      readonly allowMissingFlavor?: boolean;
    } = {},
  ): Promise<PpmLineTicksReadResult> {
    const flavor = options.flavor ?? "both";
    const maxChunks = options.maxChunks ?? DEFAULT_MAX_LINE_CHUNKS;
    const allowMissingFlavor = options.allowMissingFlavor ?? true;

    if (!Number.isInteger(maxChunks) || maxChunks <= 0) {
      throw new PpmR2ReaderError(
        "ERR_PPM_R2_CHUNK_CORRUPT",
        `maxChunks must be a positive integer, got ${String(maxChunks)}`,
      );
    }

    const targets: readonly PpmR2Flavor[] =
      flavor === "both" ? ["live", "prematch"] : [flavor];
    const manifests: PpmLineTicksManifest[] = [];
    const rowsById = new Map<string, PpmR2LineTickRow>();
    let chunksRead = 0;

    for (const targetFlavor of targets) {
      const manifestKey =
        PpmR2CatalogReader.linesManifestKeyForFlavor(targetFlavor);
      const manifestRaw = await readOptionalR2Text(client, manifestKey);
      if (manifestRaw === null) {
        if (allowMissingFlavor) continue;
        throw new PpmR2ReaderError(
          "ERR_PPM_R2_MISSING",
          `Missing required R2 lines manifest at ${manifestKey}`,
        );
      }
      const expectedSinkId: PpmLinesSinkId =
        targetFlavor === "live" ? "ppm-live-lines" : "ppm-prematch-lines";
      const manifest = PpmR2CatalogReader.parseLineTicksManifest(
        manifestRaw,
        expectedSinkId,
        manifestKey,
      );
      manifests.push(manifest);

      const candidateChunks =
        manifest.recent_chunks.length > 0
          ? manifest.recent_chunks
          : [
              {
                key: manifest.latest_chunk_key,
                sha256: manifest.latest_chunk_sha256,
                rows: manifest.latest_chunk_rows,
                min_ts_ms: manifest.data_window_min_epoch_ms,
                max_ts_ms: manifest.data_window_max_epoch_ms,
              },
            ];
      const chunksToRead = candidateChunks.slice(0, maxChunks);
      for (const chunk of chunksToRead) {
        const chunkRaw = await readRequiredR2Text(
          client,
          chunk.key,
          `${targetFlavor} line ticks chunk`,
        );
        const chunkRows = PpmR2CatalogReader.parseLineTicksNdjson(
          chunkRaw,
          chunk.sha256,
          chunk.key,
        );
        chunksRead += 1;
        for (const row of chunkRows) {
          rowsById.set(row.id, row);
        }
      }
    }

    const rows = [...rowsById.values()].sort(
      (a, b) => a.ts_ms - b.ts_ms || a.id.localeCompare(b.id),
    );
    return { manifests, chunksRead, rows };
  }

  private static isCanonicalMainMarketRow(row: PpmR2LineTickRow): boolean {
    const kind = row.market_kind.trim().toUpperCase();
    if (kind === "MONEYLINE") return row.market_id === 3;
    if (kind === "TOTAL") return row.market_id === 5;
    if (kind === "SPREAD") return row.market_id === 6;
    return false;
  }

  static indexClosingLines(
    rows: readonly PpmR2LineTickRow[],
  ): PpmClosingLineIndex {
    const grouped = new Map<string, PpmR2LineTickRow[]>();
    let closingRowCount = 0;

    for (const row of rows) {
      if (row.is_closing) closingRowCount += 1;
      const key = PpmR2CatalogReader.closingLineKey(
        row.event_id,
        row.market_kind,
        row.period_kind,
        row.sport_id,
      );
      const bucket = grouped.get(key);
      if (bucket === undefined) grouped.set(key, [row]);
      else bucket.push(row);
    }

    const byKey = new Map<string, PpmClosingLineLookupEntry>();
    for (const [key, bucket] of grouped) {
      const sortedAll = [...bucket].sort((a, b) => {
        if (b.ts_ms !== a.ts_ms) return b.ts_ms - a.ts_ms;
        const aCanon = PpmR2CatalogReader.isCanonicalMainMarketRow(a) ? 0 : 1;
        const bCanon = PpmR2CatalogReader.isCanonicalMainMarketRow(b) ? 0 : 1;
        if (aCanon !== bCanon) return aCanon - bCanon;
        return a.market_id - b.market_id || a.id.localeCompare(b.id);
      });
      const firstRow = sortedAll[0];
      if (firstRow === undefined) continue;
      const closingTicks = sortedAll.filter((r) => r.is_closing);
      byKey.set(key, {
        key,
        eventId: firstRow.event_id,
        marketKind: firstRow.market_kind.trim().toUpperCase(),
        periodKind: PpmR2CatalogReader.normalizePeriodKind(
          firstRow.period_kind,
          firstRow.sport_id,
        ),
        latestClosingTick: closingTicks[0] ?? null,
        latestTick: firstRow,
        closingTicks,
        allTicks: sortedAll,
      });
    }

    return {
      rowCount: rows.length,
      closingRowCount,
      byKey,
    };
  }
}
