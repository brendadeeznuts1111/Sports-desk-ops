import { describe, expect, test } from "bun:test";

import {
  handleReplayProxyRequest,
  type ReplayFetch,
} from "../scripts/f402_replay_proxy.ts";

const TOKEN = "test-token-0123456789";

interface CapturedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | null;
}

function stubFetch(response: () => Response) {
  const calls: CapturedCall[] = [];
  const fetchImpl: ReplayFetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body:
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : null,
    });
    return response();
  };
  return { calls, fetchImpl };
}

function request(options: {
  token?: string;
  upstream?: string;
  method?: string;
  body?: string;
  headers?: Record<string, string>;
}): Request {
  const headers = new Headers(options.headers ?? {});
  if (options.token !== undefined) {
    headers.set("x-replay-proxy-token", options.token);
  }
  headers.set(
    "x-f402-upstream",
    options.upstream ??
      "https://www.fantasy402.com/cloud/api/Manager/getBetTicker",
  );
  return new Request("http://127.0.0.1:8795/cloud/api/Manager/getBetTicker", {
    method: options.method ?? "POST",
    headers,
    body: options.body ?? "a=1",
  });
}

describe("handleReplayProxyRequest", () => {
  test("missing or wrong token is rejected before any upstream call", async () => {
    const { calls, fetchImpl } = stubFetch(
      () => new Response("ok", { status: 200 }),
    );
    const missing = await handleReplayProxyRequest(request({}), {
      token: TOKEN,
      fetchImpl,
    });
    expect(missing.status).toBe(401);
    const wrong = await handleReplayProxyRequest(
      request({ token: "wrong-token-0123456789" }),
      { token: TOKEN, fetchImpl },
    );
    expect(wrong.status).toBe(401);
    expect(calls).toEqual([]);
  });

  test("non-allowlisted or non-https upstreams are rejected", async () => {
    const { calls, fetchImpl } = stubFetch(
      () => new Response("ok", { status: 200 }),
    );
    for (const upstream of [
      "https://evil.example.com/cloud/api/Manager/getBetTicker",
      "http://www.fantasy402.com/cloud/api/Manager/getBetTicker",
      "https://www.fantasy402.com@evil.example.com/x",
    ]) {
      const res = await handleReplayProxyRequest(
        request({ token: TOKEN, upstream }),
        { token: TOKEN, fetchImpl },
      );
      expect(res.status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  test("forwards method, body, and end-to-end headers; strips proxy control headers", async () => {
    const { calls, fetchImpl } = stubFetch(() =>
      Response.json({ LIST: [] }, { status: 200 }),
    );
    const res = await handleReplayProxyRequest(
      request({
        token: TOKEN,
        body: "operation=getBetTicker&wagerNumber=0",
        headers: {
          cookie: "session=abc",
          authorization: "Bearer REDACTED",
          "x-custom": "yes",
          "content-type": "application/x-www-form-urlencoded",
        },
      }),
      { token: TOKEN, fetchImpl },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ LIST: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://www.fantasy402.com/cloud/api/Manager/getBetTicker",
    );
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toBe("operation=getBetTicker&wagerNumber=0");
    expect(calls[0]?.headers.get("cookie")).toBe("session=abc");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer REDACTED");
    expect(calls[0]?.headers.get("x-custom")).toBe("yes");
    expect(calls[0]?.headers.get("x-replay-proxy-token")).toBeNull();
    expect(calls[0]?.headers.get("x-f402-upstream")).toBeNull();
  });

  test("upstream redirects pass through unfollowed (manual)", async () => {
    const { calls, fetchImpl } = stubFetch(
      () =>
        new Response("", {
          status: 307,
          headers: {
            location: "https://fantasy402.com/cloud/api/Manager/getBetTicker",
          },
        }),
    );
    const res = await handleReplayProxyRequest(request({ token: TOKEN }), {
      token: TOKEN,
      fetchImpl,
    });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("fantasy402.com");
    expect(calls).toHaveLength(1);
  });

  test("content-encoding is stripped: the body is forwarded decoded, not re-encoded", async () => {
    // Bun's fetch decompresses upstream, so forwarding `content-encoding:
    // gzip` with plaintext bytes makes clients decompress twice (ZlibError).
    const { fetchImpl } = stubFetch(
      () =>
        new Response(JSON.stringify({ LIST: [] }), {
          status: 200,
          headers: {
            "content-encoding": "gzip",
            "content-type": "application/json",
          },
        }),
    );
    const res = await handleReplayProxyRequest(request({ token: TOKEN }), {
      token: TOKEN,
      fetchImpl,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.json()).toEqual({ LIST: [] });
  });

  test("methods other than GET/POST are rejected", async () => {
    const { calls, fetchImpl } = stubFetch(
      () => new Response("ok", { status: 200 }),
    );
    const res = await handleReplayProxyRequest(
      request({ token: TOKEN, method: "PUT", body: "x" }),
      { token: TOKEN, fetchImpl },
    );
    expect(res.status).toBe(405);
    expect(calls).toEqual([]);
  });
});
