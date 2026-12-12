import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { Database } from "bun:sqlite";

import type {
  R2BucketLike,
  R2ObjectBodyLike,
  R2ObjectHeadLike,
  R2PutOptionsLike,
} from "../src/r2_cas_flush.ts";
import { PPM_DEFAULT_LINE_SET } from "../src/spandora_wire.ts";
import { inspectSqliteReadOnly } from "../src/sqlite_inspect.ts";

class MockDurableObject<E = unknown> {
  protected ctx: DurableObjectState;
  protected env: E;
  constructor(ctx: DurableObjectState, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}

let PpmLiveTicksCollectorDO!: typeof import("../src/collector_do.ts").PpmLiveTicksCollectorDO;
let worker!: typeof import("../src/index.ts").default;

beforeAll(async () => {
  await mock.module("cloudflare:workers", () => ({
    DurableObject: MockDurableObject,
  }));
  const doMod = await import("../src/collector_do.ts");
  const idxMod = await import("../src/index.ts");
  PpmLiveTicksCollectorDO = doMod.PpmLiveTicksCollectorDO;
  worker = idxMod.default;
});

type SqlBinding = string | number | bigint | Uint8Array | null;

function toSqlBinding(v: unknown): SqlBinding {
  if (
    v === null ||
    v === undefined ||
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "bigint" ||
    v instanceof Uint8Array
  ) {
    return v ?? null;
  }
  if (typeof v === "boolean") {
    return v ? 1 : 0;
  }
  return JSON.stringify(v);
}

class RuntimeSqlAdapter {
  readonly db: Database;

  constructor(existingDb?: Database) {
    this.db = existingDb ?? new Database(":memory:");
  }

  asSqlStorage(): SqlStorage {
    const db = this.db;
    const adapter = {
      exec<T extends Record<string, SqlStorageValue>>(
        query: string,
        ...rawBindings: unknown[]
      ): SqlStorageCursor<T> {
        if (rawBindings.length > 100) {
          throw new Error(
            `too many SQL variables (${rawBindings.length} > 100)`,
          );
        }
        const bindings = rawBindings.map(toSqlBinding);
        const trimmed = query.trim();
        const isQuery = /^(?:SELECT|PRAGMA|EXPLAIN|WITH)\b/i.test(trimmed);
        if (isQuery) {
          const rows = db.query(query).all(...bindings) as T[];
          let index = 0;
          return {
            columnNames: rows[0] ? Object.keys(rows[0]) : [],
            rowsRead: rows.length,
            rowsWritten: 0,
            raw<U extends SqlStorageValue[]>(): IterableIterator<U> {
              const mapped = rows.map((r) => Object.values(r) as U);
              return mapped[Symbol.iterator]();
            },
            toArray: () => rows,
            one: () => {
              if (rows.length !== 1) {
                throw new Error(`expected 1 row, got ${rows.length}`);
              }
              return rows[0]!;
            },
            next: () =>
              index < rows.length
                ? { value: rows[index++]!, done: false }
                : { done: true },
            [Symbol.iterator]() {
              return rows[Symbol.iterator]();
            },
          };
        }
        const emptyCursor = (rowsWritten: number): SqlStorageCursor<T> => ({
          columnNames: [],
          rowsRead: 0,
          rowsWritten,
          raw<U extends SqlStorageValue[]>(): IterableIterator<U> {
            return ([] as U[])[Symbol.iterator]();
          },
          toArray: () => [],
          one: () => {
            throw new Error("no rows returned");
          },
          next: () => ({ done: true }),
          [Symbol.iterator]() {
            return ([] as T[])[Symbol.iterator]();
          },
        });
        if (bindings.length === 0 && trimmed.includes(";")) {
          const statements = trimmed
            .split(";")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          if (statements.length > 1) {
            db.exec(query);
            return emptyCursor(0);
          }
        }
        const res = db.query(query).run(...bindings);
        return emptyCursor(Number(res.changes ?? 0));
      },
    };
    return adapter as Partial<SqlStorage> as SqlStorage;
  }
}

function coerceMock<T extends object>(value: object): T {
  const assertType: (v: object) => asserts v is T = () => {};
  assertType(value);
  return value;
}

class RuntimeCasR2Bucket implements R2BucketLike {
  readonly objects = new Map<
    string,
    { body: string; etag: string; weak?: boolean }
  >();
  private seq = 0;
  public failPutForKey: ((key: string) => Error | null) | null = null;
  public beforePutHook: ((key: string) => Promise<void>) | null = null;
  public putCalls: string[] = [];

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
    this.putCalls.push(key);
    if (this.beforePutHook !== null) {
      await this.beforePutHook(key);
    }
    if (this.failPutForKey !== null) {
      const injected = this.failPutForKey(key);
      if (injected !== null) throw injected;
    }
    const existing = this.objects.get(key);
    if (options?.onlyIf?.etagDoesNotMatch === "*" && existing !== undefined) {
      return null;
    }
    if (options?.onlyIf?.etagMatches !== undefined) {
      if (
        options.onlyIf.etagMatches === "*" ||
        !existing ||
        existing.etag !== options.onlyIf.etagMatches
      ) {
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

class MockWorkerWebSocket {
  private readonly listeners = new Map<string, Array<(evt: unknown) => void>>();
  public readonly sent: string[] = [];
  public accepted = false;
  public closedWith: {
    code?: number | undefined;
    reason?: string | undefined;
  } | null = null;

  addEventListener(type: string, listener: (evt: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  accept(): void {
    this.accepted = true;
  }

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
  }

  dispatchMessage(data: unknown): void {
    for (const fn of this.listeners.get("message") ?? []) {
      fn({ data });
    }
  }

  dispatchClose(code: number): void {
    for (const fn of this.listeners.get("close") ?? []) {
      fn({ code });
    }
  }

  dispatchError(): void {
    for (const fn of this.listeners.get("error") ?? []) {
      fn({});
    }
  }
}

function makeDoHarness(
  name: string,
  bucket: RuntimeCasR2Bucket,
  existingDb?: Database,
  envOverrides?: {
    readonly MAX_SUBSCRIBED_EVENTS?: string;
    readonly CATALOG_EVENT_FLUSH_INTERVAL_SEC?: string;
  },
) {
  const sqlAdapter = new RuntimeSqlAdapter(existingDb);
  const sql = sqlAdapter.asSqlStorage();
  const waitPromises: Promise<unknown>[] = [];
  let alarmAt: number | null = null;

  const state = {
    id: {
      name,
      toString: () => `id:${name}`,
      equals: () => false,
    } as Partial<DurableObjectId> as DurableObjectId,
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        return sqlAdapter.db.transaction(fn)();
      },
      async setAlarm(scheduledTime: number | Date): Promise<void> {
        alarmAt =
          scheduledTime instanceof Date
            ? scheduledTime.getTime()
            : scheduledTime;
      },
      async getAlarm(): Promise<number | null> {
        return alarmAt;
      },
      async deleteAlarm(): Promise<void> {
        alarmAt = null;
      },
    } as Partial<DurableObjectStorage> as DurableObjectStorage,
    waitUntil(promise: Promise<unknown>): void {
      waitPromises.push(promise);
    },
    async blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const p = fn();
      waitPromises.push(p);
      return p;
    },
    abort(): void {},
  } as Partial<DurableObjectState> as DurableObjectState;

  const env = {
    REPORTS_BUCKET: coerceMock<R2Bucket>(bucket),
    OFFICE: "buckeye" as const,
    SUPPLIER: "ganchrow" as const,
    PARTNER_ID: "118" as const,
    ENDPOINT: "ppm-live-ticks" as const,
    PROVENANCE: "live_api" as const,
    PPM_FEED_URL:
      "wss://pandora.ganchrow.com/socket.io/?EIO=4&transport=websocket" as const,
    PPM_LINE_SET: PPM_DEFAULT_LINE_SET,
    MAX_SUBSCRIBED_EVENTS: "250" as const,
    RETENTION_HOURS: "24" as const,
    FLUSH_INTERVAL_SEC: "60" as const,
    TICKS_API_TOKEN: "test-runtime-bearer-token",
    ...envOverrides,
  } as unknown as Env;

  const instance = new PpmLiveTicksCollectorDO(state, env);

  async function settle(): Promise<void> {
    while (waitPromises.length > 0) {
      const batch = waitPromises.splice(0, waitPromises.length);
      await Promise.allSettled(batch);
    }
  }

  return {
    instance,
    db: sqlAdapter.db,
    sql,
    env,
    settle,
    getAlarm: () => alarmAt,
  };
}

function gzipTopicPayload(
  payload: unknown,
  isDiff = false,
  ti?: { h?: string; t?: number },
): Uint8Array {
  const json = JSON.stringify({
    isDiff,
    payload,
    ...(ti ? { ti } : {}),
  });
  return Bun.gzipSync(Buffer.from(json));
}

describe("PpmLiveTicksCollectorDO SQLite & Worker runtime integration", () => {
  const originalFetch = globalThis.fetch;
  let sockets: MockWorkerWebSocket[] = [];

  beforeEach(() => {
    sockets = [];
    globalThis.fetch = (async () => {
      const sock = new MockWorkerWebSocket();
      sockets.push(sock);
      return Object.assign(new Response(null, { status: 200 }), {
        webSocket: sock as Partial<WebSocket> as WebSocket,
      });
    }) as Partial<typeof fetch> as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("serializes concurrent WS binary frames and ignores events from stale sockets after reconnect", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const doHarness = makeDoHarness("partner-118-live", bucket);
    await doHarness.settle();

    await doHarness.instance.ensureRunning("live");
    expect(sockets).toHaveLength(1);
    const sock1 = sockets[0]!;

    // Trigger socket 1 disconnect and immediate reconnect -> socket 2 becomes active
    sock1.dispatchClose(1006);
    await doHarness.instance.ensureRunning("live");
    expect(sockets).toHaveLength(2);
    const sock2 = sockets[1]!;

    // Stale events emitted on sock1 must NOT disconnect or poison sock2
    sock1.dispatchClose(1001);
    sock1.dispatchError();
    sock1.dispatchMessage('451-["live.sports",{"_placeholder":true}]');
    expect(doHarness.instance.getStatus().connected).toBe(true);

    // Fire two pairs of (451 header + binary attachment) back-to-back without awaiting between them.
    // The wsMessageChain serializes execution so each header binds strictly to its paired binary frame.
    const slowBlob = new Blob([
      gzipTopicPayload({ "5": { n: "Soccer", o: -1100, po: "m" } }),
    ]);
    const leaguesBytes = gzipTopicPayload({
      "170": { n: "Premier League", in: "premier-league" },
    });

    sock2.dispatchMessage('451-["live.sports",{"_placeholder":true}]');
    sock2.dispatchMessage(slowBlob);
    sock2.dispatchMessage('451-["live.leagues",{"_placeholder":true}]');
    sock2.dispatchMessage(leaguesBytes);

    await doHarness.settle();

    expect(doHarness.instance.querySports([5])).toMatchObject([
      { sport_id: 5, name: "Soccer" },
    ]);
    expect(doHarness.instance.queryLeagues([170])).toMatchObject([
      { league_id: 170, name: "Premier League", slug: "premier-league" },
    ]);
  });

  test("handles eventData full-snapshot reconciliation, diff add/kickoff/parent-removal, and closing-line snapshots across flavors", async () => {
    const bucket = new RuntimeCasR2Bucket();

    // 1. Live flavor DO
    const live = makeDoHarness("partner-118-live", bucket);
    await live.settle();
    await live.instance.ensureRunning("live");
    const liveSock = sockets[0]!;

    liveSock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    liveSock.dispatchMessage(
      gzipTopicPayload({
        s: {
          "5": {
            "70": {
              "170": {
                "1001": [
                  ["Arsenal", 0, 0, 11],
                  ["Chelsea", 0, 0, 12],
                  1_795_620_000,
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
                ],
                "1002": [
                  ["Liverpool", 0, 0, 13],
                  ["Everton", 0, 0, 14],
                  1_795_620_100,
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
                ],
              },
            },
          },
        },
      }),
    );
    await live.settle();
    expect(
      live.instance.queryEvents().map((e) => [e.event_id, e.team1, e.in_play]),
    ).toEqual([
      [1001, "Arsenal", 1],
      [1002, "Liverpool", 1],
    ]);

    // Diff add new event 1003, set 1001 in-play = 0 (numeric), remove entire league 170 on another sport? Here add 1003 in league 171 first
    liveSock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    liveSock.dispatchMessage(
      gzipTopicPayload(
        [
          {
            op: "add",
            path: "/s/5/70/171/1003",
            value: [
              ["Real Madrid", 0, 0, 15],
              ["Barcelona", 0, 0, 16],
              1_795_621_000,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              { ip: 1, l: 0, ht: 0, s: 1 },
            ],
          },
          { op: "replace", path: "/s/5/70/170/1001/12/ip", value: 0 },
        ],
        true,
      ),
    );
    await live.settle();
    expect(
      live.instance.queryEvents().map((e) => [e.event_id, e.in_play]),
    ).toEqual([
      [1001, 0],
      [1002, 1],
      [1003, 1],
    ]);

    // Parent-subtree removal on /s/5/70/170 marks 1002 in_play = 0 while leaving 1003 live
    liveSock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    liveSock.dispatchMessage(
      gzipTopicPayload([{ op: "remove", path: "/s/5/70/170" }], true),
    );
    await live.settle();
    expect(
      live.instance.queryEvents({ inPlayOnly: true }).map((e) => e.event_id),
    ).toEqual([1003]);

    // Subsequent empty snapshot reconciles remaining live event 1003 -> in_play = 0
    liveSock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    liveSock.dispatchMessage(gzipTopicPayload({ s: {} }));
    await live.settle();
    expect(live.instance.queryEvents({ inPlayOnly: true })).toEqual([]);

    // 2. Prematch flavor DO: snapshots closing lines on kickoff (ip=1), retains closed events for CLV joins, and deletes far-future cancelled events omitted from full snapshot
    const pm = makeDoHarness("partner-118-prematch", bucket);
    await pm.settle();
    await pm.instance.ensureRunning("prematch");
    const pmSock = sockets[1]!;

    const nowSec = Math.floor(Date.now() / 1_000);
    const nearKickoffSec = nowSec + 60;
    const farFutureSec = nowSec + 7_200;

    pmSock.dispatchMessage('451-["prematch.wagerTypes",{}]');
    pmSock.dispatchMessage(gzipTopicPayload({ "5": { n: "Total", tp: 5 } }));
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload({
        s: {
          "2": {
            "4": {
              "6": {
                "2001": [
                  ["Celtics", 0, 0, 21],
                  ["Knicks", 0, 0, 22],
                  nearKickoffSec,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  { ip: false, l: false, ht: false, s: 0 },
                ],
                "2002": [
                  ["Lakers", 0, 0, 23],
                  ["Heat", 0, 0, 24],
                  farFutureSec,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  { ip: 0, l: 0, ht: 0, s: 0 },
                ],
              },
            },
          },
        },
      }),
    );
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.2001",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload({
        m: { m: [0, 0], gp: 0, t: 0, tu: Date.now() - 10_000 },
        c: { m: { "5": { r: 221.5, o: { "221.5": [1.91, 1.91] } } } },
      }),
    );
    await pm.settle();

    // Kickoff on 2001 (ip: 1): closing line snapshot saved AND 2001 stays retained in prematch ppm_events for catalog/team joins
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload(
        [{ op: "replace", path: "/s/2/4/6/2001/12/ip", value: 1 }],
        true,
        { t: Date.now() },
      ),
    );
    await pm.settle();

    expect(pm.instance.queryEvents().map((e) => e.event_id)).toEqual([
      2001, 2002,
    ]);
    expect(pm.instance.queryLines([2001], { closingOnly: true })).toHaveLength(
      1,
    );

    // Full snapshot omitting both deletes far-future cancelled 2002 cleanly while retaining recently kicked-off 2001 until RETENTION_HOURS
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    pmSock.dispatchMessage(gzipTopicPayload({ s: {} }));
    await pm.settle();
    expect(pm.instance.queryEvents().map((e) => e.event_id)).toEqual([2001]);
  });

  test("persists flavor_divergent across arrival orders, migrates legacy table schema, and survives cold DO restart into R2 catalog", async () => {
    const bucket = new RuntimeCasR2Bucket();

    // Pre-create ppm_wager_types WITHOUT flavor_divergent column to verify migration ALTER TABLE
    const legacyDb = new Database(":memory:");
    legacyDb.exec(`
      CREATE TABLE ppm_wager_types (
        market_id INTEGER PRIMARY KEY,
        name TEXT,
        short_name TEXT,
        tp INTEGER,
        mc_id INTEGER,
        mc_name TEXT,
        codec TEXT NOT NULL,
        line_subtype TEXT,
        is_standard_line INTEGER NOT NULL DEFAULT 0,
        is_binary_packed INTEGER NOT NULL DEFAULT 0,
        is_destroyed INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
    `);

    // Order A: live DO receives live.wagerTypes first, then prematch.wagerTypes
    const h1 = makeDoHarness("partner-118-live", bucket, legacyDb);
    await h1.settle();
    const cols = h1.db
      .query("PRAGMA table_info(ppm_wager_types)")
      .all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === "flavor_divergent")).toBe(true);

    await h1.instance.ensureRunning("live");
    const sockA = sockets[0]!;
    sockA.dispatchMessage('451-["live.wagerTypes",{}]');
    sockA.dispatchMessage(
      gzipTopicPayload({
        "500": { n: "Market 500", tp: 5 },
        "501": { n: "Market 501", tp: 6 },
      }),
    );
    sockA.dispatchMessage('451-["prematch.wagerTypes",{}]');
    sockA.dispatchMessage(
      gzipTopicPayload({
        "500": { n: "Market 500", tp: 6 }, // diverges from live tp=5
        "501": { n: "Market 501", tp: 6 },
      }),
    );
    await h1.settle();

    expect(
      h1.instance.queryMarkets().map((m) => [m.market_id, m.flavor_divergent]),
    ).toEqual([
      [1, 0],
      [500, 1],
      [501, 0],
    ]);

    // Cold DO restart on the same persisted SQLite database before any catalog R2 flush
    const hRestart = makeDoHarness("partner-118-live", bucket, legacyDb);
    await hRestart.settle();
    const restartedStatus = hRestart.instance.getStatus();
    expect(restartedStatus.running).toBe(true);
    expect(restartedStatus.flavor).toBe("live");

    // hasPersistedCatalogRows() triggers R2 catalog flush on restart even when catalogDirty=false
    await hRestart.instance.flushNow();
    const r2Catalog = hRestart.instance.getStatus().lastCatalogFlush;
    expect(r2Catalog?.skippedUnchanged).toBe(false);
    const snapJson = JSON.parse(
      bucket.objects.get(r2Catalog!.snapshotKey!)!.body,
    ) as { markets: Array<{ market_id: number; flavor_divergent: boolean }> };
    expect(
      snapJson.markets.map((m) => [m.market_id, m.flavor_divergent]),
    ).toEqual([
      [1, false],
      [500, true],
      [501, false],
    ]);

    // Order B: prematch DO receives live.wagerTypes BEFORE its own prematch.wagerTypes
    const h2 = makeDoHarness("partner-118-prematch", bucket);
    await h2.settle();
    expect(h2.instance.getStatus().flavor).toBe("prematch");
    await h2.instance.ensureRunning();
    const sockB = sockets[1]!;
    sockB.dispatchMessage('451-["live.wagerTypes",{}]');
    sockB.dispatchMessage(
      gzipTopicPayload({
        "500": { n: "Market 500", tp: 5 },
        "501": { n: "Market 501", tp: 6 },
      }),
    );
    sockB.dispatchMessage('451-["prematch.wagerTypes",{}]');
    sockB.dispatchMessage(
      gzipTopicPayload({
        "500": { n: "Market 500", tp: 6 },
        "501": { n: "Market 501", tp: 6 },
      }),
    );
    await h2.settle();
    expect(
      h2.instance.queryMarkets().map((m) => [m.market_id, m.flavor_divergent]),
    ).toEqual([
      [1, 0],
      [500, 1],
      [501, 0],
    ]);
  });

  test("pruneExpiredTicks preserves in_play=1 and future start_time_unix events while deleting expired past rows", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const h = makeDoHarness("partner-118-prematch", bucket);
    await h.settle();
    await h.instance.ensureRunning("prematch");
    await h.instance.flushNow();

    const oldUpdatedMs = Date.now() - 48 * 3_600_000;
    const futureSec = Math.floor(Date.now() / 1_000) + 7_200;
    const pastSec = Math.floor(Date.now() / 1_000) - 48 * 3_600;

    h.db.run(
      `INSERT INTO ppm_events (event_id, sport_id, league_id, team1, team2, team1_id, team2_id, start_time_unix, in_play, updated_at_ms)
       VALUES (1, 5, 10, 'Live A', 'Live B', 1, 2, ?, 1, ?),
              (2, 5, 10, 'Future A', 'Future B', 3, 4, ?, 0, ?),
              (3, 5, 10, 'Expired A', 'Expired B', 5, 6, ?, 0, ?)`,
      [pastSec, oldUpdatedMs, futureSec, oldUpdatedMs, pastSec, oldUpdatedMs],
    );

    await h.instance.alarm();
    expect(h.instance.queryEvents().map((e) => e.event_id)).toEqual([1, 2]);
  });

  test("flushNow enforces single-flight mutex, sink error isolation, lastCatalogError tracking, and catalogRevision mutation guard", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const h = makeDoHarness("partner-118-live", bucket);
    await h.settle();
    await h.instance.ensureRunning("live");
    const sock = sockets[0]!;

    h.db.run(
      `INSERT INTO ppm_live_ticks (event_id, ts_ms, sport_id, league_id, home_score, away_score, period, clock_sec, is_blocked, score_changed, source_topic, raw_sha256, flushed)
       VALUES (1001, 1795624000000, 5, 170, 1, 0, 1, 60, 0, 1, 't', '${"a".repeat(64)}', 0)`,
    );
    h.db.run(
      `INSERT INTO ppm_line_ticks (event_id, ts_ms, line_set, flavor, sport_id, league_id, market_id, market_kind, period_kind, line, odds_a, odds_b, is_closing, source_topic, raw_sha256, flushed)
       VALUES (1001, 1795624000000, '${PPM_DEFAULT_LINE_SET}', 'live', 5, 170, 5, 'TOTAL', 'FG', 2.5, 1.9, 1.9, 0, 't', '${"b".repeat(64)}', 0)`,
    );
    sock.dispatchMessage('451-["live.sports",{}]');
    sock.dispatchMessage(gzipTopicPayload({ "5": { n: "Soccer" } }));
    await h.settle();

    // Concurrent flushNow() shares one in-flight execution and runs catalog mutation mid-flush
    let resolveHook!: () => void;
    let triggerConcurrentEdit = true;
    bucket.beforePutHook = async (key) => {
      if (triggerConcurrentEdit && key.startsWith("manifests/ppm-catalog/")) {
        triggerConcurrentEdit = false;
        const pause = new Promise<void>((r) => {
          resolveHook = r;
        });
        sock.dispatchMessage('451-["live.sports",{}]');
        sock.dispatchMessage(
          gzipTopicPayload({
            "5": { n: "Soccer" },
            "2": { n: "Basketball" },
          }),
        );
        await h.settle();
        resolveHook();
        await pause;
      }
    };

    const p1 = h.instance.flushNow();
    const p2 = h.instance.flushNow();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(r1.generationU32).toBe(1);
    expect(
      bucket.putCalls.filter((k) => k === "manifests/ppm-live-ticks/latest"),
    ).toHaveLength(1);

    // Concurrent sports edit bumped catalogRevision during flushNow, so next flush still publishes sport 2!
    bucket.beforePutHook = null;
    await h.instance.flushNow();
    const latestCat = JSON.parse(
      bucket.objects.get(h.instance.getStatus().lastCatalogFlush!.snapshotKey!)!
        .body,
    ) as { counts: { sports: number } };
    expect(latestCat.counts.sports).toBe(2);

    // Failing ticks manifest must NOT prevent lines or catalog from flushing
    h.db.run(
      `INSERT INTO ppm_live_ticks (event_id, ts_ms, sport_id, league_id, home_score, away_score, period, clock_sec, is_blocked, score_changed, source_topic, raw_sha256, flushed)
       VALUES (1001, 1795624010000, 5, 170, 2, 0, 1, 70, 0, 1, 't', '${"c".repeat(64)}', 0)`,
    );
    h.db.run(
      `INSERT INTO ppm_line_ticks (event_id, ts_ms, line_set, flavor, sport_id, league_id, market_id, market_kind, period_kind, line, odds_a, odds_b, is_closing, source_topic, raw_sha256, flushed)
       VALUES (1001, 1795624010000, '${PPM_DEFAULT_LINE_SET}', 'live', 5, 170, 5, 'TOTAL', 'FG', 2.75, 1.9, 1.9, 0, 't', '${"d".repeat(64)}', 0)`,
    );
    sock.dispatchMessage('451-["live.sports",{}]');
    sock.dispatchMessage(
      gzipTopicPayload({
        "5": { n: "Soccer" },
        "2": { n: "Basketball" },
        "4": { n: "Hockey" },
      }),
    );
    await h.settle();

    bucket.failPutForKey = (k) =>
      k === "manifests/ppm-live-ticks/latest"
        ? new Error("injected ticks manifest failure")
        : null;
    await expect(h.instance.flushNow()).rejects.toThrow(
      /injected ticks manifest failure/,
    );
    expect(h.instance.getStatus().ticksUnflushed).toBe(1);
    expect(h.instance.getStatus().lineTicksUnflushed).toBe(0);
    expect(h.instance.getStatus().lastCatalogFlush?.counts.sports).toBe(3);

    // Failing catalog manifest sets lastCatalogError while flushNow still returns ticks cleanly
    bucket.failPutForKey = (k) =>
      k === "manifests/ppm-catalog/latest"
        ? new Error("injected catalog manifest failure")
        : null;
    sock.dispatchMessage('451-["live.sports",{}]');
    sock.dispatchMessage(gzipTopicPayload({ "1": { n: "Football" } }));
    await h.settle();

    const okTicks = await h.instance.flushNow();
    expect(okTicks.flushedRows).toBe(1);
    expect(h.instance.getStatus().lastCatalogError).toContain(
      "injected catalog manifest failure",
    );

    // Clearing error and retrying flush succeeds and resets lastCatalogError to null
    bucket.failPutForKey = null;
    await h.instance.flushNow();
    expect(h.instance.getStatus().lastCatalogError).toBeNull();
    expect(h.instance.getStatus().lastCatalogFlush?.counts.sports).toBe(4);
  });

  test("json_each queries handle >100 IDs cleanly and EXPLAIN QUERY PLAN uses indexes with zero TEMP B-TREE", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const h = makeDoHarness("partner-118-live", bucket);
    await h.settle();

    const ids150 = Array.from({ length: 150 }, (_, i) => i + 1);
    const tx = h.db.transaction(() => {
      for (const id of ids150) {
        h.db.run(
          "INSERT INTO ppm_sports (sport_id, name, sort_order, period_order, updated_at_ms) VALUES (?, ?, ?, null, 1)",
          [id, `Sport-${id}`, -id],
        );
        h.db.run(
          "INSERT INTO ppm_leagues (league_id, name, slug, updated_at_ms) VALUES (?, ?, ?, 1)",
          [id, `League-${id}`, `league-${id}`],
        );
        h.db.run(
          "INSERT INTO ppm_wager_types (market_id, name, short_name, tp, mc_id, mc_name, codec, line_subtype, is_standard_line, is_binary_packed, is_destroyed, flavor_divergent, updated_at_ms) VALUES (?, ?, ?, 5, 1, 'MAIN_LINES', 'figureTotal', 'total', 1, 0, 0, 0, 1)",
          [id, `Market-${id}`, `M_${id}`],
        );
        h.db.run(
          "INSERT INTO ppm_events (event_id, sport_id, league_id, team1, team2, team1_id, team2_id, start_time_unix, in_play, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1)",
          [
            id,
            (id % 5) + 1,
            id,
            `T1-${id}`,
            `T2-${id}`,
            id * 10,
            id * 10 + 1,
            1_795_600_000 + id,
          ],
        );
        h.db.run(
          "INSERT INTO ppm_live_ticks (event_id, ts_ms, sport_id, league_id, home_score, away_score, period, clock_sec, is_blocked, score_changed, source_topic, raw_sha256, flushed) VALUES (?, 1795624000000, ?, ?, 1, 0, 1, 10, 0, 0, 't', 'a', 0)",
          [id, (id % 5) + 1, id],
        );
        h.db.run(
          "INSERT INTO ppm_line_ticks (event_id, ts_ms, line_set, flavor, sport_id, league_id, market_id, market_kind, period_kind, line, odds_a, odds_b, is_closing, source_topic, raw_sha256, flushed) VALUES (?, 1795624000000, ?, 'live', ?, ?, ?, 'TOTAL', 'FG', 2.5, 1.9, 1.9, 0, 't', 'b', 0)",
          [id, PPM_DEFAULT_LINE_SET, (id % 5) + 1, id, id],
        );
      }
    });
    tx();

    expect(h.instance.querySports(ids150)).toHaveLength(150);
    expect(h.instance.queryLeagues(ids150)).toHaveLength(150);
    expect(h.instance.queryMarkets({ marketIds: ids150 })).toHaveLength(150);
    expect(h.instance.queryEvents({ eventIds: ids150 })).toHaveLength(150);
    expect(h.instance.queryTicks(ids150)).toHaveLength(150);
    expect(h.instance.queryLines(ids150)).toHaveLength(150);

    const unfilteredPlan = inspectSqliteReadOnly(
      h.sql,
      "explain",
      `SELECT event_id, sport_id, league_id, team1, team2, team1_id, team2_id,
              start_time_unix, in_play, updated_at_ms
       FROM ppm_events
       ORDER BY start_time_unix ASC, event_id ASC
       LIMIT ?`,
      [50],
    );
    if (unfilteredPlan.mode !== "explain") {
      throw new Error("expected explain result");
    }
    const unfilteredDetails = unfilteredPlan.plan
      .map((r) => String(r.detail ?? ""))
      .join(" | ");
    expect(unfilteredDetails).not.toContain("USE TEMP B-TREE");

    const filteredPlan = inspectSqliteReadOnly(
      h.sql,
      "explain",
      `SELECT event_id, sport_id, league_id, team1, team2, team1_id, team2_id,
              start_time_unix, in_play, updated_at_ms
       FROM ppm_events
       WHERE sport_id = ?
       ORDER BY start_time_unix ASC, event_id ASC
       LIMIT ?`,
      [2, 50],
    );
    if (filteredPlan.mode !== "explain") {
      throw new Error("expected explain result");
    }
    const filteredDetails = filteredPlan.plan
      .map((r) => String(r.detail ?? ""))
      .join(" | ");
    expect(filteredDetails).not.toContain("USE TEMP B-TREE");
  });

  test("Worker HTTP router enforces auth, validates query params, serves /health /sports /markets /events /ticks /flush, and scheduled() wakes both flavors", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const live = makeDoHarness("partner-118-live", bucket);
    const prematch = makeDoHarness("partner-118-prematch", bucket);
    await Promise.all([live.settle(), prematch.settle()]);

    const callOrder: Array<{ flavor: string; op: string }> = [];
    const makeStub = (
      flavorName: "live" | "prematch",
      h: ReturnType<typeof makeDoHarness>,
    ) => ({
      noteCronRun: () => {
        callOrder.push({ flavor: flavorName, op: "noteCronRun" });
        return h.instance.noteCronRun();
      },
      ensureRunning: async (f?: "live" | "prematch") => {
        callOrder.push({ flavor: flavorName, op: "ensureRunning" });
        return h.instance.ensureRunning(f);
      },
      analyzeIfStale: () => h.instance.analyzeIfStale(),
      getStatus: () => h.instance.getStatus(),
      queryTicks: (
        ids: number[],
        fromMs?: number,
        toMs?: number,
        limit?: number,
      ) => h.instance.queryTicks(ids, fromMs, toMs, limit),
      queryLines: (
        ids: number[],
        opts?: Parameters<typeof h.instance.queryLines>[1],
      ) => h.instance.queryLines(ids, opts),
      queryLeagues: (ids?: number[], limit?: number) =>
        h.instance.queryLeagues(ids, limit),
      querySports: (ids?: number[], limit?: number) =>
        h.instance.querySports(ids, limit),
      queryMarkets: (opts?: Parameters<typeof h.instance.queryMarkets>[0]) =>
        h.instance.queryMarkets(opts),
      queryEvents: (opts?: Parameters<typeof h.instance.queryEvents>[0]) =>
        h.instance.queryEvents(opts),
      evaluateBet: (input: Parameters<typeof h.instance.evaluateBet>[0]) =>
        h.instance.evaluateBet(input),
      flushNow: () => h.instance.flushNow(),
      stopCollector: () => h.instance.stopCollector(),
      resetIsolate: () => h.instance.resetIsolate(),
      fetch: (url: string, init?: RequestInit) =>
        h.instance.fetch(new Request(url, init)),
    });

    const env = {
      ...live.env,
      PPM_TICKS_COLLECTOR: coerceMock<Env["PPM_TICKS_COLLECTOR"]>({
        getByName(name: string) {
          return name === "partner-118-prematch"
            ? makeStub("prematch", prematch)
            : makeStub("live", live);
        },
      }),
    };

    const schedPromises: Promise<unknown>[] = [];
    await worker.scheduled(
      {
        cron: "*/5 * * * *",
        scheduledTime: Date.now(),
        noRetry() {},
      } as Partial<ScheduledController> as ScheduledController,
      env,
      {
        waitUntil(p: Promise<unknown>) {
          schedPromises.push(p);
        },
        passThroughOnException() {},
      } as Partial<ExecutionContext> as ExecutionContext,
    );
    await Promise.all(schedPromises);

    expect(
      callOrder.filter((c) => c.flavor === "live").map((c) => c.op),
    ).toEqual(["noteCronRun", "ensureRunning"]);
    expect(
      callOrder.filter((c) => c.flavor === "prematch").map((c) => c.op),
    ).toEqual(["noteCronRun", "ensureRunning"]);
    expect(live.instance.getStatus().lastCronMs).not.toBeNull();
    expect(prematch.instance.getStatus().lastCronMs).not.toBeNull();

    // Seed sample catalog + tick into live DB
    live.db.run(
      "INSERT INTO ppm_sports (sport_id, name, sort_order, period_order, updated_at_ms) VALUES (5, 'Soccer', -1100, 'm', 1)",
    );
    live.db.run(
      "INSERT INTO ppm_leagues (league_id, name, slug, updated_at_ms) VALUES (170, 'Premier League', 'epl', 1)",
    );
    live.db.run(
      "INSERT INTO ppm_wager_types (market_id, name, short_name, tp, mc_id, mc_name, codec, line_subtype, is_standard_line, is_binary_packed, is_destroyed, flavor_divergent, updated_at_ms) VALUES (5, 'Total', 'TOTAL', 5, 1, 'MAIN_LINES', 'figureTotal', 'total', 1, 0, 0, 0, 1)",
    );
    live.db.run(
      "INSERT INTO ppm_events (event_id, sport_id, league_id, team1, team2, team1_id, team2_id, start_time_unix, in_play, updated_at_ms) VALUES (9001, 5, 170, 'Arsenal', 'Chelsea', 11, 12, 1795620000, 1, 1)",
    );
    live.db.run(
      "INSERT INTO ppm_live_ticks (event_id, ts_ms, sport_id, league_id, home_score, away_score, period, clock_sec, is_blocked, score_changed, source_topic, raw_sha256, flushed) VALUES (9001, 1795624000000, 5, 170, 1, 0, 1, 10, 0, 1, 't', 'a', 0)",
    );

    const authHeaders = {
      authorization: "Bearer test-runtime-bearer-token",
    };

    // Unauthenticated /health succeeds; unauthenticated /sports fails with 401
    const healthResp = await worker.fetch(
      new Request("https://ticks.example/health"),
      env,
    );
    expect(healthResp.status).toBe(200);
    const unauthSports = await worker.fetch(
      new Request("https://ticks.example/sports"),
      env,
    );
    expect(unauthSports.status).toBe(401);

    // Malformed numeric & ID params return 400
    for (const badPath of [
      "/sports?ids=1,abc",
      "/sports?limit=10abc",
      "/markets?limit=0",
      "/events?sportId=0",
      "/ticks?eids=9001&from=NaN",
      "/lines?eids=9001&limit=99x",
    ]) {
      const badResp = await worker.fetch(
        new Request(`https://ticks.example${badPath}`, {
          headers: authHeaders,
        }),
        env,
      );
      expect(badResp.status).toBe(400);
    }

    // Valid authenticated queries return expected positional fields and joined enrichments
    const sportsResp = (await (
      await worker.fetch(
        new Request("https://ticks.example/sports?ids=5", {
          headers: authHeaders,
        }),
        env,
      )
    ).json()) as { sports: Array<{ sport_id: number; name: string }> };
    expect(sportsResp.sports).toMatchObject([{ sport_id: 5, name: "Soccer" }]);

    const marketsResp = (await (
      await worker.fetch(
        new Request(
          "https://ticks.example/markets?standardOnly=1&codec=figureTotal",
          {
            headers: authHeaders,
          },
        ),
        env,
      )
    ).json()) as { markets: Array<{ market_id: number; codec: string }> };
    expect(marketsResp.markets).toMatchObject([
      { market_id: 5, codec: "figureTotal" },
    ]);

    const eventsResp = (await (
      await worker.fetch(
        new Request("https://ticks.example/events?sportId=5&inPlayOnly=1", {
          headers: authHeaders,
        }),
        env,
      )
    ).json()) as {
      events: Array<{ event_id: number; team1: string; team2: string }>;
    };
    expect(eventsResp.events).toMatchObject([
      { event_id: 9001, team1: "Arsenal", team2: "Chelsea" },
    ]);

    const ticksResp = (await (
      await worker.fetch(
        new Request("https://ticks.example/ticks?eids=9001", {
          headers: authHeaders,
        }),
        env,
      )
    ).json()) as {
      ticks: Array<{
        event_id: number;
        sport_name: string;
        team1: string;
        team2: string;
      }>;
    };
    expect(ticksResp.ticks).toMatchObject([
      {
        event_id: 9001,
        sport_name: "Soccer",
        team1: "Arsenal",
        team2: "Chelsea",
      },
    ]);

    // POST /flush returns catalogFlush + catalogError
    const flushResp = (await (
      await worker.fetch(
        new Request("https://ticks.example/flush", {
          method: "POST",
          headers: authHeaders,
        }),
        env,
      )
    ).json()) as {
      ok: boolean;
      catalogFlush: { generationU32: number } | null;
      catalogError: string | null;
    };
    expect(flushResp.ok).toBe(true);
    expect(flushResp.catalogFlush?.generationU32).toBe(1);
    expect(flushResp.catalogError).toBeNull();

    // Service-binding host "internal" serves /_internal/sqlite-inspect and rejects arrays/non-SELECT
    const inspectOk = await worker.fetch(
      new Request("https://internal/_internal/sqlite-inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "schema" }),
      }),
      env,
    );
    expect(inspectOk.status).toBe(200);

    const inspectBadArray = await worker.fetch(
      new Request("https://internal/_internal/sqlite-inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "[]",
      }),
      env,
    );
    expect(inspectBadArray.status).toBe(400);
  });

  test("prematch op=remove near kickoff captures closing lines and retains metadata, while far-future remove deletes cleanly", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const pm = makeDoHarness("partner-118-prematch", bucket);
    await pm.settle();
    await pm.instance.ensureRunning("prematch");
    const pmSock = sockets[0]!;

    const nowSec = Math.floor(Date.now() / 1_000);
    pmSock.dispatchMessage('451-["prematch.wagerTypes",{}]');
    pmSock.dispatchMessage(
      gzipTopicPayload({
        "3": { n: "Money Line", tp: 3 },
        "5": { n: "Total", tp: 5 },
      }),
    );
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload({
        s: {
          "5": {
            "10": {
              "170": {
                "3001": [
                  ["Arsenal", 0, 0, 31],
                  ["Chelsea", 0, 0, 32],
                  nowSec + 120,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  { ip: false, l: false, ht: false, s: 0 },
                ],
                "3002": [
                  ["Liverpool", 0, 0, 33],
                  ["Everton", 0, 0, 34],
                  nowSec + 14_400,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  { ip: false, l: false, ht: false, s: 0 },
                ],
              },
            },
          },
        },
      }),
    );
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.3001",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload({
        m: { m: [0, 0], gp: 0, t: 0, tu: Date.now() - 5_000 },
        c: {
          m: {
            "3": { o: { "1": 1.8, "2": 2.05 } },
            "5": { r: 2.5, o: { "2.5": [1.9, 1.92] } },
          },
        },
      }),
    );
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.3002",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload({
        m: { m: [0, 0], gp: 0, t: 0, tu: Date.now() - 5_000 },
        c: {
          m: {
            "3": { o: { "1": 1.6, "2": 2.4 } },
          },
        },
      }),
    );
    await pm.settle();

    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload(
        [
          { op: "remove", path: "/s/5/10/170/3001" },
          { op: "remove", path: "/s/5/10/170/3002" },
        ],
        true,
        { t: Date.now() },
      ),
    );
    await pm.settle();

    expect(pm.instance.queryEvents().map((e) => e.event_id)).toEqual([3001]);
    const closing3001 = pm.instance.queryLines([3001], { closingOnly: true });
    expect(closing3001.map((r) => r.market_id).sort((a, b) => a - b)).toEqual([
      3, 5,
    ]);
    expect(pm.instance.queryLines([3002], { closingOnly: true })).toEqual([]);
  });

  test("prematch prioritizes soonest kickoffs across sports and rebalances on alarm without fake closing lines", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const pm = makeDoHarness("partner-118-prematch", bucket, undefined, {
      MAX_SUBSCRIBED_EVENTS: "2",
    });
    await pm.settle();
    await pm.instance.ensureRunning("prematch");
    const pmSock = sockets[0]!;

    const nowSec = Math.floor(Date.now() / 1_000);
    const evTuple = (a: string, b: string, startUnix: number) => [
      [a, 0, 0, 1],
      [b, 0, 0, 2],
      startUnix,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      { ip: false, l: false, ht: false, s: 0 },
    ];

    pmSock.dispatchMessage('451-["prematch.wagerTypes",{}]');
    pmSock.dispatchMessage(gzipTopicPayload({ "6": { n: "Spread", tp: 6 } }));
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload({
        s: {
          "2": {
            "1": {
              "6": {
                "4001": evTuple("NBA A", "NBA B", nowSec + 172_800),
                "4002": evTuple("NBA C", "NBA D", nowSec + 86_400),
              },
            },
          },
          "3": {
            "1": {
              "4": {
                "4003": evTuple("NFL A", "NFL B", nowSec + 3_000),
              },
            },
          },
          "4": {
            "1": {
              "10": {
                "4004": evTuple("NHL A", "NHL B", nowSec + 1_800),
              },
            },
          },
        },
      }),
    );
    await pm.settle();

    expect(pm.instance.getStatus().subscribedEvents).toBe(2);
    const subFrames1 = pmSock.sent.filter((s) =>
      s.includes("eventCoefficients."),
    );
    expect(subFrames1.some((s) => s.includes("4004"))).toBe(true);
    expect(subFrames1.some((s) => s.includes("4003"))).toBe(true);
    expect(subFrames1.some((s) => s.includes("4001"))).toBe(false);

    // Seed coefficients on 4003 so any buggy rebalance Closing capture would show up
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.4003",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload({
        m: { m: [0, 0], gp: 0, t: 0, tu: Date.now() },
        c: { m: { "6": { r: -2.5, o: { "-2.5": [1.9, 1.9] } } } },
      }),
    );
    await pm.settle();

    // Add imminent Soccer event (+600s) when cap=2 is already full -> alarm() rebalances, evicting 4003 (+3000s) for 4005 (+600s)
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload(
        [
          {
            op: "add",
            path: "/s/5",
            value: {
              "10": {
                "170": {
                  "4005": evTuple("EPL A", "EPL B", nowSec + 600),
                },
              },
            },
          },
        ],
        true,
      ),
    );
    await pm.settle();

    pmSock.sent.length = 0;
    await pm.instance.alarm();
    expect(
      pmSock.sent.some(
        (s) => s.includes('["unsubscribe"') && s.includes("4003"),
      ),
    ).toBe(true);
    expect(
      pmSock.sent.some((s) => s.includes('["subscribe"') && s.includes("4005")),
    ).toBe(true);
    expect(pm.instance.queryLines([4003], { closingOnly: true })).toEqual([]);
  });

  test("debounces event-only catalog R2 flushes via CATALOG_EVENT_FLUSH_INTERVAL_SEC while allowing forceCatalog and taxonomy bypass", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const h = makeDoHarness("partner-118-live", bucket, undefined, {
      CATALOG_EVENT_FLUSH_INTERVAL_SEC: "900",
    });
    await h.settle();
    await h.instance.ensureRunning("live");
    const sock = sockets[0]!;

    sock.dispatchMessage('451-["live.sports",{}]');
    sock.dispatchMessage(gzipTopicPayload({ "5": { n: "Soccer" } }));
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload({
        s: {
          "5": {
            "10": {
              "170": {
                "5001": [
                  ["Arsenal", 0, 0, 1],
                  ["Chelsea", 0, 0, 2],
                  Math.floor(Date.now() / 1_000),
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
                ],
              },
            },
          },
        },
      }),
    );
    await h.settle();

    // Initial flush publishes catalog generation 1
    await h.instance.flushNow();
    expect(h.instance.getStatus().lastCatalogFlush?.generationU32).toBe(1);

    // Event-only patch is debounced within 900s on regular alarm/flushNow
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload(
        [
          {
            op: "add",
            path: "/s/5/10/170/5002",
            value: [
              ["Liverpool", 0, 0, 3],
              ["Everton", 0, 0, 4],
              Math.floor(Date.now() / 1_000),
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
            ],
          },
        ],
        true,
      ),
    );
    await h.settle();

    await h.instance.flushNow();
    expect(h.instance.getStatus().lastCatalogFlush?.generationU32).toBe(1);

    // Operator forceCatalog overrides the cooldown immediately -> generation 2
    await h.instance.flushNow({ forceCatalog: true });
    expect(h.instance.getStatus().lastCatalogFlush?.generationU32).toBe(2);

    // Taxonomy change (live.sports) bypasses event cooldown immediately -> generation 3
    sock.dispatchMessage('451-["live.sports",{}]');
    sock.dispatchMessage(
      gzipTopicPayload({ "5": { n: "Soccer" }, "2": { n: "Basketball" } }),
    );
    await h.settle();
    await h.instance.flushNow();
    expect(h.instance.getStatus().lastCatalogFlush?.generationU32).toBe(3);

    // Zero cooldown allows immediate consecutive event flushes
    const bucketZero = new RuntimeCasR2Bucket();
    const hZero = makeDoHarness("partner-118-live", bucketZero, undefined, {
      CATALOG_EVENT_FLUSH_INTERVAL_SEC: "0",
    });
    await hZero.settle();
    await hZero.instance.ensureRunning("live");
    const sockZero = sockets[1]!;
    sockZero.dispatchMessage('451-["live.sports",{}]');
    sockZero.dispatchMessage(gzipTopicPayload({ "5": { n: "Soccer" } }));
    await hZero.settle();
    await hZero.instance.flushNow();
    expect(hZero.instance.getStatus().lastCatalogFlush?.generationU32).toBe(1);

    sockZero.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    sockZero.dispatchMessage(
      gzipTopicPayload({
        s: {
          "5": {
            "10": {
              "170": {
                "5003": [
                  ["Inter", 0, 0, 5],
                  ["Milan", 0, 0, 6],
                  Math.floor(Date.now() / 1_000),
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
                ],
              },
            },
          },
        },
      }),
    );
    await hZero.settle();
    await hZero.instance.flushNow();
    expect(hZero.instance.getStatus().lastCatalogFlush?.generationU32).toBe(2);
  });

  test("does not rebalance or apply eventData diffs across a reconnected prematch socket until fresh snapshot arrives", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const pm = makeDoHarness("partner-118-prematch", bucket, undefined, {
      MAX_SUBSCRIBED_EVENTS: "2",
    });
    await pm.settle();
    await pm.instance.ensureRunning("prematch");
    const sock1 = sockets[0]!;

    const nowSec = Math.floor(Date.now() / 1_000);
    const evTuple = (a: string, b: string, startUnix: number) => [
      [a, 0, 0, 1],
      [b, 0, 0, 2],
      startUnix,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      { ip: false, l: false, ht: false, s: 0 },
    ];

    sock1.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    sock1.dispatchMessage(
      gzipTopicPayload({
        s: {
          "5": {
            "10": {
              "170": {
                "6001": evTuple("EPL A", "EPL B", nowSec + 600),
                "6002": evTuple("EPL C", "EPL D", nowSec + 1_200),
              },
            },
          },
        },
      }),
    );
    await pm.settle();
    expect(pm.instance.getStatus().subscribedEvents).toBe(2);

    // Disconnect sock1 and reconnect sock2 BEFORE any handshake or fresh eventData snapshot arrives
    sock1.dispatchClose(1006);
    await pm.settle();
    expect(pm.instance.getStatus().connected).toBe(false);

    await pm.instance.ensureRunning("prematch");
    const sock2 = sockets[1]!;
    expect(pm.instance.getStatus().connected).toBe(true);
    expect(pm.instance.getStatus().subscribedEvents).toBe(0);

    // Flush-due alarm must NOT rebalance against stale eventDataDoc or emit premature subscribes
    await pm.instance.alarm();
    expect(sock2.sent.some((s) => s.includes("subscribe"))).toBe(false);
    expect(pm.instance.getStatus().subscribedEvents).toBe(0);

    // Diff arriving before the fresh full snapshot on sock2 is ignored cleanly
    sock2.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    sock2.dispatchMessage(
      gzipTopicPayload(
        [
          {
            op: "add",
            path: "/s/5/10/170/6003",
            value: evTuple("EPL E", "EPL F", nowSec + 300),
          },
        ],
        true,
      ),
    );
    await pm.settle();
    expect(pm.instance.getStatus().subscribedEvents).toBe(0);
    expect(sock2.sent.some((s) => s.includes("subscribe"))).toBe(false);

    // Fresh full snapshot on sock2 restores subscriptions cleanly
    sock2.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    sock2.dispatchMessage(
      gzipTopicPayload({
        s: {
          "5": {
            "10": {
              "170": {
                "6001": evTuple("EPL A", "EPL B", nowSec + 600),
                "6003": evTuple("EPL E", "EPL F", nowSec + 300),
              },
            },
          },
        },
      }),
    );
    await pm.settle();
    expect(pm.instance.getStatus().subscribedEvents).toBe(2);
    expect(
      sock2.sent.some((s) => s.includes('["subscribe"') && s.includes("6003")),
    ).toBe(true);
  });

  test("halftime frozen doc.m.tu preserves live odds history without rewinding timestamps or duplicating R2 chunks", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const h = makeDoHarness("partner-118-live", bucket);
    await h.settle();
    await h.instance.ensureRunning("live");
    const sock = sockets[0]!;

    const t0 = Date.now();
    const frozenHalftimeTu = t0 - 16 * 60_000;

    sock.dispatchMessage('451-["live.wagerTypes",{}]');
    sock.dispatchMessage(gzipTopicPayload({ "6": { n: "Spread", tp: 6 } }));
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload({
        s: {
          "2": {
            "1": {
              "6": {
                "7001": [
                  ["Duke", 0, 0, 71],
                  ["UNC", 0, 0, 72],
                  Math.floor(t0 / 1_000) - 1_800,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  { ip: true, l: false, ht: true, s: 1 },
                ],
              },
            },
          },
        },
      }),
    );

    // Initial live snapshot during halftime (frozen tu, initial tick + initial spread -4.5)
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.7001",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload(
        {
          m: { m: [63, 29], gp: 2, t: 0, tu: frozenHalftimeTu },
          c: {
            m: { "6": { r: -4.5, o: { "-4.5": [1.91, 1.91] } } },
          },
        },
        false,
        { t: t0 - 300_000 },
      ),
    );
    await h.settle();
    const flush1 = await h.instance.flushNow();
    expect(flush1.flushedRows).toBe(1);
    const liveFlush1 = h.instance.getStatus().lastLineFlush!;
    expect(liveFlush1.flushedRows).toBe(1);

    // 2 halftime odds diffs while doc.m.tu stays frozen 16 min in the past -> must NOT rewind to frozenHalftimeTu
    const tDiff1 = Date.now() - 250;
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.7001",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload(
        [
          { op: "replace", path: "/c/m/6/r", value: -5.5 },
          { op: "add", path: "/c/m/6/o/-5.5", value: [1.92, 1.9] },
        ],
        true,
        { t: tDiff1 },
      ),
    );
    await h.settle();
    await h.instance.flushNow();

    const tDiff2 = Date.now() - 100;
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.7001",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload(
        [
          { op: "replace", path: "/c/m/6/r", value: -6.5 },
          { op: "add", path: "/c/m/6/o/-6.5", value: [1.95, 1.87] },
        ],
        true,
        { t: tDiff2 },
      ),
    );
    await h.settle();
    await h.instance.flushNow();

    // All 3 line prices preserved in order with fresh timestamps (never overwritten at frozenHalftimeTu)
    const lines = h.instance.queryLines([7001], { limit: 20 });
    expect(lines.map((r) => r.line)).toEqual([-4.5, -5.5, -6.5]);
    expect(Math.min(...lines.map((r) => r.ts_ms))).toBeGreaterThanOrEqual(
      t0 - 1_000,
    );

    // Zero duplicate row IDs across consecutive R2 chunks
    const lineManifest = JSON.parse(
      bucket.objects.get("manifests/ppm-live-lines/latest")!.body,
    ) as {
      recent_chunks: Array<{ key: string }>;
    };
    const seenLineIds = new Set<string>();
    let totalLineRowsAcrossChunks = 0;
    for (const chunk of lineManifest.recent_chunks) {
      const body = bucket.objects.get(chunk.key)!.body;
      for (const line of body.trim().split("\n")) {
        const row = JSON.parse(line) as { id: string; ts_ms: number };
        expect(seenLineIds.has(row.id)).toBe(false);
        expect(row.ts_ms).toBeGreaterThanOrEqual(t0 - 1_000);
        seenLineIds.add(row.id);
        totalLineRowsAcrossChunks += 1;
      }
    }
    expect(totalLineRowsAcrossChunks).toBe(3);
  });

  test("clamps stale prematch snapshot ti.t to nowMs, eliminates redundant null-score ticks, and persists sport-aware Q1-Q4/1P-3P/REG periods", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const pm = makeDoHarness("partner-118-prematch", bucket);
    await pm.settle();
    await pm.instance.ensureRunning("prematch");
    const pmSock = sockets[0]!;

    const nowMs = Date.now();
    const futureSec = Math.floor(nowMs / 1_000) + 1_200;
    const stale15hMs = nowMs - 15 * 3_600_000;

    pmSock.dispatchMessage('451-["prematch.wagerTypes",{}]');
    pmSock.dispatchMessage(
      gzipTopicPayload({
        "1": { n: "1X2", tp: 1 },
        "5": { n: "Total", tp: 5 },
        "6": { n: "Spread", tp: 6 },
      }),
    );
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload({
        s: {
          "2": {
            "1": {
              "6": {
                "7101": [
                  ["Celtics", 0, 0, 1],
                  ["Heat", 0, 0, 2],
                  futureSec,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  { ip: false, l: false, ht: false, s: 0 },
                ],
              },
            },
          },
          "4": {
            "1": {
              "10": {
                "7102": [
                  ["Panthers", 0, 0, 3],
                  ["Red Wings", 0, 0, 4],
                  futureSec + 60,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  { ip: false, l: false, ht: false, s: 0 },
                ],
              },
            },
          },
        },
      }),
    );

    // Basketball 7101: initial snapshot carries 15-hour-old ti.t + null scoreboard + s1/s2 quarters
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.7101",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload(
        {
          m: null,
          c: {
            m: { "5": { r: 221.5, o: { "221.5": [1.91, 1.91] } } },
            s1: { "6": { r: -1.5, o: { "-1.5": [1.9, 1.92] } } },
            s4: { "5": { r: 53.5, o: { "53.5": [1.88, 1.94] } } },
          },
        },
        false,
        { t: stale15hMs },
      ),
    );

    // Follow with 5 odds-only diffs -> must NOT spam null-score rows into ppm_live_ticks
    for (let i = 1; i <= 5; i++) {
      const nextLine = 221.5 + i * 0.5;
      pmSock.dispatchMessage(
        `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.7101",{}]`,
      );
      pmSock.dispatchMessage(
        gzipTopicPayload(
          [
            { op: "replace", path: "/c/m/5/r", value: nextLine },
            {
              op: "add",
              path: `/c/m/5/o/${nextLine}`,
              value: [1.9, 1.92],
            },
          ],
          true,
          { t: Date.now() },
        ),
      );
    }

    // Lock toggle l: true writes exactly 1 blocked tick, repeated l: true is deduplicated
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload(
        [{ op: "replace", path: "/s/2/1/6/7101/12/l", value: true }],
        true,
        { t: Date.now() },
      ),
    );
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload(
        [{ op: "replace", path: "/s/2/1/6/7101/12/l", value: true }],
        true,
        { t: Date.now() },
      ),
    );

    // Hockey 7102: h1 -> REG, s1..s3 -> 1P..3P
    pmSock.dispatchMessage(
      `451-["prematch.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.7102",{}]`,
    );
    pmSock.dispatchMessage(
      gzipTopicPayload(
        {
          m: null,
          c: {
            m: { "5": { r: 6.5, o: { "6.5": [1.95, 1.87] } } },
            h1: { "6": { r: -0.5, o: { "-0.5": [1.78, 2.04] } } },
            s1: { "6": { r: -0.5, o: { "-0.5": [2.4, 1.6] } } },
            s2: { "5": { r: 1.5, o: { "1.5": [1.75, 2.08] } } },
            s3: { "5": { r: 1.5, o: { "1.5": [1.85, 1.95] } } },
          },
        },
        false,
        { t: stale15hMs },
      ),
    );
    await pm.settle();

    // Only 2 ticks for 7101 (initial observation + l=true transition), stamped near nowMs (not stale15hMs!)
    const ticks7101 = pm.instance.queryTicks([7101], undefined, undefined, 50);
    expect(ticks7101).toHaveLength(2);
    expect(Math.min(...ticks7101.map((t) => t.ts_ms))).toBeGreaterThanOrEqual(
      nowMs - 1_000,
    );
    expect(ticks7101.map((t) => t.is_blocked)).toEqual([0, 1]);

    // All 5 odds updates STILL persisted for 7101, and Basketball periods normalized to FG/Q1/Q4
    const lines7101 = pm.instance.queryLines([7101], { limit: 50 });
    expect(lines7101.filter((l) => l.period_kind === "FG")).toHaveLength(6);
    expect([...new Set(lines7101.map((l) => l.period_kind))].sort()).toEqual([
      "FG",
      "Q1",
      "Q4",
    ]);

    // Hockey periods normalized strictly to FG, REG, 1P, 2P, 3P (never H1 or S1..S3)
    const lines7102 = pm.instance.queryLines([7102], { limit: 50 });
    expect([...new Set(lines7102.map((l) => l.period_kind))].sort()).toEqual([
      "1P",
      "2P",
      "3P",
      "FG",
      "REG",
    ]);
  });

  test("live heartbeat dedupes within 15s, preserves evaluateBet 30s non-stall, skips /m-only line scans, and EXPLAIN QUERY PLAN flush has zero TEMP B-TREE", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const h = makeDoHarness("partner-118-live", bucket);
    await h.settle();
    await h.instance.ensureRunning("live");
    const sock = sockets[0]!;

    const t0 = Date.now() - 40_000;
    sock.dispatchMessage('451-["live.wagerTypes",{}]');
    sock.dispatchMessage(gzipTopicPayload({ "5": { n: "Total", tp: 5 } }));
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventData",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload({
        s: {
          "5": {
            "10": {
              "170": {
                "7201": [
                  ["Arsenal", 0, 0, 1],
                  ["Chelsea", 0, 0, 2],
                  Math.floor(t0 / 1_000) - 600,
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
                ],
              },
            },
          },
        },
      }),
    );

    // Initial live snapshot
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.7201",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload(
        {
          m: { m: [1, 0], gp: 1, t: 1_200, tu: t0 },
          c: { m: { "5": { r: 2.5, o: { "2.5": [1.9, 1.9] } } } },
        },
        false,
        { t: t0 },
      ),
    );
    await h.settle();
    const initialTickTs = h.instance.queryTicks(
      [7201],
      undefined,
      undefined,
      5,
    )[0]!.ts_ms;

    // 1. /m-only clock tick -> writes tick, skips line extraction completely (1 line total remains)
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.7201",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload(
        [
          { op: "replace", path: "/m/t", value: 1_201 },
          { op: "replace", path: "/m/tu", value: initialTickTs + 1_000 },
        ],
        true,
        { t: initialTickTs + 1_000 },
      ),
    );

    // 2. Identical-state odds diff 2s later (<15s) -> updates line tick, dedupes identical live tick
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.7201",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload(
        [
          { op: "replace", path: "/c/m/5/r", value: 2.75 },
          { op: "add", path: "/c/m/5/o/2.75", value: [1.95, 1.85] },
        ],
        true,
        { t: initialTickTs + 3_000 },
      ),
    );

    // 3. Identical-state odds diff 16s after last written tick (>=15s heartbeat) -> MUST write heartbeat tick
    const placedMs = initialTickTs + 22_000;
    sock.dispatchMessage(
      `451-["live.main.${PPM_DEFAULT_LINE_SET}.eventCoefficients.7201",{}]`,
    );
    sock.dispatchMessage(
      gzipTopicPayload(
        [
          { op: "replace", path: "/c/m/5/r", value: 3.0 },
          { op: "add", path: "/c/m/5/o/3", value: [2.0, 1.82] },
        ],
        true,
        { t: initialTickTs + 17_000 },
      ),
    );
    await h.settle();

    // Ticks: initial (t0/now), clock tick (+1s), heartbeat (+17s -> clamped or >15s), skipping +3s duplicate!
    const allTicks = h.instance.queryTicks([7201], undefined, undefined, 20);
    expect(allTicks).toHaveLength(3);
    expect(h.instance.queryLines([7201], { limit: 20 })).toHaveLength(3);

    // evaluateBet placed 22s after initialTickTs sees the 17s heartbeat tick (<30s window) -> no false FEED_STALL_AT_PLACEMENT
    const audit = h.instance.evaluateBet({
      eventId: 7201,
      placedMs,
      acceptedMs: placedMs + 3_000,
    });
    expect(audit.feedStallAtPlacement).toBe(false);

    // Flush queries execute via covering index with zero USE TEMP B-TREE
    const liveFlushPlan = inspectSqliteReadOnly(
      h.sql,
      "explain",
      `SELECT event_id, ts_ms, sport_id, league_id, home_score, away_score,
              period, clock_sec, is_blocked, score_changed, source_topic, raw_sha256
       FROM ppm_live_ticks
       WHERE flushed = 0
       ORDER BY ts_ms ASC
       LIMIT ?`,
      [2_000],
    );
    const lineFlushPlan = inspectSqliteReadOnly(
      h.sql,
      "explain",
      `SELECT event_id, ts_ms, line_set, flavor, sport_id, league_id,
              market_id, market_kind, period_kind, line, odds_a, odds_b,
              is_closing, source_topic, raw_sha256
       FROM ppm_line_ticks
       WHERE flushed = 0
       ORDER BY ts_ms ASC
       LIMIT ?`,
      [2_000],
    );
    if (liveFlushPlan.mode !== "explain" || lineFlushPlan.mode !== "explain") {
      throw new Error("expected explain mode");
    }
    expect(
      liveFlushPlan.plan.map((r) => String(r.detail ?? "")).join(" | "),
    ).not.toContain("USE TEMP B-TREE");
    expect(
      lineFlushPlan.plan.map((r) => String(r.detail ?? "")).join(" | "),
    ).not.toContain("USE TEMP B-TREE");
  });

  test("throttles pruneExpiredTicks to flush cadence and retains flushed closing lines for 7 days while expiring >7d", async () => {
    const bucket = new RuntimeCasR2Bucket();
    const h = makeDoHarness("partner-118-prematch", bucket);
    await h.settle();
    await h.instance.ensureRunning("prematch");
    await h.instance.flushNow();

    const nowMs = Date.now();
    const twoDaysOld = nowMs - 2 * 24 * 3_600_000;
    const eightDaysOld = nowMs - 8 * 24 * 3_600_000;

    // Seed flushed non-closing (2d -> expired at 24h), flushed closing (2d -> retained 7d, 8d -> expired), and unflushed closing (8d -> never pruned)
    h.db.run(
      `INSERT INTO ppm_line_ticks
       (event_id, ts_ms, line_set, flavor, sport_id, league_id, market_id, market_kind, period_kind, line, odds_a, odds_b, is_closing, source_topic, raw_sha256, flushed)
       VALUES
       (8101, ?, '${PPM_DEFAULT_LINE_SET}', 'prematch', 2, 6, 5, 'TOTAL', 'FG', 210.5, 1.9, 1.9, 0, 't', 'a', 1),
       (8102, ?, '${PPM_DEFAULT_LINE_SET}', 'prematch', 2, 6, 5, 'TOTAL', 'FG', 211.5, 1.9, 1.9, 1, 't', 'b', 1),
       (8103, ?, '${PPM_DEFAULT_LINE_SET}', 'prematch', 2, 6, 5, 'TOTAL', 'FG', 212.5, 1.9, 1.9, 1, 't', 'c', 1),
       (8104, ?, '${PPM_DEFAULT_LINE_SET}', 'prematch', 2, 6, 5, 'TOTAL', 'FG', 213.5, 1.9, 1.9, 1, 't', 'd', 0)`,
      [twoDaysOld, twoDaysOld, eightDaysOld, eightDaysOld],
    );

    // First alarm runs pruneExpiredTicks (lastPruneNs === null)
    await h.instance.alarm();
    expect(
      h.instance
        .queryLines([8101, 8102, 8103, 8104])
        .map((r) => r.event_id)
        .sort((a, b) => a - b),
    ).toEqual([8102, 8104]);

    // Immediate second alarm within flushIntervalMs (60s) throttles pruneExpiredTicks (2d closing row 8105 is NOT re-scanned if added as expired 8d flushed)
    h.db.run(
      `INSERT INTO ppm_line_ticks
       (event_id, ts_ms, line_set, flavor, sport_id, league_id, market_id, market_kind, period_kind, line, odds_a, odds_b, is_closing, source_topic, raw_sha256, flushed)
       VALUES (8105, ?, '${PPM_DEFAULT_LINE_SET}', 'prematch', 2, 6, 5, 'TOTAL', 'FG', 214.5, 1.9, 1.9, 0, 't', 'e', 1)`,
      [twoDaysOld],
    );
    await h.instance.alarm();
    expect(h.instance.queryLines([8105])).toHaveLength(1);
  });
});
