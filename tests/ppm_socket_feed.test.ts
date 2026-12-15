/**
 * @file tests/ppm_socket_feed.test.ts
 * @description The handshake state machine and the gzip frame decoder, tested
 * against a captured frame and a fake socket — no network in the suite.
 */
import { describe, expect, test } from "bun:test";
import { extractScoreSnapshot } from "../workers/ppm-live-ticks/src/spandora_wire.ts";
import {
  PPM_COEFFICIENTS_TOPIC_PREFIX,
  PPM_FEED_URL,
  PPM_HERITAGE_TOPIC,
  PPM_PRODUCTION_FEED_HOST,
  PPM_PRODUCTION_FEED_URL,
  PPM_STAGING_FEED_HOST,
  PPM_STAGING_FEED_URL,
  PpmFeedError,
  coefficientTopic,
  connectPpmFeed,
  decodeCoefficientFrame,
  decodePpmFrame,
  resolvePpmFeedUrl,
  type PpmFrame,
  type PpmSocketLike,
} from "../lib/ppm_socket_feed.ts";

const FIXTURE = new URL("./fixtures/ppm/eventdata.crop.gz", import.meta.url);
const FRAME_BYTES = new Uint8Array(await Bun.file(FIXTURE).arrayBuffer());

describe("decodePpmFrame", () => {
  test("decodes the captured frame", () => {
    const frame = decodePpmFrame(FRAME_BYTES);
    expect(frame.isDiff).toBe(false);
    const sports = frame.payload!.s as Record<string, unknown>;
    expect(Object.keys(sports)).toEqual(["1", "102"]);
  });

  test("refuses a payload that is not gzip", () => {
    expect(() => decodePpmFrame(new Uint8Array([1, 2, 3]))).toThrow(
      PpmFeedError,
    );
    expect(() => decodePpmFrame(new Uint8Array([0x1f, 0x8b]))).toThrow(
      /gunzip failed/,
    );
  });

  test("refuses gzip that is not valid UTF-8", () => {
    const raw = new Uint8Array(1);
    raw[0] = 0xff;
    const invalidUtf8 = Bun.gzipSync(raw);
    expect(() => decodePpmFrame(invalidUtf8)).toThrow(/not UTF-8/);
  });

  test("refuses gzip that is not a frame", () => {
    const notJson = Bun.gzipSync("not json");
    expect(() => decodePpmFrame(notJson)).toThrow(/not JSON/);

    const noFlag = Bun.gzipSync('{"payload":{}}');
    expect(() => decodePpmFrame(noFlag)).toThrow(/isDiff/);

    // A notification frame is valid traffic, not a decode failure.
    const noPayload = Bun.gzipSync('{"isDiff":true}');
    expect(decodePpmFrame(noPayload)).toEqual({
      isDiff: true,
      payload: null,
      ti: null,
    });
  });
});

class FakeSocket implements PpmSocketLike {
  readonly sent: string[] = [];
  closed = false;
  private handlers = new Map<
    string,
    Array<
      (event: {
        data?: unknown;
        message?: unknown;
        error?: { code?: unknown } | undefined;
      }) => void
    >
  >();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  addEventListener(
    type: string,
    handler: (event: {
      data?: unknown;
      message?: unknown;
      error?: { code?: unknown } | undefined;
    }) => void,
  ): void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler);
    this.handlers.set(type, list);
  }

  emit(
    type: string,
    event: {
      data?: unknown;
      message?: unknown;
      error?: { code?: unknown } | undefined;
    } = {},
  ): void {
    for (const handler of this.handlers.get(type) ?? []) handler(event);
  }
}

describe("connectPpmFeed", () => {
  function connect(): {
    socket: FakeSocket;
    frames: PpmFrame[];
    ready: () => boolean;
  } {
    const socket = new FakeSocket();
    const frames: PpmFrame[] = [];
    let ready = false;
    connectPpmFeed({
      socketFactory: () => socket,
      onFrame: (frame) => frames.push(frame),
      onReady: () => {
        ready = true;
      },
    });
    return { socket, frames, ready: () => ready };
  }

  test("walks the handshake in order", () => {
    const { socket, ready } = connect();
    expect(socket.sent).toEqual([]);

    socket.emit("message", { data: '0{"sid":"abc","pingInterval":25000}' });
    expect(socket.sent.at(-1)).toBe("40");

    socket.emit("message", { data: '40{"sid":"def"}' });
    expect(JSON.parse(socket.sent.at(-1)!.slice(2))).toEqual([
      "setSocketMetadata",
      { partnerId: "118", flavor: "prematch" },
    ]);

    socket.emit("message", {
      data: '42["setSocketMetadata",{"event":"socketMetadataSet","data":{}}]',
    });
    expect(JSON.parse(socket.sent.at(-1)!.slice(2))).toEqual([
      "subscribe",
      [PPM_HERITAGE_TOPIC],
    ]);

    expect(ready()).toBe(false);
    socket.emit("message", {
      data: `42["subscribed",["${PPM_HERITAGE_TOPIC}"]]`,
    });
    expect(ready()).toBe(true);
  });

  test("decodes binary attachments and keeps going after a bad one", () => {
    const socket = new FakeSocket();
    const frames: PpmFrame[] = [];
    const errors: Error[] = [];
    connectPpmFeed({
      socketFactory: () => socket,
      onFrame: (frame) => frames.push(frame),
      onError: (error) => errors.push(error),
    });

    socket.emit("message", { data: "0{}" });
    socket.emit("message", { data: "40{}" });
    socket.emit("message", {
      data: '42["setSocketMetadata",{"event":"socketMetadataSet"}]',
    });

    socket.emit("message", { data: FRAME_BYTES.buffer });
    expect(frames).toHaveLength(1);
    expect(frames[0]!.isDiff).toBe(false);

    socket.emit("message", { data: new Uint8Array([9, 9, 9]).buffer });
    expect(errors).toHaveLength(1);

    socket.emit("message", { data: FRAME_BYTES.buffer });
    expect(frames).toHaveLength(2);
  });

  test("preserves the WebSocket error code", () => {
    const socket = new FakeSocket();
    const errors: Error[] = [];
    connectPpmFeed({
      socketFactory: () => socket,
      onFrame: () => {},
      onError: (error) => errors.push(error),
    });

    const event = { error: { code: "ECONNREFUSED" } };
    socket.emit("error", event);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(PpmFeedError);
    expect((errors[0] as PpmFeedError).code).toBe("ECONNREFUSED");
    expect(errors[0]!.message).toContain("ECONNREFUSED");
  });

  test("rejects ws+unix: URLs on the default factory and sanitizes error/throw messages", () => {
    const errors: Error[] = [];
    connectPpmFeed({
      url: "ws+unix:///tmp/ppm-nope.sock:/socket.io/?token=SECRET",
      onFrame: () => {},
      onError: (error) => errors.push(error),
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("ws: or wss:");
    expect(errors[0]!.message).not.toContain("SECRET");

    const socket = new FakeSocket();
    const feedErrors: Error[] = [];
    connectPpmFeed({
      socketFactory: () => socket,
      onFrame: () => {},
      onError: (error) => feedErrors.push(error),
    });
    socket.emit("error", {
      message:
        "dial \x1b[31mwss://u:p@ppm.example/socket.io/?token=SECRET\x1b[0m Bearer TOK_SECRET",
      error: { code: "E".repeat(100) },
    });
    expect(feedErrors).toHaveLength(1);
    const err = feedErrors[0] as PpmFeedError;
    expect(err.code).toBe(`${"E".repeat(63)}…`);
    expect(err.message).toContain("wss://ppm.example/socket.io/ Bearer");
    expect(err.message).toContain("Bearer <redacted>");
    expect(err.message).not.toContain("SECRET");
    expect(err.message).not.toContain("TOK_SECRET");

    const throwErrors: Error[] = [];
    connectPpmFeed({
      socketFactory: () => {
        throw "connect failed wss://ppm.example/?ticket=THROW_SECRET";
      },
      onFrame: () => {},
      onError: (error) => throwErrors.push(error),
    });
    expect(throwErrors).toHaveLength(1);
    expect(throwErrors[0]!.message).not.toContain("THROW_SECRET");
  });

  test("defaults match the measured endpoint and topic", () => {
    expect(PPM_FEED_URL).toContain("pandora.ganchrow.com/socket.io/");
    expect(PPM_FEED_URL).toBe(PPM_PRODUCTION_FEED_URL);
    expect(new URL(PPM_FEED_URL).hostname).toBe(PPM_PRODUCTION_FEED_HOST);
    expect(PPM_HERITAGE_TOPIC).toBe("prematch.main.U0VWU1NWUkJSMFU9.eventData");
  });

  test("opens the production pandora host unless staging is requested", () => {
    const opened: string[] = [];
    const socket = new FakeSocket();
    const factory = (url: string) => {
      opened.push(url);
      return socket;
    };
    connectPpmFeed({ socketFactory: factory, onFrame: () => {} });
    expect(opened).toEqual([PPM_PRODUCTION_FEED_URL]);
    expect(new URL(opened[0]!).hostname).toBe("pandora.ganchrow.com");

    opened.length = 0;
    connectPpmFeed({
      staging: true,
      socketFactory: factory,
      onFrame: () => {},
    });
    expect(opened).toEqual([PPM_STAGING_FEED_URL]);
    expect(new URL(opened[0]!).hostname).toBe("spandora.ganchrow.com");

    opened.length = 0;
    connectPpmFeed({
      url: PPM_STAGING_FEED_URL,
      socketFactory: factory,
      onFrame: () => {},
    });
    expect(opened).toEqual([PPM_STAGING_FEED_URL]);

    opened.length = 0;
    connectPpmFeed({
      staging: true,
      url: PPM_PRODUCTION_FEED_URL,
      socketFactory: factory,
      onFrame: () => {},
    });
    expect(opened).toEqual([PPM_PRODUCTION_FEED_URL]);
  });

  test("close() closes the underlying socket", () => {
    const { socket } = connect();
    const handle = connectPpmFeed({
      socketFactory: () => socket,
      onFrame: () => {},
    });
    handle.close();
    expect(socket.closed).toBe(true);
  });
});

describe("resolvePpmFeedUrl", () => {
  test("defaults to production and keeps staging as an explicit override", () => {
    expect(resolvePpmFeedUrl()).toBe(PPM_PRODUCTION_FEED_URL);
    expect(resolvePpmFeedUrl({ env: {} })).toBe(PPM_PRODUCTION_FEED_URL);
    expect(resolvePpmFeedUrl({ staging: true })).toBe(PPM_STAGING_FEED_URL);
    expect(resolvePpmFeedUrl({ url: PPM_STAGING_FEED_URL })).toBe(
      PPM_STAGING_FEED_URL,
    );
    expect(
      resolvePpmFeedUrl({
        staging: true,
        url: `  ${PPM_PRODUCTION_FEED_URL}  `,
      }),
    ).toBe(PPM_PRODUCTION_FEED_URL);
    expect(
      resolvePpmFeedUrl({
        env: { PPM_FEED_URL: PPM_STAGING_FEED_URL },
      }),
    ).toBe(PPM_STAGING_FEED_URL);
    expect(
      resolvePpmFeedUrl({
        staging: true,
        env: { PPM_FEED_URL: PPM_PRODUCTION_FEED_URL },
      }),
    ).toBe(PPM_STAGING_FEED_URL);
    expect(PPM_STAGING_FEED_URL).toContain(
      `${PPM_STAGING_FEED_HOST}/socket.io/`,
    );
    expect(PPM_STAGING_FEED_URL).not.toBe(PPM_FEED_URL);
  });
});

const DESCRIPTOR = new Uint8Array(
  await Bun.file(
    new URL("./fixtures/ppm/coefficients.descriptor.gz", import.meta.url),
  ).arrayBuffer(),
);

describe("coefficient frames", () => {
  test("builds the per-event topic", () => {
    expect(coefficientTopic(51808859)).toBe(
      "prematch.main.U0VWU1NWUkJSMFU9.eventCoefficients.51808859",
    );
    expect(PPM_COEFFICIENTS_TOPIC_PREFIX).toBe(
      "prematch.main.U0VWU1NWUkJSMFU9.eventCoefficients",
    );
  });

  test("decodes the live-state block, reading m.m as the score pair", () => {
    const payload = decodeCoefficientFrame(DESCRIPTOR);
    expect(payload.eventId).toBe("51808859");
    expect(payload.coefficients).toEqual([]);
    expect(payload.markets).toEqual([]);
    expect(payload.live).toEqual({
      period: 2,
      homeScore: 1,
      awayScore: 2,
      clockSec: 0,
      updatedAtMs: 1794583115000,
    });
    // The old reading exposed m.m as market ids; it must not come back.
    expect(payload.live).not.toHaveProperty("marketIds");
    expect(payload.live).not.toHaveProperty("selections");
  });

  test("agrees with the worker's extractScoreSnapshot on the same document", () => {
    const doc = decodePpmFrame(DESCRIPTOR).payload!;
    const snapshot = extractScoreSnapshot(doc);
    const live = decodeCoefficientFrame(DESCRIPTOR).live!;
    expect(live).toEqual({
      period: snapshot.period,
      homeScore: snapshot.homeScore,
      awayScore: snapshot.awayScore,
      clockSec: snapshot.clockSec,
      updatedAtMs: snapshot.updatedAtMs,
    });
  });

  test("keeps an empty vector empty rather than inventing prices", () => {
    expect(decodeCoefficientFrame(DESCRIPTOR).coefficients).toHaveLength(0);
  });
});

describe("populated coefficient frames", () => {
  test("decodes a coefficient vector when the wire carries one", () => {
    // Synthetic, schema-shaped: the live feed did not produce one while the
    // events sampled had no open market. This pins the populated path so the
    // decoder is ready when prices do arrive here.
    const frame = Bun.gzipSync(
      new TextEncoder().encode(
        JSON.stringify({
          isDiff: false,
          payload: {
            id: "51603109",
            c: [1.526316, 2.5],
            m: {
              gp: 1,
              m: [3],
              m_cnr: [0],
              s: [[1], [2]],
              t: 7,
              tu: 1794583115000,
            },
          },
          ti: null,
        }),
      ),
    );
    const parsed = decodeCoefficientFrame(frame);
    expect(parsed.eventId).toBe("51603109");
    expect(parsed.coefficients).toEqual([1.526316, 2.5]);
    expect(parsed.live).toEqual({
      period: 1,
      homeScore: null,
      awayScore: null,
      clockSec: 7,
      updatedAtMs: 1794583115000,
    });
  });

  test("drops non-numeric entries rather than coercing them", () => {
    const frame = Bun.gzipSync(
      new TextEncoder().encode(
        JSON.stringify({
          isDiff: true,
          payload: { id: "1", c: [1.9, "2.0", null, 2.1], m: null },
          ti: null,
        }),
      ),
    );
    expect(decodeCoefficientFrame(frame).coefficients).toEqual([1.9, 2.1]);
  });
});

function frameOf(payload: unknown): Uint8Array<ArrayBuffer> {
  return Bun.gzipSync(
    new TextEncoder().encode(
      JSON.stringify({ isDiff: false, payload, ti: null }),
    ),
  );
}

describe("object-shaped coefficient frames", () => {
  test("keeps open markets instead of dropping the event's prices", () => {
    const parsed = decodeCoefficientFrame(
      frameOf({
        id: "77",
        c: {
          m: {
            "1": { o: { home: 1.5, away: 2.7 }, r: 0 },
            "2": { o: { "-1.5": [1.9, 1.95], bad: "x" } },
          },
          h1: { "9": { o: { over: 1.8 }, d: { any: true } } },
          s2: { "4": { o: {} } },
        },
        m: null,
      }),
    );
    expect(parsed.coefficients).toEqual([]);
    expect(parsed.live).toBeNull();
    expect(parsed.markets).toEqual([
      { period: "m", marketId: "1", outcomes: { home: 1.5, away: 2.7 } },
      { period: "m", marketId: "2", outcomes: { "-1.5": [1.9, 1.95] } },
      { period: "h1", marketId: "9", outcomes: { over: 1.8 } },
    ]);
  });

  test("an object c and a live m decode together", () => {
    const parsed = decodeCoefficientFrame(
      frameOf({
        id: "78",
        c: { s1: { "3": { o: { a: 2 } } } },
        m: {
          gp: 3,
          ht: false,
          m: [10, 7],
          m_cnr: [1],
          s: [[1]],
          t: 125,
          tu: 5,
        },
      }),
    );
    expect(parsed.markets).toHaveLength(1);
    expect(parsed.live).toEqual({
      period: 3,
      homeScore: 10,
      awayScore: 7,
      clockSec: 125,
      updatedAtMs: 5,
    });
  });

  test("array-shaped c yields coefficients and no markets", () => {
    const parsed = decodeCoefficientFrame(
      frameOf({ id: "79", c: [1.1, 2.2], m: null }),
    );
    expect(parsed.coefficients).toEqual([1.1, 2.2]);
    expect(parsed.markets).toEqual([]);
  });

  test("malformed or empty c never throws and never invents prices", () => {
    for (const c of [
      {},
      [],
      null,
      "x",
      5,
      { m: null },
      { m: { "1": null } },
      { m: { "1": { o: null } } },
      { m: { "1": { o: { a: null, b: "1" } } } },
    ]) {
      const parsed = decodeCoefficientFrame(frameOf({ id: "80", c }));
      expect(parsed.coefficients).toEqual([]);
      expect(parsed.markets).toEqual([]);
    }
    const missing = decodeCoefficientFrame(frameOf({ id: "81" }));
    expect(missing.markets).toEqual([]);
    expect(missing.live).toBeNull();
  });
});

describe("live-state block edge cases", () => {
  test("null and non-object m yield no live state", () => {
    for (const m of [null, [], "x", 3]) {
      expect(
        decodeCoefficientFrame(frameOf({ id: "1", c: [], m })).live,
      ).toBeNull();
    }
  });

  test("short, non-numeric or non-finite score pairs become null scores", () => {
    const live = (m: unknown) =>
      decodeCoefficientFrame(frameOf({ id: "1", c: [], m })).live!;
    expect(live({ m: [3] })).toMatchObject({
      homeScore: null,
      awayScore: null,
    });
    expect(live({ m: ["3", "4"] })).toMatchObject({
      homeScore: null,
      awayScore: null,
    });
    expect(live({ m: [3, null] })).toMatchObject({
      homeScore: 3,
      awayScore: null,
    });
    expect(live({ m: 5 })).toMatchObject({ homeScore: null, awayScore: null });
    expect(live({})).toEqual({
      period: null,
      homeScore: null,
      awayScore: null,
      clockSec: null,
      updatedAtMs: null,
    });
  });

  test("still rejects a frame without an event id", () => {
    expect(() => decodeCoefficientFrame(frameOf({ c: [] }))).toThrow(
      /event id/,
    );
  });
});
