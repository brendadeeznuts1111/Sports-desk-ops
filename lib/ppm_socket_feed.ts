/**
 * @file lib/ppm_socket_feed.ts
 * @description Client for the PPM push feed (`wss://pandora.ganchrow.com`).
 * Vendor staging (`wss://spandora.ganchrow.com`) is an explicit override only.
 *
 * The protocol is socket.io over engine.io v4, and it is small enough to speak
 * without the socket.io client:
 *
 *   server → `0{...}`            engine.io open
 *   client → `40`                connect the default namespace
 *   server → `40{"sid":...}`
 *   client → `42["setSocketMetadata",{partnerId,flavor}]`
 *   server → `42["setSocketMetadata",{event:"socketMetadataSet",...}]`
 *   client → `42["subscribe",["<flavor>.<distro>.<lineSet>.eventData"]]`
 *   server → `42["subscribed",[...]]`, then `451-[topic,{...}]` + a binary frame
 *
 * Binary frames are **gzip-compressed JSON** (`1f 8b 08`): a full snapshot with
 * `isDiff: false`, then deltas with `isDiff: true`.
 *
 * The socket is injected (`socketFactory`) so the state machine is testable
 * without the network; `decodePpmFrame` is pure and tested against a captured
 * frame.
 */

import {
  assertRemoteBridgeWsUrl,
  parseWsOpenError,
  sanitizeWsText,
} from "./ws_backpressure.ts";

export interface PpmFrame {
  readonly isDiff: boolean;
  /**
   * `null` for a notification frame — the feed emits gzip JSON with only
   * `isDiff` (and sometimes `ti`), carrying no data. That is legal traffic,
   * not a decode failure, so callers skip it rather than log an error.
   */
  readonly payload: Record<string, unknown> | null;
  /** Feed timestamp marker, passed through untouched. */
  readonly ti: unknown;
}

export class PpmFeedError extends Error {
  /** Node-style WebSocket error code, when the event carried one. */
  readonly code: string | undefined;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "PpmFeedError";
    this.code = code;
  }
}

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
/** Frames are complete gzip payloads; a cached strict decoder rejects bad UTF-8 instead of U+FFFD. */
const PPM_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** Decodes one binary attachment from the feed. */
export function decodePpmFrame(bytes: Uint8Array<ArrayBuffer>): PpmFrame {
  if (
    bytes.byteLength < 2 ||
    bytes[0] !== GZIP_MAGIC_0 ||
    bytes[1] !== GZIP_MAGIC_1
  ) {
    throw new PpmFeedError(
      `frame is not gzip (head ${Array.from(bytes.slice(0, 2))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(" ")})`,
    );
  }
  let decompressed: ReturnType<typeof Bun.gunzipSync>;
  try {
    decompressed = Bun.gunzipSync(bytes);
  } catch (error) {
    throw new PpmFeedError(`gunzip failed: ${(error as Error).message}`);
  }
  let text: string;
  try {
    text = PPM_UTF8.decode(decompressed);
  } catch (error) {
    throw new PpmFeedError(`frame is not UTF-8: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new PpmFeedError(`frame is not JSON: ${(error as Error).message}`);
  }
  if (!isRecord(parsed) || typeof parsed.isDiff !== "boolean") {
    throw new PpmFeedError("frame is missing the isDiff flag");
  }
  const payload = isRecord(parsed.payload) ? parsed.payload : null;
  return { isDiff: parsed.isDiff, payload, ti: parsed.ti ?? null };
}

/** The slice of WebSocket this client needs; `WebSocket` satisfies it. */
export interface PpmSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(
    type: string,
    handler: (event: {
      data?: unknown;
      message?: unknown;
      error?: { code?: unknown } | undefined;
    }) => void,
  ): void;
}

export interface PpmSocketFeedOptions {
  /** Default: partner 118 on the prematch flavor, HERITAGE line set. */
  readonly partnerId?: string;
  readonly flavor?: string;
  readonly topics?: readonly string[];
  /**
   * Explicit feed URL. When omitted, {@link resolvePpmFeedUrl} uses the
   * production host, or the vendor staging host when `staging` is true.
   */
  readonly url?: string;
  /**
   * When true and `url` is omitted, connect to
   * {@link PPM_STAGING_FEED_URL} (`spandora.ganchrow.com`). The production
   * default is unchanged.
   */
  readonly staging?: boolean;
  readonly onFrame: (frame: PpmFrame) => void;
  readonly onError?: (error: Error) => void;
  readonly onReady?: () => void;
  /** Injection point for tests. */
  readonly socketFactory?: (url: string) => PpmSocketLike;
}

/** Production PPM Socket.IO host. Canonical client and Worker default. */
export const PPM_PRODUCTION_FEED_HOST = "pandora.ganchrow.com";

/**
 * Vendor staging PPM Socket.IO host. Same wire shape as production; never a
 * source of record. Select it only through an explicit override.
 */
export const PPM_STAGING_FEED_HOST = "spandora.ganchrow.com";

const PPM_FEED_SOCKET_PATH = "/socket.io/?EIO=4&transport=websocket";

export const PPM_PRODUCTION_FEED_URL = `wss://${PPM_PRODUCTION_FEED_HOST}${PPM_FEED_SOCKET_PATH}`;

/** Explicit vendor-staging override; never the unattended default. */
export const PPM_STAGING_FEED_URL = `wss://${PPM_STAGING_FEED_HOST}${PPM_FEED_SOCKET_PATH}`;

/** Canonical production default, matching the live Worker `PPM_FEED_URL`. */
export const PPM_FEED_URL = PPM_PRODUCTION_FEED_URL;

export interface ResolvePpmFeedUrlOptions {
  readonly url?: string;
  readonly staging?: boolean;
  /** Optional env bag; when omitted, `Bun.env.PPM_FEED_URL` is consulted. */
  readonly env?: { readonly PPM_FEED_URL?: string | undefined };
}

/**
 * Picks the PPM Socket.IO URL: explicit `url`, then the staging flag, then a
 * non-empty `PPM_FEED_URL` env override, then the production default.
 */
export function resolvePpmFeedUrl(
  options: ResolvePpmFeedUrlOptions = {},
): string {
  const explicit = options.url?.trim();
  if (explicit) return explicit;
  if (options.staging) return PPM_STAGING_FEED_URL;
  const envUrl = (
    options.env === undefined ? Bun.env.PPM_FEED_URL : options.env.PPM_FEED_URL
  )?.trim();
  if (envUrl) return envUrl;
  return PPM_PRODUCTION_FEED_URL;
}

export const PPM_HERITAGE_TOPIC = "prematch.main.U0VWU1NWUkJSMFU9.eventData";

/** Prefix for the per-event coefficient topic: `<prefix>.<eventId>`. */
export const PPM_COEFFICIENTS_TOPIC_PREFIX =
  "prematch.main.U0VWU1NWUkJSMFU9.eventCoefficients";

/** The per-event line topic. Subscribing to the prefix alone yields nothing. */
export function coefficientTopic(eventId: string | number): string {
  return `${PPM_COEFFICIENTS_TOPIC_PREFIX}.${eventId}`;
}

/**
 * Live-state block (`m`) carried on an `eventCoefficients.<eventId>` snapshot.
 *
 * Wire shape (live flavor): `{gp, ht, m: [home, away], m_cnr?, s, t, tu}`; `m`
 * is `null` on prematch events. `m` here is the **[home, away] score pair**, not
 * a list of market ids, matching `extractScoreSnapshot` in
 * `workers/ppm-live-ticks/src/spandora_wire.ts`. Every field degrades to `null`
 * when it is absent or mistyped; nothing is coerced.
 */
export interface PpmLiveState {
  readonly period: number | null;
  readonly homeScore: number | null;
  readonly awayScore: number | null;
  readonly clockSec: number | null;
  readonly updatedAtMs: number | null;
}

/** One open market inside the object-shaped `c`: `{o:{<selection|line>: number|number[]}, r?}`. */
export interface PpmMarketPrices {
  /** Period key as sent on the wire (`m`, `h1`, `h2`, `s1..sN`). */
  readonly period: string;
  readonly marketId: string;
  /** Selection or line key -> price (or price list). Non-numeric values are dropped. */
  readonly outcomes: Readonly<Record<string, number | readonly number[]>>;
}

export interface PpmCoefficientPayload {
  readonly eventId: string;
  /** Flat numeric vector when `c` is an array; empty when the event has no open market. */
  readonly coefficients: readonly number[];
  /** Open markets when `c` is an object; empty for an array-shaped or empty `c`. */
  readonly markets: readonly PpmMarketPrices[];
  /** `null` when the event carries no live-state block (every prematch event). */
  readonly live: PpmLiveState | null;
}

/** Pure readers for the `eventCoefficients` payload; no state, no I/O. */
class PpmCoefficientWire {
  static finiteNumber(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  static liveState(raw: unknown): PpmLiveState | null {
    if (!isRecord(raw)) return null;
    const score = Array.isArray(raw.m) && raw.m.length >= 2 ? raw.m : null;
    return {
      period: PpmCoefficientWire.finiteNumber(raw.gp),
      homeScore: PpmCoefficientWire.finiteNumber(score?.[0]),
      awayScore: PpmCoefficientWire.finiteNumber(score?.[1]),
      clockSec: PpmCoefficientWire.finiteNumber(raw.t),
      updatedAtMs: PpmCoefficientWire.finiteNumber(raw.tu),
    };
  }

  static price(value: unknown): number | readonly number[] | null {
    const single = PpmCoefficientWire.finiteNumber(value);
    if (single !== null) return single;
    if (!Array.isArray(value)) return null;
    const list = value.filter(
      (entry): entry is number =>
        PpmCoefficientWire.finiteNumber(entry) !== null,
    );
    return list.length > 0 ? list : null;
  }

  static markets(raw: Record<string, unknown>): PpmMarketPrices[] {
    const markets: PpmMarketPrices[] = [];
    for (const [period, byMarket] of Object.entries(raw)) {
      if (!isRecord(byMarket)) continue;
      for (const [marketId, market] of Object.entries(byMarket)) {
        if (!isRecord(market) || !isRecord(market.o)) continue;
        const outcomes: Record<string, number | readonly number[]> = {};
        for (const [key, value] of Object.entries(market.o)) {
          const price = PpmCoefficientWire.price(value);
          if (price !== null) outcomes[key] = price;
        }
        if (Object.keys(outcomes).length > 0) {
          markets.push({ period, marketId, outcomes });
        }
      }
    }
    return markets;
  }
}

/**
 * Decodes a coefficient frame.
 *
 * `c` is `[]` for an event with no open market and an object
 * `{<period>: {<marketId>: {o: {...}}}}` otherwise; both shapes are accepted.
 * `m` is the live-state block (score pair, period, clock) or `null`.
 * Empty stays empty; it is never turned into a price. The full price table for
 * a prematch event still comes from the HTTP bootstrap (see `ppm_bootstrap.ts`).
 */
export function decodeCoefficientFrame(
  bytes: Uint8Array<ArrayBuffer>,
): PpmCoefficientPayload {
  const frame = decodePpmFrame(bytes);
  const payload = frame.payload;
  if (!payload || typeof payload.id !== "string") {
    throw new PpmFeedError("coefficient frame is missing its event id");
  }
  const coefficients = Array.isArray(payload.c)
    ? payload.c.filter((value): value is number => typeof value === "number")
    : [];
  const markets = isRecord(payload.c)
    ? PpmCoefficientWire.markets(payload.c)
    : [];
  return {
    eventId: payload.id,
    coefficients,
    markets,
    live: PpmCoefficientWire.liveState(payload.m),
  };
}

import { createStateMachine, defineStateGraph } from "./state_machine.ts";
import { isRecord } from "./shared_primitives.ts";

export const PPM_HANDSHAKE_STATES = [
  "awaiting_eio_open",
  "awaiting_sio_connect",
  "awaiting_metadata_ack",
  "awaiting_subscribed",
  "streaming",
  "closed",
] as const;
export type PpmHandshakeState = (typeof PPM_HANDSHAKE_STATES)[number];

export const PPM_HANDSHAKE_GRAPH = defineStateGraph(
  "PpmSocketHandshake",
  PPM_HANDSHAKE_STATES,
  {
    awaiting_eio_open: ["awaiting_sio_connect", "closed"],
    awaiting_sio_connect: ["awaiting_metadata_ack", "closed"],
    awaiting_metadata_ack: ["awaiting_subscribed", "closed"],
    awaiting_subscribed: ["streaming", "closed"],
    streaming: ["closed"],
    closed: [],
  },
);

type PpmHandshakeSnapshot = { readonly kind: PpmHandshakeState };

export interface PpmFeedHandle {
  readonly state: PpmHandshakeState;
  close(): void;
}

/**
 * Connects, performs the handshake, and forwards decoded frames. Returns a
 * handle with `close()` and observable `state`. Incoming events are gated by
 * the explicit protocol state machine; a frame that fails to decode is reported
 * through `onError` and does not stop the feed.
 */
export function connectPpmFeed(options: PpmSocketFeedOptions): PpmFeedHandle {
  const partnerId = options.partnerId ?? "118";
  const flavor = options.flavor ?? "prematch";
  const topics = options.topics ?? [PPM_HERITAGE_TOPIC];
  const url = resolvePpmFeedUrl(options);
  const factory =
    options.socketFactory ??
    ((target: string) =>
      new WebSocket(assertRemoteBridgeWsUrl(target)) as PpmSocketLike);
  const report = (error: Error): void => options.onError?.(error);

  const machine = createStateMachine<PpmHandshakeSnapshot>({
    graph: PPM_HANDSHAKE_GRAPH,
    initial: { kind: "awaiting_eio_open" },
  });

  let socket: PpmSocketLike;
  try {
    socket = factory(url);
  } catch (error) {
    machine.transition({ kind: "closed" }, "connect_failed");
    const detail = sanitizeWsText(
      error instanceof Error ? error.message : String(error),
    );
    report(
      new PpmFeedError(
        detail.length > 0 ? `connect failed: ${detail}` : "connect failed",
      ),
    );
    return {
      get state() {
        return machine.kind;
      },
      close: () => {},
    };
  }

  const send = (data: string): void => {
    if (machine.kind === "closed") return;
    try {
      socket.send(data);
    } catch (error) {
      const detail = sanitizeWsText(
        error instanceof Error ? error.message : String(error),
      );
      report(
        new PpmFeedError(
          detail.length > 0 ? `send failed: ${detail}` : "send failed",
        ),
      );
    }
  };

  socket.addEventListener("message", (event) => {
    const phase = machine.kind;
    if (phase === "closed") return;

    const data = event.data;
    if (typeof data === "string") {
      // Engine.IO v4 heartbeat ping ("2") -> pong ("3") in any open phase.
      if (data === "2") {
        send("3");
        return;
      }
      switch (phase) {
        case "awaiting_eio_open":
          if (data.startsWith("0")) {
            machine.transition({ kind: "awaiting_sio_connect" }, "eio_open");
            send("40");
          }
          return;
        case "awaiting_sio_connect":
          if (data.startsWith("40")) {
            machine.transition(
              { kind: "awaiting_metadata_ack" },
              "sio_connect",
            );
            send(
              `42["setSocketMetadata",${JSON.stringify({ partnerId, flavor })}]`,
            );
          }
          return;
        case "awaiting_metadata_ack":
          if (
            data.startsWith('42["setSocketMetadata"') &&
            data.includes("socketMetadataSet")
          ) {
            machine.transition({ kind: "awaiting_subscribed" }, "metadata_set");
            send(`42["subscribe",${JSON.stringify([...topics])}]`);
          }
          return;
        case "awaiting_subscribed":
          if (data.startsWith('42["subscribed"')) {
            machine.transition({ kind: "streaming" }, "subscribed");
            options.onReady?.();
          }
          return;
        case "streaming":
          return;
      }
    }

    // Binary gzip attachments are only valid after `subscribe` has been sent.
    if (
      (phase === "awaiting_subscribed" || phase === "streaming") &&
      (data instanceof ArrayBuffer || data instanceof Uint8Array)
    ) {
      try {
        const bytes = new Uint8Array(data.byteLength);
        bytes.set(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
        options.onFrame(decodePpmFrame(bytes));
      } catch (error) {
        report(error as Error);
      }
    }
  });

  socket.addEventListener("error", (event) => {
    if (machine.kind === "closed") return;
    const { code, message } = parseWsOpenError(event as unknown as Event);
    const detail =
      code !== undefined && message.length > 0
        ? `socket error (${code}): ${message}`
        : code !== undefined
          ? `socket error: ${code}`
          : message.length > 0
            ? `socket error: ${message}`
            : "socket error";
    report(new PpmFeedError(detail, code));
  });

  return {
    get state(): PpmHandshakeState {
      return machine.kind;
    },
    close: () => {
      if (machine.kind === "closed") return;
      machine.transition({ kind: "closed" }, "close");
      try {
        socket.close();
      } catch {
        // ignore: closing an already-closed WebSocket is harmless
      }
    },
  };
}
