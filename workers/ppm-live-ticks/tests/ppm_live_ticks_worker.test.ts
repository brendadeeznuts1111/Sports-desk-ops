import { scheduleCollectors } from "../src/collector_watchdog.ts";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  computeReconnectBackoffMs,
  cronFreshness,
  parseCronStamp,
  defaultMonotonicClock,
  defaultWallClock,
  deskDateUtc,
  elapsedMsFromNs,
  lazyRandomHex,
  timingSafeBearerMatch,
} from "../src/clocks.ts";
import {
  flushLineTicksBatchToR2,
  flushTicksBatchToR2,
  normalizeStrongEtag,
  PPM_LINE_TICKS_MANIFEST_KEY,
  PPM_TICKS_MANIFEST_KEY,
  type PpmLineTickRecord,
  type PpmTickRecord,
  type PpmTicksTaxonomy,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectHeadLike,
  type R2PutOptionsLike,
} from "../src/r2_cas_flush.ts";
import {
  applyJsonPatchInPlace,
  decodeSpandoraFrame,
  EVENT_DATA_LOCK_RE,
  extractLeagueCatalog,
  extractLiveEventsFromEventData,
  extractMarketLinesFromCoefficients,
  extractScoreSnapshot,
  mapPpmMarketKind,
  PPM_DEFAULT_LINE_SET,
  PPM_MARKET_SHAPE_METRIC_NAMES,
  PpmPendingCatalogQueue,
  PpmTopicWagerTypeStore,
  parseBinaryAttachmentTopic,
  parsePpmWagerTypeCatalog,
  topicFlavorFromPpmTopic,
  type PpmMarketShapeCounters,
  type PpmMarketShapeLogEvent,
} from "../src/spandora_wire.ts";
import {
  ANALYZE_INTERVAL_MS,
  constantTimeBearerMatch,
  inspectSqliteReadOnly,
  shouldAnalyze,
} from "../src/sqlite_inspect.ts";

class InMemoryCasR2Bucket implements R2BucketLike {
  readonly objects = new Map<
    string,
    { body: string; etag: string; weak?: boolean }
  >();
  private seq = 0;
  public forceConflictOnce = false;

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    const entry = this.objects.get(key);
    if (!entry) return null;
    const etag = entry.weak ? `W/"${entry.etag}"` : `"${entry.etag}"`;
    return {
      etag: entry.etag,
      httpEtag: etag,
      async text() {
        return entry.body;
      },
    };
  }

  async put(
    key: string,
    value:
      string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null,
    options?: R2PutOptionsLike,
  ): Promise<R2ObjectHeadLike | null> {
    const existing = this.objects.get(key);
    if (options?.onlyIf?.etagDoesNotMatch === "*" && existing !== undefined) {
      return null;
    }
    if (options?.onlyIf?.etagMatches !== undefined) {
      if (this.forceConflictOnce && key === PPM_TICKS_MANIFEST_KEY) {
        this.forceConflictOnce = false;
        // Simulate concurrent writer advancing ETag before our put landed
        this.seq += 1;
        if (existing) existing.etag = `etag-${this.seq}`;
        return null;
      }
      if (!existing || existing.etag !== options.onlyIf.etagMatches) {
        return null;
      }
    }
    this.seq += 1;
    const nextEtag = `etag-${this.seq}`;
    const body = typeof value === "string" ? value : "";
    this.objects.set(key, { body, etag: nextEtag });
    return { etag: nextEtag, httpEtag: `"${nextEtag}"` };
  }
}

const TAXONOMY: PpmTicksTaxonomy = {
  office: "buckeye",
  supplier: "ganchrow",
  partnerId: 118,
  endpoint: "ppm-live-ticks",
  provenance: "live_api",
};

describe("ppm-live-ticks clocks, lazy entropy & constant-time auth", () => {
  test("separates monotonic ns durations from wall-clock ms timestamps and computes bounded backoff", () => {
    const t0 = defaultMonotonicClock.nowNs();
    const t1 = defaultMonotonicClock.nowNs();
    expect(t1 >= t0).toBe(true);
    expect(elapsedMsFromNs(t0, t0 + 12_500_000n)).toBe(12.5);
    expect(elapsedMsFromNs(t0 + 5n, t0)).toBe(0);

    const wallMs = defaultWallClock.nowMs();
    expect(wallMs).toBeGreaterThan(1_700_000_000_000);
    expect(deskDateUtc(1_795_624_000_000)).toBe("2026-11-25");

    // Lazy runtime entropy works cleanly without any top-level call
    expect(lazyRandomHex(8)).toMatch(/^[0-9a-f]{16}$/);
    expect(computeReconnectBackoffMs(0, 1_000, 30_000, () => 0)).toBe(1_000);
    expect(computeReconnectBackoffMs(10, 1_000, 30_000, () => 0.99)).toBe(
      30_000,
    );
  });

  test("timingSafeBearerMatch validates exact bearer tokens and rejects missing/mismatched tokens", async () => {
    expect(
      await timingSafeBearerMatch(
        "Bearer super-secret-token",
        "super-secret-token",
      ),
    ).toBe(true);
    expect(
      await timingSafeBearerMatch(
        "bearer super-secret-token",
        "super-secret-token",
      ),
    ).toBe(true);
    expect(
      await timingSafeBearerMatch("Bearer wrong", "super-secret-token"),
    ).toBe(false);
    expect(await timingSafeBearerMatch(null, "super-secret-token")).toBe(false);
    expect(
      await timingSafeBearerMatch("Bearer super-secret-token", undefined),
    ).toBe(false);
  });

  test("cronFreshness classifies watchdog stamps (negative: stale and never-run)", () => {
    const now = 1_800_000_000_000;
    // Never run: null stamp is unknown, not fresh — must not read as healthy.
    expect(cronFreshness(null, now)).toBe("never_run");
    // Fresh: within two 5-minute cron periods.
    expect(cronFreshness(now - 60_000, now)).toBe("fresh");
    expect(cronFreshness(now - 599_999, now)).toBe("fresh");
    // Stale: past two periods (strictly greater), under the dead threshold.
    expect(cronFreshness(now - 600_000, now)).toBe("fresh");
    expect(cronFreshness(now - 600_001, now)).toBe("stale");
    expect(cronFreshness(now - 1_799_999, now)).toBe("stale");
    // Dead: at/over 30 minutes without a watchdog run.
    expect(cronFreshness(now - 1_800_000, now)).toBe("dead");
    expect(cronFreshness(now - 7_200_000, now)).toBe("dead");
    // Future stamps (clock skew) are neither fresh nor dead.
    expect(cronFreshness(now + 60_000, now)).toBe("future");
  });

  test("parseCronStamp maps every fresh-DO row shape to a stamp or null", () => {
    // The DO stamp read, as a pure decision: no row, null row, garbage and
    // throwing sources all mean never_run — never a throw out of getStatus.
    expect(parseCronStamp(undefined)).toBeNull();
    expect(parseCronStamp(null)).toBeNull();
    expect(parseCronStamp({ v: "not-a-number" })).toBeNull();
    expect(parseCronStamp({ v: "" })).toBeNull();
    expect(parseCronStamp({ v: "1800000000000" })).toBe(1_800_000_000_000);
    expect(
      parseCronStamp(() => {
        throw new Error("driver exploded");
      }),
    ).toBeNull();
    // The real fresh-DO shape: the thunk itself performs the .one() read
    // (getStatus passes `() => sql.exec(...).one()`), so an empty-result
    // throw from inside the thunk must also map to null, not escape.
    expect(
      parseCronStamp(() => {
        const cursor = {
          one(): { v: string } {
            throw new Error("no rows");
          },
        };
        return cursor.one();
      }),
    ).toBeNull();
    // End-to-end shape: garbage stamp classifies never_run, not fresh.
    expect(
      cronFreshness(parseCronStamp({ v: "junk" }), 1_800_000_000_000),
    ).toBe("never_run");
  });

  for (const prior of [null, "current", "older", "read-error", "write-error"]) {
    test("watchdog runs both flavors with version stamp " + prior, async () => {
      const calls: string[] = [];
      const waits: Promise<void>[] = [];
      let generation = 0;
      scheduleCollectors(
        {
          CF_VERSION_METADATA: { id: "current" },
          OPS_STATE: {
            async get(key) {
              expect(key).toBe("ppm_code_version");
              if (prior === "read-error") throw new Error("offline");
              return prior;
            },
            async put(key, value) {
              calls.push(key + "=" + value);
              if (prior === "write-error") throw new Error("offline");
            },
          },
          PPM_TICKS_COLLECTOR: {
            getByName(name) {
              const instance = name + "-" + generation;
              return {
                async resetIsolate() {
                  calls.push("reset " + instance);
                  generation++;
                  throw new Error("aborted");
                },
                async noteCronRun() {
                  calls.push("stamp " + instance);
                },
                async ensureRunning(flavor) {
                  expect(name).toBe("partner-118-" + flavor);
                  expect(calls).toContain("stamp " + instance);
                  calls.push("start " + instance);
                  return { connected: true, subscribedEvents: 1 };
                },
                async analyzeIfStale() {
                  calls.push("maintain " + name);
                  return { analyzed: false, error: null, stat1Rows: null };
                },
              };
            },
          },
        },
        {
          waitUntil(task) {
            waits.push(task);
          },
        },
      );
      expect(waits).toHaveLength(2);
      await Promise.all(waits);
      const changed = prior === "older" || prior === "write-error";
      expect(calls.filter((c) => c.startsWith("reset"))).toEqual(
        changed ? ["reset partner-118-live-0"] : [],
      );
      expect(calls.includes("ppm_code_version=current")).toBe(
        changed || prior === null,
      );
      expect(calls.filter((c) => c.startsWith("start")).sort()).toEqual([
        "start partner-118-live-" + Number(changed),
        "start partner-118-prematch-0",
      ]);
      expect(calls.filter((c) => c.startsWith("maintain"))).toHaveLength(2);
    });
  }
  test("RPC errors stay visible without cancelling the other flavor", async () => {
    const waits: Promise<void>[] = [];
    const started: string[] = [];
    scheduleCollectors(
      {
        PPM_TICKS_COLLECTOR: {
          getByName() {
            return {
              async noteCronRun() {
                throw new Error("stamp");
              },
              async resetIsolate() {
                throw new Error("unexpected reset");
              },
              async analyzeIfStale() {
                throw new Error("maintenance");
              },
              async ensureRunning(flavor) {
                started.push(flavor);
                if (flavor === "prematch") throw new Error("private error");
                return { connected: true, subscribedEvents: 2 };
              },
            };
          },
        },
      },
      {
        waitUntil(task) {
          waits.push(task);
        },
      },
    );
    const results = await Promise.allSettled(waits);
    expect(started.sort()).toEqual(["live", "prematch"]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(results[1]).toMatchObject({
      reason: new Error("ERR_PPM_COLLECTOR_START_PREMATCH"),
    });
  });
});

describe("Web-standard DecompressionStream Spandora wire decoder", () => {
  test("decodes gzip snapshot objects and RFC-6902 patch arrays cleanly", async () => {
    expect(
      parseBinaryAttachmentTopic(
        '451-["live.main.U0VWU1NWUkJSMFU9.eventData",{}]',
      ),
    ).toBe("live.main.U0VWU1NWUkJSMFU9.eventData");

    const snapObj = {
      isDiff: false,
      ti: { h: "abc", t: 1_795_624_000_000 },
      payload: {
        s: {
          "5": {
            "170": {
              "3056": {
                "210157911": [
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  { ip: true, l: false, ht: false, s: 1 },
                ],
              },
            },
          },
        },
      },
    };
    const gzSnap = Bun.gzipSync(Buffer.from(JSON.stringify(snapObj)));
    const decodedSnap = await decodeSpandoraFrame(gzSnap);
    expect(decodedSnap.isDiff).toBe(false);
    expect(decodedSnap.payload).not.toBeNull();
    expect(decodedSnap.rawSha256).toMatch(/^[0-9a-f]{64}$/);

    const liveEvents = extractLiveEventsFromEventData(decodedSnap.payload!);
    expect(liveEvents).toEqual([
      {
        eventId: 210157911,
        sportId: 5,
        leagueId: 3056,
        inPlay: true,
        isBlocked: false,
        halfTime: false,
        stateCode: 1,
      },
    ]);

    // Real NHL prematch frame: /s/<sportId=4>/<countryId=213>/<leagueId=10>/<eventId=210142651>
    const nhlEvents = extractLiveEventsFromEventData({
      s: {
        "4": {
          "213": {
            "10": {
              "210142651": [
                ["Winnipeg Jets"],
                ["Boston Bruins"],
                1795651200,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                "league:10",
                true,
                { il: true, l: true, n: 5, s: 0 },
              ],
            },
          },
        },
      },
    });
    expect(nhlEvents).toEqual([
      {
        eventId: 210142651,
        sportId: 4,
        leagueId: 10,
        inPlay: false,
        isBlocked: true,
        halfTime: false,
        stateCode: 0,
      },
    ]);
    const lockMatch = EVENT_DATA_LOCK_RE.exec("/s/5/4/297/207803491/12/l");
    expect(Number(lockMatch?.[1])).toBe(5);
    expect(Number(lockMatch?.[3])).toBe(297);
    expect(Number(lockMatch?.[4])).toBe(207803491);

    const patchFrame = {
      isDiff: true,
      payload: [{ op: "replace", path: "/m/m/0", value: 2 }],
    };
    const gzPatch = Bun.gzipSync(Buffer.from(JSON.stringify(patchFrame)));
    const decodedPatch = await decodeSpandoraFrame(gzPatch);
    expect(decodedPatch.isDiff).toBe(true);
    expect(decodedPatch.patch).toHaveLength(1);

    const coeffDoc: Record<string, unknown> = {
      m: { m: [1, 1], gp: 2, t: 315, tu: 1_795_624_005_000 },
    };
    applyJsonPatchInPlace(coeffDoc, decodedPatch.patch!);
    expect(extractScoreSnapshot(coeffDoc)).toEqual({
      homeScore: 2,
      awayScore: 1,
      period: 2,
      clockSec: 315,
      updatedAtMs: 1_795_624_005_000,
    });

    // League catalog parsing from observed live.leagues / prematch.leagues shapes
    const leagues = extractLeagueCatalog({
      "1": { mo: false, n: "MLB Props" },
      "4": { mo: false, n: "NFL", in: "nfl" },
      "5": { in: "ncaa", mo: false },
      "7": { mo: false },
    });
    expect(leagues).toEqual([
      { leagueId: 1, name: "MLB Props", slug: null },
      { leagueId: 4, name: "NFL", slug: "nfl" },
      { leagueId: 5, name: null, slug: "ncaa" },
    ]);
  });
});

describe("R2 content-addressed NDJSON chunk + strong-ETag CAS manifest flush", () => {
  test("writes immutable chunks with If-None-Match: *, strips weak W/ ETags, and retries CAS conflict", async () => {
    expect(normalizeStrongEtag('W/"abc123"')).toBe("abc123");
    expect(normalizeStrongEtag('"def456"')).toBe("def456");

    const bucket = new InMemoryCasR2Bucket();
    const tick1: PpmTickRecord = {
      event_id: 210157911,
      ts_ms: 1_795_624_000_000,
      sport_id: 5,
      league_id: 170,
      home_score: 1,
      away_score: 0,
      period: 1,
      clock_sec: 120,
      is_blocked: 0,
      score_changed: 1,
      source_topic: "live.main.U0VWU1NWUkJSMFU9.eventCoefficients.210157911",
      raw_sha256: "a".repeat(64),
    };

    const res1 = await flushTicksBatchToR2(bucket, [tick1], TAXONOMY, {
      nowMs: () => 1_795_624_010_000,
    });
    expect(res1.flushedRows).toBe(1);
    expect(res1.chunkAlreadyExisted).toBe(false);
    expect(res1.generationU32).toBe(1);
    expect(res1.dataWindowMaxEpochMs).toBe(1_795_624_000_000);
    expect(res1.r2PublishedAtEpochMs).toBe(1_795_624_010_000);

    const tickChunkKey = [...bucket.objects.keys()].find((key) =>
      key.endsWith(".ndjson"),
    )!;
    const tickChunkRow = JSON.parse(
      bucket.objects.get(tickChunkKey)!.body.trim(),
    ) as Record<string, unknown>;
    expect(tickChunkRow.id).toBe("210157911:1795624000000");
    expect(tickChunkRow.is_blocked).toBe(false);
    expect(tickChunkRow.score_changed).toBe(true);

    // Mark stored manifest ETag as weak (`W/"..."`) and inject a single CAS conflict on next flush
    const stored = bucket.objects.get(PPM_TICKS_MANIFEST_KEY)!;
    stored.weak = true;
    bucket.forceConflictOnce = true;

    const res2 = await flushTicksBatchToR2(bucket, [tick1], TAXONOMY, {
      nowMs: () => 1_795_624_020_000,
    });
    expect(res2.chunkAlreadyExisted).toBe(true); // If-None-Match: * prevented chunk clobber!
    expect(res2.generationU32).toBe(2);
    expect(res2.r2PublishedAtEpochMs).toBe(1_795_624_020_000);
    expect(res2.dataWindowMaxEpochMs).toBe(1_795_624_000_000);
  });

  test("extractMarketLinesFromCoefficients parses spread/total/team-total/moneyline and flushes closing line ticks via CAS", async () => {
    const coeffDoc: Record<string, unknown> = {
      m: { m: [0, 0], gp: 0, t: 0, tu: 1_795_624_500_000 },
      c: {
        m: {
          "6": {
            r: -3.5,
            o: {
              "-3.0": [1.85, 1.00001], // placeholder filtered
              "-3.5": [1.88, 1.96],
            },
          },
          "5": {
            r: 47.5,
            o: { "47.5": [1.91, 1.91] },
          },
          "7": {
            r: 24.5,
            o: { "24.5": [1.86, 1.98] },
          },
          "1": {
            o: { "1": 1.68, "2": 2.24 },
          },
        },
        q1: {
          "6": {
            r: -0.5,
            o: { "-0.5": [1.75, 2.15] },
          },
        },
      },
    };

    const wagerTypes = parsePpmWagerTypeCatalog({
      "1": { n: "Money Line" },
      "5": { n: "Total" },
      "6": { n: "Spread" },
      "7": { n: "Team Total 1" },
      "8": { n: "Team Total 2" },
    });
    const extracted = extractMarketLinesFromCoefficients(coeffDoc, wagerTypes);
    expect(extracted.length).toBe(5);
    const fgSpread = extracted.find(
      (m) => m.marketKind === "SPREAD" && m.periodKind === "FG",
    );
    expect(fgSpread).toMatchObject({
      marketId: 6,
      line: -3.5,
      oddsA: 1.88,
      oddsB: 1.96,
      twoSided: true,
    });
    const q1Spread = extracted.find(
      (m) => m.marketKind === "SPREAD" && m.periodKind === "Q1",
    );
    expect(q1Spread).toMatchObject({ line: -0.5, oddsA: 1.75, oddsB: 2.15 });
    const fgMl = extracted.find((m) => m.marketKind === "MONEYLINE");
    expect(fgMl).toMatchObject({ oddsA: 1.68, oddsB: 2.24, twoSided: true });

    const bucket = new InMemoryCasR2Bucket();
    const closingTick: PpmLineTickRecord = {
      event_id: 210157911,
      ts_ms: 1_795_624_500_000,
      line_set: PPM_DEFAULT_LINE_SET,
      flavor: "prematch",
      sport_id: 4,
      league_id: 10,
      market_id: 6,
      market_kind: "SPREAD",
      period_kind: "FG",
      line: -3.5,
      odds_a: 1.88,
      odds_b: 1.96,
      is_closing: 1,
      source_topic: `prematch.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.210157911`,
      raw_sha256: "b".repeat(64),
    };
    const flushed = await flushLineTicksBatchToR2(
      bucket,
      [closingTick],
      TAXONOMY,
      { nowMs: () => 1_795_624_505_000 },
      {
        manifestKey: "manifests/ppm-prematch-lines/latest",
        chunkPrefix: "ppm-prematch-lines/chunks",
        sinkId: "ppm-prematch-lines",
      },
    );
    expect(flushed.flushedRows).toBe(1);
    expect(flushed.generationU32).toBe(1);
    expect(flushed.manifestKey).toBe("manifests/ppm-prematch-lines/latest");
    const lineChunkKey = [...bucket.objects.keys()].find((key) =>
      key.startsWith("ppm-prematch-lines/chunks/"),
    )!;
    const lineChunkRow = JSON.parse(
      bucket.objects.get(lineChunkKey)!.body.trim(),
    ) as Record<string, unknown>;
    expect(lineChunkRow.id).toBe("210157911:6:FG:1795624500000:1");
    expect(lineChunkRow.is_closing).toBe(true);
    expect(PPM_LINE_TICKS_MANIFEST_KEY).toBe("manifests/ppm-live-lines/latest");
  });

  test("extractMarketLinesFromCoefficients classifies derivative tackles totals by tp and excludes tp 30/74/99/194/196 controls", () => {
    const wagerTypes = parsePpmWagerTypeCatalog({
      "5": { n: "Total" },
      "32": { n: "Top 10 Finish", tp: 30 },
      "412": { n: "Winning Conference", tp: 196 },
      "500": { n: "Coach Of Year", tp: 194 },
      "1865": { n: "Total Solo Tackles", tp: 74 },
      "2373": { n: "Total Tackles", tp: 5 },
      "2377": { n: "Team1 Total Tackles", tp: 7 },
      "2378": { n: "Team2 Total Tackles", tp: 8 },
      "2799": { n: "To Make The Final", tp: 99 },
    });

    const doc: Record<string, unknown> = {
      c: {
        m: {
          "2373": {
            o: { "31.5": [1.833333, 1.833333], "32.5": [1.869565, 1.869565] },
            r: 31.5,
          },
          "2377": { o: { "18.5": [1.877193, 1.847458] }, r: 18.5 },
          "2378": { o: { "13.5": [1.78125, 1.980392] }, r: 13.5 },
          "32": { o: { "12.5": [1.85, 1.95] }, r: 12.5 },
          "412": { o: { "132": [1.666667, 1.00001] } },
          "500": { o: { "777": [3.5, 1.00001] } },
          "1865": { o: { "3277122": [1.416667, 1.00001] } },
          "2799": { o: { "101": [1.540541, 2.45] } },
        },
      },
    };

    const extracted = extractMarketLinesFromCoefficients(doc, wagerTypes);
    expect(extracted).toEqual([
      {
        marketId: 2373,
        marketKind: "TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: 31.5,
        oddsA: 1.833333,
        oddsB: 1.833333,
        twoSided: true,
      },
      {
        marketId: 2377,
        marketKind: "TEAM_TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: 18.5,
        oddsA: 1.877193,
        oddsB: 1.847458,
        twoSided: true,
      },
      {
        marketId: 2378,
        marketKind: "TEAM_TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: 13.5,
        oddsA: 1.78125,
        oddsB: 1.980392,
        twoSided: true,
      },
    ]);

    expect(mapPpmMarketKind(32, wagerTypes.get(32))).toBe("OTHER");
    expect(mapPpmMarketKind(1865, wagerTypes.get(1865))).toBe("OTHER");
    expect(mapPpmMarketKind(2799, wagerTypes.get(2799))).toBe("OTHER");
    expect(mapPpmMarketKind(412, wagerTypes.get(412))).toBe("OTHER");
    expect(mapPpmMarketKind(500, wagerTypes.get(500))).toBe("OTHER");

    // Root moneylines stay MONEYLINE while derivative tp ∈ {1,2,3} markets stay OTHER
    expect(mapPpmMarketKind(1, undefined)).toBe("MONEYLINE");
    expect(mapPpmMarketKind(2, { tp: 2 })).toBe("MONEYLINE");
    expect(mapPpmMarketKind(3, { tp: 3 })).toBe("MONEYLINE");
    expect(mapPpmMarketKind(207, { tp: 1 })).toBe("OTHER");
    expect(mapPpmMarketKind(593, { tp: 2 })).toBe("OTHER");
    expect(mapPpmMarketKind(2950, { tp: 3 })).toBe("OTHER");
    expect(mapPpmMarketKind(3, { tp: 30 })).toBe("OTHER");

    const derivativeMlCatalog = parsePpmWagerTypeCatalog({
      "207": { n: "Derivative ML Prop", tp: 1 },
    });
    expect(
      extractMarketLinesFromCoefficients(
        { c: { m: { "207": { o: { "1": 1.85, "2": 1.95 } } } } },
        derivativeMlCatalog,
      ),
    ).toEqual([]);

    // No marketId allowlist fallback for market 5 when catalog omits it (and missing tp logged)
    const missingLogs: PpmMarketShapeLogEvent[] = [];
    const emptyCatalog = extractMarketLinesFromCoefficients(
      { c: { m: { "5": { o: { "2.5": [1.91, 1.91] }, r: 2.5 } } } },
      new Map(),
      { onLog: (entry) => missingLogs.push(entry) },
    );
    expect(emptyCatalog).toEqual([]);
    expect(missingLogs).toHaveLength(1);
    expect(missingLogs[0]).toMatchObject({
      event: "ppm_market_tp_missing",
      count: 1,
      marketIds: [5],
    });
  });

  test("extractMarketLinesFromCoefficients and mapPpmMarketKind decode legacy and override O/U/Spread markets", () => {
    const wagerTypes = parsePpmWagerTypeCatalog({
      "10": { n: "Exact Total" },
      "33": { n: "To Qualify", tp: 30 },
      "71": { n: "Set Spread" },
      "72": { n: "Set Total" },
      "93": { n: "Total Touchdowns" },
      "97": { n: "Longest Field Goal", tp: 3 },
      "98": { n: "Longest Touchdown", tp: 3 },
      "101": { n: "Total Corners" },
      "103": { n: "Spread Corners" },
      "104": { n: "Total Kills" },
      "108": { n: "Spread Kills" },
      "111": { n: "Yellow Cards Spread" },
      "152": { n: "Total Cards" },
      "173": { n: "T1 Total Touchdowns" },
      "174": { n: "T2 Total Touchdowns" },
      "2204": { n: "Total Hits Runs And Rbis", tp: 121 },
      "2819": { n: "Stolen Bases Team Total 1", tp: 109 },
      "2820": { n: "Stolen Bases Team Total 2", tp: 110 },
    });

    expect(mapPpmMarketKind(10, wagerTypes.get(10))).toBe("OTHER");
    expect(mapPpmMarketKind(33, wagerTypes.get(33))).toBe("OTHER");
    expect(mapPpmMarketKind(71, wagerTypes.get(71))).toBe("SPREAD");
    expect(mapPpmMarketKind(103, wagerTypes.get(103))).toBe("SPREAD");
    expect(mapPpmMarketKind(108, wagerTypes.get(108))).toBe("SPREAD");
    expect(mapPpmMarketKind(111, wagerTypes.get(111))).toBe("SPREAD");
    expect(mapPpmMarketKind(72, wagerTypes.get(72))).toBe("TOTAL");
    expect(mapPpmMarketKind(93, wagerTypes.get(93))).toBe("TOTAL");
    expect(mapPpmMarketKind(97, wagerTypes.get(97))).toBe("TOTAL");
    expect(mapPpmMarketKind(98, wagerTypes.get(98))).toBe("TOTAL");
    expect(mapPpmMarketKind(101, wagerTypes.get(101))).toBe("TOTAL");
    expect(mapPpmMarketKind(104, wagerTypes.get(104))).toBe("TOTAL");
    expect(mapPpmMarketKind(152, wagerTypes.get(152))).toBe("TOTAL");
    expect(mapPpmMarketKind(2204, wagerTypes.get(2204))).toBe("TOTAL");
    expect(mapPpmMarketKind(173, wagerTypes.get(173))).toBe("TEAM_TOTAL");
    expect(mapPpmMarketKind(174, wagerTypes.get(174))).toBe("TEAM_TOTAL");
    expect(mapPpmMarketKind(2819, wagerTypes.get(2819))).toBe("TEAM_TOTAL");
    expect(mapPpmMarketKind(2820, wagerTypes.get(2820))).toBe("TEAM_TOTAL");

    const logs: PpmMarketShapeLogEvent[] = [];
    let counters: PpmMarketShapeCounters | null = null;
    const lines = extractMarketLinesFromCoefficients(
      {
        c: {
          m: {
            "10": { o: { "4": [3.48, 1.269542] } },
            "71": { o: { "-1.5": [1.621118, 2.29] } },
            "97": { o: { "49.5": [1.884956, 1.884956] } },
            "101": { o: { "8.5": [1.85, 1.95] }, r: 8.5 },
            "103": { o: { "-0.5": [1.833333, 1.877193] }, r: -0.5 },
            "173": { o: { "0.5": [1.699301, 2.07] } },
            "2204": { o: { "24.5": [1.85, 1.95] } },
            "2820": { o: { "0.5": [1.75, 2.05] } },
          },
        },
      },
      wagerTypes,
      {
        onLog: (entry) => logs.push(entry),
        onMetrics: (snapshot) => {
          counters = snapshot;
        },
      },
    );
    expect(logs).toEqual([]);
    expect(counters).not.toBeNull();
    expect(counters!).toEqual({
      [PPM_MARKET_SHAPE_METRIC_NAMES.lineKeyed]: 7,
      [PPM_MARKET_SHAPE_METRIC_NAMES.other]: 1,
      [PPM_MARKET_SHAPE_METRIC_NAMES.tpMissing]: 0,
    });

    // Edge consistency across overrides/malformed/reassignments:
    const edgeCatalog = parsePpmWagerTypeCatalog({
      "5": { n: "Broken Total", tp: null },
      "6": { n: "Reassigned Spread-to-Total", tp: 5 },
      "33": { n: "To Qualify", tp: 5 },
    });
    expect(mapPpmMarketKind(5, edgeCatalog.get(5))).toBe("OTHER");
    expect(mapPpmMarketKind(6, edgeCatalog.get(6))).toBe("TOTAL");
    expect(mapPpmMarketKind(33, edgeCatalog.get(33))).toBe("OTHER");
    const edgeLogs: PpmMarketShapeLogEvent[] = [];
    const edgeLines = extractMarketLinesFromCoefficients(
      {
        c: {
          m: {
            "5": { o: { "2.5": [1.85, 1.95] }, r: 2.5 },
            "6": { o: { "2.5": [1.88, 1.92] }, r: 2.5 },
            "33": { o: { "2.5": [1.85, 1.95] }, r: 2.5 },
          },
        },
      },
      edgeCatalog,
      { onLog: (entry) => edgeLogs.push(entry) },
    );
    expect(edgeLines.map((l) => [l.marketId, l.marketKind])).toEqual([
      [6, "TOTAL"],
    ]);
    expect(edgeLogs).toHaveLength(1);
    expect(edgeLogs[0]?.marketIds).toEqual([5]);

    expect(lines).toEqual([
      {
        marketId: 71,
        marketKind: "SPREAD",
        periodKey: "m",
        periodKind: "FG",
        line: -1.5,
        oddsA: 1.621118,
        oddsB: 2.29,
        twoSided: true,
      },
      {
        marketId: 97,
        marketKind: "TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: 49.5,
        oddsA: 1.884956,
        oddsB: 1.884956,
        twoSided: true,
      },
      {
        marketId: 101,
        marketKind: "TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: 8.5,
        oddsA: 1.85,
        oddsB: 1.95,
        twoSided: true,
      },
      {
        marketId: 103,
        marketKind: "SPREAD",
        periodKey: "m",
        periodKind: "FG",
        line: -0.5,
        oddsA: 1.833333,
        oddsB: 1.877193,
        twoSided: true,
      },
      {
        marketId: 173,
        marketKind: "TEAM_TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: 0.5,
        oddsA: 1.699301,
        oddsB: 2.07,
        twoSided: true,
      },
      {
        marketId: 2204,
        marketKind: "TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: 24.5,
        oddsA: 1.85,
        oddsB: 1.95,
        twoSided: true,
      },
      {
        marketId: 2820,
        marketKind: "TEAM_TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: 0.5,
        oddsA: 1.75,
        oddsB: 2.05,
        twoSided: true,
      },
    ]);
  });

  test("extractMarketLinesFromCoefficients enforces Phase 3 invariants, per-topic tp resolution, and observability counters", () => {
    const wagerTypes = parsePpmWagerTypeCatalog({
      "5": { n: "Overridden Total", tp: 30 },
      "2373": { n: "Total Tackles", tp: 5 },
      "2377": { n: "Team1 Total Tackles", tp: 7 },
      "2378": { n: "Team2 Total Tackles", tp: 8 },
    });

    const logs: PpmMarketShapeLogEvent[] = [];
    let metrics: PpmMarketShapeCounters | null = null;
    const lines = extractMarketLinesFromCoefficients(
      {
        c: {
          m: {
            // Behavior change: marketId 5 with tp 30 -> OTHER (excluded)
            "5": { o: { "2.5": [1.91, 1.91] }, r: 2.5 },
            // Absent/empty node for tp 5 -> classified line-keyed (TOTAL), not OTHER
            "2373": null,
            // Missing r with populated o -> extracts two-sided line cleanly
            "2377": { o: { "18.5": [1.877193, 1.847458] } },
            // Both sides 1.00001 placeholder -> classified line-keyed (TEAM_TOTAL), not OTHER
            "2378": { o: { "13.5": [1.00001, 1.00001] }, r: 13.5 },
            // Two missing-tp entries -> logged once for snapshot, counted twice
            "9901": { o: { "1": 1.95 } },
            "9902": { o: { "1": 2.05 } },
          },
        },
      },
      wagerTypes,
      {
        onLog: (entry) => logs.push(entry),
        onMetrics: (counters) => {
          metrics = counters;
        },
      },
    );

    expect(lines).toEqual([
      {
        marketId: 2373,
        marketKind: "TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: null,
        oddsA: null,
        oddsB: null,
        twoSided: false,
      },
      {
        marketId: 2377,
        marketKind: "TEAM_TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: 18.5,
        oddsA: 1.877193,
        oddsB: 1.847458,
        twoSided: true,
      },
      {
        marketId: 2378,
        marketKind: "TEAM_TOTAL",
        periodKey: "m",
        periodKind: "FG",
        line: 13.5,
        oddsA: null,
        oddsB: null,
        twoSided: false,
      },
    ]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: "ppm_market_tp_missing",
      count: 2,
      marketIds: [9901, 9902],
    });
    expect(metrics).not.toBeNull();
    expect(metrics!).toEqual({
      [PPM_MARKET_SHAPE_METRIC_NAMES.lineKeyed]: 3,
      [PPM_MARKET_SHAPE_METRIC_NAMES.other]: 3,
      [PPM_MARKET_SHAPE_METRIC_NAMES.tpMissing]: 2,
    });

    // Per-topic prematch vs live resolution:
    //  - Legacy market 240 (Total Tie Breaks) still logs topic tp divergence in
    //    PpmTopicWagerTypeStore, and resolvePpmMarketCodec rescues live 240 to TOTAL
    //    because 240 is hardcoded as figureTotal in Ganchrow's marketsService.
    //  - Dynamic market 9950 (>287) resolves strictly per topic (TOTAL vs []).
    const store = new PpmTopicWagerTypeStore();
    const divLogs: PpmMarketShapeLogEvent[] = [];
    store.updateTopic(
      "prematch",
      parsePpmWagerTypeCatalog({
        "240": { n: "Total Tie Breaks", tp: 5, mcId: 2 },
        "9950": { n: "Dynamic Stat Total", tp: 5, mcId: 3 },
      }),
      (e) => divLogs.push(e),
    );
    store.updateTopic(
      "live",
      parsePpmWagerTypeCatalog({
        "240": { n: "Total Tie Breaks" },
        "9950": { n: "Dynamic Stat Total" },
      }),
      (e) => divLogs.push(e),
    );
    const sampleDoc = {
      c: {
        m: {
          "240": { o: { "0.5": [2.2, 1.65] }, r: 0.5 },
          "9950": { o: { "12.5": [1.85, 1.95] }, r: 12.5 },
        },
      },
    };
    const pmLines = extractMarketLinesFromCoefficients(
      sampleDoc,
      store.catalogForTopic(
        "prematch.main.U0VWU1NWUkJSMFU9.eventCoefficients.1",
      ),
    );
    const lvLines = extractMarketLinesFromCoefficients(
      sampleDoc,
      store.catalogForTopic("live.main.U0VWU1NWUkJSMFU9.eventCoefficients.1"),
    );
    expect(pmLines.map((l) => [l.marketId, l.marketKind])).toEqual([
      [240, "TOTAL"],
      [9950, "TOTAL"],
    ]);
    expect(lvLines.map((l) => [l.marketId, l.marketKind])).toEqual([
      [240, "TOTAL"],
    ]);
    expect(divLogs).toHaveLength(2);
    expect(divLogs[0]?.marketId).toBe(240);
    expect(divLogs[1]?.marketId).toBe(9950);
  });

  test("extractMarketLinesFromCoefficients reproduces offline against event 210767261 (Leeds vs Liverpool) probe fixture", () => {
    const raw = readFileSync(
      join(
        import.meta.dir,
        "..",
        "..",
        "..",
        "tests",
        "fixtures",
        "ppm",
        "event-210767261.probe.json",
      ),
      "utf8",
    );
    const fixture = JSON.parse(raw) as {
      readonly wagerTypes: Record<string, unknown>;
      readonly eventCoefficients: Record<string, unknown>;
    };
    const catalog = parsePpmWagerTypeCatalog(fixture.wagerTypes);
    const silentLogs: PpmMarketShapeLogEvent[] = [];
    const lines = extractMarketLinesFromCoefficients(
      fixture.eventCoefficients,
      catalog,
      { onLog: (e) => silentLogs.push(e) },
    );
    // Uncataloged base Market 1 (1x2 moneyline, hardcoded figureLess) must not emit per-frame missing-tp noise
    expect(silentLogs).toHaveLength(0);

    const byId = new Map(lines.map((entry) => [entry.marketId, entry]));
    expect(byId.get(1)).toMatchObject({
      marketId: 1,
      marketKind: "MONEYLINE",
      oddsA: 3.71,
      oddsB: 1.909091,
    });
    expect(byId.get(5)).toMatchObject({
      marketId: 5,
      marketKind: "TOTAL",
      line: 2.5,
      oddsA: 1.75188,
      oddsB: 2.13,
      twoSided: true,
    });
    expect(byId.get(6)).toMatchObject({
      marketId: 6,
      marketKind: "SPREAD",
      twoSided: true,
    });
    expect(byId.get(7)?.marketKind).toBe("TEAM_TOTAL");
    expect(byId.get(8)?.marketKind).toBe("TEAM_TOTAL");
    expect(byId.get(975)).toMatchObject({
      marketId: 975,
      marketKind: "SPREAD",
      line: -0.5,
      oddsA: 1.943396,
      oddsB: 1.847458,
      twoSided: true,
    });
    expect(byId.get(2373)).toMatchObject({
      marketId: 2373,
      marketKind: "TOTAL",
      line: 31.5,
      oddsA: 1.833333,
      oddsB: 1.833333,
      twoSided: true,
    });
    expect(byId.get(2377)).toMatchObject({
      marketId: 2377,
      marketKind: "TEAM_TOTAL",
      line: 18.5,
      oddsA: 1.877193,
      oddsB: 1.847458,
      twoSided: true,
    });
    expect(byId.get(2378)).toMatchObject({
      marketId: 2378,
      marketKind: "TEAM_TOTAL",
      line: 13.5,
      oddsA: 1.78125,
      oddsB: 1.980392,
      twoSided: true,
    });
    // Outcome/prop markets stay outside line extraction
    expect(byId.has(307)).toBe(false);
    expect(byId.has(1865)).toBe(false);
  });

  test("collector_do.ts subscribes to wagerTypes catalogs and threads per-topic catalog into line extraction", () => {
    const src = readFileSync(
      join(import.meta.dir, "..", "src", "collector_do.ts"),
      "utf8",
    );
    expect(src).toContain('"live.wagerTypes"');
    expect(src).toContain('"prematch.wagerTypes"');
    expect(src).toContain("this.wagerTypeStore.updateTopic(");
    expect(src).toContain("this.wagerTypeStore.catalogForTopic(topic)");
    expect(src).toContain("topicFlavorFromPpmTopic(topic)");
    expect(src).toContain("this.pendingLineExtractions.enqueue(");
    expect(src).toContain("this.pendingLineExtractions.drain(");
    expect(src).toContain("extractMarketLinesFromCoefficients(doc, wagerTypes");
  });

  test("PpmPendingCatalogQueue buffers cold-start snapshots across patches and preserves closing updates under saturation", () => {
    const store = new PpmTopicWagerTypeStore();
    const queue = new PpmPendingCatalogQueue<{
      readonly doc: Record<string, unknown>;
      readonly tsMs: number;
      readonly topic: string;
      readonly isClosing: boolean;
    }>(10);

    const topic = "live.main.U0VWU1NWUkJSMFU9.eventCoefficients.210767261";
    const flavor = topicFlavorFromPpmTopic(topic)!;
    expect(flavor).toBe("live");
    expect(store.sizeFor(flavor)).toBe(0);

    const liveDoc: Record<string, unknown> = {
      c: {
        m: {
          "5": { o: { "2.5": [1.85, 1.95] }, r: 2.5 },
          "2373": { o: { "31.5": [1.833333, 1.833333] }, r: 31.5 },
        },
      },
    };
    queue.enqueue(flavor, {
      doc: structuredClone(liveDoc),
      tsMs: 1_000,
      topic,
      isClosing: false,
    });

    // Mutate original doc in place (simulating subsequent delta before catalog arrives)
    applyJsonPatchInPlace(liveDoc, [
      { op: "replace", path: "/c/m/5/r", value: 2.75 },
      { op: "add", path: "/c/m/5/o/2.75", value: [1.91, 1.91] },
    ]);
    queue.enqueue(flavor, {
      doc: structuredClone(liveDoc),
      tsMs: 1_001,
      topic,
      isClosing: false,
    });
    queue.enqueue(flavor, {
      doc: structuredClone(liveDoc),
      tsMs: 1_002,
      topic,
      isClosing: true,
    });
    expect(queue.sizeFor(flavor)).toBe(3);

    store.updateTopic(
      flavor,
      parsePpmWagerTypeCatalog({
        "5": { n: "Total", mcId: 1 },
        "2373": { n: "Total Tackles", tp: 5, mcId: 3 },
      }),
    );

    const missingLogs: PpmMarketShapeLogEvent[] = [];
    const replayed = queue.drain(flavor);
    expect(queue.sizeFor(flavor)).toBe(0);
    expect(replayed.map((item) => [item.tsMs, item.isClosing])).toEqual([
      [1_000, false],
      [1_001, false],
      [1_002, true],
    ]);

    const extracted = replayed.map((item) =>
      extractMarketLinesFromCoefficients(
        item.doc,
        store.catalogForTopic(item.topic),
        { onLog: (entry) => missingLogs.push(entry) },
      ),
    );
    expect(missingLogs).toEqual([]);
    expect(extracted[0]?.find((m) => m.marketId === 5)?.line).toBe(2.5);
    expect(extracted[1]?.find((m) => m.marketId === 5)?.line).toBe(2.75);
    expect(extracted[2]?.find((m) => m.marketId === 5)?.line).toBe(2.75);
    expect(extracted[0]?.find((m) => m.marketId === 2373)?.marketKind).toBe(
      "TOTAL",
    );

    // Queue saturation preserves closing snapshots over older non-closing ticks
    const small = new PpmPendingCatalogQueue<{
      readonly id: number;
      readonly isClosing: boolean;
      readonly dedupeKey?: string;
    }>(2);
    small.enqueue("prematch", { id: 1, isClosing: false });
    small.enqueue("prematch", { id: 2, isClosing: true });
    small.enqueue("prematch", { id: 3, isClosing: false });
    expect(small.sizeFor("prematch")).toBe(2);
    expect(small.drain("prematch").map((x) => x.id)).toEqual([2, 3]);

    // When completely full of closing snapshots, incoming non-closing items must NOT evict any closing snapshot
    small.enqueue("prematch", { id: 10, isClosing: true });
    small.enqueue("prematch", { id: 11, isClosing: true });
    small.enqueue("prematch", { id: 12, isClosing: false });
    expect(small.sizeFor("prematch")).toBe(2);
    expect(small.drain("prematch").map((x) => x.id)).toEqual([10, 11]);

    // dedupeKey replaces in-place without growing queue length, and clearNonClosing preserves closing items
    small.enqueue("live", { id: 20, isClosing: false, dedupeKey: "100:0" });
    small.enqueue("live", { id: 21, isClosing: true, dedupeKey: "100:1" });
    small.enqueue("live", { id: 22, isClosing: false, dedupeKey: "100:0" });
    expect(small.sizeFor("live")).toBe(2);
    small.clearNonClosing("live");
    expect(small.sizeFor("live")).toBe(1);
    expect(small.drain("live").map((x) => x.id)).toEqual([21]);

    // NaN / non-positive maxPerFlavor falls back cleanly to default 500 cap
    const fallbackQueue = new PpmPendingCatalogQueue<{
      readonly id: number;
      readonly isClosing: boolean;
    }>(Number.NaN);
    for (let i = 0; i < 505; i += 1) {
      fallbackQueue.enqueue("live", { id: i, isClosing: false });
    }
    expect(fallbackQueue.sizeFor("live")).toBe(500);
  });
});

describe("read-only sqlite_inspect helper", () => {
  function fakeSql(
    handler: (query: string) => Record<string, SqlStorageValue>[],
  ): SqlStorage {
    return {
      exec(query: string) {
        return { toArray: () => handler(query) };
      },
    } as unknown as SqlStorage;
  }

  test("schema and stat1 modes serve fixed queries only", () => {
    const schemaSql = fakeSql((q) =>
      q.includes("sqlite_master")
        ? [
            {
              type: "table",
              name: "ppm_live_ticks",
              tbl_name: "ppm_live_ticks",
              sql: "CREATE TABLE ...",
            },
          ]
        : [],
    );
    expect(inspectSqliteReadOnly(schemaSql, "schema")).toMatchObject({
      mode: "schema",
      objects: [{ name: "ppm_live_ticks" }],
    });

    const stat1Sql = fakeSql((q) => {
      if (q.includes("name = 'sqlite_stat1'")) return [{ "1": 1 }];
      if (q.includes("FROM sqlite_stat1"))
        return [{ tbl: "ppm_live_ticks", idx: "idx_x", stat: "100 10 1" }];
      return [];
    });
    expect(inspectSqliteReadOnly(stat1Sql, "stat1")).toEqual({
      mode: "stat1",
      stat1Present: true,
      rows: [{ tbl: "ppm_live_ticks", idx: "idx_x", stat: "100 10 1" }],
    });

    const noStat1Sql = fakeSql(() => []);
    expect(inspectSqliteReadOnly(noStat1Sql, "stat1")).toEqual({
      mode: "stat1",
      stat1Present: false,
      rows: [],
    });
  });

  test("explain rejects non-SELECT, writes, multi-statements and bad params before exec", () => {
    let execCalls = 0;
    const sql = fakeSql(() => {
      execCalls += 1;
      return [];
    });
    for (const bad of [
      "",
      "DELETE FROM ppm_live_ticks",
      "SELECT 1; SELECT 2",
      "INSERT INTO t VALUES (1)",
      "WITH x AS (SELECT 1) DELETE FROM t",
      "SELECT create FROM t",
      `SELECT ${"1".repeat(5000)}`,
    ]) {
      expect(() => inspectSqliteReadOnly(sql, "explain", bad)).toThrow(
        /ERR_SQL_/,
      );
    }
    expect(() =>
      inspectSqliteReadOnly(sql, "explain", "SELECT ?", [{ evil: true }]),
    ).toThrow("ERR_SQL_INVALID_PARAMS");
    expect(execCalls).toBe(0);
  });

  test("explain detects SCAN without covering index and passes params through", () => {
    const seen: string[] = [];
    const scanSql = fakeSql((q) => {
      seen.push(q);
      return [{ id: 0, parent: 0, detail: "SCAN ppm_live_ticks" }];
    });
    const scanResult = inspectSqliteReadOnly(
      scanSql,
      "explain",
      "SELECT * FROM ppm_live_ticks WHERE event_id = ?;",
      [42],
    );
    expect(seen[0]).toBe(
      "EXPLAIN QUERY PLAN SELECT * FROM ppm_live_ticks WHERE event_id = ?",
    );
    expect(scanResult).toMatchObject({ mode: "explain", hasFullScan: true });

    const coveringSql = fakeSql(() => [
      { detail: "SCAN ppm_live_ticks USING COVERING INDEX idx_x" },
    ]);
    expect(
      inspectSqliteReadOnly(
        coveringSql,
        "explain",
        "SELECT event_id FROM ppm_live_ticks",
      ),
    ).toMatchObject({ hasFullScan: false });

    const searchSql = fakeSql(() => [
      { detail: "SEARCH ppm_live_ticks USING INDEX idx_x (event_id=?)" },
    ]);
    expect(
      inspectSqliteReadOnly(
        searchSql,
        "explain",
        "SELECT * FROM ppm_live_ticks WHERE event_id = 1",
      ),
    ).toMatchObject({ hasFullScan: false });
  });

  test("ANALYZE is not an inspect mode: the read-only route can never trigger it", () => {
    const sql = fakeSql(() => []);
    expect(() =>
      inspectSqliteReadOnly(sql, "analyze" as never, undefined),
    ).toThrow("ERR_SQL_INVALID_MODE");
  });

  test("shouldAnalyze gates to once per 24h via persisted timestamp", () => {
    const now = 1_800_000_000_000;
    expect(ANALYZE_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
    expect(shouldAnalyze(null, now)).toBe(true);
    expect(shouldAnalyze(Number.NaN, now)).toBe(true);
    expect(shouldAnalyze(now - 1000, now)).toBe(false);
    expect(shouldAnalyze(now - ANALYZE_INTERVAL_MS + 1, now)).toBe(false);
    expect(shouldAnalyze(now - ANALYZE_INTERVAL_MS, now)).toBe(true);
    expect(shouldAnalyze(now - ANALYZE_INTERVAL_MS - 1, now)).toBe(true);
    // Custom interval override still honored.
    expect(shouldAnalyze(now - 500, now, 1000)).toBe(false);
    expect(shouldAnalyze(now - 1500, now, 1000)).toBe(true);
  });

  test("constantTimeBearerMatch is exact and fail-closed", () => {
    expect(constantTimeBearerMatch("Bearer s3cret", "s3cret")).toBe(true);
    expect(constantTimeBearerMatch("Bearer s3creX", "s3cret")).toBe(false);
    expect(constantTimeBearerMatch("Bearer s3cret", "s3cret-longer")).toBe(
      false,
    );
    expect(constantTimeBearerMatch("bearer s3cret", "s3cret")).toBe(false);
    expect(constantTimeBearerMatch(null, "s3cret")).toBe(false);
    expect(constantTimeBearerMatch("Bearer s3cret", undefined)).toBe(false);
  });
});

describe("wrangler.jsonc production guardrails", () => {
  test("enforces compatibility_date, SQLite DO migration, full observability, custom domain, and zero workers.dev", () => {
    const raw = readFileSync(
      join(import.meta.dir, "..", "wrangler.jsonc"),
      "utf8",
    );
    const cfg = Bun.JSONC.parse(raw) as Record<string, unknown>;
    expect(cfg.name).toBe("ppm-live-ticks");
    expect(cfg.compatibility_date).toBe("2026-11-25");
    expect(cfg.workers_dev).toBe(false);
    expect(cfg.preview_urls).toBe(false);
    expect(cfg.routes).toEqual([
      { pattern: "ticks.bookdeskops.com", custom_domain: true },
    ]);

    const obs = cfg.observability as Record<string, unknown>;
    expect(obs.enabled).toBe(true);
    expect((obs.logs as Record<string, unknown>).enabled).toBe(true);
    expect((obs.traces as Record<string, unknown>).enabled).toBe(true);

    const migrations = cfg.migrations as Array<Record<string, unknown>>;
    expect(migrations[0]?.new_sqlite_classes).toEqual([
      "PpmLiveTicksCollectorDO",
    ]);
  });

  test("Bun.Transpiler.scan enforces Worker module boundaries, zero Bun/dotenv imports, and DO export parity", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const srcDir = join(import.meta.dir, "..", "src");
    const tsFiles = readdirSync(srcDir)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"))
      .sort();
    expect(tsFiles).toEqual([
      "clocks.ts",
      "collector_do.ts",
      "collector_watchdog.ts",
      "index.ts",
      "r2_cas_flush.ts",
      "spandora_wire.ts",
      "sqlite_inspect.ts",
    ]);

    const forbiddenSpecifiers = [
      /^bun(?::|$)/,
      /^dotenv(?:\/|$)/,
      /^node:fs(?:\/|$)/,
      /^node:child_process(?:\/|$)/,
    ];

    for (const file of tsFiles) {
      const code = readFileSync(join(srcDir, file), "utf8");
      const { imports, exports } = transpiler.scan(code);

      for (const imp of imports) {
        // Reject CJS require() or dynamic import() escapes in the Worker bundle graph
        expect(imp.kind).toBe("import-statement");
        for (const pattern of forbiddenSpecifiers) {
          expect(pattern.test(imp.path)).toBe(false);
        }
        // Only collector_do.ts may import cloudflare:workers; pure modules stay portable
        if (imp.path === "cloudflare:workers") {
          expect(file).toBe("collector_do.ts");
        }
      }

      // Entrypoint must export both default Worker handler and the Wrangler DO class
      if (file === "index.ts") {
        expect(exports).toContain("default");
        expect(exports).toContain("PpmLiveTicksCollectorDO");
      }
    }
  });
});
