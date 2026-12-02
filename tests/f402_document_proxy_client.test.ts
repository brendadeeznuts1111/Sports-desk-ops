/**
 * @file f402_document_proxy_client.test.ts
 * @description Read-only document-proxy adapter: config, auth precedence, error mapping, the
 * write guard, and secret hygiene. Every call injects `env` and `fetch`; nothing touches the
 * network, `Bun.env`, the keychain, or a live proxy.
 */

import { describe, expect, test } from "bun:test";

import {
  assertF402ReadOnlyRequest,
  createF402DocumentProxyClient,
  DOCPROXY_DEFAULT_BASE_URL,
  DOCPROXY_DEFAULT_TIMEOUT_MS,
  DOCPROXY_F402_READ_ROUTES,
  DOCPROXY_PUBLIC_BASE_URL,
  F402DocumentProxyAuthError,
  F402DocumentProxyConfigError,
  F402DocumentProxyError,
  F402DocumentProxyResponseError,
  F402DocumentProxyTimeoutError,
  F402DocumentProxyUnavailableError,
  F402DocumentProxyWriteForbiddenError,
  parseDocProxyBaseUrl,
  type F402DocumentProxyFetch,
} from "../lib/f402_document_proxy_client.ts";

const DOC_TOKEN = "synthetic-docproxy-token-0123456789abcdef";
const F402_TOKEN = "synthetic-f402-api-token-fedcba9876543210";
const EMPTY_ENV: Readonly<Record<string, string | undefined>> = {};

const STATUS_BODY = {
  auth: {
    hasToken: true,
    cookieCount: 3,
    hasCfClearance: true,
    renewInFlight: false,
    sessionExpired: false,
    tokenExpiresAtWallMs: 1_764_680_000_000,
    msUntilExpiry: 900_000,
    lastRenewedWallMs: 1_764_679_000_000,
    msSinceLastRenew: 60_000,
    lastError: null,
    apiPrefix: "cloud",
  },
  dnsCache: { size: 1, totalCount: 1 },
  server: { pendingRequests: 1, pendingWebSockets: 0 },
};

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function recording(
  respond: (call: Call) => Response | Promise<Response>,
  calls: Call[] = [],
): F402DocumentProxyFetch {
  return async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  };
}

function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}

function client(
  overrides: Parameters<typeof createF402DocumentProxyClient>[0] = {},
) {
  return createF402DocumentProxyClient({
    env: { DOCPROXY_API_TOKEN: DOC_TOKEN },
    fetch: recording(() => json(STATUS_BODY)),
    ...overrides,
  });
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function expectNoSecrets(value: unknown): void {
  const rendered = [
    value instanceof Error ? value.message : "",
    value instanceof Error ? (value.stack ?? "") : "",
    Bun.inspect(value),
    JSON.stringify(value) ?? "",
    String(value),
  ].join("\n");
  expect(rendered).not.toContain(DOC_TOKEN);
  expect(rendered).not.toContain(F402_TOKEN);
}

describe("config", () => {
  test("defaults to loopback 3100 and the default timeout", () => {
    const c = createF402DocumentProxyClient({ env: EMPTY_ENV });
    expect(c.config).toEqual({
      baseUrl: DOCPROXY_DEFAULT_BASE_URL,
      timeoutMs: DOCPROXY_DEFAULT_TIMEOUT_MS,
      hasToken: false,
      tokenSource: null,
    });
  });

  test("reads DOCPROXY_BASE_URL and lets an explicit baseUrl win", () => {
    expect(
      createF402DocumentProxyClient({
        env: { DOCPROXY_BASE_URL: DOCPROXY_PUBLIC_BASE_URL },
      }).config.baseUrl,
    ).toBe(DOCPROXY_PUBLIC_BASE_URL);
    expect(
      createF402DocumentProxyClient({
        env: { DOCPROXY_BASE_URL: DOCPROXY_PUBLIC_BASE_URL },
        baseUrl: "http://localhost:3100",
      }).config.baseUrl,
    ).toBe("http://localhost:3100");
  });

  test("allows plain http only on loopback hosts", () => {
    for (const ok of [
      "http://127.0.0.1:3100",
      "http://localhost:3100/",
      "http://[::1]:3100",
      "https://doc-proxy.bookdeskops.com",
    ]) {
      expect(() => parseDocProxyBaseUrl(ok)).not.toThrow();
    }
    for (const bad of [
      "http://doc-proxy.bookdeskops.com",
      "http://10.0.0.5:3100",
      "http://127.0.0.2:3100",
      "http://localhost.evil.example",
    ]) {
      expect(() => parseDocProxyBaseUrl(bad)).toThrow(
        F402DocumentProxyConfigError,
      );
    }
  });

  test("rejects credentials, odd protocols, paths and garbage without echoing them", () => {
    const withCreds = `https://user:${DOC_TOKEN}@doc-proxy.bookdeskops.com`;
    const error = (() => {
      try {
        parseDocProxyBaseUrl(withCreds);
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(F402DocumentProxyConfigError);
    expectNoSecrets(error);
    for (const bad of [
      "ftp://127.0.0.1:3100",
      "https://doc-proxy.bookdeskops.com/api",
      "https://doc-proxy.bookdeskops.com/?x=1",
      "not a url",
    ]) {
      expect(() => parseDocProxyBaseUrl(bad)).toThrow(
        F402DocumentProxyConfigError,
      );
    }
  });

  test("rejects out-of-range timeouts", () => {
    for (const timeoutMs of [0, -1, 1.5, 120_001, Number.NaN]) {
      expect(() =>
        createF402DocumentProxyClient({ env: EMPTY_ENV, timeoutMs }),
      ).toThrow(F402DocumentProxyConfigError);
    }
  });

  test("token precedence: option > DOCPROXY_API_TOKEN > F402_API_TOKEN", async () => {
    const both = { DOCPROXY_API_TOKEN: DOC_TOKEN, F402_API_TOKEN: F402_TOKEN };
    const cases = [
      {
        env: both,
        apiToken: "explicit-token-abcdefghijklmnop",
        want: "explicit-token-abcdefghijklmnop",
        source: "option",
      },
      {
        env: both,
        apiToken: undefined,
        want: DOC_TOKEN,
        source: "DOCPROXY_API_TOKEN",
      },
      {
        env: { DOCPROXY_API_TOKEN: "  ", F402_API_TOKEN: F402_TOKEN },
        apiToken: undefined,
        want: F402_TOKEN,
        source: "F402_API_TOKEN",
      },
      {
        env: { F402_API_TOKEN: `Bearer ${F402_TOKEN}` },
        apiToken: undefined,
        want: F402_TOKEN,
        source: "F402_API_TOKEN",
      },
    ] as const;
    for (const { env, apiToken, want, source } of cases) {
      const calls: Call[] = [];
      const c = createF402DocumentProxyClient({
        env,
        apiToken,
        fetch: recording(() => json(STATUS_BODY), calls),
      });
      expect(c.config.tokenSource).toBe(source);
      await c.f402Status();
      expect(header(calls[0], "authorization")).toBe(`Bearer ${want}`);
    }
  });

  test("a token with whitespace or control characters is a config error that does not echo it", () => {
    const error = (() => {
      try {
        createF402DocumentProxyClient({
          env: { DOCPROXY_API_TOKEN: `${DOC_TOKEN}\r\nX-Injected: 1` },
        });
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(F402DocumentProxyConfigError);
    expect((error as Error).message).toContain("DOCPROXY_API_TOKEN");
    expectNoSecrets(error);
  });

  test("the client object never exposes the token", () => {
    const c = client();
    expectNoSecrets(c);
    expect(JSON.stringify(c.config)).not.toContain(DOC_TOKEN);
  });
});

describe("health", () => {
  test("GET /health accepts plain-text OK and sends no Authorization", async () => {
    const calls: Call[] = [];
    const c = client({
      fetch: recording(() => new Response("OK"), calls),
    });
    expect(await c.health()).toEqual({ ok: true, status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${DOCPROXY_DEFAULT_BASE_URL}/health`);
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(header(calls[0], "authorization")).toBeNull();
  });

  test("health works without any token configured", async () => {
    const c = createF402DocumentProxyClient({
      env: EMPTY_ENV,
      fetch: recording(() => new Response("OK\n")),
    });
    expect((await c.health()).ok).toBe(true);
  });

  test("an unexpected health body is a response error", async () => {
    const c = client({ fetch: recording(() => new Response("<html>")) });
    expect(await caught(c.health())).toBeInstanceOf(
      F402DocumentProxyResponseError,
    );
  });
});

describe("f402Status", () => {
  test("GET /api/f402/status with Bearer, validated and passed through", async () => {
    const calls: Call[] = [];
    const c = client({ fetch: recording(() => json(STATUS_BODY), calls) });
    const status = await c.f402Status();
    expect(calls[0]?.url).toBe(`${DOCPROXY_DEFAULT_BASE_URL}/api/f402/status`);
    expect(header(calls[0], "authorization")).toBe(`Bearer ${DOC_TOKEN}`);
    expect(status.auth.hasToken).toBe(true);
    expect(status.auth.sessionExpired).toBe(false);
    expect(status.server.pendingRequests).toBe(1);
    expect((status.auth as Record<string, unknown>)["apiPrefix"]).toBe("cloud");
  });

  test("no token: auth error before any request", async () => {
    const calls: Call[] = [];
    const c = createF402DocumentProxyClient({
      env: EMPTY_ENV,
      fetch: recording(() => json(STATUS_BODY), calls),
    });
    const error = await caught(c.f402Status());
    expect(error).toBeInstanceOf(F402DocumentProxyAuthError);
    expect((error as Error).message).toContain("DOCPROXY_API_TOKEN");
    expect(calls).toHaveLength(0);
  });

  test("a wrong shape is a response error naming the bad fields", async () => {
    const c = client({
      fetch: recording(() => json({ auth: { hasToken: "yes" }, server: {} })),
    });
    const error = await caught(c.f402Status());
    expect(error).toBeInstanceOf(F402DocumentProxyResponseError);
    expect((error as Error).message).toContain("auth.hasToken");
  });
});

describe("error mapping", () => {
  test.each([
    [401, "UNAUTHORIZED", F402DocumentProxyAuthError],
    [403, "FORBIDDEN", F402DocumentProxyAuthError],
    [503, "F402_DISABLED", F402DocumentProxyUnavailableError],
    [503, "F402_SESSION_EXPIRED", F402DocumentProxyUnavailableError],
    [502, "F402_CF_CHALLENGE", F402DocumentProxyUnavailableError],
    [504, "F402_TIMEOUT", F402DocumentProxyUnavailableError],
    [404, "NOT_FOUND", F402DocumentProxyResponseError],
    [405, "METHOD_NOT_ALLOWED", F402DocumentProxyResponseError],
  ] as const)("%d %s", async (status, code, cls) => {
    const c = client({ fetch: recording(() => json({ error: code }, status)) });
    const error = await caught(c.f402Status());
    expect(error).toBeInstanceOf(cls);
    expect(error).toBeInstanceOf(F402DocumentProxyError);
    expect((error as F402DocumentProxyError).status).toBe(status);
    expect((error as F402DocumentProxyError).code).toBe(code);
    expectNoSecrets(error);
  });

  test("a non-code error body is ignored, never echoed", async () => {
    const c = client({
      fetch: recording(() => json({ error: `leak ${DOC_TOKEN}` }, 503)),
    });
    const error = await caught(c.f402Status());
    expect(error).toBeInstanceOf(F402DocumentProxyUnavailableError);
    expect((error as F402DocumentProxyError).code).toBeNull();
    expectNoSecrets(error);
  });

  test("a redirect is not followed and is a response error", async () => {
    const c = client({
      fetch: recording(
        () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/" },
          }),
      ),
    });
    const error = await caught(c.f402Status());
    expect(error).toBeInstanceOf(F402DocumentProxyResponseError);
    expect((error as F402DocumentProxyError).status).toBe(302);
  });

  test("network failure is unavailable", async () => {
    const c = client({
      fetch: async () => {
        throw new TypeError("connect ECONNREFUSED 127.0.0.1:3100");
      },
    });
    const error = await caught(c.f402Status());
    expect(error).toBeInstanceOf(F402DocumentProxyUnavailableError);
    expect((error as F402DocumentProxyError).status).toBeNull();
    expectNoSecrets(error);
  });

  test("non-JSON content type is a response error", async () => {
    const c = client({
      fetch: recording(
        () =>
          new Response("<html>login</html>", {
            headers: { "content-type": "text/html" },
          }),
      ),
    });
    const error = await caught(c.f402Status());
    expect(error).toBeInstanceOf(F402DocumentProxyResponseError);
    expect((error as Error).message).toContain("text/html");
  });

  test("malformed JSON is a response error without the body", async () => {
    const c = client({
      fetch: recording(
        () =>
          new Response(`{"auth": ${DOC_TOKEN}`, {
            headers: { "content-type": "application/json" },
          }),
      ),
    });
    const error = await caught(c.f402Status());
    expect(error).toBeInstanceOf(F402DocumentProxyResponseError);
    expect((error as Error).message).toContain("malformed JSON");
    expectNoSecrets(error);
  });
});

describe("timeout", () => {
  function hanging(): F402DocumentProxyFetch {
    return (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      });
  }

  test("a hung request aborts with a timeout error", async () => {
    const c = client({ timeoutMs: 20, fetch: hanging() });
    const error = await caught(c.f402Status());
    expect(error).toBeInstanceOf(F402DocumentProxyTimeoutError);
    expect((error as Error).message).toContain("20 ms");
    expectNoSecrets(error);
  });

  test("a caller abort propagates as the caller's reason, not a timeout", async () => {
    const c = client({ timeoutMs: 5_000, fetch: hanging() });
    const controller = new AbortController();
    const pending = caught(c.f402Status({ signal: controller.signal }));
    controller.abort(new Error("caller cancelled"));
    const error = await pending;
    expect(error).not.toBeInstanceOf(F402DocumentProxyTimeoutError);
    expect((error as Error).message).toBe("caller cancelled");
  });
});

describe("fetchF402ReadOnly", () => {
  test("GETs a read route with query and Bearer, returning parsed JSON", async () => {
    const calls: Call[] = [];
    const c = client({
      fetch: recording(() => json({ list: [{ id: 1 }] }), calls),
    });
    const body = await c.fetchF402ReadOnly("/api/f402/pending?limit=5");
    expect(body).toEqual({ list: [{ id: 1 }] });
    expect(calls[0]?.url).toBe(
      `${DOCPROXY_DEFAULT_BASE_URL}/api/f402/pending?limit=5`,
    );
    expect(calls[0]?.init.method).toBe("GET");
    expect(header(calls[0], "authorization")).toBe(`Bearer ${DOC_TOKEN}`);
  });

  test("an injected parser validates and types the body", async () => {
    const c = client({ fetch: recording(() => json({ count: 2 })) });
    const count = await c.fetchF402ReadOnly("/api/f402/customers", {
      parse: (v) => {
        if (
          typeof v === "object" &&
          v !== null &&
          "count" in v &&
          typeof v.count === "number"
        )
          return v.count;
        throw new Error("bad");
      },
    });
    expect(count).toBe(2);
    const rejecting = client({ fetch: recording(() => json({})) });
    expect(
      await caught(
        rejecting.fetchF402ReadOnly("/api/f402/customers", {
          parse: () => {
            throw new Error("bad");
          },
        }),
      ),
    ).toBeInstanceOf(F402DocumentProxyResponseError);
  });

  test("every verified document-proxy read route passes the guard", () => {
    for (const route of DOCPROXY_F402_READ_ROUTES) {
      expect(assertF402ReadOnlyRequest(route)).toBe(route);
    }
  });

  test.each([
    ["POST", "/api/f402/pending"],
    ["PUT", "/api/f402/customers"],
    ["DELETE", "/api/f402/transactions"],
    ["PATCH", "/api/f402/hierarchy"],
  ])("refuses %s before any request", async (method, path) => {
    const calls: Call[] = [];
    const c = client({ fetch: recording(() => json({}), calls) });
    const error = await caught(c.fetchF402ReadOnly(path, { method }));
    expect(error).toBeInstanceOf(F402DocumentProxyWriteForbiddenError);
    expect(calls).toHaveLength(0);
  });

  test.each([
    "/api/f402/insertTransaction",
    "/api/f402/manager/InsertTransaction",
    "/api/f402/deleteTransaction",
    "/api/f402/changeCarry",
    "/api/f402/proxy?op=changeCarry",
    "/api/f402/proxy?path=/api/Log/write",
    "/api/f402/x/%2Fapi%2FLog%2Fwrite",
    "/api/f402/%69nsertTransaction",
    "/api/f402/../Log/write",
    "/api/f402/%2e%2e/health",
    "/api/f402/a\\b",
    "/api/f402/%E0%A4%A",
    "/api/Log/insert",
    "/health",
    "/docs/sync",
    "https://evil.example/api/f402/status",
    "//evil.example/api/f402/status",
  ])("refuses %s before any request", async (path) => {
    const calls: Call[] = [];
    const c = client({ fetch: recording(() => json({}), calls) });
    const error = await caught(c.fetchF402ReadOnly(path));
    expect(error).toBeInstanceOf(F402DocumentProxyWriteForbiddenError);
    expect(calls).toHaveLength(0);
    expectNoSecrets(error);
  });

  test("error labels drop the query string", async () => {
    const c = client({
      fetch: recording(() => json({ error: "UNAUTHORIZED" }, 401)),
    });
    const error = await caught(
      c.fetchF402ReadOnly("/api/f402/customers?agentID=SECRETAGENT"),
    );
    expect(error).toBeInstanceOf(F402DocumentProxyAuthError);
    expect((error as Error).message).not.toContain("SECRETAGENT");
  });
});
