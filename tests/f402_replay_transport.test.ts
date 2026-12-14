import { describe, expect, test } from "bun:test";

import { createF402ReplayTransport } from "../lib/f402_replay_transport.ts";

const baseEnv = {
  F402_REPLAY_PROXY_URL: "",
  F402_COOKIE: "",
} as const;

describe("createF402ReplayTransport", () => {
  test("replay transport retries once after 401 refresh", async () => {
    let calls = 0;
    let refreshed = 0;
    const transport = await createF402ReplayTransport({
      env: { ...baseEnv },
      readSession: () => ({
        cookieHeader: "session=test",
        cookieNames: ["session"],
        obtainedAtIso: new Date().toISOString(),
        expiresAtIso: new Date(Date.now() + 3_600_000).toISOString(),
      }),
      fetchImpl: async () => {
        calls += 1;
        return calls === 1
          ? new Response("", { status: 401 })
          : new Response("ok", { status: 200 });
      },
      refreshSession: async () => {
        refreshed += 1;
      },
    });

    const response = await transport.fetch("https://f402.example/x", {});
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    expect(refreshed).toBe(1);
    await transport.close();
  });

  test("replay transport does not loop on repeated 401", async () => {
    let calls = 0;
    let refreshed = 0;
    const transport = await createF402ReplayTransport({
      env: { ...baseEnv },
      readSession: () => ({
        cookieHeader: "session=test",
        cookieNames: ["session"],
        obtainedAtIso: new Date().toISOString(),
        expiresAtIso: new Date(Date.now() + 3_600_000).toISOString(),
      }),
      fetchImpl: async () => {
        calls += 1;
        return new Response("", { status: 401 });
      },
      refreshSession: async () => {
        refreshed += 1;
      },
    });

    const response = await transport.fetch("https://f402.example/x", {});
    expect(response.status).toBe(401);
    expect(calls).toBe(2);
    expect(refreshed).toBe(1);
    await transport.close();
  });

  test("re-reads session cookie on each attempt", async () => {
    let cookieReads = 0;
    const transport = await createF402ReplayTransport({
      env: { ...baseEnv },
      readSession: () => {
        cookieReads += 1;
        // Create-time label read + first fetch share the first cookie; later fetches re-read.
        const first = {
          cookieHeader: "session=first",
          cookieNames: ["session"],
          obtainedAtIso: new Date().toISOString(),
          expiresAtIso: new Date(Date.now() + 3_600_000).toISOString(),
        };
        const second = {
          cookieHeader: "session=second",
          cookieNames: ["session"],
          obtainedAtIso: new Date().toISOString(),
          expiresAtIso: new Date(Date.now() + 3_600_000).toISOString(),
        };
        return cookieReads <= 2 ? first : second;
      },
      fetchImpl: async (_url, init) => {
        const cookie = new Headers(init.headers).get("cookie");
        return new Response(cookie ?? "", { status: 200 });
      },
    });

    const first = await transport.fetch("https://f402.example/a", {});
    expect(await first.text()).toBe("session=first");

    const second = await transport.fetch("https://f402.example/b", {});
    expect(await second.text()).toBe("session=second");
    expect(cookieReads).toBe(3);
    await transport.close();
  });

  test("401 retry sends the reminted session cookie, not the caller's stale header", async () => {
    let current = "session=stale";
    const seenCookies: (string | null)[] = [];
    const transport = await createF402ReplayTransport({
      env: { ...baseEnv },
      readSession: () => ({
        cookieHeader: current,
        cookieNames: ["session"],
        obtainedAtIso: new Date().toISOString(),
        expiresAtIso: new Date(Date.now() + 3_600_000).toISOString(),
      }),
      fetchImpl: async (_url, init) => {
        seenCookies.push(new Headers(init.headers).get("cookie"));
        return seenCookies.length === 1
          ? new Response("", { status: 401 })
          : new Response("ok", { status: 200 });
      },
      refreshSession: async () => {
        current = "session=fresh";
      },
    });

    // The daemon probe always pre-sets the cookie header from its session;
    // the retry after remint must not reuse that stale value.
    const response = await transport.fetch("https://f402.example/x", {
      headers: { cookie: "session=stale" },
    });
    expect(response.status).toBe(200);
    expect(seenCookies).toEqual(["session=stale", "session=fresh"]);
    await transport.close();
  });

  test("proxy branch forwards the replay token header when configured", async () => {
    const seen: Headers[] = [];
    const stub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seen.push(new Headers(req.headers));
        return new Response("ok", { status: 200 });
      },
    });
    const proxyUrl = `http://127.0.0.1:${stub.port}`;
    try {
      const withToken = await createF402ReplayTransport({
        env: {
          ...baseEnv,
          F402_REPLAY_PROXY_URL: proxyUrl,
          F402_REPLAY_PROXY_TOKEN: "client-token-0123456789",
        },
      });
      await withToken.fetch(
        "https://www.fantasy402.com/cloud/api/Manager/getBetTicker",
        {
          method: "POST",
          headers: { cookie: "session=abc" },
          body: "a=1",
        },
      );
      await withToken.close();

      const withoutToken = await createF402ReplayTransport({
        env: { ...baseEnv, F402_REPLAY_PROXY_URL: proxyUrl },
      });
      await withoutToken.fetch(
        "https://www.fantasy402.com/cloud/api/Manager/getBetTicker",
        { method: "POST", body: "a=1" },
      );
      await withoutToken.close();
    } finally {
      await stub.stop(true);
    }
    expect(seen).toHaveLength(2);
    expect(seen[0]?.get("x-replay-proxy-token")).toBe(
      "client-token-0123456789",
    );
    expect(seen[0]?.get("x-f402-upstream")).toBe(
      "https://www.fantasy402.com/cloud/api/Manager/getBetTicker",
    );
    expect(seen[0]?.get("cookie")).toBe("session=abc");
    expect(seen[1]?.get("x-replay-proxy-token")).toBeNull();
  });

  test("proxy branch never follows redirects (token must not leak off-proxy)", async () => {
    let calls = 0;
    const stub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        calls += 1;
        const url = new URL(req.url);
        if (url.pathname === "/cloud/api/Manager/getBetTicker") {
          return Response.redirect(
            "https://www.fantasy402.com/cloud/api/Manager/getBetTicker",
            307,
          );
        }
        return new Response("final", { status: 200 });
      },
    });
    try {
      const transport = await createF402ReplayTransport({
        env: {
          ...baseEnv,
          F402_REPLAY_PROXY_URL: `http://127.0.0.1:${stub.port}`,
          F402_REPLAY_PROXY_TOKEN: "client-token-0123456789",
        },
      });
      // No redirect option from the caller: the proxy branch must still
      // surface the 307 instead of following it (which would bypass the
      // proxy and carry x-replay-proxy-token to the redirect target).
      const res = await transport.fetch(
        "https://www.fantasy402.com/cloud/api/Manager/getBetTicker",
        { method: "POST", body: "a=1" },
      );
      expect(res.status).toBe(307);
      expect(calls).toBe(1);
      await transport.close();
    } finally {
      await stub.stop(true);
    }
  });

  test("remintOn401: false returns the 401 without refreshing", async () => {
    let calls = 0;
    let refreshed = 0;
    const transport = await createF402ReplayTransport({
      env: { ...baseEnv },
      readSession: () => ({
        cookieHeader: "session=test",
        cookieNames: ["session"],
        obtainedAtIso: new Date().toISOString(),
        expiresAtIso: new Date(Date.now() + 3_600_000).toISOString(),
      }),
      fetchImpl: async () => {
        calls += 1;
        return new Response("", { status: 401 });
      },
      refreshSession: async () => {
        refreshed += 1;
      },
      remintOn401: false,
    });

    const response = await transport.fetch("https://f402.example/x", {});
    expect(response.status).toBe(401);
    expect(calls).toBe(1);
    expect(refreshed).toBe(0);
    await transport.close();
  });
});
