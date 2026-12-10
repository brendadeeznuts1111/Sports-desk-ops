/**
 * @file packages/api/src/ws.ts
 * @description WebSocket topic pub/sub state machine and status telemetry for the dashboard API.
 */

import {
  DASHBOARD_WS_TOPICS,
  type DashboardWsTopic,
} from "@sportsdesk-ops/contracts";
import type { ServerWebSocket } from "bun";
import type { DashboardServerTelemetry } from "./types.ts";

export { DASHBOARD_WS_TOPICS, type DashboardWsTopic };

export type DashboardWsBinaryType = NonNullable<ServerWebSocket["binaryType"]>;

const UTF8_DECODER = new TextDecoder();

export interface WsLike {
  readonly subscriptions?: readonly string[] | undefined;
  /** Present on a real `ServerWebSocket`; configured in `open()` to control binary frame delivery. */
  binaryType?: DashboardWsBinaryType;
  subscribe(topic: string): void;
  unsubscribe(topic: string): void;
  send(data: string): unknown;
  /** Live send buffer depth in bytes on a `Bun.ServerWebSocket`. */
  getBufferedAmount?(): number;
  /** Present on a real `ServerWebSocket`; used to evict a socket that dropped a frame. */
  close?(code?: number, reason?: string): unknown;
}

export interface DashboardWsHandlerOptions {
  /** Preferred Bun `ServerWebSocket.binaryType` for incoming binary control frames (default: `"uint8array"`). */
  readonly binaryType?: DashboardWsBinaryType;
}

export interface DashboardWsStatusPayload {
  readonly totalConnectedClients: number;
  readonly topicDistribution: Readonly<Record<string, number>>;
  readonly clients: ReadonlyArray<{
    readonly id: number;
    readonly topics: readonly string[];
  }>;
  readonly serverTopics: readonly string[];
  readonly timestamp: string;
  /** Present only when the host supplied `getServerTelemetry`. */
  readonly pendingRequests?: number;
  readonly pendingWebSockets?: number;
  /** Present only when the host supplied `subscriberCounts`. */
  readonly serverSubscriberCounts?: Readonly<Record<string, number>>;
}

export function createDashboardWebSocketHandler<TWs extends WsLike>(
  clients: Set<TWs>,
  options?: DashboardWsHandlerOptions,
) {
  const preferredBinaryType: DashboardWsBinaryType =
    options?.binaryType ?? "uint8array";

  const websocket = {
    // Dashboard control messages are tiny; the uWS defaults (16 MB) would let a stuck
    // or hostile client buffer megabytes and mask a dead consumer on this socket.
    maxPayloadLength: 16 * 1024,
    backpressureLimit: 256 * 1024,
    closeOnBackpressureLimit: true,
    idleTimeout: 120,
    sendPings: true,
    open(ws: TWs) {
      if ("binaryType" in ws) {
        ws.binaryType = preferredBinaryType;
      }
      ws.subscribe("dashboard");
      ws.subscribe("live-bets");
      ws.subscribe("syndicate-alerts");
      ws.subscribe("tiers-updated");
      clients.add(ws);
    },
    message(
      ws: TWs,
      message:
        | string
        | Buffer<ArrayBufferLike>
        | ArrayBuffer
        | Uint8Array<ArrayBufferLike>,
    ) {
      try {
        const str =
          typeof message === "string"
            ? message
            : UTF8_DECODER.decode(
                message instanceof ArrayBuffer
                  ? new Uint8Array(message)
                  : new Uint8Array(
                      message.buffer,
                      message.byteOffset,
                      message.byteLength,
                    ),
              );
        if (str.startsWith("{")) {
          const parsed = JSON.parse(str) as {
            action?: "subscribe" | "unsubscribe";
            type?: string;
            topic?: string;
            topics?: string[];
          };
          const kind = parsed.type ?? parsed.action;
          if (kind === "subscribe" && parsed.topic) {
            ws.subscribe(parsed.topic);
            ws.send(
              JSON.stringify({
                type: "subscribed",
                topic: parsed.topic,
                activeTopics: ws.subscriptions ?? [],
              }),
            );
          } else if (
            kind === "subscribe-all" ||
            (kind === "subscribe" && parsed.topics)
          ) {
            const list = parsed.topics ?? [...DASHBOARD_WS_TOPICS];
            for (const t of list) ws.subscribe(t);
            ws.send(
              JSON.stringify({
                type: "subscribed-many",
                topics: list,
                activeTopics: ws.subscriptions ?? [],
              }),
            );
          } else if (kind === "unsubscribe" && parsed.topic) {
            ws.unsubscribe(parsed.topic);
            ws.send(
              JSON.stringify({
                type: "unsubscribed",
                topic: parsed.topic,
                activeTopics: ws.subscriptions ?? [],
              }),
            );
          } else if (kind === "query-subscriptions") {
            ws.send(
              JSON.stringify({
                type: "subscriptions",
                activeTopics: ws.subscriptions ?? [],
              }),
            );
          }
        }
      } catch {
        // ignore: non-JSON WebSocket ping frames are discarded (signal-honesty: intentional-ignore-nonjson-ws-ping)
      }
    },
    close(ws: TWs) {
      clients.delete(ws);
    },
  };

  const buildWsStatusPayload = (
    telemetry?: DashboardServerTelemetry,
  ): DashboardWsStatusPayload => {
    const topicCounts: Record<string, number> = {};
    const clientSummaries: Array<{ id: number; topics: readonly string[] }> =
      [];
    let clientId = 1;

    for (const ws of clients) {
      const subs = ws.subscriptions ?? [];
      clientSummaries.push({ id: clientId++, topics: [...subs] });
      for (const topic of subs) {
        topicCounts[topic] = (topicCounts[topic] || 0) + 1;
      }
    }

    return {
      totalConnectedClients: clients.size,
      topicDistribution: topicCounts,
      clients: clientSummaries,
      serverTopics: [...DASHBOARD_WS_TOPICS],
      timestamp: new Date().toISOString(),
      ...(telemetry === undefined
        ? {}
        : {
            pendingRequests: telemetry.pendingRequests,
            pendingWebSockets: telemetry.pendingWebSockets,
            ...(telemetry.subscriberCounts === undefined
              ? {}
              : { serverSubscriberCounts: telemetry.subscriberCounts }),
          }),
    };
  };

  return {
    websocket,
    buildWsStatusPayload,
  };
}

/**
 * Broadcast a topic message once to every connected client subscribed to `topic` (or all if un-scoped).
 *
 * `Bun.serve` drops frames instead of closing once a socket's send buffer is over
 * `backpressureLimit`; measured on 1.4.4, frames vanish before the server eventually evicts the
 * socket. A closed socket is recoverable (the dashboard reconnects and re-subscribes); a silent
 * gap is not, so the first non-delivery closes with 1011 "backpressure".
 */
export function publishDashboardTopicEvent<TWs extends WsLike>(
  clients: Iterable<TWs>,
  topic: DashboardWsTopic,
  message: string,
): number {
  let delivered = 0;
  for (const ws of clients) {
    const subs = ws.subscriptions;
    if (!subs || subs.length === 0 || subs.includes(topic)) {
      const status = ws.send(message);
      if (typeof status === "number" && status <= 0 && message !== "") {
        ws.close?.(1011, "backpressure");
        continue;
      }
      delivered++;
    }
  }
  return delivered;
}
