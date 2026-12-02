import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  DOCPROXY_DEFAULT_BASE_URL,
  DOCPROXY_F402_READ_ROUTES,
  DOCPROXY_PUBLIC_BASE_URL,
} from "../lib/f402_document_proxy_client.ts";
import { F402_SERVER_TIME_ZONE } from "../lib/f402_eastern_time.ts";
import {
  PPM_PRODUCTION_FEED_HOST,
  PPM_PRODUCTION_FEED_URL,
  PPM_STAGING_FEED_HOST,
  PPM_STAGING_FEED_URL,
} from "../lib/ppm_socket_feed.ts";
import {
  LIVE_STREAM_IDS,
  NO_ACTIVE_STREAM,
  latestPointerKey,
  manifestKey,
} from "../lib/r2_chunk_manifest.ts";
import {
  SportsdeskMcpCoreHelperTools,
  SportsdeskMcpDiscovery,
  createSportsdeskMcpServer,
} from "../lib/sportsdesk_mcp_server.ts";

const CORE_TOOLS = [
  "resolve_ppm_feed_endpoint",
  "inspect_f402_server_timestamp",
  "get_r2_manifest_contract",
] as const;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function structured<T>(result: CallToolResult): T {
  expect(result.isError).not.toBe(true);
  return result.structuredContent as T;
}

function errorJson(result: CallToolResult): {
  ok: false;
  errorCode: string;
  message: string;
} {
  expect(result.isError).toBe(true);
  const text = (result.content[0] as { type: "text"; text: string }).text;
  return JSON.parse(text) as { ok: false; errorCode: string; message: string };
}

async function connectedClient(): Promise<Client> {
  const server = createSportsdeskMcpServer();
  const client = new Client({ name: "core-helper-tools", version: "1.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

const FORBIDDEN_OUTPUT: readonly RegExp[] = [
  /file:\/\//iu,
  /\/(?:home|Users|root|tmp|var|etc|opt|workspace)\//u,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/iu,
  /\b[0-9a-f]{40,}\b/iu,
  /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/u,
];

function expectNoSecretsOrPaths(result: CallToolResult): void {
  const text = JSON.stringify(result);
  for (const pattern of FORBIDDEN_OUTPUT) expect(text).not.toMatch(pattern);
  expect(text).not.toContain(process.cwd());
  expect(text).not.toContain(import.meta.dir);
}

describe("resolve_ppm_feed_endpoint", () => {
  test("defaults to the production feed and never consults process env", () => {
    const previous = Bun.env.PPM_FEED_URL;
    Bun.env.PPM_FEED_URL = "wss://env-override.invalid/socket.io/";
    try {
      const result = SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({});
      expect(structured(result)).toEqual({
        url: PPM_PRODUCTION_FEED_URL,
        scheme: "wss",
        host: PPM_PRODUCTION_FEED_HOST,
        environment: "production",
        productionHost: PPM_PRODUCTION_FEED_HOST,
        stagingHost: PPM_STAGING_FEED_HOST,
        processEnvConsulted: false,
      });
      expect(JSON.stringify(result)).not.toContain("env-override.invalid");
    } finally {
      if (previous === undefined) delete Bun.env.PPM_FEED_URL;
      else Bun.env.PPM_FEED_URL = previous;
    }
  });

  test("staging is an explicit opt-in", () => {
    const data = structured<{ url: string; host: string; environment: string }>(
      SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({ staging: true }),
    );
    expect(data.url).toBe(PPM_STAGING_FEED_URL);
    expect(data.host).toBe(PPM_STAGING_FEED_HOST);
    expect(data.environment).toBe("staging");
    const off = structured<{ environment: string }>(
      SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({ staging: false }),
    );
    expect(off.environment).toBe("production");
  });

  test("explicit url wins over staging and is classified as an override", () => {
    const data = structured<{ url: string; host: string; environment: string }>(
      SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({
        url: "  wss://feed.example.test/socket.io/?EIO=4&transport=websocket  ",
        staging: true,
      }),
    );
    expect(data.url).toBe(
      "wss://feed.example.test/socket.io/?EIO=4&transport=websocket",
    );
    expect(data.host).toBe("feed.example.test");
    expect(data.environment).toBe("override");
  });

  test("an override equal to a canonical URL keeps its canonical classification", () => {
    const prod = structured<{ environment: string }>(
      SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({
        url: PPM_PRODUCTION_FEED_URL,
      }),
    );
    expect(prod.environment).toBe("production");
    const staging = structured<{ environment: string }>(
      SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({
        url: PPM_STAGING_FEED_URL,
      }),
    );
    expect(staging.environment).toBe("staging");
  });

  test("a whitespace-only url falls back to the production default", () => {
    const data = structured<{ environment: string }>(
      SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({ url: "   " }),
    );
    expect(data.environment).toBe("production");
  });

  test("rejects non-wss, unparseable, and credential-bearing overrides fail-closed", () => {
    for (const url of [
      "https://feed.example.test/socket.io/",
      "ws://feed.example.test/socket.io/",
      "not a url",
    ]) {
      const error = errorJson(
        SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({ url }),
      );
      expect(error.errorCode).toBe("invalid_ppm_feed_url");
    }
    const creds = SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({
      url: "wss://user:hunter2-secret@feed.example.test/socket.io/",
    });
    expect(errorJson(creds).errorCode).toBe("invalid_ppm_feed_url");
    expect(JSON.stringify(creds)).not.toContain("hunter2-secret");
  });

  test("is deterministic and leaks no secrets or paths", () => {
    const a = SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({});
    const b = SportsdeskMcpCoreHelperTools.resolvePpmFeedEndpoint({});
    expect(a).toEqual(b);
    expectNoSecretsOrPaths(a);
  });
});

describe("inspect_f402_server_timestamp", () => {
  test("reads a bare winter wall clock as EST", () => {
    expect(
      structured(
        SportsdeskMcpCoreHelperTools.inspectF402ServerTimestamp({
          timestamp: "2026-01-15 12:00:00",
        }),
      ),
    ).toEqual({
      timestamp: "2026-01-15 12:00:00",
      valid: true,
      epochMs: Date.UTC(2026, 0, 15, 17, 0, 0),
      isoUtc: "2026-01-15T17:00:00.000Z",
      serverDateYmd: "2026-01-15",
      serverTimeZone: F402_SERVER_TIME_ZONE,
      isVip: null,
    });
  });

  test("reads a bare summer wall clock as EDT and keeps fractions", () => {
    const data = structured<{ isoUtc: string; serverDateYmd: string }>(
      SportsdeskMcpCoreHelperTools.inspectF402ServerTimestamp({
        timestamp: "2026-07-04 12:00:00.250",
      }),
    );
    expect(data.isoUtc).toBe("2026-07-04T16:00:00.250Z");
    expect(data.serverDateYmd).toBe("2026-07-04");
  });

  test("late-night stamps keep the portal calendar date, not the UTC date", () => {
    const data = structured<{ isoUtc: string; serverDateYmd: string }>(
      SportsdeskMcpCoreHelperTools.inspectF402ServerTimestamp({
        timestamp: "2026-01-15 23:30:00",
      }),
    );
    expect(data.isoUtc).toBe("2026-01-16T04:30:00.000Z");
    expect(data.serverDateYmd).toBe("2026-01-15");
  });

  test("an explicit Z instant is taken as written", () => {
    const data = structured<{ isoUtc: string; serverDateYmd: string }>(
      SportsdeskMcpCoreHelperTools.inspectF402ServerTimestamp({
        timestamp: "2026-01-16T02:00:00Z",
      }),
    );
    expect(data.isoUtc).toBe("2026-01-16T02:00:00.000Z");
    expect(data.serverDateYmd).toBe("2026-01-15");
  });

  test("invalid stamps report valid:false with null fields instead of throwing", () => {
    for (const timestamp of [
      "",
      "   ",
      "2026-02-30 10:00:00",
      "2026-13-01 00:00:00",
      "yesterday",
    ]) {
      const result = SportsdeskMcpCoreHelperTools.inspectF402ServerTimestamp({
        timestamp,
      });
      expect(structured(result)).toMatchObject({
        valid: false,
        epochMs: null,
        isoUtc: null,
        serverDateYmd: null,
      });
    }
  });

  test("classifies the raw VIP wire flag only when given", () => {
    const vip = (value: string | number | boolean) =>
      structured<{ isVip: boolean | null }>(
        SportsdeskMcpCoreHelperTools.inspectF402ServerTimestamp({
          timestamp: "2026-01-15 12:00:00",
          vip: value,
        }),
      ).isVip;
    expect(vip(" 1 ")).toBe(true);
    expect(vip("0")).toBe(false);
    expect(vip("FALSE")).toBe(false);
    expect(vip("")).toBe(false);
    expect(vip(2)).toBe(true);
    expect(vip(0)).toBe(false);
    expect(vip(true)).toBe(true);
  });

  test("is deterministic and leaks no secrets or paths", () => {
    const input = { timestamp: "2026-03-08 03:30:00", vip: "1" };
    const a = SportsdeskMcpCoreHelperTools.inspectF402ServerTimestamp(input);
    expect(a).toEqual(
      SportsdeskMcpCoreHelperTools.inspectF402ServerTimestamp(input),
    );
    expectNoSecretsOrPaths(a);
  });
});

describe("get_r2_manifest_contract", () => {
  test("summarizes the manifest, pointer, and document-proxy contracts from source modules", () => {
    const data = structured<{
      chunkManifest: Record<string, unknown>;
      latestPointer: Record<string, unknown>;
      streamIds: string[];
      noActiveStream: string;
      documentProxy: Record<string, unknown>;
      resolved: unknown;
    }>(SportsdeskMcpCoreHelperTools.getR2ManifestContract({}));
    expect(data.chunkManifest).toEqual({
      version: 1,
      keyPattern: "manifests/<stream_id>/<slot>/<timestamp_ns>.yaml",
      contentType: "application/yaml",
      immutable: true,
      existsErrorCode: "ERR_R2_MANIFEST_EXISTS",
      fields: [
        "version",
        "stream_id",
        "slot",
        "timestamp_ns",
        "chunk_key",
        "sha256",
        "bytes",
        "wager_count",
      ],
    });
    expect(data.latestPointer).toEqual({
      version: 1,
      keyPattern: "manifests/<stream_id>/latest",
      fields: [
        "version",
        "stream_id",
        "generation_u32",
        "manifest_key",
        "manifest",
      ],
    });
    expect(data.streamIds).toEqual([...LIVE_STREAM_IDS]);
    expect(data.noActiveStream).toBe(NO_ACTIVE_STREAM);
    expect(data.documentProxy).toMatchObject({
      publicBaseUrl: DOCPROXY_PUBLIC_BASE_URL,
      pathPrefix: "/api/f402/",
      methods: ["GET"],
      readRoutes: [...DOCPROXY_F402_READ_ROUTES],
    });
    expect(data.resolved).toBeNull();
  });

  test("never publishes the loopback default base URL", () => {
    const text = JSON.stringify(
      SportsdeskMcpCoreHelperTools.getR2ManifestContract({}),
    );
    expect(text).not.toContain(DOCPROXY_DEFAULT_BASE_URL);
    expect(text).not.toContain(new URL(DOCPROXY_DEFAULT_BASE_URL).host);
    expect(text).not.toContain("localhost");
  });

  test("resolves concrete keys through the module key builders", () => {
    const [streamId] = LIVE_STREAM_IDS;
    const pointerOnly = structured<{ resolved: unknown }>(
      SportsdeskMcpCoreHelperTools.getR2ManifestContract({ streamId }),
    );
    expect(pointerOnly.resolved).toEqual({
      streamId,
      latestPointerKey: latestPointerKey(streamId),
      manifestKey: null,
    });
    const full = structured<{ resolved: unknown }>(
      SportsdeskMcpCoreHelperTools.getR2ManifestContract({
        streamId,
        slot: "slot-7",
        timestampNs: "1767225600000000000",
      }),
    );
    expect(full.resolved).toEqual({
      streamId,
      latestPointerKey: latestPointerKey(streamId),
      manifestKey: manifestKey(streamId, "slot-7", "1767225600000000000"),
    });
  });

  test("rejects incomplete or malformed key queries fail-closed", () => {
    const [streamId] = LIVE_STREAM_IDS;
    for (const input of [
      { slot: "slot-7" },
      { streamId, timestampNs: "1" },
      { streamId, slot: "../escape", timestampNs: "1" },
      { streamId, slot: "slot-7", timestampNs: "01" },
      { streamId, slot: "slot-7", timestampNs: "1.5" },
    ]) {
      expect(
        errorJson(SportsdeskMcpCoreHelperTools.getR2ManifestContract(input))
          .errorCode,
      ).toBe("invalid_manifest_query");
    }
  });

  test("is deterministic and leaks no secrets or paths", () => {
    const a = SportsdeskMcpCoreHelperTools.getR2ManifestContract({});
    expect(a).toEqual(SportsdeskMcpCoreHelperTools.getR2ManifestContract({}));
    expectNoSecretsOrPaths(a);
  });
});

describe("core helper tools over MCP", () => {
  test("each tool round-trips through the SDK client with output-schema validation", async () => {
    const client = await connectedClient();
    const ppm = (await client.callTool({
      name: "resolve_ppm_feed_endpoint",
      arguments: { staging: true },
    })) as CallToolResult;
    expect(structured<{ environment: string }>(ppm).environment).toBe(
      "staging",
    );
    const stamp = (await client.callTool({
      name: "inspect_f402_server_timestamp",
      arguments: { timestamp: "2026-01-15 12:00:00", vip: "1" },
    })) as CallToolResult;
    expect(structured<{ isoUtc: string; isVip: boolean }>(stamp)).toMatchObject(
      { isoUtc: "2026-01-15T17:00:00.000Z", isVip: true },
    );
    const contract = (await client.callTool({
      name: "get_r2_manifest_contract",
      arguments: { streamId: LIVE_STREAM_IDS[1] },
    })) as CallToolResult;
    expect(
      structured<{ resolved: { latestPointerKey: string } }>(contract).resolved
        .latestPointerKey,
    ).toBe(latestPointerKey(LIVE_STREAM_IDS[1]));
  });

  test("input schemas reject unknown stream ids and oversized fields", async () => {
    const client = await connectedClient();
    const badStream = (await client.callTool({
      name: "get_r2_manifest_contract",
      arguments: { streamId: "not-a-stream" },
    })) as CallToolResult;
    expect(badStream.isError).toBe(true);
    const longStamp = (await client.callTool({
      name: "inspect_f402_server_timestamp",
      arguments: { timestamp: "9".repeat(65) },
    })) as CallToolResult;
    expect(longStamp.isError).toBe(true);
  });
});

describe("discovery parity for core helper tools", () => {
  test("GET /.well-known/mcp.json advertises all 3 tools read-only and stays clean", async () => {
    const res = await SportsdeskMcpDiscovery.respond(
      new Request("http://localhost:4021/.well-known/mcp.json"),
    );
    expect(res.status).toBe(200);
    const manifest = (await res.json()) as Awaited<
      ReturnType<typeof SportsdeskMcpDiscovery.build>
    >;
    expect(manifest.readOnly).toBe(true);
    const names = manifest.tools.map((tool) => tool.name);
    for (const name of CORE_TOOLS) {
      expect(names).toContain(name);
      const tool = manifest.tools.find((entry) => entry.name === name)!;
      expect(tool.annotations).toEqual({
        title: tool.title,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(tool.outputSchema).toMatchObject({ type: "object" });
    }
    expect(manifest.capabilities.tools).toEqual({
      readOnly: true,
      mutating: [],
      count: names.length,
    });
  });

  test("manifest tool list matches tools/list exactly, including the 3 new tools", async () => {
    const client = await connectedClient();
    const listed = await client.listTools();
    const manifest = await SportsdeskMcpDiscovery.build();
    expect(manifest.tools.map((tool) => tool.name)).toEqual(
      listed.tools.map((tool) => tool.name),
    );
    for (const name of CORE_TOOLS) {
      expect(listed.tools.map((tool) => tool.name)).toContain(name);
    }
  });
});
