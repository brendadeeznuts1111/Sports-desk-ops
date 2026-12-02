/**
 * `ServerWebSocketSendStatus` from `"bun"` on Bun 1.4.5: how `WsSendStatus` reads `> 0` (sent),
 * `-1` (backpressure) and `0` (dropped, or a delivered empty payload), against scripted sockets and
 * a real `Bun.serve` websocket, and that the codec, the hub and the backpressure writer route their
 * results through it.
 */
import { describe, expect, expectTypeOf, test } from "bun:test";
import type { ServerWebSocketSendStatus } from "bun";
import {
  broadcastFrame,
  NSH_FRAME_BYTE_LENGTH,
  sendNshFrameToSubscriber,
  type NshSubscriberSocket,
} from "../lib/nsh_frame_codec.ts";
import { createPreviewHub } from "../lib/token_watch_preview.ts";
import {
  sendFrameOrClose,
  WS_CLOSE_BACKPRESSURE,
} from "../lib/ws_backpressure.ts";
import { WsSendStatus } from "../lib/ws_send_status.ts";

describe("WsSendStatus.classify", () => {
  test("a positive byte count is a clean send", () => {
    for (const status of [1, 5, 64, 2 ** 31 - 1]) {
      expect(WsSendStatus.classify(status)).toBe("SENT");
      expect(WsSendStatus.isClean(status)).toBe(true);
      expect(WsSendStatus.isBackpressure(status)).toBe(false);
      expect(WsSendStatus.isDropped(status)).toBe(false);
    }
  });

  test("-1 is backpressure: queued, not clean, not dropped", () => {
    expect(WsSendStatus.classify(WsSendStatus.BACKPRESSURE)).toBe(
      "BACKPRESSURE",
    );
    expect(WsSendStatus.BACKPRESSURE).toBe(-1);
    expect(WsSendStatus.isClean(-1)).toBe(false);
    expect(WsSendStatus.isBackpressure(-1)).toBe(true);
    expect(WsSendStatus.isDropped(-1)).toBe(false);
    // An empty payload never turns backpressure into a delivery.
    expect(WsSendStatus.classify(-1, true)).toBe("BACKPRESSURE");
  });

  test("0 is a drop unless the payload was empty", () => {
    expect(WsSendStatus.DROPPED).toBe(0);
    expect(WsSendStatus.classify(0)).toBe("DROPPED");
    expect(WsSendStatus.isDropped(0)).toBe(true);
    expect(WsSendStatus.isClean(0)).toBe(false);
    expect(WsSendStatus.classify(0, true)).toBe("SENT");
    expect(WsSendStatus.isClean(0, true)).toBe(true);
    expect(WsSendStatus.isDropped(0, true)).toBe(false);
  });

  test("a non-finite status is never read as delivered", () => {
    expect(WsSendStatus.classify(Number.NaN)).toBe("DROPPED");
    expect(WsSendStatus.classify(Number.NaN, true)).toBe("DROPPED");
  });

  test("ServerWebSocketSendStatus is a plain number in @types/bun@1.4.5", () => {
    expectTypeOf<ServerWebSocketSendStatus>().toEqualTypeOf<number>();
    const status: ServerWebSocketSendStatus = 64;
    expect(WsSendStatus.classify(status)).toBe("SENT");
  });
});

describe("callers route results through WsSendStatus", () => {
  test("sendFrameOrClose keeps a clean send, closes on -1 and on a dropped frame", () => {
    const run = (status: ServerWebSocketSendStatus, frame: string) => {
      const closes: Array<[number | undefined, string | undefined]> = [];
      const ok = sendFrameOrClose(
        {
          send: () => status,
          close: (code, reason) => closes.push([code, reason]),
        },
        frame,
      );
      return { ok, closes };
    };
    expect(run(15, "frame")).toEqual({ ok: true, closes: [] });
    expect(run(-1, "frame")).toEqual({
      ok: false,
      closes: [[WS_CLOSE_BACKPRESSURE, "backpressure"]],
    });
    expect(run(0, "frame")).toEqual({
      ok: false,
      closes: [[WS_CLOSE_BACKPRESSURE, "backpressure"]],
    });
    expect(run(0, "")).toEqual({ ok: true, closes: [] });
  });

  test("the binary NSH subscriber send maps sent / -1 / 0 to PUBLISHED / BACKPRESSURED / DROPPED", () => {
    const frame = new Uint8Array(NSH_FRAME_BYTE_LENGTH);
    const sends: Array<boolean | undefined> = [];
    const socketReturning = (status: ServerWebSocketSendStatus) =>
      ({
        send: (_data, compress) => {
          sends.push(compress);
          return status;
        },
        pause() {},
        resume() {},
      }) satisfies NshSubscriberSocket;
    expect(sendNshFrameToSubscriber(socketReturning(64), frame)).toEqual({
      disposition: "PUBLISHED",
      bytesOrStatus: 64,
    });
    expect(sendNshFrameToSubscriber(socketReturning(-1), frame)).toEqual({
      disposition: "BACKPRESSURED",
      bytesOrStatus: -1,
    });
    expect(sendNshFrameToSubscriber(socketReturning(0), frame)).toEqual({
      disposition: "DROPPED",
      bytesOrStatus: 0,
    });
    expect(sends).toEqual([false, false, false]);
  });

  test("broadcastFrame maps publish() results the same way", () => {
    const frame = new Uint8Array(NSH_FRAME_BYTE_LENGTH);
    const publishing = (status: ServerWebSocketSendStatus) => ({
      publish: () => status,
    });
    const dispositions = [64, -1, 0].map((status) => {
      const quiet = console.warn;
      const quietError = console.error;
      console.warn = () => {};
      console.error = () => {};
      try {
        return broadcastFrame(publishing(status), frame).disposition;
      } finally {
        console.warn = quiet;
        console.error = quietError;
      }
    });
    expect(dispositions).toEqual(["PUBLISHED", "BACKPRESSURED", "DROPPED"]);
  });

  test("the preview hub counts sent, -1 (paused) and 0 (dropped) frames separately", () => {
    const statuses = [12, -1, 0];
    const hub = createPreviewHub();
    for (const status of statuses) {
      hub.websocket.open({
        send: () => status,
        pause() {},
        resume() {},
        close() {},
      });
    }
    expect(hub.broadcast("payload")).toEqual({
      delivered: 1,
      paused: 1,
      dropped: 1,
    });
  });
});

describe("a real Bun.serve websocket (Bun 1.4.5)", () => {
  test("small frames report bytes, a 32 MiB frame reports -1, the next frame past the cap and any frame after close report 0", async () => {
    const seen: Record<string, ServerWebSocketSendStatus> = {};
    let finished!: () => void;
    const opened = new Promise<void>((resolve) => (finished = resolve));
    const server = Bun.serve({
      port: 0,
      fetch(request, srv) {
        return srv.upgrade(request)
          ? undefined
          : new Response("upgrade required", { status: 426 });
      },
      websocket: {
        open(ws) {
          seen["small"] = ws.send("hello");
          seen["empty"] = ws.send("");
          seen["binary"] = ws.send(
            new Uint8Array(NSH_FRAME_BYTE_LENGTH),
            false,
          );
          seen["huge"] = ws.send("x".repeat(32 * 1024 * 1024));
          seen["pastCap"] = ws.send("y".repeat(1024));
          ws.close();
          seen["afterClose"] = ws.send("late");
          finished();
        },
        message() {},
      },
    });
    const client = new WebSocket(server.url.href.replace(/^http/, "ws"));
    try {
      await opened;
      expect(seen["small"]).toBe(5);
      expect(seen["binary"]).toBe(NSH_FRAME_BYTE_LENGTH);
      expect(WsSendStatus.classify(seen["small"]!)).toBe("SENT");
      // The empty payload is delivered even though Bun reports 0.
      expect(seen["empty"]).toBe(0);
      expect(WsSendStatus.classify(seen["empty"]!, true)).toBe("SENT");
      expect(WsSendStatus.classify(seen["empty"]!)).toBe("DROPPED");
      expect(WsSendStatus.classify(seen["huge"]!)).toBe("BACKPRESSURE");
      expect(WsSendStatus.classify(seen["pastCap"]!)).toBe("DROPPED");
      expect(WsSendStatus.classify(seen["afterClose"]!)).toBe("DROPPED");
    } finally {
      client.close();
      server.stop(true);
    }
  });
});
