import {
  scheduleCollectors,
  versionStampKeyForFlavor,
} from "../src/collector_watchdog.ts";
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
  flushCatalogSnapshotToR2,
  flushLineTicksBatchToR2,
  flushTicksBatchToR2,
  normalizeStrongEtag,
  PPM_CATALOG_MANIFEST_KEY,
  PPM_CATALOG_PREMATCH_MANIFEST_KEY,
  PPM_LINE_TICKS_MANIFEST_KEY,
  PPM_TICKS_MANIFEST_KEY,
  type PpmCatalogManifest,
  type PpmCatalogSnapshot,
  type PpmLineTickRecord,
  type PpmTickRecord,
  type PpmTicksManifest,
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
  extractMarketCatalogFromWagerTypes,
  extractMarketLinesFromCoefficients,
  extractScoreSnapshot,
  extractSportCatalog,
  inspectCoefficientsPatch,
  mapPpmMarketKind,
  mapPpmPeriodKind,
  PPM_DEFAULT_LINE_SET,
  PPM_FRAME_TS_MAX_SKEW_MS,
  PPM_MARKET_SHAPE_METRIC_NAMES,
  PpmPendingCatalogQueue,
  PpmTopicWagerTypeStore,
  parseBinaryAttachmentTopic,
  parsePpmWagerTypeCatalog,
  resolvePpmFrameTsMs,
  resolvePpmScoreTickTsMs,
  selectTargetSubscriptionEvents,
  sha256Hex,
  topicFlavorFromPpmTopic,
  type LiveEventMeta,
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
  public concurrentBodyOverride: string | null = null;

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    const entry = this.objects.get(key);
    if (!entry) return null;
    const etag = entry.weak ? `W/"${entry.etag}"` : `"${entry.etag}"`;
    let bodyRead = false;
    return {
      etag: entry.etag,
      httpEtag: etag,
      async text() {
        if (bodyRead) {
          throw new Error("Body already used");
        }
        bodyRead = true;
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
      if (options.onlyIf.etagMatches === "*") {
        return null;
      }
      if (this.forceConflictOnce && key.startsWith("manifests/")) {
        this.forceConflictOnce = false;
        // Simulate concurrent writer advancing ETag before our put landed
        this.seq += 1;
        if (existing) {
          existing.etag = `etag-${this.seq}`;
          if (this.concurrentBodyOverride !== null) {
            existing.body = this.concurrentBodyOverride;
            this.concurrentBodyOverride = null;
          }
        }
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
      const generation: Record<string, number> = {
        "partner-118-live": 0,
        "partner-118-prematch": 0,
      };
      scheduleCollectors(
        {
          CF_VERSION_METADATA: { id: "current" },
          OPS_STATE: {
            async get(key) {
              expect([
                versionStampKeyForFlavor("live"),
                versionStampKeyForFlavor("prematch"),
              ]).toContain(key);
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
              const instance = name + "-" + String(generation[name] ?? 0);
              return {
                async resetIsolate() {
                  calls.push("reset " + instance);
                  generation[name] = (generation[name] ?? 0) + 1;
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
      expect(calls.filter((c) => c.startsWith("reset")).sort()).toEqual(
        changed
          ? ["reset partner-118-live-0", "reset partner-118-prematch-0"]
          : [],
      );
      expect(calls.includes("ppm_code_version=current")).toBe(
        changed || prior === null,
      );
      expect(calls.includes("ppm_code_version:prematch=current")).toBe(
        changed || prior === null,
      );
      expect(calls.filter((c) => c.startsWith("start")).sort()).toEqual([
        "start partner-118-live-" + Number(changed),
        "start partner-118-prematch-" + Number(changed),
      ]);
      expect(calls.filter((c) => c.startsWith("maintain"))).toHaveLength(2);
    });
  }

  test("watchdog recycles prematch on upgrade migration and isolates KV failures", async () => {
    const runScenario = async (opts: {
      liveValue: string | null | Error;
      prematchValue: string | null | Error;
      deployId: string;
    }) => {
      const calls: string[] = [];
      const gets: Record<string, number> = {};
      const waits: Promise<void>[] = [];
      const generation: Record<string, number> = {
        "partner-118-live": 0,
        "partner-118-prematch": 0,
      };
      scheduleCollectors(
        {
          CF_VERSION_METADATA: { id: opts.deployId },
          OPS_STATE: {
            async get(key) {
              gets[key] = (gets[key] ?? 0) + 1;
              if (key === versionStampKeyForFlavor("live")) {
                if (opts.liveValue instanceof Error) throw opts.liveValue;
                return opts.liveValue;
              }
              if (key === versionStampKeyForFlavor("prematch")) {
                if (opts.prematchValue instanceof Error) {
                  throw opts.prematchValue;
                }
                return opts.prematchValue;
              }
              throw new Error("unexpected key " + key);
            },
            async put(key, value) {
              calls.push(key + "=" + value);
            },
          },
          PPM_TICKS_COLLECTOR: {
            getByName(name) {
              const instance = name + "-" + String(generation[name] ?? 0);
              return {
                async resetIsolate() {
                  calls.push("reset " + instance);
                  generation[name] = (generation[name] ?? 0) + 1;
                  throw new Error("aborted");
                },
                async noteCronRun() {
                  calls.push("stamp " + instance);
                },
                async ensureRunning(flavor) {
                  expect(name).toBe("partner-118-" + flavor);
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
      return { calls, gets };
    };

    const migrationBoth = await runScenario({
      liveValue: "v25",
      prematchValue: null,
      deployId: "v26",
    });
    expect(migrationBoth.gets).toEqual({
      ppm_code_version: 1,
      "ppm_code_version:prematch": 1,
    });
    expect(
      migrationBoth.calls.filter((c) => c.startsWith("reset")).sort(),
    ).toEqual(["reset partner-118-live-0", "reset partner-118-prematch-0"]);
    expect(migrationBoth.calls).toContain("ppm_code_version=v26");
    expect(migrationBoth.calls).toContain("ppm_code_version:prematch=v26");
    expect(
      migrationBoth.calls.filter((c) => c.startsWith("start")).sort(),
    ).toEqual(["start partner-118-live-1", "start partner-118-prematch-1"]);

    const prematchBackfillOnly = await runScenario({
      liveValue: "v26",
      prematchValue: null,
      deployId: "v26",
    });
    expect(prematchBackfillOnly.gets).toEqual({
      ppm_code_version: 1,
      "ppm_code_version:prematch": 1,
    });
    expect(
      prematchBackfillOnly.calls.filter((c) => c.startsWith("reset")).sort(),
    ).toEqual(["reset partner-118-prematch-0"]);
    expect(prematchBackfillOnly.calls).not.toContain("ppm_code_version=v26");
    expect(prematchBackfillOnly.calls).toContain(
      "ppm_code_version:prematch=v26",
    );
    expect(
      prematchBackfillOnly.calls.filter((c) => c.startsWith("start")).sort(),
    ).toEqual(["start partner-118-live-0", "start partner-118-prematch-1"]);

    const partialKvFailure = await runScenario({
      liveValue: "v25",
      prematchValue: new Error("prematch kv timeout"),
      deployId: "v26",
    });
    expect(
      partialKvFailure.calls.filter((c) => c.startsWith("reset")).sort(),
    ).toEqual(["reset partner-118-live-0"]);
    expect(partialKvFailure.calls).toContain("ppm_code_version=v26");
    expect(partialKvFailure.calls).not.toContain(
      "ppm_code_version:prematch=v26",
    );
    expect(
      partialKvFailure.calls.filter((c) => c.startsWith("start")).sort(),
    ).toEqual(["start partner-118-live-1", "start partner-118-prematch-0"]);

    // Two-pass recovery: live KV failure during prematch null migration leaves
    // ppm_code_version:prematch unset so the next cron retries and recycles both.
    const kv = new Map<string, string>([["ppm_code_version", "v25"]]);
    let failLiveGet = true;
    const passGeneration: Record<string, number> = {
      "partner-118-live": 0,
      "partner-118-prematch": 0,
    };
    const runPass = async () => {
      const calls: string[] = [];
      const waits: Promise<void>[] = [];
      scheduleCollectors(
        {
          CF_VERSION_METADATA: { id: "v26" },
          OPS_STATE: {
            async get(key) {
              if (failLiveGet && key === versionStampKeyForFlavor("live")) {
                throw new Error("live kv timeout");
              }
              return kv.get(key) ?? null;
            },
            async put(key, value) {
              kv.set(key, value);
              calls.push(key + "=" + value);
            },
          },
          PPM_TICKS_COLLECTOR: {
            getByName(name) {
              const instance = name + "-" + String(passGeneration[name] ?? 0);
              return {
                async resetIsolate() {
                  calls.push("reset " + instance);
                  passGeneration[name] = (passGeneration[name] ?? 0) + 1;
                  throw new Error("aborted");
                },
                async noteCronRun() {
                  calls.push("stamp " + instance);
                },
                async ensureRunning(flavor) {
                  expect(name).toBe("partner-118-" + flavor);
                  calls.push("start " + instance);
                  return { connected: true, subscribedEvents: 1 };
                },
                async analyzeIfStale() {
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
      await Promise.all(waits);
      return calls;
    };

    const pass1Calls = await runPass();
    expect(pass1Calls.filter((c) => c.startsWith("reset"))).toEqual([]);
    expect(kv.get("ppm_code_version")).toBe("v25");
    expect(kv.has("ppm_code_version:prematch")).toBe(false);
    expect(pass1Calls.filter((c) => c.startsWith("start")).sort()).toEqual([
      "start partner-118-live-0",
      "start partner-118-prematch-0",
    ]);

    failLiveGet = false;
    const pass2Calls = await runPass();
    expect(pass2Calls.filter((c) => c.startsWith("reset")).sort()).toEqual([
      "reset partner-118-live-0",
      "reset partner-118-prematch-0",
    ]);
    expect(kv.get("ppm_code_version")).toBe("v26");
    expect(kv.get("ppm_code_version:prematch")).toBe("v26");
    expect(pass2Calls.filter((c) => c.startsWith("start")).sort()).toEqual([
      "start partner-118-live-1",
      "start partner-118-prematch-1",
    ]);
  });

  test("decodeSpandoraFrame preserves UTF-8 and BOM rawSha256 and hashes Uint8Array slices", async () => {
    const unicodePayload = {
      isDiff: false,
      ti: { h: "utf8-check", t: 1_795_624_123_456 },
      payload: {
        events: ["São Paulo FC", "Bayern München", "Atlético Madrid"],
      },
    };
    const jsonText = JSON.stringify(unicodePayload);
    const expectedHash = await sha256Hex(jsonText);

    const gzPlain = Bun.gzipSync(Buffer.from(jsonText, "utf8"));
    const decodedPlain = await decodeSpandoraFrame(gzPlain);
    expect(decodedPlain.rawSha256).toBe(expectedHash);
    expect(decodedPlain.ti).toEqual(unicodePayload.ti);
    expect(decodedPlain.payload).toEqual(unicodePayload.payload);

    const utf8Bytes = Buffer.from(jsonText, "utf8");
    const bomBytes = new Uint8Array(3 + utf8Bytes.length);
    bomBytes[0] = 0xef;
    bomBytes[1] = 0xbb;
    bomBytes[2] = 0xbf;
    bomBytes.set(utf8Bytes, 3);
    const gzBom = Bun.gzipSync(bomBytes);
    const prefixedBom = new Uint8Array(1 + gzBom.length);
    prefixedBom[0] = 0x04;
    prefixedBom.set(gzBom, 1);

    await expect(decodeSpandoraFrame(prefixedBom)).rejects.toThrow(
      "spandora frame is not gzip-compressed",
    );
    const decodedBom = await decodeSpandoraFrame(prefixedBom.subarray(1));
    expect(decodedBom.rawSha256).toBe(expectedHash);
    expect(decodedBom.isDiff).toBe(false);
    expect(decodedBom.ti).toEqual(unicodePayload.ti);
    expect(decodedBom.payload).toEqual(unicodePayload.payload);

    const padded = new Uint8Array(16);
    padded.fill(0xff);
    const sliceSource = Buffer.from("SPANDORA", "utf8");
    padded.set(sliceSource, 2);
    const fullCopy = new Uint8Array(sliceSource);
    const expectedSliceHash = await sha256Hex("SPANDORA");
    expect(await sha256Hex(fullCopy)).toBe(expectedSliceHash);
    expect(await sha256Hex(padded.subarray(2, 10))).toBe(expectedSliceHash);
  });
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
        team1: null,
        team2: null,
        team1Id: null,
        team2Id: null,
        startTimeUnix: null,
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
        team1: "Winnipeg Jets",
        team2: "Boston Bruins",
        team1Id: null,
        team2Id: null,
        startTimeUnix: 1795651200,
      },
    ]);

    // Offline eventData crop fixture carries full team tuples [name, ..., teamId] and start unix
    const eventDataRaw = readFileSync(
      join(
        import.meta.dir,
        "..",
        "..",
        "..",
        "tests",
        "fixtures",
        "ppm",
        "eventdata.crop.gz",
      ),
    );
    const eventDataDecoded = JSON.parse(
      new TextDecoder().decode(Bun.gunzipSync(eventDataRaw)),
    ) as { payload: Record<string, unknown> };
    const cropEvents = extractLiveEventsFromEventData(eventDataDecoded.payload);
    const ev51579173 = cropEvents.find((e) => e.eventId === 51579173);
    expect(ev51579173).toEqual({
      eventId: 51579173,
      sportId: 1,
      leagueId: 552,
      inPlay: true,
      isBlocked: false,
      halfTime: false,
      stateCode: 2,
      team1: "Away Runs",
      team2: "Home Runs",
      team1Id: 722,
      team2Id: 723,
      startTimeUnix: 1788906900,
    });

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

    // Sport catalog extraction from live.sports / prematch.sports (skips unnamed placeholders like 323)
    const sports = extractSportCatalog({
      "218": { n: "Padel", o: -959, po: false },
      "2": { n: "Basketball", o: -1050, po: "m,bb,p,h1,h2" },
      "87": { n: "Cricket", po: false },
      "88": { n: "Volleyball", o: -850, po: false },
      "93": { n: "Table Tennis", o: -835, po: false },
      "102": { n: "College Basketball", o: -1050, po: "m,bb" },
      "323": {},
      "0": { n: "Invalid Zero" },
    });
    expect(sports).toEqual([
      {
        sportId: 2,
        name: "Basketball",
        sortOrder: -1050,
        periodOrder: "m,bb,p,h1,h2",
      },
      { sportId: 87, name: "Cricket", sortOrder: null, periodOrder: null },
      {
        sportId: 88,
        name: "Volleyball",
        sortOrder: -850,
        periodOrder: null,
      },
      {
        sportId: 93,
        name: "Table Tennis",
        sortOrder: -835,
        periodOrder: null,
      },
      {
        sportId: 102,
        name: "College Basketball",
        sortOrder: -1050,
        periodOrder: "m,bb",
      },
      { sportId: 218, name: "Padel", sortOrder: -959, periodOrder: null },
    ]);

    // Codec-resolved market catalog extraction across checked-in 2,820-market census fixture
    const censusGz = readFileSync(
      join(
        import.meta.dir,
        "..",
        "..",
        "..",
        "tests",
        "fixtures",
        "ppm",
        "wager-types.census.2026-12-11.json.gz",
      ),
    );
    const censusJson = JSON.parse(
      new TextDecoder().decode(Bun.gunzipSync(censusGz)),
    ) as {
      liveWagerTypes: Record<string, unknown>;
      prematchWagerTypes: Record<string, unknown>;
    };
    const liveMarkets = extractMarketCatalogFromWagerTypes(
      censusJson.liveWagerTypes,
    );
    const pmMarkets = extractMarketCatalogFromWagerTypes(
      censusJson.prematchWagerTypes,
    );
    expect(liveMarkets).toHaveLength(2820);
    expect(pmMarkets).toHaveLength(2816);
    const byIdLive = new Map(liveMarkets.map((m) => [m.marketId, m]));
    expect(byIdLive.get(1)).toMatchObject({
      marketId: 1,
      name: "1X2",
      shortName: "1X2",
      tp: 1,
      mcId: 1,
      mcName: "MAIN_LINES",
      codec: "figureLess",
      isStandardLine: false,
    });
    expect(byIdLive.get(2373)).toMatchObject({
      marketId: 2373,
      shortName: "TOTAL_TACKLES",
      tp: 5,
      mcId: 3,
      mcName: "GAME_PROPS",
      codec: "figureTotal",
      lineSubtype: "total",
      isStandardLine: true,
    });
    expect(byIdLive.get(97)).toMatchObject({
      marketId: 97,
      tp: 3,
      codec: "figureTotal",
      lineSubtype: "total",
      isStandardLine: true,
    });
    expect(byIdLive.get(2425)).toMatchObject({
      marketId: 2425,
      tp: -1,
      codec: "unknown",
      isDestroyed: true,
    });
    expect(byIdLive.get(488)).toMatchObject({
      marketId: 488,
      tp: 74,
      codec: "figureBinaryStore",
      isBinaryPacked: true,
      isStandardLine: false,
    });
  });
});

describe("R2 content-addressed NDJSON chunk + strong-ETag CAS manifest flush", () => {
  test("writes immutable chunks with If-None-Match: *, strips weak W/ ETags, fails closed on CAS conflict, and recovers on retry", async () => {
    expect(normalizeStrongEtag('W/"abc123"')).toBe("abc123");
    expect(normalizeStrongEtag('"def456"')).toBe("def456");
    expect(normalizeStrongEtag("*")).toBeNull();
    expect(normalizeStrongEtag('W/"*"')).toBeNull();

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

    // Same batch replays idempotently without re-advancing manifest generation
    const replay1 = await flushTicksBatchToR2(bucket, [tick1], TAXONOMY, {
      nowMs: () => 1_795_624_012_000,
    });
    expect(replay1.chunkAlreadyExisted).toBe(true);
    expect(replay1.generationU32).toBe(1);

    // Mark stored manifest ETag as weak (`W/"..."`) and inject a single CAS conflict on a new tick batch
    const tick2: PpmTickRecord = {
      ...tick1,
      ts_ms: 1_795_624_005_000,
      home_score: 2,
    };
    const stored = bucket.objects.get(PPM_TICKS_MANIFEST_KEY)!;
    stored.weak = true;
    bucket.forceConflictOnce = true;

    await expect(
      flushTicksBatchToR2(bucket, [tick2], TAXONOMY, {
        nowMs: () => 1_795_624_015_000,
      }),
    ).rejects.toThrow(/ERR_R2_MANIFEST_CAS_REJECTED/);

    // Fresh call reads current ETag, strips W/, sees chunkAlreadyExisted=true from first attempt, and commits gen 2
    const res2 = await flushTicksBatchToR2(bucket, [tick2], TAXONOMY, {
      nowMs: () => 1_795_624_020_000,
    });
    expect(res2.chunkAlreadyExisted).toBe(true); // If-None-Match: * prevented chunk clobber!
    expect(res2.generationU32).toBe(2);
    expect(res2.r2PublishedAtEpochMs).toBe(1_795_624_020_000);
    expect(res2.dataWindowMaxEpochMs).toBe(1_795_624_005_000);

    const liveManifest = JSON.parse(
      bucket.objects.get(PPM_TICKS_MANIFEST_KEY)!.body,
    ) as PpmTicksManifest;
    expect(liveManifest.sink_id).toBe("ppm-live-ticks");
    expect(liveManifest.total_flushed_rows).toBe(2);

    // Regression: prematch ticks manifest must preserve sink_id="ppm-prematch-ticks"
    await flushTicksBatchToR2(
      bucket,
      [tick1],
      TAXONOMY,
      { nowMs: () => 1_795_624_030_000 },
      {
        manifestKey: "manifests/ppm-prematch-ticks/latest",
        chunkPrefix: "ppm-prematch-ticks/chunks",
        sinkId: "ppm-prematch-ticks",
      },
    );
    const pmManifest = JSON.parse(
      bucket.objects.get("manifests/ppm-prematch-ticks/latest")!.body,
    ) as PpmTicksManifest;
    expect(pmManifest.sink_id).toBe("ppm-prematch-ticks");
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
          "3": {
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
      "3": { n: "Money Line" },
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
    expect(fgMl).toMatchObject({
      marketId: 3,
      oddsA: 1.68,
      oddsB: 2.24,
      twoSided: true,
    });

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

    // Strictly restrict 2-way MONEYLINE to marketId === 3 (1X2 market 1, Double Chance market 2, and derivatives stay OTHER)
    expect(mapPpmMarketKind(1, undefined)).toBe("OTHER");
    expect(mapPpmMarketKind(1, { tp: 1 })).toBe("OTHER");
    expect(mapPpmMarketKind(2, { tp: 2 })).toBe("OTHER");
    expect(mapPpmMarketKind(2, undefined)).toBe("OTHER");
    expect(mapPpmMarketKind(3, { tp: 3 })).toBe("MONEYLINE");
    expect(mapPpmMarketKind(3, undefined)).toBe("MONEYLINE");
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
    // Uncataloged base Market 1 (1x2 three-way, hardcoded figureLess) stays OTHER without missing-tp noise and is excluded from 2-way line ticks
    expect(silentLogs).toHaveLength(0);

    const byId = new Map(lines.map((entry) => [entry.marketId, entry]));
    expect(byId.get(1)).toBeUndefined();
    expect(byId.get(2)).toBeUndefined();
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

  test("collector_do.ts & index.ts subscribe to sports/wagerTypes/events, hydrate SQLite catalog tables, flush catalog R2, and expose HTTP query routes", () => {
    const src = readFileSync(
      join(import.meta.dir, "..", "src", "collector_do.ts"),
      "utf8",
    );
    expect(src).toContain('"live.wagerTypes"');
    expect(src).toContain('"prematch.wagerTypes"');
    expect(src).toContain('"live.sports"');
    expect(src).toContain('"prematch.sports"');
    expect(src).toContain("this.wagerTypeStore.updateTopic(");
    expect(src).toContain("this.wagerTypeStore.catalogForTopic(topic)");
    expect(src).toContain("topicFlavorFromPpmTopic(topic)");
    expect(src).toContain("this.pendingLineExtractions.enqueue(");
    expect(src).toContain("this.pendingLineExtractions.drain(");
    expect(src).toContain("extractMarketLinesFromCoefficients(doc, wagerTypes");
    expect(src).toContain("CREATE TABLE IF NOT EXISTS ppm_sports");
    expect(src).toContain("CREATE TABLE IF NOT EXISTS ppm_wager_types");
    expect(src).toContain("CREATE TABLE IF NOT EXISTS ppm_events");
    expect(src).toContain("flushCatalogSnapshotToR2(");

    const indexSrc = readFileSync(
      join(import.meta.dir, "..", "src", "index.ts"),
      "utf8",
    );
    expect(indexSrc).toContain('url.pathname === "/sports"');
    expect(indexSrc).toContain('url.pathname === "/markets"');
    expect(indexSrc).toContain('url.pathname === "/events"');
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

  test("flushCatalogSnapshotToR2 writes immutable snapshots, skips unchanged SHA-256, strips weak ETags, and retries CAS conflicts", async () => {
    const bucket = new InMemoryCasR2Bucket();
    const emptySnapshot: PpmCatalogSnapshot = {
      schema_version: 1,
      flavor: "live",
      line_set: PPM_DEFAULT_LINE_SET,
      taxonomy: TAXONOMY,
      counts: { sports: 0, leagues: 0, markets: 0, events: 0 },
      sports: [],
      leagues: [],
      markets: [],
      events: [],
    };
    const emptyRes = await flushCatalogSnapshotToR2(bucket, emptySnapshot, {
      nowMs: () => 1_795_625_000_000,
    });
    expect(emptyRes).toMatchObject({
      skippedUnchanged: true,
      snapshotKey: null,
      generationU32: 0,
    });
    expect(bucket.objects.size).toBe(0);

    const snapshot1: PpmCatalogSnapshot = {
      schema_version: 1,
      flavor: "live",
      line_set: PPM_DEFAULT_LINE_SET,
      taxonomy: TAXONOMY,
      counts: { sports: 2, leagues: 1, markets: 2, events: 1 },
      sports: [
        { sport_id: 218, name: "Padel", sort_order: -959, period_order: null },
        {
          sport_id: 2,
          name: "Basketball",
          sort_order: -1050,
          period_order: "m,bb",
        },
      ],
      leagues: [{ league_id: 4, name: "NFL", slug: "nfl" }],
      markets: [
        {
          market_id: 2373,
          name: "Total Tackles",
          short_name: "TOTAL_TACKLES",
          tp: 5,
          mc_id: 3,
          mc_name: "GAME_PROPS",
          codec: "figureTotal",
          line_subtype: "total",
          is_standard_line: true,
          is_binary_packed: false,
          is_destroyed: false,
          flavor_divergent: false,
        },
        {
          market_id: 97,
          name: "Longest Field Goal",
          short_name: "LONGEST_FG",
          tp: 3,
          mc_id: 3,
          mc_name: "GAME_PROPS",
          codec: "figureTotal",
          line_subtype: "total",
          is_standard_line: true,
          is_binary_packed: false,
          is_destroyed: false,
          flavor_divergent: false,
        },
      ],
      events: [
        {
          event_id: 210767261,
          sport_id: 5,
          league_id: 170,
          team1: "Leeds United",
          team2: "Liverpool",
          team1_id: 1001,
          team2_id: 1002,
          start_time_unix: 1_795_620_000,
          in_play: true,
        },
      ],
    };

    const res1 = await flushCatalogSnapshotToR2(bucket, snapshot1, {
      nowMs: () => 1_795_625_000_000,
    });
    expect(res1.skippedUnchanged).toBe(false);
    expect(res1.generationU32).toBe(1);
    expect(res1.manifestKey).toBe(PPM_CATALOG_MANIFEST_KEY);
    expect(res1.snapshotKey).toMatch(
      /^ppm-catalog\/snapshots\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{64}\.json$/,
    );
    expect(res1.counts).toEqual({
      sports: 2,
      leagues: 1,
      markets: 2,
      events: 1,
    });

    // Stored snapshot canonicalizes ordering by ID ASC in compact single-line JSON
    const rawSnap1 = bucket.objects.get(res1.snapshotKey!)!.body;
    expect(rawSnap1).not.toContain("\n");
    const storedSnap1 = JSON.parse(rawSnap1) as PpmCatalogSnapshot;
    expect(storedSnap1.sports.map((s) => s.sport_id)).toEqual([2, 218]);
    expect(storedSnap1.markets.map((m) => m.market_id)).toEqual([97, 2373]);

    // Unchanged catalog with reversed input order hashes identically and performs zero writes
    const sizeBeforeSkip = bucket.objects.size;
    const permutedSnapshot1: PpmCatalogSnapshot = {
      ...snapshot1,
      sports: [...snapshot1.sports].reverse(),
      markets: [...snapshot1.markets].reverse(),
    };
    const skipRes = await flushCatalogSnapshotToR2(bucket, permutedSnapshot1, {
      nowMs: () => 1_795_625_060_000,
    });
    expect(skipRes.skippedUnchanged).toBe(true);
    expect(skipRes.generationU32).toBe(1);
    expect(skipRes.snapshotSha256).toBe(res1.snapshotSha256);
    expect(bucket.objects.size).toBe(sizeBeforeSkip);

    // Inject weak ETag + CAS conflict: fails closed without rebase, then fresh retry publishes gen 2 cleanly
    bucket.objects.get(PPM_CATALOG_MANIFEST_KEY)!.weak = true;
    bucket.forceConflictOnce = true;
    const snapshot2: PpmCatalogSnapshot = {
      ...snapshot1,
      events: [
        ...snapshot1.events,
        {
          event_id: 210767999,
          sport_id: 2,
          league_id: 6,
          team1: "Boston Celtics",
          team2: "New York Knicks",
          team1_id: 2001,
          team2_id: 2002,
          start_time_unix: 1_795_629_000,
          in_play: true,
        },
      ],
    };
    await expect(
      flushCatalogSnapshotToR2(bucket, snapshot2, {
        nowMs: () => 1_795_625_110_000,
      }),
    ).rejects.toThrow(/ERR_R2_MANIFEST_CAS_REJECTED/);

    const res2 = await flushCatalogSnapshotToR2(bucket, snapshot2, {
      nowMs: () => 1_795_625_120_000,
    });
    expect(res2.skippedUnchanged).toBe(false);
    expect(res2.snapshotAlreadyExisted).toBe(true);
    expect(res2.generationU32).toBe(2);
    expect(res2.snapshotSha256).not.toBe(res1.snapshotSha256);
    expect(res2.counts.events).toBe(2);

    const latestLiveCatalog = JSON.parse(
      bucket.objects.get(PPM_CATALOG_MANIFEST_KEY)!.body,
    ) as PpmCatalogManifest;
    expect(latestLiveCatalog.sink_id).toBe("ppm-catalog");
    expect(latestLiveCatalog.recent_snapshots).toHaveLength(2);

    // Prematch catalog writes to isolated manifest with sink_id="ppm-catalog-prematch"
    const pmRes = await flushCatalogSnapshotToR2(
      bucket,
      { ...snapshot2, flavor: "prematch" },
      { nowMs: () => 1_795_625_180_000 },
      {
        manifestKey: PPM_CATALOG_PREMATCH_MANIFEST_KEY,
        snapshotPrefix: "ppm-catalog-prematch/snapshots",
        sinkId: "ppm-catalog-prematch",
      },
    );
    expect(pmRes.manifestKey).toBe(PPM_CATALOG_PREMATCH_MANIFEST_KEY);
    expect(pmRes.generationU32).toBe(1);
    const pmCatalogManifest = JSON.parse(
      bucket.objects.get(PPM_CATALOG_PREMATCH_MANIFEST_KEY)!.body,
    ) as PpmCatalogManifest;
    expect(pmCatalogManifest.sink_id).toBe("ppm-catalog-prematch");
    expect(pmCatalogManifest.flavor).toBe("prematch");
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

describe("PPM reference catalog & R2 sink edge cases", () => {
  test("extractSportCatalog skips unnamed/malformed sport rows and sorts ascending by sportId", () => {
    expect(extractSportCatalog({})).toEqual([]);
    expect(extractSportCatalog({ "323": {} })).toEqual([]);

    const catalog = extractSportCatalog({
      "323": {},
      badKey: { n: "Ignored" },
      "218": { n: "  Padel  ", o: -959, po: " " },
      "2": { n: "Basketball", o: -1050, po: "m,bb" },
      "1": { n: "Football", o: "not-a-num", po: 123 },
      "5": { n: "   " },
      "0": { n: "Zero Sport" },
      "-4": { n: "Negative Sport" },
    });

    expect(catalog.map((s) => s.sportId)).toEqual([1, 2, 218]);
    expect(catalog[0]).toEqual({
      sportId: 1,
      name: "Football",
      sortOrder: null,
      periodOrder: null,
    });
    expect(catalog[1]).toEqual({
      sportId: 2,
      name: "Basketball",
      sortOrder: -1050,
      periodOrder: "m,bb",
    });
    expect(catalog[2]).toEqual({
      sportId: 218,
      name: "Padel",
      sortOrder: -959,
      periodOrder: null,
    });
  });

  test("extractMarketCatalogFromWagerTypes decodes 9-codec metadata, flags destroyed/binary markets, and sorts ascending", () => {
    const entries = extractMarketCatalogFromWagerTypes({
      not_num: { n: "Bad Key", tp: 5 },
      "0": { n: "Zero Key", tp: 5 },
      "2373": { n: "Total Tackles", sn: "TOTAL_TACKLES", tp: 5, mcId: 3 },
      "5": { n: "Total", sn: "TOTAL", tp: 5, mcId: 1 },
      "1865": { n: "Total Solo Tackles", sn: "SOLO_TACKLES", tp: 74, mcId: 4 },
      "999": { n: "Destroyed Market", tp: -1, mcId: 9 },
      "1": { n: "Money Line", tp: 1, mcId: 1 },
      "33": { n: "   ", tp: 5 },
    });

    expect(entries.map((e) => e.marketId)).toEqual([1, 5, 33, 999, 1865, 2373]);
    const byId = new Map(entries.map((e) => [e.marketId, e]));

    expect(byId.get(5)).toMatchObject({
      marketId: 5,
      name: "Total",
      mcId: 1,
      mcName: "MAIN_LINES",
      codec: "figureTotal",
      isStandardLine: true,
    });
    expect(byId.get(2373)).toMatchObject({
      marketId: 2373,
      name: "Total Tackles",
      shortName: "TOTAL_TACKLES",
      tp: 5,
      mcId: 3,
      mcName: "GAME_PROPS",
      codec: "figureTotal",
      lineSubtype: "total",
      isStandardLine: true,
      isBinaryPacked: false,
      isDestroyed: false,
    });
    expect(byId.get(33)?.name).toBeNull();
    expect(byId.get(999)?.isDestroyed).toBe(true);
    expect(byId.get(1865)).toMatchObject({
      marketId: 1865,
      mcId: 4,
      mcName: "PLAYER_PROPS",
      codec: "figureBinaryStore",
      isStandardLine: false,
      isBinaryPacked: true,
      isDestroyed: false,
    });
  });

  test("extractLiveEventsFromEventData decodes 4-level s.sport.country.league.event tuples and skips invalid rows", () => {
    const extracted = extractLiveEventsFromEventData({
      s: {
        "5": {
          "70": {
            "170": {
              "210767261": [
                [" Leeds United ", 0, 0, 1001],
                [" Liverpool ", 0, 0, 1002],
                1_795_620_000,
                0,
                { ip: true, l: false, ht: false, s: 2 },
              ],
              "210767300": [
                [" Solo Team ", 0, 0, 1003],
                [],
                0,
                0,
                { ip: 0, l: 1, ht: 1, s: 4 },
              ],
              "0": [
                ["Zero Event", 0, 0, 1],
                ["Away", 0, 0, 2],
                1_795_620_000,
                { ip: true },
              ],
              bad_eid: [
                ["Bad Key", 0, 0, 1],
                ["Away", 0, 0, 2],
                1_795_620_000,
                { ip: true },
              ],
              "210767401": [],
              "210767402": [
                ["No Slot", 0, 0, 1],
                ["Away", 0, 0, 2],
                1_795_620_000,
                "not-an-obj",
              ],
            },
            badLeague: "not-an-obj",
          },
          badCountry: "not-an-obj",
        },
        nonObj: "ignored",
      },
    });

    expect(extracted).toHaveLength(2);
    const byId = new Map(extracted.map((ev) => [ev.eventId, ev]));
    expect(byId.get(210767261)).toEqual({
      eventId: 210767261,
      sportId: 5,
      leagueId: 170,
      team1: "Leeds United",
      team2: "Liverpool",
      team1Id: 1001,
      team2Id: 1002,
      startTimeUnix: 1_795_620_000,
      inPlay: true,
      isBlocked: false,
      halfTime: false,
      stateCode: 2,
    });
    expect(byId.get(210767300)).toEqual({
      eventId: 210767300,
      sportId: 5,
      leagueId: 170,
      team1: "Solo Team",
      team2: null,
      team1Id: 1003,
      team2Id: null,
      startTimeUnix: null,
      inPlay: false,
      isBlocked: true,
      halfTime: true,
      stateCode: 4,
    });

    // Rejects non-canonical numeric keys ("01", "1.5", " 1 ") and ms startTimeUnix >= 10_000_000_000,
    // and prefers slot row[12] over a malformed trailing object.
    const edgeExtracted = extractLiveEventsFromEventData({
      s: {
        "05": {
          "1": {
            "10": { "111": [["A"], ["B"], 1_795_620_000, 0, { ip: true }] },
          },
        },
        "5": {
          "1": {
            "010": { "112": [["A"], ["B"], 1_795_620_000, 0, { ip: true }] },
            "10": {
              "0113": [["A"], ["B"], 1_795_620_000, 0, { ip: true }],
              "114 ": [["A"], ["B"], 1_795_620_000, 0, { ip: true }],
              "115": [
                ["Alpha", 0, 0, 51],
                ["Beta", 0, 0, 52],
                1_795_620_000_000,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                { ip: true, l: false, ht: false, s: 1 },
                { ip: false, l: true, ht: true, s: 99 },
              ],
            },
          },
        },
      },
    });
    expect(edgeExtracted).toEqual([
      {
        eventId: 115,
        sportId: 5,
        leagueId: 10,
        team1: "Alpha",
        team2: "Beta",
        team1Id: 51,
        team2Id: 52,
        startTimeUnix: null,
        inPlay: true,
        isBlocked: false,
        halfTime: false,
        stateCode: 1,
      },
    ]);
  });

  test("applyJsonPatchInPlace blocks prototype pollution, empty segments, and non-canonical array indices", () => {
    const base: Record<string, unknown> = {
      nested: { items: ["keep"] },
    };
    applyJsonPatchInPlace(base, [
      { op: "add", path: "/__proto__/polluted", value: true },
      { op: "add", path: "/nested/constructor/x", value: 1 },
      { op: "add", path: "/nested/prototype/y", value: 2 },
      { op: "replace", path: "/nested/items/01", value: "bad" },
      { op: "add", path: "/nested//empty", value: "bad" },
      { op: "replace", path: "/nested/items/0", value: "updated" },
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((base.nested as { items: string[] }).items).toEqual(["updated"]);
    expect(Object.hasOwn(base.nested as object, "")).toBe(false);
  });

  test("flushCatalogSnapshotToR2 canonicalizes key order, strips extra fields, deduplicates IDs, and fails closed on corrupt/missing-ETag manifests", async () => {
    const bucket = new InMemoryCasR2Bucket();
    const baseSnapshot: PpmCatalogSnapshot = {
      schema_version: 1,
      flavor: "live",
      line_set: PPM_DEFAULT_LINE_SET,
      taxonomy: TAXONOMY,
      counts: { sports: 2, leagues: 2, markets: 2, events: 2 },
      sports: [
        { sport_id: 5, name: "Tennis", sort_order: -900, period_order: null },
        {
          sport_id: 2,
          name: "Basketball",
          sort_order: -1050,
          period_order: "m,bb",
        },
      ],
      leagues: [
        { league_id: 170, name: "Premier League", slug: "premier-league" },
        { league_id: 6, name: "NBA", slug: "nba" },
      ],
      markets: [
        {
          market_id: 2373,
          name: "Total Tackles",
          short_name: "TOTAL_TACKLES",
          tp: 5,
          mc_id: 3,
          mc_name: "GAME_PROPS",
          codec: "figureTotal",
          line_subtype: "total",
          is_standard_line: true,
          is_binary_packed: false,
          is_destroyed: false,
          flavor_divergent: false,
        },
        {
          market_id: 5,
          name: "Total",
          short_name: "TOTAL",
          tp: 5,
          mc_id: 1,
          mc_name: "MAIN_LINES",
          codec: "figureTotal",
          line_subtype: "total",
          is_standard_line: true,
          is_binary_packed: false,
          is_destroyed: false,
          flavor_divergent: false,
        },
      ],
      events: [
        {
          event_id: 210767999,
          sport_id: 2,
          league_id: 6,
          team1: "Boston Celtics",
          team2: "New York Knicks",
          team1_id: 2001,
          team2_id: 2002,
          start_time_unix: 1_795_629_000,
          in_play: false,
        },
        {
          event_id: 210767261,
          sport_id: 5,
          league_id: 170,
          team1: "Leeds United",
          team2: "Liverpool",
          team1_id: 1001,
          team2_id: 1002,
          start_time_unix: 1_795_620_000,
          in_play: true,
        },
      ],
    };

    const g1 = await flushCatalogSnapshotToR2(bucket, baseSnapshot, {
      nowMs: () => 1_795_626_000_000,
    });
    expect(g1.generationU32).toBe(1);
    expect(g1.skippedUnchanged).toBe(false);
    expect(typeof g1.snapshotSha256).toBe("string");

    // Shuffled keys + duplicate event ID + extra fields resolve to identical canonical SHA-256 (0 writes)
    const objectCountBeforePermute = bucket.objects.size;
    const permutedRes = await flushCatalogSnapshotToR2(
      bucket,
      {
        ...baseSnapshot,
        sports: [
          {
            period_order: null,
            sort_order: -900,
            name: "Tennis",
            sport_id: 5,
          } as PpmCatalogSnapshot["sports"][number],
          ...baseSnapshot.sports,
        ],
        leagues: [...baseSnapshot.leagues].reverse(),
        markets: [...baseSnapshot.markets].reverse(),
        events: baseSnapshot.events
          .map(
            (e) =>
              ({
                in_play: e.in_play,
                team2_id: e.team2_id,
                team1_id: e.team1_id,
                start_time_unix: e.start_time_unix,
                team2: e.team2,
                team1: e.team1,
                league_id: e.league_id,
                sport_id: e.sport_id,
                event_id: e.event_id,
                extraIgnoredField: "noise",
              }) as PpmCatalogSnapshot["events"][number],
          )
          .reverse(),
      },
      { nowMs: () => 1_795_626_060_000 },
    );
    expect(permutedRes.skippedUnchanged).toBe(true);
    expect(permutedRes.generationU32).toBe(1);
    expect(permutedRes.snapshotSha256).toBe(g1.snapshotSha256);
    expect(bucket.objects.size).toBe(objectCountBeforePermute);

    // Clean gen 1 -> gen 2 promotion reading manifest body once (bodyUsed safe)
    const updatedSnap = {
      ...baseSnapshot,
      leagues: [
        { league_id: 6, name: "NBA", slug: "nba" },
        { league_id: 170, name: "EPL", slug: "epl" },
      ],
      events: baseSnapshot.events.map((e) =>
        e.event_id === 210767999 ? { ...e, in_play: true } : e,
      ),
    };
    const g2 = await flushCatalogSnapshotToR2(bucket, updatedSnap, {
      nowMs: () => 1_795_626_120_000,
    });
    expect(g2.generationU32).toBe(2);
    expect(g2.skippedUnchanged).toBe(false);
    expect(g2.snapshotSha256).not.toBe(g1.snapshotSha256);

    const manifest = JSON.parse(
      bucket.objects.get(PPM_CATALOG_MANIFEST_KEY)!.body,
    ) as PpmCatalogManifest;
    expect(manifest.generation_u32).toBe(2);
    expect(manifest.recent_snapshots.map((r) => r.sha256)).toEqual([
      g2.snapshotSha256!,
      g1.snapshotSha256!,
    ]);

    // Missing/wildcard ETag fails closed with ERR_R2_MANIFEST_ETAG_MISSING
    const wildcardBucket = new InMemoryCasR2Bucket();
    wildcardBucket.objects.set(PPM_CATALOG_MANIFEST_KEY, {
      body: bucket.objects.get(PPM_CATALOG_MANIFEST_KEY)!.body,
      etag: "*",
    });
    await expect(
      flushCatalogSnapshotToR2(wildcardBucket, baseSnapshot, {
        nowMs: () => 1_795_626_150_000,
      }),
    ).rejects.toThrow(/ERR_R2_MANIFEST_ETAG_MISSING/);

    // Corrupt manifest JSON fails closed with ERR_R2_MANIFEST_CORRUPT
    const corruptBucket = new InMemoryCasR2Bucket();
    corruptBucket.objects.set(PPM_CATALOG_MANIFEST_KEY, {
      body: "{bad-json",
      etag: "etag-corrupt",
    });
    await expect(
      flushCatalogSnapshotToR2(corruptBucket, baseSnapshot, {
        nowMs: () => 1_795_626_160_000,
      }),
    ).rejects.toThrow(/ERR_R2_MANIFEST_CORRUPT/);
  });

  test("flushLineTicksBatchToR2 honors custom prematch sinkId, fails closed on CAS/corrupt manifests, and avoids alreadyCommitted double-counting", async () => {
    const bucket = new InMemoryCasR2Bucket();
    const empty = await flushLineTicksBatchToR2(bucket, [], TAXONOMY, {
      nowMs: () => 1_795_627_000_000,
    });
    expect(empty.flushedRows).toBe(0);
    expect(empty.generationU32).toBe(0);
    expect(bucket.objects.size).toBe(0);

    const makeLine = (idx: number): PpmLineTickRecord => ({
      event_id: 210767261,
      ts_ms: 1_795_627_000_000 + idx * 1_000,
      line_set: PPM_DEFAULT_LINE_SET,
      flavor: "prematch",
      sport_id: 5,
      league_id: 170,
      market_id: 2373,
      market_kind: "TOTAL",
      period_kind: "FG",
      line: 31.5 + idx,
      odds_a: 1.85,
      odds_b: 1.95,
      is_closing: 0,
      source_topic: `prematch.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.210767261`,
      raw_sha256: "c".repeat(64),
    });

    const opts = {
      manifestKey: "manifests/ppm-prematch-lines/latest",
      chunkPrefix: "ppm-prematch-lines/chunks",
      sinkId: "ppm-prematch-lines",
    } as const;

    const batch1 = [makeLine(1)];
    const r1 = await flushLineTicksBatchToR2(
      bucket,
      batch1,
      TAXONOMY,
      { nowMs: () => 1_795_627_010_000 },
      opts,
    );
    expect(r1.generationU32).toBe(1);
    const m1 = JSON.parse(
      bucket.objects.get("manifests/ppm-prematch-lines/latest")!.body,
    ) as { readonly sink_id: string; readonly total_flushed_rows: number };
    expect(m1.sink_id).toBe("ppm-prematch-lines");
    expect(m1.total_flushed_rows).toBe(1);

    // Inject CAS conflict on batch 2 -> fails closed; fresh retry commits gen 2 cleanly
    const batch2 = [makeLine(2), makeLine(3)];
    bucket.objects.get("manifests/ppm-prematch-lines/latest")!.weak = true;
    bucket.forceConflictOnce = true;

    await expect(
      flushLineTicksBatchToR2(
        bucket,
        batch2,
        TAXONOMY,
        { nowMs: () => 1_795_627_015_000 },
        opts,
      ),
    ).rejects.toThrow(/ERR_R2_MANIFEST_CAS_REJECTED/);

    const r2 = await flushLineTicksBatchToR2(
      bucket,
      batch2,
      TAXONOMY,
      { nowMs: () => 1_795_627_020_000 },
      opts,
    );
    expect(r2.generationU32).toBe(2);
    expect(r2.chunkAlreadyExisted).toBe(true);
    expect(r2.flushedRows).toBe(2);

    // Replaying batch1 while latest_chunk_key is batch2 must NOT double-count alreadyCommitted rows
    const r3 = await flushLineTicksBatchToR2(
      bucket,
      batch1,
      TAXONOMY,
      { nowMs: () => 1_795_627_030_000 },
      opts,
    );
    expect(r3.generationU32).toBe(3);
    const m3 = JSON.parse(
      bucket.objects.get("manifests/ppm-prematch-lines/latest")!.body,
    ) as { readonly sink_id: string; readonly total_flushed_rows: number };
    expect(m3.sink_id).toBe("ppm-prematch-lines");
    expect(m3.total_flushed_rows).toBe(3);

    // Corrupt ticks and lines manifests both fail closed with ERR_R2_MANIFEST_CORRUPT
    const corruptBucket = new InMemoryCasR2Bucket();
    corruptBucket.objects.set(PPM_TICKS_MANIFEST_KEY, {
      body: JSON.stringify({ schema_version: 1, generation_u32: 0 }),
      etag: "etag-bad-gen",
    });
    await expect(
      flushTicksBatchToR2(
        corruptBucket,
        [
          {
            event_id: 1,
            ts_ms: 1_795_627_000_000,
            sport_id: 5,
            league_id: 1,
            home_score: 0,
            away_score: 0,
            period: 1,
            clock_sec: 10,
            is_blocked: 0,
            score_changed: 0,
            source_topic: "t",
            raw_sha256: "d".repeat(64),
          },
        ],
        TAXONOMY,
        { nowMs: () => 1_795_627_040_000 },
      ),
    ).rejects.toThrow(/ERR_R2_MANIFEST_CORRUPT/);

    corruptBucket.objects.set(opts.manifestKey, {
      body: "{bad",
      etag: "etag-bad-line",
    });
    await expect(
      flushLineTicksBatchToR2(
        corruptBucket,
        batch1,
        TAXONOMY,
        { nowMs: () => 1_795_627_050_000 },
        opts,
      ),
    ).rejects.toThrow(/ERR_R2_MANIFEST_CORRUPT/);
  });

  test("offline pipeline pairs extracted catalog metadata with decoded derivative totals without OTHER leaks", async () => {
    const rawWagerTypes: Record<string, unknown> = {
      "5": { n: "Total", sn: "TOTAL", tp: 5, mcId: 1 },
      "6": { n: "Spread", sn: "SPREAD", tp: 6, mcId: 1 },
      "2373": { n: "Total Tackles", sn: "TOTAL_TACKLES", tp: 5, mcId: 3 },
      "2377": { n: "Team 1 Total Tackles", sn: "T1_TACKLES", tp: 7, mcId: 3 },
      "2378": { n: "Team 2 Total Tackles", sn: "T2_TACKLES", tp: 8, mcId: 3 },
      "2799": { n: "Both Teams Score", sn: "BTTS", tp: 99, mcId: 2 },
    };
    const sports = extractSportCatalog({
      "5": { n: "Soccer", o: -1100, po: "m" },
      "323": {},
    });
    expect(sports[0]?.sortOrder).toBe(-1100);
    const markets = extractMarketCatalogFromWagerTypes(rawWagerTypes);
    expect(markets.every((m) => (m.name?.length ?? 0) > 0)).toBe(true);
    expect(
      markets.filter((m) => m.isStandardLine).map((m) => m.marketId),
    ).toEqual([5, 6, 2373, 2377, 2378]);

    const wireCatalog = parsePpmWagerTypeCatalog(rawWagerTypes);
    const decoded = extractMarketLinesFromCoefficients(
      {
        c: {
          m: {
            "2373": { r: 31.5, o: { "31.5": [1.833333, 1.833333] } },
            "2377": { r: 15.5, o: { "15.5": [1.85, 1.95] } },
            "2378": { r: 15.5, o: { "15.5": [1.9, 1.9] } },
            "2799": { o: { yes: 1.75, no: 2.05 } },
          },
        },
      },
      wireCatalog,
    );
    expect(decoded.map((d) => [d.marketId, d.marketKind])).toEqual([
      [2373, "TOTAL"],
      [2377, "TEAM_TOTAL"],
      [2378, "TEAM_TOTAL"],
    ]);

    const bucket = new InMemoryCasR2Bucket();
    const published = await flushCatalogSnapshotToR2(
      bucket,
      {
        schema_version: 1,
        flavor: "live",
        line_set: PPM_DEFAULT_LINE_SET,
        taxonomy: TAXONOMY,
        counts: {
          sports: sports.length,
          leagues: 1,
          markets: markets.length,
          events: 0,
        },
        sports: sports.map((s) => ({
          sport_id: s.sportId,
          name: s.name,
          sort_order: s.sortOrder,
          period_order: s.periodOrder,
        })),
        leagues: [{ league_id: 170, name: "Premier League", slug: "epl" }],
        markets: markets.map((m) => ({
          market_id: m.marketId,
          name: m.name ?? "",
          short_name: m.shortName,
          tp: m.tp,
          mc_id: m.mcId,
          mc_name: m.mcName,
          codec: m.codec,
          line_subtype: m.lineSubtype,
          is_standard_line: m.isStandardLine,
          is_binary_packed: m.isBinaryPacked,
          is_destroyed: m.isDestroyed,
          flavor_divergent: false,
        })),
        events: [],
      },
      { nowMs: () => 1_795_628_000_000 },
    );
    expect(published.counts).toEqual({
      sports: 1,
      leagues: 1,
      markets: 7,
      events: 0,
    });
    expect(markets[0]).toMatchObject({
      marketId: 1,
      name: "1X2",
      codec: "figureLess",
    });
  });

  test("extractMarketLinesFromCoefficients excludes 1 (1X2) & 2 (DC), extracts 3 strictly, and avoids side-inversion on suspended side 1", () => {
    const wagerTypes = parsePpmWagerTypeCatalog({
      "2": { n: "Double Chance", tp: 2, mcId: 1 },
      "3": { n: "Money Line", tp: 3, mcId: 1 },
      "4": { n: "Draw No Bet", tp: 4, mcId: 1 },
    });
    const doc = {
      c: {
        m: {
          "1": { o: { "1": 5.11, "2": 1.591716, "3": 3.6 } },
          "2": { o: { "1": 2.112055, "2": 1.103716, "3": 1.21367 } },
          "3": { o: { "1": 1.85, "2": 1.95, "3": 4.2 } },
        },
        h1: {
          "3": { o: { "1": 1, "2": 1.85 } },
        },
        h2: {
          "3": { o: { "2": 2.15, "3": 3.4 } },
        },
      },
    };

    const extracted = extractMarketLinesFromCoefficients(doc, wagerTypes);
    expect(extracted).toEqual([
      {
        marketId: 3,
        marketKind: "MONEYLINE",
        periodKey: "m",
        periodKind: "FG",
        line: null,
        oddsA: 1.85,
        oddsB: 1.95,
        twoSided: true,
      },
      {
        marketId: 3,
        marketKind: "MONEYLINE",
        periodKey: "h1",
        periodKind: "H1",
        line: null,
        oddsA: null,
        oddsB: 1.85,
        twoSided: false,
      },
      {
        marketId: 3,
        marketKind: "MONEYLINE",
        periodKey: "h2",
        periodKind: "H2",
        line: null,
        oddsA: null,
        oddsB: 2.15,
        twoSided: false,
      },
    ]);
  });

  test("extractMarketCatalogFromWagerTypes synthesizes market_id 1 (1X2) when omitted, preserves explicit 1, and skips empty payloads", () => {
    expect(extractMarketCatalogFromWagerTypes({})).toEqual([]);

    const synthesized = extractMarketCatalogFromWagerTypes({
      "2": { n: "Double Chance", sn: "DC", tp: 2, mcId: 1 },
      "3": { n: "Money Line", sn: "ML", tp: 3, mcId: 1 },
    });
    expect(synthesized.map((m) => m.marketId)).toEqual([1, 2, 3]);
    expect(synthesized[0]).toEqual({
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

    const explicit = extractMarketCatalogFromWagerTypes({
      "1": { n: "Match Result 1X2", sn: "1X2", tp: 1, mcId: 1 },
      "3": { n: "Money Line", sn: "ML", tp: 3, mcId: 1 },
    });
    expect(explicit.map((m) => [m.marketId, m.name])).toEqual([
      [1, "Match Result 1X2"],
      [3, "Money Line"],
    ]);
  });

  test("selectTargetSubscriptionEvents prioritizes soonest prematch kickoffs across all sports with hysteresis & stale/undated demotion", () => {
    const nowSec = 1_800_000_000;
    const mk = (
      eventId: number,
      sportId: number,
      startTimeUnix: number | null,
      inPlay = false,
    ): LiveEventMeta => ({
      eventId,
      sportId,
      leagueId: sportId * 10,
      inPlay,
      isBlocked: false,
      halfTime: false,
      stateCode: 0,
      team1: `Home ${eventId}`,
      team2: `Away ${eventId}`,
      team1Id: eventId * 10 + 1,
      team2Id: eventId * 10 + 2,
      startTimeUnix,
    });

    const events: LiveEventMeta[] = [
      mk(101, 2, nowSec + 172_800), // Basketball 2 days out
      mk(102, 2, nowSec + 86_400), // Basketball 1 day out
      mk(103, 3, nowSec + 1_200), // Football 20m out
      mk(104, 4, nowSec + 900), // Hockey 15m out
      mk(105, 5, nowSec + 2_400), // Soccer 40m out
      mk(106, 102, nowSec + 1_800), // NCAAB 30m out
      mk(107, 93, nowSec - 600), // Table Tennis started 10m ago (within 900s grace -> Tier 0)
      mk(108, 3, nowSec - 3_600), // Stale Football >15m past -> Tier 1
      mk(109, 33, null), // Undated Futures -> Tier 2
      mk(110, 5, nowSec - 120, true), // Already inPlay -> excluded for prematch
    ];

    expect(
      selectTargetSubscriptionEvents(events, {
        flavor: "prematch",
        maxSubscribed: 0,
        nowSec,
      }),
    ).toEqual([]);

    const top5 = selectTargetSubscriptionEvents(events, {
      flavor: "prematch",
      maxSubscribed: 5,
      nowSec,
    });
    expect(top5.map((e) => [e.eventId, e.sportId])).toEqual([
      [107, 93],
      [104, 4],
      [103, 3],
      [106, 102],
      [105, 5],
    ]);

    // Stale (108) and undated futures (109) only enter after all Tier 0 upcoming events
    const allPrematch = selectTargetSubscriptionEvents(events, {
      flavor: "prematch",
      maxSubscribed: 20,
      nowSec,
    });
    expect(allPrematch.map((e) => e.eventId)).toEqual([
      107, 104, 103, 106, 105, 102, 101, 108, 109,
    ]);

    // Hysteresis keeps subscribed event starting in 45m ahead of newcomer starting in 30m (effective 45-30=15m < 30m),
    // but newcomer in 10m DOES evict already-subscribed event starting in 45m (10m < 15m).
    const hystEvents = [
      mk(201, 2, nowSec + 2_700), // +45m subscribed -> effective +15m
      mk(202, 4, nowSec + 1_800), // +30m newcomer -> loses to 201
      mk(203, 5, nowSec + 600), // +10m newcomer -> beats 201
    ];
    expect(
      selectTargetSubscriptionEvents([hystEvents[0]!, hystEvents[1]!], {
        flavor: "prematch",
        maxSubscribed: 1,
        nowSec,
        currentlySubscribed: new Set([201]),
        hysteresisSec: 1_800,
      }).map((e) => e.eventId),
    ).toEqual([201]);
    expect(
      selectTargetSubscriptionEvents(hystEvents, {
        flavor: "prematch",
        maxSubscribed: 1,
        nowSec,
        currentlySubscribed: new Set([201]),
        hysteresisSec: 1_800,
      }).map((e) => e.eventId),
    ).toEqual([203]);

    // Live flavor prefers currentlySubscribed IDs first, then ascending eventId
    const liveSelected = selectTargetSubscriptionEvents(
      [
        mk(301, 5, nowSec, true),
        mk(302, 5, nowSec, true),
        mk(303, 2, nowSec, false),
      ],
      {
        flavor: "live",
        maxSubscribed: 1,
        nowSec,
        currentlySubscribed: new Set([302]),
      },
    );
    expect(liveSelected.map((e) => e.eventId)).toEqual([302]);
  });

  test("resolvePpmFrameTsMs & resolvePpmScoreTickTsMs reject stale snapshot timestamps and frozen halftime doc.m.tu", () => {
    const nowMs = 1_800_000_123.7;
    const truncatedNow = 1_800_000_123;

    // Initial snapshot always clamps to observation nowMs even when ti.t or doc.m.tu is hours old or slightly fresh
    expect(resolvePpmFrameTsMs(nowMs, false, nowMs - 10_000)).toBe(
      truncatedNow,
    );
    expect(resolvePpmFrameTsMs(nowMs, false, nowMs - 14 * 3_600_000)).toBe(
      truncatedNow,
    );

    // Diff frames honor finite ti.t within 60s skew, reject >60s past/future skew or non-finite values
    expect(resolvePpmFrameTsMs(nowMs, true, nowMs - 150)).toBe(
      Math.trunc(nowMs - 150),
    );
    expect(
      resolvePpmFrameTsMs(nowMs, true, truncatedNow - PPM_FRAME_TS_MAX_SKEW_MS),
    ).toBe(truncatedNow - PPM_FRAME_TS_MAX_SKEW_MS);
    expect(
      resolvePpmFrameTsMs(
        nowMs,
        true,
        truncatedNow - PPM_FRAME_TS_MAX_SKEW_MS - 1_000,
      ),
    ).toBe(truncatedNow);
    expect(
      resolvePpmFrameTsMs(
        nowMs,
        true,
        truncatedNow + PPM_FRAME_TS_MAX_SKEW_MS + 1_000,
      ),
    ).toBe(truncatedNow);
    expect(resolvePpmFrameTsMs(nowMs, true, Number.NaN)).toBe(truncatedNow);
    expect(resolvePpmFrameTsMs(nowMs, true, null)).toBe(truncatedNow);

    // Score tick resolver ignores frozen halftime doc.m.tu unless scoreboard was touched AND tu is within skew
    const frozenTu = truncatedNow - 900_000;
    const freshTi = truncatedNow - 40;
    expect(resolvePpmScoreTickTsMs(nowMs, true, freshTi, frozenTu, false)).toBe(
      freshTi,
    );
    expect(
      resolvePpmScoreTickTsMs(nowMs, true, freshTi, truncatedNow - 20, false),
    ).toBe(freshTi);
    expect(resolvePpmScoreTickTsMs(nowMs, true, freshTi, frozenTu, true)).toBe(
      freshTi,
    );
    expect(
      resolvePpmScoreTickTsMs(nowMs, true, freshTi, truncatedNow - 20, true),
    ).toBe(truncatedNow - 20);
  });

  test("inspectCoefficientsPatch accurately partitions scoreboard /m updates, scoped /c/<period>/<market> diffs, and full-tree overrides", () => {
    // 1. Scoreboard/clock-only diff skips coefficient extraction entirely
    const clockOnly = inspectCoefficientsPatch([
      { op: "replace", path: "/m/t", value: 642 },
      { op: "replace", path: "/m/tu", value: 1_800_000_000 },
    ]);
    expect(clockOnly.scoreboardTouched).toBe(true);
    expect(clockOnly.coeffTouched).toBe(false);
    expect(clockOnly.coeffFullScan).toBe(false);
    expect(clockOnly.touchedMarketsByPeriod.size).toBe(0);

    // 2. Scoped odds diff touches only exact (period, market) pairs
    const scoped = inspectCoefficientsPatch([
      { op: "replace", path: "/c/m/5/r", value: 221.5 },
      { op: "add", path: "/c/m/5/o/221.5", value: [1.91, 1.91] },
      { op: "replace", path: "/c/s1/6/o/-1.5", value: [1.88, 1.94] },
      { op: "replace", path: "/c/h~11/3/o/1", value: 1.75 },
    ]);
    expect(scoped.scoreboardTouched).toBe(false);
    expect(scoped.coeffTouched).toBe(true);
    expect(scoped.coeffFullScan).toBe(false);
    expect([...(scoped.touchedMarketsByPeriod.get("m") ?? [])]).toEqual(["5"]);
    expect([...(scoped.touchedMarketsByPeriod.get("s1") ?? [])]).toEqual(["6"]);
    expect([...(scoped.touchedMarketsByPeriod.get("h/1") ?? [])]).toEqual([
      "3",
    ]);

    // 3. Whole-period replacement upgrades that period to null (scan all markets in period)
    const periodLevel = inspectCoefficientsPatch([
      { op: "add", path: "/c/m/5/r", value: 222.5 },
      { op: "replace", path: "/c/m", value: { "5": { r: 222.5 } } },
    ]);
    expect(periodLevel.coeffTouched).toBe(true);
    expect(periodLevel.coeffFullScan).toBe(false);
    expect(periodLevel.touchedMarketsByPeriod.get("m")).toBeNull();

    // 4. Root or /c replacement escalates to coeffFullScan
    const rootLevel = inspectCoefficientsPatch([
      { op: "replace", path: "/c", value: {} },
    ]);
    expect(rootLevel.coeffTouched).toBe(true);
    expect(rootLevel.coeffFullScan).toBe(true);

    const docLevel = inspectCoefficientsPatch([
      { op: "replace", path: "", value: {} },
    ]);
    expect(docLevel.scoreboardTouched).toBe(true);
    expect(docLevel.coeffTouched).toBe(true);
    expect(docLevel.coeffFullScan).toBe(true);
  });

  test("mapPpmPeriodKind & extractMarketLinesFromCoefficients apply sport-aware Q1-Q4/1P-3P/REG mappings and touchedMarketsByPeriod filtering", () => {
    // Basketball (2), Football (3), NCAAB (102), CFL (217): s1..s4 -> Q1..Q4, h1/h2 preserved, s5 preserved
    for (const sportId of [2, 3, 102, 217]) {
      expect(mapPpmPeriodKind("s1", sportId)).toBe("Q1");
      expect(mapPpmPeriodKind("s2", sportId)).toBe("Q2");
      expect(mapPpmPeriodKind("s3", sportId)).toBe("Q3");
      expect(mapPpmPeriodKind("s4", sportId)).toBe("Q4");
      expect(mapPpmPeriodKind("s5", sportId)).toBe("S5");
      expect(mapPpmPeriodKind("h1", sportId)).toBe("H1");
      expect(mapPpmPeriodKind("h2", sportId)).toBe("H2");
    }

    // Hockey (4, 202): h1 -> REG (60-min regulation), s1..s3 -> 1P..3P
    for (const hockeyId of [4, 202]) {
      expect(mapPpmPeriodKind("h1", hockeyId)).toBe("REG");
      expect(mapPpmPeriodKind("s1", hockeyId)).toBe("1P");
      expect(mapPpmPeriodKind("s2", hockeyId)).toBe("2P");
      expect(mapPpmPeriodKind("s3", hockeyId)).toBe("3P");
      expect(mapPpmPeriodKind("m", hockeyId)).toBe("FG");
    }

    // Non-quarter set sports (Tennis 8, Table Tennis 93, Baseball 1, Soccer 5) and omitted sportId stay backward-compatible
    expect(mapPpmPeriodKind("s1", 8)).toBe("S1");
    expect(mapPpmPeriodKind("s2", 93)).toBe("S2");
    expect(mapPpmPeriodKind("h1", 1)).toBe("H1");
    expect(mapPpmPeriodKind("h1", 5)).toBe("H1");
    expect(mapPpmPeriodKind("s1")).toBe("S1");
    expect(mapPpmPeriodKind("reg_time")).toBe("REG");

    // touchedMarketsByPeriod restricts extraction cleanly to touched periods/markets while honoring sportId
    const catalog = parsePpmWagerTypeCatalog({
      "3": { n: "Money Line", tp: 3 },
      "5": { n: "Total", tp: 5 },
      "6": { n: "Spread", tp: 6 },
    });
    const doc = {
      c: {
        m: {
          "3": { o: { "1": 1.85, "2": 2.02 } },
          "5": { r: 221.5, o: { "221.5": [1.91, 1.91] } },
        },
        s1: {
          "6": { r: -1.5, o: { "-1.5": [1.9, 1.92] } },
        },
      },
    };
    const scoped = extractMarketLinesFromCoefficients(doc, catalog, {
      sportId: 2,
      touchedMarketsByPeriod: new Map<string, ReadonlySet<string> | null>([
        ["s1", new Set(["6"])],
        ["m", new Set(["999"])], // non-existent / removed market skipped gracefully
      ]),
    });
    expect(scoped).toEqual([
      {
        marketId: 6,
        marketKind: "SPREAD",
        periodKey: "s1",
        periodKind: "Q1",
        line: -1.5,
        oddsA: 1.9,
        oddsB: 1.92,
        twoSided: true,
      },
    ]);
  });
});
