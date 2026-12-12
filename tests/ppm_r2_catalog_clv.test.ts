import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLV_PLANE_COUNT } from "../lib/clv_bit_planes.ts";
import { ClvSlabKernel } from "../lib/clv_slab_kernel.ts";
import { ClvSlab } from "../lib/clv_slab_view.ts";
import { readWagerList, type LiveWager } from "../lib/live_wagers.ts";
import {
  PpmR2CatalogReader,
  PpmR2ReaderError,
  PPM_R2_CATALOG_MANIFEST_KEYS,
  PPM_R2_LINES_MANIFEST_KEYS,
  type PpmCatalogSnapshot,
  type PpmR2ReadClient,
  type PpmR2LineTickRow,
  type PpmR2Taxonomy,
} from "../lib/ppm_r2_catalog_reader.ts";
import { sha256Hex } from "../lib/shared_primitives.ts";
import { WagerBoardJoin } from "../lib/wager_board_join.ts";
import {
  PPM_CANONICAL_MAIN_MARKET_ID,
  WagerClosingLineClv,
} from "../lib/wager_clv_evaluator.ts";
import {
  flushCatalogSnapshotToR2,
  flushLineTicksBatchToR2,
  PPM_CATALOG_PREMATCH_MANIFEST_KEY,
  type PpmCatalogEventItem,
  type PpmCatalogLeagueItem,
  type PpmCatalogMarketItem,
  type PpmCatalogSportItem,
  type PpmLineTickRecord,
  type PpmTicksTaxonomy,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectHeadLike,
  type R2PutOptionsLike,
} from "../workers/ppm-live-ticks/src/r2_cas_flush.ts";
import liveWagersSample from "./fixtures/live-wagers-list-sample.json";

const WRITER_TAXONOMY: PpmTicksTaxonomy = {
  office: "buckeye",
  supplier: "ganchrow",
  partnerId: 118,
  endpoint: "ppm-live-ticks",
  provenance: "live_api",
};

const GENERIC_TAXONOMY: PpmR2Taxonomy = {
  office: "desk_alpha",
  supplier: "vendor_x",
  partnerId: 404,
  endpoint: "custom-ticks",
  provenance: "archive_replay",
};

class InMemoryR2Harness {
  readonly objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  private seq = 0;

  asWriterBucket(): R2BucketLike {
    return {
      get: async (key: string): Promise<R2ObjectBodyLike | null> => {
        const stored = this.objects.get(key);
        if (stored === undefined) return null;
        return {
          etag: stored.etag,
          httpEtag: `"${stored.etag}"`,
          text: () => Promise.resolve(new TextDecoder().decode(stored.bytes)),
        };
      },
      put: async (
        key: string,
        value:
          string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null,
        options?: R2PutOptionsLike,
      ): Promise<R2ObjectHeadLike | null> => {
        const existing = this.objects.get(key);
        if (options?.onlyIf?.etagDoesNotMatch === "*" && existing) {
          return null;
        }
        if (
          options?.onlyIf?.etagMatches !== undefined &&
          (!existing || existing.etag !== options.onlyIf.etagMatches)
        ) {
          return null;
        }
        let bytes: Uint8Array;
        if (typeof value === "string") {
          bytes = new TextEncoder().encode(value);
        } else if (value instanceof ArrayBuffer) {
          bytes = new Uint8Array(value);
        } else if (ArrayBuffer.isView(value)) {
          bytes = new Uint8Array(
            value.buffer,
            value.byteOffset,
            value.byteLength,
          );
        } else if (value === null) {
          bytes = new Uint8Array();
        } else {
          bytes = new Uint8Array(await new Response(value).arrayBuffer());
        }
        this.seq += 1;
        const etag = `etag-${this.seq}`;
        this.objects.set(key, { bytes, etag });
        return { etag, httpEtag: `"${etag}"` };
      },
    };
  }

  asGetBytesReader(): PpmR2ReadClient {
    return {
      get: async (key: string) => {
        const stored = this.objects.get(key);
        if (stored === undefined) return null;
        return {
          bytes: () => Promise.resolve(stored.bytes),
        };
      },
    };
  }

  asGetObjectReader(): PpmR2ReadClient {
    return {
      getObject: async (key: string) => {
        const stored = this.objects.get(key);
        if (stored === undefined) return { status: 404, body: null };
        return { status: 200, body: stored.bytes };
      },
    };
  }

  asFileReader(): PpmR2ReadClient {
    return {
      file: (key: string) => ({
        exists: () => Promise.resolve(this.objects.has(key)),
        bytes: () => {
          const stored = this.objects.get(key);
          if (stored === undefined) {
            return Promise.reject(new Error(`NoSuchKey: ${key}`));
          }
          return Promise.resolve(stored.bytes);
        },
      }),
    };
  }

  asTextReader(): PpmR2ReadClient {
    return {
      get: async (key: string) => {
        const stored = this.objects.get(key);
        if (stored === undefined) return null;
        return {
          text: () => Promise.resolve(new TextDecoder().decode(stored.bytes)),
        };
      },
    };
  }

  setRawBytes(key: string, bytes: Uint8Array): void {
    this.seq += 1;
    this.objects.set(key, { bytes, etag: `manual-${this.seq}` });
  }
}

function makeFixedClock(nowMs = 1_793_575_000_000): { nowMs(): number } {
  return { nowMs: () => nowMs };
}

function buildLineTickRecord(
  overrides: Partial<PpmLineTickRecord> = {},
): PpmLineTickRecord {
  return {
    event_id: 910001,
    ts_ms: 1_793_575_100_000,
    line_set: "live",
    flavor: "live",
    sport_id: 1,
    league_id: 10,
    market_id: 6,
    market_kind: "SPREAD",
    period_kind: "FG",
    line: -2.5,
    odds_a: 1.91,
    odds_b: 1.91,
    is_closing: 1,
    source_topic: "eventCoefficients.910001",
    raw_sha256: "a".repeat(64),
    ...overrides,
  };
}

function buildParsedLineRow(
  overrides: Partial<PpmR2LineTickRow> = {},
): PpmR2LineTickRow {
  const eventId = overrides.event_id ?? 910001;
  const marketId = overrides.market_id ?? 6;
  const periodKind = overrides.period_kind ?? "FG";
  const tsMs = overrides.ts_ms ?? 1_793_575_100_000;
  const isClosing = overrides.is_closing ?? true;
  return {
    office: GENERIC_TAXONOMY.office,
    supplier: GENERIC_TAXONOMY.supplier,
    partnerId: GENERIC_TAXONOMY.partnerId,
    endpoint: GENERIC_TAXONOMY.endpoint,
    provenance: GENERIC_TAXONOMY.provenance,
    id: `${eventId}:${marketId}:${periodKind}:${tsMs}:${isClosing ? 1 : 0}`,
    event_id: eventId,
    ts_ms: tsMs,
    line_set: "prematch",
    flavor: "prematch",
    sport_id: 1,
    league_id: 10,
    market_id: marketId,
    market_kind: "SPREAD",
    period_kind: periodKind,
    line: -2.5,
    odds_a: 1.91,
    odds_b: 1.91,
    is_closing: isClosing,
    source_topic: `eventCoefficients.${eventId}`,
    raw_sha256: "b".repeat(64),
    ...overrides,
  };
}

function buildSynthWager(
  legs: LiveWager["legs"],
  overrides: Partial<LiveWager> = {},
): LiveWager {
  return {
    wagerNumber: 800001,
    agentId: "TEST_AGT",
    agentLogin: "TEST_AGT",
    customerId: "TEST_CUST_01",
    login: "TEST_CUST_01",
    wagerType: legs.length > 1 ? "P" : "S",
    amountWagered: 10_000,
    toWinAmount: 9_091,
    volumeAmount: 10_000,
    volumeDiffers: false,
    ticketWriter: "GSLIVE",
    writer: "gslive",
    insertedAt: "2026-11-01 17:18:20.453",
    vip: false,
    legs,
    descCode: "S",
    live: false,
    wagerStatus: "",
    ...overrides,
  };
}

describe("PpmR2CatalogReader writer↔reader contracts", () => {
  test("roundtrips live and prematch catalogs written by flushCatalogSnapshotToR2 across all client adapters", async () => {
    const harness = new InMemoryR2Harness();
    const bucket = harness.asWriterBucket();

    const sportsPrematch: readonly PpmCatalogSportItem[] = [
      {
        sport_id: 1,
        name: "American Football",
        sort_order: 1,
        period_order: "[0,1,2]",
      },
      {
        sport_id: 4,
        name: "Ice Hockey",
        sort_order: 4,
        period_order: "[0,1,2,3]",
      },
    ];
    const leaguesPrematch: readonly PpmCatalogLeagueItem[] = [
      { league_id: 10, name: "NFL", slug: "nfl" },
      { league_id: 40, name: "NHL", slug: "nhl" },
    ];
    const marketsPrematch: readonly PpmCatalogMarketItem[] = [
      {
        market_id: 1,
        name: "Moneyline",
        short_name: "ML",
        tp: 1,
        mc_id: 1,
        mc_name: "Main",
        codec: "figureLess",
        line_subtype: null,
        is_standard_line: false,
        is_binary_packed: false,
        is_destroyed: false,
        flavor_divergent: false,
      },
      {
        market_id: 2,
        name: "Point Spread",
        short_name: "Spread",
        tp: 2,
        mc_id: 1,
        mc_name: "Main",
        codec: "lineKeyed",
        line_subtype: "handicap",
        is_standard_line: true,
        is_binary_packed: false,
        is_destroyed: false,
        flavor_divergent: false,
      },
    ];
    const eventsPrematch: readonly PpmCatalogEventItem[] = [
      {
        event_id: 1001,
        sport_id: 1,
        league_id: 10,
        team1: "Denver Broncos",
        team2: "Kansas City Chiefs",
        team1_id: 11,
        team2_id: 12,
        start_time_unix: 1762030000,
        in_play: false,
      },
      {
        event_id: 1002,
        sport_id: 4,
        league_id: 40,
        team1: "Florida Panthers",
        team2: "Tampa Bay Lightning",
        team1_id: 41,
        team2_id: 42,
        start_time_unix: 1762035000,
        in_play: false,
      },
      {
        event_id: 1003,
        sport_id: 1,
        league_id: 10,
        team1: "Incomplete Team",
        team2: null,
        team1_id: 13,
        team2_id: null,
        start_time_unix: null,
        in_play: false,
      },
    ];

    const prematchFlush = await flushCatalogSnapshotToR2(
      bucket,
      {
        schema_version: 1,
        flavor: "prematch",
        line_set: "prematch",
        taxonomy: WRITER_TAXONOMY,
        counts: {
          sports: sportsPrematch.length,
          leagues: leaguesPrematch.length,
          markets: marketsPrematch.length,
          events: eventsPrematch.length,
        },
        sports: sportsPrematch,
        leagues: leaguesPrematch,
        markets: marketsPrematch,
        events: eventsPrematch,
      },
      makeFixedClock(1_793_575_000_000),
      {
        manifestKey: PPM_CATALOG_PREMATCH_MANIFEST_KEY,
        snapshotPrefix: "ppm-catalog-prematch/snapshots",
        sinkId: "ppm-catalog-prematch",
      },
    );
    expect(prematchFlush.skippedUnchanged).toBe(false);
    expect(prematchFlush.manifestKey).toBe(
      PPM_R2_CATALOG_MANIFEST_KEYS.prematch,
    );

    const eventsLive: readonly PpmCatalogEventItem[] = [
      {
        event_id: 1001,
        sport_id: 1,
        league_id: 10,
        team1: "Denver Broncos",
        team2: "Kansas City Chiefs",
        team1_id: 11,
        team2_id: 12,
        start_time_unix: 1762030000,
        in_play: true,
      },
      {
        event_id: 2001,
        sport_id: 1,
        league_id: 10,
        team1: "Los Angeles Rams",
        team2: "Los Angeles Chargers",
        team1_id: 21,
        team2_id: 22,
        start_time_unix: 1762020000,
        in_play: true,
      },
    ];

    const liveFlush = await flushCatalogSnapshotToR2(
      bucket,
      {
        schema_version: 1,
        flavor: "live",
        line_set: "live",
        taxonomy: WRITER_TAXONOMY,
        counts: {
          sports: sportsPrematch.length,
          leagues: leaguesPrematch.length,
          markets: marketsPrematch.length,
          events: eventsLive.length,
        },
        sports: sportsPrematch,
        leagues: leaguesPrematch,
        markets: marketsPrematch,
        events: eventsLive,
      },
      makeFixedClock(1_793_575_001_000),
    );
    expect(liveFlush.manifestKey).toBe(PPM_R2_CATALOG_MANIFEST_KEYS.live);

    for (const reader of [
      harness.asGetBytesReader(),
      harness.asGetObjectReader(),
      harness.asFileReader(),
      harness.asTextReader(),
    ]) {
      const liveCatalog = await PpmR2CatalogReader.readCatalog(reader, "live");
      expect(liveCatalog.manifest.sink_id).toBe("ppm-catalog");
      expect(liveCatalog.snapshot.events.length).toBe(2);

      const combined = await PpmR2CatalogReader.readCombinedCatalogs(reader, {
        allowMissingFlavor: false,
      });
      expect(combined.live).not.toBeNull();
      expect(combined.prematch).not.toBeNull();
      // Event 1001 overridden by live (in_play: true); event 1002 retained from prematch; 1003 skipped as incomplete.
      expect(combined.events.length).toBe(4);
      expect(combined.skippedIncompleteEvents).toBe(1);
      expect(combined.fixtures.length).toBe(3);

      const broncos = combined.fixtures.find((f) => f.eventId === 1001);
      expect(broncos).toEqual({
        eventId: 1001,
        home: { name: "Denver Broncos" },
        away: { name: "Kansas City Chiefs" },
        sportId: 1,
        sportName: "American Football",
        leagueId: 10,
        leagueName: "NFL",
        startTimeUnix: 1762030000,
        inPlay: true,
        flavor: "live",
      });
      const panthers = combined.fixtures.find((f) => f.eventId === 1002);
      expect(panthers?.sportName).toBe("Ice Hockey");
      expect(panthers?.flavor).toBe("prematch");
    }
  });

  test("accepts generic non-brand taxonomy and roundtrips line chunks via flushLineTicksBatchToR2", async () => {
    const harness = new InMemoryR2Harness();
    const bucket = harness.asWriterBucket();

    const tick1 = buildLineTickRecord({
      event_id: 5001,
      market_id: 6,
      market_kind: "SPREAD",
      period_kind: "FG",
      line: -3.5,
      odds_a: 1.95,
      odds_b: 1.87,
      ts_ms: 1_793_575_010_000,
      is_closing: 0,
    });
    const tick2 = buildLineTickRecord({
      event_id: 5001,
      market_id: 6,
      market_kind: "SPREAD",
      period_kind: "FG",
      line: -3.5,
      odds_a: 1.85,
      odds_b: 1.98,
      ts_ms: 1_793_575_020_000,
      is_closing: 1,
    });
    const prematchTick = buildLineTickRecord({
      event_id: 5002,
      flavor: "prematch",
      line_set: "prematch",
      market_id: 5,
      market_kind: "TOTAL",
      period_kind: "H1",
      line: 23.5,
      odds_a: 1.9,
      odds_b: 1.92,
      ts_ms: 1_793_575_030_000,
      is_closing: 1,
    });

    await flushLineTicksBatchToR2(
      bucket,
      [tick1],
      WRITER_TAXONOMY,
      makeFixedClock(1_793_575_011_000),
      {
        manifestKey: PPM_R2_LINES_MANIFEST_KEYS.live,
        sinkId: "ppm-live-lines",
      },
    );
    await flushLineTicksBatchToR2(
      bucket,
      [tick2],
      WRITER_TAXONOMY,
      makeFixedClock(1_793_575_021_000),
      {
        manifestKey: PPM_R2_LINES_MANIFEST_KEYS.live,
        sinkId: "ppm-live-lines",
      },
    );
    await flushLineTicksBatchToR2(
      bucket,
      [prematchTick],
      WRITER_TAXONOMY,
      makeFixedClock(1_793_575_031_000),
      {
        manifestKey: PPM_R2_LINES_MANIFEST_KEYS.prematch,
        chunkPrefix: "ppm-prematch-lines/chunks",
        sinkId: "ppm-prematch-lines",
      },
    );

    const reader = harness.asGetObjectReader();
    const oneChunkOnly = await PpmR2CatalogReader.readRecentLineTicks(reader, {
      flavor: "live",
      maxChunks: 1,
    });
    expect(oneChunkOnly.chunksRead).toBe(1);
    expect(oneChunkOnly.rows.length).toBe(1);
    expect(oneChunkOnly.rows[0]?.is_closing).toBe(true);
    expect(oneChunkOnly.rows[0]?.ts_ms).toBe(1_793_575_020_000);

    const bothFlavors = await PpmR2CatalogReader.readRecentLineTicks(reader, {
      flavor: "both",
      maxChunks: 4,
    });
    expect(bothFlavors.manifests.length).toBe(2);
    expect(bothFlavors.chunksRead).toBe(3);
    expect(bothFlavors.rows.length).toBe(3);

    const lineIndex = PpmR2CatalogReader.indexClosingLines(bothFlavors.rows);
    expect(lineIndex.rowCount).toBe(3);
    expect(lineIndex.closingRowCount).toBe(2);
    const keyFg = PpmR2CatalogReader.closingLineKey(
      5001,
      "spread",
      "FULL_GAME",
    );
    const keyH1 = PpmR2CatalogReader.closingLineKey(
      5002,
      "TOTAL",
      "1st Half".replace("1st Half", "FIRST_HALF"),
    );
    expect(keyFg).toBe("5001:SPREAD:FG");
    expect(keyH1).toBe("5002:TOTAL:H1");
    expect(lineIndex.byKey.get(keyFg)?.latestClosingTick?.ts_ms).toBe(
      1_793_575_020_000,
    );
    expect(lineIndex.byKey.get(keyH1)?.latestClosingTick?.line).toBe(23.5);

    // Verify PpmR2CatalogReader accepts arbitrary generic non-default taxonomy cleanly.
    const genericSnap: PpmCatalogSnapshot = {
      schema_version: 1,
      flavor: "live",
      line_set: "custom_lineset",
      taxonomy: GENERIC_TAXONOMY,
      counts: { sports: 1, leagues: 1, markets: 1, events: 1 },
      sports: [
        { sport_id: 1, name: "Soccer", sort_order: 1, period_order: null },
      ],
      leagues: [{ league_id: 9, name: "EPL", slug: "epl" }],
      markets: [
        {
          market_id: 1,
          name: "Winner",
          short_name: null,
          tp: 1,
          mc_id: null,
          mc_name: null,
          codec: "figureLess",
          line_subtype: null,
          is_standard_line: false,
          is_binary_packed: false,
          is_destroyed: false,
          flavor_divergent: false,
        },
      ],
      events: [
        {
          event_id: 777,
          sport_id: 1,
          league_id: 9,
          team1: "Arsenal",
          team2: "Chelsea",
          team1_id: 101,
          team2_id: 102,
          start_time_unix: 1762040000,
          in_play: false,
        },
      ],
    };
    const rawSnap = JSON.stringify(genericSnap);
    const parsedSnap = PpmR2CatalogReader.parseCatalogSnapshot(
      rawSnap,
      sha256Hex(rawSnap),
      "generic_snap",
    );
    expect(parsedSnap.taxonomy.office).toBe("desk_alpha");
    expect(parsedSnap.taxonomy.partnerId).toBe(404);
  });

  test("falls back to latest_chunk_key in readRecentLineTicks when recent_chunks array is empty", async () => {
    const harness = new InMemoryR2Harness();
    const row = buildParsedLineRow({ event_id: 8801 });
    const ndjson = `${JSON.stringify(row)}\n`;
    const chunkSha = sha256Hex(ndjson);
    const chunkKey = `ppm-live-lines/chunks/2026-11-01/${chunkSha}.ndjson`;
    harness.setRawBytes(chunkKey, new TextEncoder().encode(ndjson));

    const manifest = {
      schema_version: 1,
      sink_id: "ppm-live-lines",
      generation_u32: 1,
      taxonomy: GENERIC_TAXONOMY,
      latest_chunk_key: chunkKey,
      latest_chunk_sha256: chunkSha,
      latest_chunk_rows: 1,
      total_flushed_rows: 1,
      data_window_min_epoch_ms: row.ts_ms,
      data_window_max_epoch_ms: row.ts_ms,
      r2_published_at_epoch_ms: row.ts_ms + 100,
      recent_chunks: [],
    };
    harness.setRawBytes(
      PPM_R2_LINES_MANIFEST_KEYS.live,
      new TextEncoder().encode(JSON.stringify(manifest)),
    );

    const res = await PpmR2CatalogReader.readRecentLineTicks(
      harness.asGetBytesReader(),
      { flavor: "live" },
    );
    expect(res.chunksRead).toBe(1);
    expect(res.rows.length).toBe(1);
    expect(res.rows[0]?.event_id).toBe(8801);
  });
});

describe("PpmR2CatalogReader fail-closed guards", () => {
  test("throws typed PpmR2ReaderError codes on missing objects, SHA mismatch, BOM, bad UTF-8, and corrupt payloads", async () => {
    const harness = new InMemoryR2Harness();
    const reader = harness.asGetBytesReader();

    // Missing both catalogs.
    let err: unknown = null;
    try {
      await PpmR2CatalogReader.readCombinedCatalogs(reader);
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(PpmR2ReaderError);
    expect((err as PpmR2ReaderError).code).toBe("ERR_PPM_R2_MISSING");

    // Wrong flavor or missing required flavor.
    err = null;
    try {
      await PpmR2CatalogReader.readCatalog(reader, "live");
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(PpmR2ReaderError);
    expect((err as PpmR2ReaderError).code).toBe("ERR_PPM_R2_MISSING");

    // UTF-8 BOM rejected on bytes.
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
    harness.setRawBytes(PPM_R2_CATALOG_MANIFEST_KEYS.live, bomBytes);
    err = null;
    try {
      await PpmR2CatalogReader.readCatalog(reader, "live");
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(PpmR2ReaderError);
    expect((err as PpmR2ReaderError).code).toBe("ERR_PPM_R2_UTF8_INVALID");

    // Invalid UTF-8 sequence rejected.
    harness.setRawBytes(
      PPM_R2_CATALOG_MANIFEST_KEYS.live,
      new Uint8Array([0xff, 0xfe, 0xfd]),
    );
    err = null;
    try {
      await PpmR2CatalogReader.readCatalog(reader, "live");
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(PpmR2ReaderError);
    expect((err as PpmR2ReaderError).code).toBe("ERR_PPM_R2_UTF8_INVALID");

    // Valid manifest with mismatched snapshot SHA-256 -> ERR_PPM_R2_SHA_MISMATCH.
    const snapJson = JSON.stringify({
      schema_version: 1,
      flavor: "live",
      line_set: "live",
      taxonomy: GENERIC_TAXONOMY,
      counts: { sports: 0, leagues: 0, markets: 0, events: 0 },
      sports: [],
      leagues: [],
      markets: [],
      events: [],
    });
    const wrongSha = "0".repeat(64);
    const snapKey = "ppm-catalog/snapshots/test.json";
    harness.setRawBytes(snapKey, new TextEncoder().encode(snapJson));
    harness.setRawBytes(
      PPM_R2_CATALOG_MANIFEST_KEYS.live,
      new TextEncoder().encode(
        JSON.stringify({
          schema_version: 1,
          sink_id: "ppm-catalog",
          generation_u32: 1,
          taxonomy: GENERIC_TAXONOMY,
          flavor: "live",
          line_set: "live",
          latest_snapshot_key: snapKey,
          latest_snapshot_sha256: wrongSha,
          counts: { sports: 0, leagues: 0, markets: 0, events: 0 },
          r2_published_at_epoch_ms: 1_793_575_000_000,
          recent_snapshots: [],
        }),
      ),
    );
    err = null;
    try {
      await PpmR2CatalogReader.readCatalog(reader, "live");
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(PpmR2ReaderError);
    expect((err as PpmR2ReaderError).code).toBe("ERR_PPM_R2_SHA_MISMATCH");

    // Counts mismatch -> ERR_PPM_R2_SNAPSHOT_CORRUPT.
    const badCountsJson = JSON.stringify({
      schema_version: 1,
      flavor: "live",
      line_set: "live",
      taxonomy: GENERIC_TAXONOMY,
      counts: { sports: 5, leagues: 0, markets: 0, events: 0 },
      sports: [],
      leagues: [],
      markets: [],
      events: [],
    });
    expect(() =>
      PpmR2CatalogReader.parseCatalogSnapshot(badCountsJson),
    ).toThrow(PpmR2ReaderError);

    // Sink/flavor mismatch in manifest -> ERR_PPM_R2_MANIFEST_CORRUPT.
    expect(() =>
      PpmR2CatalogReader.parseCatalogManifest(
        JSON.stringify({
          schema_version: 1,
          sink_id: "ppm-catalog-prematch",
          generation_u32: 1,
          taxonomy: GENERIC_TAXONOMY,
          flavor: "live",
          line_set: "live",
          latest_snapshot_key: snapKey,
          latest_snapshot_sha256: sha256Hex(snapJson),
          counts: { sports: 0, leagues: 0, markets: 0, events: 0 },
          r2_published_at_epoch_ms: 1_793_575_000_000,
          recent_snapshots: [],
        }),
      ),
    ).toThrow(PpmR2ReaderError);

    // Line chunk SHA mismatch & corrupt NDJSON mid-line blank.
    const row = buildParsedLineRow();
    const chunkText = `${JSON.stringify(row)}\n`;
    expect(() =>
      PpmR2CatalogReader.parseLineTicksNdjson(chunkText, "f".repeat(64)),
    ).toThrow(PpmR2ReaderError);
    expect(() =>
      PpmR2CatalogReader.parseLineTicksNdjson(
        `${JSON.stringify(row)}\n\n${JSON.stringify(row)}\n`,
      ),
    ).toThrow(PpmR2ReaderError);
    expect(() => PpmR2CatalogReader.parseLineTicksNdjson("")).toThrow(
      PpmR2ReaderError,
    );

    // Negative / zero maxChunks fails closed.
    err = null;
    try {
      await PpmR2CatalogReader.readRecentLineTicks(reader, { maxChunks: 0 });
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(PpmR2ReaderError);
    expect((err as PpmR2ReaderError).code).toBe("ERR_PPM_R2_CHUNK_CORRUPT");
  });
});

describe("WagerBoardJoin sport disambiguation", () => {
  test("resolves team-pair collision when sport differs (including American Football and Ice Hockey aliases)", () => {
    const index = WagerBoardJoin.indexFixtures([
      {
        eventId: 101,
        home: { name: "Florida" },
        away: { name: "Georgia" },
        sportName: "American Football",
      },
      {
        eventId: 102,
        home: { name: "Florida" },
        away: { name: "Georgia" },
        sportName: "Basketball",
      },
      {
        eventId: 201,
        home: { name: "Boston" },
        away: { name: "New York" },
        sportName: "Ice Hockey",
      },
      {
        eventId: 202,
        home: { name: "Boston" },
        away: { name: "New York" },
        sportName: "Baseball",
      },
    ]);

    const footballLeg = WagerBoardJoin.resolveLeg(
      {
        sport: "Football",
        game: "Florida vs Georgia",
        period: "Game",
        market: "Spread",
        pick: "Florida -3.5 -110",
        raw: "Football - Florida vs Georgia / Game / Spread / Florida -3.5 -110",
        compact: false,
        live: false,
        gameNumber: "1",
      },
      index,
    );
    expect(footballLeg).toEqual({
      status: "matched",
      eventId: 101,
      candidateCount: 1,
    });

    const hockeyLeg = WagerBoardJoin.resolveLeg(
      {
        sport: "Hockey",
        game: "New York vs Boston",
        period: "Game",
        market: "Moneyline",
        pick: "Boston -130",
        raw: "Hockey - New York vs Boston / Game / Moneyline / Boston -130",
        compact: false,
        live: false,
        gameNumber: "2",
      },
      index,
    );
    expect(hockeyLeg).toEqual({
      status: "matched",
      eventId: 201,
      candidateCount: 1,
    });
  });

  test("preserves ambiguous status on same-sport collisions or when catalog fixtures omit sportName", () => {
    const index = WagerBoardJoin.indexFixtures([
      {
        eventId: 301,
        home: { name: "New York Yankees" },
        away: { name: "Boston Red Sox" },
        sportName: "Baseball",
      },
      {
        eventId: 302,
        home: { name: "New York Yankees" },
        away: { name: "Boston Red Sox" },
        sportName: "Baseball",
      },
      {
        eventId: 401,
        home: { name: "Duke" },
        away: { name: "North Carolina" },
      },
      {
        eventId: 402,
        home: { name: "Duke" },
        away: { name: "North Carolina" },
      },
    ]);

    expect(
      WagerBoardJoin.resolveLeg(
        {
          sport: "Baseball",
          game: "New York Yankees vs Boston Red Sox",
          period: "Game",
          market: "Moneyline",
          pick: "Boston Red Sox +110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "3",
        },
        index,
      ),
    ).toEqual({ status: "ambiguous", eventId: null, candidateCount: 2 });

    expect(
      WagerBoardJoin.resolveLeg(
        {
          sport: "Basketball",
          game: "Duke vs North Carolina",
          period: "Game",
          market: "Moneyline",
          pick: "Duke -150",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "4",
        },
        index,
      ),
    ).toEqual({ status: "ambiguous", eventId: null, candidateCount: 2 });
  });
});

describe("WagerClosingLineClv evaluation and ClvSlab parity", () => {
  test("parses periods, rejects player props and unmapped markets fail-closed, and parses ML/Spread/Total specs", () => {
    expect(WagerClosingLineClv.mapWagerPeriod("Game")).toBe("FG");
    expect(WagerClosingLineClv.mapWagerPeriod("")).toBe("FG");
    expect(WagerClosingLineClv.mapWagerPeriod("1st Half")).toBe("H1");
    expect(WagerClosingLineClv.mapWagerPeriod("2H")).toBe("H2");
    expect(WagerClosingLineClv.mapWagerPeriod("3rd Quarter")).toBe("Q3");
    expect(WagerClosingLineClv.mapWagerPeriod("2nd Period")).toBe("2P");
    expect(WagerClosingLineClv.mapWagerPeriod("Overtime Prop")).toBeNull();

    expect(WagerClosingLineClv.mapWagerMarket("Winner (2 way)")).toBe(
      "MONEYLINE",
    );
    expect(WagerClosingLineClv.mapWagerMarket("Point Spread")).toBe("SPREAD");
    expect(WagerClosingLineClv.mapWagerMarket("Total")).toBe("TOTAL");
    expect(
      WagerClosingLineClv.mapWagerMarket("Total Player Assists And Rebounds"),
    ).toBeNull();
    expect(WagerClosingLineClv.mapWagerMarket("Team Total")).toBeNull();

    const fixture = {
      eventId: 9001,
      home: { name: "Los Angeles Lakers" },
      away: { name: "Denver Nuggets" },
    };

    const playerTotalFail = WagerClosingLineClv.parseLegSpec(
      {
        sport: "Basketball",
        game: "Los Angeles Lakers vs Denver Nuggets",
        period: "Game",
        market: "Total Points",
        pick: "Rui Hachimura Over 11.5 -343",
        raw: "",
        compact: false,
        live: false,
        gameNumber: "1",
      },
      fixture,
    );
    expect(playerTotalFail.status).toBe("skipped_unparseable_pick");

    const halfPointSpread = WagerClosingLineClv.parseLegSpec(
      {
        sport: "Basketball",
        game: "Los Angeles Lakers vs Denver Nuggets",
        period: "Game",
        market: "Spread",
        pick: "Denver Nuggets +3½ -108",
        raw: "",
        compact: false,
        live: false,
        gameNumber: "2",
      },
      fixture,
    );
    expect(halfPointSpread).toMatchObject({
      status: "parsed",
      marketKind: "SPREAD",
      periodKind: "FG",
      side: "side_b",
      line: 3.5,
      takenAmerican: -108,
    });

    const pkSpread = WagerClosingLineClv.parseLegSpec(
      {
        sport: "Basketball",
        game: "Los Angeles Lakers vs Denver Nuggets",
        period: "1st Half",
        market: "Point Spread",
        pick: "Los Angeles Lakers PK EV",
        raw: "",
        compact: false,
        live: false,
        gameNumber: "3",
      },
      fixture,
    );
    expect(pkSpread).toMatchObject({
      status: "parsed",
      marketKind: "SPREAD",
      periodKind: "H1",
      side: "side_a",
      line: 0,
      takenAmerican: 100,
    });
  });

  test("computes exact-line devigged CLV, single-sided fallback, moved-line advantage, NFL key crosses, and ClvSlab parity", () => {
    const fixtures = [
      {
        eventId: 1001,
        home: { name: "Los Angeles Rams" },
        away: { name: "Los Angeles Chargers" },
        sportName: "American Football",
      },
      {
        eventId: 1002,
        home: { name: "Denver Broncos" },
        away: { name: "Kansas City Chiefs" },
        sportName: "American Football",
      },
      {
        eventId: 1003,
        home: { name: "Miami Dolphins" },
        away: { name: "New England Patriots" },
        sportName: "American Football",
      },
    ];

    const lineRows: PpmR2LineTickRow[] = [
      // Exact ML two-sided close: Rams closed stronger favorite (-160 fair after devig vs taken -140 -> positive CLV)
      buildParsedLineRow({
        event_id: 1001,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 1.625,
        odds_b: 2.38,
        is_closing: true,
        ts_ms: 1_793_575_500_000,
      }),
      // Exact Total single-sided close (oppClose is placeholder 1.001 -> raw fallback without devig)
      buildParsedLineRow({
        event_id: 1002,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 46.5,
        odds_a: 1.85,
        odds_b: 1.001,
        is_closing: true,
        ts_ms: 1_793_575_500_000,
      }),
      // Moved spread (team1 -3.5 at close; wager bet side_b team2 at +2.5 vs close +3.5 -> negative -1 AND crosses key 3)
      // Wait: also include side_a bet taking -2.5 closing -3.5 -> positive +1.0 AND crosses key 3!
      buildParsedLineRow({
        event_id: 1003,
        market_id: 6,
        market_kind: "SPREAD",
        period_kind: "FG",
        line: -3.5,
        odds_a: 1.91,
        odds_b: 1.91,
        is_closing: true,
        ts_ms: 1_793_575_500_000,
      }),
    ];

    const wagers: LiveWager[] = [
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Los Angeles Rams vs Los Angeles Chargers",
            period: "Game",
            market: "Winner (2 way)",
            pick: "Los Angeles Rams -140",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "1",
          },
        ],
        { amountWagered: 20_000 },
      ),
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Denver Broncos vs Kansas City Chiefs",
            period: "Game",
            market: "Total",
            pick: "Over 46.5 -108",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "2",
          },
        ],
        { amountWagered: 10_000 },
      ),
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Miami Dolphins vs New England Patriots",
            period: "Game",
            market: "Spread",
            pick: "Miami Dolphins -2.5 -110",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "3",
          },
        ],
        { amountWagered: 15_000 },
      ),
    ];

    const detailed = WagerClosingLineClv.evaluateWagersDetailed(
      wagers,
      fixtures,
      lineRows,
    );

    expect(detailed.entries.length).toBe(3);
    expect(detailed.entries[0]?.status).toBe("evaluated_exact");
    expect(detailed.entries[0]?.closeTwoSided).toBe(true);
    expect((detailed.entries[0]?.clvBps ?? -999) > 0).toBe(true);
    expect((detailed.entries[0]?.displayUncertaintyBps ?? 0) > 0).toBe(true);

    expect(detailed.entries[1]?.status).toBe("evaluated_exact");
    expect(detailed.entries[1]?.closeTwoSided).toBe(false);
    expect(detailed.entries[1]?.closeOverround).toBeNull();
    expect((detailed.entries[1]?.clvBps ?? -999) > 0).toBe(true);

    expect(detailed.entries[2]?.status).toBe("evaluated_line_moved");
    expect(detailed.entries[2]?.clvBps).toBeNull();
    expect(detailed.entries[2]?.lineMoveAdvantage).toBe(1);
    expect(detailed.entries[2]?.crossesKey).toBe(true);

    // Default populateClvSlab evaluates only exact-line rows cleanly.
    expect(detailed.report.exactLine.count).toBe(2);
    expect(detailed.report.exactLine.beatCloseCount).toBe(2);
    expect(detailed.report.exactLine.twoSidedCount).toBe(1);
    expect(detailed.report.movedLine.count).toBe(1);
    expect(detailed.report.movedLine.keyCrossCount).toBe(1);
    expect(detailed.report.movedLine.meanLineMoveAdvantage).toBe(1);
    expect(detailed.report.slabSummary.eligibleCount).toBe(2);
    expect(detailed.report.slabSummary.kernel.beatClose).toBe(2);
    expect(detailed.report.slabSummary.kernel.keyCross).toBe(0);

    // Optional includeMovedLines activates PLANE_KEY_CROSS in ClvSlabKernel.evaluate.
    const slabWithMoved = WagerClosingLineClv.populateClvSlab(
      detailed.entries,
      {
        includeMovedLines: true,
      },
    );
    expect(slabWithMoved.eligibleCount).toBe(3);
    expect(slabWithMoved.slab.length).toBe(3);
    expect(slabWithMoved.kernel.keyCross).toBe(1);
    const prefixSummary = ClvSlab.readHeaderAndRollups(
      slabWithMoved.slab.toWireBytes().subarray(0, 128),
    );
    expect(prefixSummary.length).toBe(3);
    expect(CLV_PLANE_COUNT).toBe(4);
    expect(prefixSummary.rollups[7]).toBe(1n);
    // Parity check: kernel.clvBps formula equals evaluated clvBps.
    const row0 = detailed.entries[0]!;
    expect(row0.clvBps).toBe(
      ClvSlabKernel.clvBps(
        Math.round(row0.takenProb! * 1_000_000),
        Math.round(row0.closeFairProb! * 1_000_000),
      ),
    );
  });

  test("honors is_closing strictly vs allowLatestTickFallback and selects matching line over alt line", () => {
    const fixtures = [
      {
        eventId: 6001,
        home: { name: "Boston Celtics" },
        away: { name: "Miami Heat" },
        sportName: "Basketball",
      },
    ];
    const wager = buildSynthWager([
      {
        sport: "Basketball",
        game: "Boston Celtics vs Miami Heat",
        period: "Game",
        market: "Total",
        pick: "Over 215.5 -110",
        raw: "",
        compact: false,
        live: false,
        gameNumber: "1",
      },
    ]);

    const nonClosingOnly: PpmR2LineTickRow[] = [
      buildParsedLineRow({
        event_id: 6001,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 215.5,
        odds_a: 1.83,
        odds_b: 1.99,
        is_closing: false,
        ts_ms: 1_793_575_200_000,
      }),
    ];

    const strictReport = WagerClosingLineClv.evaluateWagers(
      [wager],
      fixtures,
      nonClosingOnly,
      { allowLatestTickFallback: false },
    );
    expect(strictReport.countsByStatus.skipped_no_closing_line).toBe(1);
    expect(strictReport.exactLine.count).toBe(0);

    const fallbackReport = WagerClosingLineClv.evaluateWagers(
      [wager],
      fixtures,
      nonClosingOnly,
      { allowLatestTickFallback: true },
    );
    expect(fallbackReport.exactLine.count).toBe(1);
    expect(fallbackReport.exactLine.closingTickCount).toBe(0);

    // Multi-market pool: default canonical evaluation rejects non-canonical 301/302, while explicit allowedMarketIdsByKind selects exact 215.5 over alt 218.5.
    const multiLines: PpmR2LineTickRow[] = [
      buildParsedLineRow({
        event_id: 6001,
        market_id: 301,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 215.5,
        odds_a: 1.8,
        odds_b: 2.02,
        is_closing: true,
        ts_ms: 1_793_575_200_000,
      }),
      buildParsedLineRow({
        event_id: 6001,
        market_id: 302,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 218.5,
        odds_a: 1.91,
        odds_b: 1.91,
        is_closing: true,
        ts_ms: 1_793_575_250_000,
      }),
    ];
    const strictCanonical = WagerClosingLineClv.evaluateWagersDetailed(
      [wager],
      fixtures,
      multiLines,
    );
    expect(strictCanonical.entries[0]?.status).toBe("skipped_no_closing_line");
    expect(strictCanonical.entries[0]?.reason).toContain(
      "No canonical market_id closing tick available",
    );

    const detailedMulti = WagerClosingLineClv.evaluateWagersDetailed(
      [wager],
      fixtures,
      multiLines,
      { allowedMarketIdsByKind: { TOTAL: [301, 302] } },
    );
    expect(detailedMulti.entries[0]?.status).toBe("evaluated_exact");
    expect(detailedMulti.entries[0]?.closeLine).toBe(215.5);
  });

  test("excludes ALERT noise and player props cleanly on committed live-wagers-list-sample.json with zero PII", () => {
    const wagers = readWagerList(liveWagersSample);
    const fixtures = [
      {
        eventId: 1001,
        home: { name: "Los Angeles Rams" },
        away: { name: "Los Angeles Chargers" },
        sportName: "American Football",
      },
      {
        eventId: 1002,
        home: { name: "Denver Broncos" },
        away: { name: "Kansas City Chiefs" },
        sportName: "American Football",
      },
      {
        eventId: 1003,
        home: { name: "Miami Dolphins" },
        away: { name: "New England Patriots" },
        sportName: "American Football",
      },
      {
        eventId: 1004,
        home: { name: "Los Angeles Clippers" },
        away: { name: "Golden State Warriors" },
        sportName: "Basketball",
      },
      {
        eventId: 1005,
        home: { name: "Stiles Brockett" },
        away: { name: "Emile Hudd" },
        sportName: "Tennis",
      },
    ];
    const lineRows: PpmR2LineTickRow[] = [
      buildParsedLineRow({
        event_id: 1001,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 1.65,
        odds_b: 2.32,
        is_closing: true,
      }),
      buildParsedLineRow({
        event_id: 1002,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 46.5,
        odds_a: 1.87,
        odds_b: 1.95,
        is_closing: true,
      }),
      buildParsedLineRow({
        event_id: 1002,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 1.75,
        odds_b: 2.15,
        is_closing: true,
      }),
      buildParsedLineRow({
        event_id: 1003,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 3.1,
        odds_b: 1.38,
        is_closing: true,
      }),
    ];

    const detailed = WagerClosingLineClv.evaluateWagersDetailed(
      wagers,
      fixtures,
      lineRows,
    );
    const { report } = detailed;

    // Partition identity: sum of every status bucket equals total legCount.
    const statusSum = Object.values(report.countsByStatus).reduce(
      (acc, count) => acc + count,
      0,
    );
    expect(statusSum).toBe(report.legCount);

    expect(report.noiseWagersSkipped).toBeGreaterThanOrEqual(1);
    expect(report.countsByStatus.skipped_noise).toBeGreaterThanOrEqual(1);
    expect(report.countsByStatus.skipped_compact).toBeGreaterThanOrEqual(1);
    expect(
      report.countsByStatus.skipped_unsupported_market +
        report.countsByStatus.skipped_unparseable_pick,
    ).toBeGreaterThanOrEqual(1);
    expect(report.exactLine.count).toBeGreaterThanOrEqual(4);

    // Strictly zero customer PII anywhere in serialized report or entries.
    const reportJson = JSON.stringify(report);
    const detailedJson = JSON.stringify(detailed);
    for (const piiToken of [
      "WC9001",
      "JP1833",
      "YAS107",
      "RR1064",
      "ADAM",
      "MARWES50",
      "YASKYY",
      "RIVERRAT",
      "767125863",
      "767126258",
    ]) {
      expect(reportJson).not.toContain(piiToken);
      expect(detailedJson).not.toContain(piiToken);
    }
  });
});

describe("board:join-probe CLI extended --catalog, --lines, and --clv", () => {
  test("evaluates --catalog (single & combined) + --lines + --clv cleanly and outputs zero PII", () => {
    const dir = mkdtempSync(join(tmpdir(), "ppm-board-probe-"));
    try {
      const snapLive: PpmCatalogSnapshot = {
        schema_version: 1,
        flavor: "live",
        line_set: "live",
        taxonomy: GENERIC_TAXONOMY,
        counts: { sports: 1, leagues: 1, markets: 2, events: 3 },
        sports: [
          {
            sport_id: 1,
            name: "American Football",
            sort_order: 1,
            period_order: null,
          },
        ],
        leagues: [{ league_id: 10, name: "NFL", slug: "nfl" }],
        markets: [
          {
            market_id: 3,
            name: "Moneyline",
            short_name: "ML",
            tp: 3,
            mc_id: 1,
            mc_name: "Main",
            codec: "figureLess",
            line_subtype: null,
            is_standard_line: false,
            is_binary_packed: false,
            is_destroyed: false,
            flavor_divergent: false,
          },
          {
            market_id: 5,
            name: "Total",
            short_name: "O/U",
            tp: 5,
            mc_id: 1,
            mc_name: "Main",
            codec: "lineKeyed",
            line_subtype: "total",
            is_standard_line: true,
            is_binary_packed: false,
            is_destroyed: false,
            flavor_divergent: false,
          },
        ],
        events: [
          {
            event_id: 1001,
            sport_id: 1,
            league_id: 10,
            team1: "Los Angeles Rams",
            team2: "Los Angeles Chargers",
            team1_id: 1,
            team2_id: 2,
            start_time_unix: 1762020000,
            in_play: true,
          },
          {
            event_id: 1002,
            sport_id: 1,
            league_id: 10,
            team1: "Denver Broncos",
            team2: "Kansas City Chiefs",
            team1_id: 3,
            team2_id: 4,
            start_time_unix: 1762025000,
            in_play: true,
          },
          {
            event_id: 1003,
            sport_id: 1,
            league_id: 10,
            team1: "Miami Dolphins",
            team2: "New England Patriots",
            team1_id: 5,
            team2_id: 6,
            start_time_unix: 1762030000,
            in_play: true,
          },
        ],
      };

      const catalogFile = join(dir, "catalog-single.json");
      const combinedFile = join(dir, "catalog-combined.json");
      const linesFile = join(dir, "lines.ndjson");
      writeFileSync(catalogFile, JSON.stringify(snapLive));
      writeFileSync(
        combinedFile,
        JSON.stringify({
          live: snapLive,
          prematch: {
            ...snapLive,
            flavor: "prematch",
            line_set: "prematch",
          },
        }),
      );

      const lineRows = [
        buildParsedLineRow({
          event_id: 1001,
          market_id: 3,
          market_kind: "MONEYLINE",
          period_kind: "FG",
          line: null,
          odds_a: 1.65,
          odds_b: 2.3,
          is_closing: false,
        }),
        buildParsedLineRow({
          event_id: 1002,
          market_id: 5,
          market_kind: "TOTAL",
          period_kind: "FG",
          line: 46.5,
          odds_a: 1.88,
          odds_b: 1.95,
          is_closing: true,
        }),
      ];
      writeFileSync(
        linesFile,
        `${lineRows.map((r) => JSON.stringify(r)).join("\n")}\n`,
      );

      const strictRun = Bun.spawnSync({
        cmd: [
          process.execPath,
          "run",
          "scripts/board_join_probe.ts",
          "--wagers",
          "tests/fixtures/live-wagers-list-sample.json",
          "--catalog",
          catalogFile,
          "--lines",
          linesFile,
          "--clv",
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(strictRun.exitCode).toBe(0);
      const strictOut = JSON.parse(strictRun.stdout.toString());
      expect(strictOut.inputs.source).toBe("catalog");
      expect(strictOut.inputs.allowLatestTick).toBe(false);
      expect(strictOut.matchedWithLine).toBeGreaterThanOrEqual(2);
      expect(strictOut.clv.exactLine.count).toBe(1);
      expect(
        strictOut.clv.countsByStatus.skipped_no_closing_line,
      ).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(strictOut)).not.toContain("JP1833");

      const fallbackRun = Bun.spawnSync({
        cmd: [
          process.execPath,
          "run",
          "scripts/board_join_probe.ts",
          "--wagers",
          "tests/fixtures/live-wagers-list-sample.json",
          "--catalog",
          combinedFile,
          "--lines",
          linesFile,
          "--clv",
          "--allow-latest-tick",
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(fallbackRun.exitCode).toBe(0);
      const fallbackOut = JSON.parse(fallbackRun.stdout.toString());
      expect(fallbackOut.inputs.allowLatestTick).toBe(true);
      expect(fallbackOut.clv.exactLine.count).toBe(3);

      const arrayFile = join(dir, "catalog-array.json");
      writeFileSync(
        arrayFile,
        JSON.stringify([
          {
            ...snapLive,
            flavor: "prematch",
            line_set: "prematch",
          },
          snapLive,
        ]),
      );
      const arrayRun = Bun.spawnSync({
        cmd: [
          process.execPath,
          "run",
          "scripts/board_join_probe.ts",
          "--wagers",
          "tests/fixtures/live-wagers-list-sample.json",
          "--catalog",
          arrayFile,
          "--lines",
          linesFile,
          "--clv",
          "--allow-latest-tick",
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(arrayRun.exitCode).toBe(0);
      const arrayOut = JSON.parse(arrayRun.stdout.toString());
      expect(arrayOut.inputs.source).toBe("catalog");
      expect(arrayOut.clv.exactLine.count).toBe(3);

      // Mutually exclusive / invalid flag combinations exit 2.
      for (const badArgs of [
        [
          "--wagers",
          "tests/fixtures/live-wagers-list-sample.json",
          "--fixtures",
          "tests/fixtures/ppm/all-events.crop.json",
          "--catalog",
          catalogFile,
        ],
        [
          "--wagers",
          "tests/fixtures/live-wagers-list-sample.json",
          "--catalog",
          catalogFile,
          "--clv",
        ],
        [
          "--wagers",
          "tests/fixtures/live-wagers-list-sample.json",
          "--catalog",
          catalogFile,
          "--lines",
          linesFile,
          "--max-chunks",
          "0",
        ],
        [
          "--wagers",
          "tests/fixtures/live-wagers-list-sample.json",
          "--catalog",
          catalogFile,
          "--lines",
          linesFile,
          "--lines-flavor",
          "invalid",
        ],
      ]) {
        const res = Bun.spawnSync({
          cmd: [
            process.execPath,
            "run",
            "scripts/board_join_probe.ts",
            ...badArgs,
          ],
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(res.exitCode).toBe(2);
      }

      // BOM catalog file exits 1 cleanly.
      const bomCatalog = join(dir, "bom-catalog.json");
      writeFileSync(
        bomCatalog,
        new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("{}")]),
      );
      const bomRes = Bun.spawnSync({
        cmd: [
          process.execPath,
          "run",
          "scripts/board_join_probe.ts",
          "--wagers",
          "tests/fixtures/live-wagers-list-sample.json",
          "--catalog",
          bomCatalog,
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(bomRes.exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("WagerClosingLineClv symmetry, moved-line edge cases, and rollups", () => {
  test("verifies side_a/side_b handicap inversion symmetry and key crossings on 7 and 10", () => {
    const fixtures = [
      {
        eventId: 7101,
        home: { name: "Buffalo Bills" },
        away: { name: "New York Jets" },
        sportName: "American Football",
      },
      {
        eventId: 7102,
        home: { name: "Green Bay Packers" },
        away: { name: "Chicago Bears" },
        sportName: "American Football",
      },
      {
        eventId: 7103,
        home: { name: "Dallas Cowboys" },
        away: { name: "Philadelphia Eagles" },
        sportName: "American Football",
      },
      {
        eventId: 7104,
        home: { name: "Baltimore Ravens" },
        away: { name: "Cincinnati Bengals" },
        sportName: "American Football",
      },
    ];

    const lineRows: PpmR2LineTickRow[] = [
      // Close line on side_a = -3.5 => side_b = +3.5
      buildParsedLineRow({
        event_id: 7101,
        market_id: 6,
        market_kind: "SPREAD",
        period_kind: "FG",
        line: -3.5,
        odds_a: 1.85,
        odds_b: 1.98,
        is_closing: true,
      }),
      // Close line on side_a = -7.5; bet side_b at +6.5 -> side_b close is +7.5 -> moved -1.0 and crosses key 7!
      buildParsedLineRow({
        event_id: 7102,
        market_id: 6,
        market_kind: "SPREAD",
        period_kind: "FG",
        line: -7.5,
        odds_a: 1.91,
        odds_b: 1.91,
        is_closing: true,
      }),
      // Close line on side_a = -10.5; bet side_a at -9.5 -> moved +1.0 and crosses key 10!
      buildParsedLineRow({
        event_id: 7103,
        market_id: 6,
        market_kind: "SPREAD",
        period_kind: "FG",
        line: -10.5,
        odds_a: 1.91,
        odds_b: 1.91,
        is_closing: true,
      }),
      // Close line on side_a = -5.5; bet side_a at -4.5 -> moved +1.0, NO key crossing (only 4.5..5.5)
      buildParsedLineRow({
        event_id: 7104,
        market_id: 6,
        market_kind: "SPREAD",
        period_kind: "FG",
        line: -5.5,
        odds_a: 1.91,
        odds_b: 1.91,
        is_closing: true,
      }),
    ];

    const wagers: LiveWager[] = [
      // Side_b exact match (+3.5 when side_a close is -3.5)
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Buffalo Bills vs New York Jets",
            period: "Game",
            market: "Spread",
            pick: "New York Jets +3.5 -105",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "1",
          },
        ],
        { amountWagered: 10_000 },
      ),
      // Crosses 7 negatively (-1.0)
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Green Bay Packers vs Chicago Bears",
            period: "Game",
            market: "Spread",
            pick: "Chicago Bears +6.5 -110",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "2",
          },
        ],
        { amountWagered: 10_000 },
      ),
      // Crosses 10 positively (+1.0)
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Dallas Cowboys vs Philadelphia Eagles",
            period: "Game",
            market: "Spread",
            pick: "Dallas Cowboys -9.5 -110",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "3",
          },
        ],
        { amountWagered: 10_000 },
      ),
      // Moves +1.0 cleanly without crossing 3/7/10
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Baltimore Ravens vs Cincinnati Bengals",
            period: "Game",
            market: "Spread",
            pick: "Baltimore Ravens -4.5 -110",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "4",
          },
        ],
        { amountWagered: 10_000 },
      ),
    ];

    const detailed = WagerClosingLineClv.evaluateWagersDetailed(
      wagers,
      fixtures,
      lineRows,
    );

    expect(detailed.entries[0]?.status).toBe("evaluated_exact");
    expect(detailed.entries[0]?.side).toBe("side_b");
    expect(detailed.entries[0]?.closeLine).toBe(3.5);
    expect(detailed.entries[0]?.closeDecimal).toBe(1.98);

    expect(detailed.entries[1]?.status).toBe("evaluated_line_moved");
    expect(detailed.entries[1]?.lineMoveAdvantage).toBe(-1);
    expect(detailed.entries[1]?.crossesKey).toBe(true);

    expect(detailed.entries[2]?.status).toBe("evaluated_line_moved");
    expect(detailed.entries[2]?.lineMoveAdvantage).toBe(1);
    expect(detailed.entries[2]?.crossesKey).toBe(true);

    expect(detailed.entries[3]?.status).toBe("evaluated_line_moved");
    expect(detailed.entries[3]?.lineMoveAdvantage).toBe(1);
    expect(detailed.entries[3]?.crossesKey).toBe(false);

    expect(detailed.report.movedLine.count).toBe(3);
    expect(detailed.report.movedLine.positiveLineMoveCount).toBe(2);
    expect(detailed.report.movedLine.keyCrossCount).toBe(2);
    expect(detailed.report.byMarketKind.SPREAD?.movedLineCount).toBe(3);
    expect(detailed.report.byMarketKind.SPREAD?.exactLineCount).toBe(1);
  });

  test("computes signed Under/Over moved totals, even-count medians, and equal parlay stake splits", () => {
    const fixtures = [
      {
        eventId: 7201,
        home: { name: "Detroit Lions" },
        away: { name: "Minnesota Vikings" },
        sportName: "American Football",
      },
      {
        eventId: 7202,
        home: { name: "Houston Texans" },
        away: { name: "Indianapolis Colts" },
        sportName: "American Football",
      },
    ];

    const lineRows: PpmR2LineTickRow[] = [
      // Close total 44.5; bet Under 46.5 -> positive +2.0 advantage for Under
      buildParsedLineRow({
        event_id: 7201,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 44.5,
        odds_a: 1.91,
        odds_b: 1.91,
        is_closing: true,
      }),
      // Close ML single-sided high payout +200 vs low payout +110 for weighted CLV check
      buildParsedLineRow({
        event_id: 7201,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 1.5,
        odds_b: 2.75,
        is_closing: true,
      }),
      buildParsedLineRow({
        event_id: 7202,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 2.2,
        odds_b: 1.72,
        is_closing: true,
      }),
    ];

    // 2-leg parlay splits 30_000 cents -> 15_000 cents per leg
    const wagers: LiveWager[] = [
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Detroit Lions vs Minnesota Vikings",
            period: "Game",
            market: "Total",
            pick: "Under 46.5 -110",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "1",
          },
          {
            sport: "Football",
            game: "Houston Texans vs Indianapolis Colts",
            period: "Game",
            market: "Moneyline",
            pick: "Houston Texans -105",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "1",
          },
        ],
        { amountWagered: 30_000 },
      ),
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Detroit Lions vs Minnesota Vikings",
            period: "Game",
            market: "Moneyline",
            pick: "Detroit Lions -150",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "2",
          },
        ],
        { amountWagered: 60_000 },
      ),
    ];

    const detailed = WagerClosingLineClv.evaluateWagersDetailed(
      wagers,
      fixtures,
      lineRows,
    );

    const underLeg = detailed.entries[0]!;
    const parlayMlLeg = detailed.entries[1]!;
    const straightMlLeg = detailed.entries[2]!;

    expect(underLeg.status).toBe("evaluated_line_moved");
    expect(underLeg.lineMoveAdvantage).toBe(2);
    expect(underLeg.crossesKey).toBe(false);
    expect(underLeg.stakeCents).toBe(15_000);

    expect(parlayMlLeg.status).toBe("evaluated_exact");
    expect(parlayMlLeg.stakeCents).toBe(15_000);
    expect(straightMlLeg.status).toBe("evaluated_exact");
    expect(straightMlLeg.stakeCents).toBe(60_000);

    // Even count (2) median is the exact arithmetic average of both bps values.
    const expectedMean =
      Math.round(((parlayMlLeg.clvBps! + straightMlLeg.clvBps!) / 2) * 10_000) /
      10_000;
    const expectedWeighted =
      Math.round(
        ((parlayMlLeg.clvBps! * 15_000 + straightMlLeg.clvBps! * 60_000) /
          75_000) *
          10_000,
      ) / 10_000;

    expect(detailed.report.exactLine.count).toBe(2);
    expect(detailed.report.exactLine.totalStakeCents).toBe(75_000);
    expect(detailed.report.exactLine.medianClvBps).toBe(expectedMean);
    expect(detailed.report.exactLine.stakeWeightedClvBps).toBe(
      expectedWeighted,
    );
  });

  test("rejects wide overround devig, unpriced placeholders, unknown teams, and unsupported periods fail-closed", () => {
    const fixtures = [
      {
        eventId: 7301,
        home: { name: "Arsenal" },
        away: { name: "Tottenham Hotspur" },
        sportName: "Soccer",
      },
    ];

    const lineRows: PpmR2LineTickRow[] = [
      // Wide synthetic overround > 1.3 (e.g. 1.25 & 1.25 => sum 1.6) falls back cleanly to single-sided impliedProb
      buildParsedLineRow({
        event_id: 7301,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 1.25,
        odds_b: 1.25,
        is_closing: true,
      }),
      // Placeholder 1.001 on H1 triggers skipped_unpriced_closing_line
      buildParsedLineRow({
        event_id: 7301,
        market_id: 6,
        market_kind: "SPREAD",
        period_kind: "H1",
        line: -0.5,
        odds_a: 1.001,
        odds_b: 1.001,
        is_closing: true,
      }),
    ];

    const wagers: LiveWager[] = [
      buildSynthWager([
        {
          sport: "Soccer",
          game: "Arsenal vs Tottenham Hotspur",
          period: "Game",
          market: "Winner (2 way)",
          pick: "Arsenal -350",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "1",
        },
        {
          sport: "Soccer",
          game: "Arsenal vs Tottenham Hotspur",
          period: "1st Half",
          market: "Asian Handicap",
          pick: "Arsenal -0.5 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "2",
        },
        {
          sport: "Soccer",
          game: "Arsenal vs Tottenham Hotspur",
          period: "Extra Time",
          market: "Winner (2 way)",
          pick: "Arsenal -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "3",
        },
        {
          sport: "Soccer",
          game: "Arsenal vs Tottenham Hotspur",
          period: "Game",
          market: "Winner (2 way)",
          pick: "Chelsea -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "4",
        },
      ]),
    ];

    const detailed = WagerClosingLineClv.evaluateWagersDetailed(
      wagers,
      fixtures,
      lineRows,
    );

    expect(detailed.entries[0]?.status).toBe("evaluated_exact");
    expect(detailed.entries[0]?.closeTwoSided).toBe(false);
    expect(detailed.entries[0]?.closeOverround).toBeNull();

    expect(detailed.entries[1]?.status).toBe("skipped_unpriced_closing_line");
    expect(detailed.entries[2]?.status).toBe("skipped_unsupported_period");
    expect(detailed.entries[3]?.status).toBe("skipped_unparseable_pick");

    const sumStatuses = Object.values(detailed.report.countsByStatus).reduce(
      (acc, n) => acc + n,
      0,
    );
    expect(sumStatuses).toBe(detailed.report.legCount);
  });

  test("validates corrupt line manifests, incomplete clients, and missing referenced chunks fail-closed", async () => {
    // Client implementing none of get/getObject/file fails closed with ERR_PPM_R2_MISSING.
    let noMethodsErr: unknown = null;
    try {
      await PpmR2CatalogReader.readCatalog({}, "live");
    } catch (caught) {
      noMethodsErr = caught;
    }
    expect(noMethodsErr).toBeInstanceOf(PpmR2ReaderError);
    expect((noMethodsErr as PpmR2ReaderError).code).toBe("ERR_PPM_R2_MISSING");

    // Corrupt lines manifest with mismatched sink_id -> ERR_PPM_R2_MANIFEST_CORRUPT.
    expect(() =>
      PpmR2CatalogReader.parseLineTicksManifest(
        JSON.stringify({
          schema_version: 1,
          sink_id: "ppm-prematch-lines",
          generation_u32: 1,
          taxonomy: GENERIC_TAXONOMY,
          latest_chunk_key: "ppm-live-lines/chunks/2026-11-01/x.ndjson",
          latest_chunk_sha256: "a".repeat(64),
          latest_chunk_rows: 1,
          total_flushed_rows: 1,
          data_window_min_epoch_ms: 1000,
          data_window_max_epoch_ms: 2000,
          r2_published_at_epoch_ms: 3000,
          recent_chunks: [],
        }),
        "ppm-live-lines",
      ),
    ).toThrow(PpmR2ReaderError);

    // Manifest present in R2 but referenced chunk key is missing -> ERR_PPM_R2_MISSING.
    const harness = new InMemoryR2Harness();
    harness.setRawBytes(
      PPM_R2_LINES_MANIFEST_KEYS.live,
      new TextEncoder().encode(
        JSON.stringify({
          schema_version: 1,
          sink_id: "ppm-live-lines",
          generation_u32: 1,
          taxonomy: GENERIC_TAXONOMY,
          latest_chunk_key: "ppm-live-lines/chunks/missing.ndjson",
          latest_chunk_sha256: "b".repeat(64),
          latest_chunk_rows: 1,
          total_flushed_rows: 1,
          data_window_min_epoch_ms: 1000,
          data_window_max_epoch_ms: 2000,
          r2_published_at_epoch_ms: 3000,
          recent_chunks: [
            {
              key: "ppm-live-lines/chunks/missing.ndjson",
              sha256: "b".repeat(64),
              rows: 1,
              min_ts_ms: 1000,
              max_ts_ms: 2000,
            },
          ],
        }),
      ),
    );
    let missingChunkErr: unknown = null;
    try {
      await PpmR2CatalogReader.readRecentLineTicks(harness.asFileReader(), {
        flavor: "live",
      });
    } catch (caught) {
      missingChunkErr = caught;
    }
    expect(missingChunkErr).toBeInstanceOf(PpmR2ReaderError);
    expect((missingChunkErr as PpmR2ReaderError).code).toBe(
      "ERR_PPM_R2_MISSING",
    );
  });
});

describe("WagerClosingLineClv temporal and market-latest guards (Codex P2 fixes)", () => {
  test("restricts allowLatestTickFallback to the latest tick per market_id while preserving distinct alt markets and suspension safety", () => {
    const fixtures = [
      {
        eventId: 8101,
        home: { name: "Boston Celtics" },
        away: { name: "Miami Heat" },
        sportName: "Basketball",
      },
      {
        eventId: 8102,
        home: { name: "Denver Nuggets" },
        away: { name: "Phoenix Suns" },
        sportName: "Basketball",
      },
      {
        eventId: 8103,
        home: { name: "Milwaukee Bucks" },
        away: { name: "Philadelphia 76ers" },
        sportName: "Basketball",
      },
    ];

    const wagers: LiveWager[] = [
      // Single market_id=3 moved from 215.5 -> 218.5: must evaluate against latest 218.5 as moved, NOT obsolete 215.5
      buildSynthWager([
        {
          sport: "Basketball",
          game: "Boston Celtics vs Miami Heat",
          period: "Game",
          market: "Total",
          pick: "Over 215.5 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "1",
        },
      ]),
      // Distinct alt markets 301 (215.5) and 302 (218.5): still picks matching 301 cleanly
      buildSynthWager([
        {
          sport: "Basketball",
          game: "Denver Nuggets vs Phoenix Suns",
          period: "Game",
          market: "Total",
          pick: "Over 215.5 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "2",
        },
      ]),
      // Single market_id=3 was priced at t1 then suspended (placeholder 1.001) at t2 > t1: must fail closed
      buildSynthWager([
        {
          sport: "Basketball",
          game: "Milwaukee Bucks vs Philadelphia 76ers",
          period: "Game",
          market: "Total",
          pick: "Over 220.5 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "3",
        },
      ]),
    ];

    const lineRows: PpmR2LineTickRow[] = [
      buildParsedLineRow({
        event_id: 8101,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 215.5,
        odds_a: 1.91,
        odds_b: 1.91,
        is_closing: false,
        ts_ms: 1_793_575_100_000,
      }),
      buildParsedLineRow({
        event_id: 8101,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 218.5,
        odds_a: 1.88,
        odds_b: 1.95,
        is_closing: false,
        ts_ms: 1_793_575_200_000,
      }),
      buildParsedLineRow({
        event_id: 8102,
        market_id: 301,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 215.5,
        odds_a: 1.82,
        odds_b: 2.0,
        is_closing: false,
        ts_ms: 1_793_575_150_000,
      }),
      buildParsedLineRow({
        event_id: 8102,
        market_id: 302,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 218.5,
        odds_a: 1.91,
        odds_b: 1.91,
        is_closing: false,
        ts_ms: 1_793_575_250_000,
      }),
      buildParsedLineRow({
        event_id: 8103,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 220.5,
        odds_a: 1.91,
        odds_b: 1.91,
        is_closing: false,
        ts_ms: 1_793_575_100_000,
      }),
      buildParsedLineRow({
        event_id: 8103,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 220.5,
        odds_a: 1.001,
        odds_b: 1.001,
        is_closing: false,
        ts_ms: 1_793_575_300_000,
      }),
    ];

    const detailed = WagerClosingLineClv.evaluateWagersDetailed(
      wagers,
      fixtures,
      lineRows,
      {
        allowLatestTickFallback: true,
        allowedMarketIdsByKind: { TOTAL: [5, 301, 302] },
      },
    );

    expect(detailed.entries[0]?.status).toBe("evaluated_line_moved");
    expect(detailed.entries[0]?.closeLine).toBe(218.5);
    expect(detailed.entries[0]?.lineMoveAdvantage).toBe(3);
    expect(detailed.entries[0]?.snapshotSource).toBe("latest_tick_fallback");

    expect(detailed.entries[1]?.status).toBe("evaluated_exact");
    expect(detailed.entries[1]?.closeLine).toBe(215.5);
    expect(detailed.entries[1]?.snapshotSource).toBe("latest_tick_fallback");

    expect(detailed.entries[2]?.status).toBe("skipped_unpriced_closing_line");
  });

  test("rejects closing snapshots preceding America/New_York placement time and excludes prematch ticks on live legs", () => {
    const fixtures = [
      {
        eventId: 8201,
        home: { name: "Kansas City Chiefs" },
        away: { name: "Buffalo Bills" },
        sportName: "American Football",
      },
      {
        eventId: 8202,
        home: { name: "Baltimore Ravens" },
        away: { name: "Pittsburgh Steelers" },
        sportName: "American Football",
      },
      {
        eventId: 8203,
        home: { name: "Detroit Lions" },
        away: { name: "Chicago Bears" },
        sportName: "American Football",
      },
      {
        eventId: 8204,
        home: { name: "Green Bay Packers" },
        away: { name: "Minnesota Vikings" },
        sportName: "American Football",
      },
    ];

    // InsertDateTime "2026-11-01 17:18:20.453" is 2026-11-01T22:18:20.453Z (EST UTC-5).
    // A tick at 2026-11-01T18:00:00.000Z would look "after" under naive UTC parsing,
    // but actually preceded wager placement by >4 hours!
    const preEstCloseMs = Date.parse("2026-11-01T18:00:00.000Z");
    const preLiveCloseMs = Date.parse("2026-11-01T22:00:00.000Z");
    const postPlacementMs = Date.parse("2026-11-01T23:00:00.000Z");

    const wagers: LiveWager[] = [
      // 0: Pregame wager whose only closing tick is at 18:00Z (before 17:18 EST = 22:18Z) -> skipped_no_closing_line
      buildSynthWager([
        {
          sport: "Football",
          game: "Kansas City Chiefs vs Buffalo Bills",
          period: "Game",
          market: "Moneyline",
          pick: "Kansas City Chiefs -130",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "1",
        },
      ]),
      // 1: In-play wager placed at 17:18 EST with prematch close before AND even after placement -> rejected!
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Baltimore Ravens vs Pittsburgh Steelers",
            period: "Game",
            market: "Moneyline",
            pick: "Baltimore Ravens -140",
            raw: "",
            compact: false,
            live: true,
            gameNumber: "2",
          },
        ],
        { live: true },
      ),
      // 2: In-play wager with earlier live close (< placement) + post-placement live close (>= placement) -> uses post-placement live close
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Detroit Lions vs Chicago Bears",
            period: "Game",
            market: "Moneyline",
            pick: "Detroit Lions -150",
            raw: "",
            compact: false,
            live: true,
            gameNumber: "3",
          },
        ],
        { live: true },
      ),
      // 3: Mixed parlay: leg 0 pregame (leg.live=false), leg 1 live (leg.live=true -> wager.live=true).
      // Prematch leg still scores against prematch close; live leg rejects prematch close.
      buildSynthWager(
        [
          {
            sport: "Football",
            game: "Green Bay Packers vs Minnesota Vikings",
            period: "Game",
            market: "Moneyline",
            pick: "Green Bay Packers -120",
            raw: "",
            compact: false,
            live: false,
            gameNumber: "4",
          },
          {
            sport: "Football",
            game: "Baltimore Ravens vs Pittsburgh Steelers",
            period: "Game",
            market: "Total",
            pick: "Over 44.5 -110",
            raw: "",
            compact: false,
            live: true,
            gameNumber: "2",
          },
        ],
        { live: true },
      ),
    ];

    const lineRows: PpmR2LineTickRow[] = [
      buildParsedLineRow({
        event_id: 8201,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        flavor: "prematch",
        line: null,
        odds_a: 1.65,
        odds_b: 2.32,
        is_closing: true,
        ts_ms: preEstCloseMs,
      }),
      buildParsedLineRow({
        event_id: 8202,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        flavor: "prematch",
        line: null,
        odds_a: 1.6,
        odds_b: 2.4,
        is_closing: true,
        ts_ms: preLiveCloseMs,
      }),
      buildParsedLineRow({
        event_id: 8202,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        flavor: "prematch",
        line: null,
        odds_a: 1.62,
        odds_b: 2.38,
        is_closing: true,
        ts_ms: postPlacementMs,
      }),
      buildParsedLineRow({
        event_id: 8203,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        flavor: "live",
        line_set: "live",
        line: null,
        odds_a: 1.75,
        odds_b: 2.15,
        is_closing: true,
        ts_ms: preLiveCloseMs,
      }),
      buildParsedLineRow({
        event_id: 8203,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        flavor: "live",
        line_set: "live",
        line: null,
        odds_a: 1.55,
        odds_b: 2.55,
        is_closing: true,
        ts_ms: postPlacementMs,
      }),
      buildParsedLineRow({
        event_id: 8204,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        flavor: "prematch",
        line: null,
        odds_a: 1.72,
        odds_b: 2.2,
        is_closing: true,
        ts_ms: postPlacementMs,
      }),
      buildParsedLineRow({
        event_id: 8202,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "FG",
        flavor: "prematch",
        line: 44.5,
        odds_a: 1.9,
        odds_b: 1.92,
        is_closing: true,
        ts_ms: postPlacementMs,
      }),
    ];

    const detailed = WagerClosingLineClv.evaluateWagersDetailed(
      wagers,
      fixtures,
      lineRows,
      { allowLatestTickFallback: true },
    );

    expect(detailed.entries[0]?.status).toBe("skipped_no_closing_line");
    expect(detailed.entries[0]?.reason).toContain("precedes wager placement");

    expect(detailed.entries[1]?.status).toBe("skipped_no_closing_line");
    expect(detailed.entries[1]?.reason).toContain(
      "prematch snapshot excluded for in-play leg",
    );

    expect(detailed.entries[2]?.status).toBe("evaluated_exact");
    expect(detailed.entries[2]?.closeDecimal).toBe(1.55);

    // Parlay pregame leg passes; parlay live leg rejects prematch close.
    expect(detailed.entries[3]?.status).toBe("evaluated_exact");
    expect(detailed.entries[3]?.closeDecimal).toBe(1.72);
    expect(detailed.entries[4]?.status).toBe("skipped_no_closing_line");
    expect(detailed.entries[4]?.reason).toContain(
      "prematch snapshot excluded for in-play leg",
    );
  });

  test("pins MONEYLINE/TOTAL/SPREAD CLV to canonical market_ids 3/5/6 and ignores 1 (1X2), 2 (DC), and props (71/101/208/1221)", () => {
    expect(PPM_CANONICAL_MAIN_MARKET_ID).toEqual({
      MONEYLINE: 3,
      TOTAL: 5,
      SPREAD: 6,
    });

    const fixtures = [
      {
        eventId: 8301,
        home: { name: "Arsenal" },
        away: { name: "Chelsea" },
        sportName: "Soccer",
      },
      {
        eventId: 8302,
        home: { name: "Barcelona" },
        away: { name: "Real Madrid" },
        sportName: "Soccer",
      },
      {
        eventId: 8303,
        home: { name: "Boston Celtics" },
        away: { name: "New York Knicks" },
        sportName: "Basketball",
      },
    ];

    const ts = 1_793_576_000_000;
    const lineRows: PpmR2LineTickRow[] = [
      // Event 8301: historical Poison! Same ts_ms across 1 (amputated 1X2), 2 (DC), and 3 (2-way ML)
      buildParsedLineRow({
        event_id: 8301,
        market_id: 1,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 2.6,
        odds_b: 3.1,
        is_closing: true,
        ts_ms: ts,
      }),
      buildParsedLineRow({
        event_id: 8301,
        market_id: 2,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 1.38,
        odds_b: 1.55,
        is_closing: true,
        ts_ms: ts,
      }),
      buildParsedLineRow({
        event_id: 8301,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 1.8,
        odds_b: 2.05,
        is_closing: true,
        ts_ms: ts,
      }),
      // Event 8301 TOTAL props (101 corners = 2.5 exact bait, 208 shots = 2.5 bait) alongside canonical market_id 5 at 3.0
      buildParsedLineRow({
        event_id: 8301,
        market_id: 101,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 2.5,
        odds_a: 2.4,
        odds_b: 1.55,
        is_closing: true,
        ts_ms: ts,
      }),
      buildParsedLineRow({
        event_id: 8301,
        market_id: 208,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 2.5,
        odds_a: 2.3,
        odds_b: 1.6,
        is_closing: true,
        ts_ms: ts,
      }),
      buildParsedLineRow({
        event_id: 8301,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 3.0,
        odds_a: 1.9,
        odds_b: 1.95,
        is_closing: true,
        ts_ms: ts,
      }),
      // Event 8302: ONLY legacy non-canonical 1 (1X2) and 2 (DC) exist -> must skip!
      buildParsedLineRow({
        event_id: 8302,
        market_id: 1,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 2.1,
        odds_b: 3.4,
        is_closing: true,
        ts_ms: ts,
      }),
      buildParsedLineRow({
        event_id: 8302,
        market_id: 2,
        market_kind: "MONEYLINE",
        period_kind: "FG",
        line: null,
        odds_a: 1.25,
        odds_b: 1.65,
        is_closing: true,
        ts_ms: ts,
      }),
      // Event 8303 SPREAD props: 71 (Set Spread -1.5 exact bait) and 1221 (Fouls Spread -1.5 bait) ONLY -> must skip!
      buildParsedLineRow({
        event_id: 8303,
        market_id: 71,
        market_kind: "SPREAD",
        period_kind: "FG",
        line: -1.5,
        odds_a: 1.8,
        odds_b: 2.05,
        is_closing: true,
        ts_ms: ts,
      }),
      buildParsedLineRow({
        event_id: 8303,
        market_id: 1221,
        market_kind: "SPREAD",
        period_kind: "FG",
        line: -1.5,
        odds_a: 1.85,
        odds_b: 1.98,
        is_closing: true,
        ts_ms: ts,
      }),
    ];

    const wagers: LiveWager[] = [
      // 0: 8301 2-way ML -> must pick market_id 3 (1.80 / 2.05 twoSided), NOT 1 or 2!
      buildSynthWager([
        {
          sport: "Soccer",
          game: "Arsenal vs Chelsea",
          period: "Game",
          market: "Winner (2 way)",
          pick: "Arsenal -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "1",
        },
      ]),
      // 1: 8301 Total Over 2.5 -> must pick canonical market_id 5 (3.0 moved) and IGNORE 101 & 208 exact-2.5 props!
      buildSynthWager([
        {
          sport: "Soccer",
          game: "Arsenal vs Chelsea",
          period: "Game",
          market: "Total",
          pick: "Over 2.5 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "2",
        },
      ]),
      // 2: 8302 ML with only 1 & 2 -> skipped_no_closing_line!
      buildSynthWager([
        {
          sport: "Soccer",
          game: "Barcelona vs Real Madrid",
          period: "Game",
          market: "Winner (2 way)",
          pick: "Barcelona -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "3",
        },
      ]),
      // 3: 8303 Spread -1.5 with only props 71 & 1221 -> skipped_no_closing_line!
      buildSynthWager([
        {
          sport: "Basketball",
          game: "Boston Celtics vs New York Knicks",
          period: "Game",
          market: "Spread",
          pick: "Boston Celtics -1.5 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "4",
        },
      ]),
    ];

    const detailed = WagerClosingLineClv.evaluateWagersDetailed(
      wagers,
      fixtures,
      lineRows,
    );

    expect(detailed.entries[0]?.status).toBe("evaluated_exact");
    expect(detailed.entries[0]?.closeDecimal).toBe(1.8);
    expect(detailed.entries[0]?.closeTwoSided).toBe(true);

    expect(detailed.entries[1]?.status).toBe("evaluated_line_moved");
    expect(detailed.entries[1]?.closeLine).toBe(3.0);

    expect(detailed.entries[2]?.status).toBe("skipped_no_closing_line");
    expect(detailed.entries[2]?.reason).toContain(
      "No canonical market_id closing tick available",
    );

    expect(detailed.entries[3]?.status).toBe("skipped_no_closing_line");
    expect(detailed.entries[3]?.reason).toContain(
      "No canonical market_id closing tick available",
    );

    // PpmR2CatalogReader.indexClosingLines breaks same-ts_ms ties in favor of canonical 3/5/6
    const idx = PpmR2CatalogReader.indexClosingLines(lineRows);
    expect(
      idx.byKey.get("8301:MONEYLINE:FG")?.latestClosingTick?.market_id,
    ).toBe(3);
    expect(idx.byKey.get("8301:TOTAL:FG")?.latestClosingTick?.market_id).toBe(
      5,
    );
  });

  test("PpmR2CatalogReader.normalizePeriodKind & WagerClosingLineClv resolve sport-specific historical S1-S4/H1 and v25 Q1-Q4/1P-3P/REG periods accurately", () => {
    // 1. Quarter sports (Basketball 2, Football 3, College Basketball 102, CFL 217)
    expect(PpmR2CatalogReader.normalizePeriodKind("S1", 2)).toBe("Q1");
    expect(PpmR2CatalogReader.normalizePeriodKind("S4", 3)).toBe("Q4");
    expect(PpmR2CatalogReader.normalizePeriodKind("S2", 102)).toBe("Q2");
    expect(PpmR2CatalogReader.normalizePeriodKind("H1", 2)).toBe("H1");

    // 2. Hockey sports (4, 202): S1..S3 -> 1P..3P, H1 -> REG (60-min regulation)
    expect(PpmR2CatalogReader.normalizePeriodKind("S1", 4)).toBe("1P");
    expect(PpmR2CatalogReader.normalizePeriodKind("S3", 202)).toBe("3P");
    expect(PpmR2CatalogReader.normalizePeriodKind("H1", 4)).toBe("REG");

    // 3. Tennis / non-quarter set sports keep S1 unchanged
    expect(PpmR2CatalogReader.normalizePeriodKind("S1", 8)).toBe("S1");
    expect(PpmR2CatalogReader.normalizePeriodKind("S1")).toBe("S1");

    // 4. WagerClosingLineClv period parser distinguishes 60-min regulation vs plain regulation
    expect(WagerClosingLineClv.mapWagerPeriod("60 Min")).toBe("REG");
    expect(WagerClosingLineClv.mapWagerPeriod("Regulation Time")).toBe("REG");
    expect(WagerClosingLineClv.mapWagerPeriod("Reg")).toBe("REG");
    expect(WagerClosingLineClv.mapWagerPeriod("Regulation")).toBe("FG");

    const fixtures = [
      {
        eventId: 8401,
        home: { name: "Boston Celtics" },
        away: { name: "New York Knicks" },
        sportName: "Basketball",
      },
      {
        eventId: 8402,
        home: { name: "Florida Panthers" },
        away: { name: "Detroit Red Wings" },
        sportName: "Hockey",
      },
      {
        eventId: 8403,
        home: { name: "Carlos Alcaraz" },
        away: { name: "Jannik Sinner" },
        sportName: "Tennis",
      },
    ];

    const lineRows: PpmR2LineTickRow[] = [
      // Historical pre-v25 NBA quarter row stored as S1
      buildParsedLineRow({
        event_id: 8401,
        sport_id: 2,
        market_id: 6,
        market_kind: "SPREAD",
        period_kind: "S1",
        line: -1.5,
        odds_a: 1.95,
        odds_b: 1.9,
        is_closing: true,
      }),
      // Historical pre-v25 NHL period & regulation rows stored as S1 and H1
      buildParsedLineRow({
        event_id: 8402,
        sport_id: 4,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "S1",
        line: 1.5,
        odds_a: 1.85,
        odds_b: 2.0,
        is_closing: true,
      }),
      buildParsedLineRow({
        event_id: 8402,
        sport_id: 4,
        market_id: 6,
        market_kind: "SPREAD",
        period_kind: "H1",
        line: -0.5,
        odds_a: 1.85,
        odds_b: 2.0,
        is_closing: true,
      }),
      // Post-v25 normalized NHL 2nd Period row stored directly as 2P
      buildParsedLineRow({
        event_id: 8402,
        sport_id: 4,
        market_id: 5,
        market_kind: "TOTAL",
        period_kind: "2P",
        line: 2.0,
        odds_a: 1.95,
        odds_b: 1.9,
        is_closing: true,
      }),
      // Tennis S1 set row stays S1 (neither Q1 nor 1P)
      buildParsedLineRow({
        event_id: 8403,
        sport_id: 8,
        market_id: 3,
        market_kind: "MONEYLINE",
        period_kind: "S1",
        line: null,
        odds_a: 1.7,
        odds_b: 2.2,
        is_closing: true,
      }),
    ];

    const idx = PpmR2CatalogReader.indexClosingLines(lineRows);
    expect(idx.byKey.has("8401:SPREAD:Q1")).toBe(true);
    expect(idx.byKey.has("8402:TOTAL:1P")).toBe(true);
    expect(idx.byKey.has("8402:SPREAD:REG")).toBe(true);
    expect(idx.byKey.has("8402:SPREAD:H1")).toBe(false);
    expect(idx.byKey.has("8402:TOTAL:2P")).toBe(true);
    expect(idx.byKey.has("8403:MONEYLINE:S1")).toBe(true);

    const wagers: LiveWager[] = [
      buildSynthWager([
        {
          sport: "Basketball",
          game: "Boston Celtics vs New York Knicks",
          period: "1st Quarter",
          market: "Spread",
          pick: "Boston Celtics -1.5 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "1",
        },
        {
          sport: "Hockey",
          game: "Florida Panthers vs Detroit Red Wings",
          period: "1st Period",
          market: "Total",
          pick: "Over 1.5 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "2",
        },
        {
          sport: "Hockey",
          game: "Florida Panthers vs Detroit Red Wings",
          period: "60 Min",
          market: "Spread",
          pick: "Florida Panthers -0.5 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "3",
        },
        {
          sport: "Hockey",
          game: "Florida Panthers vs Detroit Red Wings",
          period: "1st Half",
          market: "Spread",
          pick: "Florida Panthers -0.5 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "4",
        },
        {
          sport: "Hockey",
          game: "Florida Panthers vs Detroit Red Wings",
          period: "2nd Period",
          market: "Total",
          pick: "Over 2.0 -110",
          raw: "",
          compact: false,
          live: false,
          gameNumber: "5",
        },
      ]),
    ];

    const detailed = WagerClosingLineClv.evaluateWagersDetailed(
      wagers,
      fixtures,
      lineRows,
    );
    expect(detailed.entries[0]?.status).toBe("evaluated_exact");
    expect(detailed.entries[0]?.periodKind).toBe("Q1");
    expect(detailed.entries[1]?.status).toBe("evaluated_exact");
    expect(detailed.entries[1]?.periodKind).toBe("1P");
    expect(detailed.entries[2]?.status).toBe("evaluated_exact");
    expect(detailed.entries[2]?.periodKind).toBe("REG");
    // Bogus hockey "1st Half" leg must NOT accidentally join to 60-min regulation H1 row
    expect(detailed.entries[3]?.status).toBe("skipped_no_closing_line");
    expect(detailed.entries[4]?.status).toBe("evaluated_exact");
    expect(detailed.entries[4]?.periodKind).toBe("2P");
  });
});
