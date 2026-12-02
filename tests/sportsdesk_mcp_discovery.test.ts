import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  startStandaloneMcpServer,
  type StandaloneMcpServerHandle,
} from "../cli/sportsdesk_mcp_cli.ts";
import {
  SPORTSDESK_MCP_SERVER_NAME,
  SPORTSDESK_MCP_SERVER_VERSION,
  SportsdeskMcpDiscovery,
  SportsdeskMcpHttpPolicy,
  SportsdeskMcpManifestError,
  createSportsdeskMcpHttpHandler,
} from "../lib/sportsdesk_mcp_server.ts";
import { startServer } from "../services/sportsdesk_webview_server.ts";

const BEARER_FIXTURE = "mcp-discovery-test-bearer-4021";
const DISCOVERY_URL = "http://localhost:4021/.well-known/mcp.json";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function discoveryRequest(method = "GET", url = DISCOVERY_URL): Request {
  return new Request(url, { method });
}

async function fetchManifest() {
  const res = await SportsdeskMcpDiscovery.respond(discoveryRequest());
  expect(res.status).toBe(200);
  return (await res.json()) as Awaited<
    ReturnType<typeof SportsdeskMcpDiscovery.build>
  >;
}

describe("GET /.well-known/mcp.json manifest", () => {
  test("responds 200 JSON with the document-proxy manifest shape and read-only identity", async () => {
    const res = await SportsdeskMcpDiscovery.respond(discoveryRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const manifest = (await res.json()) as Record<string, unknown>;

    expect(Object.keys(manifest).sort()).toEqual(
      [
        "auth",
        "capabilities",
        "description",
        "endpoints",
        "name",
        "readOnly",
        "schemaVersion",
        "tools",
        "transports",
        "version",
      ].sort(),
    );
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.name).toBe(SPORTSDESK_MCP_SERVER_NAME);
    expect(manifest.version).toBe(SPORTSDESK_MCP_SERVER_VERSION);
    expect(manifest.readOnly).toBe(true);
    expect(manifest.transports).toEqual([
      {
        type: "streamable-http",
        path: "/mcp",
        modes: ["stateful", "stateless"],
        sessionHeader: "Mcp-Session-Id",
        readOnly: true,
      },
    ]);
    expect(manifest.auth).toEqual({
      required: true,
      schemes: ["bearer"],
      credentialsPublished: false,
    });
    expect(manifest.endpoints).toEqual([
      {
        path: "/mcp",
        methods: ["GET", "POST", "DELETE"],
        access: "auth-gated",
        readOnly: true,
      },
      {
        path: "/.well-known/mcp.json",
        methods: ["GET"],
        access: "public",
        readOnly: true,
      },
    ]);
  });

  test("sets no-store, nosniff, no-referrer, frame, and CSP headers", async () => {
    const res = await SportsdeskMcpDiscovery.respond(discoveryRequest());
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("auth block follows the handler's requireAuth and never publishes credentials", async () => {
    const open = await SportsdeskMcpDiscovery.build({ authRequired: false });
    expect(open.auth).toEqual({
      required: false,
      schemes: [],
      credentialsPublished: false,
    });
    expect(open.endpoints[0].access).toBe("public");
    const gated = await SportsdeskMcpDiscovery.build();
    expect(gated.auth.required).toBe(true);
  });

  test("contains zero secrets, PII, or internal filesystem paths", async () => {
    const res = await SportsdeskMcpDiscovery.respond(discoveryRequest());
    const text = await res.text();
    expect(text).not.toContain(BEARER_FIXTURE);
    const envToken = Bun.env.SPORTSDESK_ADMIN_TOKEN;
    if (envToken !== undefined && envToken !== "") {
      expect(text).not.toContain(envToken);
    }
    expect(text).not.toMatch(/file:\/\//iu);
    expect(text).not.toMatch(/\/(?:home|Users|root|tmp|var|etc|opt)\//u);
    expect(text).not.toContain(process.cwd());
    expect(text).not.toContain(import.meta.dir);
    expect(text).not.toMatch(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/iu);
    expect(text).not.toMatch(/\b[0-9a-f]{40,}\b/iu);
    expect(text).not.toMatch(
      /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/u,
    );
  });

  test("every advertised tool is read-only and non-destructive", async () => {
    const manifest = await fetchManifest();
    expect(manifest.tools.length).toBeGreaterThan(0);
    expect(manifest.capabilities.tools).toEqual({
      readOnly: true,
      mutating: [],
      count: manifest.tools.length,
    });
    for (const tool of manifest.tools) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }
  });

  test("tool catalog matches tools/list over a live authenticated StreamableHTTP client", async () => {
    const handle = startStandaloneMcpServer({
      port: 0,
      stateless: true,
      enableJsonResponse: true,
      resolveAuthToken: () => BEARER_FIXTURE,
    });
    cleanup.push(() => handle.stop(true));

    const manifestRes = await fetch(
      new URL("/.well-known/mcp.json", handle.url),
    );
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as Awaited<
      ReturnType<typeof SportsdeskMcpDiscovery.build>
    >;

    const client = new Client({ name: "discovery-parity", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", handle.url), {
        requestInit: { headers: { Authorization: `Bearer ${BEARER_FIXTURE}` } },
      }),
    );
    cleanup.push(() => client.close());
    const listed = await client.listTools();

    const toWire = (tool: {
      name: string;
      title?: string | null | undefined;
      description?: string | null | undefined;
      inputSchema: unknown;
      outputSchema?: unknown;
      annotations?: unknown;
    }) => ({
      name: tool.name,
      title: tool.title ?? null,
      description: tool.description ?? null,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema ?? null,
      annotations: tool.annotations ?? null,
    });
    expect(manifest.tools.map((t) => t.name)).toEqual(
      listed.tools.map((t) => t.name),
    );
    expect(manifest.tools).toEqual(listed.tools.map(toWire));
    expect(manifest.capabilities.tools.count).toBe(listed.tools.length);
  });

  test("tool catalog is cached and stable across builds", async () => {
    expect(SportsdeskMcpDiscovery.listTools()).toBe(
      SportsdeskMcpDiscovery.listTools(),
    );
    expect(JSON.stringify(await SportsdeskMcpDiscovery.build())).toBe(
      JSON.stringify(await SportsdeskMcpDiscovery.build()),
    );
  });

  test("SportsdeskMcpManifestError carries a stable code", () => {
    const error = new SportsdeskMcpManifestError("detail");
    expect(error.code).toBe("ERR_MCP_MANIFEST_INVALID");
    expect(error.name).toBe("SportsdeskMcpManifestError");
    expect(error.message).toBe("ERR_MCP_MANIFEST_INVALID: detail");
  });
});

describe("/.well-known/mcp.json method enforcement", () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
    test(`${method} is rejected with 405 and Allow: GET`, async () => {
      const res = await SportsdeskMcpDiscovery.respond(
        discoveryRequest(method),
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      if (method !== "HEAD") {
        expect(await res.json()).toEqual({
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Method not allowed; use GET /.well-known/mcp.json.",
          },
        });
      }
    });
  }

  test("matches only the exact discovery path", () => {
    expect(SportsdeskMcpDiscovery.matches("/.well-known/mcp.json")).toBe(true);
    for (const other of [
      "/.well-known/mcp.json/",
      "/.well-known/mcp",
      "/.well-known/MCP.json",
      "/mcp",
      "/",
    ]) {
      expect(SportsdeskMcpDiscovery.matches(other)).toBe(false);
    }
  });
});

describe("mounting", () => {
  test("standalone CLI serves the manifest, mirrors --no-auth, and rejects non-GET", async () => {
    const handle: StandaloneMcpServerHandle = startStandaloneMcpServer({
      port: 0,
      requireAuth: false,
      stateless: true,
    });
    cleanup.push(() => handle.stop(true));
    const url = new URL("/.well-known/mcp.json", handle.url);

    const ok = await fetch(url);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const body = (await ok.json()) as { auth: { required: boolean } };
    expect(body.auth.required).toBe(false);

    const post = await fetch(url, { method: "POST", body: "{}" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
  });

  test("standalone CLI /health and 404 carry security headers; /health rejects non-GET/HEAD with Allow", async () => {
    const handle = startStandaloneMcpServer({ port: 0, stateless: true });
    cleanup.push(() => handle.stop(true));

    const health = await fetch(new URL("/health", handle.url));
    expect(health.status).toBe(200);
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("referrer-policy")).toBe("no-referrer");

    const post = await fetch(new URL("/health", handle.url), {
      method: "POST",
    });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");

    const missing = await fetch(new URL("/nope", handle.url));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(missing.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("mounted webview server serves the same manifest", async () => {
    const server = await startServer({
      port: 0,
      mcpAuthToken: () => BEARER_FIXTURE,
    });
    cleanup.push(() => server.stop(true));
    const res = await fetch(new URL("/.well-known/mcp.json", server.url));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { name: string; readOnly: boolean };
    expect(body.name).toBe(SPORTSDESK_MCP_SERVER_NAME);
    expect(body.readOnly).toBe(true);
    const post = await fetch(new URL("/.well-known/mcp.json", server.url), {
      method: "POST",
      body: "{}",
    });
    expect(post.status).toBe(405);
  });
});

describe("/mcp transport security headers, origin/host validation, deterministic errors", () => {
  const mcpUrl = "http://localhost:4021/mcp";
  const jsonHeaders = {
    Authorization: `Bearer ${BEARER_FIXTURE}`,
    "Content-Type": "application/json",
  };

  function authedHandler(stateless: boolean) {
    const handler = createSportsdeskMcpHttpHandler({
      stateless,
      resolveAuthToken: () => BEARER_FIXTURE,
      allowedOrigins: ["https://ops.example.test"],
    });
    cleanup.push(() => handler.closeAll());
    return handler;
  }

  function expectHardened(res: Response) {
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(res.headers.get("vary")).toContain("Origin");
  }

  async function expectRpcError(
    res: Response,
    status: number,
    code: number,
    message: string,
  ) {
    expect(res.status).toBe(status);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    });
  }

  test("preflight, 401, 403, and 405 responses all carry the hardened header set", async () => {
    const handler = authedHandler(true);
    const preflight = await handler.handleRequest(
      new Request(mcpUrl, {
        method: "OPTIONS",
        headers: { Origin: "https://ops.example.test" },
      }),
    );
    expect(preflight.status).toBe(204);
    expectHardened(preflight);

    const unauth = await handler.handleRequest(
      new Request(mcpUrl, { method: "POST" }),
    );
    expectHardened(unauth);
    await expectRpcError(
      unauth,
      401,
      -32000,
      "Missing or malformed Authorization: Bearer <token> header",
    );
    expect(unauth.headers.get("www-authenticate")).toBe(
      'Bearer realm="sportsdesk-mcp"',
    );

    const badOrigin = await handler.handleRequest(
      new Request(mcpUrl, {
        method: "POST",
        headers: { ...jsonHeaders, Origin: "https://evil.example.test" },
        body: "{}",
      }),
    );
    expectHardened(badOrigin);
    expect(badOrigin.headers.get("access-control-allow-origin")).toBeNull();
    await expectRpcError(
      badOrigin,
      403,
      -32000,
      "Forbidden: Origin is not allowlisted for MCP access",
    );

    const put = await handler.handleRequest(
      new Request(mcpUrl, { method: "PUT", headers: jsonHeaders }),
    );
    expectHardened(put);
    expect(put.headers.get("allow")).toBe("POST");
    await expectRpcError(
      put,
      405,
      -32000,
      "Method not allowed in stateless MCP mode; use POST /mcp.",
    );
  });

  test("an allowlisted Origin is echoed only for exact matches", async () => {
    const handler = authedHandler(true);
    const allowed = await handler.handleRequest(
      new Request(mcpUrl, {
        method: "OPTIONS",
        headers: { Origin: "https://ops.example.test" },
      }),
    );
    expect(allowed.headers.get("access-control-allow-origin")).toBe(
      "https://ops.example.test",
    );
    for (const origin of [
      "https://ops.example.test.evil.test",
      "http://ops.example.test",
      "null",
    ]) {
      const res = await handler.handleRequest(
        new Request(mcpUrl, { method: "OPTIONS", headers: { Origin: origin } }),
      );
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  test("unauthenticated mode rejects non-loopback Host and cross-origin Origin with 403 -32000", async () => {
    const handler = createSportsdeskMcpHttpHandler({
      stateless: true,
      requireAuth: false,
    });
    cleanup.push(() => handler.closeAll());

    const rebind = await handler.handleRequest(
      new Request("http://attacker.rebind.test:4021/mcp", {
        method: "POST",
        headers: { Host: "attacker.rebind.test:4021" },
        body: "{}",
      }),
    );
    expectHardened(rebind);
    await expectRpcError(
      rebind,
      403,
      -32000,
      "Forbidden: non-loopback Host header rejected on unauthenticated MCP endpoint",
    );

    const crossOrigin = await handler.handleRequest(
      new Request(mcpUrl, {
        method: "POST",
        headers: {
          Host: "localhost:4021",
          Origin: "https://evil.example.test",
        },
        body: "{}",
      }),
    );
    expectHardened(crossOrigin);
    await expectRpcError(
      crossOrigin,
      403,
      -32000,
      "Forbidden: cross-origin request rejected on unauthenticated MCP endpoint",
    );
  });

  test("stateful mode: 405 lists Allow, missing session is 400, unknown session is 404 -32001", async () => {
    const handler = authedHandler(false);

    const patch = await handler.handleRequest(
      new Request(mcpUrl, { method: "PATCH", headers: jsonHeaders }),
    );
    expect(patch.headers.get("allow")).toBe("GET, POST, DELETE");
    await expectRpcError(patch, 405, -32000, "Method not allowed.");

    const del = await handler.handleRequest(
      new Request(mcpUrl, { method: "DELETE", headers: jsonHeaders }),
    );
    expectHardened(del);
    await expectRpcError(
      del,
      400,
      -32000,
      "Bad Request: Mcp-Session-Id header is required",
    );

    const notAcceptable = await handler.handleRequest(
      new Request(mcpUrl, { method: "GET", headers: jsonHeaders }),
    );
    await expectRpcError(
      notAcceptable,
      406,
      -32000,
      "Not Acceptable: Client must accept text/event-stream",
    );

    const unknown = await handler.handleRequest(
      new Request(mcpUrl, {
        method: "POST",
        headers: { ...jsonHeaders, "Mcp-Session-Id": "no-such-session" },
        body: "{}",
      }),
    );
    expectHardened(unknown);
    await expectRpcError(unknown, 404, -32001, "Session not found");
  });

  test("a 503 is returned when the server token is unset, never a pass-through", async () => {
    const handler = createSportsdeskMcpHttpHandler({
      stateless: true,
      resolveAuthToken: () => undefined,
    });
    cleanup.push(() => handler.closeAll());
    const res = await handler.handleRequest(
      new Request(mcpUrl, { method: "POST", headers: jsonHeaders, body: "{}" }),
    );
    expectHardened(res);
    await expectRpcError(
      res,
      503,
      -32000,
      "SPORTSDESK_ADMIN_TOKEN is not set on the server",
    );
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  test("SDK parse errors keep code -32700 but never echo error.data internals", async () => {
    for (const stateless of [true, false]) {
      const handler = authedHandler(stateless);
      const res = await handler.handleRequest(
        new Request(mcpUrl, {
          method: "POST",
          headers: {
            ...jsonHeaders,
            Accept: "application/json, text/event-stream",
          },
          body: "{not json",
        }),
      );
      expectHardened(res);
      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        error: { code: number; message: string; data?: unknown };
      };
      expect(body.error.code).toBe(-32700);
      expect(body.error.message).toBe("Parse error: Invalid JSON");
      expect(body.error).not.toHaveProperty("data");
    }
  });

  test("an unexpected handler fault becomes a fixed JSON-RPC -32603 500 with hardened headers", async () => {
    const res = SportsdeskMcpHttpPolicy.internalError({
      "X-Content-Type-Options": "nosniff",
    });
    await expectRpcError(res, 500, -32603, "Internal error");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const handler = authedHandler(true);
    const real = new Request(mcpUrl, {
      method: "POST",
      headers: {
        ...jsonHeaders,
        Accept: "application/json, text/event-stream",
      },
      body: "{}",
    });
    // Reads 1-2 are the handler's own method checks; fault from the third on, inside the transport.
    let methodReads = 0;
    const throwing = new Proxy(real, {
      get(target, prop) {
        if (prop === "method" && ++methodReads > 2) {
          throw new Error("boom: /internal/path secret-value");
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const faulted = await handler.handleRequest(throwing);
    expectHardened(faulted);
    const body = await faulted.text();
    expect(body).not.toContain("boom");
    expect(body).not.toContain("secret-value");
    expect(JSON.parse(body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32603, message: "Internal error" },
      id: null,
    });
    expect(faulted.status).toBe(500);
  });
});
