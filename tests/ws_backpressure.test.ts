import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  assertRemoteBridgeWsUrl,
  formatBridgeWsCloseError,
  formatBridgeWsOpenError,
  sanitizeWsUrl,
  sendFrameOrClose,
  WS_BACKPRESSURE_LIMIT_BYTES,
  WS_BACKPRESSURE_OPTIONS,
  WS_CLOSE_BACKPRESSURE,
} from "../lib/ws_backpressure.ts";
import {
  createBlobLiveBetsServer,
  MemoryBlobStore,
} from "../services/blob_and_live_bets_server.ts";
import { bridgeWebsocket } from "../services/sportsdesk_webview_server.ts";

type Closed = { code: number | undefined; reason: string | undefined };

function fakeSocket(status: number): {
  socket: Parameters<typeof sendFrameOrClose>[0];
  closes: Closed[];
} {
  const closes: Closed[] = [];
  return {
    closes,
    socket: {
      send: () => status,
      close: (code, reason) => {
        closes.push({ code, reason });
      },
    },
  };
}

describe("sendFrameOrClose", () => {
  test("a delivered frame (bytes > 0) keeps the socket open", () => {
    const { socket, closes } = fakeSocket(42);
    expect(sendFrameOrClose(socket, '{"type":"PONG"}')).toBe(true);
    expect(closes).toEqual([]);
  });

  test("backpressure (-1) closes with 1011", () => {
    const { socket, closes } = fakeSocket(-1);
    expect(sendFrameOrClose(socket, '{"type":"PONG"}')).toBe(false);
    expect(closes).toEqual([
      { code: WS_CLOSE_BACKPRESSURE, reason: "backpressure" },
    ]);
  });

  test("a dropped frame (0) closes with 1011 instead of leaving a silent gap", () => {
    const { socket, closes } = fakeSocket(0);
    expect(sendFrameOrClose(socket, '{"type":"PONG"}')).toBe(false);
    expect(closes).toEqual([
      { code: WS_CLOSE_BACKPRESSURE, reason: "backpressure" },
    ]);
  });

  test("an empty payload also returns 0 but is a delivery", () => {
    const { socket, closes } = fakeSocket(0);
    expect(sendFrameOrClose(socket, "")).toBe(true);
    expect(closes).toEqual([]);
  });

  test("the options cap the buffer and close at the cap", () => {
    expect(WS_BACKPRESSURE_OPTIONS).toEqual({
      backpressureLimit: WS_BACKPRESSURE_LIMIT_BYTES,
      closeOnBackpressureLimit: true,
    });
  });
});

describe("bridge hub handler", () => {
  test("carries the backpressure options", () => {
    expect(bridgeWebsocket.backpressureLimit).toBe(WS_BACKPRESSURE_LIMIT_BYTES);
    expect(bridgeWebsocket.closeOnBackpressureLimit).toBe(true);
  });

  test("an ack the socket cannot take closes it with 1011", () => {
    const { socket, closes } = fakeSocket(-1);
    bridgeWebsocket.message(
      {
        ...socket,
        subscriptions: [],
        subscribe: () => {},
        unsubscribe: () => {},
        send: () => -1,
        pause: () => {},
        resume: () => {},
      },
      JSON.stringify({ type: "PING" }),
    );
    expect(closes).toEqual([
      { code: WS_CLOSE_BACKPRESSURE, reason: "backpressure" },
    ]);
  });
});

/**
 * A real peer that completes the handshake and then never reads, so the server-side buffer fills
 * for real. Returns a handle to end it.
 */
async function stalledPeer(
  port: number,
  path: string,
): Promise<{ end: () => void }> {
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data() {},
      open(s) {
        s.write(
          `GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
        s.pause();
      },
    },
  });
  return { end: () => socket.end() };
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(25);
  }
  return check();
}

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const FRAME = "y".repeat(256 * 1024);

describe("stalled subscriber on a real Bun.serve", () => {
  test("control: without the options Bun drops frames and keeps the socket open", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, srv) =>
        srv.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {
        backpressureLimit: WS_BACKPRESSURE_LIMIT_BYTES,
        open(ws) {
          ws.subscribe("t");
        },
        message() {},
      },
    });
    stops.push(() => {
      void server.stop(true);
    });
    const peer = await stalledPeer(server.port as number, "/");
    stops.push(peer.end);
    expect(await until(() => server.subscriberCount("t") === 1, 2000)).toBe(
      true,
    );
    const statuses = new Set<number>();
    for (let i = 0; i < 100; i++) {
      const status = server.publish("t", FRAME);
      statuses.add(status > 0 ? 1 : status);
    }
    await Bun.sleep(200);
    expect(statuses.has(0)).toBe(true); // frames were dropped ...
    expect(server.subscriberCount("t")).toBe(1); // ... and nothing told the subscriber
  });

  test("gateway closes a stalled live-bets subscriber instead of dropping its frames", async () => {
    const gateway = createBlobLiveBetsServer({
      blobs: new MemoryBlobStore(),
      apiToken: "t",
      ticketSecret: "s",
      port: 0,
      hostname: "127.0.0.1",
    });
    stops.push(() => gateway.close(true));
    const port = gateway.server.port as number;
    const ticketResponse = await fetch(
      `http://127.0.0.1:${port}/api/v1/ws-tickets`,
      { method: "POST", headers: { authorization: "Bearer t" } },
    );
    const { ticket } = (await ticketResponse.json()) as { ticket: string };
    const peer = await stalledPeer(port, `/ws/live-bets?ticket=${ticket}`);
    stops.push(peer.end);
    expect(
      await until(
        () => gateway.server.subscriberCount("live-bets") === 1,
        2000,
      ),
    ).toBe(true);

    for (let i = 0; i < 100; i++) gateway.publish("live-bets", { pad: FRAME });

    expect(
      await until(
        () => gateway.server.subscriberCount("live-bets") === 0,
        3000,
      ),
    ).toBe(true);
  });
});

describe("bridgeWebsocket.error", () => {
  test("closes the socket with 1011", () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const closes: Closed[] = [];
    bridgeWebsocket.error(new Error("boom"), {
      subscriptions: [],
      subscribe: () => {},
      unsubscribe: () => {},
      send: () => 0,
      pause: () => {},
      resume: () => {},
      close: (code, reason) => {
        closes.push({ code, reason });
      },
    });
    expect(closes).toEqual([{ code: 1011, reason: undefined }]);
    errorSpy.mockRestore();
  });
});

describe("shared bridge WebSocket error and URL helpers", () => {
  test("redacts relay ?ticket= and ANSI-prefixed URL credentials and rejects ws+unix:", () => {
    const relayError = {
      message:
        "WebSocket connection to \x1b[31m'wss://gateway.example/ws/live-bets?ticket=SECRET'\x1b[0m failed: Expected 101 status code: 401",
      error: { code: "ECONNREFUSED" },
    } as unknown as Event;
    expect(formatBridgeWsOpenError(relayError)).toBe(
      "bridge ws open failed (ECONNREFUSED): WebSocket connection to 'wss://gateway.example/ws/live-bets' failed: Expected 101 status code: 401",
    );
    expect(
      formatBridgeWsCloseError(
        new CloseEvent("close", {
          code: 1006,
          wasClean: false,
          reason: "drop wss://u:p/s@gw.example/x?ticket=SECRET\n",
        }),
      ),
    ).toBe(
      "bridge ws closed (code=1006, wasClean=false): drop wss://gw.example/x",
    );
    expect(() => assertRemoteBridgeWsUrl("ws+unix:///tmp/sock:/")).toThrow(
      "ws: or wss:",
    );

    const bearer = {
      message: "auth failed Authorization: Bearer eyJhbGciOi.payload.sig",
      error: null,
    } as unknown as Event;
    expect(formatBridgeWsOpenError(bearer)).toBe(
      "bridge ws open failed: auth failed Authorization: Bearer <redacted>",
    );
    const unixMsg = {
      message: "dial ws+unix:///tmp/secret.sock?token=S:/ws",
      error: "boom",
    } as unknown as Event;
    expect(formatBridgeWsOpenError(unixMsg)).toBe(
      "bridge ws open failed: dial ws+unix:///tmp/secret.sock",
    );
    const ipv6AndC1 = {
      message: "x \x9b31mwss://[2001:db8::1]:8443/ws?ticket=SECRET\x9b0m y",
      error: { code: "E".repeat(120) },
    } as unknown as Event;
    const formatted = formatBridgeWsOpenError(ipv6AndC1);
    expect(formatted).toContain(`(${"E".repeat(63)}…):`);
    expect(formatted).toContain("wss://[2001:db8::1]:8443/ws");
    expect(formatted).not.toContain("SECRET");
    const huge = {
      message: "x".repeat(2_000),
      error: { code: "EFAIL" },
    } as unknown as Event;
    const hugeFormatted = formatBridgeWsOpenError(huge);
    expect(hugeFormatted.length).toBe(
      "bridge ws open failed (EFAIL): ".length + 256,
    );
    expect(hugeFormatted.endsWith("…")).toBe(true);
  });

  test("redacts Basic auth, bare query secrets, angle-bracket URLs, secret codes, and preserves surrogate pairs", () => {
    const basicAndBare = {
      message:
        "proxy Authorization: Basic dXNlcjpzZWNyZXQ= <wss://gw.example/ws?ticket=URL_SECRET> bare ticket=BARE_TICKET api_key=API_KEY_SECRET",
      error: { code: "ECONN wss://gw.example/?token=CODE_SECRET" },
    } as unknown as Event;
    const formatted = formatBridgeWsOpenError(basicAndBare);
    expect(formatted).toContain("Basic <redacted>");
    expect(formatted).toContain("<wss://gw.example/ws>");
    expect(formatted).toContain("ticket=<redacted>");
    expect(formatted).toContain("api_key=<redacted>");
    expect(formatted).not.toContain("dXNlcjpzZWNyZXQ=");
    expect(formatted).not.toContain("URL_SECRET");
    expect(formatted).not.toContain("BARE_TICKET");
    expect(formatted).not.toContain("API_KEY_SECRET");
    expect(formatted).not.toContain("CODE_SECRET");

    const emojiBoundary = "a".repeat(254) + "😀" + "b";
    const truncated = formatBridgeWsCloseError(
      new CloseEvent("close", {
        code: 1006,
        wasClean: false,
        reason: emojiBoundary,
      }),
    );
    const prefix = "bridge ws closed (code=1006, wasClean=false): ";
    const reason = truncated.slice(prefix.length);
    expect(reason.endsWith("…")).toBe(true);
    expect(reason).toBe(`${"a".repeat(254)}…`);
    const lastBeforeEllipsis = reason.charCodeAt(reason.length - 2);
    expect(lastBeforeEllipsis >= 0xd800 && lastBeforeEllipsis <= 0xdbff).toBe(
      false,
    );
  });

  test("preserves trailing path slashes, redacts X-Amz-*/x-api-key, and keeps benign query params in sanitizeWsUrl", () => {
    const withTrailingSlash = {
      message:
        "dial wss://u:p@ppm.example/socket.io/?token=SECRET failed X-Api-Key: KEY_SECRET X-Amz-Signature=SIG_SECRET",
      error: { code: "EFAIL" },
    } as unknown as Event;
    const formatted = formatBridgeWsOpenError(withTrailingSlash);
    expect(formatted).toContain("wss://ppm.example/socket.io/ failed");
    expect(formatted).toContain("X-Api-Key: <redacted>");
    expect(formatted).toContain("X-Amz-Signature=<redacted>");
    expect(formatted).not.toContain("SECRET");

    expect(
      sanitizeWsUrl(
        "wss://u:p@pandora.ganchrow.com/socket.io/?EIO=4&transport=websocket&token=TOK&X-Amz-Security-Token=AMZ#frag",
      ),
    ).toBe("wss://pandora.ganchrow.com/socket.io/?EIO=4&transport=websocket");
    expect(sanitizeWsUrl("not a url ticket=SECRET")).toBe(
      "not a url ticket=<redacted>",
    );
  });
});
