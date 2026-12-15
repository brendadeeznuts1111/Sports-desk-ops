/**
 * The dashboard's live bridge upgrades the already-guarded `/api/live-bets` route, so the daemon
 * grows no new route and unauthenticated peers still meet `piiRejection`. A browser cannot set
 * headers on a WebSocket handshake, so the admin token rides in the `bearer-<token>` subprotocol
 * and the server turns it back into `authorization` for the guard.
 *
 * This file covers the three layers separately: the pure handshake pieces, the guard reuse against
 * a non-loopback address, and a real end-to-end relay (stub blob gateway -> daemon hub -> browser).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import {
  BRIDGE_WS_PROTOCOL,
  BRIDGE_WS_TOPICS,
  TELEMETRY_WS_PROTOCOL,
  bridgeProtocols,
  bridgeUpgradeRejection,
  bridgeUpgradeRequest,
  isBridgeUpgrade,
  publishWagerTick,
  startServer,
  stopBridgeHub,
} from "../services/sportsdesk_webview_server.ts";
import {
  asCents,
  asLineHundredths,
  encodeBridgeChannelPackedWord32,
} from "../lib/bridge_and_channel_router.ts";
import {
  asWallEpochMs,
  readWagerTickFrame,
} from "../lib/wager_telemetry_hub.ts";

const ADMIN_TOKEN = "bridge-test-admin-token";
const BLOB_TOKEN = "bridge-test-blob-token";
const STUB_TICKET = "bridge-test-ticket";

const REMOTE_PEER = "203.0.113.9";

/**
 * These keys are declared `readonly` on Bun's augmented `Env`, so a test writes them through
 * `Reflect` (same object as `Bun.env`) instead of casting the global type away.
 */
function setEnv(name: string, value: string | undefined): void {
  const env = Bun.env as unknown as Record<string, string | undefined>;
  if (value === undefined) Reflect.deleteProperty(env, name);
  else Reflect.set(env, name, value);
}
const DIRECT_INGRESS = { proxied: false, trustProxy: false } as const;

function upgradeRequest(
  path = "/api/live-bets",
  protocols?: readonly string[],
): Request {
  const headers = new Headers({ upgrade: "websocket" });
  if (protocols !== undefined) {
    headers.set("sec-websocket-protocol", protocols.join(", "));
  }
  return new Request(`http://127.0.0.1:1${path}`, { headers });
}

describe("bridge handshake pieces", () => {
  test("only an upgrade on the reused guarded route is intercepted", () => {
    expect(isBridgeUpgrade(upgradeRequest())).toBe(true);
    expect(isBridgeUpgrade(upgradeRequest("/api/live-bets/summary"))).toBe(
      false,
    );
    expect(
      isBridgeUpgrade(
        new Request("http://127.0.0.1:1/api/live-bets", {
          headers: { upgrade: "h2c" },
        }),
      ),
    ).toBe(false);
    expect(
      isBridgeUpgrade(new Request("http://127.0.0.1:1/api/live-bets")),
    ).toBe(false);
  });

  test("the bearer token comes from the subprotocol list, never a URL", () => {
    const offered = bridgeProtocols(
      upgradeRequest("/api/live-bets", [
        BRIDGE_WS_PROTOCOL,
        `bearer-${ADMIN_TOKEN}`,
      ]),
    );
    expect(offered.token).toBe(ADMIN_TOKEN);
    expect(offered.echo).toBe(BRIDGE_WS_PROTOCOL);
    expect(
      bridgeProtocols(upgradeRequest("/api/live-bets", [BRIDGE_WS_PROTOCOL]))
        .token,
    ).toBeNull();
    expect(
      bridgeProtocols(upgradeRequest("/api/live-bets", [BRIDGE_WS_PROTOCOL]))
        .telemetry,
    ).toBe(false);
    expect(
      bridgeProtocols(
        upgradeRequest("/api/live-bets", [
          BRIDGE_WS_PROTOCOL,
          TELEMETRY_WS_PROTOCOL,
        ]),
      ).telemetry,
    ).toBe(true);
  });

  test("the synthetic request turns the token into a bearer header", () => {
    const synthetic = bridgeUpgradeRequest(
      upgradeRequest("/api/live-bets", [
        BRIDGE_WS_PROTOCOL,
        `bearer-${ADMIN_TOKEN}`,
      ]),
    );
    expect(synthetic.headers.get("authorization")).toBe(
      `Bearer ${ADMIN_TOKEN}`,
    );
    expect(synthetic.headers.get("sec-websocket-protocol")).toBeNull();
    expect(
      bridgeUpgradeRequest(upgradeRequest("/api/live-bets")).headers.get(
        "authorization",
      ),
    ).toBeNull();
  });
});

describe("the route's own guard decides the upgrade", () => {
  const saved = Bun.env.SPORTSDESK_ADMIN_TOKEN;

  beforeAll(() => {
    setEnv("SPORTSDESK_ADMIN_TOKEN", ADMIN_TOKEN);
  });

  afterAll(() => {
    setEnv("SPORTSDESK_ADMIN_TOKEN", saved);
  });

  test("a remote peer with no token is refused with 401", () => {
    const rejection = bridgeUpgradeRejection(
      upgradeRequest(),
      REMOTE_PEER,
      DIRECT_INGRESS,
    );
    expect(rejection?.status).toBe(401);
  });

  test("a remote peer with a wrong token is refused with 401", () => {
    const rejection = bridgeUpgradeRejection(
      upgradeRequest("/api/live-bets", [
        BRIDGE_WS_PROTOCOL,
        "bearer-not-the-admin-token",
      ]),
      REMOTE_PEER,
      DIRECT_INGRESS,
    );
    expect(rejection?.status).toBe(401);
  });

  test("a remote peer offering the right token is allowed", () => {
    const rejection = bridgeUpgradeRejection(
      upgradeRequest("/api/live-bets", [
        BRIDGE_WS_PROTOCOL,
        `bearer-${ADMIN_TOKEN}`,
      ]),
      REMOTE_PEER,
      DIRECT_INGRESS,
    );
    expect(rejection).toBeNull();
  });

  test("loopback stays trusted, exactly like the HTTP route", () => {
    expect(
      bridgeUpgradeRejection(upgradeRequest(), "127.0.0.1", DIRECT_INGRESS),
    ).toBeNull();
  });
});

type Frame = { type?: string; kind?: string; [key: string]: unknown };

function openSocket(
  url: string,
  protocols?: readonly string[],
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket =
      protocols === undefined
        ? new WebSocket(url)
        : new WebSocket(url, [...protocols]);
    const timer = setTimeout(
      () => reject(new Error("socket open timeout")),
      5_000,
    );
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("socket open failed"));
    });
  });
}

/** Collect every frame, so a test can await the one it needs without racing. */
function frameQueue(socket: WebSocket) {
  const frames: Frame[] = [];
  const waiters: ((frame: Frame) => void)[] = [];
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Frame;
    const waiter = waiters.shift();
    if (waiter === undefined) frames.push(frame);
    else waiter(frame);
  });
  return {
    next(predicate: (frame: Frame) => boolean): Promise<Frame> {
      const found = frames.findIndex(predicate);
      if (found >= 0) return Promise.resolve(frames.splice(found, 1)[0]!);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("frame timeout")),
          8_000,
        );
        const settled = (frame: Frame) => {
          if (predicate(frame)) {
            clearTimeout(timer);
            resolve(frame);
          } else {
            frames.push(frame);
            waiters.push(settled);
          }
        };
        waiters.push(settled);
      });
    },
  };
}

describe("daemon hub relays the blob gateway's bridge frames", () => {
  let hub: ReturnType<typeof startServer>;
  let gateway: Bun.Server<undefined>;
  let gatewayUrl: string;
  let browser: WebSocket | undefined;
  let relayReady: Promise<void>;
  const saved = {
    admin: Bun.env.SPORTSDESK_ADMIN_TOKEN,
    blobToken: Bun.env.BLOB_API_TOKEN,
    gatewayUrl: Bun.env.BLOB_GATEWAY_URL,
  };

  beforeAll(() => {
    let resolveRelayReady: () => void = () => {};
    relayReady = new Promise<void>((resolve) => {
      resolveRelayReady = resolve;
    });
    let subscribed = 0;
    gateway = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      routes: {
        "/api/v1/ws-tickets": {
          POST: (req: Request) => {
            const authorization = req.headers.get("authorization");
            if (authorization !== `Bearer ${BLOB_TOKEN}`) {
              return Response.json({ error: "unauthorized" }, { status: 401 });
            }
            return Response.json({ ticket: STUB_TICKET });
          },
        },
        "/ws/live-bets": (req: Request, server: Bun.Server<undefined>) => {
          if (new URL(req.url).searchParams.get("ticket") !== STUB_TICKET) {
            return new Response("bad ticket", { status: 401 });
          }
          const upgraded = server.upgrade(req, { data: undefined });
          return upgraded ? undefined : new Response("no", { status: 426 });
        },
      },
      fetch: () => new Response("not found", { status: 404 }),
      websocket: {
        // Mirror the real gateway: a SUBSCRIBE is what makes publish() deliver here.
        message(ws, raw) {
          const frame = JSON.parse(String(raw)) as {
            type?: string;
            channel?: string;
          };
          if (frame.type !== "SUBSCRIBE" || frame.channel === undefined) return;
          ws.subscribe(frame.channel);
          subscribed += 1;
          if (subscribed >= BRIDGE_WS_TOPICS.length) resolveRelayReady();
        },
      },
    });
    gatewayUrl = `http://127.0.0.1:${gateway.port}`;

    setEnv("SPORTSDESK_ADMIN_TOKEN", ADMIN_TOKEN);
    setEnv("BLOB_API_TOKEN", BLOB_TOKEN);
    setEnv("BLOB_GATEWAY_URL", gatewayUrl);

    hub = startServer({ port: 0, hostname: "127.0.0.1" });
  });

  afterAll(() => {
    browser?.close();
    stopBridgeHub();
    void hub?.stop(true);
    void gateway?.stop(true);
    setEnv("SPORTSDESK_ADMIN_TOKEN", saved.admin);
    setEnv("BLOB_API_TOKEN", saved.blobToken);
    setEnv("BLOB_GATEWAY_URL", saved.gatewayUrl);
  });

  test("browser SUBSCRIBE acks, then a published rollup reaches the page", async () => {
    browser = await openSocket(`ws://127.0.0.1:${hub.port}/api/live-bets`, [
      BRIDGE_WS_PROTOCOL,
      `bearer-${ADMIN_TOKEN}`,
    ]);
    const frames = frameQueue(browser);

    for (const topic of BRIDGE_WS_TOPICS) {
      browser.send(JSON.stringify({ type: "SUBSCRIBE", channel: topic }));
    }
    const ack = await frames.next(
      (frame) => frame.type === "SUBSCRIBED" && frame.channel === "f402-weblog",
    );
    expect(ack.subscriptions).toContain("f402-weblog");

    // The relay connects lazily on the first socket; wait until the gateway saw its 5 topics.
    await relayReady;

    const rollup = {
      kind: "f402-weblog",
      rows: { total: 523632 },
      gates: [{ gate: "GATE-WL-01", status: "pass" }],
    };
    const delivered = frames.next(
      (frame) => frame.kind === "f402-weblog" && frame.rows !== undefined,
    );
    gateway.publish("f402-weblog", JSON.stringify(rollup));
    const frame = await delivered;
    expect(frame).toEqual(rollup as unknown as Frame);
  }, 20_000);

  test("the static /ready route advertises readiness with its header", async () => {
    const response = await fetch(`http://127.0.0.1:${hub.port}/ready`);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Ready\n");
    expect(response.headers.get("x-ready")).toBe("1");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("the static /api/version route reports package metadata", async () => {
    const response = await fetch(`http://127.0.0.1:${hub.port}/api/version`);

    expect(response.status).toBe(200);
    const pkg = (await Bun.file(
      new URL("../package.json", import.meta.url),
    ).json()) as { name?: string; version?: string };
    const payload = (await response.json()) as {
      name?: string;
      version?: string;
      bun?: string;
      env?: string;
    };
    expect(payload.name).toBe(pkg.name);
    expect(payload.version).toBe(pkg.version);
    expect(payload.bun).toBe(Bun.version);
    expect(payload.env).toBe(Bun.env.NODE_ENV ?? "development");
  });

  test("the static /healthz route answers without health probes", async () => {
    const response = await fetch(`http://127.0.0.1:${hub.port}/healthz`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect((await response.text()).trim()).toBe("ok");
  });

  test("status reports the env-gated console live runtimes", async () => {
    const response = await fetch(`http://127.0.0.1:${hub.port}/api/status`);

    expect(response.ok).toBe(true);
    const payload = (await response.json()) as {
      consoleLive?: {
        started?: string[];
        skipped?: string[];
        wagerTelemetry?: unknown;
        thresholdAlerts?: unknown;
      } | null;
      server?: {
        pendingRequests?: number;
        pendingWebSockets?: number;
        subscriberCounts?: Record<string, number>;
      } | null;
    };
    expect(payload.consoleLive).not.toBeNull();
    expect(payload.consoleLive?.started).toEqual([]);
    expect(payload.consoleLive?.skipped).toEqual([
      "wager-telemetry:disabled",
      "threshold-alerts:disabled",
    ]);
    expect(payload.consoleLive?.wagerTelemetry).toBeNull();
    expect(payload.consoleLive?.thresholdAlerts).toBeNull();
    expect(typeof payload.server?.pendingRequests).toBe("number");
    expect(typeof payload.server?.pendingWebSockets).toBe("number");
    expect(Object.keys(payload.server?.subscriberCounts ?? {})).toEqual([
      ...BRIDGE_WS_TOPICS,
    ]);
  });

  test("a telemetry client gets binary ticks only for its subscribed topic", async () => {
    const socket = await openSocket(
      `ws://127.0.0.1:${hub.port}/api/live-bets`,
      [BRIDGE_WS_PROTOCOL, TELEMETRY_WS_PROTOCOL, `bearer-${ADMIN_TOKEN}`],
    );
    socket.binaryType = "arraybuffer";

    const subscribed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("subscribe ack timeout")),
        5_000,
      );
      const onMessage = (event: MessageEvent) => {
        if (typeof event.data !== "string") return;
        const frame = JSON.parse(event.data) as Frame;
        if (
          frame.type === "SUBSCRIBED" &&
          frame.channel === "f402-bet-ticker"
        ) {
          clearTimeout(timer);
          socket.removeEventListener("message", onMessage);
          resolve();
        }
      };
      socket.addEventListener("message", onMessage);
    });

    socket.send(
      JSON.stringify({ type: "SUBSCRIBE", channel: "f402-bet-ticker" }),
    );
    await subscribed;

    const status = (await (
      await fetch(`http://127.0.0.1:${hub.port}/api/status`)
    ).json()) as {
      server?: { subscriberCounts?: Record<string, number> } | null;
    };
    expect(
      status.server?.subscriberCounts?.["f402-bet-ticker"] ?? 0,
    ).toBeGreaterThan(0);

    const routeWord32 = encodeBridgeChannelPackedWord32(
      "BRIDGE_01_F402_BET_TICKER_STREAM",
      "GSLIVE",
    );
    const tick = {
      routeWord32,
      lineHundredths: asLineHundredths(-450),
      stakeCents: asCents(12_500),
      wagerId: 987_654_321n,
      wallEpochMs: asWallEpochMs(Date.UTC(2026, 10, 19, 23, 30)),
    };

    const binary = new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("binary tick timeout")),
        5_000,
      );
      const onMessage = (event: MessageEvent) => {
        if (!(event.data instanceof ArrayBuffer)) return;
        clearTimeout(timer);
        socket.removeEventListener("message", onMessage);
        resolve(new Uint8Array(event.data));
      };
      socket.addEventListener("message", onMessage);
    });

    expect(publishWagerTick(tick)).toMatchObject({
      clients: 1,
      delivered: 1,
      skippedByBridgeMask: 0,
    });
    const bytes = await binary;
    expect(bytes.byteLength).toBe(32);
    const decoded = readWagerTickFrame(bytes);
    expect(decoded.routeWord32).toBe(routeWord32);
    expect(decoded.lineHundredths).toBe(asLineHundredths(-450));
    expect(decoded.stakeCents).toBe(asCents(12_500));
    expect(decoded.wagerId).toBe(987_654_321n);

    const unsubscribed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("unsubscribe ack timeout")),
        5_000,
      );
      const onMessage = (event: MessageEvent) => {
        if (typeof event.data !== "string") return;
        const frame = JSON.parse(event.data) as Frame;
        if (
          frame.type === "UNSUBSCRIBED" &&
          frame.channel === "f402-bet-ticker"
        ) {
          clearTimeout(timer);
          socket.removeEventListener("message", onMessage);
          resolve();
        }
      };
      socket.addEventListener("message", onMessage);
    });
    socket.send(
      JSON.stringify({ type: "UNSUBSCRIBE", channel: "f402-bet-ticker" }),
    );
    await unsubscribed;

    expect(publishWagerTick(tick)).toMatchObject({
      clients: 1,
      delivered: 0,
      skippedByBridgeMask: 1,
    });
    socket.close();
  }, 20_000);
  test("file routes revalidate with Last-Modified and keep Range", async () => {
    const identity = { "accept-encoding": "identity" };
    const first = await fetch(`http://127.0.0.1:${hub.port}/live-bets`, {
      headers: identity,
    });
    expect(first.status).toBe(200);
    const lastModified = first.headers.get("last-modified");
    if (lastModified === null) throw new Error("Last-Modified missing");

    const revalidated = await fetch(`http://127.0.0.1:${hub.port}/live-bets`, {
      headers: { ...identity, "if-modified-since": lastModified },
    });
    expect(revalidated.status).toBe(304);

    const ranged = await fetch(`http://127.0.0.1:${hub.port}/live-bets`, {
      headers: { ...identity, range: "bytes=0-9" },
    });
    expect(ranged.status).toBe(206);
    expect((await ranged.text()).length).toBe(10);

    const ifRangeMatch = await fetch(`http://127.0.0.1:${hub.port}/live-bets`, {
      headers: {
        ...identity,
        range: "bytes=0-9",
        "if-range": lastModified,
      },
    });
    expect(ifRangeMatch.status).toBe(206);

    const ifRangeStale = await fetch(`http://127.0.0.1:${hub.port}/live-bets`, {
      headers: {
        ...identity,
        range: "bytes=0-9",
        "if-range": "Wed, 21 Oct 2015 07:28:00 GMT",
      },
    });
    expect(ifRangeStale.status).toBe(200);
    expect((await ifRangeStale.text()).length).toBeGreaterThan(10);

    // A Range request must win over compression: it asks for bytes on the
    // wire, not for the full compressed representation.
    const compressedRange = await fetch(
      `http://127.0.0.1:${hub.port}/live-bets`,
      { headers: { "accept-encoding": "gzip", range: "bytes=0-9" } },
    );
    expect(compressedRange.status).toBe(206);
    expect(compressedRange.headers.get("content-encoding")).toBeNull();
    expect(compressedRange.headers.get("content-range")).toStartWith(
      "bytes 0-9/",
    );

    const assetRange = await fetch(
      `http://127.0.0.1:${hub.port}/assets/pipeline-6-layer-data-cleaning.svg`,
      { headers: { "accept-encoding": "gzip", range: "bytes=0-9" } },
    );
    expect(assetRange.status).toBe(206);
    expect(assetRange.headers.get("content-range")).toStartWith("bytes 0-9/");
  });

  test("the buffered /status route revalidates with an ETag", async () => {
    const first = await fetch(`http://127.0.0.1:${hub.port}/status`);

    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("text/html");
    const etag = first.headers.get("etag");
    if (etag === null) throw new Error("ETag missing");

    const revalidated = await fetch(`http://127.0.0.1:${hub.port}/status`, {
      headers: { "if-none-match": etag },
    });
    expect(revalidated.status).toBe(304);
  });

  test("admin reload refreshes static routes and requires the token", async () => {
    const denied = await fetch(
      `http://127.0.0.1:${hub.port}/api/admin/reload-static`,
      { method: "POST" },
    );
    expect(denied.status).toBe(401);

    const allowed = await fetch(
      `http://127.0.0.1:${hub.port}/api/admin/reload-static`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      },
    );
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ success: true });

    const version = await fetch(`http://127.0.0.1:${hub.port}/api/version`);
    expect(version.status).toBe(200);
  });
  test("routed endpoints preserve the global OPTIONS preflight", async () => {
    for (const path of [
      "/health",
      "/healthz",
      "/ready",
      "/api/version",
      "/api/config",
      "/status",
    ]) {
      const response = await fetch(`http://127.0.0.1:${hub.port}${path}`, {
        method: "OPTIONS",
        headers: {
          origin: "http://127.0.0.1:58514",
          "access-control-request-method": "GET",
        },
      });
      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
    }
  });

  test("the static /api/config route reports non-secret features", async () => {
    const response = await fetch(`http://127.0.0.1:${hub.port}/api/config`);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      env?: unknown;
      runtime?: unknown;
      features?: {
        wagerTelemetry?: unknown;
        thresholdAlerts?: unknown;
      };
    };
    expect(body.env).toBe(Bun.env.NODE_ENV ?? "development");
    expect(typeof body.runtime).toBe("string");
    expect(typeof body.features?.wagerTelemetry).toBe("boolean");
    expect(typeof body.features?.thresholdAlerts).toBe("boolean");
  });

  test("the async /health route survives a static-route reload", async () => {
    const response = await fetch(`http://127.0.0.1:${hub.port}/health`);

    expect([200, 503]).toContain(response.status);
    const body = (await response.json()) as { status?: unknown };
    expect(typeof body.status).toBe("string");
  });
});

describe("daemon hub relay error redaction and gateway scheme guard", () => {
  const saved = {
    admin: Bun.env.SPORTSDESK_ADMIN_TOKEN,
    blobToken: Bun.env.BLOB_API_TOKEN,
    gatewayUrl: Bun.env.BLOB_GATEWAY_URL,
  };

  afterAll(() => {
    stopBridgeHub();
    setEnv("SPORTSDESK_ADMIN_TOKEN", saved.admin);
    setEnv("BLOB_API_TOKEN", saved.blobToken);
    setEnv("BLOB_GATEWAY_URL", saved.gatewayUrl);
  });

  test("logs redacted open/close warnings on a rejected ?ticket= handshake without leaking the ticket", async () => {
    const secretTicket = "RELAY_SECRET_TICKET_9f8a7b";
    let rejected!: () => void;
    const rejectedDone = new Promise<void>((resolve) => {
      rejected = resolve;
    });
    const rejectingGateway = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      routes: {
        "/api/v1/ws-tickets": {
          POST: () => Response.json({ ticket: secretTicket }),
        },
        "/ws/live-bets": () => {
          rejected();
          return new Response("unauthorized", { status: 401 });
        },
      },
      fetch: () => new Response("not found", { status: 404 }),
    });
    const warnCalls: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation(
      (...args: unknown[]) => {
        warnCalls.push(args.map(String).join(" "));
      },
    );
    const hub = startServer({ port: 0, hostname: "127.0.0.1" });
    let browser: WebSocket | undefined;
    try {
      setEnv("SPORTSDESK_ADMIN_TOKEN", ADMIN_TOKEN);
      setEnv("BLOB_API_TOKEN", BLOB_TOKEN);
      setEnv("BLOB_GATEWAY_URL", `http://127.0.0.1:${rejectingGateway.port}`);

      browser = await openSocket(`ws://127.0.0.1:${hub.port}/api/live-bets`, [
        BRIDGE_WS_PROTOCOL,
        `bearer-${ADMIN_TOKEN}`,
      ]);
      await rejectedDone;
      const deadline = Date.now() + 2_000;
      while (
        Date.now() < deadline &&
        !warnCalls.some((line) => line.includes("bridge ws open failed"))
      ) {
        await Bun.sleep(20);
      }
      expect(
        warnCalls.some((line) =>
          line.includes("[bridge] relay bridge ws open failed"),
        ),
      ).toBe(true);
      for (const line of warnCalls) {
        expect(line).not.toContain(secretTicket);
      }
    } finally {
      browser?.close();
      stopBridgeHub();
      void hub.stop(true);
      void rejectingGateway.stop(true);
      warnSpy.mockRestore();
    }
  }, 15_000);

  test("refuses non-http(s) BLOB_GATEWAY_URL before constructing WebSocket", async () => {
    const warnCalls: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation(
      (...args: unknown[]) => {
        warnCalls.push(args.map(String).join(" "));
      },
    );
    const hub = startServer({ port: 0, hostname: "127.0.0.1" });
    let browser: WebSocket | undefined;
    try {
      setEnv("SPORTSDESK_ADMIN_TOKEN", ADMIN_TOKEN);
      setEnv("BLOB_API_TOKEN", BLOB_TOKEN);
      setEnv("BLOB_GATEWAY_URL", "ws+unix:///tmp/does-not-exist.sock:/ws");

      browser = await openSocket(`ws://127.0.0.1:${hub.port}/api/live-bets`, [
        BRIDGE_WS_PROTOCOL,
        `bearer-${ADMIN_TOKEN}`,
      ]);
      const deadline = Date.now() + 2_000;
      while (
        Date.now() < deadline &&
        !warnCalls.some((line) => line.includes("must use http: or https:"))
      ) {
        await Bun.sleep(20);
      }
      expect(
        warnCalls.some((line) =>
          line.includes(
            "[bridge] relay gateway url must use http: or https: (got ws+unix:)",
          ),
        ),
      ).toBe(true);
    } finally {
      browser?.close();
      stopBridgeHub();
      void hub.stop(true);
      warnSpy.mockRestore();
    }
  }, 15_000);
});
