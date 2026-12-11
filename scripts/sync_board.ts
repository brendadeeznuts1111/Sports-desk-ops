#!/usr/bin/env bun
/**
 * @file scripts/sync_board.ts
 * @description Project the immutable XML-ingest archive into the disposable board SQLite.
 *
 * `sync:board` reads `manifests/xml-ingest/latest` and walks `prev_generation_key`.
 * A generation body that predates that field is loaded with
 * `list({ prefix: "generations/xml-ingest/" })`. Chunk bytes are checked against
 * `merkle_root_sha256` and `x-amz-meta-sha256`. A missing identity object falls
 * back to `${chunk_key}.zst`. Nothing in this file deletes an R2 object, and the
 * archive interface has no delete method: pruning is a SQL `DELETE` of old
 * generation rows only.
 *
 * The command refuses to run unless `POLL_MODE=external` or `--poll-mode external`.
 * It does not read a live feed URL.
 *
 * Exit codes: 0 ok · 2 usage · 65 gap, ambiguity, digest, or divergence ·
 * 70 conservation · 74 manifest ETag rejected · 77 token bleed · 78 poll mode.
 */

import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  BoardProjection,
  DEFAULT_BOARD_PROJECTION_RELATIVE_PATH,
  DEFAULT_RETAIN_GENERATIONS,
} from "../lib/board_projection_sqlite.ts";
import { R2S3Client } from "../lib/r2_s3_client.ts";
import { mintTraceId, traceId, type TraceId } from "../lib/trace_id.ts";
import { CanonicalXmlFeedReader } from "../src/lib/canonical_xml_feed_reader.ts";
import {
  createBoardProbeIndex,
  rebuildBoardProbeIndex,
} from "../src/lib/board_probe_table.ts";
import { XML_INGEST_SINK } from "../src/lib/xml_ingest_r2_publish.ts";
import {
  createXmlOddsFeedColumnStore,
  isXmlOddsLineUnknown,
} from "../src/lib/xml_feed_spine_hydrator.ts";

export { DEFAULT_RETAIN_GENERATIONS };

const MANIFEST_KEY = XML_INGEST_SINK.manifestKey;
const GENERATION_PREFIX = `${XML_INGEST_SINK.generationPrefix}/`;

export interface BoardObject {
  readonly key: string;
  readonly bytes: Uint8Array;
  readonly metadataSha256: string | null;
  readonly lastModifiedMs: number;
  readonly etag: string | null;
}

export interface BoardListEntry {
  readonly key: string;
  readonly lastModifiedMs: number;
}

/**
 * Read-only view of the archive. There is no delete: `.bin` objects stay in R2.
 */
export interface BoardArchive {
  get(key: string): Promise<BoardObject | null>;
  list(prefix: string): Promise<readonly BoardListEntry[]>;
}

export interface SyncBoardSummary {
  readonly trace_id: TraceId;
  readonly poll_mode: "external";
  readonly db_path: string;
  readonly manifest_key: string;
  readonly manifest_etag: string;
  readonly generations_read: number;
  readonly generations_projected: number;
  readonly generations_skipped: number;
  readonly generations_pruned: number;
  readonly latest_generation_u32: number | null;
  readonly retain_generations: number;
  readonly rebuilt: boolean;
  readonly projection_sha256: string | null;
}

export class SyncBoardError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, exitCode: number, detail: string) {
    super(detail === "" ? code : `${code}: ${detail}`);
    this.name = "SyncBoardError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

interface ResolvedGeneration {
  readonly generationU32: number;
  readonly generationKey: string;
  readonly prevGenerationKey: string | null;
  readonly prevFieldAbsent: boolean;
  readonly merkleRootSha256: string;
  readonly chunkKey: string;
  readonly watermarkCursor: string;
  readonly dataWindowMaxEpochMs: number;
  readonly r2PublishedAtEpochMs: number;
  readonly rowCount: number;
  readonly lineUnknownCount: number;
  readonly missingEventIdCount: number | null;
  readonly ingestTraceId: string | null;
}

type Env = Readonly<Record<string, string | undefined>>;

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function usage(detail: string): never {
  throw new SyncBoardError("ERR_SYNC_BOARD_USAGE", 2, detail);
}

function assertPreflight(env: Env, pollModeFlag: string | undefined): void {
  if (env.CLOUDFLARE_R2_API_TOKEN && env.CLOUDFLARE_API_TOKEN) {
    throw new SyncBoardError(
      "ERR_CF_TOKEN_BLEED_10000",
      77,
      "CLOUDFLARE_API_TOKEN and CLOUDFLARE_R2_API_TOKEN cannot coexist",
    );
  }
  const mode = pollModeFlag ?? env.POLL_MODE ?? "";
  if (mode !== "external") {
    throw new SyncBoardError(
      "ERR_POLL_MODE_UNSUPPORTED",
      78,
      `sync:board requires POLL_MODE=external or --poll-mode external (got ${mode === "" ? "unset" : mode})`,
    );
  }
}

function parseRetain(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    usage("--retain-generations must be an integer >= 1");
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 0xffff_ffff) {
    usage("--retain-generations must be an integer >= 1");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireInt(
  body: Record<string, unknown>,
  field: string,
  key: string,
  min: number,
  max: number,
): number {
  const value = body[field];
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `${key} field ${field} is not an integer in ${min}..${max}`,
    );
  }
  return value;
}

function parseGeneration(bytes: Uint8Array, key: string): ResolvedGeneration {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `${key} is not JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!isRecord(parsed)) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `${key} is not a JSON object`,
    );
  }
  const generationU32 = requireInt(
    parsed,
    "generation_u32",
    key,
    1,
    0xffff_ffff,
  );
  const merkle = parsed["merkle_root_sha256"];
  if (typeof merkle !== "string" || !/^[0-9a-f]{64}$/.test(merkle)) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `${key} merkle_root_sha256 is not 64 lowercase hex characters`,
    );
  }
  const chunkKey = parsed["chunk_key"];
  if (
    typeof chunkKey !== "string" ||
    chunkKey === "" ||
    chunkKey.includes("..")
  ) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `${key} chunk_key is missing`,
    );
  }
  const watermark = parsed["watermark_cursor"];
  if (typeof watermark !== "string" || watermark === "") {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `${key} watermark_cursor is missing`,
    );
  }
  const generationKeyRaw = parsed["generation_key"];
  const generationKey =
    typeof generationKeyRaw === "string" && generationKeyRaw !== ""
      ? generationKeyRaw
      : key;
  let prevGenerationKey: string | null = null;
  let prevFieldAbsent = false;
  if (!Object.hasOwn(parsed, "prev_generation_key")) {
    prevFieldAbsent = true;
  } else if (parsed["prev_generation_key"] === null) {
    prevGenerationKey = null;
  } else if (
    typeof parsed["prev_generation_key"] === "string" &&
    parsed["prev_generation_key"] !== ""
  ) {
    prevGenerationKey = parsed["prev_generation_key"];
  } else {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `${key} prev_generation_key is not a string or null`,
    );
  }
  const trace = parsed["trace_id"];
  const missing = parsed["missing_event_id_count"];
  let missingEventIdCount: number | null = null;
  if (missing !== undefined) {
    missingEventIdCount = requireInt(
      parsed,
      "missing_event_id_count",
      key,
      0,
      0xffff_ffff,
    );
  }
  return {
    generationU32,
    generationKey,
    prevGenerationKey,
    prevFieldAbsent,
    merkleRootSha256: merkle,
    chunkKey,
    watermarkCursor: watermark,
    dataWindowMaxEpochMs: requireInt(
      parsed,
      "data_window_max_epoch_ms",
      key,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    r2PublishedAtEpochMs: requireInt(
      parsed,
      "r2_published_at_epoch_ms",
      key,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    rowCount: requireInt(parsed, "row_count", key, 0, 0xffff_ffff),
    lineUnknownCount: requireInt(
      parsed,
      "line_unknown_count",
      key,
      0,
      0xffff_ffff,
    ),
    missingEventIdCount,
    ingestTraceId: typeof trace === "string" && trace !== "" ? trace : null,
  };
}

function assertContiguous(
  generations: readonly ResolvedGeneration[],
): ResolvedGeneration[] {
  const byGeneration = new Map<number, ResolvedGeneration>();
  for (const generation of generations) {
    const existing = byGeneration.get(generation.generationU32);
    if (
      existing !== undefined &&
      existing.merkleRootSha256 !== generation.merkleRootSha256
    ) {
      throw new SyncBoardError(
        "ERR_BOARD_GENERATION_AMBIGUOUS",
        65,
        `generation ${generation.generationU32} is stored under two merkle roots`,
      );
    }
    byGeneration.set(generation.generationU32, generation);
  }
  const ordered = [...byGeneration.values()].sort(
    (left, right) => left.generationU32 - right.generationU32,
  );
  if (ordered.length === 0) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      "the archive has no generations",
    );
  }
  const first = ordered[0]!;
  if (first.generationU32 !== 1) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `chain starts at generation ${first.generationU32}, expected 1`,
    );
  }
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1]!.generationU32;
    const current = ordered[index]!.generationU32;
    if (current !== previous + 1) {
      throw new SyncBoardError(
        "ERR_BOARD_GENERATION_GAP",
        65,
        `missing generation ${previous + 1}`,
      );
    }
  }
  return ordered;
}

async function resolveLegacy(
  archive: BoardArchive,
  resolveAmbiguous: boolean,
): Promise<ResolvedGeneration[]> {
  const entries = await archive.list(GENERATION_PREFIX);
  const groups = new Map<
    number,
    Array<{ entry: BoardListEntry; generation: ResolvedGeneration }>
  >();
  for (const entry of entries) {
    if (!entry.key.startsWith(GENERATION_PREFIX) || entry.key.endsWith("/")) {
      continue;
    }
    const object = await archive.get(entry.key);
    if (object === null) {
      throw new SyncBoardError(
        "ERR_BOARD_GENERATION_GAP",
        65,
        `listed generation ${entry.key} is missing`,
      );
    }
    const generation = parseGeneration(object.bytes, entry.key);
    const group = groups.get(generation.generationU32) ?? [];
    group.push({ entry, generation });
    groups.set(generation.generationU32, group);
  }
  const resolved: ResolvedGeneration[] = [];
  for (const [generationU32, group] of groups) {
    if (group.length === 1) {
      resolved.push(group[0]!.generation);
      continue;
    }
    if (!resolveAmbiguous) {
      throw new SyncBoardError(
        "ERR_BOARD_GENERATION_AMBIGUOUS",
        65,
        `generation ${generationU32} has ${group.length} objects under ${GENERATION_PREFIX}`,
      );
    }
    const newest = Math.max(...group.map((item) => item.entry.lastModifiedMs));
    const winners = group.filter(
      (item) => item.entry.lastModifiedMs === newest,
    );
    const roots = new Set(
      winners.map((item) => item.generation.merkleRootSha256),
    );
    if (roots.size !== 1) {
      throw new SyncBoardError(
        "ERR_BOARD_GENERATION_AMBIGUOUS",
        65,
        `generation ${generationU32} has ${winners.length} objects with the same last-modified time and different merkle roots`,
      );
    }
    winners.sort((left, right) =>
      left.entry.key.localeCompare(right.entry.key),
    );
    resolved.push(winners[0]!.generation);
  }
  return resolved;
}

async function loadGenerations(
  archive: BoardArchive,
  resolveAmbiguous: boolean,
): Promise<{
  readonly etag: string;
  readonly generations: ResolvedGeneration[];
}> {
  const manifest = await archive.get(MANIFEST_KEY);
  if (manifest === null) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `${MANIFEST_KEY} is absent`,
    );
  }
  if (manifest.etag === null || manifest.etag.trim() === "") {
    throw new SyncBoardError(
      "ERR_R2_MANIFEST_CAS_REJECTED",
      74,
      `missing ETag on ${MANIFEST_KEY}`,
    );
  }
  const head = parseGeneration(manifest.bytes, MANIFEST_KEY);
  if (head.prevFieldAbsent) {
    const generations = assertContiguous(
      await resolveLegacy(archive, resolveAmbiguous),
    );
    const headInListing = generations.some(
      (generation) =>
        generation.generationU32 === head.generationU32 &&
        generation.merkleRootSha256 === head.merkleRootSha256,
    );
    if (!headInListing) {
      throw new SyncBoardError(
        "ERR_BOARD_GENERATION_GAP",
        65,
        `${MANIFEST_KEY} generation ${head.generationU32} is not in ${GENERATION_PREFIX}`,
      );
    }
    return { etag: manifest.etag, generations };
  }
  const storedHead = await archive.get(head.generationKey);
  if (storedHead === null) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `manifest generation ${head.generationKey} is missing`,
    );
  }
  const stored = parseGeneration(storedHead.bytes, head.generationKey);
  if (
    stored.generationKey !== head.generationKey ||
    stored.generationU32 !== head.generationU32 ||
    stored.merkleRootSha256 !== head.merkleRootSha256
  ) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `manifest does not match ${head.generationKey}`,
    );
  }
  const chain: ResolvedGeneration[] = [stored];
  const seen = new Set<string>([stored.generationKey]);
  let previous = stored.prevGenerationKey;
  if (stored.prevFieldAbsent) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `${stored.generationKey} is missing prev_generation_key`,
    );
  }
  while (previous !== null) {
    if (seen.has(previous)) {
      throw new SyncBoardError(
        "ERR_BOARD_GENERATION_GAP",
        65,
        `generation chain cycles at ${previous}`,
      );
    }
    seen.add(previous);
    const object = await archive.get(previous);
    if (object === null) {
      throw new SyncBoardError(
        "ERR_BOARD_GENERATION_GAP",
        65,
        `missing generation ${previous}`,
      );
    }
    const generation = parseGeneration(object.bytes, previous);
    if (generation.generationKey !== previous) {
      throw new SyncBoardError(
        "ERR_BOARD_GENERATION_GAP",
        65,
        `${previous} body generation_key is ${generation.generationKey}`,
      );
    }
    if (generation.prevFieldAbsent) {
      throw new SyncBoardError(
        "ERR_BOARD_GENERATION_GAP",
        65,
        `${previous} is missing prev_generation_key`,
      );
    }
    chain.push(generation);
    previous = generation.prevGenerationKey;
  }
  return { etag: manifest.etag, generations: assertContiguous(chain) };
}

function assertChunkDigest(
  object: BoardObject,
  bytes: Uint8Array,
  merkle: string,
): void {
  const digest = sha256Hex(bytes);
  const metadata = object.metadataSha256?.trim().toLowerCase() ?? "";
  if (digest !== merkle || metadata !== merkle) {
    throw new SyncBoardError(
      "ERR_BOARD_CHUNK_DIGEST_MISMATCH",
      65,
      `${object.key} sha256 ${digest} metadata ${metadata === "" ? "absent" : metadata} merkle ${merkle}`,
    );
  }
}

async function loadChunk(
  archive: BoardArchive,
  chunkKey: string,
  merkle: string,
): Promise<{
  readonly bytes: Uint8Array;
  readonly encoding: "identity" | "zstd";
}> {
  const identity = await archive.get(chunkKey);
  if (identity !== null) {
    assertChunkDigest(identity, identity.bytes, merkle);
    return { bytes: identity.bytes, encoding: "identity" };
  }
  const zstKey = `${chunkKey}.zst`;
  const compressed = await archive.get(zstKey);
  if (compressed === null) {
    throw new SyncBoardError(
      "ERR_BOARD_GENERATION_GAP",
      65,
      `missing chunk ${chunkKey}`,
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(Bun.zstdDecompressSync(compressed.bytes));
  } catch (error) {
    throw new SyncBoardError(
      "ERR_BOARD_CHUNK_DIGEST_MISMATCH",
      65,
      `${zstKey} is not a zstd frame (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  assertChunkDigest(compressed, bytes, merkle);
  return { bytes, encoding: "zstd" };
}

async function projectGeneration(
  db: ReturnType<typeof BoardProjection.open>,
  archive: BoardArchive,
  generation: ResolvedGeneration,
  projectionTraceId: TraceId,
  projectedAtEpochMs: number,
): Promise<"inserted" | "skipped"> {
  const chunk = await loadChunk(
    archive,
    generation.chunkKey,
    generation.merkleRootSha256,
  );
  const store = createXmlOddsFeedColumnStore(generation.rowCount);
  let frame;
  try {
    frame = CanonicalXmlFeedReader.readInto(chunk.bytes, store);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("ERR_DOD_CSR_CONSERVATION_BREACH")
    ) {
      throw error;
    }
    throw new SyncBoardError(
      "ERR_BOARD_CHUNK_DIGEST_MISMATCH",
      65,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (
    store.count !== generation.rowCount ||
    frame.lineUnknownCount !== generation.lineUnknownCount ||
    frame.watermarkCursor !== generation.watermarkCursor ||
    (frame.dataWindowMaxEpochMs !== null &&
      frame.dataWindowMaxEpochMs !== generation.dataWindowMaxEpochMs)
  ) {
    throw new Error(
      "ERR_DOD_CSR_CONSERVATION_BREACH: chunk counters do not match the generation manifest",
    );
  }
  const index = createBoardProbeIndex(store.count);
  rebuildBoardProbeIndex(index, store);
  if (index.indexedRowCount + index.missingEventIdCount !== store.count) {
    throw new Error("ERR_DOD_CSR_CONSERVATION_BREACH");
  }
  if (
    generation.missingEventIdCount !== null &&
    generation.missingEventIdCount !== index.missingEventIdCount
  ) {
    throw new Error(
      "ERR_DOD_CSR_CONSERVATION_BREACH: missing_event_id_count does not match the probe index",
    );
  }
  const odds = [];
  for (let row = 0; row < store.count; row += 1) {
    const eventId32 = store.eventId32Col[row]!;
    if (eventId32 === 0) continue;
    const lineUnknown = isXmlOddsLineUnknown(store, row);
    odds.push({
      rowIndex: row,
      eventId32,
      marketKey15: store.packedComboKey15Col[row]! & 0x7fff,
      lineHundredths: lineUnknown ? null : store.lineHundredthsI32Col[row]!,
      lineUnknown: lineUnknown ? (1 as const) : (0 as const),
    });
  }
  return BoardProjection.projectGeneration(db, {
    generationU32: generation.generationU32,
    generationKey: generation.generationKey,
    merkleRootSha256: generation.merkleRootSha256,
    prevGenerationKey: generation.prevGenerationKey,
    chunkKey: generation.chunkKey,
    chunkEncoding: chunk.encoding,
    watermarkCursor: generation.watermarkCursor,
    dataWindowMaxEpochMs: generation.dataWindowMaxEpochMs,
    r2PublishedAtEpochMs: generation.r2PublishedAtEpochMs,
    rowCount: generation.rowCount,
    lineUnknownCount: generation.lineUnknownCount,
    missingEventIdCount: index.missingEventIdCount,
    duplicateKeyCount: index.duplicateKeyCount,
    ingestTraceId: generation.ingestTraceId,
    projectionTraceId,
    projectedAtEpochMs,
    odds,
  });
}

function lastModifiedMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/** R2 adapter. Reads objects and lists generation keys. Never deletes. */
export class R2BoardArchive implements BoardArchive {
  constructor(private readonly client: R2S3Client) {}

  async get(key: string): Promise<BoardObject | null> {
    let got;
    try {
      got = await this.client.getObject(key);
    } catch (error) {
      throw new SyncBoardError(
        "ERR_R2_SINK_BACKPRESSURE",
        65,
        `GET ${key} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (got.status === 404) return null;
    const headUrl = this.client.presign(key, { method: "HEAD", expiresIn: 60 });
    const head = await fetch(headUrl, { method: "HEAD" });
    if (head.status === 404) return null;
    if (!head.ok) {
      throw new SyncBoardError(
        "ERR_R2_SINK_BACKPRESSURE",
        65,
        `HEAD ${key} failed (${head.status})`,
      );
    }
    const modified = Date.parse(head.headers.get("last-modified") ?? "");
    return {
      key,
      bytes: got.body,
      metadataSha256: head.headers.get("x-amz-meta-sha256"),
      lastModifiedMs: Number.isFinite(modified) ? modified : 0,
      etag: got.etag,
    };
  }

  async list(prefix: string): Promise<readonly BoardListEntry[]> {
    const entries: BoardListEntry[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.list(
        cursor === undefined
          ? { prefix, maxKeys: 1000 }
          : { prefix, maxKeys: 1000, continuationToken: cursor },
      );
      for (const object of page?.contents ?? []) {
        if (typeof object.key !== "string") continue;
        entries.push({
          key: object.key,
          lastModifiedMs: lastModifiedMs(
            (object as { lastModified?: unknown }).lastModified,
          ),
        });
      }
      cursor =
        page?.isTruncated === true
          ? String(page.nextContinuationToken ?? "")
          : undefined;
      if (cursor === "") cursor = undefined;
    } while (cursor !== undefined);
    return entries;
  }
}

function createArchive(env: Env): BoardArchive {
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  const endpoint = env.R2_ENDPOINT;
  if (!accessKeyId || !secretAccessKey || !endpoint) {
    throw new SyncBoardError(
      "ERR_CF_R2_CREDENTIALS_MISSING",
      65,
      "R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_ENDPOINT are required",
    );
  }
  return new R2BoardArchive(
    R2S3Client.fromOptions({
      bucket: XML_INGEST_SINK.r2Bucket,
      endpoint,
      accessKeyId,
      secretAccessKey,
      publicBase: endpoint,
    }),
  );
}

const HELP = [
  "sync:board — project the XML-ingest archive into SQLite",
  "",
  "Usage: bun run sync:board -- [flags]",
  "",
  "Requires POLL_MODE=external or --poll-mode external.",
  "Reads manifests/xml-ingest/latest and walks prev_generation_key.",
  "Does not delete R2 objects.",
  "",
  "Flags:",
  "  --poll-mode external          Required when POLL_MODE is not external",
  "  --trace-id <uuid>             Projection trace id (default: a fresh UUIDv7)",
  "  --retain-generations <n>      Generations to keep (default 1440)",
  "  --db <path>                   SQLite path (default scratch/board/board_projection.sqlite)",
  "  --rebuild                     Delete the local database and project again",
  "  --verify                      Print a deterministic sha256 of the odds rows",
  "  --resolve-ambiguous=latest-modified",
  "                                When a legacy listing has two objects for one",
  "                                generation, keep the newest last-modified",
  "  -h, --help                    This text",
  "",
].join("\n");

export async function runSyncBoard(
  argv: readonly string[],
  env: Env,
  archive?: BoardArchive,
): Promise<SyncBoardSummary> {
  if (argv.some((arg) => arg === "-h" || arg === "--help")) {
    process.stdout.write(`${HELP}\n`);
    return {
      trace_id: mintTraceId(),
      poll_mode: "external",
      db_path: "",
      manifest_key: MANIFEST_KEY,
      manifest_etag: "",
      generations_read: 0,
      generations_projected: 0,
      generations_skipped: 0,
      generations_pruned: 0,
      latest_generation_u32: null,
      retain_generations: DEFAULT_RETAIN_GENERATIONS,
      rebuilt: false,
      projection_sha256: null,
    };
  }
  let values: {
    "poll-mode"?: string;
    "trace-id"?: string;
    "retain-generations": string;
    db?: string;
    rebuild: boolean;
    verify: boolean;
    "resolve-ambiguous"?: string;
  };
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: {
        "poll-mode": { type: "string" },
        "trace-id": { type: "string" },
        "retain-generations": {
          type: "string",
          default: String(DEFAULT_RETAIN_GENERATIONS),
        },
        db: { type: "string" },
        rebuild: { type: "boolean", default: false },
        verify: { type: "boolean", default: false },
        "resolve-ambiguous": { type: "string" },
      },
      strict: true,
    });
    values = parsed.values;
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error));
  }
  assertPreflight(env, values["poll-mode"]);
  const resolveFlag = values["resolve-ambiguous"];
  if (resolveFlag !== undefined && resolveFlag !== "latest-modified") {
    usage("--resolve-ambiguous only accepts latest-modified");
  }
  let projectionTraceId: TraceId;
  try {
    projectionTraceId =
      values["trace-id"] === undefined
        ? mintTraceId()
        : traceId(values["trace-id"]);
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error));
  }
  const retainGenerations = parseRetain(values["retain-generations"]);
  const dbPath = resolve(values.db ?? DEFAULT_BOARD_PROJECTION_RELATIVE_PATH);
  const rebuilt = values.rebuild;
  if (rebuilt) {
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
  const source = archive ?? createArchive(env);
  const loaded = await loadGenerations(
    source,
    resolveFlag === "latest-modified",
  );
  const db = BoardProjection.open(dbPath);
  let projected = 0;
  let skipped = 0;
  const projectedAtEpochMs = Date.now();
  try {
    for (const generation of loaded.generations) {
      const outcome = await projectGeneration(
        db,
        source,
        generation,
        projectionTraceId,
        projectedAtEpochMs,
      );
      if (outcome === "inserted") projected += 1;
      else skipped += 1;
    }
    BoardProjection.analyze(db);
    const pruned = BoardProjection.prune(db, retainGenerations);
    const projectionSha256 = values.verify
      ? BoardProjection.projectionSha256(db)
      : null;
    return {
      trace_id: projectionTraceId,
      poll_mode: "external",
      db_path: dbPath,
      manifest_key: MANIFEST_KEY,
      manifest_etag: loaded.etag,
      generations_read: loaded.generations.length,
      generations_projected: projected,
      generations_skipped: skipped,
      generations_pruned: pruned,
      latest_generation_u32: BoardProjection.latestGeneration(db),
      retain_generations: retainGenerations,
      rebuilt,
      projection_sha256: projectionSha256,
    };
  } finally {
    db.close();
  }
}

export function exitCodeOf(error: unknown): number {
  if (error instanceof SyncBoardError) return error.exitCode;
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("ERR_SYNC_BOARD_USAGE")) return 2;
  if (message.includes("ERR_CF_TOKEN_BLEED_10000")) return 77;
  if (
    message.includes("ERR_POLL_MODE_UNSUPPORTED") ||
    message.includes("ERR_OPS_LOCAL_JSON_FORBIDDEN") ||
    message.includes("ERR_DOD_LEGACY_FALLBACK_REMOVED")
  ) {
    return 78;
  }
  if (message.includes("ERR_DOD_CSR_CONSERVATION_BREACH")) return 70;
  if (message.includes("ERR_R2_MANIFEST_CAS_REJECTED")) return 74;
  return 65;
}

if (import.meta.main) {
  try {
    const summary = await runSyncBoard(Bun.argv.slice(2), Bun.env);
    if (!Bun.argv.slice(2).some((arg) => arg === "-h" || arg === "--help")) {
      process.stdout.write(`${JSON.stringify(summary)}\n`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(exitCodeOf(error));
  }
}
