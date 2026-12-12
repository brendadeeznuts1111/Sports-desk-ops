/**
 * Web-standard (Cloudflare Workers + Bun compatible) Pandora/Spandora Socket.IO wire decoder,
 * RFC-6902 JSON Patch applicator, and live event/score extractors.
 *
 * Uses `DecompressionStream("gzip")` + `crypto.subtle.digest("SHA-256", ...)` with zero Bun-only
 * or Node-only runtime dependencies and zero module-scope entropy.
 *
 * @file workers/ppm-live-ticks/src/spandora_wire.ts
 */

import {
  PPM_BINARY_PACKED_CODECS,
  PPM_HARDCODED_MARKET_CODECS,
  PPM_LINE_KEYED_CODECS,
  PPM_MARKET_CATEGORY_NAMES,
  decodePpmBinaryKey,
  ppmPlayerPropScaleFactor,
  resolvePpmMarketCodec,
  unpackPpmBinaryKey,
  type PpmCodecResolutionSource,
  type PpmDecodedBinaryKey,
  type PpmLineKeyedSubtype,
  type PpmMarketCategoryName,
  type PpmMarketCodec,
  type PpmResolvedMarketCodec,
} from "../../../lib/ppm_market_codec.ts";
import {
  classifyPpmMarket,
  PPM_MARKET_SHAPE_METRIC_NAMES,
  PpmMarketShapeTracker,
  PpmTopicWagerTypeStore,
  parsePpmWagerTypeCatalog,
  topicFlavorFromPpmTopic,
  type PpmMarketShape,
  type PpmMarketShapeCounters,
  type PpmMarketShapeLogEvent,
  type PpmMarketShapeLogger,
  type PpmWagerTypeCatalog,
  type PpmWagerTypeEntry,
  type PpmWagerTypeRef,
} from "../../../lib/ppm_market_shape.ts";

export {
  classifyPpmMarket,
  decodePpmBinaryKey,
  PPM_BINARY_PACKED_CODECS,
  PPM_HARDCODED_MARKET_CODECS,
  PPM_LINE_KEYED_CODECS,
  PPM_MARKET_CATEGORY_NAMES,
  PPM_MARKET_SHAPE_METRIC_NAMES,
  PpmMarketShapeTracker,
  PpmTopicWagerTypeStore,
  parsePpmWagerTypeCatalog,
  ppmPlayerPropScaleFactor,
  resolvePpmMarketCodec,
  topicFlavorFromPpmTopic,
  unpackPpmBinaryKey,
  type PpmCodecResolutionSource,
  type PpmDecodedBinaryKey,
  type PpmLineKeyedSubtype,
  type PpmMarketCategoryName,
  type PpmMarketCodec,
  type PpmMarketShape,
  type PpmMarketShapeCounters,
  type PpmMarketShapeLogEvent,
  type PpmMarketShapeLogger,
  type PpmResolvedMarketCodec,
  type PpmWagerTypeCatalog,
  type PpmWagerTypeEntry,
  type PpmWagerTypeRef,
};

export type PpmFeedFlavor = "live" | "prematch";

export const PPM_DEFAULT_LINE_SET = "U0VWU1NWUkJSMFU9";
export const PPM_LIVE_EVENT_DATA_TOPIC = `live.main.${PPM_DEFAULT_LINE_SET}.eventData`;

export function eventDataTopicForFlavor(
  lineSet = PPM_DEFAULT_LINE_SET,
  flavor: PpmFeedFlavor = "live",
): string {
  return `${flavor}.main.${lineSet}.eventData`;
}

export function liveCoefficientsTopic(
  eventId: number | string,
  lineSet = PPM_DEFAULT_LINE_SET,
  flavor: PpmFeedFlavor = "live",
): string {
  return `${flavor}.main.${lineSet}.eventCoefficients.${eventId}`;
}

export interface LeagueCatalogEntry {
  readonly leagueId: number;
  readonly name: string | null;
  readonly slug: string | null;
}

export interface SportCatalogEntry {
  readonly sportId: number;
  readonly name: string;
  readonly sortOrder: number | null;
  readonly periodOrder: string | null;
}

export interface MarketCatalogEntry {
  readonly marketId: number;
  readonly name: string | null;
  readonly shortName: string | null;
  readonly tp: number | null;
  readonly mcId: number | null;
  readonly mcName: PpmMarketCategoryName | null;
  readonly codec: PpmMarketCodec;
  readonly lineSubtype: PpmLineKeyedSubtype;
  readonly isStandardLine: boolean;
  readonly isBinaryPacked: boolean;
  readonly isDestroyed: boolean;
}

export type PpmMarketKind =
  "SPREAD" | "TOTAL" | "TEAM_TOTAL" | "MONEYLINE" | "OTHER";

export interface PpmExtractedMarketLine {
  readonly marketId: number;
  readonly marketKind: PpmMarketKind;
  readonly periodKey: string;
  readonly periodKind: string;
  readonly line: number | null;
  readonly oddsA: number | null;
  readonly oddsB: number | null;
  readonly twoSided: boolean;
}

export interface JsonPatchOp {
  readonly op: "add" | "replace" | "remove" | string;
  readonly path: string;
  readonly value?: unknown;
}

export interface DecodedSpandoraFrame {
  readonly isDiff: boolean;
  readonly payload: Record<string, unknown> | null;
  readonly patch: readonly JsonPatchOp[] | null;
  readonly ti: {
    readonly h?: string;
    readonly lfh?: string;
    readonly t?: number;
  } | null;
  readonly rawSha256: string;
}

/**
 * Event metadata extracted from Pandora `eventData`.
 *
 * `team1` / `team2` preserve Pandora's slot `[0]` / `[1]` rotation order (Away / Home
 * on US sports; Home / Away on international soccer), matching `lib/live_bets.ts`.
 */
export interface LiveEventMeta {
  readonly eventId: number;
  readonly sportId: number;
  readonly leagueId: number;
  readonly inPlay: boolean;
  readonly isBlocked: boolean;
  readonly halfTime: boolean;
  readonly stateCode: number;
  readonly team1: string | null;
  readonly team2: string | null;
  readonly team1Id: number | null;
  readonly team2Id: number | null;
  readonly startTimeUnix: number | null;
}

export interface ScoreSnapshot {
  readonly homeScore: number | null;
  readonly awayScore: number | null;
  readonly period: number | null;
  readonly clockSec: number | null;
  readonly updatedAtMs: number | null;
}

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
const UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: false,
});
const UTF8_ENCODER = new TextEncoder();

export const EVENT_DATA_LOCK_RE =
  /^\/s\/(\d+)\/(\d+)\/(\d+)\/(\d+)\/12\/(l|ip|ht|s)$/;
export const EVENT_DATA_REMOVE_RE = /^\/s\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

async function gunzipBounded(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const writePromise = writer.write(copy).then(() => writer.close());

  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_DECOMPRESSED_BYTES) {
          throw new Error(
            `spandora gzip payload exceeds ${MAX_DECOMPRESSED_BYTES} bytes`,
          );
        }
        chunks.push(value);
      }
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  let view: Uint8Array<ArrayBuffer>;
  if (typeof data === "string") {
    view = UTF8_ENCODER.encode(data) as Uint8Array<ArrayBuffer>;
  } else if (
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    view = data as Uint8Array<ArrayBuffer>;
  } else {
    view = new Uint8Array(data.byteLength);
    view.set(data);
  }
  const digest = await crypto.subtle.digest("SHA-256", view);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Decode a gzip-compressed binary Socket.IO attachment from Pandora/Spandora.
 * Preserves BOTH `isDiff: false` object snapshots AND `isDiff: true` RFC-6902 patch arrays.
 */
export async function decodeSpandoraFrame(
  bytes: Uint8Array,
): Promise<DecodedSpandoraFrame> {
  if (
    bytes.byteLength < 2 ||
    bytes[0] !== GZIP_MAGIC_0 ||
    bytes[1] !== GZIP_MAGIC_1
  ) {
    throw new Error("spandora frame is not gzip-compressed");
  }
  const decompressed = await gunzipBounded(bytes);
  const text = UTF8_DECODER.decode(decompressed);
  const hasUtf8Bom =
    decompressed.byteLength >= 3 &&
    decompressed[0] === 0xef &&
    decompressed[1] === 0xbb &&
    decompressed[2] === 0xbf;
  const rawSha256 = await sha256Hex(
    hasUtf8Bom ? decompressed.subarray(3) : decompressed,
  );
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed) || typeof parsed.isDiff !== "boolean") {
    throw new Error("spandora frame missing boolean isDiff");
  }

  const rawTi = isRecord(parsed.ti)
    ? {
        ...(typeof parsed.ti.h === "string" ? { h: parsed.ti.h } : {}),
        ...(typeof parsed.ti.lfh === "string" ? { lfh: parsed.ti.lfh } : {}),
        ...(typeof parsed.ti.t === "number" ? { t: parsed.ti.t } : {}),
      }
    : null;

  if (Array.isArray(parsed.payload)) {
    const patch: JsonPatchOp[] = [];
    for (const item of parsed.payload) {
      if (
        isRecord(item) &&
        typeof item.op === "string" &&
        typeof item.path === "string"
      ) {
        patch.push({
          op: item.op,
          path: item.path,
          ...(item.value !== undefined ? { value: item.value } : {}),
        });
      }
    }
    return {
      isDiff: parsed.isDiff,
      payload: null,
      patch,
      ti: rawTi,
      rawSha256,
    };
  }

  return {
    isDiff: parsed.isDiff,
    payload: isRecord(parsed.payload) ? parsed.payload : null,
    patch: null,
    ti: rawTi,
    rawSha256,
  };
}

/** Extract the topic name from a Socket.IO binary attachment header (`451-["topic",{"_placeholder":true,"num":0}]`). */
export function parseBinaryAttachmentTopic(frame: string): string | null {
  if (!frame.startsWith("451-")) return null;
  try {
    const parsed = JSON.parse(frame.slice(4)) as unknown;
    if (
      Array.isArray(parsed) &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0
    ) {
      return parsed[0];
    }
  } catch {
    // ignore: non-JSON Socket.IO frame has no event name
    return null;
  }
  return null;
}

function unescapeJsonPointerToken(token: string): string {
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CANONICAL_ARRAY_IDX_RE = /^(?:0|[1-9]\d*)$/;
const CANONICAL_POS_INT_RE = /^[1-9]\d*$/;

function parseCanonicalPositiveId(rawKey: string): number | null {
  if (!CANONICAL_POS_INT_RE.test(rawKey)) return null;
  const n = Number(rawKey);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Minimal zero-dependency RFC-6902 JSON Patch applicator (`add`, `replace`, `remove`).
 * Blocks prototype-polluting keys and non-canonical array indices.
 */
export function applyJsonPatchInPlace(
  root: Record<string, unknown>,
  ops: readonly JsonPatchOp[],
): void {
  for (const op of ops) {
    if (!op.path.startsWith("/")) continue;
    const segments = op.path.slice(1).split("/").map(unescapeJsonPointerToken);
    if (segments.some((seg) => seg === "" || FORBIDDEN_PATCH_KEYS.has(seg))) {
      continue;
    }

    let cursor: unknown = root;
    let valid = true;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      if (Array.isArray(cursor)) {
        if (!CANONICAL_ARRAY_IDX_RE.test(seg)) {
          valid = false;
          break;
        }
        const idx = Number(seg);
        if (idx < 0 || idx >= cursor.length) {
          valid = false;
          break;
        }
        cursor = cursor[idx];
      } else if (isRecord(cursor)) {
        if (!Object.hasOwn(cursor, seg)) {
          if (op.op === "add" || op.op === "replace") {
            cursor[seg] = {};
          } else {
            valid = false;
            break;
          }
        }
        cursor = cursor[seg];
      } else {
        valid = false;
        break;
      }
    }
    if (!valid || cursor === null || typeof cursor !== "object") continue;

    const leaf = segments[segments.length - 1]!;
    if (Array.isArray(cursor)) {
      if (op.op === "add" && leaf === "-") {
        cursor.push(op.value);
        continue;
      }
      if (!CANONICAL_ARRAY_IDX_RE.test(leaf)) continue;
      const idx = Number(leaf);
      if (op.op === "remove") {
        if (idx < cursor.length) cursor.splice(idx, 1);
      } else if (op.op === "add") {
        if (idx <= cursor.length) cursor.splice(idx, 0, op.value);
      } else if (op.op === "replace") {
        if (idx < cursor.length) cursor[idx] = op.value;
      }
    } else if (isRecord(cursor)) {
      if (op.op === "remove") {
        delete cursor[leaf];
      } else if (op.op === "add" || op.op === "replace") {
        cursor[leaf] = op.value;
      }
    }
  }
}

function extractTeamTuple(raw: unknown): {
  readonly name: string | null;
  readonly teamId: number | null;
} {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { name: null, teamId: null };
  }
  const name =
    typeof raw[0] === "string" && raw[0].trim() !== "" ? raw[0].trim() : null;
  const teamId =
    raw.length > 3 &&
    typeof raw[3] === "number" &&
    Number.isSafeInteger(raw[3]) &&
    raw[3] > 0
      ? raw[3]
      : null;
  return { name, teamId };
}

/** Extract live event metadata entries (scores slot12 plus team tuples & start time) from a decoded `eventData` snapshot payload. */
export function extractLiveEventsFromEventData(
  payload: Record<string, unknown>,
): LiveEventMeta[] {
  const out: LiveEventMeta[] = [];
  const sports = payload.s;
  if (!isRecord(sports)) return out;

  for (const [sportKey, countries] of Object.entries(sports)) {
    const sportId = parseCanonicalPositiveId(sportKey);
    if (sportId === null || !isRecord(countries)) continue;
    for (const leagues of Object.values(countries)) {
      if (!isRecord(leagues)) continue;
      for (const [leagueKey, events] of Object.entries(leagues)) {
        const leagueId = parseCanonicalPositiveId(leagueKey);
        if (leagueId === null || !isRecord(events)) continue;
        for (const [eidKey, row] of Object.entries(events)) {
          const eventId = parseCanonicalPositiveId(eidKey);
          if (eventId === null || !Array.isArray(row) || row.length === 0) {
            continue;
          }
          const slot12 = isRecord(row[12]) ? row[12] : row[row.length - 1];
          if (!isRecord(slot12)) continue;
          const inPlay = slot12.ip === true || slot12.ip === 1;
          const isBlocked = slot12.l === true || slot12.l === 1;
          const halfTime = slot12.ht === true || slot12.ht === 1;
          const stateCode =
            typeof slot12.s === "number" && Number.isSafeInteger(slot12.s)
              ? slot12.s
              : 0;
          const t1 = extractTeamTuple(row[0]);
          const t2 = extractTeamTuple(row[1]);
          const startTimeUnix =
            row.length > 2 &&
            typeof row[2] === "number" &&
            Number.isSafeInteger(row[2]) &&
            row[2] > 0 &&
            row[2] < 10_000_000_000
              ? row[2]
              : null;
          out.push({
            eventId,
            sportId,
            leagueId,
            inPlay,
            isBlocked,
            halfTime,
            stateCode,
            team1: t1.name,
            team2: t2.name,
            team1Id: t1.teamId,
            team2Id: t2.teamId,
            startTimeUnix,
          });
        }
      }
    }
  }
  return out;
}

export interface SelectTargetSubscriptionOptions {
  readonly flavor: PpmFeedFlavor;
  readonly maxSubscribed: number;
  readonly nowSec: number;
  readonly currentlySubscribed?: ReadonlySet<number>;
  readonly hysteresisSec?: number;
}

/**
 * Select up to `maxSubscribed` event metadata entries to subscribe for `eventCoefficients`.
 *
 * For `prematch`, prioritizes soonest upcoming kickoffs across all sports (instead of
 * ascending `sport_id` insertion order, which starves non-Basketball sports under heavy
 * NBA/NCAA boards), with bounded hysteresis for already-subscribed events to avoid churn.
 */
export function selectTargetSubscriptionEvents(
  events: readonly LiveEventMeta[],
  options: SelectTargetSubscriptionOptions,
): LiveEventMeta[] {
  const maxSub =
    Number.isFinite(options.maxSubscribed) && options.maxSubscribed > 0
      ? Math.trunc(options.maxSubscribed)
      : 0;
  if (maxSub <= 0) return [];

  const matching = events.filter((ev) =>
    options.flavor === "prematch" ? !ev.inPlay : ev.inPlay,
  );
  if (matching.length === 0) return [];

  const current = options.currentlySubscribed;

  if (options.flavor === "live") {
    return [...matching]
      .sort((a, b) => {
        const aSub = current?.has(a.eventId) === true ? 0 : 1;
        const bSub = current?.has(b.eventId) === true ? 0 : 1;
        if (aSub !== bSub) return aSub - bSub;
        return a.eventId - b.eventId;
      })
      .slice(0, maxSub);
  }

  const hysteresisSec =
    options.hysteresisSec !== undefined &&
    Number.isFinite(options.hysteresisSec) &&
    options.hysteresisSec >= 0
      ? options.hysteresisSec
      : 1_800;
  const staleCutoffSec = options.nowSec - 900;

  const rankFor = (
    ev: LiveEventMeta,
  ): {
    readonly tier: number;
    readonly primary: number;
    readonly secondary: number;
  } => {
    if (ev.startTimeUnix !== null && ev.startTimeUnix >= staleCutoffSec) {
      const bonus = current?.has(ev.eventId) === true ? hysteresisSec : 0;
      return {
        tier: 0,
        primary: ev.startTimeUnix - bonus,
        secondary: ev.startTimeUnix,
      };
    }
    if (ev.startTimeUnix !== null) {
      return {
        tier: 1,
        primary: -ev.startTimeUnix,
        secondary: ev.startTimeUnix,
      };
    }
    return {
      tier: 2,
      primary: ev.eventId,
      secondary: ev.eventId,
    };
  };

  return [...matching]
    .sort((a, b) => {
      const ra = rankFor(a);
      const rb = rankFor(b);
      if (ra.tier !== rb.tier) return ra.tier - rb.tier;
      if (ra.primary !== rb.primary) return ra.primary - rb.primary;
      if (ra.secondary !== rb.secondary) return ra.secondary - rb.secondary;
      return a.eventId - b.eventId;
    })
    .slice(0, maxSub);
}

/** Extract live score, period, clock, and upstream timestamp from an `eventCoefficients.<eID>` object. */
export function extractScoreSnapshot(
  doc: Record<string, unknown>,
): ScoreSnapshot {
  const meta = doc.m;
  if (!isRecord(meta)) {
    return {
      homeScore: null,
      awayScore: null,
      period: null,
      clockSec: null,
      updatedAtMs: null,
    };
  }
  const scores = Array.isArray(meta.m) ? meta.m : null;
  const homeRaw = scores && scores.length >= 2 ? Number(scores[0]) : Number.NaN;
  const awayRaw = scores && scores.length >= 2 ? Number(scores[1]) : Number.NaN;
  const periodRaw = typeof meta.gp === "number" ? meta.gp : Number.NaN;
  const clockRaw = typeof meta.t === "number" ? meta.t : Number.NaN;
  const tuRaw = typeof meta.tu === "number" ? meta.tu : Number.NaN;
  return {
    homeScore: Number.isFinite(homeRaw) ? homeRaw : null,
    awayScore: Number.isFinite(awayRaw) ? awayRaw : null,
    period: Number.isFinite(periodRaw) ? periodRaw : null,
    clockSec: Number.isFinite(clockRaw) ? clockRaw : null,
    updatedAtMs: Number.isFinite(tuRaw) ? tuRaw : null,
  };
}

/**
 * Extract `(leagueId, name, slug)` entries from a decoded `live.leagues` or `prematch.leagues`
 * snapshot payload (`{ "4": { n: "NFL", in: "nfl" }, "5": { in: "ncaa" }, ... }`).
 */
export function extractLeagueCatalog(
  payload: Record<string, unknown>,
): LeagueCatalogEntry[] {
  const out: LeagueCatalogEntry[] = [];
  for (const [key, val] of Object.entries(payload)) {
    const leagueId = parseCanonicalPositiveId(key);
    if (leagueId === null || !isRecord(val)) continue;
    const rawName = typeof val.n === "string" ? val.n.trim() : "";
    const rawSlug = typeof val.in === "string" ? val.in.trim() : "";
    if (rawName === "" && rawSlug === "") continue;
    out.push({
      leagueId,
      name: rawName !== "" ? rawName : null,
      slug: rawSlug !== "" ? rawSlug : null,
    });
  }
  return out;
}

/**
 * Extract named `(sportId, name, sortOrder, periodOrder)` entries from a decoded
 * `live.sports` or `prematch.sports` snapshot payload, skipping unnamed placeholders like `323: {}`.
 */
export function extractSportCatalog(
  payload: Record<string, unknown>,
): SportCatalogEntry[] {
  const out: SportCatalogEntry[] = [];
  for (const [key, val] of Object.entries(payload)) {
    const sportId = parseCanonicalPositiveId(key);
    if (sportId === null || !isRecord(val)) {
      continue;
    }
    const rawName = typeof val.n === "string" ? val.n.trim() : "";
    if (rawName === "") continue;
    const sortOrder =
      typeof val.o === "number" && Number.isFinite(val.o) ? val.o : null;
    const rawPo = typeof val.po === "string" ? val.po.trim() : "";
    const periodOrder = rawPo !== "" ? rawPo : null;
    out.push({
      sportId,
      name: rawName,
      sortOrder,
      periodOrder,
    });
  }
  out.sort((a, b) => a.sportId - b.sportId);
  return out;
}

const CATEGORY_NAME_BY_MC_ID: ReadonlyMap<number, PpmMarketCategoryName> =
  new Map(
    Object.entries(PPM_MARKET_CATEGORY_NAMES).map(([id, label]) => [
      Number(id),
      label,
    ]),
  );

/**
 * Extract sorted, codec-resolved market catalog rows from a decoded `live.wagerTypes`
 * or `prematch.wagerTypes` snapshot payload.
 */
export function extractMarketCatalogFromWagerTypes(
  payload: Record<string, unknown>,
): MarketCatalogEntry[] {
  const parsed = parsePpmWagerTypeCatalog(payload);
  const out: MarketCatalogEntry[] = [];
  for (const [marketId, entry] of parsed.entries()) {
    const rawEntry = payload[String(marketId)];
    const shortName =
      isRecord(rawEntry) &&
      typeof rawEntry.sn === "string" &&
      rawEntry.sn.trim() !== ""
        ? rawEntry.sn.trim()
        : null;
    const rawName = entry.name !== undefined ? entry.name.trim() : "";
    const name = rawName !== "" ? rawName : null;
    const tp =
      entry.tp !== undefined && Number.isFinite(entry.tp) ? entry.tp : null;
    const mcId =
      entry.mcId !== undefined && Number.isInteger(entry.mcId)
        ? entry.mcId
        : null;
    const mcName =
      mcId !== null ? (CATEGORY_NAME_BY_MC_ID.get(mcId) ?? null) : null;
    const resolved = resolvePpmMarketCodec(marketId, entry);
    out.push({
      marketId,
      name,
      shortName,
      tp,
      mcId,
      mcName,
      codec: resolved.codec,
      lineSubtype: resolved.lineSubtype,
      isStandardLine: resolved.isStandardLineMarket,
      isBinaryPacked: resolved.isBinaryPacked,
      isDestroyed: resolved.isDestroyed,
    });
  }
  if (out.length > 0 && !parsed.has(1)) {
    out.push({
      marketId: 1,
      name: "1X2",
      shortName: "1X2",
      tp: 1,
      mcId: 1,
      mcName: "MAIN_LINES",
      codec: "figureLess",
      lineSubtype: null,
      isStandardLine: false,
      isBinaryPacked: false,
      isDestroyed: false,
    });
  }
  out.sort((a, b) => a.marketId - b.marketId);
  return out;
}

const PPM_PLACEHOLDER_DECIMAL = 1.001;

function asPpmDecimal(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value > PPM_PLACEHOLDER_DECIMAL
    ? Math.round(value * 1_000_000) / 1_000_000
    : null;
}

function pairPricesLikeBook(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return false;
  const sum = 1 / a + 1 / b;
  return sum >= 1.0 && sum <= 1.3;
}

/**
 * Map a Pandora market entry to canonical market kind via the 9-codec resolver
 * (covering `tp ∈ {5, 6, 7, 8}` plus all 36 legacy/override O/U & Spread
 * markets such as `97/98/101/103/104/108/152/173/174`) while restricting
 * 2-way `MONEYLINE` strictly to `marketId === 3` (`marketId === 1` 1X2 and
 * `marketId === 2` Double Chance stay `OTHER`). Never falls back to a
 * `marketId` allowlist for line-keyed markets when the catalog omits an entry.
 */
export function mapPpmMarketKind(
  marketId: number,
  wagerType?: PpmWagerTypeRef | null,
): PpmMarketKind {
  if (wagerType !== null && wagerType !== undefined) {
    const resolved = resolvePpmMarketCodec(marketId, wagerType);
    if (resolved.lineSubtype === "spread") return "SPREAD";
    if (resolved.lineSubtype === "total") return "TOTAL";
    if (
      resolved.lineSubtype === "team-total-1" ||
      resolved.lineSubtype === "team-total-2"
    ) {
      return "TEAM_TOTAL";
    }
    if (
      marketId === 3 &&
      resolved.codec === "figureLess" &&
      (wagerType.tp === undefined || wagerType.tp === 3)
    ) {
      return "MONEYLINE";
    }
    return "OTHER";
  }
  if (marketId === 3) {
    return "MONEYLINE";
  }
  return "OTHER";
}

/** Maximum tolerated drift from DO wall clock for Pandora `ti.t` / `doc.m.tu` frame timestamps. */
export const PPM_FRAME_TS_MAX_SKEW_MS = 60_000;

/**
 * Pandora sports whose coefficient period buckets `s1..s4` represent quarters (`Q1..Q4`):
 * Basketball (`2`), Football (`3`), College Basketball (`102`, `165`), CFL Football (`217`).
 */
export const PPM_QUARTER_SPORT_IDS: ReadonlySet<number> = new Set([
  2, 3, 102, 165, 217,
]);

/**
 * Pandora hockey sports where `h1` represents 60-minute Regulation Time (`REG`) and
 * `s1..s3` represent periods (`1P..3P`): Hockey (`4`), Hockey World Juniors (`202`).
 */
export const PPM_HOCKEY_PERIOD_SPORT_IDS: ReadonlySet<number> = new Set([
  4, 202,
]);

/**
 * Resolve the observation timestamp for a Pandora frame (`ppm_line_ticks` or lock/kickoff state):
 * - Initial full snapshots (`isDiff === false`) always use observation `nowMs` (Pandora snapshot
 *   `ti.t` frequently reflects hours-stale upstream edits).
 * - Diff frames (`isDiff === true`) honor `frameTiMs` only when finite and within `maxSkewMs` of
 *   `nowMs`; otherwise fall back to `nowMs`.
 */
export function resolvePpmFrameTsMs(
  nowMs: number,
  isDiff: boolean,
  frameTiMs: number | null | undefined,
  maxSkewMs = PPM_FRAME_TS_MAX_SKEW_MS,
): number {
  const safeNowMs = Math.trunc(nowMs);
  if (
    isDiff &&
    typeof frameTiMs === "number" &&
    Number.isFinite(frameTiMs) &&
    Math.abs(safeNowMs - frameTiMs) <= maxSkewMs
  ) {
    return Math.trunc(frameTiMs);
  }
  return safeNowMs;
}

/**
 * Resolve the observation timestamp for a `ppm_live_ticks` scoreboard/state row:
 * Honors `scoreboardUpdatedAtMs` (`doc.m.tu`) ONLY when the scoreboard was actually touched in
 * this frame AND `doc.m.tu` is finite and within `maxSkewMs` of `nowMs`; otherwise uses
 * `resolvePpmFrameTsMs` so frozen halftime/timeout `doc.m.tu` never rewinds odds updates.
 */
export function resolvePpmScoreTickTsMs(
  nowMs: number,
  isDiff: boolean,
  frameTiMs: number | null | undefined,
  scoreboardUpdatedAtMs: number | null | undefined,
  scoreboardTouched: boolean,
  maxSkewMs = PPM_FRAME_TS_MAX_SKEW_MS,
): number {
  const safeNowMs = Math.trunc(nowMs);
  if (
    scoreboardTouched &&
    typeof scoreboardUpdatedAtMs === "number" &&
    Number.isFinite(scoreboardUpdatedAtMs) &&
    Math.abs(safeNowMs - scoreboardUpdatedAtMs) <= maxSkewMs
  ) {
    return Math.trunc(scoreboardUpdatedAtMs);
  }
  return resolvePpmFrameTsMs(safeNowMs, isDiff, frameTiMs, maxSkewMs);
}

export interface CoefficientsPatchScope {
  readonly scoreboardTouched: boolean;
  readonly coeffTouched: boolean;
  readonly coeffFullScan: boolean;
  /** Touched periodKey -> touched marketKey set (`null` means scan all markets in that period). */
  readonly touchedMarketsByPeriod: ReadonlyMap<
    string,
    ReadonlySet<string> | null
  >;
}

function unescapeJsonPointerSegment(seg: string): string {
  return seg.replace(/~1/g, "/").replace(/~0/g, "~");
}

/**
 * Inspect an `eventCoefficients.<eID>` RFC-6902 patch array to determine whether scoreboard `/m`
 * or odds `/c` subtrees changed, and which `(periodKey, marketKey)` pairs were touched.
 */
export function inspectCoefficientsPatch(
  patch: readonly JsonPatchOp[],
): CoefficientsPatchScope {
  let scoreboardTouched = false;
  let coeffTouched = false;
  let coeffFullScan = false;
  const touched = new Map<string, Set<string> | null>();

  for (const op of patch) {
    const path = op.path;
    if (path === "" || path === "/") {
      scoreboardTouched = true;
      coeffTouched = true;
      coeffFullScan = true;
      continue;
    }
    if (path === "/m" || path.startsWith("/m/")) {
      scoreboardTouched = true;
      continue;
    }
    if (path === "/c") {
      coeffTouched = true;
      coeffFullScan = true;
      continue;
    }
    if (path.startsWith("/c/")) {
      coeffTouched = true;
      if (coeffFullScan) continue;
      const rawParts = path.slice(3).split("/");
      const rawPeriod = rawParts[0] ?? "";
      const periodKey = unescapeJsonPointerSegment(rawPeriod);
      if (periodKey === "") {
        coeffFullScan = true;
        continue;
      }
      if (rawParts.length === 1) {
        touched.set(periodKey, null);
        continue;
      }
      const rawMarket = rawParts[1] ?? "";
      const marketKey = unescapeJsonPointerSegment(rawMarket);
      if (marketKey === "") {
        touched.set(periodKey, null);
        continue;
      }
      const existing = touched.get(periodKey);
      if (existing === undefined) {
        touched.set(periodKey, new Set([marketKey]));
      } else if (existing !== null) {
        existing.add(marketKey);
      }
    }
  }

  return {
    scoreboardTouched,
    coeffTouched,
    coeffFullScan,
    touchedMarketsByPeriod: touched,
  };
}

/**
 * Map Spandora period bucket keys (`m`, `h1`, `h2`, `q1..q4`, `s1..s5`, `p1..p3`) to canonical
 * period kind, accounting for sport-specific `s1..s4` and `h1` semantics when `sportId` is known.
 */
export function mapPpmPeriodKind(periodKey: string, sportId?: number): string {
  const k = periodKey.trim().toLowerCase();
  if (k === "m" || k === "full" || k === "fg") return "FG";
  if (
    k === "reg" ||
    k === "regulation" ||
    k === "regulation_time" ||
    k === "reg_time" ||
    k === "60m" ||
    k === "60_min" ||
    k === "60 min" ||
    k === "regular_time"
  ) {
    return "REG";
  }

  if (sportId !== undefined && PPM_HOCKEY_PERIOD_SPORT_IDS.has(sportId)) {
    if (k === "h1" || k === "1h") return "REG";
    if (k === "s1") return "1P";
    if (k === "s2") return "2P";
    if (k === "s3") return "3P";
  }

  if (sportId !== undefined && PPM_QUARTER_SPORT_IDS.has(sportId)) {
    if (k === "s1") return "Q1";
    if (k === "s2") return "Q2";
    if (k === "s3") return "Q3";
    if (k === "s4") return "Q4";
  }

  if (k === "h1" || k === "1h") return "H1";
  if (k === "h2" || k === "2h") return "H2";
  if (k === "q1" || k === "1q") return "Q1";
  if (k === "q2" || k === "2q") return "Q2";
  if (k === "q3" || k === "3q") return "Q3";
  if (k === "q4" || k === "4q") return "Q4";
  if (k === "p1" || k === "1p") return "1P";
  if (k === "p2" || k === "2p") return "2P";
  if (k === "p3" || k === "3p") return "3P";
  if (/^s\d+$/.test(k)) return k.toUpperCase();
  return k.toUpperCase() || "FG";
}

export interface ExtractMarketLinesOptions {
  readonly sportId?: number | undefined;
  readonly touchedMarketsByPeriod?:
    ReadonlyMap<string, ReadonlySet<string> | null> | undefined;
  readonly onLog?: PpmMarketShapeLogger | undefined;
  readonly onMetrics?: ((counters: PpmMarketShapeCounters) => void) | undefined;
}

/**
 * Extract primary reference market lines & decimal odds from an `eventCoefficients.<eID>` document
 * (`doc.c[periodKey][marketId] = { o: { [lineOrSel]: number | [a, b] }, r?: refLine }`).
 * Classifies line-keyed markets via `resolvePpmMarketCodec` + `PpmMarketShapeTracker`.
 * Handles absent/empty line-keyed nodes and all-placeholder pairs without falling back to `OTHER`.
 */
export function extractMarketLinesFromCoefficients(
  doc: Record<string, unknown>,
  wagerTypes: PpmWagerTypeCatalog,
  options: ExtractMarketLinesOptions = {},
): PpmExtractedMarketLine[] {
  const coeffRoot = doc.c;
  const tracker = new PpmMarketShapeTracker(options.onLog);
  if (!isRecord(coeffRoot)) {
    tracker.flushLogs();
    options.onMetrics?.(tracker.snapshot());
    return [];
  }

  const catalogNonEmpty = wagerTypes.size > 0;
  const out: PpmExtractedMarketLine[] = [];
  const periodEntries: Array<
    [string, Record<string, unknown>, ReadonlySet<string> | null]
  > = [];

  if (options.touchedMarketsByPeriod !== undefined) {
    for (const [
      periodKey,
      touchedMarkets,
    ] of options.touchedMarketsByPeriod.entries()) {
      if (!Object.hasOwn(coeffRoot, periodKey)) continue;
      const periodMarkets = coeffRoot[periodKey];
      if (!isRecord(periodMarkets)) continue;
      periodEntries.push([periodKey, periodMarkets, touchedMarkets]);
    }
  } else {
    for (const [periodKey, periodMarkets] of Object.entries(coeffRoot)) {
      if (!isRecord(periodMarkets)) continue;
      periodEntries.push([periodKey, periodMarkets, null]);
    }
  }

  for (const [periodKey, periodMarkets, touchedMarkets] of periodEntries) {
    const periodKind = mapPpmPeriodKind(periodKey, options.sportId);
    const marketEntries: Array<[string, unknown]> = [];
    if (touchedMarkets !== null) {
      for (const marketKey of touchedMarkets) {
        if (!Object.hasOwn(periodMarkets, marketKey)) continue;
        marketEntries.push([marketKey, periodMarkets[marketKey]]);
      }
    } else {
      for (const entry of Object.entries(periodMarkets)) {
        marketEntries.push(entry);
      }
    }

    for (const [marketKey, node] of marketEntries) {
      if (!/^[1-9]\d*$/.test(marketKey)) continue;
      const marketId = Number(marketKey);
      if (!Number.isSafeInteger(marketId) || marketId <= 0) {
        continue;
      }
      const wagerType = wagerTypes.get(marketId);
      const resolvedCodec =
        wagerType !== undefined
          ? resolvePpmMarketCodec(marketId, wagerType)
          : null;
      const lineKeyed = resolvedCodec?.isStandardLineMarket ?? false;
      const suppressMissingTp =
        catalogNonEmpty &&
        wagerType === undefined &&
        PPM_HARDCODED_MARKET_CODECS.get(marketId) === "figureLess";
      tracker.classify(marketId, wagerType, {
        lineKeyedOverride: lineKeyed,
        suppressMissingTp,
      });
      const marketKind = mapPpmMarketKind(marketId, wagerType);
      const refLine =
        isRecord(node) && typeof node.r === "number" && Number.isFinite(node.r)
          ? node.r
          : null;

      if (lineKeyed) {
        if (!isRecord(node) || !isRecord(node.o)) {
          out.push({
            marketId,
            marketKind,
            periodKey,
            periodKind,
            line: refLine,
            oddsA: null,
            oddsB: null,
            twoSided: false,
          });
          continue;
        }
        let bestLine: number | null = null;
        let bestOddsA: number | null = null;
        let bestOddsB: number | null = null;
        let bestTwoSided = false;
        let bestScore = Number.POSITIVE_INFINITY;

        for (const [key, raw] of Object.entries(node.o)) {
          const lineNum = Number(key);
          if (!Number.isFinite(lineNum) || key.trim() === "") continue;
          let oddsA: number | null = null;
          let oddsB: number | null = null;
          if (Array.isArray(raw)) {
            oddsA = asPpmDecimal(raw[0]);
            oddsB = asPpmDecimal(raw[1]);
          } else {
            oddsA = asPpmDecimal(raw);
          }
          if (oddsA === null && oddsB === null) continue;
          const twoSided = pairPricesLikeBook(oddsA, oddsB);
          const isRef = refLine !== null && Math.abs(lineNum - refLine) < 1e-6;
          // Prefer exact reference line `r`, then two-sided quotes closest to balanced odds (2.0/2.0).
          const balanceDist =
            oddsA !== null && oddsB !== null ? Math.abs(oddsA - oddsB) : 100;
          const rankScore =
            (isRef ? 0 : 1_000) + (twoSided ? 0 : 500) + balanceDist;
          if (rankScore < bestScore) {
            bestScore = rankScore;
            bestLine = lineNum;
            bestOddsA = oddsA;
            bestOddsB = oddsB;
            bestTwoSided = twoSided;
          }
        }
        if (bestLine !== null) {
          out.push({
            marketId,
            marketKind,
            periodKey,
            periodKind,
            line: bestLine,
            oddsA: bestOddsA,
            oddsB: bestOddsB,
            twoSided: bestTwoSided,
          });
        } else {
          out.push({
            marketId,
            marketKind,
            periodKey,
            periodKind,
            line: refLine,
            oddsA: null,
            oddsB: null,
            twoSided: false,
          });
        }
      } else if (
        marketKind === "MONEYLINE" &&
        isRecord(node) &&
        isRecord(node.o)
      ) {
        const rawA = Object.hasOwn(node.o, "1") ? node.o["1"] : undefined;
        const rawB = Object.hasOwn(node.o, "2") ? node.o["2"] : undefined;
        const oddsA = Array.isArray(rawA)
          ? asPpmDecimal(rawA[0])
          : asPpmDecimal(rawA);
        const oddsB = Array.isArray(rawB)
          ? asPpmDecimal(rawB[0])
          : asPpmDecimal(rawB);
        if (oddsA !== null || oddsB !== null) {
          out.push({
            marketId,
            marketKind,
            periodKey,
            periodKind,
            line: refLine,
            oddsA,
            oddsB,
            twoSided: pairPricesLikeBook(oddsA, oddsB),
          });
        }
      }
    }
  }
  tracker.flushLogs();
  options.onMetrics?.(tracker.snapshot());
  return out;
}

/**
 * Bounded per-flavor buffer for coefficient updates that arrive before the
 * corresponding `live.wagerTypes` / `prematch.wagerTypes` catalog has finished
 * decoding on cold start. Evicts oldest non-closing updates first so closing
 * line snapshots are preserved under queue saturation.
 */
export class PpmPendingCatalogQueue<
  T extends {
    readonly isClosing: boolean;
    readonly dedupeKey?: string | undefined;
  },
> {
  private readonly queues = new Map<PpmFeedFlavor, T[]>();
  private readonly maxPerFlavor: number;

  constructor(maxPerFlavor = 500) {
    this.maxPerFlavor =
      Number.isFinite(maxPerFlavor) && maxPerFlavor >= 1
        ? Math.trunc(maxPerFlavor)
        : 500;
  }

  enqueue(flavor: PpmFeedFlavor, item: T): void {
    const queue = this.queues.get(flavor) ?? [];
    if (item.dedupeKey !== undefined) {
      const existingIdx = queue.findIndex(
        (entry) => entry.dedupeKey === item.dedupeKey,
      );
      if (existingIdx >= 0) {
        queue.splice(existingIdx, 1);
        queue.push(item);
        this.queues.set(flavor, queue);
        return;
      }
    }
    if (queue.length >= this.maxPerFlavor) {
      const evictIdx = queue.findIndex((entry) => !entry.isClosing);
      if (evictIdx >= 0) {
        queue.splice(evictIdx, 1);
      } else if (!item.isClosing) {
        return;
      } else {
        queue.splice(0, 1);
      }
    }
    queue.push(item);
    this.queues.set(flavor, queue);
  }

  drain(flavor: PpmFeedFlavor): T[] {
    const queue = this.queues.get(flavor);
    if (!queue || queue.length === 0) return [];
    this.queues.delete(flavor);
    return queue;
  }

  clearNonClosing(flavor?: PpmFeedFlavor): void {
    const flavors: readonly PpmFeedFlavor[] =
      flavor !== undefined ? [flavor] : [...this.queues.keys()];
    for (const target of flavors) {
      const queue = this.queues.get(target);
      if (!queue) continue;
      const closingOnly = queue.filter((entry) => entry.isClosing);
      if (closingOnly.length === 0) {
        this.queues.delete(target);
      } else {
        this.queues.set(target, closingOnly);
      }
    }
  }

  sizeFor(flavor: PpmFeedFlavor): number {
    return this.queues.get(flavor)?.length ?? 0;
  }
}
