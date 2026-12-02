/**
 * @file lib/ws_send_status.ts
 * @description One reading of `ServerWebSocket.send()` / `publish()` results.
 *
 * `ServerWebSocketSendStatus` from `"bun"` is a plain `number` (`@types/bun@1.4.5`, `serve.d.ts`):
 *  - `> 0` bytes sent;
 *  - `-1` queued behind backpressure (the frame is not lost, the client is slow);
 *  - `0` dropped (closed socket, or past `backpressureLimit` with `closeOnBackpressureLimit: false`).
 * An empty payload (`ws.send("")`, `ping()`, `pong()`) succeeds and also returns `0`, so the caller
 * says when the payload was empty.
 */
import type { ServerWebSocketSendStatus } from "bun";

/** What one send did, with the empty-payload `0` already resolved. */
export type WsSendOutcome = "SENT" | "BACKPRESSURE" | "DROPPED";

export class WsSendStatus {
  /** `send()` status while the frame waits behind a slow reader. */
  static readonly BACKPRESSURE: ServerWebSocketSendStatus = -1;
  /** `send()` status for a dropped frame (and for a delivered empty payload). */
  static readonly DROPPED: ServerWebSocketSendStatus = 0;

  /**
   * Classify a status. Bun only returns `-1` for backpressure; any negative is treated the same
   * way, and a non-finite value is never read as delivered.
   */
  static classify(
    status: ServerWebSocketSendStatus,
    emptyPayload = false,
  ): WsSendOutcome {
    if (status > 0) return "SENT";
    if (status < 0) return "BACKPRESSURE";
    if (status === 0 && emptyPayload) return "SENT";
    return "DROPPED";
  }

  /** True when the frame went out without backpressure and was not dropped. */
  static isClean(
    status: ServerWebSocketSendStatus,
    emptyPayload = false,
  ): boolean {
    return WsSendStatus.classify(status, emptyPayload) === "SENT";
  }

  /** True when Bun queued the frame behind a slow reader (`-1`). */
  static isBackpressure(status: ServerWebSocketSendStatus): boolean {
    return WsSendStatus.classify(status) === "BACKPRESSURE";
  }

  /** True when the frame was dropped (`0` for a non-empty payload). */
  static isDropped(
    status: ServerWebSocketSendStatus,
    emptyPayload = false,
  ): boolean {
    return WsSendStatus.classify(status, emptyPayload) === "DROPPED";
  }
}
