import { describe, expect, test } from "bun:test";
import { createSessionClient } from "./dashboard_cookie_session.ts";

function serve(fetch: (request: Request) => Response | Promise<Response>) {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
}

function setCookies(fields: string[], location?: string) {
  const headers = new Headers();
  for (const field of fields) {
    headers.append("set-cookie", field);
  }
  if (location) headers.set("location", location);
  return new Response(null, { headers, status: location ? 302 : 200 });
}

describe("origin-bound session cookies", () => {
  test("sends matching paths longest first and ignores Secure cookies over HTTP", async () => {
    using server = serve((request) => {
      if (new URL(request.url).pathname === "/api/setup") {
        return setCookies([
          "sid=root; Path=/",
          "sid=scoped; Path=/api",
          "implicit=dir",
          "secure_cookie=private; Path=/; Secure",
          "other=discard; Domain=example.invalid; Path=/",
        ]);
      }
      return new Response(request.headers.get("cookie") ?? "");
    });
    const client = createSessionClient(server.url.origin);
    await client.fetch("/api/setup");
    expect(client.get("implicit")?.path).toBe("/api");
    expect(client.get("secure_cookie")).toBeNull();
    expect(client.get("other")).toBeNull();
    for (const pathname of ["/api", "/api/v1"]) {
      expect(await (await client.fetch(pathname)).text()).toBe(
        "sid=scoped; implicit=dir; sid=root",
      );
    }
    expect(await (await client.fetch("/apiv2")).text()).toBe("sid=root");
  });

  test("accepts prefixed cookies only with their required attributes and transport", async () => {
    using server = serve((request) => {
      if (new URL(request.url).pathname === "/issue") {
        return setCookies([
          "__Secure-good=1; Secure; Path=/",
          "__Host-good=2; Secure; Path=/",
          "__Secure-noSecure=3; Path=/",
          "__Host-noSecure=4; Path=/",
          "__Host-noPath=5; Secure",
          "__Host-domain=6; Secure; Path=/; Domain=127.0.0.1",
          "__Host-subpath=7; Secure; Path=/api",
        ]);
      }
      return new Response(request.headers.get("cookie") ?? "");
    });
    const plain = createSessionClient(server.url.origin);
    await plain.fetch("/issue");
    expect(plain.size).toBe(0);
    const local = createSessionClient(server.url.origin, undefined, {
      allowInsecureLocalhost: true,
    });
    await local.fetch("/issue");
    expect(local.size).toBe(2);
    expect(await (await local.fetch("/echo")).text()).toBe(
      "__Secure-good=1; __Host-good=2",
    );
    expect(local.cookieHeaderFor("/echo", false)).toBe("");
  });

  test("an unusable Secure update cannot replace or expire an HTTP session cookie", async () => {
    using server = serve((request) => {
      switch (new URL(request.url).pathname) {
        case "/replace":
          return setCookies(["sid=secure; Path=/; Secure"]);
        case "/expire":
          return setCookies(["sid=; Path=/; Secure; Max-Age=0"]);
        default:
          return new Response(request.headers.get("cookie") ?? "");
      }
    });
    const plain = createSessionClient(server.url.origin, { sid: "plain" });
    for (const path of ["/replace", "/expire"]) {
      await plain.fetch(path);
      expect(await (await plain.fetch("/echo")).text()).toBe("sid=plain");
    }

    const local = createSessionClient(
      server.url.origin,
      { sid: "plain" },
      {
        allowInsecureLocalhost: true,
      },
    );
    await local.fetch("/replace");
    expect(await (await local.fetch("/echo")).text()).toBe("sid=secure");
    await local.fetch("/expire");
    expect(local.get("sid")).toBeNull();
  });

  test("Max-Age overrides Expires and positive lifetimes elapse after receipt", async () => {
    using server = serve(() =>
      setCookies([
        "sid=deleted; Path=/; Max-Age=0; Expires=Wed, 21 Oct 2099 07:28:00 GMT",
        "short=temporary; Path=/; Max-Age=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
      ]),
    );
    const client = createSessionClient(server.url.origin, { sid: "alive" });
    await client.fetch("/issue");
    expect(client.get("sid")).toBeNull();
    expect(client.cookieHeaderFor("/", false)).toBe("short=temporary");
    await Bun.sleep(1050);
    expect(client.get("short")).toBeNull();
    expect(client.size).toBe(0);
    expect(client.cookieHeaderFor("/", false)).toBe("");
  });

  test("reads each redirect's Set-Cookie and never contacts another origin", async () => {
    let foreignRequests = 0;
    using other = serve(() => {
      foreignRequests++;
      return new Response("foreign");
    });
    using server = serve((request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/first") {
        return setCookies(
          ["step=one; Path=/", "private=skip; Path=/elsewhere"],
          "/next",
        );
      }
      if (pathname === "/away") return setCookies([], other.url.href);
      return new Response(request.headers.get("cookie") ?? "");
    });
    const client = createSessionClient(server.url.origin);
    const final = await client.fetch("/first", { redirect: "follow" });
    expect(await final.text()).toBe("step=one");
    expect((await client.fetch("/away", { redirect: "manual" })).status).toBe(
      302,
    );
    await expect(client.fetch("/away", { redirect: "follow" })).rejects.toThrow(
      "Cross-origin redirect blocked",
    );
    await expect(client.fetch(other.url.href)).rejects.toThrow();
    expect(foreignRequests).toBe(0);
  });

  test("applies one timeout across the redirect chain and honors caller cancellation", async () => {
    let requests = 0;
    using server = serve(async (request) => {
      requests++;
      const hop = Number(new URL(request.url).pathname.slice(1));
      await Bun.sleep(75);
      return hop < 3 ? setCookies([], `/${hop + 1}`) : new Response("complete");
    });
    const client = createSessionClient(server.url.origin, undefined, {
      timeoutMs: 200,
    });
    await expect(client.fetch("/0", { redirect: "follow" })).rejects.toThrow();
    expect(requests).toBeGreaterThan(0);
    expect(requests).toBeLessThan(4);
    const before = requests;
    const signal = AbortSignal.abort(new Error("caller cancelled"));
    await expect(client.fetch("/0", { signal })).rejects.toThrow(
      "caller cancelled",
    );
    expect(requests).toBe(before);
  });

  test("303 drops the POST body and its type while 307 replays the request", async () => {
    using server = serve(async (request) => {
      const route = new URL(request.url).pathname;
      const body = await request.text();
      if (route === "/echo") {
        return Response.json([
          request.method,
          body,
          request.headers.get("content-type"),
        ]);
      }
      return new Response(null, {
        status: Number(route.slice(1)),
        headers: { location: "/echo" },
      });
    });
    const client = createSessionClient(server.url.origin);
    for (const [status, expected] of [
      [303, ["GET", "", null]],
      [307, ["POST", "sample", "text/plain"]],
    ] as const) {
      const response = await client.fetch(`/${status}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "sample",
        redirect: "follow",
      });
      expect(await response.json()).toEqual(expected);
    }
  });

  test("bounds the jar and prints cookie names and paths without values", async () => {
    let requests = 0;
    const token = "synthetic-session-secret";
    using server = serve((request) => {
      requests++;
      switch (new URL(request.url).pathname) {
        case "/add":
          return setCookies(["sid=partial; Path=/", "extra=overflow; Path=/"]);
        case "/replace":
          return setCookies([
            `large=${"x".repeat(4096)}`,
            "sid=new%2Ftoken; Path=/",
          ]);
        default:
          return setCookies([], request.url);
      }
    });
    const options = { maxCookies: 1, maxRedirects: 0 };
    expect(() =>
      createSessionClient(server.url.origin, { a: "1", b: "2" }, options),
    ).toThrow();
    const client = createSessionClient(
      server.url.origin,
      { sid: token },
      options,
    );
    expect(Bun.inspect(client)).toContain("sid@/");
    expect(Bun.inspect(client)).not.toContain(token);
    await expect(client.fetch("/add")).rejects.toThrow();
    expect(client.size).toBe(1);
    expect(client.get("extra")).toBeNull();
    expect(client.get("sid")?.value === token).toBe(true);
    await client.fetch("/replace");
    expect(client.cookieHeaderFor("/", false)).toBe("sid=new%2Ftoken");
    expect(client.size).toBe(1);
    let error: unknown;
    try {
      await client.fetch(`/loop?token=${token}`, { redirect: "follow" });
    } catch (cause) {
      error = cause;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(token);
    expect(requests).toBe(3);
  });
});
