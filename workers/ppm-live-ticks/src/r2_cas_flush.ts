/**
 * Content-addressed R2 NDJSON chunk + strong-ETag CAS manifest flusher for `ppm-live-ticks`.
 *
 * Invariants:
 *  - Chunks are written once to `ppm-live-ticks/chunks/<deskDate>/<sha256>.ndjson` using
 *    `onlyIf: { etagDoesNotMatch: "*" }` (`If-None-Match: *`), so duplicate flushes never clobber.
 *  - Pointer manifest `manifests/ppm-live-ticks/latest` strips any weak `^W/` prefix + quotes from
 *    the current ETag and performs conditional CAS (`etagMatches` / `etagDoesNotMatch: "*"`).
 *  - Strictly separates `data_window_max_epoch_ms` (max tick `ts_ms`) from
 *    `r2_published_at_epoch_ms` (wall-clock publish time).
 *  - Stamps the locked 6-axis SportsDesk taxonomy (`office`, `supplier`, `partnerId`, `endpoint`,
 *    `provenance`) on every chunk header and manifest.
 *
 * @file workers/ppm-live-ticks/src/r2_cas_flush.ts
 */

import { defaultWallClock, deskDateUtc, type WallClock } from "./clocks.ts";
import { sha256Hex } from "./spandora_wire.ts";

export const PPM_TICKS_MANIFEST_KEY = "manifests/ppm-live-ticks/latest";

export type PpmTickRecord = {
  readonly event_id: number;
  readonly ts_ms: number;
  readonly sport_id: number;
  readonly league_id: number;
  readonly home_score: number | null;
  readonly away_score: number | null;
  readonly period: number | null;
  readonly clock_sec: number | null;
  readonly is_blocked: number;
  readonly score_changed: number;
  readonly source_topic: string;
  readonly raw_sha256: string;
};

export type PpmLineTickRecord = {
  readonly event_id: number;
  readonly ts_ms: number;
  readonly line_set: string;
  readonly flavor: "live" | "prematch";
  readonly sport_id: number;
  readonly league_id: number;
  readonly market_id: number;
  readonly market_kind: string;
  readonly period_kind: string;
  readonly line: number | null;
  readonly odds_a: number | null;
  readonly odds_b: number | null;
  readonly is_closing: number;
  readonly source_topic: string;
  readonly raw_sha256: string;
};

export interface PpmTicksTaxonomy {
  readonly office: "buckeye";
  readonly supplier: "ganchrow";
  readonly partnerId: number;
  readonly endpoint: "ppm-live-ticks";
  readonly provenance: "live_api";
}

export interface PpmTicksManifest {
  readonly schema_version: 1;
  readonly sink_id: "ppm-live-ticks" | "ppm-prematch-ticks";
  readonly generation_u32: number;
  readonly taxonomy: PpmTicksTaxonomy;
  readonly latest_chunk_key: string;
  readonly latest_chunk_sha256: string;
  readonly latest_chunk_rows: number;
  readonly total_flushed_rows: number;
  readonly data_window_min_epoch_ms: number;
  readonly data_window_max_epoch_ms: number;
  readonly r2_published_at_epoch_ms: number;
  readonly recent_chunks: readonly {
    readonly key: string;
    readonly sha256: string;
    readonly rows: number;
    readonly min_ts_ms: number;
    readonly max_ts_ms: number;
  }[];
}

export interface R2ObjectHeadLike {
  readonly etag: string;
  readonly httpEtag?: string;
}

export interface R2ObjectBodyLike extends R2ObjectHeadLike {
  text(): Promise<string>;
}

export interface R2PutOptionsLike {
  readonly onlyIf?: {
    readonly etagMatches?: string;
    readonly etagDoesNotMatch?: string;
  };
  readonly httpMetadata?: {
    readonly contentType?: string;
    readonly cacheControl?: string;
  };
  readonly customMetadata?: Record<string, string>;
}

/** Structural subset of Cloudflare `R2Bucket` for zero-friction unit testing and runtime parity. */
export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value:
      string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null,
    options?: R2PutOptionsLike,
  ): Promise<R2ObjectHeadLike | null>;
}

/** Strip weak `W/` prefix and surrounding double quotes before passing an ETag to `If-Match`. Rejects `*`. */
export function normalizeStrongEtag(
  rawEtag: string | null | undefined,
): string | null {
  if (!rawEtag) return null;
  const trimmed = rawEtag
    .trim()
    .replace(/^W\//i, "")
    .replace(/^"+|"+$/g, "");
  return trimmed === "" || trimmed === "*" ? null : trimmed;
}

export interface FlushTicksResult {
  readonly flushedRows: number;
  readonly chunkKey: string | null;
  readonly chunkSha256: string | null;
  readonly chunkAlreadyExisted: boolean;
  readonly manifestKey: string;
  readonly generationU32: number;
  readonly prevEtag: string | null;
  readonly newEtag: string | null;
  readonly dataWindowMaxEpochMs: number | null;
  readonly r2PublishedAtEpochMs: number;
}

const MAX_RECENT_CHUNKS = 32;
const MAX_U32_GEN = 0xffff_ffff;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidGeneration(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value < MAX_U32_GEN
  );
}

function parseRecentChunks(
  raw: unknown,
  manifestKey: string,
): PpmTicksManifest["recent_chunks"][number][] {
  if (!Array.isArray(raw)) {
    throw new Error(
      `ERR_R2_MANIFEST_CORRUPT: recent_chunks must be an array at ${manifestKey}`,
    );
  }
  const out: PpmTicksManifest["recent_chunks"][number][] = [];
  for (const item of raw) {
    if (
      !isPlainRecord(item) ||
      typeof item.key !== "string" ||
      typeof item.sha256 !== "string" ||
      !isNonNegFinite(item.rows) ||
      typeof item.min_ts_ms !== "number" ||
      !Number.isFinite(item.min_ts_ms) ||
      typeof item.max_ts_ms !== "number" ||
      !Number.isFinite(item.max_ts_ms)
    ) {
      throw new Error(
        `ERR_R2_MANIFEST_CORRUPT: invalid recent_chunks entry at ${manifestKey}`,
      );
    }
    out.push({
      key: item.key,
      sha256: item.sha256,
      rows: item.rows,
      min_ts_ms: item.min_ts_ms,
      max_ts_ms: item.max_ts_ms,
    });
  }
  return out;
}

function parseChunkManifestStrict<
  T extends PpmTicksManifest | PpmLineTicksManifest,
>(rawText: string, manifestKey: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `ERR_R2_MANIFEST_CORRUPT: invalid JSON at ${manifestKey}: ${detail}`,
      { cause: err },
    );
  }
  if (
    !isPlainRecord(parsed) ||
    parsed.schema_version !== 1 ||
    !isValidGeneration(parsed.generation_u32) ||
    typeof parsed.latest_chunk_key !== "string" ||
    typeof parsed.latest_chunk_sha256 !== "string" ||
    !isNonNegFinite(parsed.latest_chunk_rows) ||
    !isNonNegFinite(parsed.total_flushed_rows) ||
    typeof parsed.data_window_min_epoch_ms !== "number" ||
    !Number.isFinite(parsed.data_window_min_epoch_ms) ||
    typeof parsed.data_window_max_epoch_ms !== "number" ||
    !Number.isFinite(parsed.data_window_max_epoch_ms) ||
    !isNonNegFinite(parsed.r2_published_at_epoch_ms)
  ) {
    throw new Error(
      `ERR_R2_MANIFEST_CORRUPT: invalid chunk manifest shape at ${manifestKey}`,
    );
  }
  parseRecentChunks(parsed.recent_chunks, manifestKey);
  return parsed as T;
}

export interface FlushTicksOptions {
  readonly manifestKey?: string;
  readonly chunkPrefix?: string;
  readonly sinkId?: "ppm-live-ticks" | "ppm-prematch-ticks";
}

/**
 * Flush a batch of ticks to an immutable content-addressed R2 NDJSON chunk (`If-None-Match: *`)
 * and advance the pointer manifest using single-attempt strong-ETag CAS (fail-closed, zero rebases).
 */
export async function flushTicksBatchToR2(
  bucket: R2BucketLike,
  ticks: readonly PpmTickRecord[],
  taxonomy: PpmTicksTaxonomy,
  wallClock: WallClock = defaultWallClock,
  options: FlushTicksOptions = {},
): Promise<FlushTicksResult> {
  const manifestKey = options.manifestKey ?? PPM_TICKS_MANIFEST_KEY;
  const chunkPrefix = options.chunkPrefix ?? "ppm-live-ticks/chunks";
  const sinkId = options.sinkId ?? "ppm-live-ticks";
  const publishedAtMs = wallClock.nowMs();
  if (ticks.length === 0) {
    return {
      flushedRows: 0,
      chunkKey: null,
      chunkSha256: null,
      chunkAlreadyExisted: false,
      manifestKey,
      generationU32: 0,
      prevEtag: null,
      newEtag: null,
      dataWindowMaxEpochMs: null,
      r2PublishedAtEpochMs: publishedAtMs,
    };
  }

  let minTsMs = Number.POSITIVE_INFINITY;
  let maxTsMs = Number.NEGATIVE_INFINITY;
  const lines: string[] = Array.from<string>({ length: ticks.length });
  for (let i = 0; i < ticks.length; i += 1) {
    const t = ticks[i]!;
    if (t.ts_ms < minTsMs) minTsMs = t.ts_ms;
    if (t.ts_ms > maxTsMs) maxTsMs = t.ts_ms;
    lines[i] = JSON.stringify({
      office: taxonomy.office,
      supplier: taxonomy.supplier,
      partnerId: taxonomy.partnerId,
      endpoint: taxonomy.endpoint,
      provenance: taxonomy.provenance,
      id: `${t.event_id}:${t.ts_ms}`,
      event_id: t.event_id,
      ts_ms: t.ts_ms,
      sport_id: t.sport_id,
      league_id: t.league_id,
      home_score: t.home_score,
      away_score: t.away_score,
      period: t.period,
      clock_sec: t.clock_sec,
      is_blocked: t.is_blocked === 1,
      score_changed: t.score_changed === 1,
      source_topic: t.source_topic,
      raw_sha256: t.raw_sha256,
    });
  }

  const ndjsonBody = `${lines.join("\n")}\n`;
  const chunkSha256 = await sha256Hex(ndjsonBody);
  const deskDate = deskDateUtc(maxTsMs);
  const chunkKey = `${chunkPrefix}/${deskDate}/${chunkSha256}.ndjson`;

  // 1. Write content-addressed chunk with If-None-Match: * (idempotent create-if-absent)
  const chunkPut = await bucket.put(chunkKey, ndjsonBody, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: {
      contentType: "application/x-ndjson; charset=utf-8",
      cacheControl: "public, max-age=31536000, immutable",
    },
    customMetadata: {
      "sink-id": sinkId,
      office: taxonomy.office,
      supplier: taxonomy.supplier,
      "partner-id": String(taxonomy.partnerId),
      "data-window-min-epoch-ms": String(minTsMs),
      "data-window-max-epoch-ms": String(maxTsMs),
      "r2-published-at-epoch-ms": String(publishedAtMs),
      sha256: chunkSha256,
      rows: String(ticks.length),
      pii: "none",
    },
  });
  const chunkAlreadyExisted = chunkPut === null;

  // 2. Advance pointer manifest using single-attempt strong-ETag CAS (`If-Match` / `If-None-Match: *`)
  const existingObj = await bucket.get(manifestKey);
  let prevManifest: PpmTicksManifest | null = null;
  let prevEtag: string | null = null;

  if (existingObj !== null) {
    prevEtag = normalizeStrongEtag(existingObj.httpEtag ?? existingObj.etag);
    if (!prevEtag) {
      throw new Error(
        `ERR_R2_MANIFEST_ETAG_MISSING: existing manifest at ${manifestKey} has no valid strong ETag`,
      );
    }
    prevManifest = parseChunkManifestStrict<PpmTicksManifest>(
      await existingObj.text(),
      manifestKey,
    );
    if (prevManifest.latest_chunk_key === chunkKey) {
      return {
        flushedRows: ticks.length,
        chunkKey,
        chunkSha256,
        chunkAlreadyExisted: true,
        manifestKey,
        generationU32: prevManifest.generation_u32,
        prevEtag,
        newEtag: prevEtag,
        dataWindowMaxEpochMs: prevManifest.data_window_max_epoch_ms,
        r2PublishedAtEpochMs: prevManifest.r2_published_at_epoch_ms,
      };
    }
  }

  const nextGen = (prevManifest?.generation_u32 ?? 0) + 1;
  const prevChunks = prevManifest?.recent_chunks ?? [];
  const alreadyCommitted = prevChunks.some((c) => c.key === chunkKey);
  const dedupedChunks = [
    {
      key: chunkKey,
      sha256: chunkSha256,
      rows: ticks.length,
      min_ts_ms: minTsMs,
      max_ts_ms: maxTsMs,
    },
    ...prevChunks.filter((c) => c.key !== chunkKey),
  ].slice(0, MAX_RECENT_CHUNKS);

  const nextManifest: PpmTicksManifest = {
    schema_version: 1,
    sink_id: sinkId,
    generation_u32: nextGen,
    taxonomy,
    latest_chunk_key: chunkKey,
    latest_chunk_sha256: chunkSha256,
    latest_chunk_rows: ticks.length,
    total_flushed_rows:
      (prevManifest?.total_flushed_rows ?? 0) +
      (alreadyCommitted ? 0 : ticks.length),
    data_window_min_epoch_ms: Math.min(
      prevManifest?.data_window_min_epoch_ms ?? minTsMs,
      minTsMs,
    ),
    data_window_max_epoch_ms: Math.max(
      prevManifest?.data_window_max_epoch_ms ?? maxTsMs,
      maxTsMs,
    ),
    r2_published_at_epoch_ms: wallClock.nowMs(),
    recent_chunks: dedupedChunks,
  };

  const manifestPut = await bucket.put(
    manifestKey,
    `${JSON.stringify(nextManifest, null, 2)}\n`,
    {
      onlyIf: prevEtag ? { etagMatches: prevEtag } : { etagDoesNotMatch: "*" },
      httpMetadata: {
        contentType: "application/json; charset=utf-8",
        cacheControl: "no-store",
      },
      customMetadata: {
        "sink-id": sinkId,
        "generation-u32": String(nextGen),
        "data-window-max-epoch-ms": String(
          nextManifest.data_window_max_epoch_ms,
        ),
        "r2-published-at-epoch-ms": String(
          nextManifest.r2_published_at_epoch_ms,
        ),
        "latest-chunk-sha256": chunkSha256,
        pii: "none",
      },
    },
  );

  if (manifestPut === null) {
    throw new Error(
      `ERR_R2_MANIFEST_CAS_REJECTED: R2 CAS conflict updating ${manifestKey}`,
    );
  }

  return {
    flushedRows: ticks.length,
    chunkKey,
    chunkSha256,
    chunkAlreadyExisted,
    manifestKey,
    generationU32: nextGen,
    prevEtag,
    newEtag: normalizeStrongEtag(manifestPut.httpEtag ?? manifestPut.etag),
    dataWindowMaxEpochMs: nextManifest.data_window_max_epoch_ms,
    r2PublishedAtEpochMs: nextManifest.r2_published_at_epoch_ms,
  };
}

export const PPM_LINE_TICKS_MANIFEST_KEY = "manifests/ppm-live-lines/latest";

export interface PpmLineTicksManifest {
  readonly schema_version: 1;
  readonly sink_id: "ppm-live-lines" | "ppm-prematch-lines";
  readonly generation_u32: number;
  readonly taxonomy: PpmTicksTaxonomy;
  readonly latest_chunk_key: string;
  readonly latest_chunk_sha256: string;
  readonly latest_chunk_rows: number;
  readonly total_flushed_rows: number;
  readonly data_window_min_epoch_ms: number;
  readonly data_window_max_epoch_ms: number;
  readonly r2_published_at_epoch_ms: number;
  readonly recent_chunks: readonly {
    readonly key: string;
    readonly sha256: string;
    readonly rows: number;
    readonly min_ts_ms: number;
    readonly max_ts_ms: number;
  }[];
}

export interface FlushLineTicksOptions {
  readonly manifestKey?: string;
  readonly chunkPrefix?: string;
  readonly sinkId?: "ppm-live-lines" | "ppm-prematch-lines";
}

/**
 * Flush a batch of PPM coefficient/line ticks (including prematch closing snapshots) to an
 * immutable content-addressed R2 NDJSON chunk (`If-None-Match: *`) + single-attempt strong-ETag CAS manifest.
 */
export async function flushLineTicksBatchToR2(
  bucket: R2BucketLike,
  ticks: readonly PpmLineTickRecord[],
  taxonomy: PpmTicksTaxonomy,
  wallClock: WallClock = defaultWallClock,
  options: FlushLineTicksOptions = {},
): Promise<FlushTicksResult> {
  const manifestKey = options.manifestKey ?? PPM_LINE_TICKS_MANIFEST_KEY;
  const chunkPrefix = options.chunkPrefix ?? "ppm-live-lines/chunks";
  const sinkId = options.sinkId ?? "ppm-live-lines";
  const publishedAtMs = wallClock.nowMs();
  if (ticks.length === 0) {
    return {
      flushedRows: 0,
      chunkKey: null,
      chunkSha256: null,
      chunkAlreadyExisted: false,
      manifestKey,
      generationU32: 0,
      prevEtag: null,
      newEtag: null,
      dataWindowMaxEpochMs: null,
      r2PublishedAtEpochMs: publishedAtMs,
    };
  }

  let minTsMs = Number.POSITIVE_INFINITY;
  let maxTsMs = Number.NEGATIVE_INFINITY;
  const lines: string[] = Array.from<string>({ length: ticks.length });
  for (let i = 0; i < ticks.length; i += 1) {
    const t = ticks[i]!;
    if (t.ts_ms < minTsMs) minTsMs = t.ts_ms;
    if (t.ts_ms > maxTsMs) maxTsMs = t.ts_ms;
    lines[i] = JSON.stringify({
      office: taxonomy.office,
      supplier: taxonomy.supplier,
      partnerId: taxonomy.partnerId,
      endpoint: taxonomy.endpoint,
      provenance: taxonomy.provenance,
      id: `${t.event_id}:${t.market_id}:${t.period_kind}:${t.ts_ms}:${t.is_closing}`,
      event_id: t.event_id,
      ts_ms: t.ts_ms,
      line_set: t.line_set,
      flavor: t.flavor,
      sport_id: t.sport_id,
      league_id: t.league_id,
      market_id: t.market_id,
      market_kind: t.market_kind,
      period_kind: t.period_kind,
      line: t.line,
      odds_a: t.odds_a,
      odds_b: t.odds_b,
      is_closing: t.is_closing === 1,
      source_topic: t.source_topic,
      raw_sha256: t.raw_sha256,
    });
  }

  const ndjsonBody = `${lines.join("\n")}\n`;
  const chunkSha256 = await sha256Hex(ndjsonBody);
  const deskDate = deskDateUtc(maxTsMs);
  const chunkKey = `${chunkPrefix}/${deskDate}/${chunkSha256}.ndjson`;

  const chunkPut = await bucket.put(chunkKey, ndjsonBody, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: {
      contentType: "application/x-ndjson; charset=utf-8",
      cacheControl: "public, max-age=31536000, immutable",
    },
    customMetadata: {
      "sink-id": sinkId,
      office: taxonomy.office,
      supplier: taxonomy.supplier,
      "partner-id": String(taxonomy.partnerId),
      "data-window-min-epoch-ms": String(minTsMs),
      "data-window-max-epoch-ms": String(maxTsMs),
      "r2-published-at-epoch-ms": String(publishedAtMs),
      sha256: chunkSha256,
      rows: String(ticks.length),
      pii: "none",
    },
  });
  const chunkAlreadyExisted = chunkPut === null;

  const existingObj = await bucket.get(manifestKey);
  let prevManifest: PpmLineTicksManifest | null = null;
  let prevEtag: string | null = null;

  if (existingObj !== null) {
    prevEtag = normalizeStrongEtag(existingObj.httpEtag ?? existingObj.etag);
    if (!prevEtag) {
      throw new Error(
        `ERR_R2_MANIFEST_ETAG_MISSING: existing manifest at ${manifestKey} has no valid strong ETag`,
      );
    }
    prevManifest = parseChunkManifestStrict<PpmLineTicksManifest>(
      await existingObj.text(),
      manifestKey,
    );
    if (prevManifest.latest_chunk_key === chunkKey) {
      return {
        flushedRows: ticks.length,
        chunkKey,
        chunkSha256,
        chunkAlreadyExisted: true,
        manifestKey,
        generationU32: prevManifest.generation_u32,
        prevEtag,
        newEtag: prevEtag,
        dataWindowMaxEpochMs: prevManifest.data_window_max_epoch_ms,
        r2PublishedAtEpochMs: prevManifest.r2_published_at_epoch_ms,
      };
    }
  }

  const nextGen = (prevManifest?.generation_u32 ?? 0) + 1;
  const prevChunks = prevManifest?.recent_chunks ?? [];
  const alreadyCommitted = prevChunks.some((c) => c.key === chunkKey);
  const dedupedChunks = [
    {
      key: chunkKey,
      sha256: chunkSha256,
      rows: ticks.length,
      min_ts_ms: minTsMs,
      max_ts_ms: maxTsMs,
    },
    ...prevChunks.filter((c) => c.key !== chunkKey),
  ].slice(0, MAX_RECENT_CHUNKS);

  const nextManifest: PpmLineTicksManifest = {
    schema_version: 1 as const,
    sink_id: sinkId,
    generation_u32: nextGen,
    taxonomy,
    latest_chunk_key: chunkKey,
    latest_chunk_sha256: chunkSha256,
    latest_chunk_rows: ticks.length,
    total_flushed_rows:
      (prevManifest?.total_flushed_rows ?? 0) +
      (alreadyCommitted ? 0 : ticks.length),
    data_window_min_epoch_ms: Math.min(
      prevManifest?.data_window_min_epoch_ms ?? minTsMs,
      minTsMs,
    ),
    data_window_max_epoch_ms: Math.max(
      prevManifest?.data_window_max_epoch_ms ?? maxTsMs,
      maxTsMs,
    ),
    r2_published_at_epoch_ms: wallClock.nowMs(),
    recent_chunks: dedupedChunks,
  };

  const manifestPut = await bucket.put(
    manifestKey,
    `${JSON.stringify(nextManifest, null, 2)}\n`,
    {
      onlyIf: prevEtag ? { etagMatches: prevEtag } : { etagDoesNotMatch: "*" },
      httpMetadata: {
        contentType: "application/json; charset=utf-8",
        cacheControl: "no-store",
      },
      customMetadata: {
        "sink-id": sinkId,
        "generation-u32": String(nextGen),
        "data-window-max-epoch-ms": String(
          nextManifest.data_window_max_epoch_ms,
        ),
        "r2-published-at-epoch-ms": String(
          nextManifest.r2_published_at_epoch_ms,
        ),
        "latest-chunk-sha256": chunkSha256,
        pii: "none",
      },
    },
  );

  if (manifestPut === null) {
    throw new Error(
      `ERR_R2_MANIFEST_CAS_REJECTED: R2 CAS conflict updating ${manifestKey}`,
    );
  }

  return {
    flushedRows: ticks.length,
    chunkKey,
    chunkSha256,
    chunkAlreadyExisted,
    manifestKey,
    generationU32: nextGen,
    prevEtag,
    newEtag: normalizeStrongEtag(manifestPut.httpEtag ?? manifestPut.etag),
    dataWindowMaxEpochMs: nextManifest.data_window_max_epoch_ms,
    r2PublishedAtEpochMs: nextManifest.r2_published_at_epoch_ms,
  };
}

export const PPM_CATALOG_MANIFEST_KEY = "manifests/ppm-catalog/latest";
export const PPM_CATALOG_PREMATCH_MANIFEST_KEY =
  "manifests/ppm-catalog-prematch/latest";

export interface PpmCatalogSportItem {
  readonly sport_id: number;
  readonly name: string;
  readonly sort_order: number | null;
  readonly period_order: string | null;
}

export interface PpmCatalogLeagueItem {
  readonly league_id: number;
  readonly name: string | null;
  readonly slug: string | null;
}

export interface PpmCatalogMarketItem {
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

export interface PpmCatalogEventItem {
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

export interface PpmCatalogCounts {
  readonly sports: number;
  readonly leagues: number;
  readonly markets: number;
  readonly events: number;
}

export interface PpmCatalogSnapshot {
  readonly schema_version: 1;
  readonly flavor: "live" | "prematch";
  readonly line_set: string;
  readonly taxonomy: PpmTicksTaxonomy;
  readonly counts: PpmCatalogCounts;
  readonly sports: readonly PpmCatalogSportItem[];
  readonly leagues: readonly PpmCatalogLeagueItem[];
  readonly markets: readonly PpmCatalogMarketItem[];
  readonly events: readonly PpmCatalogEventItem[];
}

export interface PpmCatalogManifest {
  readonly schema_version: 1;
  readonly sink_id: "ppm-catalog" | "ppm-catalog-prematch";
  readonly generation_u32: number;
  readonly taxonomy: PpmTicksTaxonomy;
  readonly flavor: "live" | "prematch";
  readonly line_set: string;
  readonly latest_snapshot_key: string;
  readonly latest_snapshot_sha256: string;
  readonly counts: PpmCatalogCounts;
  readonly r2_published_at_epoch_ms: number;
  readonly recent_snapshots: readonly {
    readonly key: string;
    readonly sha256: string;
    readonly counts: PpmCatalogCounts;
    readonly published_at_ms: number;
  }[];
}

export interface FlushCatalogOptions {
  readonly manifestKey?: string | undefined;
  readonly snapshotPrefix?: string | undefined;
  readonly sinkId?: "ppm-catalog" | "ppm-catalog-prematch" | undefined;
}

export interface FlushCatalogResult {
  readonly skippedUnchanged: boolean;
  readonly snapshotKey: string | null;
  readonly snapshotSha256: string | null;
  readonly snapshotAlreadyExisted: boolean;
  readonly manifestKey: string;
  readonly generationU32: number;
  readonly prevEtag: string | null;
  readonly newEtag: string | null;
  readonly r2PublishedAtEpochMs: number;
  readonly counts: PpmCatalogCounts;
}

function isValidCatalogCounts(raw: unknown): raw is PpmCatalogCounts {
  return (
    isPlainRecord(raw) &&
    isNonNegFinite(raw.sports) &&
    isNonNegFinite(raw.leagues) &&
    isNonNegFinite(raw.markets) &&
    isNonNegFinite(raw.events)
  );
}

function parseRecentCatalogSnapshots(
  raw: unknown,
  manifestKey: string,
): PpmCatalogManifest["recent_snapshots"][number][] {
  if (!Array.isArray(raw)) {
    throw new Error(
      `ERR_R2_MANIFEST_CORRUPT: recent_snapshots must be an array at ${manifestKey}`,
    );
  }
  const out: PpmCatalogManifest["recent_snapshots"][number][] = [];
  for (const item of raw) {
    if (
      !isPlainRecord(item) ||
      typeof item.key !== "string" ||
      typeof item.sha256 !== "string" ||
      !isValidCatalogCounts(item.counts) ||
      !isNonNegFinite(item.published_at_ms)
    ) {
      throw new Error(
        `ERR_R2_MANIFEST_CORRUPT: invalid recent_snapshots entry at ${manifestKey}`,
      );
    }
    out.push({
      key: item.key,
      sha256: item.sha256,
      counts: {
        sports: item.counts.sports,
        leagues: item.counts.leagues,
        markets: item.counts.markets,
        events: item.counts.events,
      },
      published_at_ms: item.published_at_ms,
    });
  }
  return out;
}

function parseCatalogManifestStrict(
  rawText: string,
  manifestKey: string,
): PpmCatalogManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `ERR_R2_MANIFEST_CORRUPT: invalid JSON at ${manifestKey}: ${detail}`,
      { cause: err },
    );
  }
  if (
    !isPlainRecord(parsed) ||
    parsed.schema_version !== 1 ||
    (parsed.sink_id !== "ppm-catalog" &&
      parsed.sink_id !== "ppm-catalog-prematch") ||
    (parsed.flavor !== "live" && parsed.flavor !== "prematch") ||
    typeof parsed.line_set !== "string" ||
    !isPlainRecord(parsed.taxonomy) ||
    parsed.taxonomy.office !== "buckeye" ||
    parsed.taxonomy.supplier !== "ganchrow" ||
    typeof parsed.taxonomy.partnerId !== "number" ||
    !Number.isFinite(parsed.taxonomy.partnerId) ||
    parsed.taxonomy.endpoint !== "ppm-live-ticks" ||
    parsed.taxonomy.provenance !== "live_api" ||
    !isValidGeneration(parsed.generation_u32) ||
    typeof parsed.latest_snapshot_key !== "string" ||
    typeof parsed.latest_snapshot_sha256 !== "string" ||
    !isValidCatalogCounts(parsed.counts) ||
    !isNonNegFinite(parsed.r2_published_at_epoch_ms)
  ) {
    throw new Error(
      `ERR_R2_MANIFEST_CORRUPT: invalid catalog manifest shape at ${manifestKey}`,
    );
  }
  const recentSnapshots = parseRecentCatalogSnapshots(
    parsed.recent_snapshots,
    manifestKey,
  );
  return {
    schema_version: 1,
    sink_id: parsed.sink_id,
    generation_u32: parsed.generation_u32,
    taxonomy: {
      office: parsed.taxonomy.office,
      supplier: parsed.taxonomy.supplier,
      partnerId: parsed.taxonomy.partnerId,
      endpoint: parsed.taxonomy.endpoint,
      provenance: parsed.taxonomy.provenance,
    },
    flavor: parsed.flavor,
    line_set: parsed.line_set,
    latest_snapshot_key: parsed.latest_snapshot_key,
    latest_snapshot_sha256: parsed.latest_snapshot_sha256,
    counts: {
      sports: parsed.counts.sports,
      leagues: parsed.counts.leagues,
      markets: parsed.counts.markets,
      events: parsed.counts.events,
    },
    r2_published_at_epoch_ms: parsed.r2_published_at_epoch_ms,
    recent_snapshots: recentSnapshots,
  };
}

function canonicalizeSports(
  items: readonly PpmCatalogSportItem[],
): PpmCatalogSportItem[] {
  const byId = new Map<number, PpmCatalogSportItem>();
  for (const s of items) {
    byId.set(s.sport_id, {
      sport_id: s.sport_id,
      name: s.name,
      sort_order: s.sort_order,
      period_order: s.period_order,
    });
  }
  return [...byId.values()].sort((a, b) => a.sport_id - b.sport_id);
}

function canonicalizeLeagues(
  items: readonly PpmCatalogLeagueItem[],
): PpmCatalogLeagueItem[] {
  const byId = new Map<number, PpmCatalogLeagueItem>();
  for (const l of items) {
    byId.set(l.league_id, {
      league_id: l.league_id,
      name: l.name,
      slug: l.slug,
    });
  }
  return [...byId.values()].sort((a, b) => a.league_id - b.league_id);
}

function canonicalizeMarkets(
  items: readonly PpmCatalogMarketItem[],
): PpmCatalogMarketItem[] {
  const byId = new Map<number, PpmCatalogMarketItem>();
  for (const m of items) {
    byId.set(m.market_id, {
      market_id: m.market_id,
      name: m.name,
      short_name: m.short_name,
      tp: m.tp,
      mc_id: m.mc_id,
      mc_name: m.mc_name,
      codec: m.codec,
      line_subtype: m.line_subtype,
      is_standard_line: m.is_standard_line,
      is_binary_packed: m.is_binary_packed,
      is_destroyed: m.is_destroyed,
      flavor_divergent: m.flavor_divergent,
    });
  }
  return [...byId.values()].sort((a, b) => a.market_id - b.market_id);
}

function canonicalizeEvents(
  items: readonly PpmCatalogEventItem[],
): PpmCatalogEventItem[] {
  const byId = new Map<number, PpmCatalogEventItem>();
  for (const e of items) {
    byId.set(e.event_id, {
      event_id: e.event_id,
      sport_id: e.sport_id,
      league_id: e.league_id,
      team1: e.team1,
      team2: e.team2,
      team1_id: e.team1_id,
      team2_id: e.team2_id,
      start_time_unix: e.start_time_unix,
      in_play: e.in_play,
    });
  }
  return [...byId.values()].sort((a, b) => a.event_id - b.event_id);
}

/**
 * Flush a canonicalized reference catalog (`sports`, `leagues`, `markets`, `events`) to an
 * immutable content-addressed R2 JSON snapshot (`If-None-Match: *`) and advance the manifest
 * via single-attempt strong-ETag CAS (fail-closed, zero rebases). Skips R2 writes when the
 * canonical SHA-256 matches the latest manifest.
 */
export async function flushCatalogSnapshotToR2(
  bucket: R2BucketLike,
  snapshot: PpmCatalogSnapshot,
  wallClock: WallClock = defaultWallClock,
  options: FlushCatalogOptions = {},
): Promise<FlushCatalogResult> {
  const manifestKey = options.manifestKey ?? PPM_CATALOG_MANIFEST_KEY;
  const snapshotPrefix = options.snapshotPrefix ?? "ppm-catalog/snapshots";
  const sinkId = options.sinkId ?? "ppm-catalog";
  const publishedAtMs = wallClock.nowMs();

  if (
    snapshot.sports.length === 0 &&
    snapshot.leagues.length === 0 &&
    snapshot.markets.length === 0 &&
    snapshot.events.length === 0
  ) {
    return {
      skippedUnchanged: true,
      snapshotKey: null,
      snapshotSha256: null,
      snapshotAlreadyExisted: false,
      manifestKey,
      generationU32: 0,
      prevEtag: null,
      newEtag: null,
      r2PublishedAtEpochMs: publishedAtMs,
      counts: { sports: 0, leagues: 0, markets: 0, events: 0 },
    };
  }

  const sports = canonicalizeSports(snapshot.sports);
  const leagues = canonicalizeLeagues(snapshot.leagues);
  const markets = canonicalizeMarkets(snapshot.markets);
  const events = canonicalizeEvents(snapshot.events);
  const counts: PpmCatalogCounts = {
    sports: sports.length,
    leagues: leagues.length,
    markets: markets.length,
    events: events.length,
  };
  const canonicalTaxonomy: PpmTicksTaxonomy = {
    office: snapshot.taxonomy.office,
    supplier: snapshot.taxonomy.supplier,
    partnerId: snapshot.taxonomy.partnerId,
    endpoint: snapshot.taxonomy.endpoint,
    provenance: snapshot.taxonomy.provenance,
  };

  // Exclude volatile publish timestamps and project fixed key order so identical catalog state hashes identically.
  const canonicalSnapshot: PpmCatalogSnapshot = {
    schema_version: 1,
    flavor: snapshot.flavor,
    line_set: snapshot.line_set,
    taxonomy: canonicalTaxonomy,
    counts,
    sports,
    leagues,
    markets,
    events,
  };
  const snapshotBody = JSON.stringify(canonicalSnapshot);
  const snapshotSha256 = await sha256Hex(snapshotBody);

  const existingObj = await bucket.get(manifestKey);
  let prevManifest: PpmCatalogManifest | null = null;
  let prevEtag: string | null = null;

  if (existingObj !== null) {
    prevEtag = normalizeStrongEtag(existingObj.httpEtag ?? existingObj.etag);
    if (!prevEtag) {
      throw new Error(
        `ERR_R2_MANIFEST_ETAG_MISSING: existing manifest at ${manifestKey} has no valid strong ETag`,
      );
    }
    prevManifest = parseCatalogManifestStrict(
      await existingObj.text(),
      manifestKey,
    );
    if (prevManifest.latest_snapshot_sha256 === snapshotSha256) {
      return {
        skippedUnchanged: true,
        snapshotKey: prevManifest.latest_snapshot_key,
        snapshotSha256,
        snapshotAlreadyExisted: true,
        manifestKey,
        generationU32: prevManifest.generation_u32,
        prevEtag,
        newEtag: prevEtag,
        r2PublishedAtEpochMs: prevManifest.r2_published_at_epoch_ms,
        counts,
      };
    }
  }

  const deskDate = deskDateUtc(publishedAtMs);
  const snapshotKey = `${snapshotPrefix}/${deskDate}/${snapshotSha256}.json`;
  const snapshotPut = await bucket.put(snapshotKey, snapshotBody, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: {
      contentType: "application/json; charset=utf-8",
      cacheControl: "public, max-age=31536000, immutable",
    },
    customMetadata: {
      "sink-id": sinkId,
      office: canonicalTaxonomy.office,
      supplier: canonicalTaxonomy.supplier,
      "partner-id": String(canonicalTaxonomy.partnerId),
      flavor: snapshot.flavor,
      "line-set": snapshot.line_set,
      "r2-published-at-epoch-ms": String(publishedAtMs),
      sha256: snapshotSha256,
      "sports-count": String(counts.sports),
      "leagues-count": String(counts.leagues),
      "markets-count": String(counts.markets),
      "events-count": String(counts.events),
      pii: "none",
    },
  });
  const snapshotAlreadyExisted = snapshotPut === null;

  const nextGen = (prevManifest?.generation_u32 ?? 0) + 1;
  const prevSnapshots = prevManifest?.recent_snapshots ?? [];
  const manifestPublishedAtMs = wallClock.nowMs();
  const dedupedSnapshots = [
    {
      key: snapshotKey,
      sha256: snapshotSha256,
      counts,
      published_at_ms: manifestPublishedAtMs,
    },
    ...prevSnapshots.filter((s) => s.key !== snapshotKey),
  ].slice(0, MAX_RECENT_CHUNKS);

  const nextManifest: PpmCatalogManifest = {
    schema_version: 1,
    sink_id: sinkId,
    generation_u32: nextGen,
    taxonomy: canonicalTaxonomy,
    flavor: snapshot.flavor,
    line_set: snapshot.line_set,
    latest_snapshot_key: snapshotKey,
    latest_snapshot_sha256: snapshotSha256,
    counts,
    r2_published_at_epoch_ms: manifestPublishedAtMs,
    recent_snapshots: dedupedSnapshots,
  };

  const manifestPut = await bucket.put(
    manifestKey,
    `${JSON.stringify(nextManifest, null, 2)}\n`,
    {
      onlyIf: prevEtag ? { etagMatches: prevEtag } : { etagDoesNotMatch: "*" },
      httpMetadata: {
        contentType: "application/json; charset=utf-8",
        cacheControl: "no-store",
      },
      customMetadata: {
        "sink-id": sinkId,
        "generation-u32": String(nextGen),
        flavor: snapshot.flavor,
        "line-set": snapshot.line_set,
        "r2-published-at-epoch-ms": String(manifestPublishedAtMs),
        "latest-snapshot-sha256": snapshotSha256,
        pii: "none",
      },
    },
  );

  if (manifestPut === null) {
    throw new Error(
      `ERR_R2_MANIFEST_CAS_REJECTED: R2 CAS conflict updating ${manifestKey}`,
    );
  }

  return {
    skippedUnchanged: false,
    snapshotKey,
    snapshotSha256,
    snapshotAlreadyExisted,
    manifestKey,
    generationU32: nextGen,
    prevEtag,
    newEtag: normalizeStrongEtag(manifestPut.httpEtag ?? manifestPut.etag),
    r2PublishedAtEpochMs: manifestPublishedAtMs,
    counts,
  };
}
