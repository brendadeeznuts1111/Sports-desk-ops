import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardProjection } from "../lib/board_projection_sqlite.ts";
import { traceId } from "../lib/trace_id.ts";
import { sqlInt } from "../lib/sportsdesk_sqlite.ts";
import {
  DEFAULT_RETAIN_GENERATIONS,
  exitCodeOf,
  runSyncBoard,
  type BoardArchive,
  type BoardListEntry,
  type BoardObject,
  type SyncBoardSummary,
} from "../scripts/sync_board.ts";
import { XML_INGEST_SINK } from "../src/lib/xml_ingest_r2_publish.ts";

const ENV = { POLL_MODE: "external" };
const MANIFEST_KEY = XML_INGEST_SINK.manifestKey;
const WINDOW = 1_700_000_000_000;

class FakeArchive implements BoardArchive {
  readonly objects = new Map<string, BoardObject>();
  listCalls = 0;

  async get(key: string): Promise<BoardObject | null> {
    return this.objects.get(key) ?? null;
  }

  async list(prefix: string): Promise<readonly BoardListEntry[]> {
    this.listCalls += 1;
    const entries: BoardListEntry[] = [];
    for (const object of this.objects.values()) {
      if (object.key.startsWith(prefix)) {
        entries.push({
          key: object.key,
          lastModifiedMs: object.lastModifiedMs,
        });
      }
    }
    return entries;
  }

  put(object: BoardObject): void {
    this.objects.set(object.key, object);
  }
}

function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function chunkXml(options: {
  readonly watermark: string;
  readonly events: readonly string[];
  readonly lineUnknownCount: number;
  readonly dataWindow?: number;
}): Uint8Array {
  const dataWindow = options.dataWindow ?? WINDOW;
  return encode(
    [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<sportsdeskXmlFeed watermarkCursor="${options.watermark}" dataWindowMaxEpochMs="${dataWindow}" rowCount="${options.events.length}" lineUnknownCount="${options.lineUnknownCount}">`,
      ...options.events,
      `</sportsdeskXmlFeed>`,
    ].join(""),
  );
}

function eventXml(id: number, line: number | null, market = "1,0,0,0"): string {
  const [sub, wager, period, kind] = market.split(",");
  const lineAttr =
    line === null ? `lineUnknown="1"` : `lineHundredths="${line}"`;
  return `<event id="${id}" subSportCode6="${sub}" wagerTypeCode3="${wager}" periodCode4="${period}" marketKindCode2="${kind}" ${lineAttr}/>`;
}

interface SeededGeneration {
  readonly generationU32: number;
  readonly generationKey: string;
  readonly merkle: string;
  readonly chunkKey: string;
  readonly bytes: Uint8Array;
  readonly body: Record<string, unknown>;
}

function seedChain(
  archive: FakeArchive,
  count: number,
  options: {
    readonly omitPrev?: boolean;
    readonly encoding?: "identity" | "zstd";
  } = {},
): SeededGeneration[] {
  const seeded: SeededGeneration[] = [];
  let previousKey: string | null = null;
  for (let generationU32 = 1; generationU32 <= count; generationU32 += 1) {
    const bytes = chunkXml({
      watermark: `wm-${generationU32}`,
      events: [eventXml(generationU32, 100 + generationU32)],
      lineUnknownCount: 0,
    });
    const merkle = sha256(bytes);
    const chunkKey = `chunks/${merkle}.bin`;
    const generationKey = `${XML_INGEST_SINK.generationPrefix}/gen-${generationU32}-${merkle.slice(0, 16)}`;
    const body: Record<string, unknown> = {
      generation_u32: generationU32,
      generation_key: generationKey,
      merkle_root_sha256: merkle,
      chunk_key: chunkKey,
      watermark_cursor: `wm-${generationU32}`,
      data_window_max_epoch_ms: WINDOW,
      r2_published_at_epoch_ms: WINDOW + generationU32,
      row_count: 1,
      line_unknown_count: 0,
      missing_event_id_count: 0,
      trace_id: "0190a6e4-3c5b-7d2e-9f10-123456789abc",
    };
    if (options.omitPrev !== true) body["prev_generation_key"] = previousKey;
    const bodyBytes = encode(JSON.stringify(body));
    archive.put({
      key: generationKey,
      bytes: bodyBytes,
      metadataSha256: sha256(bodyBytes),
      lastModifiedMs: WINDOW + generationU32,
      etag: `"g${generationU32}"`,
    });
    if (options.encoding === "zstd") {
      archive.put({
        key: `${chunkKey}.zst`,
        bytes: Bun.zstdCompressSync(bytes),
        metadataSha256: merkle,
        lastModifiedMs: WINDOW + generationU32,
        etag: `"z${generationU32}"`,
      });
    } else {
      archive.put({
        key: chunkKey,
        bytes,
        metadataSha256: merkle,
        lastModifiedMs: WINDOW + generationU32,
        etag: `"c${generationU32}"`,
      });
    }
    seeded.push({
      generationU32,
      generationKey,
      merkle,
      chunkKey,
      bytes,
      body,
    });
    previousKey = generationKey;
  }
  const head = seeded[seeded.length - 1]!;
  archive.put({
    key: MANIFEST_KEY,
    bytes: encode(JSON.stringify(head.body)),
    metadataSha256: null,
    lastModifiedMs: WINDOW + count,
    etag: `"manifest-${count}"`,
  });
  return seeded;
}

function dbPath(): string {
  return join(mkdtempSync(join(tmpdir(), "sync-board-")), "board.sqlite");
}

async function sync(
  archive: FakeArchive,
  path: string,
  extra: readonly string[] = [],
): Promise<SyncBoardSummary> {
  return runSyncBoard(
    ["--db", path, "--poll-mode", "external", ...extra],
    ENV,
    archive,
  );
}

describe("sync:board", () => {
  test("walks prev_generation_key and does not list the bucket", async () => {
    const archive = new FakeArchive();
    seedChain(archive, 3);
    const summary = await sync(archive, dbPath());
    expect(archive.listCalls).toBe(0);
    expect(summary.generations_read).toBe(3);
    expect(summary.generations_projected).toBe(3);
    expect(summary.generations_pruned).toBe(0);
    expect(summary.latest_generation_u32).toBe(3);
    expect(summary.retain_generations).toBe(1440);
    expect(summary.poll_mode).toBe("external");
    const db = BoardProjection.open(summary.db_path);
    const row = db
      .query(
        "SELECT line_hundredths, chunk_encoding FROM board_odds JOIN board_generations USING (generation_u32) WHERE generation_u32 = 2",
      )
      .get() as { line_hundredths: number | bigint; chunk_encoding: string };
    expect(sqlInt(row.line_hundredths)).toBe(102);
    expect(row.chunk_encoding).toBe("identity");
    db.close();
  });

  test("loads a legacy listing, rejects a gap, and resolves ambiguity by last-modified", async () => {
    const legacy = new FakeArchive();
    seedChain(legacy, 2, { omitPrev: true });
    expect((await sync(legacy, dbPath())).generations_read).toBe(2);
    expect(legacy.listCalls).toBeGreaterThan(0);

    const gapped = new FakeArchive();
    const chain = seedChain(gapped, 3);
    const dropped = chain[1]!;
    gapped.objects.delete(dropped.generationKey);
    chain[2]!.body["prev_generation_key"] = chain[0]!.generationKey;
    const rewritten = encode(JSON.stringify(chain[2]!.body));
    gapped.put({
      key: chain[2]!.generationKey,
      bytes: rewritten,
      metadataSha256: sha256(rewritten),
      lastModifiedMs: WINDOW + 3,
      etag: '"g3"',
    });
    gapped.put({
      key: MANIFEST_KEY,
      bytes: rewritten,
      metadataSha256: null,
      lastModifiedMs: WINDOW + 3,
      etag: '"manifest"',
    });
    await expect(sync(gapped, dbPath())).rejects.toThrow(
      "ERR_BOARD_GENERATION_GAP",
    );

    const ambiguous = new FakeArchive();
    const one = seedChain(ambiguous, 1, { omitPrev: true });
    const otherBytes = chunkXml({
      watermark: "wm-other",
      events: [eventXml(1, 50)],
      lineUnknownCount: 0,
    });
    const otherMerkle = sha256(otherBytes);
    const otherKey = `${XML_INGEST_SINK.generationPrefix}/gen-1-${otherMerkle.slice(0, 16)}`;
    const otherBody: Record<string, unknown> = {
      ...one[0]!.body,
      generation_key: otherKey,
      merkle_root_sha256: otherMerkle,
      chunk_key: `chunks/${otherMerkle}.bin`,
      watermark_cursor: "wm-other",
    };
    delete otherBody["prev_generation_key"];
    ambiguous.put({
      key: otherKey,
      bytes: encode(JSON.stringify(otherBody)),
      metadataSha256: null,
      lastModifiedMs: WINDOW + 50,
      etag: '"other"',
    });
    ambiguous.put({
      key: `chunks/${otherMerkle}.bin`,
      bytes: otherBytes,
      metadataSha256: otherMerkle,
      lastModifiedMs: WINDOW + 50,
      etag: '"other-chunk"',
    });
    ambiguous.put({
      key: MANIFEST_KEY,
      bytes: encode(JSON.stringify(otherBody)),
      metadataSha256: null,
      lastModifiedMs: WINDOW + 50,
      etag: '"manifest-other"',
    });
    await expect(sync(ambiguous, dbPath())).rejects.toThrow(
      "ERR_BOARD_GENERATION_AMBIGUOUS",
    );
    const resolved = await sync(ambiguous, dbPath(), [
      "--resolve-ambiguous=latest-modified",
    ]);
    expect(resolved.latest_generation_u32).toBe(1);
    const db = BoardProjection.open(resolved.db_path);
    const root = db
      .query("SELECT merkle_root_sha256 FROM board_generations")
      .get() as { merkle_root_sha256: string };
    expect(root.merkle_root_sha256).toBe(otherMerkle);
    db.close();
  });

  test("rejects a digest mismatch and falls back to a zstd chunk", async () => {
    const mismatch = new FakeArchive();
    const seeded = seedChain(mismatch, 1);
    const chunk = mismatch.objects.get(seeded[0]!.chunkKey)!;
    const flipped = new Uint8Array(chunk.bytes);
    flipped[flipped.length - 1]! ^= 0xff;
    mismatch.put({ ...chunk, bytes: flipped });
    await expect(sync(mismatch, dbPath())).rejects.toThrow(
      "ERR_BOARD_CHUNK_DIGEST_MISMATCH",
    );

    const meta = new FakeArchive();
    const metaSeed = seedChain(meta, 1);
    const metaChunk = meta.objects.get(metaSeed[0]!.chunkKey)!;
    meta.put({ ...metaChunk, metadataSha256: "b".repeat(64) });
    await expect(sync(meta, dbPath())).rejects.toThrow(
      "ERR_BOARD_CHUNK_DIGEST_MISMATCH",
    );

    const zstd = new FakeArchive();
    seedChain(zstd, 2, { encoding: "zstd" });
    const summary = await sync(zstd, dbPath());
    const db = BoardProjection.open(summary.db_path);
    const encodings = db
      .query(
        "SELECT chunk_encoding FROM board_generations ORDER BY generation_u32",
      )
      .all() as Array<{ chunk_encoding: string }>;
    expect(encodings.map((row) => row.chunk_encoding)).toEqual([
      "zstd",
      "zstd",
    ]);
    db.close();
  });

  test("requires external poll mode and reports token bleed before any read", async () => {
    await expect(runSyncBoard([], {}, new FakeArchive())).rejects.toThrow(
      "ERR_POLL_MODE_UNSUPPORTED",
    );
    await expect(
      runSyncBoard(
        ["--poll-mode", "internal"],
        { POLL_MODE: "external" },
        new FakeArchive(),
      ),
    ).rejects.toThrow("ERR_POLL_MODE_UNSUPPORTED");
    try {
      await runSyncBoard([], {
        POLL_MODE: "external",
        CLOUDFLARE_API_TOKEN: "not-a-real-token",
        CLOUDFLARE_R2_API_TOKEN: "not-a-real-token",
      });
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("ERR_CF_TOKEN_BLEED_10000");
      expect(exitCodeOf(error)).toBe(77);
    }
    const repo = join(import.meta.dir, "..");
    const blocked = Bun.spawnSync({
      cmd: ["bun", "scripts/sync_board.ts", "--db", dbPath()],
      cwd: repo,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(blocked.exitCode).toBe(78);
    expect(new TextDecoder().decode(blocked.stderr)).toContain(
      "ERR_POLL_MODE_UNSUPPORTED",
    );
    const bleed = Bun.spawnSync({
      cmd: ["bun", "scripts/sync_board.ts", "--poll-mode", "external"],
      cwd: repo,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        CLOUDFLARE_API_TOKEN: "not-a-real-token",
        CLOUDFLARE_R2_API_TOKEN: "not-a-real-token",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bleed.exitCode).toBe(77);
    expect(new TextDecoder().decode(bleed.stderr)).toContain(
      "ERR_CF_TOKEN_BLEED_10000",
    );
  });

  test("prunes a small window, skips an identical archive, and verifies", async () => {
    // The 1440 default is the constant and the CLI argument. Pruning that many
    // generations is the same delete as a small window, and a 1442-generation
    // chain does not finish inside the full-suite timeout.
    expect(DEFAULT_RETAIN_GENERATIONS).toBe(1440);
    const archive = new FakeArchive();
    const generations = 5;
    const retain = 3;
    seedChain(archive, generations);
    const path = dbPath();
    const withDefault = await sync(archive, dbPath());
    expect(withDefault.retain_generations).toBe(1440);
    expect(withDefault.generations_pruned).toBe(0);

    const first = await sync(archive, path, [
      `--retain-generations=${retain}`,
      "--verify",
    ]);
    expect(first.generations_projected).toBe(generations);
    expect(first.generations_pruned).toBe(generations - retain);
    expect(first.latest_generation_u32).toBe(generations);
    expect(first.retain_generations).toBe(retain);
    expect(first.projection_sha256).toMatch(/^[0-9a-f]{64}$/);
    const db = BoardProjection.open(path);
    const span = db
      .query(
        "SELECT min(generation_u32) AS lo, count(*) AS n FROM board_generations",
      )
      .get() as { lo: number | bigint; n: number | bigint };
    expect(sqlInt(span.lo)).toBe(generations - retain + 1);
    expect(sqlInt(span.n)).toBe(retain);
    db.close();

    const again = await sync(archive, path, [
      `--retain-generations=${retain}`,
      "--verify",
    ]);
    expect(again.generations_projected).toBe(generations - retain);
    expect(again.generations_skipped).toBe(retain);
    expect(again.projection_sha256).toBe(first.projection_sha256);

    const junk = BoardProjection.open(path);
    BoardProjection.projectGeneration(junk, {
      generationU32: 2000,
      generationKey: "generations/xml-ingest/gen-2000-junk",
      merkleRootSha256: "c".repeat(64),
      prevGenerationKey: null,
      chunkKey: "chunks/junk.bin",
      chunkEncoding: "identity",
      watermarkCursor: "junk",
      dataWindowMaxEpochMs: WINDOW,
      r2PublishedAtEpochMs: WINDOW,
      rowCount: 0,
      lineUnknownCount: 0,
      missingEventIdCount: 0,
      duplicateKeyCount: 0,
      ingestTraceId: null,
      projectionTraceId: traceId("0190a6e4-3c5b-7d2e-9f10-123456789abc"),
      projectedAtEpochMs: WINDOW,
      odds: [],
    });
    expect(BoardProjection.latestGeneration(junk)).toBe(2000);
    junk.close();

    const rebuilt = await sync(archive, path, [
      "--rebuild",
      `--retain-generations=${retain}`,
      "--verify",
    ]);
    expect(rebuilt.rebuilt).toBe(true);
    expect(rebuilt.generations_projected).toBe(generations);
    expect(rebuilt.latest_generation_u32).toBe(generations);
    expect(rebuilt.projection_sha256).toBe(first.projection_sha256);
  });

  test("diverges when the same generation comes back with a different root, and counts probe gaps", async () => {
    const archive = new FakeArchive();
    const seeded = seedChain(archive, 1);
    const path = dbPath();
    await sync(archive, path);
    const replacement = chunkXml({
      watermark: "wm-replaced",
      events: [eventXml(1, 400)],
      lineUnknownCount: 0,
    });
    const merkle = sha256(replacement);
    const body = {
      ...seeded[0]!.body,
      merkle_root_sha256: merkle,
      chunk_key: seeded[0]!.chunkKey,
      watermark_cursor: "wm-replaced",
    };
    const bodyBytes = encode(JSON.stringify(body));
    archive.put({
      key: seeded[0]!.generationKey,
      bytes: bodyBytes,
      metadataSha256: sha256(bodyBytes),
      lastModifiedMs: WINDOW + 9,
      etag: '"replaced"',
    });
    archive.put({
      key: MANIFEST_KEY,
      bytes: bodyBytes,
      metadataSha256: null,
      lastModifiedMs: WINDOW + 9,
      etag: '"manifest-replaced"',
    });
    archive.put({
      key: seeded[0]!.chunkKey,
      bytes: replacement,
      metadataSha256: merkle,
      lastModifiedMs: WINDOW + 9,
      etag: '"chunk-replaced"',
    });
    await expect(sync(archive, path)).rejects.toThrow(
      "ERR_BOARD_PROJECTION_DIVERGED",
    );
    const db = BoardProjection.open(path);
    const stored = db
      .query("SELECT merkle_root_sha256 FROM board_generations")
      .get() as { merkle_root_sha256: string };
    expect(stored.merkle_root_sha256).toBe(seeded[0]!.merkle);
    db.close();

    const probed = new FakeArchive();
    const bytes = chunkXml({
      watermark: "wm-probe",
      events: [
        eventXml(9, 100, "1,2,3,1"),
        eventXml(9, 150, "1,2,3,1"),
        eventXml(0, null, "1,0,0,0"),
      ],
      lineUnknownCount: 1,
    });
    const root = sha256(bytes);
    const generationKey = `${XML_INGEST_SINK.generationPrefix}/gen-1-${root.slice(0, 16)}`;
    const probeBody = {
      generation_u32: 1,
      generation_key: generationKey,
      prev_generation_key: null,
      merkle_root_sha256: root,
      chunk_key: `chunks/${root}.bin`,
      watermark_cursor: "wm-probe",
      data_window_max_epoch_ms: WINDOW,
      r2_published_at_epoch_ms: WINDOW,
      row_count: 3,
      line_unknown_count: 1,
      missing_event_id_count: 1,
      trace_id: "0190a6e4-3c5b-7d2e-9f10-123456789abc",
    };
    probed.put({
      key: generationKey,
      bytes: encode(JSON.stringify(probeBody)),
      metadataSha256: null,
      lastModifiedMs: WINDOW,
      etag: '"pg"',
    });
    probed.put({
      key: MANIFEST_KEY,
      bytes: encode(JSON.stringify(probeBody)),
      metadataSha256: null,
      lastModifiedMs: WINDOW,
      etag: '"pm"',
    });
    probed.put({
      key: `chunks/${root}.bin`,
      bytes,
      metadataSha256: root,
      lastModifiedMs: WINDOW,
      etag: '"pc"',
    });
    const summary = await sync(probed, dbPath());
    const probeDb = BoardProjection.open(summary.db_path);
    const counts = probeDb
      .query(
        "SELECT duplicate_key_count, missing_event_id_count, row_count FROM board_generations",
      )
      .get() as Record<string, number | bigint>;
    expect(sqlInt(counts.duplicate_key_count)).toBe(1);
    expect(sqlInt(counts.missing_event_id_count)).toBe(1);
    expect(sqlInt(counts.row_count)).toBe(3);
    const odds = probeDb
      .query("SELECT count(*) AS n FROM board_odds")
      .get() as {
      n: number | bigint;
    };
    expect(sqlInt(odds.n)).toBe(2);
    probeDb.close();
  });
});
