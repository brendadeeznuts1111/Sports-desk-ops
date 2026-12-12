/**
 * SQLite-backed Durable Object (`PpmLiveTicksCollectorDO`) that streams Ganchrow Partner 118 live
 * game ticks anonymously from `wss://pandora.ganchrow.com`, persists `(event_id, ts_ms)` into DO
 * SQLite, auto-unsubscribes settled events, flushes immutable chunks to R2 via ETag CAS, and
 * serves real-time bet anomaly evaluations.
 *
 * Invariants:
 *  - `blockConcurrencyWhile` is ONLY used in the constructor for synchronous SQLite DDL (never
 *    across `fetch()` or external WebSocket I/O).
 *  - `MonotonicClock.nowNs()` drives heartbeat timeouts, reconnect backoff, and flush intervals;
 *    `WallClock.nowMs()` stamps event `ts_ms` and R2 publish metadata.
 *  - Zero manager credentials: anonymous `partnerId: "118"`, `flavor: "live"`.
 *  - Lazy `crypto.getRandomValues` (only inside runtime methods, never at module scope).
 *
 * @file workers/ppm-live-ticks/src/collector_do.ts
 */

import { DurableObject } from "cloudflare:workers";

import {
  computeReconnectBackoffMs,
  cronFreshness,
  type CronFreshness,
  defaultMonotonicClock,
  defaultWallClock,
  elapsedMsFromNs,
  lazyRandomHex,
  parseCronStamp,
} from "./clocks.ts";
import {
  flushCatalogSnapshotToR2,
  flushLineTicksBatchToR2,
  flushTicksBatchToR2,
  PPM_CATALOG_PREMATCH_MANIFEST_KEY,
  type FlushCatalogResult,
  type FlushTicksResult,
  type PpmCatalogEventItem,
  type PpmCatalogLeagueItem,
  type PpmCatalogMarketItem,
  type PpmCatalogSnapshot,
  type PpmCatalogSportItem,
  type PpmLineTickRecord,
  type PpmTickRecord,
  type PpmTicksTaxonomy,
} from "./r2_cas_flush.ts";
import {
  applyJsonPatchInPlace,
  decodeSpandoraFrame,
  EVENT_DATA_LOCK_RE,
  EVENT_DATA_REMOVE_RE,
  eventDataTopicForFlavor,
  extractLeagueCatalog,
  extractLiveEventsFromEventData,
  extractMarketCatalogFromWagerTypes,
  extractMarketLinesFromCoefficients,
  extractScoreSnapshot,
  extractSportCatalog,
  inspectCoefficientsPatch,
  liveCoefficientsTopic,
  PPM_DEFAULT_LINE_SET,
  PpmPendingCatalogQueue,
  PpmTopicWagerTypeStore,
  parseBinaryAttachmentTopic,
  parsePpmWagerTypeCatalog,
  resolvePpmFrameTsMs,
  resolvePpmScoreTickTsMs,
  selectTargetSubscriptionEvents,
  topicFlavorFromPpmTopic,
  type LiveEventMeta,
  type PpmFeedFlavor,
  type PpmMarketKind,
  type PpmMarketShapeCounters,
  type PpmMarketShapeLogEvent,
} from "./spandora_wire.ts";
import {
  ANALYZE_INTERVAL_MS,
  inspectSqliteReadOnly,
  shouldAnalyze,
  type SqliteInspectRequest,
} from "./sqlite_inspect.ts";

export type PpmLeagueRow = {
  readonly league_id: number;
  readonly name: string | null;
  readonly slug: string | null;
  readonly updated_at_ms: number;
};

export type PpmSportRow = {
  readonly sport_id: number;
  readonly name: string;
  readonly sort_order: number | null;
  readonly period_order: string | null;
  readonly updated_at_ms: number;
};

export type PpmWagerTypeRow = {
  readonly market_id: number;
  readonly name: string | null;
  readonly short_name: string | null;
  readonly tp: number | null;
  readonly mc_id: number | null;
  readonly mc_name: string | null;
  readonly codec: string;
  readonly line_subtype: string | null;
  readonly is_standard_line: number;
  readonly is_binary_packed: number;
  readonly is_destroyed: number;
  readonly flavor_divergent: number;
  readonly updated_at_ms: number;
};

export type PpmEventRow = {
  readonly event_id: number;
  readonly sport_id: number;
  readonly league_id: number;
  readonly team1: string | null;
  readonly team2: string | null;
  readonly team1_id: number | null;
  readonly team2_id: number | null;
  readonly start_time_unix: number | null;
  readonly in_play: number;
  readonly updated_at_ms: number;
};

export type PpmEnrichedTickRecord = PpmTickRecord & {
  readonly league_name: string | null;
  readonly league_slug: string | null;
  readonly sport_name: string | null;
  readonly team1: string | null;
  readonly team2: string | null;
};

export interface BetAnomalyEvaluationInput {
  readonly eventId: number;
  readonly placedMs: number;
  readonly acceptedMs: number;
  readonly snipeThresholdMs?: number;
  readonly stallWindowMs?: number;
}

export interface BetAnomalyEvaluation {
  readonly eventId: number;
  readonly placedMs: number;
  readonly acceptedMs: number;
  readonly ticksInspected: number;
  readonly timeUntilScoreMs: number | null;
  readonly scoreDuringDelay: boolean;
  readonly acceptedWhileBlocked: boolean;
  readonly feedStallAtPlacement: boolean;
  readonly flags: readonly string[];
}

export interface CollectorStatus {
  readonly instanceId: string;
  readonly flavor: PpmFeedFlavor;
  readonly taxonomy: PpmTicksTaxonomy;
  readonly connected: boolean;
  readonly running: boolean;
  readonly leaguesCount: number;
  readonly sportsCount: number;
  readonly marketsCount: number;
  readonly eventsCount: number;
  readonly subscribedEvents: number;
  readonly unsubscribedCount: number;
  readonly textFramesReceived: number;
  readonly binaryFramesReceived: number;
  readonly lastTextFramePrefix: string | null;
  readonly framesReceived: number;
  readonly ticksStoredTotal: number;
  readonly ticksUnflushed: number;
  readonly lineTicksStoredTotal: number;
  readonly lineTicksUnflushed: number;
  readonly closingLinesStoredTotal: number;
  readonly reconnectAttempts: number;
  readonly lastHeartbeatAgeMs: number | null;
  /** Wall-clock ms of the last cron watchdog (`scheduled()`) run, or null if never. */
  readonly lastCronMs: number | null;
  readonly cronFreshness: CronFreshness;
  readonly lastTickTsMs: number | null;
  readonly lastFlush: FlushTicksResult | null;
  readonly lastLineFlush: FlushTicksResult | null;
  readonly lastCatalogFlush: FlushCatalogResult | null;
  readonly lastCatalogError: string | null;
  readonly lastError: string | null;
}

const ALARM_INTERVAL_MS = 15_000;
const HEARTBEAT_STALE_MS = 45_000;
const LIVE_TICK_HEARTBEAT_MS = 15_000;
const CLOSING_LINE_MIN_RETENTION_MS = 7 * 24 * 3_600_000;
const MAX_FLUSH_BATCH = 2_000;
const MAX_FLUSH_BATCHES_PER_RUN = 5;
const MAX_PENDING_LINE_EXTRACTIONS = 500;

interface ScoreState {
  home: number | null;
  away: number | null;
  isBlocked: boolean;
  sportId: number;
  leagueId: number;
  startTimeUnix: number | null;
  lastTickTsMs: number | null;
  lastTickStateSig: string | null;
  lastLineTsMs: number | null;
}

interface PreparedMarketLineWrite {
  readonly sigKey: string;
  readonly sigVal: string;
  readonly marketId: number;
  readonly marketKind: PpmMarketKind;
  readonly periodKind: string;
  readonly line: number | null;
  readonly oddsA: number | null;
  readonly oddsB: number | null;
}

interface PendingLineExtraction {
  readonly eventId: number;
  readonly doc: Record<string, unknown>;
  readonly tsMs: number;
  readonly state: ScoreState;
  readonly topic: string;
  readonly rawSha256: string;
  readonly isClosing: boolean;
  readonly dedupeKey: string;
}

export class PpmLiveTicksCollectorDO extends DurableObject<Env> {
  private instanceId: string | null = null;
  private flavor: PpmFeedFlavor = "live";
  private ws: WebSocket | null = null;
  private running = false;
  private connected = false;
  private pendingBinaryTopic: string | null = null;
  private eventDataDoc: Record<string, unknown> = {};
  private eventDataReady = false;
  private coeffDocs = new Map<number, Record<string, unknown>>();
  private readonly wagerTypeStore = new PpmTopicWagerTypeStore();
  private readonly pendingLineExtractions =
    new PpmPendingCatalogQueue<PendingLineExtraction>(
      MAX_PENDING_LINE_EXTRACTIONS,
    );
  private lastShapeCounters: PpmMarketShapeCounters | null = null;
  private loggedMissingTpMarketIds = new Set<number>();
  private lastLineSignature = new Map<string, string>();
  private subscribedIds = new Set<number>();
  private eventState = new Map<number, ScoreState>();

  // Monotonic timers (`bigint` nanoseconds) — never mixed with wall-clock `Date.now()`!
  private lastHeartbeatNs: bigint | null = null;
  private lastFlushNs: bigint | null = null;
  private lastPruneNs: bigint | null = null;
  private lastCatalogFlushNs: bigint | null = null;
  private nextReconnectAfterNs: bigint | null = null;

  private textFramesReceived = 0;
  private binaryFramesReceived = 0;
  private lastTextFramePrefix: string | null = null;
  private framesReceived = 0;
  private unsubscribedCount = 0;
  private reconnectAttempts = 0;
  private lastFlush: FlushTicksResult | null = null;
  private lastLineFlush: FlushTicksResult | null = null;
  private lastCatalogFlush: FlushCatalogResult | null = null;
  private lastCatalogError: string | null = null;
  private catalogTaxonomyDirty = false;
  private catalogEventsDirty = false;
  private catalogRevision = 0;
  private lastError: string | null = null;
  private wsMessageChain: Promise<void> = Promise.resolve();
  private flushInFlight: Promise<FlushTicksResult> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS ppm_live_ticks (
          event_id INTEGER NOT NULL,
          ts_ms INTEGER NOT NULL,
          sport_id INTEGER NOT NULL DEFAULT 0,
          league_id INTEGER NOT NULL DEFAULT 0,
          home_score INTEGER,
          away_score INTEGER,
          period INTEGER,
          clock_sec INTEGER,
          is_blocked INTEGER NOT NULL DEFAULT 0,
          score_changed INTEGER NOT NULL DEFAULT 0,
          source_topic TEXT NOT NULL,
          raw_sha256 TEXT NOT NULL,
          flushed INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (event_id, ts_ms)
        );
        CREATE INDEX IF NOT EXISTS idx_ppm_live_ticks_flushed
          ON ppm_live_ticks (flushed, ts_ms);
        CREATE INDEX IF NOT EXISTS idx_ppm_live_ticks_ts
          ON ppm_live_ticks (ts_ms);
        CREATE TABLE IF NOT EXISTS ppm_line_ticks (
          event_id INTEGER NOT NULL,
          ts_ms INTEGER NOT NULL,
          line_set TEXT NOT NULL,
          flavor TEXT NOT NULL,
          sport_id INTEGER NOT NULL DEFAULT 0,
          league_id INTEGER NOT NULL DEFAULT 0,
          market_id INTEGER NOT NULL,
          market_kind TEXT NOT NULL,
          period_kind TEXT NOT NULL,
          line REAL,
          odds_a REAL,
          odds_b REAL,
          is_closing INTEGER NOT NULL DEFAULT 0,
          source_topic TEXT NOT NULL,
          raw_sha256 TEXT NOT NULL,
          flushed INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (event_id, market_id, period_kind, ts_ms, is_closing)
        );
        CREATE INDEX IF NOT EXISTS idx_ppm_line_ticks_lookup
          ON ppm_line_ticks (event_id, market_kind, period_kind, ts_ms);
        CREATE INDEX IF NOT EXISTS idx_ppm_line_ticks_flushed
          ON ppm_line_ticks (flushed, ts_ms);
        CREATE TABLE IF NOT EXISTS ppm_leagues (
          league_id INTEGER PRIMARY KEY,
          name TEXT,
          slug TEXT,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ppm_sports (
          sport_id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          sort_order INTEGER,
          period_order TEXT,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ppm_wager_types (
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
          flavor_divergent INTEGER NOT NULL DEFAULT 0,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ppm_events (
          event_id INTEGER PRIMARY KEY,
          sport_id INTEGER NOT NULL,
          league_id INTEGER NOT NULL,
          team1 TEXT,
          team2 TEXT,
          team1_id INTEGER,
          team2_id INTEGER,
          start_time_unix INTEGER,
          in_play INTEGER NOT NULL DEFAULT 0,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ppm_events_sport_start
          ON ppm_events (sport_id, start_time_unix);
        CREATE INDEX IF NOT EXISTS idx_ppm_events_start
          ON ppm_events (start_time_unix);
        CREATE INDEX IF NOT EXISTS idx_ppm_events_inplay_updated
          ON ppm_events (in_play, updated_at_ms);
        CREATE TABLE IF NOT EXISTS collector_meta (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        );
      `);
      const wagerCols = this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(ppm_wager_types)")
        .toArray();
      if (!wagerCols.some((c) => c.name === "flavor_divergent")) {
        this.ctx.storage.sql.exec(
          "ALTER TABLE ppm_wager_types ADD COLUMN flavor_divergent INTEGER NOT NULL DEFAULT 0",
        );
      }
      const storedFlavor = this.ctx.storage.sql
        .exec<{ v: string }>("SELECT v FROM collector_meta WHERE k = 'flavor'")
        .toArray()[0]?.v;
      if (storedFlavor === "prematch" || storedFlavor === "live") {
        this.flavor = storedFlavor;
      } else {
        this.flavor =
          this.ctx.id.name === "partner-118-prematch" ? "prematch" : "live";
      }
      const storedRunning = this.ctx.storage.sql
        .exec<{ v: string }>("SELECT v FROM collector_meta WHERE k = 'running'")
        .toArray()[0]?.v;
      if (storedRunning === "1") {
        this.running = true;
      }
    });
  }

  private getInstanceId(): string {
    if (this.instanceId === null) {
      // Lazy Web Crypto generation — never executed at module scope.
      this.instanceId = `do-${lazyRandomHex(6)}`;
    }
    return this.instanceId;
  }

  private getTaxonomy(): PpmTicksTaxonomy {
    const partnerId = Number(this.env.PARTNER_ID || "118");
    return {
      office: "buckeye",
      supplier: "ganchrow",
      partnerId: Number.isFinite(partnerId) ? partnerId : 118,
      endpoint: "ppm-live-ticks",
      provenance: "live_api",
    };
  }

  private getLineSet(): string {
    return this.env.PPM_LINE_SET?.trim() || PPM_DEFAULT_LINE_SET;
  }

  private getMaxSubscribedEvents(): number {
    const parsed = Number(this.env.MAX_SUBSCRIBED_EVENTS || "250");
    return Number.isFinite(parsed) && parsed > 0
      ? Math.min(500, Math.trunc(parsed))
      : 250;
  }

  private getFlushIntervalMs(): number {
    const parsed = Number(this.env.FLUSH_INTERVAL_SEC || "60");
    return Number.isFinite(parsed) && parsed >= 10
      ? Math.trunc(parsed) * 1_000
      : 60_000;
  }

  private getCatalogEventFlushIntervalMs(): number {
    const raw = this.env.CATALOG_EVENT_FLUSH_INTERVAL_SEC?.trim();
    if (!raw) return 900_000;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return 900_000;
    return Math.min(86_400, Math.trunc(parsed)) * 1_000;
  }

  private getRetentionMs(): number {
    const parsed = Number(this.env.RETENTION_HOURS || "24");
    const hours =
      Number.isFinite(parsed) && parsed >= 1 ? Math.min(168, parsed) : 24;
    return Math.trunc(hours * 3_600_000);
  }

  private logStructured(
    level: "info" | "error",
    message: string,
    extra: Record<string, unknown> = {},
  ): void {
    const payload = JSON.stringify({
      service: "ppm-live-ticks",
      instanceId: this.getInstanceId(),
      message,
      ts: new Date(defaultWallClock.nowMs()).toISOString(),
      ...extra,
    });
    if (level === "error") {
      console.error(payload);
    } else {
      console.log(payload);
    }
  }

  /** Record a cron watchdog (`scheduled()`) run for `/health` observability. */
  noteCronRun(): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO collector_meta (k, v) VALUES ('last_cron_ms', ?)",
      String(defaultWallClock.nowMs()),
    );
  }

  /** Start or maintain the outbound Pandora Socket.IO collector and schedule the alarm watchdog. */
  async ensureRunning(flavor?: PpmFeedFlavor): Promise<CollectorStatus> {
    if (flavor) {
      this.flavor = flavor;
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO collector_meta (k, v) VALUES ('flavor', ?)",
        flavor,
      );
    }
    this.running = true;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO collector_meta (k, v) VALUES ('running', '1')",
    );
    await this.connectIfNeeded();
    await this.scheduleNextAlarm();
    return this.getStatus();
  }

  /** Gracefully stop the outbound WebSocket collector (does not drop stored SQLite ticks). */
  async stopCollector(): Promise<CollectorStatus> {
    this.running = false;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO collector_meta (k, v) VALUES ('running', '0')",
    );
    this.closeSocket("operator_stop");
    await this.ctx.storage.deleteAlarm();
    return this.getStatus();
  }

  /** Force DO isolate eviction so the next request boots cleanly on the latest deployed version. */
  async resetIsolate(): Promise<void> {
    this.running = false;
    this.closeSocket("operator_reset");
    await this.ctx.storage.deleteAlarm();
    this.ctx.abort("operator_reset");
  }

  /** Alarm watchdog: verifies WebSocket liveness (monotonic), flushes R2 CAS batches, prunes old ticks. */
  async alarm(): Promise<void> {
    if (!this.running) return;
    const nowNs = defaultMonotonicClock.nowNs();

    if (
      this.connected &&
      this.lastHeartbeatNs !== null &&
      elapsedMsFromNs(this.lastHeartbeatNs, nowNs) > HEARTBEAT_STALE_MS
    ) {
      this.logStructured(
        "error",
        "pandora heartbeat stale; forcing reconnect",
        {
          staleMs: Math.round(elapsedMsFromNs(this.lastHeartbeatNs, nowNs)),
        },
      );
      this.closeSocket("heartbeat_stale");
    }

    if (!this.connected) {
      if (
        this.nextReconnectAfterNs === null ||
        nowNs >= this.nextReconnectAfterNs
      ) {
        await this.connectIfNeeded();
      }
    }

    const flushDue =
      this.lastFlushNs === null ||
      elapsedMsFromNs(this.lastFlushNs, nowNs) >= this.getFlushIntervalMs();
    if (flushDue) {
      try {
        await this.flushNow();
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.logStructured("error", "r2 cas flush failed", {
          error: this.lastError,
        });
      }
      this.rebalancePrematchSubscriptions(defaultWallClock.nowMs());
    }

    const pruneDue =
      this.lastPruneNs === null ||
      elapsedMsFromNs(this.lastPruneNs, nowNs) >= this.getFlushIntervalMs();
    if (pruneDue) {
      this.pruneExpiredTicks();
      this.lastPruneNs = defaultMonotonicClock.nowNs();
    }
    await this.scheduleNextAlarm();
  }

  private async scheduleNextAlarm(): Promise<void> {
    await this.ctx.storage.setAlarm(
      defaultWallClock.nowMs() + ALARM_INTERVAL_MS,
    );
  }

  private makeEventState(
    prev: ScoreState | undefined,
    overrides: Partial<ScoreState> &
      Pick<ScoreState, "sportId" | "leagueId" | "isBlocked">,
  ): ScoreState {
    return {
      home: overrides.home ?? prev?.home ?? null,
      away: overrides.away ?? prev?.away ?? null,
      isBlocked: overrides.isBlocked,
      sportId: overrides.sportId,
      leagueId: overrides.leagueId,
      startTimeUnix: overrides.startTimeUnix ?? prev?.startTimeUnix ?? null,
      lastTickTsMs: overrides.lastTickTsMs ?? prev?.lastTickTsMs ?? null,
      lastTickStateSig:
        overrides.lastTickStateSig ?? prev?.lastTickStateSig ?? null,
      lastLineTsMs: overrides.lastLineTsMs ?? prev?.lastLineTsMs ?? null,
    };
  }

  private static buildTickStateSig(
    homeScore: number | null,
    awayScore: number | null,
    period: number | null,
    clockSec: number | null,
    isBlocked: boolean,
  ): string {
    return `${homeScore ?? ""}|${awayScore ?? ""}|${period ?? ""}|${clockSec ?? ""}|${isBlocked ? 1 : 0}`;
  }

  private closeSocket(reason: string): void {
    const sock = this.ws;
    this.ws = null;
    this.connected = false;
    this.eventDataReady = false;
    this.pendingBinaryTopic = null;
    if (sock) {
      try {
        sock.close(1000, reason);
      } catch {
        // ignore: websocket close race on disconnect
      }
    }
  }

  private async connectIfNeeded(): Promise<void> {
    if (this.connected && this.ws !== null) return;
    const rawUrl =
      this.env.PPM_FEED_URL?.trim() ||
      "wss://pandora.ganchrow.com/socket.io/?EIO=4&transport=websocket";
    const httpUpgradeUrl = rawUrl
      .replace(/^wss:/i, "https:")
      .replace(/^ws:/i, "http:");

    try {
      const resp = await fetch(httpUpgradeUrl, {
        headers: {
          Upgrade: "websocket",
          Origin: "https://ppm.sportswidgets.pro",
        },
      });
      const sock = resp.webSocket;
      if (!sock) {
        throw new Error(`pandora upgrade failed with HTTP ${resp.status}`);
      }
      this.ws = sock;
      this.connected = true;
      this.eventDataDoc = {};
      this.eventDataReady = false;
      this.reconnectAttempts = 0;
      this.nextReconnectAfterNs = null;
      this.lastHeartbeatNs = defaultMonotonicClock.nowNs();
      this.lastError = null;
      this.subscribedIds.clear();
      this.coeffDocs.clear();
      this.lastLineSignature.clear();
      this.eventState.clear();
      this.loggedMissingTpMarketIds.clear();
      this.pendingLineExtractions.clearNonClosing();
      this.wsMessageChain = Promise.resolve();

      sock.addEventListener("message", (evt: MessageEvent) => {
        this.wsMessageChain = this.wsMessageChain
          .then(async () => {
            if (this.ws !== sock) return;
            await this.handleWsMessage(evt.data);
          })
          .catch((err) => {
            this.lastError = err instanceof Error ? err.message : String(err);
            this.logStructured("error", "ws message handler failed", {
              error: this.lastError,
            });
          });
        this.ctx.waitUntil(this.wsMessageChain);
      });
      sock.addEventListener("close", (evt: CloseEvent) => {
        if (this.ws !== sock) return;
        this.handleWsDisconnect(`close:${evt.code}`);
      });
      sock.addEventListener("error", () => {
        if (this.ws !== sock) return;
        this.handleWsDisconnect("socket_error");
      });
      sock.accept();

      this.logStructured("info", "pandora websocket connected", {
        url: rawUrl,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.handleWsDisconnect(message);
    }
  }

  private handleWsDisconnect(reason: string): void {
    this.ws = null;
    this.connected = false;
    this.eventDataReady = false;
    this.pendingBinaryTopic = null;
    this.pendingLineExtractions.clearNonClosing();
    this.lastError = reason;
    const backoffMs = computeReconnectBackoffMs(this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.nextReconnectAfterNs =
      defaultMonotonicClock.nowNs() + BigInt(backoffMs) * 1_000_000n;
    this.logStructured("error", "pandora websocket disconnected", {
      reason,
      reconnectAttempts: this.reconnectAttempts,
      backoffMs,
    });
  }

  private sendText(payload: string): void {
    if (!this.ws || !this.connected) return;
    try {
      this.ws.send(payload);
    } catch (err) {
      this.handleWsDisconnect(err instanceof Error ? err.message : String(err));
    }
  }

  private async handleWsMessage(data: unknown): Promise<void> {
    this.lastHeartbeatNs = defaultMonotonicClock.nowNs();
    if (typeof data === "string") {
      this.textFramesReceived += 1;
      if (data !== "2") {
        this.lastTextFramePrefix = data.slice(0, 64);
      }
      this.handleTextFrame(data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.binaryFramesReceived += 1;
      await this.handleBinaryFrame(new Uint8Array(data));
      return;
    }
    if (ArrayBuffer.isView(data)) {
      this.binaryFramesReceived += 1;
      await this.handleBinaryFrame(
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      );
      return;
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      this.binaryFramesReceived += 1;
      await this.handleBinaryFrame(new Uint8Array(await data.arrayBuffer()));
    }
  }

  private handleTextFrame(frame: string): void {
    if (frame === "2") {
      this.sendText("3");
      return;
    }
    if (frame.startsWith("0{")) {
      this.sendText("40");
      return;
    }
    if (frame.startsWith("40")) {
      const partnerId = String(this.getTaxonomy().partnerId);
      this.sendText(
        `42["setSocketMetadata",${JSON.stringify({ partnerId, flavor: this.flavor })}]`,
      );
      return;
    }
    if (frame.includes("socketMetadataSet")) {
      const eventDataTopic = eventDataTopicForFlavor(
        this.getLineSet(),
        this.flavor,
      );
      this.sendText(
        `42["subscribe",${JSON.stringify([
          "live.wagerTypes",
          "prematch.wagerTypes",
          eventDataTopic,
          "live.leagues",
          "prematch.leagues",
          "live.sports",
          "prematch.sports",
        ])}]`,
      );
      return;
    }
    const topic = parseBinaryAttachmentTopic(frame);
    if (topic !== null) {
      this.pendingBinaryTopic = topic;
    }
  }

  private async handleBinaryFrame(rawBytes: Uint8Array): Promise<void> {
    const topic = this.pendingBinaryTopic;
    this.pendingBinaryTopic = null;
    if (!topic) return;

    // Strip optional Engine.IO binary message prefix byte (0x04) before gzip magic (0x1f 0x8b)
    const bytes =
      rawBytes.byteLength >= 3 &&
      rawBytes[0] === 0x04 &&
      rawBytes[1] === 0x1f &&
      rawBytes[2] === 0x8b
        ? rawBytes.subarray(1)
        : rawBytes;

    this.framesReceived += 1;
    const decoded = await decodeSpandoraFrame(bytes);
    const nowMs = defaultWallClock.nowMs();
    const lineSet = this.getLineSet();
    const eventDataTopic = eventDataTopicForFlavor(lineSet, this.flavor);
    const coeffPrefix = `${this.flavor}.main.${lineSet}.eventCoefficients.`;

    if (topic === "live.wagerTypes" || topic === "prematch.wagerTypes") {
      this.processWagerTypesFrame(decoded, topic, nowMs);
      return;
    }
    if (topic === "live.leagues" || topic === "prematch.leagues") {
      this.processLeaguesFrame(decoded, topic, nowMs);
      return;
    }
    if (topic === "live.sports" || topic === "prematch.sports") {
      this.processSportsFrame(decoded, topic, nowMs);
      return;
    }
    if (topic === eventDataTopic) {
      this.processEventDataFrame(decoded, topic, nowMs);
      return;
    }
    if (topic.startsWith(coeffPrefix)) {
      const eventId = Number(topic.slice(coeffPrefix.length));
      if (Number.isFinite(eventId) && eventId > 0) {
        this.processCoefficientsFrame(eventId, decoded, topic, nowMs);
      }
    }
  }

  private logShapeEvent(entry: PpmMarketShapeLogEvent): void {
    if (
      entry.event === "ppm_market_tp_missing" &&
      entry.marketIds &&
      entry.marketIds.length > 0
    ) {
      const unseen = entry.marketIds.filter(
        (id) => !this.loggedMissingTpMarketIds.has(id),
      );
      if (unseen.length === 0) return;
      for (const id of unseen) {
        this.loggedMissingTpMarketIds.add(id);
      }
      this.logStructured("info", entry.message, {
        ...entry,
        marketIds: unseen,
        count: unseen.length,
      });
      return;
    }
    this.logStructured("info", entry.message, { ...entry });
  }

  private markCatalogDirty(kind: "taxonomy" | "events"): void {
    this.catalogRevision += 1;
    if (kind === "taxonomy") {
      this.catalogTaxonomyDirty = true;
    } else {
      this.catalogEventsDirty = true;
    }
  }

  private isNearPrematchKickoff(
    startTimeUnix: number | null,
    eventSec: number,
  ): boolean {
    return (
      startTimeUnix === null ||
      (eventSec >= startTimeUnix - 1_800 && eventSec <= startTimeUnix + 7_200)
    );
  }

  private shouldFlushCatalog(forceCatalog: boolean, nowNs: bigint): boolean {
    if (this.lastCatalogFlush === null && this.hasPersistedCatalogRows()) {
      return true;
    }
    if (this.catalogTaxonomyDirty) {
      return true;
    }
    if (!this.catalogEventsDirty) {
      return false;
    }
    if (forceCatalog) {
      return true;
    }
    return (
      this.lastCatalogFlushNs === null ||
      elapsedMsFromNs(this.lastCatalogFlushNs, nowNs) >=
        this.getCatalogEventFlushIntervalMs()
    );
  }

  private extractEventsAtPatchPath(
    path: string,
  ): ReturnType<typeof extractLiveEventsFromEventData> {
    if (!path.startsWith("/")) return [];
    const segments = path.slice(1).split("/");
    if (segments.length === 0 || segments[0] !== "s") return [];
    if (segments.length === 1) {
      return extractLiveEventsFromEventData(this.eventDataDoc);
    }
    const rawS = this.eventDataDoc.s;
    if (typeof rawS !== "object" || rawS === null || Array.isArray(rawS)) {
      return [];
    }
    const sp = segments[1]!;
    if (!Object.hasOwn(rawS, sp)) return [];
    const spNode = (rawS as Record<string, unknown>)[sp];
    if (segments.length === 2) {
      return extractLiveEventsFromEventData({ s: { [sp]: spNode } });
    }
    if (
      typeof spNode !== "object" ||
      spNode === null ||
      Array.isArray(spNode)
    ) {
      return [];
    }
    const c = segments[2]!;
    if (!Object.hasOwn(spNode, c)) return [];
    const cNode = (spNode as Record<string, unknown>)[c];
    if (segments.length === 3) {
      return extractLiveEventsFromEventData({
        s: { [sp]: { [c]: cNode } },
      });
    }
    if (typeof cNode !== "object" || cNode === null || Array.isArray(cNode)) {
      return [];
    }
    const lg = segments[3]!;
    if (!Object.hasOwn(cNode, lg)) return [];
    const lgNode = (cNode as Record<string, unknown>)[lg];
    if (segments.length === 4) {
      return extractLiveEventsFromEventData({
        s: { [sp]: { [c]: { [lg]: lgNode } } },
      });
    }
    if (
      typeof lgNode !== "object" ||
      lgNode === null ||
      Array.isArray(lgNode)
    ) {
      return [];
    }
    const eid = segments[4]!;
    if (!Object.hasOwn(lgNode, eid)) return [];
    const evNode = (lgNode as Record<string, unknown>)[eid];
    return extractLiveEventsFromEventData({
      s: { [sp]: { [c]: { [lg]: { [eid]: evNode } } } },
    });
  }

  private processWagerTypesFrame(
    decoded: Awaited<ReturnType<typeof decodeSpandoraFrame>>,
    topic: string,
    nowMs: number,
  ): void {
    if (decoded.isDiff || !decoded.payload) return;
    const catalog = parsePpmWagerTypeCatalog(decoded.payload);
    if (catalog.size === 0) return;

    const flavor = topic === "live.wagerTypes" ? "live" : "prematch";
    this.wagerTypeStore.updateTopic(flavor, catalog, (entry) =>
      this.logShapeEvent(entry),
    );
    let changedRows = 0;
    if (flavor === this.flavor) {
      const resolvedRows = extractMarketCatalogFromWagerTypes(decoded.payload);
      if (resolvedRows.length > 0) {
        this.ctx.storage.transactionSync(() => {
          for (const row of resolvedRows) {
            const cur = this.ctx.storage.sql.exec(
              `INSERT INTO ppm_wager_types
               (market_id, name, short_name, tp, mc_id, mc_name, codec, line_subtype, is_standard_line, is_binary_packed, is_destroyed, updated_at_ms)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(market_id) DO UPDATE SET
                 name = COALESCE(excluded.name, ppm_wager_types.name),
                 short_name = COALESCE(excluded.short_name, ppm_wager_types.short_name),
                 tp = excluded.tp,
                 mc_id = excluded.mc_id,
                 mc_name = excluded.mc_name,
                 codec = excluded.codec,
                 line_subtype = excluded.line_subtype,
                 is_standard_line = excluded.is_standard_line,
                 is_binary_packed = excluded.is_binary_packed,
                 is_destroyed = excluded.is_destroyed,
                 updated_at_ms = excluded.updated_at_ms
               WHERE COALESCE(excluded.name, ppm_wager_types.name) IS NOT ppm_wager_types.name
                  OR COALESCE(excluded.short_name, ppm_wager_types.short_name) IS NOT ppm_wager_types.short_name
                  OR excluded.tp IS NOT ppm_wager_types.tp
                  OR excluded.mc_id IS NOT ppm_wager_types.mc_id
                  OR excluded.mc_name IS NOT ppm_wager_types.mc_name
                  OR excluded.codec IS NOT ppm_wager_types.codec
                  OR excluded.line_subtype IS NOT ppm_wager_types.line_subtype
                  OR excluded.is_standard_line IS NOT ppm_wager_types.is_standard_line
                  OR excluded.is_binary_packed IS NOT ppm_wager_types.is_binary_packed
                  OR excluded.is_destroyed IS NOT ppm_wager_types.is_destroyed`,
              row.marketId,
              row.name,
              row.shortName,
              row.tp,
              row.mcId,
              row.mcName,
              row.codec,
              row.lineSubtype,
              row.isStandardLine ? 1 : 0,
              row.isBinaryPacked ? 1 : 0,
              row.isDestroyed ? 1 : 0,
              nowMs,
            );
            changedRows += cur.rowsWritten ?? 0;
          }
        });
      }
    }
    if (
      this.wagerTypeStore.sizeFor("live") > 0 &&
      this.wagerTypeStore.sizeFor("prematch") > 0
    ) {
      const divergentList = this.wagerTypeStore.getDivergentMarketIds();
      this.ctx.storage.transactionSync(() => {
        if (divergentList.length > 0) {
          const divJson = JSON.stringify(divergentList);
          const setCur = this.ctx.storage.sql.exec(
            `UPDATE ppm_wager_types
             SET flavor_divergent = 1, updated_at_ms = ?
             WHERE market_id IN (SELECT value FROM json_each(?))
               AND flavor_divergent != 1`,
            nowMs,
            divJson,
          );
          const clearCur = this.ctx.storage.sql.exec(
            `UPDATE ppm_wager_types
             SET flavor_divergent = 0, updated_at_ms = ?
             WHERE market_id NOT IN (SELECT value FROM json_each(?))
               AND flavor_divergent != 0`,
            nowMs,
            divJson,
          );
          changedRows +=
            (setCur.rowsWritten ?? 0) + (clearCur.rowsWritten ?? 0);
        } else {
          const clearCur = this.ctx.storage.sql.exec(
            `UPDATE ppm_wager_types
             SET flavor_divergent = 0, updated_at_ms = ?
             WHERE flavor_divergent != 0`,
            nowMs,
          );
          changedRows += clearCur.rowsWritten ?? 0;
        }
      });
    }
    if (changedRows > 0) {
      this.markCatalogDirty("taxonomy");
    }
    const pending = this.pendingLineExtractions.drain(flavor);
    if (pending.length > 0) {
      const maxLineTsByEvent = new Map<number, number>();
      const preparedBatch: Array<{
        readonly eventId: number;
        readonly tsMs: number;
        readonly lineSet: string;
        readonly state: ScoreState;
        readonly liveState: ScoreState;
        readonly topic: string;
        readonly rawSha256: string;
        readonly isClosing: boolean;
        readonly writes: PreparedMarketLineWrite[];
      }> = [];
      for (const item of pending) {
        const minLineTsOverride = maxLineTsByEvent.get(item.eventId);
        const prepared = this.prepareChangedMarketLines(
          item.eventId,
          item.doc,
          item.tsMs,
          item.state,
          item.topic,
          item.isClosing,
          undefined,
          minLineTsOverride,
        );
        if (prepared !== null) {
          if (!item.isClosing) {
            maxLineTsByEvent.set(item.eventId, prepared.effectiveTsMs);
          }
          preparedBatch.push({
            eventId: item.eventId,
            tsMs: prepared.effectiveTsMs,
            lineSet: prepared.lineSet,
            state: item.state,
            liveState: prepared.liveState,
            topic: item.topic,
            rawSha256: item.rawSha256,
            isClosing: item.isClosing,
            writes: prepared.writes,
          });
        }
      }
      if (preparedBatch.length > 0) {
        this.ctx.storage.transactionSync(() => {
          for (const batchItem of preparedBatch) {
            this.writePreparedMarketLineRows(
              batchItem.eventId,
              batchItem.tsMs,
              batchItem.lineSet,
              batchItem.liveState,
              batchItem.isClosing,
              batchItem.topic,
              batchItem.rawSha256,
              batchItem.writes,
            );
          }
        });
        for (const batchItem of preparedBatch) {
          this.commitPreparedMarketLineState(
            batchItem.writes,
            batchItem.tsMs,
            batchItem.isClosing,
            batchItem.state,
            batchItem.liveState,
          );
        }
      }
    }

    // Unsubscribe once hydrated so we don't re-stream 2.8k+ static wagerType objects
    this.sendText(`42["unsubscribe",${JSON.stringify([topic])}]`);
    this.logStructured("info", "hydrated ppm wagerTypes catalog", {
      topic,
      entries: catalog.size,
      totalForFlavor: this.wagerTypeStore.sizeFor(flavor),
      replayedPendingFrames: pending.length,
    });
  }

  private processLeaguesFrame(
    decoded: Awaited<ReturnType<typeof decodeSpandoraFrame>>,
    topic: string,
    nowMs: number,
  ): void {
    if (decoded.isDiff || !decoded.payload) return;
    const entries = extractLeagueCatalog(decoded.payload);
    if (entries.length === 0) return;

    let changedRows = 0;
    this.ctx.storage.transactionSync(() => {
      for (const entry of entries) {
        const cur = this.ctx.storage.sql.exec(
          `INSERT INTO ppm_leagues (league_id, name, slug, updated_at_ms)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(league_id) DO UPDATE SET
             name = COALESCE(excluded.name, ppm_leagues.name),
             slug = COALESCE(excluded.slug, ppm_leagues.slug),
             updated_at_ms = excluded.updated_at_ms
           WHERE COALESCE(excluded.name, ppm_leagues.name) IS NOT ppm_leagues.name
              OR COALESCE(excluded.slug, ppm_leagues.slug) IS NOT ppm_leagues.slug`,
          entry.leagueId,
          entry.name,
          entry.slug,
          nowMs,
        );
        changedRows += cur.rowsWritten ?? 0;
      }
    });
    if (changedRows > 0) {
      this.markCatalogDirty("taxonomy");
    }

    // Unsubscribe once hydrated so we don't re-stream 9k+ static league objects
    this.sendText(`42["unsubscribe",${JSON.stringify([topic])}]`);
    this.logStructured("info", "hydrated ppm_leagues catalog", {
      topic,
      entries: entries.length,
    });
  }

  private processSportsFrame(
    decoded: Awaited<ReturnType<typeof decodeSpandoraFrame>>,
    topic: string,
    nowMs: number,
  ): void {
    if (decoded.isDiff || !decoded.payload) return;
    const entries = extractSportCatalog(decoded.payload);
    if (entries.length === 0) return;

    let changedRows = 0;
    this.ctx.storage.transactionSync(() => {
      for (const entry of entries) {
        const cur = this.ctx.storage.sql.exec(
          `INSERT INTO ppm_sports (sport_id, name, sort_order, period_order, updated_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(sport_id) DO UPDATE SET
             name = excluded.name,
             sort_order = COALESCE(excluded.sort_order, ppm_sports.sort_order),
             period_order = COALESCE(excluded.period_order, ppm_sports.period_order),
             updated_at_ms = excluded.updated_at_ms
           WHERE excluded.name IS NOT ppm_sports.name
              OR COALESCE(excluded.sort_order, ppm_sports.sort_order) IS NOT ppm_sports.sort_order
              OR COALESCE(excluded.period_order, ppm_sports.period_order) IS NOT ppm_sports.period_order`,
          entry.sportId,
          entry.name,
          entry.sortOrder,
          entry.periodOrder,
          nowMs,
        );
        changedRows += cur.rowsWritten ?? 0;
      }
    });
    if (changedRows > 0) {
      this.markCatalogDirty("taxonomy");
    }

    // Unsubscribe once hydrated so static sport dictionaries are fetched once per connect
    this.sendText(`42["unsubscribe",${JSON.stringify([topic])}]`);
    this.logStructured("info", "hydrated ppm_sports catalog", {
      topic,
      entries: entries.length,
    });
  }

  private upsertEventRowSql(
    ev: ReturnType<typeof extractLiveEventsFromEventData>[number],
    nowMs: number,
  ): number {
    const cur = this.ctx.storage.sql.exec(
      `INSERT INTO ppm_events
       (event_id, sport_id, league_id, team1, team2, team1_id, team2_id, start_time_unix, in_play, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(event_id) DO UPDATE SET
         sport_id = excluded.sport_id,
         league_id = excluded.league_id,
         team1 = COALESCE(excluded.team1, ppm_events.team1),
         team2 = COALESCE(excluded.team2, ppm_events.team2),
         team1_id = COALESCE(excluded.team1_id, ppm_events.team1_id),
         team2_id = COALESCE(excluded.team2_id, ppm_events.team2_id),
         start_time_unix = COALESCE(excluded.start_time_unix, ppm_events.start_time_unix),
         in_play = excluded.in_play,
         updated_at_ms = excluded.updated_at_ms
       WHERE excluded.sport_id IS NOT ppm_events.sport_id
          OR excluded.league_id IS NOT ppm_events.league_id
          OR COALESCE(excluded.team1, ppm_events.team1) IS NOT ppm_events.team1
          OR COALESCE(excluded.team2, ppm_events.team2) IS NOT ppm_events.team2
          OR COALESCE(excluded.team1_id, ppm_events.team1_id) IS NOT ppm_events.team1_id
          OR COALESCE(excluded.team2_id, ppm_events.team2_id) IS NOT ppm_events.team2_id
          OR COALESCE(excluded.start_time_unix, ppm_events.start_time_unix) IS NOT ppm_events.start_time_unix
          OR excluded.in_play IS NOT ppm_events.in_play`,
      ev.eventId,
      ev.sportId,
      ev.leagueId,
      ev.team1,
      ev.team2,
      ev.team1Id,
      ev.team2Id,
      ev.startTimeUnix,
      ev.inPlay ? 1 : 0,
      nowMs,
    );
    return cur.rowsWritten ?? 0;
  }

  private processEventDataFrame(
    decoded: Awaited<ReturnType<typeof decodeSpandoraFrame>>,
    topic: string,
    nowMs: number,
  ): void {
    const toUnsubscribe: string[] = [];

    if (!decoded.isDiff && decoded.payload) {
      this.eventDataDoc = decoded.payload;
      this.eventDataReady = true;
      const liveEvents = extractLiveEventsFromEventData(decoded.payload);
      const liveNow = new Set<number>();
      const maxSub = this.getMaxSubscribedEvents();
      const newSubs: string[] = [];
      const matchingEvents: typeof liveEvents = [];

      for (const ev of liveEvents) {
        const matchesFlavor =
          this.flavor === "prematch" ? !ev.inPlay : ev.inPlay;
        if (!matchesFlavor) continue;
        matchingEvents.push(ev);
        liveNow.add(ev.eventId);
        const prev = this.eventState.get(ev.eventId);
        this.eventState.set(
          ev.eventId,
          this.makeEventState(prev, {
            isBlocked: ev.isBlocked,
            sportId: ev.sportId,
            leagueId: ev.leagueId,
            startTimeUnix: ev.startTimeUnix,
          }),
        );
      }

      const targetEvents = selectTargetSubscriptionEvents(liveEvents, {
        flavor: this.flavor,
        maxSubscribed: maxSub,
        nowSec: Math.floor(nowMs / 1_000),
        currentlySubscribed: this.subscribedIds,
      });
      const targetIds = new Set(targetEvents.map((e) => e.eventId));

      let changedRows = 0;
      this.ctx.storage.transactionSync(() => {
        for (const ev of matchingEvents) {
          changedRows += this.upsertEventRowSql(ev, nowMs);
        }
        if (this.flavor === "live") {
          const recCur =
            liveNow.size > 0
              ? this.ctx.storage.sql.exec(
                  `UPDATE ppm_events
                   SET in_play = 0, updated_at_ms = ?
                   WHERE in_play = 1
                     AND event_id NOT IN (SELECT value FROM json_each(?))`,
                  nowMs,
                  JSON.stringify([...liveNow]),
                )
              : this.ctx.storage.sql.exec(
                  `UPDATE ppm_events
                   SET in_play = 0, updated_at_ms = ?
                   WHERE in_play = 1`,
                  nowMs,
                );
          changedRows += recCur.rowsWritten ?? 0;
        } else {
          // Only prune omitted prematch events whose kickoff is still >30m in the future (cancelled pre-kickoff);
          // recently closed / kicked-off events stay retained until `pruneExpiredTicks` expires RETENTION_HOURS.
          const futureCancelCutoffSec = Math.floor(nowMs / 1_000) + 1_800;
          const recCur =
            liveNow.size > 0
              ? this.ctx.storage.sql.exec(
                  `DELETE FROM ppm_events
                   WHERE event_id NOT IN (SELECT value FROM json_each(?))
                     AND start_time_unix IS NOT NULL
                     AND start_time_unix > ?`,
                  JSON.stringify([...liveNow]),
                  futureCancelCutoffSec,
                )
              : this.ctx.storage.sql.exec(
                  `DELETE FROM ppm_events
                   WHERE start_time_unix IS NOT NULL
                     AND start_time_unix > ?`,
                  futureCancelCutoffSec,
                );
          changedRows += recCur.rowsWritten ?? 0;
        }
      });
      if (changedRows > 0) {
        this.markCatalogDirty("events");
      }

      for (const existingId of this.subscribedIds) {
        if (!targetIds.has(existingId)) {
          this.subscribedIds.delete(existingId);
          this.coeffDocs.delete(existingId);
          this.clearEventLineSignatures(existingId);
          toUnsubscribe.push(
            liveCoefficientsTopic(existingId, this.getLineSet(), this.flavor),
          );
        }
      }
      for (const existingId of this.eventState.keys()) {
        if (!liveNow.has(existingId)) {
          this.eventState.delete(existingId);
        }
      }
      for (const ev of targetEvents) {
        if (!this.subscribedIds.has(ev.eventId)) {
          this.subscribedIds.add(ev.eventId);
          newSubs.push(
            liveCoefficientsTopic(ev.eventId, this.getLineSet(), this.flavor),
          );
        }
      }

      if (newSubs.length > 0) {
        this.sendText(`42["subscribe",${JSON.stringify(newSubs)}]`);
      }
    } else if (decoded.isDiff && decoded.patch) {
      if (!this.eventDataReady) return;
      const removedMeta = new Map<number, LiveEventMeta>();
      const removedEventIds = new Set<number>();
      for (const op of decoded.patch) {
        if (op.op !== "remove") continue;
        const rmMatch = EVENT_DATA_REMOVE_RE.exec(op.path);
        if (rmMatch) {
          const eid = Number(rmMatch[4]);
          if (Number.isSafeInteger(eid) && eid > 0) {
            removedEventIds.add(eid);
            for (const ev of this.extractEventsAtPatchPath(op.path)) {
              removedMeta.set(ev.eventId, ev);
            }
          }
          continue;
        }
        const segments = op.path.startsWith("/")
          ? op.path.slice(1).split("/")
          : [];
        if (
          segments[0] === "s" &&
          segments.length >= 1 &&
          segments.length <= 4
        ) {
          for (const ev of this.extractEventsAtPatchPath(op.path)) {
            removedEventIds.add(ev.eventId);
            removedMeta.set(ev.eventId, ev);
          }
        }
      }

      applyJsonPatchInPlace(this.eventDataDoc, decoded.patch);

      const exitedEventIds = new Set<number>();
      const touchedPaths = new Set<string>();
      const maxSub = this.getMaxSubscribedEvents();
      const newSubs: string[] = [];
      let changedRows = 0;
      const patchEventTsMs = resolvePpmFrameTsMs(nowMs, true, decoded.ti?.t);

      for (const op of decoded.patch) {
        if (op.op !== "add" && op.op !== "replace") continue;
        const lockMatch = EVENT_DATA_LOCK_RE.exec(op.path);
        if (lockMatch) {
          const sportId = Number(lockMatch[1]);
          // Path is /s/<sportId>/<countryId>/<leagueId>/<eventId>/12/<field>
          const leagueId = Number(lockMatch[3]);
          const eid = Number(lockMatch[4]);
          const field = lockMatch[5];

          if (field === "ip") {
            const ipVal =
              op.value === true || op.value === 1
                ? true
                : op.value === false || op.value === 0
                  ? false
                  : null;
            if (
              ipVal !== null &&
              ((this.flavor === "live" && ipVal === false) ||
                (this.flavor === "prematch" && ipVal === true))
            ) {
              if (this.flavor === "prematch" && ipVal === true) {
                // Snapshot final prematch coefficients as authoritative closing lines before unsubscribing.
                this.snapshotClosingLines(
                  eid,
                  patchEventTsMs,
                  liveCoefficientsTopic(eid, this.getLineSet(), this.flavor),
                  decoded.rawSha256,
                );
              }
              exitedEventIds.add(eid);
              continue;
            }
          }

          if (field === "l") {
            const isBlocked = op.value === true || op.value === 1;
            const existing = this.eventState.get(eid);
            const prev = this.makeEventState(existing, {
              isBlocked,
              sportId: existing?.sportId ?? sportId,
              leagueId: existing?.leagueId ?? leagueId,
            });
            if (existing === undefined || existing.isBlocked !== isBlocked) {
              const lockTsMs =
                prev.lastTickTsMs !== null &&
                patchEventTsMs <= prev.lastTickTsMs
                  ? prev.lastTickTsMs + 1
                  : patchEventTsMs;
              this.insertTick({
                event_id: eid,
                ts_ms: lockTsMs,
                sport_id: prev.sportId,
                league_id: prev.leagueId,
                home_score: prev.home,
                away_score: prev.away,
                period: null,
                clock_sec: null,
                is_blocked: isBlocked ? 1 : 0,
                score_changed: 0,
                source_topic: topic,
                raw_sha256: decoded.rawSha256,
              });
              prev.lastTickTsMs = lockTsMs;
              prev.lastTickStateSig = PpmLiveTicksCollectorDO.buildTickStateSig(
                prev.home,
                prev.away,
                null,
                null,
                isBlocked,
              );
            }
            this.eventState.set(eid, prev);
          }
        }

        if (op.path === "/s" || op.path.startsWith("/s/")) {
          const segments = op.path.slice(1).split("/");
          const canonicalPath =
            segments.length >= 5
              ? `/${segments.slice(0, 5).join("/")}`
              : op.path;
          touchedPaths.add(canonicalPath);
        }
      }

      const patchEventSec = Math.floor(patchEventTsMs / 1_000);
      const retainRemovedEventIds = new Set<number>();
      if (this.flavor === "prematch") {
        for (const eid of removedEventIds) {
          if (exitedEventIds.has(eid)) continue;
          const startTimeUnix =
            this.eventState.get(eid)?.startTimeUnix ??
            removedMeta.get(eid)?.startTimeUnix ??
            null;
          if (this.isNearPrematchKickoff(startTimeUnix, patchEventSec)) {
            retainRemovedEventIds.add(eid);
            if (this.coeffDocs.has(eid)) {
              this.snapshotClosingLines(
                eid,
                patchEventTsMs,
                liveCoefficientsTopic(eid, this.getLineSet(), this.flavor),
                decoded.rawSha256,
              );
            }
          }
        }
      }

      const upserts = new Map<
        number,
        ReturnType<typeof extractLiveEventsFromEventData>[number]
      >();
      for (const touchedPath of touchedPaths) {
        for (const ev of this.extractEventsAtPatchPath(touchedPath)) {
          if (exitedEventIds.has(ev.eventId)) continue;
          const matchesFlavor =
            this.flavor === "prematch" ? !ev.inPlay : ev.inPlay;
          if (!matchesFlavor) continue;
          upserts.set(ev.eventId, ev);
        }
      }

      if (
        removedEventIds.size > 0 ||
        exitedEventIds.size > 0 ||
        upserts.size > 0
      ) {
        this.ctx.storage.transactionSync(() => {
          for (const eid of removedEventIds) {
            if (this.flavor === "prematch") {
              if (retainRemovedEventIds.has(eid)) {
                this.ctx.storage.sql.exec(
                  "UPDATE ppm_events SET updated_at_ms = ? WHERE event_id = ?",
                  nowMs,
                  eid,
                );
              } else {
                const cur = this.ctx.storage.sql.exec(
                  "DELETE FROM ppm_events WHERE event_id = ?",
                  eid,
                );
                changedRows += cur.rowsWritten ?? 0;
              }
            } else {
              const cur = this.ctx.storage.sql.exec(
                "UPDATE ppm_events SET in_play = 0, updated_at_ms = ? WHERE event_id = ? AND in_play != 0",
                nowMs,
                eid,
              );
              changedRows += cur.rowsWritten ?? 0;
            }
          }
          for (const eid of exitedEventIds) {
            if (removedEventIds.has(eid)) continue;
            if (this.flavor === "prematch") {
              // Retain closed prematch event metadata through RETENTION_HOURS for downstream CLV joins.
              this.ctx.storage.sql.exec(
                "UPDATE ppm_events SET updated_at_ms = ? WHERE event_id = ?",
                nowMs,
                eid,
              );
            } else {
              const cur = this.ctx.storage.sql.exec(
                "UPDATE ppm_events SET in_play = 0, updated_at_ms = ? WHERE event_id = ? AND in_play != 0",
                nowMs,
                eid,
              );
              changedRows += cur.rowsWritten ?? 0;
            }
          }
          for (const ev of upserts.values()) {
            changedRows += this.upsertEventRowSql(ev, nowMs);
          }
        });
      }

      for (const eid of removedEventIds) {
        this.eventState.delete(eid);
        if (this.subscribedIds.delete(eid)) {
          this.coeffDocs.delete(eid);
          this.clearEventLineSignatures(eid);
          toUnsubscribe.push(
            liveCoefficientsTopic(eid, this.getLineSet(), this.flavor),
          );
        }
      }
      for (const eid of exitedEventIds) {
        this.eventState.delete(eid);
        if (this.subscribedIds.delete(eid)) {
          this.coeffDocs.delete(eid);
          this.clearEventLineSignatures(eid);
          toUnsubscribe.push(
            liveCoefficientsTopic(eid, this.getLineSet(), this.flavor),
          );
        }
      }
      for (const ev of upserts.values()) {
        const prev = this.eventState.get(ev.eventId);
        this.eventState.set(
          ev.eventId,
          this.makeEventState(prev, {
            isBlocked: ev.isBlocked,
            sportId: ev.sportId,
            leagueId: ev.leagueId,
            startTimeUnix: ev.startTimeUnix,
          }),
        );
        if (
          !this.subscribedIds.has(ev.eventId) &&
          this.subscribedIds.size < maxSub
        ) {
          this.subscribedIds.add(ev.eventId);
          newSubs.push(
            liveCoefficientsTopic(ev.eventId, this.getLineSet(), this.flavor),
          );
        }
      }

      if (newSubs.length > 0) {
        this.sendText(`42["subscribe",${JSON.stringify(newSubs)}]`);
      }
      if (changedRows > 0) {
        this.markCatalogDirty("events");
      }
    }

    if (toUnsubscribe.length > 0) {
      this.unsubscribedCount += toUnsubscribe.length;
      this.sendText(`42["unsubscribe",${JSON.stringify(toUnsubscribe)}]`);
    }
  }

  private rebalancePrematchSubscriptions(nowMs: number): void {
    if (this.flavor !== "prematch" || !this.connected || !this.eventDataReady) {
      return;
    }
    if (Object.keys(this.eventDataDoc).length === 0) return;

    const liveEvents = extractLiveEventsFromEventData(this.eventDataDoc);
    if (liveEvents.length === 0) return;

    const maxSub = this.getMaxSubscribedEvents();
    const targetEvents = selectTargetSubscriptionEvents(liveEvents, {
      flavor: "prematch",
      maxSubscribed: maxSub,
      nowSec: Math.floor(nowMs / 1_000),
      currentlySubscribed: this.subscribedIds,
    });
    const targetIds = new Set(targetEvents.map((e) => e.eventId));
    const toUnsubscribe: string[] = [];
    const newSubs: string[] = [];

    for (const existingId of this.subscribedIds) {
      if (!targetIds.has(existingId)) {
        this.subscribedIds.delete(existingId);
        this.coeffDocs.delete(existingId);
        this.clearEventLineSignatures(existingId);
        toUnsubscribe.push(
          liveCoefficientsTopic(existingId, this.getLineSet(), this.flavor),
        );
      }
    }

    for (const ev of targetEvents) {
      if (!this.subscribedIds.has(ev.eventId)) {
        const prev = this.eventState.get(ev.eventId);
        this.eventState.set(
          ev.eventId,
          this.makeEventState(prev, {
            isBlocked: ev.isBlocked,
            sportId: ev.sportId,
            leagueId: ev.leagueId,
            startTimeUnix: ev.startTimeUnix,
          }),
        );
        this.subscribedIds.add(ev.eventId);
        newSubs.push(
          liveCoefficientsTopic(ev.eventId, this.getLineSet(), this.flavor),
        );
      }
    }

    if (toUnsubscribe.length > 0) {
      this.unsubscribedCount += toUnsubscribe.length;
      this.sendText(`42["unsubscribe",${JSON.stringify(toUnsubscribe)}]`);
    }
    if (newSubs.length > 0) {
      this.sendText(`42["subscribe",${JSON.stringify(newSubs)}]`);
    }
  }

  private processCoefficientsFrame(
    eventId: number,
    decoded: Awaited<ReturnType<typeof decodeSpandoraFrame>>,
    topic: string,
    nowMs: number,
  ): void {
    let doc = this.coeffDocs.get(eventId);
    let patchScope: ReturnType<typeof inspectCoefficientsPatch> | null = null;
    if (!decoded.isDiff && decoded.payload) {
      doc = decoded.payload;
      this.coeffDocs.set(eventId, doc);
    } else if (decoded.isDiff && decoded.patch && doc) {
      patchScope = inspectCoefficientsPatch(decoded.patch);
      applyJsonPatchInPlace(doc, decoded.patch);
    } else {
      return;
    }

    const snap = extractScoreSnapshot(doc);
    const existingState = this.eventState.get(eventId);
    const prev = this.makeEventState(existingState, {
      isBlocked: existingState?.isBlocked ?? false,
      sportId: existingState?.sportId ?? 0,
      leagueId: existingState?.leagueId ?? 0,
    });

    const scoreChanged =
      prev.home !== null &&
      prev.away !== null &&
      snap.homeScore !== null &&
      snap.awayScore !== null &&
      (snap.homeScore !== prev.home || snap.awayScore !== prev.away);

    if (snap.homeScore !== null) prev.home = snap.homeScore;
    if (snap.awayScore !== null) prev.away = snap.awayScore;

    const scoreboardTouched =
      !decoded.isDiff || (patchScope?.scoreboardTouched ?? false);
    const rawTickTsMs = resolvePpmScoreTickTsMs(
      nowMs,
      decoded.isDiff,
      decoded.ti?.t,
      snap.updatedAtMs,
      scoreboardTouched || scoreChanged,
    );
    const tickStateSig = PpmLiveTicksCollectorDO.buildTickStateSig(
      snap.homeScore,
      snap.awayScore,
      snap.period,
      snap.clockSec,
      prev.isBlocked,
    );
    const stateChanged = scoreChanged || prev.lastTickStateSig !== tickStateSig;
    const heartbeatDue =
      this.flavor === "live" &&
      (prev.lastTickTsMs === null ||
        rawTickTsMs - prev.lastTickTsMs >= LIVE_TICK_HEARTBEAT_MS);

    if (stateChanged || heartbeatDue) {
      const tickTsMs =
        prev.lastTickTsMs !== null && rawTickTsMs <= prev.lastTickTsMs
          ? prev.lastTickTsMs + 1
          : rawTickTsMs;
      this.insertTick({
        event_id: eventId,
        ts_ms: tickTsMs,
        sport_id: prev.sportId,
        league_id: prev.leagueId,
        home_score: snap.homeScore,
        away_score: snap.awayScore,
        period: snap.period,
        clock_sec: snap.clockSec,
        is_blocked: prev.isBlocked ? 1 : 0,
        score_changed: scoreChanged ? 1 : 0,
        source_topic: topic,
        raw_sha256: decoded.rawSha256,
      });
      prev.lastTickTsMs = tickTsMs;
      prev.lastTickStateSig = tickStateSig;
    }

    this.eventState.set(eventId, prev);

    if (!decoded.isDiff || (patchScope?.coeffTouched ?? false)) {
      const lineTsMs = resolvePpmFrameTsMs(
        nowMs,
        decoded.isDiff,
        decoded.ti?.t,
      );
      const touchedMarketsByPeriod =
        decoded.isDiff && patchScope !== null && !patchScope.coeffFullScan
          ? patchScope.touchedMarketsByPeriod
          : undefined;
      this.persistChangedMarketLines(
        eventId,
        doc,
        lineTsMs,
        prev,
        topic,
        decoded.rawSha256,
        false,
        touchedMarketsByPeriod,
      );
    }
  }

  private clearEventLineSignatures(eventId: number): void {
    const prefix = `${eventId}:`;
    for (const key of this.lastLineSignature.keys()) {
      if (key.startsWith(prefix)) this.lastLineSignature.delete(key);
    }
  }

  private snapshotClosingLines(
    eventId: number,
    tsMs: number,
    topic: string,
    rawSha256: string,
  ): void {
    const doc = this.coeffDocs.get(eventId);
    if (!doc) return;
    const existingState = this.eventState.get(eventId);
    const prev = this.makeEventState(existingState, {
      isBlocked: existingState?.isBlocked ?? false,
      sportId: existingState?.sportId ?? 0,
      leagueId: existingState?.leagueId ?? 0,
    });
    this.persistChangedMarketLines(
      eventId,
      doc,
      tsMs,
      prev,
      topic,
      rawSha256,
      true,
    );
  }

  private persistChangedMarketLines(
    eventId: number,
    doc: Record<string, unknown>,
    tsMs: number,
    state: ScoreState,
    topic: string,
    rawSha256: string,
    isClosing: boolean,
    touchedMarketsByPeriod?: ReadonlyMap<string, ReadonlySet<string> | null>,
  ): void {
    const topicFlavor = topicFlavorFromPpmTopic(topic);
    if (
      topicFlavor !== null &&
      this.wagerTypeStore.sizeFor(topicFlavor) === 0
    ) {
      const compactDoc: Record<string, unknown> =
        doc.c !== undefined ? { c: structuredClone(doc.c) } : {};
      this.pendingLineExtractions.enqueue(topicFlavor, {
        eventId,
        doc: compactDoc,
        tsMs,
        state: { ...state },
        topic,
        rawSha256,
        isClosing,
        dedupeKey: `${eventId}:${isClosing ? 1 : 0}`,
      });
      return;
    }
    const prepared = this.prepareChangedMarketLines(
      eventId,
      doc,
      tsMs,
      state,
      topic,
      isClosing,
      touchedMarketsByPeriod,
    );
    if (prepared === null) return;
    this.ctx.storage.transactionSync(() => {
      this.writePreparedMarketLineRows(
        eventId,
        prepared.effectiveTsMs,
        prepared.lineSet,
        prepared.liveState,
        isClosing,
        topic,
        rawSha256,
        prepared.writes,
      );
    });
    this.commitPreparedMarketLineState(
      prepared.writes,
      prepared.effectiveTsMs,
      isClosing,
      state,
      prepared.liveState,
    );
  }

  private prepareChangedMarketLines(
    eventId: number,
    doc: Record<string, unknown>,
    tsMs: number,
    state: ScoreState,
    topic: string,
    isClosing: boolean,
    touchedMarketsByPeriod?: ReadonlyMap<string, ReadonlySet<string> | null>,
    minLineTsOverride?: number,
  ): {
    readonly effectiveTsMs: number;
    readonly lineSet: string;
    readonly liveState: ScoreState;
    readonly writes: PreparedMarketLineWrite[];
  } | null {
    const liveState = this.eventState.get(eventId) ?? state;
    const wagerTypes = this.wagerTypeStore.catalogForTopic(topic);
    const lines = extractMarketLinesFromCoefficients(doc, wagerTypes, {
      sportId: liveState.sportId > 0 ? liveState.sportId : undefined,
      touchedMarketsByPeriod,
      onLog: (entry) => this.logShapeEvent(entry),
      onMetrics: (counters) => {
        const prev = this.lastShapeCounters;
        if (prev === null) {
          this.lastShapeCounters = counters;
          return;
        }
        this.lastShapeCounters = {
          ppm_market_shape_classified_line_keyed_total:
            prev.ppm_market_shape_classified_line_keyed_total +
            counters.ppm_market_shape_classified_line_keyed_total,
          ppm_market_shape_classified_other_total:
            prev.ppm_market_shape_classified_other_total +
            counters.ppm_market_shape_classified_other_total,
          ppm_market_shape_tp_missing_total:
            prev.ppm_market_shape_tp_missing_total +
            counters.ppm_market_shape_tp_missing_total,
        };
      },
    });
    if (lines.length === 0) return null;

    const writes: PreparedMarketLineWrite[] = [];
    for (const m of lines) {
      const sigKey = `${eventId}:${m.marketId}:${m.periodKind}`;
      const sigVal = `${m.line ?? "null"}|${m.oddsA ?? "null"}|${m.oddsB ?? "null"}`;
      if (!isClosing && this.lastLineSignature.get(sigKey) === sigVal) {
        continue;
      }
      writes.push({
        sigKey,
        sigVal,
        marketId: m.marketId,
        marketKind: m.marketKind,
        periodKind: m.periodKind,
        line: m.line,
        oddsA: m.oddsA,
        oddsB: m.oddsB,
      });
    }
    if (writes.length === 0) return null;

    const prevLineTsMs =
      minLineTsOverride !== undefined
        ? minLineTsOverride
        : liveState.lastLineTsMs;
    const effectiveTsMs = !isClosing
      ? prevLineTsMs !== null && tsMs <= prevLineTsMs
        ? prevLineTsMs + 1
        : tsMs
      : prevLineTsMs !== null && tsMs < prevLineTsMs
        ? prevLineTsMs
        : tsMs;

    return {
      effectiveTsMs,
      lineSet: this.getLineSet(),
      liveState,
      writes,
    };
  }

  private writePreparedMarketLineRows(
    eventId: number,
    tsMs: number,
    lineSet: string,
    state: ScoreState,
    isClosing: boolean,
    topic: string,
    rawSha256: string,
    writes: readonly PreparedMarketLineWrite[],
  ): void {
    for (const w of writes) {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO ppm_line_ticks
         (event_id, ts_ms, line_set, flavor, sport_id, league_id, market_id, market_kind, period_kind, line, odds_a, odds_b, is_closing, source_topic, raw_sha256, flushed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        eventId,
        tsMs,
        lineSet,
        this.flavor,
        state.sportId,
        state.leagueId,
        w.marketId,
        w.marketKind,
        w.periodKind,
        w.line,
        w.oddsA,
        w.oddsB,
        isClosing ? 1 : 0,
        topic,
        rawSha256,
      );
    }
  }

  private commitPreparedMarketLineState(
    writes: readonly PreparedMarketLineWrite[],
    effectiveTsMs: number,
    isClosing: boolean,
    state: ScoreState,
    liveState: ScoreState,
  ): void {
    for (const w of writes) {
      this.lastLineSignature.set(w.sigKey, w.sigVal);
    }
    if (!isClosing) {
      liveState.lastLineTsMs = effectiveTsMs;
      state.lastLineTsMs = effectiveTsMs;
    }
  }

  private insertTick(tick: PpmTickRecord): void {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO ppm_live_ticks
       (event_id, ts_ms, sport_id, league_id, home_score, away_score, period, clock_sec, is_blocked, score_changed, source_topic, raw_sha256, flushed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      tick.event_id,
      tick.ts_ms,
      tick.sport_id,
      tick.league_id,
      tick.home_score,
      tick.away_score,
      tick.period,
      tick.clock_sec,
      tick.is_blocked,
      tick.score_changed,
      tick.source_topic,
      tick.raw_sha256,
    );
  }

  private pruneExpiredTicks(): void {
    const nowMs = defaultWallClock.nowMs();
    const retentionMs = this.getRetentionMs();
    const cutoffMs = nowMs - retentionMs;
    const closingCutoffMs =
      nowMs - Math.max(retentionMs, CLOSING_LINE_MIN_RETENTION_MS);
    this.ctx.storage.sql.exec(
      "DELETE FROM ppm_live_ticks WHERE flushed = 1 AND ts_ms < ?",
      cutoffMs,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM ppm_line_ticks WHERE flushed = 1 AND is_closing = 0 AND ts_ms < ?",
      cutoffMs,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM ppm_line_ticks WHERE flushed = 1 AND is_closing = 1 AND ts_ms < ?",
      closingCutoffMs,
    );
    const cutoffSec = Math.floor(cutoffMs / 1_000);
    const delCur = this.ctx.storage.sql.exec(
      "DELETE FROM ppm_events WHERE in_play = 0 AND updated_at_ms < ? AND (start_time_unix IS NULL OR start_time_unix < ?)",
      cutoffMs,
      cutoffSec,
    );
    if ((delCur.rowsWritten ?? 0) > 0) {
      this.markCatalogDirty("events");
    }
  }

  private hasPersistedCatalogRows(): boolean {
    const tables = [
      "ppm_sports",
      "ppm_leagues",
      "ppm_wager_types",
      "ppm_events",
    ] as const;
    for (const tbl of tables) {
      const row = this.ctx.storage.sql
        .exec<{ hit: number }>(`SELECT 1 AS hit FROM ${tbl} LIMIT 1`)
        .toArray()[0];
      if (row !== undefined) return true;
    }
    return false;
  }

  private async flushCatalogNow(): Promise<FlushCatalogResult | null> {
    const sportsRows = this.ctx.storage.sql
      .exec<PpmSportRow>(
        `SELECT sport_id, name, sort_order, period_order, updated_at_ms
         FROM ppm_sports
         ORDER BY sport_id ASC`,
      )
      .toArray();
    const leagueRows = this.ctx.storage.sql
      .exec<PpmLeagueRow>(
        `SELECT league_id, name, slug, updated_at_ms
         FROM ppm_leagues
         ORDER BY league_id ASC`,
      )
      .toArray();
    const marketRows = this.ctx.storage.sql
      .exec<PpmWagerTypeRow>(
        `SELECT market_id, name, short_name, tp, mc_id, mc_name, codec,
                line_subtype, is_standard_line, is_binary_packed, is_destroyed,
                flavor_divergent, updated_at_ms
         FROM ppm_wager_types
         ORDER BY market_id ASC`,
      )
      .toArray();
    const eventRows = this.ctx.storage.sql
      .exec<PpmEventRow>(
        `SELECT event_id, sport_id, league_id, team1, team2,
                team1_id, team2_id, start_time_unix, in_play, updated_at_ms
         FROM ppm_events
         ORDER BY event_id ASC`,
      )
      .toArray();

    if (
      sportsRows.length === 0 &&
      leagueRows.length === 0 &&
      marketRows.length === 0 &&
      eventRows.length === 0
    ) {
      return null;
    }

    const sports: PpmCatalogSportItem[] = sportsRows.map((s) => ({
      sport_id: s.sport_id,
      name: s.name,
      sort_order: s.sort_order,
      period_order: s.period_order,
    }));
    const leagues: PpmCatalogLeagueItem[] = leagueRows.map((l) => ({
      league_id: l.league_id,
      name: l.name,
      slug: l.slug,
    }));
    const markets: PpmCatalogMarketItem[] = marketRows.map((m) => ({
      market_id: m.market_id,
      name: m.name,
      short_name: m.short_name,
      tp: m.tp,
      mc_id: m.mc_id,
      mc_name: m.mc_name,
      codec: m.codec,
      line_subtype: m.line_subtype,
      is_standard_line: m.is_standard_line === 1,
      is_binary_packed: m.is_binary_packed === 1,
      is_destroyed: m.is_destroyed === 1,
      flavor_divergent: m.flavor_divergent === 1,
    }));
    const events: PpmCatalogEventItem[] = eventRows.map((e) => ({
      event_id: e.event_id,
      sport_id: e.sport_id,
      league_id: e.league_id,
      team1: e.team1,
      team2: e.team2,
      team1_id: e.team1_id,
      team2_id: e.team2_id,
      start_time_unix: e.start_time_unix,
      in_play: e.in_play === 1,
    }));

    const snapshot: PpmCatalogSnapshot = {
      schema_version: 1,
      flavor: this.flavor,
      line_set: this.getLineSet(),
      taxonomy: this.getTaxonomy(),
      counts: {
        sports: sports.length,
        leagues: leagues.length,
        markets: markets.length,
        events: events.length,
      },
      sports,
      leagues,
      markets,
      events,
    };

    return flushCatalogSnapshotToR2(
      this.env.REPORTS_BUCKET,
      snapshot,
      defaultWallClock,
      this.flavor === "prematch"
        ? {
            manifestKey: PPM_CATALOG_PREMATCH_MANIFEST_KEY,
            snapshotPrefix: "ppm-catalog-prematch/snapshots",
            sinkId: "ppm-catalog-prematch",
          }
        : undefined,
    );
  }

  /** Flush pending unflushed ticks and dirty reference catalogs to R2 via immutable chunks + ETag CAS. */
  async flushNow(options?: {
    readonly forceCatalog?: boolean;
  }): Promise<FlushTicksResult> {
    if (this.flushInFlight !== null) {
      return this.flushInFlight;
    }
    const forceCatalog = options?.forceCatalog === true;
    const promise = this.runFlushNow(forceCatalog).finally(() => {
      if (this.flushInFlight === promise) {
        this.flushInFlight = null;
      }
    });
    this.flushInFlight = promise;
    return promise;
  }

  private async runFlushNow(forceCatalog = false): Promise<FlushTicksResult> {
    const tickFlushOptions =
      this.flavor === "prematch"
        ? {
            manifestKey: "manifests/ppm-prematch-ticks/latest",
            chunkPrefix: "ppm-prematch-ticks/chunks",
            sinkId: "ppm-prematch-ticks" as const,
          }
        : undefined;

    let totalTicksFlushed = 0;
    let tickResult: FlushTicksResult | null = null;
    let tickError: unknown = null;
    try {
      for (let batch = 0; batch < MAX_FLUSH_BATCHES_PER_RUN; batch += 1) {
        const rows = this.ctx.storage.sql
          .exec<PpmTickRecord>(
            `SELECT event_id, ts_ms, sport_id, league_id, home_score, away_score,
                    period, clock_sec, is_blocked, score_changed, source_topic, raw_sha256
             FROM ppm_live_ticks
             WHERE flushed = 0
             ORDER BY ts_ms ASC
             LIMIT ?`,
            MAX_FLUSH_BATCH,
          )
          .toArray();
        if (batch > 0 && rows.length === 0) {
          break;
        }
        rows.sort((a, b) => a.ts_ms - b.ts_ms || a.event_id - b.event_id);

        const batchResult = await flushTicksBatchToR2(
          this.env.REPORTS_BUCKET,
          rows,
          this.getTaxonomy(),
          defaultWallClock,
          tickFlushOptions,
        );

        if (rows.length === 0) {
          tickResult = batchResult;
          break;
        }

        this.ctx.storage.transactionSync(() => {
          for (const row of rows) {
            this.ctx.storage.sql.exec(
              "UPDATE ppm_live_ticks SET flushed = 1 WHERE event_id = ? AND ts_ms = ? AND flushed = 0",
              row.event_id,
              row.ts_ms,
            );
          }
        });
        totalTicksFlushed += batchResult.flushedRows;
        tickResult = { ...batchResult, flushedRows: totalTicksFlushed };
        this.lastFlush = tickResult;
        this.logStructured("info", "flushed ppm_live_ticks batch to R2", {
          flushedRows: batchResult.flushedRows,
          chunkKey: batchResult.chunkKey,
          generationU32: batchResult.generationU32,
        });

        if (rows.length < MAX_FLUSH_BATCH) {
          break;
        }
      }
    } catch (err) {
      tickError = err;
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      this.logStructured("error", "ppm_live_ticks r2 cas flush failed", {
        error: message,
      });
    }

    const lineFlushOptions =
      this.flavor === "prematch"
        ? {
            manifestKey: "manifests/ppm-prematch-lines/latest",
            chunkPrefix: "ppm-prematch-lines/chunks",
            sinkId: "ppm-prematch-lines" as const,
          }
        : {
            manifestKey: "manifests/ppm-live-lines/latest",
            chunkPrefix: "ppm-live-lines/chunks",
            sinkId: "ppm-live-lines" as const,
          };

    let totalLineTicksFlushed = 0;
    let lineError: unknown = null;
    try {
      for (let batch = 0; batch < MAX_FLUSH_BATCHES_PER_RUN; batch += 1) {
        const lineRows = this.ctx.storage.sql
          .exec<PpmLineTickRecord>(
            `SELECT event_id, ts_ms, line_set, flavor, sport_id, league_id,
                    market_id, market_kind, period_kind, line, odds_a, odds_b,
                    is_closing, source_topic, raw_sha256
             FROM ppm_line_ticks
             WHERE flushed = 0
             ORDER BY ts_ms ASC
             LIMIT ?`,
            MAX_FLUSH_BATCH,
          )
          .toArray();
        if (lineRows.length === 0) {
          break;
        }
        lineRows.sort(
          (a, b) =>
            a.ts_ms - b.ts_ms ||
            a.event_id - b.event_id ||
            a.market_id - b.market_id ||
            a.period_kind.localeCompare(b.period_kind) ||
            a.is_closing - b.is_closing,
        );

        const lineResult = await flushLineTicksBatchToR2(
          this.env.REPORTS_BUCKET,
          lineRows,
          this.getTaxonomy(),
          defaultWallClock,
          lineFlushOptions,
        );
        this.ctx.storage.transactionSync(() => {
          for (const row of lineRows) {
            this.ctx.storage.sql.exec(
              "UPDATE ppm_line_ticks SET flushed = 1 WHERE event_id = ? AND market_id = ? AND period_kind = ? AND ts_ms = ? AND is_closing = ? AND flushed = 0",
              row.event_id,
              row.market_id,
              row.period_kind,
              row.ts_ms,
              row.is_closing,
            );
          }
        });
        totalLineTicksFlushed += lineResult.flushedRows;
        this.lastLineFlush = {
          ...lineResult,
          flushedRows: totalLineTicksFlushed,
        };
        this.logStructured("info", "flushed ppm_line_ticks batch to R2", {
          flushedRows: lineResult.flushedRows,
          chunkKey: lineResult.chunkKey,
          generationU32: lineResult.generationU32,
        });

        if (lineRows.length < MAX_FLUSH_BATCH) {
          break;
        }
      }
    } catch (err) {
      lineError = err;
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      this.logStructured("error", "ppm_line_ticks r2 cas flush failed", {
        error: message,
      });
    }

    let catalogError: unknown = null;
    if (this.shouldFlushCatalog(forceCatalog, defaultMonotonicClock.nowNs())) {
      try {
        const revBefore = this.catalogRevision;
        const catalogResult = await this.flushCatalogNow();
        this.lastCatalogError = null;
        if (catalogResult !== null) {
          this.lastCatalogFlushNs = defaultMonotonicClock.nowNs();
          this.lastCatalogFlush = catalogResult;
          if (this.catalogRevision === revBefore) {
            this.catalogTaxonomyDirty = false;
            this.catalogEventsDirty = false;
          }
          if (!catalogResult.skippedUnchanged) {
            this.logStructured("info", "flushed ppm reference catalog to R2", {
              manifestKey: catalogResult.manifestKey,
              snapshotKey: catalogResult.snapshotKey,
              generationU32: catalogResult.generationU32,
              counts: catalogResult.counts,
            });
          }
        } else if (this.catalogRevision === revBefore) {
          this.catalogTaxonomyDirty = false;
          this.catalogEventsDirty = false;
        }
      } catch (err) {
        catalogError = err;
        const message = err instanceof Error ? err.message : String(err);
        this.lastCatalogError = message;
        this.lastError = message;
        this.logStructured("error", "ppm catalog r2 cas flush failed", {
          error: message,
        });
      }
    }

    if (tickError === null && lineError === null && catalogError === null) {
      this.lastFlushNs = defaultMonotonicClock.nowNs();
    }
    if (tickError !== null) {
      throw tickError;
    }
    if (lineError !== null) {
      throw lineError;
    }
    return (
      tickResult ??
      (await flushTicksBatchToR2(
        this.env.REPORTS_BUCKET,
        [],
        this.getTaxonomy(),
        defaultWallClock,
        tickFlushOptions,
      ))
    );
  }

  /**
   * Recurring planner-statistics refresh, gated to once per
   * `ANALYZE_INTERVAL_MS` (24h) via the persisted `last_analyzed_at`
   * timestamp in `collector_meta`. Called from the Worker's `scheduled()`
   * watchdog only — the HTTP inspect route stays strictly read-only.
   * Never throws: failures are logged and reported in the return value so
   * the watchdog's collector-ensure path is unaffected.
   */
  analyzeIfStale(): {
    analyzed: boolean;
    lastAnalyzedAt: number | null;
    stat1Rows: number | null;
    error: string | null;
  } {
    try {
      const row = this.ctx.storage.sql
        .exec<{ v: string }>(
          "SELECT v FROM collector_meta WHERE k = 'last_analyzed_at'",
        )
        .toArray()[0];
      const parsed = row ? Number(row.v) : NaN;
      const lastAnalyzedAt = Number.isFinite(parsed) ? parsed : null;
      const nowMs = defaultWallClock.nowMs();
      if (!shouldAnalyze(lastAnalyzedAt, nowMs, ANALYZE_INTERVAL_MS)) {
        return {
          analyzed: false,
          lastAnalyzedAt,
          stat1Rows: null,
          error: null,
        };
      }
      this.ctx.storage.sql.exec("ANALYZE").toArray();
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO collector_meta (k, v) VALUES ('last_analyzed_at', ?)",
        String(nowMs),
      );
      const stat1Rows = this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_stat1")
        .toArray()[0];
      const result = {
        analyzed: true,
        lastAnalyzedAt: nowMs,
        stat1Rows: Number(stat1Rows?.n ?? 0),
        error: null,
      };
      this.logStructured(
        "info",
        "sqlite ANALYZE refreshed planner statistics",
        {
          stat1Rows: result.stat1Rows,
        },
      );
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logStructured("error", "sqlite ANALYZE failed", { error: message });
      return {
        analyzed: false,
        lastAnalyzedAt: null,
        stat1Rows: null,
        error: message,
      };
    }
  }

  /** Query stored PPM market line & odds ticks (or closing snapshots) for Partner 118 `eID`s. */
  queryLines(
    eventIds: readonly number[],
    options: {
      readonly fromMs?: number;
      readonly toMs?: number;
      readonly closingOnly?: boolean;
      readonly marketKind?: string | null;
      readonly periodKind?: string | null;
      readonly limit?: number;
    } = {},
  ): PpmLineTickRecord[] {
    const cleanIds = eventIds
      .filter((id) => Number.isSafeInteger(id) && id > 0)
      .slice(0, 200);
    if (cleanIds.length === 0) return [];
    const fromMs = Number.isFinite(options.fromMs) ? options.fromMs! : 0;
    const toMs = Number.isFinite(options.toMs)
      ? options.toMs!
      : Number.MAX_SAFE_INTEGER;
    const rawLimit = Number.isFinite(options.limit) ? options.limit! : 2_000;
    const safeLimit = Math.max(1, Math.min(5_000, Math.trunc(rawLimit)));
    const clauses = [
      "event_id IN (SELECT value FROM json_each(?))",
      "ts_ms >= ?",
      "ts_ms <= ?",
    ];
    const params: Array<number | string> = [
      JSON.stringify(cleanIds),
      fromMs,
      toMs,
    ];
    if (options.closingOnly) {
      clauses.push("is_closing = 1");
    }
    if (options.marketKind && options.marketKind.trim() !== "") {
      clauses.push("market_kind = ?");
      params.push(options.marketKind.trim().toUpperCase());
    }
    if (options.periodKind && options.periodKind.trim() !== "") {
      clauses.push("period_kind = ?");
      params.push(options.periodKind.trim().toUpperCase());
    }
    params.push(safeLimit);
    return this.ctx.storage.sql
      .exec<PpmLineTickRecord>(
        `SELECT event_id, ts_ms, line_set, flavor, sport_id, league_id,
                market_id, market_kind, period_kind, line, odds_a, odds_b,
                is_closing, source_topic, raw_sha256
         FROM ppm_line_ticks
         WHERE ${clauses.join(" AND ")}
         ORDER BY event_id ASC, market_kind ASC, period_kind ASC, ts_ms ASC
         LIMIT ?`,
        ...params,
      )
      .toArray();
  }

  /** Query stored ticks for one or more Partner 118 `eID`s within a `[fromMs, toMs]` window, joined with leagues, sports, and events. */
  queryTicks(
    eventIds: readonly number[],
    fromMs = 0,
    toMs = Number.MAX_SAFE_INTEGER,
    limit = 2_000,
  ): PpmEnrichedTickRecord[] {
    const cleanIds = eventIds
      .filter((id) => Number.isSafeInteger(id) && id > 0)
      .slice(0, 200);
    if (cleanIds.length === 0) return [];
    const safeFromMs = Number.isFinite(fromMs) ? fromMs : 0;
    const safeToMs = Number.isFinite(toMs) ? toMs : Number.MAX_SAFE_INTEGER;
    const rawLimit = Number.isFinite(limit) ? limit : 2_000;
    const safeLimit = Math.max(1, Math.min(5_000, Math.trunc(rawLimit)));
    return this.ctx.storage.sql
      .exec<PpmEnrichedTickRecord>(
        `SELECT t.event_id, t.ts_ms, t.sport_id, t.league_id, t.home_score, t.away_score,
                t.period, t.clock_sec, t.is_blocked, t.score_changed, t.source_topic, t.raw_sha256,
                l.name AS league_name, l.slug AS league_slug,
                s.name AS sport_name, e.team1, e.team2
         FROM ppm_live_ticks t
         LEFT JOIN ppm_leagues l ON l.league_id = t.league_id
         LEFT JOIN ppm_sports s ON s.sport_id = t.sport_id
         LEFT JOIN ppm_events e ON e.event_id = t.event_id
         WHERE t.event_id IN (SELECT value FROM json_each(?))
           AND t.ts_ms >= ? AND t.ts_ms <= ?
         ORDER BY t.event_id ASC, t.ts_ms ASC
         LIMIT ?`,
        JSON.stringify(cleanIds),
        safeFromMs,
        safeToMs,
        safeLimit,
      )
      .toArray();
  }

  /** Query hydrated Pandora league names (`live.leagues` + `prematch.leagues`). */
  queryLeagues(leagueIds?: readonly number[], limit = 200): PpmLeagueRow[] {
    const rawLimit = Number.isFinite(limit) ? limit : 200;
    const safeLimit = Math.max(1, Math.min(1_000, Math.trunc(rawLimit)));
    if (leagueIds && leagueIds.length > 0) {
      const cleanIds = leagueIds
        .filter((id) => Number.isSafeInteger(id) && id > 0)
        .slice(0, 200);
      if (cleanIds.length === 0) return [];
      return this.ctx.storage.sql
        .exec<PpmLeagueRow>(
          `SELECT league_id, name, slug, updated_at_ms
           FROM ppm_leagues
           WHERE league_id IN (SELECT value FROM json_each(?))
           ORDER BY league_id ASC
           LIMIT ?`,
          JSON.stringify(cleanIds),
          safeLimit,
        )
        .toArray();
    }
    return this.ctx.storage.sql
      .exec<PpmLeagueRow>(
        `SELECT league_id, name, slug, updated_at_ms
         FROM ppm_leagues
         ORDER BY league_id ASC
         LIMIT ?`,
        safeLimit,
      )
      .toArray();
  }

  /** Query hydrated Pandora sports (`live.sports` + `prematch.sports`). */
  querySports(sportIds?: readonly number[], limit = 300): PpmSportRow[] {
    const rawLimit = Number.isFinite(limit) ? limit : 300;
    const safeLimit = Math.max(1, Math.min(1_000, Math.trunc(rawLimit)));
    if (sportIds && sportIds.length > 0) {
      const cleanIds = sportIds
        .filter((id) => Number.isSafeInteger(id) && id > 0)
        .slice(0, 200);
      if (cleanIds.length === 0) return [];
      return this.ctx.storage.sql
        .exec<PpmSportRow>(
          `SELECT sport_id, name, sort_order, period_order, updated_at_ms
           FROM ppm_sports
           WHERE sport_id IN (SELECT value FROM json_each(?))
           ORDER BY sport_id ASC
           LIMIT ?`,
          JSON.stringify(cleanIds),
          safeLimit,
        )
        .toArray();
    }
    return this.ctx.storage.sql
      .exec<PpmSportRow>(
        `SELECT sport_id, name, sort_order, period_order, updated_at_ms
         FROM ppm_sports
         ORDER BY sport_id ASC
         LIMIT ?`,
        safeLimit,
      )
      .toArray();
  }

  /** Query codec-resolved Pandora wager types stored in SQLite (`ppm_wager_types`). */
  queryMarkets(
    options: {
      readonly marketIds?: readonly number[] | undefined;
      readonly standardOnly?: boolean | undefined;
      readonly codec?: string | null | undefined;
      readonly limit?: number | undefined;
    } = {},
  ): PpmWagerTypeRow[] {
    const rawLimit = Number.isFinite(options.limit) ? options.limit! : 3_000;
    const safeLimit = Math.max(1, Math.min(5_000, Math.trunc(rawLimit)));
    const clauses: string[] = [];
    const params: Array<number | string> = [];
    if (options.marketIds && options.marketIds.length > 0) {
      const cleanIds = options.marketIds
        .filter((id) => Number.isSafeInteger(id) && id > 0)
        .slice(0, 200);
      if (cleanIds.length === 0) return [];
      clauses.push("market_id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(cleanIds));
    }
    if (options.standardOnly) {
      clauses.push("is_standard_line = 1");
    }
    if (options.codec && options.codec.trim() !== "") {
      clauses.push("codec = ?");
      params.push(options.codec.trim());
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(safeLimit);
    return this.ctx.storage.sql
      .exec<PpmWagerTypeRow>(
        `SELECT market_id, name, short_name, tp, mc_id, mc_name, codec,
                line_subtype, is_standard_line, is_binary_packed, is_destroyed,
                flavor_divergent, updated_at_ms
         FROM ppm_wager_types
         ${whereSql}
         ORDER BY market_id ASC
         LIMIT ?`,
        ...params,
      )
      .toArray();
  }

  /** Query hydrated event/team tuples (`ppm_events`) for R2 tick/wager team-pair joins. */
  queryEvents(
    options: {
      readonly eventIds?: readonly number[] | undefined;
      readonly sportId?: number | null | undefined;
      readonly inPlayOnly?: boolean | undefined;
      readonly limit?: number | undefined;
    } = {},
  ): PpmEventRow[] {
    const rawLimit = Number.isFinite(options.limit) ? options.limit! : 500;
    const safeLimit = Math.max(1, Math.min(5_000, Math.trunc(rawLimit)));
    const clauses: string[] = [];
    const params: Array<number | string> = [];
    if (options.eventIds && options.eventIds.length > 0) {
      const cleanIds = options.eventIds
        .filter((id) => Number.isSafeInteger(id) && id > 0)
        .slice(0, 200);
      if (cleanIds.length === 0) return [];
      clauses.push("event_id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(cleanIds));
    }
    if (
      options.sportId !== null &&
      options.sportId !== undefined &&
      Number.isSafeInteger(options.sportId) &&
      options.sportId > 0
    ) {
      clauses.push("sport_id = ?");
      params.push(options.sportId);
    }
    if (options.inPlayOnly) {
      clauses.push("in_play = 1");
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(safeLimit);
    return this.ctx.storage.sql
      .exec<PpmEventRow>(
        `SELECT event_id, sport_id, league_id, team1, team2,
                team1_id, team2_id, start_time_unix, in_play, updated_at_ms
         FROM ppm_events
         ${whereSql}
         ORDER BY start_time_unix ASC, event_id ASC
         LIMIT ?`,
        ...params,
      )
      .toArray();
  }

  /** Evaluate a bet's `[placedMs, acceptedMs]` timing window against stored live ticks. */
  evaluateBet(input: BetAnomalyEvaluationInput): BetAnomalyEvaluation {
    const snipeThresholdMs = input.snipeThresholdMs ?? 15_000;
    const stallWindowMs = input.stallWindowMs ?? 30_000;
    const windowFrom = input.placedMs - stallWindowMs;
    const windowTo = input.acceptedMs + 120_000;
    const ticks = this.queryTicks([input.eventId], windowFrom, windowTo, 1_000);

    let latestAtPlacementMs: number | null = null;
    let latestAtAcceptBlocked = false;
    let hasTickAtOrBeforeAccept = false;
    let scoreDuringDelay = false;
    let firstScoreAfterPlacementMs: number | null = null;

    for (const tick of ticks) {
      if (tick.ts_ms <= input.placedMs) {
        latestAtPlacementMs = tick.ts_ms;
      }
      if (tick.ts_ms <= input.acceptedMs) {
        latestAtAcceptBlocked = tick.is_blocked === 1;
        hasTickAtOrBeforeAccept = true;
      }
      if (
        tick.score_changed === 1 &&
        tick.ts_ms > input.placedMs &&
        tick.ts_ms <= input.acceptedMs
      ) {
        scoreDuringDelay = true;
      }
      if (
        tick.score_changed === 1 &&
        tick.ts_ms >= input.placedMs &&
        firstScoreAfterPlacementMs === null
      ) {
        firstScoreAfterPlacementMs = tick.ts_ms;
      }
    }

    const timeUntilScoreMs =
      firstScoreAfterPlacementMs === null
        ? null
        : firstScoreAfterPlacementMs - input.placedMs;
    const acceptedWhileBlocked =
      hasTickAtOrBeforeAccept && latestAtAcceptBlocked;
    const feedStallAtPlacement =
      latestAtPlacementMs === null ||
      input.placedMs - latestAtPlacementMs > stallWindowMs;

    const flags: string[] = [];
    if (scoreDuringDelay) flags.push("SCORE_DURING_DELAY_WINDOW");
    if (timeUntilScoreMs !== null && timeUntilScoreMs <= 5_000)
      flags.push("SUB_5S_SCORE_SNIPE");
    else if (
      timeUntilScoreMs !== null &&
      timeUntilScoreMs <= snipeThresholdMs
    ) {
      flags.push("SUB_15S_SCORE_SNIPE");
    }
    if (acceptedWhileBlocked) flags.push("ACCEPTED_WHILE_BLOCKED");
    if (feedStallAtPlacement) flags.push("FEED_STALL_AT_PLACEMENT");

    return {
      eventId: input.eventId,
      placedMs: input.placedMs,
      acceptedMs: input.acceptedMs,
      ticksInspected: ticks.length,
      timeUntilScoreMs,
      scoreDuringDelay,
      acceptedWhileBlocked,
      feedStallAtPlacement,
      flags,
    };
  }

  /** Latest market-shape classification counters emitted by extractMarketLinesFromCoefficients. */
  getLastShapeCounters(): PpmMarketShapeCounters | null {
    return this.lastShapeCounters;
  }

  /** Read-only operational snapshot (safe for `/health`, zero PII/secrets). */
  getStatus(): CollectorStatus {
    const stats = this.ctx.storage.sql
      .exec<{ total: number; unflushed: number; max_ts: number | null }>(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN flushed = 0 THEN 1 ELSE 0 END) AS unflushed,
                MAX(ts_ms) AS max_ts
         FROM ppm_live_ticks`,
      )
      .one();
    const lineStats = this.ctx.storage.sql
      .exec<{ total: number; unflushed: number; closing: number }>(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN flushed = 0 THEN 1 ELSE 0 END) AS unflushed,
                SUM(CASE WHEN is_closing = 1 THEN 1 ELSE 0 END) AS closing
         FROM ppm_line_ticks`,
      )
      .one();
    const leaguesRow = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM ppm_leagues")
      .one();
    const sportsRow = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM ppm_sports")
      .one();
    const marketsRow = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM ppm_wager_types")
      .one();
    const eventsRow = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM ppm_events")
      .one();

    const nowNs = defaultMonotonicClock.nowNs();
    // Fresh-DO stamp: every degenerate shape (no row, garbage, throwing
    // driver) maps to null → never_run via parseCronStamp (clocks.ts,
    // unit-pinned there). getStatus must never throw on an absent stamp.
    const lastCronMs = parseCronStamp(() =>
      this.ctx.storage.sql
        .exec<{ v: string }>(
          "SELECT v FROM collector_meta WHERE k = 'last_cron_ms'",
        )
        .one(),
    );
    return {
      instanceId: this.getInstanceId(),
      flavor: this.flavor,
      taxonomy: this.getTaxonomy(),
      connected: this.connected,
      running: this.running,
      leaguesCount: Number(leaguesRow.cnt ?? 0),
      sportsCount: Number(sportsRow.cnt ?? 0),
      marketsCount: Number(marketsRow.cnt ?? 0),
      eventsCount: Number(eventsRow.cnt ?? 0),
      subscribedEvents: this.subscribedIds.size,
      unsubscribedCount: this.unsubscribedCount,
      textFramesReceived: this.textFramesReceived,
      binaryFramesReceived: this.binaryFramesReceived,
      lastTextFramePrefix: this.lastTextFramePrefix,
      framesReceived: this.framesReceived,
      ticksStoredTotal: Number(stats.total ?? 0),
      ticksUnflushed: Number(stats.unflushed ?? 0),
      lineTicksStoredTotal: Number(lineStats.total ?? 0),
      lineTicksUnflushed: Number(lineStats.unflushed ?? 0),
      closingLinesStoredTotal: Number(lineStats.closing ?? 0),
      reconnectAttempts: this.reconnectAttempts,
      lastHeartbeatAgeMs:
        this.lastHeartbeatNs === null
          ? null
          : Math.round(elapsedMsFromNs(this.lastHeartbeatNs, nowNs)),
      lastCronMs,
      cronFreshness: cronFreshness(lastCronMs, defaultWallClock.nowMs()),
      lastTickTsMs: stats.max_ts === null ? null : Number(stats.max_ts),
      lastFlush: this.lastFlush,
      lastLineFlush: this.lastLineFlush,
      lastCatalogFlush: this.lastCatalogFlush,
      lastCatalogError: this.lastCatalogError,
      lastError: this.lastError,
    };
  }

  /**
   * Internal read-only SQLite inspection endpoint. Reached only via the
   * Worker router (`POST /_internal/sqlite-inspect`), which enforces
   * service-binding hostname or bearer auth before forwarding here.
   * RPC methods above are untouched; this `fetch` exists solely for the
   * service-binding caller in `bookdeskops-mcp`.
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/_internal/sqlite-inspect") {
      return Response.json(
        { error: "not_found" },
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "POST", "Cache-Control": "no-store" },
      });
    }
    try {
      const rawBody: unknown = await request.json();
      if (
        typeof rawBody !== "object" ||
        rawBody === null ||
        Array.isArray(rawBody)
      ) {
        return Response.json(
          { error: "ERR_SQL_INSPECT_INVALID_BODY" },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      const body = rawBody as SqliteInspectRequest;
      if (body.params !== undefined && !Array.isArray(body.params)) {
        return Response.json(
          { error: "ERR_SQL_INSPECT_INVALID_PARAMS" },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      const result = inspectSqliteReadOnly(
        this.ctx.storage.sql,
        body.mode,
        body.query,
        body.params ?? [],
      );
      return Response.json(result, {
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return Response.json(
        {
          error: err instanceof Error ? err.message : "ERR_SQL_INSPECT_FAILED",
        },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }
  }
}
