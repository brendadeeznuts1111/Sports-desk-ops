/**
 * @file lib/fourcasters_stream_client.ts
 * @description Native Bun/WebSocket streaming client for the 4casters Upgraded Price Feed
 * (wss://streaming-api.4casters.io/).
 *
 * Features:
 * - Authorization header from env (FOURCASTERS_API_KEY / FOURCASTERS_TOKEN), never hardcoded or logged
 * - JSON 2-tuple framing [type, payload] via FourcastersProtocol
 * - Live order-book state store (snapshot-subscribed full & incremental resume, sideUpdate,
 *   gameUpdate, matchedVolumeUpdate, heartbeat)
 * - Client-side 5,000 subscription & 2,000 pending command guards
 * - Bounded exponential backoff with jitter + automatic resubscribe with persisted resumeToken
 * - Structured JSON logs carrying TraceId
 */

import {
  FOURCASTERS_CLOSE_CODE_SLOW_CONSUMER,
  FOURCASTERS_CLOSE_CODE_SUBSCRIPTION_LIMIT_OR_LOST,
  FOURCASTERS_MAX_PENDING_COMMANDS,
  FOURCASTERS_MAX_SUBSCRIPTIONS,
  FOURCASTERS_STREAM_URL,
  FourcastersProtocol,
  type FourcastersErrorPayload,
  type FourcastersGameUpdatePayload,
  type FourcastersHeartbeatPayload,
  type FourcastersHelloPayload,
  type FourcastersMatchedVolumeUpdatePayload,
  type FourcastersSideUpdatePayload,
  type FourcastersSnapshotPayload,
  type FourcastersSubscribeCommand,
  type FourcastersSubscribeFailedPayload,
  type FourcastersSubscriptionScope,
  type FourcastersUnsubscribeCommand,
} from "./fourcasters_protocol.ts";
import { FourcastersOrderBookStore } from "./fourcasters_orderbook.ts";

export type FourcastersConnectionState =
  "idle" | "connecting" | "connected" | "reconnecting" | "closed";

export interface FourcastersStreamLogEntry {
  readonly ts: string;
  readonly level: "debug" | "info" | "warn" | "error";
  readonly component: "fourcasters-price-feed";
  readonly traceId: string;
  readonly connectionId?: string | null;
  readonly event: string;
  readonly detail?: Readonly<Record<string, unknown>> | undefined;
}

export type FourcastersStreamLogSink = (
  entry: FourcastersStreamLogEntry,
) => void;

export interface FourcastersResumeTokenStore {
  load(): Promise<string | null>;
  save(token: string): Promise<void>;
}

export class MemoryResumeTokenStore implements FourcastersResumeTokenStore {
  private token: string | null;

  constructor(initialToken: string | null = null) {
    this.token = initialToken;
  }

  async load(): Promise<string | null> {
    return this.token;
  }

  async save(token: string): Promise<void> {
    this.token = token;
  }
}

export class FileResumeTokenStore implements FourcastersResumeTokenStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async load(): Promise<string | null> {
    const file = Bun.file(this.filePath);
    if (!(await file.exists())) return null;
    const text = (await file.text()).trim();
    return text.length > 0 ? text : null;
  }

  async save(token: string): Promise<void> {
    await Bun.write(this.filePath, `${token.trim()}\n`);
  }
}

export interface FourcastersSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  addEventListener(
    type: "close",
    listener: (event: {
      readonly code: number;
      readonly reason: string;
    }) => void,
  ): void;
  addEventListener(
    type: "error",
    listener: (event: {
      readonly message?: string;
      readonly error?: unknown;
    }) => void,
  ): void;
}

export type FourcastersSocketFactory = (
  url: string,
  headers: Readonly<Record<string, string>>,
) => FourcastersSocketLike;

export interface FourcastersReconnectConfig {
  readonly enabled: boolean;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
  readonly maxAttempts: number | null;
}

export const DEFAULT_RECONNECT_CONFIG: FourcastersReconnectConfig = {
  enabled: true,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  jitterRatio: 0.25,
  maxAttempts: null,
};

export interface FourcastersStreamEvents {
  readonly hello: FourcastersHelloPayload;
  readonly snapshot: FourcastersSnapshotPayload;
  readonly sideUpdate: FourcastersSideUpdatePayload;
  readonly gameUpdate: FourcastersGameUpdatePayload;
  readonly matchedVolumeUpdate: FourcastersMatchedVolumeUpdatePayload;
  readonly heartbeat: FourcastersHeartbeatPayload;
  readonly subscribeFailed: FourcastersSubscribeFailedPayload;
  readonly error: FourcastersErrorPayload;
  readonly stateChange: {
    readonly from: FourcastersConnectionState;
    readonly to: FourcastersConnectionState;
    readonly code?: number | undefined;
    readonly reason?: string | undefined;
  };
}

export type FourcastersEventName = keyof FourcastersStreamEvents;
export type FourcastersEventListener<K extends FourcastersEventName> = (
  payload: FourcastersStreamEvents[K],
) => void;

export interface FourcastersStreamClientOptions {
  readonly url?: string;
  readonly token?: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly traceId?: string;
  readonly orderBook?: FourcastersOrderBookStore;
  readonly resumeTokenStore?: FourcastersResumeTokenStore;
  readonly reconnect?: Partial<FourcastersReconnectConfig>;
  readonly initialSubscriptions?: readonly FourcastersSubscriptionScope[];
  readonly useUrlSubscriptions?: boolean;
  readonly socketFactory?: FourcastersSocketFactory;
  readonly logSink?: FourcastersStreamLogSink;
  readonly random?: () => number;
  readonly setTimer?: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

interface BunWebSocketConstructor {
  new (
    url: string,
    options?: { readonly headers?: Readonly<Record<string, string>> },
  ): FourcastersSocketLike;
}

const WS_OPEN = 1;

export class FourcastersStreamClient {
  readonly traceId: string;
  readonly orderBook: FourcastersOrderBookStore;

  private readonly url: string;
  private readonly token: string | null;
  private readonly resumeTokenStore: FourcastersResumeTokenStore;
  private readonly reconnectConfig: FourcastersReconnectConfig;
  private readonly useUrlSubscriptions: boolean;
  private readonly socketFactory: FourcastersSocketFactory;
  private readonly logSink: FourcastersStreamLogSink;
  private readonly random: () => number;
  private readonly setTimer: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  private readonly desiredScopes = new Map<
    string,
    FourcastersSubscriptionScope
  >();
  private readonly listeners = new Map<
    FourcastersEventName,
    Set<(payload: unknown) => void>
  >();

  private socket: FourcastersSocketLike | null = null;
  private state: FourcastersConnectionState = "idle";
  private connectionId: string | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingCommands = 0;
  private manuallyClosed = false;

  constructor(options: FourcastersStreamClientOptions = {}) {
    this.url = options.url ?? FOURCASTERS_STREAM_URL;
    this.token =
      options.token !== undefined
        ? options.token
        : FourcastersProtocol.resolveAuthToken(options.env);
    this.traceId = options.traceId ?? crypto.randomUUID();
    this.orderBook = options.orderBook ?? new FourcastersOrderBookStore();
    this.resumeTokenStore =
      options.resumeTokenStore ?? new MemoryResumeTokenStore();
    this.reconnectConfig = {
      ...DEFAULT_RECONNECT_CONFIG,
      ...options.reconnect,
    };
    this.useUrlSubscriptions = options.useUrlSubscriptions ?? false;
    this.socketFactory =
      options.socketFactory ?? FourcastersStreamClient.defaultSocketFactory;
    this.logSink = options.logSink ?? FourcastersStreamClient.defaultLogSink;
    this.random = options.random ?? Math.random;
    this.setTimer = options.setTimer ?? setTimeout;
    this.clearTimer = options.clearTimer ?? clearTimeout;

    if (options.initialSubscriptions) {
      for (const scope of options.initialSubscriptions) {
        this.registerDesiredScope(scope);
      }
    }
  }

  static defaultSocketFactory(
    url: string,
    headers: Readonly<Record<string, string>>,
  ): FourcastersSocketLike {
    const BunWs = WebSocket as unknown as BunWebSocketConstructor;
    return new BunWs(url, { headers });
  }

  static defaultLogSink(_entry: FourcastersStreamLogEntry): void {
    // Quiet by default; callers pass a JSON stdout/stderr sink when desired.
  }

  static computeBackoffDelayMs(
    attempt: number,
    config: FourcastersReconnectConfig,
    randomValue: number,
  ): number {
    const clampedAttempt = Math.max(0, attempt);
    const expDelay = Math.min(
      config.maxDelayMs,
      config.baseDelayMs * Math.pow(2, clampedAttempt),
    );
    const jitterSpan = expDelay * config.jitterRatio;
    const clampedRand = Math.max(0, Math.min(1, randomValue));
    const jitterOffset = (clampedRand * 2 - 1) * jitterSpan;
    return Math.max(0, Math.round(expDelay + jitterOffset));
  }

  getState(): FourcastersConnectionState {
    return this.state;
  }

  getConnectionId(): string | null {
    return this.connectionId;
  }

  getReconnectAttempts(): number {
    return this.reconnectAttempts;
  }

  getDesiredSubscriptions(): readonly FourcastersSubscriptionScope[] {
    return [...this.desiredScopes.values()];
  }

  on<K extends FourcastersEventName>(
    event: K,
    listener: FourcastersEventListener<K>,
  ): () => void {
    let bucket = this.listeners.get(event);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(event, bucket);
    }
    const wrapped = listener as (payload: unknown) => void;
    bucket.add(wrapped);
    return () => {
      bucket.delete(wrapped);
    };
  }

  async connect(): Promise<void> {
    if (!this.token) {
      this.log("error", "connect_missing_credentials", {
        token: FourcastersProtocol.redactToken(this.token),
      });
      throw new Error(
        "FourcastersStreamClient cannot connect: FOURCASTERS_API_KEY or FOURCASTERS_TOKEN is required",
      );
    }

    this.manuallyClosed = false;
    this.clearReconnectTimer();

    const storedToken = await this.resumeTokenStore.load();
    if (storedToken && !this.orderBook.getLastResumeToken()) {
      this.orderBook.setLastResumeToken(storedToken);
    }

    this.openSocket();
  }

  disconnect(code = 1000, reason = "client_shutdown"): void {
    this.manuallyClosed = true;
    this.clearReconnectTimer();
    this.pendingCommands = 0;
    const current = this.socket;
    this.socket = null;
    if (current) {
      current.close(code, reason);
    }
    this.transitionState("closed", code, reason);
  }

  subscribe(command: FourcastersSubscribeCommand): void {
    const frame = FourcastersProtocol.encodeSubscribe(command);
    const scopes = FourcastersProtocol.expandSubscribeScopes(command);

    if (!FourcastersProtocol.isSingleScope(command) && command.replace) {
      const nextCount = scopes.length;
      if (nextCount > FOURCASTERS_MAX_SUBSCRIPTIONS) {
        throw new RangeError(
          `4casters subscription limit exceeded: ${nextCount} > ${FOURCASTERS_MAX_SUBSCRIPTIONS}`,
        );
      }
      this.desiredScopes.clear();
      for (const s of scopes) this.registerDesiredScope(s);
    } else {
      const projected = new Set<string>(this.desiredScopes.keys());
      for (const s of scopes) projected.add(FourcastersProtocol.scopeKey(s));
      if (projected.size > FOURCASTERS_MAX_SUBSCRIPTIONS) {
        throw new RangeError(
          `4casters subscription limit exceeded: ${projected.size} > ${FOURCASTERS_MAX_SUBSCRIPTIONS}`,
        );
      }
      for (const s of scopes) this.registerDesiredScope(s);
    }

    if (this.socket && this.socket.readyState === WS_OPEN) {
      this.sendFrame(frame);
    }
  }

  unsubscribe(command: FourcastersUnsubscribeCommand): void {
    const frame = FourcastersProtocol.encodeUnsubscribe(command);
    const scopes = FourcastersProtocol.expandSubscribeScopes(command);
    for (const s of scopes) {
      this.desiredScopes.delete(FourcastersProtocol.scopeKey(s));
    }
    if (this.socket && this.socket.readyState === WS_OPEN) {
      this.sendFrame(frame);
    }
  }

  private openSocket(): void {
    if (!this.token) return;
    this.transitionState(
      this.reconnectAttempts > 0 ? "reconnecting" : "connecting",
    );

    const resumeToken = this.orderBook.getLastResumeToken() ?? undefined;
    const connectUrl = this.useUrlSubscriptions
      ? FourcastersProtocol.buildStreamUrl(
          this.url,
          this.getDesiredSubscriptions(),
          resumeToken,
        )
      : this.url;

    this.log("info", "ws_connecting", {
      url: this.url,
      attempt: this.reconnectAttempts,
      token: FourcastersProtocol.redactToken(this.token),
      hasResumeToken: Boolean(resumeToken),
    });

    const ws = this.socketFactory(connectUrl, { Authorization: this.token });
    this.socket = ws;

    ws.addEventListener("open", () => {
      if (this.socket !== ws) return;
      this.reconnectAttempts = 0;
      this.pendingCommands = 0;
      this.transitionState("connected");
      this.log("info", "ws_open", {
        desiredSubscriptions: this.desiredScopes.size,
      });
      if (!this.useUrlSubscriptions && this.desiredScopes.size > 0) {
        this.resubscribeAll();
      }
    });

    ws.addEventListener("message", (event) => {
      if (this.socket !== ws) return;
      this.handleRawMessage(event.data);
    });

    ws.addEventListener("error", (event) => {
      if (this.socket !== ws) return;
      const detail =
        event.message ??
        (event.error instanceof Error ? event.error.message : "ws_error");
      this.log("error", "ws_error", { message: detail });
    });

    ws.addEventListener("close", (event) => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.pendingCommands = 0;

      if (event.code === FOURCASTERS_CLOSE_CODE_SLOW_CONSUMER) {
        this.log("warn", "ws_slow_consumer_close", {
          code: event.code,
          reason: event.reason,
        });
      } else if (
        event.code === FOURCASTERS_CLOSE_CODE_SUBSCRIPTION_LIMIT_OR_LOST
      ) {
        this.log("warn", "ws_subscription_limit_or_lost_close", {
          code: event.code,
          reason: event.reason,
        });
      } else {
        this.log("info", "ws_closed", {
          code: event.code,
          reason: event.reason,
        });
      }

      if (this.manuallyClosed || !this.reconnectConfig.enabled) {
        this.transitionState("closed", event.code, event.reason);
        return;
      }

      this.scheduleReconnect(event.code, event.reason);
    });
  }

  private resubscribeAll(): void {
    const resumeToken = this.orderBook.getLastResumeToken();
    for (const scope of this.desiredScopes.values()) {
      const withResume: FourcastersSubscriptionScope = resumeToken
        ? { ...scope, resumeToken }
        : scope;
      const frame = FourcastersProtocol.encodeSubscribe(withResume);
      this.sendFrame(frame);
    }
  }

  private sendFrame(frame: string): void {
    if (!this.socket || this.socket.readyState !== WS_OPEN) return;
    if (this.pendingCommands >= FOURCASTERS_MAX_PENDING_COMMANDS) {
      throw new RangeError(
        `4casters pending command limit exceeded: ${this.pendingCommands} >= ${FOURCASTERS_MAX_PENDING_COMMANDS}`,
      );
    }
    this.pendingCommands += 1;
    this.socket.send(frame);
  }

  private handleRawMessage(rawData: unknown): void {
    if (
      typeof rawData !== "string" &&
      !(rawData instanceof ArrayBuffer) &&
      !(rawData instanceof Uint8Array)
    ) {
      this.log("warn", "ws_unsupported_frame_type", {
        type: typeof rawData,
      });
      return;
    }

    const parsed = FourcastersProtocol.parseServerFrame(rawData);
    if (!parsed.ok) {
      this.log("warn", "ws_frame_parse_failed", { reason: parsed.reason });
      return;
    }

    const msg = parsed.message;
    const outcome = this.orderBook.applyMessage(msg);
    if (!outcome.applied) {
      this.log("debug", "ws_message_dropped", {
        kind: outcome.kind,
        reason: outcome.reason,
      });
    }

    switch (msg.type) {
      case "hello":
        this.connectionId = msg.payload.connectionId;
        this.log("info", "ws_hello", { connectionId: this.connectionId });
        this.emit("hello", msg.payload);
        break;
      case "snapshot-subscribed":
        this.decrementPending();
        this.persistResumeToken(msg.payload.resumeToken);
        this.emit("snapshot", msg.payload);
        break;
      case "snapshot":
        this.persistResumeToken(msg.payload.resumeToken);
        this.emit("snapshot", msg.payload);
        break;
      case "sideUpdate":
        this.persistResumeToken(msg.payload.resumeToken);
        this.emit("sideUpdate", msg.payload);
        break;
      case "gameUpdate":
        this.persistResumeToken(msg.payload.resumeToken);
        this.emit("gameUpdate", msg.payload);
        break;
      case "matchedVolumeUpdate":
        this.emit("matchedVolumeUpdate", msg.payload);
        break;
      case "heartbeat":
        this.persistResumeToken(msg.payload.resumeToken);
        this.emit("heartbeat", msg.payload);
        break;
      case "unsubscribed":
        this.decrementPending();
        this.persistResumeToken(msg.payload.resumeToken);
        break;
      case "subscribeFailed":
        this.decrementPending();
        this.log("warn", "ws_subscribe_failed", {
          scope: msg.payload.scope,
          reason: msg.payload.reason,
        });
        this.emit("subscribeFailed", msg.payload);
        break;
      case "error":
        this.decrementPending();
        this.log("error", "ws_server_error", { reason: msg.payload.reason });
        this.emit("error", msg.payload);
        break;
      case "notSubscribed":
        this.log("debug", "ws_not_subscribed", {
          message: msg.payload.message,
        });
        break;
      case "unknown":
        this.log("debug", "ws_unknown_message_ignored", {
          rawType: msg.rawType,
        });
        break;
    }
  }

  private persistResumeToken(token: string): void {
    void this.resumeTokenStore.save(token).catch((err: unknown) => {
      this.log("warn", "resume_token_persist_failed", {
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private scheduleReconnect(code: number, reason: string): void {
    if (
      this.reconnectConfig.maxAttempts !== null &&
      this.reconnectAttempts >= this.reconnectConfig.maxAttempts
    ) {
      this.log("error", "ws_reconnect_exhausted", {
        attempts: this.reconnectAttempts,
      });
      this.transitionState("closed", code, reason);
      return;
    }

    const delayMs = FourcastersStreamClient.computeBackoffDelayMs(
      this.reconnectAttempts,
      this.reconnectConfig,
      this.random(),
    );
    this.reconnectAttempts += 1;
    this.transitionState("reconnecting", code, reason);
    this.log("info", "ws_reconnect_scheduled", {
      attempt: this.reconnectAttempts,
      delayMs,
    });

    this.clearReconnectTimer();
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      if (!this.manuallyClosed) {
        this.openSocket();
      }
    }, delayMs);
  }

  private registerDesiredScope(scope: FourcastersSubscriptionScope): void {
    const cleanScope: FourcastersSubscriptionScope =
      scope.scope === "game"
        ? { scope: "game", gameID: scope.gameID }
        : scope.scope === "league"
          ? { scope: "league", league: scope.league }
          : scope.scope === "sport"
            ? { scope: "sport", sport: scope.sport }
            : { scope: "all" };
    this.desiredScopes.set(
      FourcastersProtocol.scopeKey(cleanScope),
      cleanScope,
    );
  }

  private decrementPending(): void {
    if (this.pendingCommands > 0) this.pendingCommands -= 1;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private transitionState(
    to: FourcastersConnectionState,
    code?: number,
    reason?: string,
  ): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    this.emit("stateChange", { from, to, code, reason });
  }

  private emit<K extends FourcastersEventName>(
    event: K,
    payload: FourcastersStreamEvents[K],
  ): void {
    const bucket = this.listeners.get(event);
    if (!bucket) return;
    for (const listener of bucket) {
      listener(payload);
    }
  }

  private log(
    level: FourcastersStreamLogEntry["level"],
    event: string,
    detail?: Readonly<Record<string, unknown>>,
  ): void {
    this.logSink({
      ts: new Date().toISOString(),
      level,
      component: "fourcasters-price-feed",
      traceId: this.traceId,
      connectionId: this.connectionId,
      event,
      detail,
    });
  }
}
