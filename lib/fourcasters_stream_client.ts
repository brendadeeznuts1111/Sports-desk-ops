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
  FOURCASTERS_MAX_URL_SUBSCRIPTIONS,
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
import { rename, unlink } from "node:fs/promises";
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

/** Thrown by connect() when no FOURCASTERS_API_KEY / FOURCASTERS_TOKEN credential is available. */
export class FourcastersAuthError extends Error {
  override readonly name = "FourcastersAuthError";

  constructor(
    message = "FourcastersStreamClient cannot connect: FOURCASTERS_API_KEY or FOURCASTERS_TOKEN is required",
  ) {
    super(message);
  }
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

  /** Atomic write: write a unique temp file in the same directory, then rename over the target. */
  async save(token: string): Promise<void> {
    const tmpPath = `${this.filePath}.${crypto.randomUUID()}.tmp`;
    try {
      await Bun.write(tmpPath, `${token.trim()}\n`);
      await rename(tmpPath, this.filePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {
        // signal-honesty: intentional-ignore - best-effort cleanup of the temp file.
      });
      throw err;
    }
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
  /** Remaining expected server responses for each in-flight command, in send order. */
  private readonly pendingAcks: number[] = [];
  /** Subscriptions this connection holds (confirmed or optimistically requested). */
  private readonly heldScopes = new Set<string>();
  /** Scopes beyond the 100 URL subscribe params, sent as subscribe frames after open. */
  private urlOverflowScopes: FourcastersSubscriptionScope[] = [];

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

  /** Commands sent on the current connection that still await a server response. */
  getPendingCommandCount(): number {
    return this.pendingCommands;
  }

  /** Subscriptions believed held on the current connection. */
  getHeldSubscriptions(): readonly string[] {
    return [...this.heldScopes].sort();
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
      throw new FourcastersAuthError();
    }

    this.manuallyClosed = false;
    this.clearReconnectTimer();
    // Guard double connect(): retire any prior socket so it is never leaked.
    const prior = this.socket;
    if (prior) {
      this.socket = null;
      this.log("warn", "ws_reconnect_replacing_socket", {});
      prior.close(1000, "replaced_by_connect");
    }

    const storedToken = await this.resumeTokenStore.load();
    if (storedToken && !this.orderBook.getLastResumeToken()) {
      this.orderBook.setLastResumeToken(storedToken);
    }

    this.openSocket();
  }

  disconnect(code = 1000, reason = "client_shutdown"): void {
    this.manuallyClosed = true;
    this.clearReconnectTimer();
    this.resetPending();
    this.heldScopes.clear();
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
      this.sendFrame(frame, this.planSubscribeAcks(command));
    }
  }

  unsubscribe(command: FourcastersUnsubscribeCommand): void {
    const frame = FourcastersProtocol.encodeUnsubscribe(command);
    const scopes = FourcastersProtocol.expandSubscribeScopes(command);
    for (const s of scopes) {
      this.desiredScopes.delete(FourcastersProtocol.scopeKey(s));
    }
    if (this.socket && this.socket.readyState === WS_OPEN) {
      this.sendFrame(frame, this.planUnsubscribeAcks(command));
    }
  }

  private openSocket(): void {
    if (!this.token) return;
    this.transitionState(
      this.reconnectAttempts > 0 ? "reconnecting" : "connecting",
    );

    const resumeToken = this.orderBook.getLastResumeToken() ?? undefined;
    const desired = this.getDesiredSubscriptions();
    // A URL carries at most 100 subscribe params; overflow scopes go out as frames after open.
    const urlScopes = this.useUrlSubscriptions
      ? desired.slice(0, FOURCASTERS_MAX_URL_SUBSCRIPTIONS)
      : [];
    this.urlOverflowScopes = this.useUrlSubscriptions
      ? desired.slice(FOURCASTERS_MAX_URL_SUBSCRIPTIONS)
      : [];
    const connectUrl = this.useUrlSubscriptions
      ? FourcastersProtocol.buildStreamUrl(this.url, urlScopes, resumeToken)
      : this.url;
    this.heldScopes.clear();
    if (this.useUrlSubscriptions) {
      for (const scope of urlScopes) {
        this.heldScopes.add(FourcastersProtocol.scopeKey(scope));
      }
    }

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
      this.resetPending();
      this.transitionState("connected");
      this.log("info", "ws_open", {
        desiredSubscriptions: this.desiredScopes.size,
      });
      if (!this.useUrlSubscriptions && this.desiredScopes.size > 0) {
        this.resubscribeAll();
      } else if (this.urlOverflowScopes.length > 0) {
        const overflow = this.urlOverflowScopes;
        this.urlOverflowScopes = [];
        const resume = this.orderBook.getLastResumeToken();
        for (const scope of overflow) {
          this.sendSubscribe(
            resume ? { ...scope, resumeToken: resume } : scope,
          );
        }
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
      this.resetPending();
      this.heldScopes.clear();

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
      this.sendFrame(frame, this.planSubscribeAcks(withResume));
    }
  }

  private sendSubscribe(scope: FourcastersSubscriptionScope): void {
    if (!this.socket || this.socket.readyState !== WS_OPEN) return;
    this.sendFrame(
      FourcastersProtocol.encodeSubscribe(scope),
      this.planSubscribeAcks(scope),
    );
  }

  /**
   * Send a command. Only commands that expect at least one server response count toward the
   * 2,000 pending-command cap: per 4casters docs, a list subscribe entry the connection already
   * holds gets no response, and a list unsubscribe entry it does not hold is ignored.
   */
  private sendFrame(frame: string, expectedAcks: number): void {
    if (!this.socket || this.socket.readyState !== WS_OPEN) return;
    if (expectedAcks <= 0) {
      this.socket.send(frame);
      return;
    }
    if (this.pendingCommands >= FOURCASTERS_MAX_PENDING_COMMANDS) {
      throw new RangeError(
        `4casters pending command limit exceeded: ${this.pendingCommands} >= ${FOURCASTERS_MAX_PENDING_COMMANDS}`,
      );
    }
    this.pendingAcks.push(expectedAcks);
    this.pendingCommands = this.pendingAcks.length;
    this.socket.send(frame);
  }

  private planSubscribeAcks(command: FourcastersSubscribeCommand): number {
    if (FourcastersProtocol.isSingleScope(command)) {
      const key = FourcastersProtocol.scopeKey(command);
      // Re-subscribing a held single scope: server sends unsubscribed, then snapshot-subscribed.
      const expected = this.heldScopes.has(key) ? 2 : 1;
      this.heldScopes.add(key);
      return expected;
    }
    const named = new Set<string>();
    for (const scope of FourcastersProtocol.expandSubscribeScopes(command)) {
      named.add(FourcastersProtocol.scopeKey(scope));
    }
    let expected = 0;
    for (const key of named) {
      if (!this.heldScopes.has(key)) expected += 1;
    }
    if (command.replace === true) {
      for (const key of this.heldScopes) {
        if (!named.has(key)) expected += 1;
      }
      this.heldScopes.clear();
    }
    for (const key of named) this.heldScopes.add(key);
    return expected;
  }

  private planUnsubscribeAcks(command: FourcastersUnsubscribeCommand): number {
    if (FourcastersProtocol.isSingleScope(command)) {
      // Single unsubscribe always answers: unsubscribed, or error if not held.
      this.heldScopes.delete(FourcastersProtocol.scopeKey(command));
      return 1;
    }
    let expected = 0;
    for (const scope of FourcastersProtocol.expandSubscribeScopes(command)) {
      const key = FourcastersProtocol.scopeKey(scope);
      if (this.heldScopes.delete(key)) expected += 1;
    }
    return expected;
  }

  private resetPending(): void {
    this.pendingAcks.length = 0;
    this.pendingCommands = 0;
  }

  /** One server response for the oldest in-flight command. */
  private acknowledgePending(): void {
    if (this.pendingAcks.length === 0) return;
    const remaining = (this.pendingAcks[0] ?? 1) - 1;
    if (remaining <= 0) this.pendingAcks.shift();
    else this.pendingAcks[0] = remaining;
    this.pendingCommands = this.pendingAcks.length;
  }

  /** A server error rejects the oldest in-flight command as a whole. */
  private rejectPendingCommand(): void {
    if (this.pendingAcks.length === 0) return;
    this.pendingAcks.shift();
    this.pendingCommands = this.pendingAcks.length;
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

    const persistable = outcome.applied;

    switch (msg.type) {
      case "hello":
        this.connectionId = msg.payload.connectionId;
        this.log("info", "ws_hello", { connectionId: this.connectionId });
        this.emit("hello", msg.payload);
        break;
      case "snapshot-subscribed":
        {
          this.acknowledgePending();
          const subScope = msg.payload.scope;
          if (FourcastersProtocol.isSingleScope(subScope)) {
            this.heldScopes.add(FourcastersProtocol.scopeKey(subScope));
          }
          if (persistable) this.persistResumeToken(msg.payload.resumeToken);
        }
        this.emit("snapshot", msg.payload);
        break;
      case "snapshot":
        if (persistable) this.persistResumeToken(msg.payload.resumeToken);
        this.emit("snapshot", msg.payload);
        break;
      case "sideUpdate":
        if (persistable) this.persistResumeToken(msg.payload.resumeToken);
        this.emit("sideUpdate", msg.payload);
        break;
      case "gameUpdate":
        if (persistable) this.persistResumeToken(msg.payload.resumeToken);
        this.emit("gameUpdate", msg.payload);
        break;
      case "matchedVolumeUpdate":
        this.emit("matchedVolumeUpdate", msg.payload);
        break;
      case "heartbeat":
        if (persistable) this.persistResumeToken(msg.payload.resumeToken);
        this.emit("heartbeat", msg.payload);
        break;
      case "unsubscribed": {
        this.acknowledgePending();
        const endedScope = msg.payload.scope;
        if (FourcastersProtocol.isSingleScope(endedScope)) {
          this.heldScopes.delete(FourcastersProtocol.scopeKey(endedScope));
        }
        if (persistable) this.persistResumeToken(msg.payload.resumeToken);
        break;
      }
      case "subscribeFailed": {
        this.acknowledgePending();
        const failedScope = msg.payload.scope;
        if (FourcastersProtocol.isSingleScope(failedScope)) {
          this.heldScopes.delete(FourcastersProtocol.scopeKey(failedScope));
        }
        this.log("warn", "ws_subscribe_failed", {
          scope: msg.payload.scope,
          reason: msg.payload.reason,
        });
        this.emit("subscribeFailed", msg.payload);
        break;
      }
      case "error":
        this.rejectPendingCommand();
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
