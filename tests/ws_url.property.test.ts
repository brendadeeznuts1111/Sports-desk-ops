/**
 * @file tests/ws_url.property.test.ts
 * @description Seeded fast-check property tests for `URL`, `URL.parse`, `URLPattern`,
 * URL/auth redaction, truncation, and idempotence invariants in `lib/ws_backpressure.ts`.
 */

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  assertRemoteBridgeWsUrl,
  formatBridgeWsCloseError,
  formatBridgeWsOpenError,
  matchBridgeWsEndpoint,
  sanitizeWsText,
  sanitizeWsUrl,
  WS_RELAY_CHANNEL_PATTERN,
} from "../lib/ws_backpressure.ts";
import {
  createBlobLiveBetsServer,
  MemoryBlobStore,
} from "../services/blob_and_live_bets_server.ts";

const RUNS = 200;

const ALLOWED_SCHEME_ARB = fc.constantFrom("ws", "wss", "WS", "WSS");
const REJECTED_SCHEME_ARB = fc.constantFrom(
  "ws+unix",
  "wss+unix",
  "http",
  "https",
  "ftp",
  "file",
  "data",
  "javascript",
);
const HOST_ARB = fc.oneof(
  fc.constantFrom(
    "gateway.example",
    "pandora.ganchrow.com",
    "127.0.0.1",
    "[2001:db8::1]",
  ),
  fc
    .tuple(
      fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/),
      fc.constantFrom("example", "internal", "local"),
    )
    .map(([label, tld]) => `${label}.${tld}`),
);
const PORT_ARB = fc.oneof(
  fc.constant(""),
  fc.integer({ min: 1, max: 65_535 }).map((port) => `:${port}`),
);
const SECRET_PARAM_ARB = fc.constantFrom(
  "ticket",
  "token",
  "access_token",
  "refresh_token",
  "api_key",
  "api-key",
  "sig",
  "signature",
  "X-Amz-Signature",
  "X-Amz-Security-Token",
  "X-Amz-Credential",
);
const BENIGN_PARAM_ARB = fc.constantFrom(
  ["EIO", "4"],
  ["transport", "websocket"],
  ["channel", "live-bets"],
  ["v", "2"],
);
const SENTINEL_ARB = fc
  .stringMatching(/^[A-Za-z0-9]{12,20}$/)
  .map((tok) => `S3CR3T_${tok}`);
const SLUG_ARB = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,18}$/);
const PATH_ARB = fc.oneof(
  fc.constant("/"),
  fc.constant("/api/live-bets"),
  fc.constant("/socket.io/"),
  SLUG_ARB.map((slug) => `/ws/${slug}`),
  SLUG_ARB.map((slug) => `/custom/${slug}/`),
);
function hasControlChar(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

describe("ws_backpressure URL, URLPattern, and redaction properties", () => {
  test("assertRemoteBridgeWsUrl matches URL.parse() + ws:/wss: equivalence", () => {
    const candidateArb = fc.oneof(
      fc
        .tuple(ALLOWED_SCHEME_ARB, HOST_ARB, PORT_ARB, PATH_ARB)
        .map(
          ([scheme, host, port, path]) => `${scheme}://${host}${port}${path}`,
        ),
      fc
        .tuple(REJECTED_SCHEME_ARB, HOST_ARB, PORT_ARB, PATH_ARB)
        .map(
          ([scheme, host, port, path]) => `${scheme}://${host}${port}${path}`,
        ),
      fc.constantFrom(
        "ws+unix:///tmp/a.sock:/ws",
        "wss+unix:///tmp/b.sock:/socket.io/",
        "not a url",
        "",
        "://missing-scheme",
        "wss://",
        "ws://host/ws/live-bets\tfoo",
        "wss://host/ws/live-bets\r\nX-Injected: 1",
        "ws://host/ws/\u0000null",
        " ws://host/ws/live-bets ",
        "ws://host/ws/\u0085nel",
        "wss://host/ws/\u009bcsi",
        "ws://evil.com\\@good.com/ws",
      ),
    );
    const wsProtocolPattern = new URLPattern({ protocol: "ws{s}?" });

    fc.assert(
      fc.property(candidateArb, (raw) => {
        const parsed = URL.parse(raw);
        const expectedValid =
          raw.length > 0 &&
          raw === raw.trim() &&
          !raw.includes("\\") &&
          !hasControlChar(raw) &&
          parsed !== null &&
          wsProtocolPattern.test(parsed.href) &&
          parsed.hostname.length > 0;
        if (expectedValid) {
          const result = assertRemoteBridgeWsUrl(raw);
          expect(result).toBeInstanceOf(URL);
          expect(result.protocol === "ws:" || result.protocol === "wss:").toBe(
            true,
          );
          expect(result.hostname.length).toBeGreaterThan(0);
        } else {
          expect(() => assertRemoteBridgeWsUrl(raw)).toThrow();
        }
      }),
      { numRuns: RUNS, seed: 0x51a7 },
    );
  });

  test("sanitizeWsUrl strips credentials/hash/secret params, preserves benign params, and is idempotent", () => {
    fc.assert(
      fc.property(
        ALLOWED_SCHEME_ARB,
        HOST_ARB,
        PORT_ARB,
        PATH_ARB,
        SENTINEL_ARB,
        SENTINEL_ARB,
        fc.array(fc.tuple(SECRET_PARAM_ARB, SENTINEL_ARB), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.uniqueArray(BENIGN_PARAM_ARB, {
          selector: ([k]) => k,
          maxLength: 4,
        }),
        SENTINEL_ARB,
        (scheme, host, port, path, user, pass, secrets, benign, frag) => {
          const params = new URLSearchParams();
          for (const [k, v] of benign) params.append(k, v);
          for (const [k, v] of secrets) params.append(k, v);
          const raw = `${scheme}://${user}:${pass}@${host}${port}${path}?${params.toString()}#${frag}`;
          const sanitized = sanitizeWsUrl(raw);
          const parsed = URL.parse(sanitized);
          expect(parsed).not.toBeNull();
          expect(parsed!.username).toBe("");
          expect(parsed!.password).toBe("");
          expect(parsed!.hash).toBe("");
          expect(sanitized).not.toContain(user);
          expect(sanitized).not.toContain(pass);
          expect(sanitized).not.toContain(frag);
          for (const [k, v] of secrets) {
            expect(sanitized).not.toContain(v);
            for (const existing of parsed!.searchParams.keys()) {
              expect(existing.toLowerCase()).not.toBe(k.toLowerCase());
            }
          }
          for (const [k, v] of benign) {
            expect(parsed!.searchParams.get(k)).toBe(v);
          }
          expect(sanitizeWsUrl(sanitized)).toBe(sanitized);
        },
      ),
      { numRuns: RUNS, seed: 0x2026 },
    );
  });

  test("sanitizeWsText and error formatters scrub secrets/controls, stay bounded, stay well-formed, and are idempotent", () => {
    const ansiArb = fc.constantFrom(
      "",
      "\x1b[31m",
      "\x1b[0m",
      "\x9b32m",
      "\r\n",
      "\u0007",
      "\u007f",
    );
    const tailArb = fc.oneof(
      fc.constant(""),
      fc.string({ minLength: 0, maxLength: 320 }),
      fc.constant("😀".repeat(140)),
    );

    fc.assert(
      fc.property(
        ansiArb,
        fc.constantFrom("ws", "wss", "ws+unix", "wss+unix", "http", "https"),
        HOST_ARB,
        PATH_ARB,
        SECRET_PARAM_ARB,
        SENTINEL_ARB,
        SENTINEL_ARB,
        SENTINEL_ARB,
        SENTINEL_ARB,
        tailArb,
        (
          ansi,
          scheme,
          host,
          path,
          paramName,
          urlSecret,
          bearerSecret,
          headerSecret,
          bareSecret,
          tail,
        ) => {
          const url =
            scheme === "ws+unix" || scheme === "wss+unix"
              ? `${scheme}:///tmp/s.sock?${paramName}=${urlSecret}:/ws`
              : `${scheme}://${urlSecret}@${host}${path}?${paramName}=${urlSecret}`;
          const message = `dial ${ansi}${url}${ansi} Bearer ${bearerSecret} Authorization: Token ${headerSecret} Authorization: Digest username="u", response="${headerSecret}" Set-Cookie: sid=${headerSecret}; Path=/; HttpOnly; SameSite=Strict X-Api-Key: ${headerSecret} Cookie: sid=${headerSecret}; theme=dark ticket=${bareSecret} ${tail}`;
          const code = `ERR ticket=${urlSecret} ${"X".repeat(80)}`;
          const openMsg = formatBridgeWsOpenError({
            message,
            error: { code },
          } as unknown as Event);
          const closeMsg = formatBridgeWsCloseError(
            new CloseEvent("close", {
              code: 1006,
              wasClean: false,
              reason: message,
            }),
          );
          const scrubbed = sanitizeWsText(message);

          expect(hasControlChar(scrubbed)).toBe(false);
          expect(scrubbed.length).toBeLessThanOrEqual(256);
          expect(scrubbed.isWellFormed()).toBe(true);
          expect(sanitizeWsText(scrubbed)).toBe(scrubbed);

          expect(hasControlChar(openMsg)).toBe(false);
          expect(openMsg.isWellFormed()).toBe(true);
          expect(openMsg).not.toContain(urlSecret);
          expect(openMsg).not.toContain(bearerSecret);
          expect(openMsg).not.toContain(headerSecret);
          expect(openMsg).not.toContain(bareSecret);
          const codePart = /^\S+ \S+ \S+ \S+ \(([^)]+)\)/.exec(openMsg)?.[1];
          if (codePart !== undefined) {
            expect(codePart.length).toBeLessThanOrEqual(64);
          }

          expect(hasControlChar(closeMsg)).toBe(false);
          expect(closeMsg.isWellFormed()).toBe(true);
          expect(closeMsg).not.toContain(urlSecret);
          expect(closeMsg).not.toContain(bearerSecret);
          expect(closeMsg).not.toContain(headerSecret);
          expect(closeMsg).not.toContain(bareSecret);
        },
      ),
      { numRuns: RUNS, seed: 0xbeef },
    );
  });

  test("matchBridgeWsEndpoint classifies known ws/wss URLs via URLPattern and rejects non-ws schemes", () => {
    fc.assert(
      fc.property(
        ALLOWED_SCHEME_ARB,
        HOST_ARB,
        PORT_ARB,
        SLUG_ARB,
        SENTINEL_ARB,
        fc.constantFrom("relay_ws", "api_live_bets", "ppm_socketio", "custom"),
        (scheme, host, port, slug, secret, kind) => {
          const path =
            kind === "relay_ws"
              ? `/ws/${slug}`
              : kind === "api_live_bets"
                ? "/api/live-bets"
                : kind === "ppm_socketio"
                  ? "/socket.io/"
                  : `/other/${slug}`;
          const raw = `${scheme}://u:${secret}@${host}${port}${path}?EIO=4&ticket=${secret}#${secret}`;
          const endpoint = matchBridgeWsEndpoint(raw);
          expect(endpoint).not.toBeNull();
          expect(endpoint!.kind).toBe(kind);
          expect(endpoint!.url).toBeInstanceOf(URL);
          expect(endpoint!.sanitizedUrl).toBe(sanitizeWsUrl(raw));
          expect(endpoint!.sanitizedUrl).not.toContain(secret);
          if (endpoint!.kind === "relay_ws") {
            expect(endpoint!.channel).toBe(slug);
          }
          expect(
            matchBridgeWsEndpoint(`ws+unix:///tmp/${slug}.sock:/ws`),
          ).toBeNull();
          expect(
            matchBridgeWsEndpoint(`http://${host}${port}${path}`),
          ).toBeNull();
          expect(
            matchBridgeWsEndpoint(`wss://${host}/ws/${slug}%2F..%2Fadmin`)
              ?.kind,
          ).toBe("custom");
          expect(
            matchBridgeWsEndpoint(`wss://${host}/ws/${slug}_bad`)?.kind,
          ).toBe("custom");
          expect(
            matchBridgeWsEndpoint(`wss://${host}/ws/${"a".repeat(33)}`)?.kind,
          ).toBe("custom");
          expect(
            matchBridgeWsEndpoint(`wss://${host}/ws/${slug}\tfoo`),
          ).toBeNull();
          expect(
            sanitizeWsUrl(`wss://${host}/ws/?EIO=4&%74icket=${secret}`),
          ).toBe(`wss://${host}/ws/?EIO=4`);
          expect(
            sanitizeWsText(
              `Set-Cookie: sid=${secret}; Path=/; HttpOnly; SameSite=Strict`,
            ),
          ).toBe("Set-Cookie: <redacted>");
          expect(
            sanitizeWsText(
              `Authorization: Digest username="u", response="${secret}"`,
            ),
          ).toBe("Authorization: <redacted>");
        },
      ),
      { numRuns: RUNS, seed: 0xcafe },
    );
  });

  test("WS_RELAY_CHANNEL_PATTERN matches createBlobLiveBetsServer CHANNEL_PATTERN", () => {
    const gateway = createBlobLiveBetsServer({
      port: 0,
      hostname: "127.0.0.1",
      apiToken: "channel-parity-token",
      ticketSecret: "channel-parity-secret",
      blobs: new MemoryBlobStore(),
    });
    try {
      const channelArb = fc.oneof(
        fc.constantFrom(
          "",
          "a",
          "live-bets",
          "f402-weblog",
          "a".repeat(32),
          "a".repeat(33),
          "bad_slug",
          "UPPER",
          "a/b",
          "a%2fb",
        ),
        fc.string({ minLength: 0, maxLength: 36 }),
      );
      fc.assert(
        fc.property(channelArb, (channel) => {
          const expected = WS_RELAY_CHANNEL_PATTERN.test(channel);
          let accepted = true;
          try {
            gateway.publish(channel, { ok: true });
          } catch {
            accepted = false;
          }
          expect(accepted).toBe(expected);
        }),
        { numRuns: RUNS, seed: 0xc4a1 },
      );
    } finally {
      gateway.close();
    }
  });
});
