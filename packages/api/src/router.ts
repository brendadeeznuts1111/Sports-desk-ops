/**
 * @file packages/api/src/router.ts
 * @description Injectable dashboard HTTP API router + in-memory `fetch()` dispatcher for zero-port testing & `Bun.serve({ routes })`.
 */

import {
  decodeSignedCursor,
  paginateArrayWithSignedCursor,
  parseCursorPageLimit,
  parseFiniteNumber,
  parseRepriceMode,
  parseRouterAuditMode,
  resolveCursorSecrets,
} from "@sportsdesk-ops/backend";
import {
  type DashboardWsTopic,
  type MarketFilter,
  type PeriodFilter,
  type RegimeFilter,
  type RouterAuditMode,
  type ShadowRepriceMode,
  type SportFilter,
  type SubSportFilter,
} from "@sportsdesk-ops/contracts";
import type {
  DashboardApiDeps,
  EncodedResponseSpec,
  RouteRequestWithParams,
} from "./types.ts";
import {
  createDashboardWebSocketHandler,
  publishDashboardTopicEvent,
  type WsLike,
} from "./ws.ts";

type HttpMethod =
  "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

type SimpleMethodHandlers = {
  readonly [M in HttpMethod]?: (req: Request) => Response | Promise<Response>;
};

/** Methods in the order an `Allow` header lists them. */
const ALLOW_ORDER: readonly HttpMethod[] = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
];

/**
 * The methods a route actually serves. `HEAD` is implicit wherever `GET` is: the dispatcher
 * answers it from the GET handler with the body stripped, so a probe gets real headers.
 */
function allowedMethods(
  handlers: SimpleMethodHandlers | IdParamMethodHandlers,
): readonly HttpMethod[] {
  const present = new Set<HttpMethod>(Object.keys(handlers) as HttpMethod[]);
  if (present.has("GET")) present.add("HEAD");
  return ALLOW_ORDER.filter((method) => present.has(method));
}

/** Machine formats `/api/config/tiers` can emit, all native to the runtime. */
const CONFIG_FORMATS = ["json", "yaml", "toml"] as const;
type ConfigFormat = (typeof CONFIG_FORMATS)[number];

/** `null` for anything not in the list; the route answers 400 and names the choices. */
function resolveConfigFormat(raw: string | null): ConfigFormat | null {
  const value = (raw ?? "json").trim().toLowerCase();
  return (CONFIG_FORMATS as readonly string[]).includes(value)
    ? (value as ConfigFormat)
    : null;
}

/** RFC 9110 §15.5.6: a 405 must say what the resource does allow. */
function methodNotAllowed(
  handlers: SimpleMethodHandlers | IdParamMethodHandlers,
): Response {
  return Response.json(
    { error: "Method Not Allowed" },
    {
      status: 405,
      headers: { Allow: allowedMethods(handlers).join(", ") },
    },
  );
}

/**
 * A HEAD response is the GET response without a body: status, `ETag`, `Content-Type` and
 * `Content-Length` all describe the representation a GET would return.
 */
function headOnly(response: Response): Response {
  if (response.status === 304) return response;
  // Release a stream we will not read.
  void response.body?.cancel();
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

type IdParamMethodHandlers = {
  readonly [M in HttpMethod]?: (
    req: RouteRequestWithParams<{ readonly id: string }>,
  ) => Response | Promise<Response>;
};

/**
 * A strong validator for the response bytes. Mirrors `etagForBytes` in `lib/http_compression.ts`
 * (this package has no dependency on the repo root), so both adapters behave the same for
 * `If-None-Match`.
 */
function etagForBytes(bytes: Uint8Array<ArrayBuffer>): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return `"${hasher.digest("hex").slice(0, 32)}"`;
}

/** RFC 9110 §13.1.2: a comma list, `*`, and the weak `W/` form compare weakly for a GET. */
function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (header === null || header === "") return false;
  for (const part of header.split(",")) {
    const candidate = part.trim();
    if (candidate === "*") return true;
    const normalized = candidate.startsWith("W/")
      ? candidate.slice(2).trim()
      : candidate;
    if (normalized === etag) return true;
  }
  return false;
}

function defaultEncodeResponse(
  req: Request,
  spec: EncodedResponseSpec,
): Response {
  const bytes = spec.produce();
  const body = new Uint8Array(bytes.byteLength);
  body.set(bytes);
  const etag = etagForBytes(body);
  const headers = new Headers({
    "Content-Type": spec.contentType,
    ...spec.headers,
  });
  headers.set("ETag", etag);
  if (!headers.has("Cache-Control")) {
    // Operator payloads must revalidate; a shared cache must not store them.
    headers.set("Cache-Control", "private, no-cache");
  }
  if (ifNoneMatchMatches(req.headers.get("if-none-match"), etag)) {
    headers.delete("Content-Type");
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { headers });
}

/**
 * Merge the wagers-tab policy stamp into a live-wagers payload.
 *
 * The stamp is read from `packages/ui/src/config/wagers.toml` at request time,
 * so `curl -s :4021/api/wagers | jq -r .policy_version` is a stable probe that
 * survives rebuilds (unlike a bundle content hash). A missing/invalid policy
 * file must not take the feed down: the payload is returned unstamped.
 */
async function withWagersTabPolicy(
  deps: DashboardApiDeps,
  payload: object,
): Promise<object> {
  const readPolicy = deps.getWagersTabPolicy;
  if (!readPolicy) return payload;
  try {
    const stamp = await readPolicy();
    return stamp ? { ...payload, ...stamp } : payload;
  } catch (err) {
    console.warn(
      "[api] wagers tab policy stamp unavailable:",
      err instanceof Error ? err.message : err,
    );
    return payload;
  }
}

/** A public R2 key that may carry image provenance: relative, no traversal, PNG/WebP. */
function isSafeImageProvenanceKey(key: string): boolean {
  return (
    key.length > 0 &&
    key.length <= 512 &&
    !key.startsWith("/") &&
    !key.includes("\\") &&
    !key.includes("..") &&
    !key.includes("://") &&
    /\.(png|webp)$/i.test(key)
  );
}

/**
 * Create the SportsDesk dashboard HTTP + WebSocket API surface.
 *
 * Exposes:
 * - `routes`: declarative route table ready to mount in `Bun.serve({ routes })`
 * - `fetch(req)`: zero-port in-memory request dispatcher for fast unit & contract tests
 * - `websocket` + `clients`: topic-based WebSocket handler
 */
export function createDashboardApi<TWs extends WsLike = WsLike>(
  deps: DashboardApiDeps,
  options: { readonly clients?: Set<TWs> | undefined } = {},
) {
  const clients = options.clients ?? new Set<TWs>();
  const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
  const cursorSecrets = resolveCursorSecrets(deps.cursorSecret);
  const cursorErrorResponse = (error: "INVALID_CURSOR" | "INVALID_LIMIT") =>
    Response.json(
      { ok: false, error },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  const { websocket, buildWsStatusPayload } =
    createDashboardWebSocketHandler(clients);
  const publishTopic = (topic: DashboardWsTopic, message: string): number =>
    publishDashboardTopicEvent(clients, topic, message);
  const emitAlertsUpdated = () => {
    publishTopic(
      "syndicate-alerts",
      JSON.stringify({
        type: "topic-event",
        topic: "syndicate-alerts",
        event: "alerts-updated",
        timestamp: new Date().toISOString(),
      }),
    );
  };

  const enforceAuth = async (req: Request): Promise<Response | null> => {
    if (!deps.enforceAuth) return null;
    return deps.enforceAuth(req);
  };

  const enforceAlertMutation = async (req: Request) => {
    const denied = await enforceAuth(req);
    if (denied) return denied;
    return deps.alerts.tickerShadow
      ? Response.json(
          { error: "ERR_SHADOW_READ_ONLY" },
          { status: 403, headers: NO_STORE_HEADERS },
        )
      : null;
  };

  const encodeResponse = (
    req: Request,
    spec: EncodedResponseSpec,
  ): Response | Promise<Response> => {
    if (deps.encodeResponse) {
      return deps.encodeResponse(req, spec);
    }
    return defaultEncodeResponse(req, spec);
  };

  const textEncoder = new TextEncoder();

  /**
   * JSON through the injected encoder, keyed by a hash of its own bytes.
   *
   * Using the payload hash as the cache version means every host gets the same behaviour: the
   * adapter may compress the body, the default implementation adds an `ETag`, and a matching
   * `If-None-Match` answers 304 with no body. Assembly happens per request either way.
   */
  const json = (
    req: Request,
    payload: unknown,
  ): Response | Promise<Response> => {
    const bytes = textEncoder.encode(JSON.stringify(payload));
    return encodeResponse(req, {
      version: `json|${etagForBytes(bytes).slice(1, -1)}`,
      contentType: "application/json; charset=utf-8",
      produce: () => bytes,
      // Assembled per request: keep the cache for the versioned artifacts instead.
      cache: false,
    });
  };

  /**
   * A non-JSON body through the same encoder: content-addressed validator, negotiated
   * compression, `Cache-Control: private, no-cache`.
   */
  const text = (
    req: Request,
    body: string,
    contentType: string,
  ): Response | Promise<Response> => {
    const bytes = textEncoder.encode(body);
    return encodeResponse(req, {
      version: `text|${etagForBytes(bytes).slice(1, -1)}`,
      contentType,
      produce: () => bytes,
      cache: false,
    });
  };

  const handleWagersRoute = async (
    req: Request,
    routeScope: "wagers" | "live-wagers",
  ): Promise<Response> => {
    const denied = await enforceAuth(req);
    if (denied) return denied;
    const url = new URL(req.url);
    const rawCursor = url.searchParams.get("cursor");
    const rawLimit = url.searchParams.get("limit");

    if (rawCursor === null && rawLimit === null) {
      return json(
        req,
        await withWagersTabPolicy(deps, await deps.getLiveWagersPayload()),
      );
    }

    const scope = ["wagers", routeScope] as const;
    if (parseCursorPageLimit(rawLimit, 50, 500) === null) {
      return cursorErrorResponse("INVALID_LIMIT");
    }
    if (
      rawCursor !== null &&
      decodeSignedCursor(rawCursor, scope, cursorSecrets) === null
    ) {
      return cursorErrorResponse("INVALID_CURSOR");
    }

    const basePayload = await withWagersTabPolicy(
      deps,
      await deps.getLiveWagersPayload(),
    );
    const payloadObj =
      typeof basePayload === "object" && basePayload !== null
        ? (basePayload as Record<string, unknown>)
        : {};
    const wagers = Array.isArray(payloadObj.wagers) ? payloadObj.wagers : [];
    const page = paginateArrayWithSignedCursor(wagers, {
      rawLimit,
      rawCursor,
      scope,
      secret: cursorSecrets,
      defaultLimit: 50,
      maxLimit: 500,
    });
    if (!page.ok) {
      return cursorErrorResponse(page.error);
    }
    return json(req, {
      ...payloadObj,
      wagers: page.items,
      pageInfo: page.pageInfo,
    });
  };

  const staticRoutes = {
    "/health": {
      GET: async (): Promise<Response> => {
        const payload = await deps.getHealthPayload();
        const telemetry = deps.getServerTelemetry?.();
        if (telemetry === undefined) return Response.json(payload);
        let wsBackpressureBytes = 0;
        for (const ws of clients) {
          wsBackpressureBytes += ws.getBufferedAmount?.() ?? 0;
        }
        const rec = payload as Record<string, unknown>;
        const existingServer =
          typeof rec.server === "object" && rec.server !== null
            ? (rec.server as Record<string, unknown>)
            : null;
        return Response.json({
          ...payload,
          ...(existingServer !== null
            ? {
                server: {
                  ...existingServer,
                  pendingRequests: telemetry.pendingRequests,
                  pendingWebSockets: telemetry.pendingWebSockets,
                  wsBackpressureBytes,
                },
              }
            : {}),
          pendingRequests: telemetry.pendingRequests,
          pendingWebSockets: telemetry.pendingWebSockets,
        });
      },
    },

    "/mcp": {
      GET: (req: Request) =>
        deps.handleMcp
          ? deps.handleMcp(req)
          : Response.json(
              { error: "MCP endpoint not configured" },
              { status: 404 },
            ),
      HEAD: (req: Request) =>
        deps.handleMcp
          ? deps.handleMcp(req)
          : new Response(null, { status: 404 }),
      POST: (req: Request) =>
        deps.handleMcp
          ? deps.handleMcp(req)
          : Response.json(
              { error: "MCP endpoint not configured" },
              { status: 404 },
            ),
      PUT: (req: Request) =>
        deps.handleMcp
          ? deps.handleMcp(req)
          : Response.json(
              { error: "MCP endpoint not configured" },
              { status: 404 },
            ),
      PATCH: (req: Request) =>
        deps.handleMcp
          ? deps.handleMcp(req)
          : Response.json(
              { error: "MCP endpoint not configured" },
              { status: 404 },
            ),
      DELETE: (req: Request) =>
        deps.handleMcp
          ? deps.handleMcp(req)
          : Response.json(
              { error: "MCP endpoint not configured" },
              { status: 404 },
            ),
      OPTIONS: (req: Request) =>
        deps.handleMcp
          ? deps.handleMcp(req)
          : new Response(null, { status: 204 }),
    },

    "/api/auth/login": {
      POST: (req: Request) => deps.auth.login(req),
    },
    "/api/auth/logout": {
      POST: (req: Request) => deps.auth.logout(req),
    },
    "/api/auth/me": {
      GET: (req: Request) => deps.auth.me(req),
    },

    "/api/dashboard": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;

        const rendered = await deps.loadDashboardMarkdown();
        if (rendered === null) {
          return Response.json(
            { error: "dashboard.md not found" },
            { status: 404 },
          );
        }

        const payload = {
          markdown: rendered.markdown,
          html: rendered.html,
          ...(rendered.renderDurationMs !== undefined
            ? { renderDurationMs: rendered.renderDurationMs }
            : {}),
          ...(rendered.markdownBytes !== undefined
            ? { markdownBytes: rendered.markdownBytes }
            : {}),
          ...(rendered.htmlBytes !== undefined
            ? { htmlBytes: rendered.htmlBytes }
            : {}),
          ...(rendered.nonAsciiChars !== undefined
            ? { nonAsciiChars: rendered.nonAsciiChars }
            : {}),
          updatedAt: new Date().toISOString(),
        };
        return encodeResponse(req, {
          version: `dev-dashboard-md|${rendered.stamp}`,
          contentType: "application/json; charset=utf-8",
          produce: () => textEncoder.encode(JSON.stringify(payload)),
          headers: { "Cache-Control": "no-cache" },
        });
      },
    },

    "/api/dns": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        return json(req, deps.dns.getTelemetryPayload());
      },
    },
    "/api/dns/telemetry": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        return json(req, deps.dns.getTelemetryPayload());
      },
    },
    "/api/dns/benchmark": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const host = url.searchParams.get("host") || "fantasy402.com";
        return Response.json(await deps.dns.benchmark(host));
      },
    },
    "/api/dns/reverse": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const ip = url.searchParams.get("ip") || "1.1.1.1";
        return Response.json(await deps.dns.classifyIp(ip));
      },
    },

    "/api/customers": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const report = await deps.customers.getCohortReport();
        return encodeResponse(req, {
          version: report.versionStamp,
          contentType: "application/json; charset=utf-8",
          produce: () => textEncoder.encode(JSON.stringify(report.payload)),
        });
      },
    },

    "/api/customer/profile": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const id = (url.searchParams.get("id") ?? "").trim();
        if (!id) {
          return Response.json(
            { success: false, error: "Missing required parameter 'id'" },
            { status: 400 },
          );
        }
        const profile = await deps.customers.getProfile(id);
        if (!profile) {
          return Response.json(
            { success: false, error: `Customer '${id}' not found` },
            { status: 404 },
          );
        }
        return Response.json(
          {
            success: true,
            profile,
            generatedAt: new Date().toISOString(),
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      },
    },

    "/api/customer/rating": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const id = (url.searchParams.get("id") ?? "").trim();
        if (!id) {
          return Response.json(
            { success: false, error: "Missing required parameter 'id'" },
            { status: 400 },
          );
        }
        const rating = await deps.customers.getRating(id);
        if (!rating) {
          return Response.json(
            { success: false, error: `Customer '${id}' not found` },
            { status: 404 },
          );
        }
        return Response.json(
          {
            success: true,
            rating,
            generatedAt: new Date().toISOString(),
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      },
    },

    "/api/terminal/exec": {
      POST: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        try {
          const body = (await req.json()) as {
            command?: string;
            cols?: number;
            rows?: number;
          };
          const command = body.command?.trim() ?? "help";
          const result = await deps.execTerminal(command, {
            cols: body.cols ?? 100,
            rows: body.rows ?? 30,
          });
          return Response.json(result);
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          );
        }
      },
    },

    "/api/rankings/all": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        try {
          const url = new URL(req.url);
          const parsedLimit = Number(url.searchParams.get("limit"));
          const limit =
            Number.isFinite(parsedLimit) && parsedLimit > 0
              ? Math.min(Math.trunc(parsedLimit), 25_000)
              : 100;
          const rawCursor = url.searchParams.get("cursor");
          const rawPageSize = url.searchParams.get("pageSize");

          if (rawCursor === null && rawPageSize === null) {
            const { generatedAtIso, payload } =
              await deps.rankings.getAll(limit);
            return await encodeResponse(req, {
              version: `dev-rankings|${generatedAtIso}|${limit}`,
              contentType: "application/json; charset=utf-8",
              produce: () => textEncoder.encode(JSON.stringify(payload)),
            });
          }

          const scope = ["rankings", "all"] as const;
          const pageSize = parseCursorPageLimit(rawPageSize, 50, 500);
          if (pageSize === null) {
            return cursorErrorResponse("INVALID_LIMIT");
          }
          let offset = 0;
          if (rawCursor !== null) {
            const decoded = decodeSignedCursor(rawCursor, scope, cursorSecrets);
            if (decoded === null) {
              return cursorErrorResponse("INVALID_CURSOR");
            }
            offset = decoded;
          }

          const fetchLimit = Math.min(
            25_000,
            Math.max(limit, offset + pageSize + 1),
          );
          const { generatedAtIso, payload } =
            await deps.rankings.getAll(fetchLimit);
          const payloadObj =
            typeof payload === "object" && payload !== null
              ? (payload as Record<string, unknown>)
              : {};
          const arrayKey = Array.isArray(payloadObj.topRankedPlayers)
            ? "topRankedPlayers"
            : Array.isArray(payloadObj.players)
              ? "players"
              : null;
          const sourceRows =
            arrayKey !== null && Array.isArray(payloadObj[arrayKey])
              ? (payloadObj[arrayKey] as unknown[])
              : [];
          const page = paginateArrayWithSignedCursor(sourceRows, {
            rawLimit: String(pageSize),
            rawCursor,
            scope,
            secret: cursorSecrets,
            defaultLimit: 50,
            maxLimit: 500,
          });
          if (!page.ok) {
            return cursorErrorResponse(page.error);
          }

          return await encodeResponse(req, {
            version: `dev-rankings|${generatedAtIso}|${fetchLimit}|${page.pageInfo.limit}|${page.offset}`,
            contentType: "application/json; charset=utf-8",
            produce: () =>
              textEncoder.encode(
                JSON.stringify({
                  ...payloadObj,
                  ...(arrayKey !== null ? { [arrayKey]: page.items } : {}),
                  pageInfo: page.pageInfo,
                }),
              ),
          });
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          );
        }
      },
    },

    "/api/agency/conduits": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        try {
          const conduits = await deps.rankings.getConduits();
          return Response.json({ conduits });
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          );
        }
      },
    },

    "/api/wagers": {
      GET: (req: Request): Promise<Response> =>
        handleWagersRoute(req, "wagers"),
    },
    "/api/live-wagers": {
      GET: (req: Request): Promise<Response> =>
        handleWagersRoute(req, "live-wagers"),
    },

    "/api/config/tiers": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const rawFormat = url.searchParams.get("format");
        const format = resolveConfigFormat(rawFormat);
        if (format === null) {
          return Response.json(
            {
              error: `Unsupported format "${rawFormat ?? ""}". Use ${CONFIG_FORMATS.join(", ")}.`,
              allowed: CONFIG_FORMATS,
            },
            { status: 400 },
          );
        }
        try {
          const config = await deps.getTiersConfig();
          if (format === "json") return await json(req, config);
          if (
            typeof config !== "object" ||
            config === null ||
            Array.isArray(config)
          ) {
            return Response.json(
              {
                error:
                  "Tiers config is not an object (table); it cannot be emitted as TOML/YAML.",
              },
              { status: 500 },
            );
          }
          const body =
            format === "yaml"
              ? Bun.YAML.stringify(config)
              : Bun.TOML.stringify(config);
          return await text(
            req,
            `${body}\n`,
            format === "yaml"
              ? "application/yaml; charset=utf-8"
              : "application/toml; charset=utf-8",
          );
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          );
        }
      },
    },

    "/api/alerts/sweep": {
      POST: async (req: Request): Promise<Response> => {
        const denied = await enforceAlertMutation(req);
        if (denied) return denied;
        const sweep = await deps.alerts.sweepOnce();
        emitAlertsUpdated();
        return Response.json({ ok: true, sweep });
      },
    },

    "/api/alerts": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const statusParam = (
          url.searchParams.get("status") ?? "all"
        ).toLowerCase();
        const rawCursor = url.searchParams.get("cursor");
        const rawLimit = url.searchParams.get("limit");

        if (rawCursor === null && rawLimit === null) {
          const alerts = deps.alerts.list(statusParam);
          return Response.json(
            {
              alerts,
              total: alerts.length,
              tickerShadow: deps.alerts.tickerShadow?.(),
              status: statusParam,
              timestamp: new Date().toISOString(),
            },
            { headers: NO_STORE_HEADERS },
          );
        }

        const safeStatusScope = encodeURIComponent(statusParam) || "empty";
        const scope = ["alerts", safeStatusScope] as const;
        if (parseCursorPageLimit(rawLimit, 50, 200) === null) {
          return cursorErrorResponse("INVALID_LIMIT");
        }
        if (
          rawCursor !== null &&
          decodeSignedCursor(rawCursor, scope, cursorSecrets) === null
        ) {
          return cursorErrorResponse("INVALID_CURSOR");
        }

        const alerts = deps.alerts.list(statusParam);
        const page = paginateArrayWithSignedCursor(alerts, {
          rawLimit,
          rawCursor,
          scope,
          secret: cursorSecrets,
          defaultLimit: 50,
          maxLimit: 200,
        });
        if (!page.ok) {
          return cursorErrorResponse(page.error);
        }
        return Response.json(
          {
            alerts: page.items,
            total: alerts.length,
            status: statusParam,
            pageInfo: page.pageInfo,
            timestamp: new Date().toISOString(),
          },
          { headers: NO_STORE_HEADERS },
        );
      },
    },

    "/api/shift/summary": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const operatorId = url.searchParams.get("operatorId") ?? "operator";
        return Response.json(deps.alerts.getShiftSummary(operatorId));
      },
    },

    "/api/taxonomy-catalog": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        return Response.json({
          schemaVersion: 1,
          catalog: deps.getTaxonomyCatalog(),
        });
      },
    },

    "/api/shadow-pricing": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        try {
          const url = new URL(req.url);
          const forceFixture =
            deps.forceShadowFixture === true ||
            url.searchParams.get("source") === "fixture";
          const sportParam = url.searchParams.get("sport");
          const subSportParam = url.searchParams.get("subSport");
          const periodParam = url.searchParams.get("period");
          const marketParam = url.searchParams.get("market");
          const regimeParam = url.searchParams.get("regime");
          const payload = await deps.runShadowPricing({
            dbPath: deps.shadowDbPath,
            forceFixture,
            ladderKey3: parseFiniteNumber(url.searchParams.get("ladder3")),
            ladderKey7: parseFiniteNumber(url.searchParams.get("ladder7")),
            ladderKey14_21: parseFiniteNumber(
              url.searchParams.get("ladderOther"),
            ),
            minVolume: parseFiniteNumber(url.searchParams.get("minVolume")),
            retailElasticity: parseFiniteNumber(
              url.searchParams.get("elasticity"),
            ),
            repriceMode: parseRepriceMode(url.searchParams.get("mode")),
            sport: (sportParam ?? undefined) as SportFilter | undefined,
            subSport: (subSportParam ?? undefined) as
              SubSportFilter | undefined,
            period: (periodParam ?? undefined) as PeriodFilter | undefined,
            market: (marketParam ?? undefined) as MarketFilter | undefined,
            regime: (regimeParam ?? undefined) as RegimeFilter | undefined,
            routerAuditMode: parseRouterAuditMode(
              url.searchParams.get("routerAudit"),
            ),
          });
          return Response.json(payload);
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          );
        }
      },
      POST: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        try {
          const body = (await req.json()) as {
            ladderKey3?: number;
            ladderKey7?: number;
            ladderKey14_21?: number;
            minVolume?: number;
            retailElasticity?: number;
            repriceMode?: ShadowRepriceMode;
            sport?: SportFilter;
            subSport?: SubSportFilter;
            period?: PeriodFilter;
            market?: MarketFilter;
            regime?: RegimeFilter;
            routerAuditMode?: RouterAuditMode;
            source?: string;
          };
          const forceFixture =
            deps.forceShadowFixture === true || body.source === "fixture";
          const payload = await deps.runShadowPricing({
            dbPath: deps.shadowDbPath,
            forceFixture,
            ladderKey3: body.ladderKey3,
            ladderKey7: body.ladderKey7,
            ladderKey14_21: body.ladderKey14_21,
            minVolume: body.minVolume,
            retailElasticity: body.retailElasticity,
            repriceMode: parseRepriceMode(body.repriceMode),
            sport: body.sport,
            subSport: body.subSport,
            period: body.period,
            market: body.market,
            regime: body.regime,
            routerAuditMode: parseRouterAuditMode(body.routerAuditMode),
          });
          return Response.json(payload);
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 400 },
          );
        }
      },
    },

    "/api/build-matrix": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        try {
          const refresh = new URL(req.url).searchParams.get("refresh") === "1";
          const probe = await deps.getBuildMatrix(refresh);
          return Response.json({
            schemaVersion: 1,
            targets: probe.targets,
            generatedAt: probe.generatedAt,
            ...(probe.staticDir !== undefined
              ? { staticDir: probe.staticDir }
              : {}),
          });
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          );
        }
      },
    },

    "/api/ws/status": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        return json(req, buildWsStatusPayload(deps.getServerTelemetry?.()));
      },
    },

    "/api/bet-ticker": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const writer = url.searchParams.get("writer") ?? undefined;
        const wagerType =
          url.searchParams.get("type") ??
          url.searchParams.get("wagerType") ??
          undefined;
        if (!deps.getBetTickerPayload) {
          const observedAt = new Date().toISOString();
          return Response.json({
            schemaVersion: 1,
            observedAt,
            autoExecute: false,
            provenance: {
              kind: "unavailable",
              label: "Bet-Ticker loader not configured",
              sourcePath: null,
              observedAt,
            },
            localFeed: {
              rawRowCount: 0,
              actionableTicketCount: 0,
              sentinelNoiseCount: 0,
              totalWageredCents: 0,
              totalVolumeCents: 0,
              totalToWinCents: 0,
              volumeDiffersCount: 0,
              vipCount: 0,
              liveCount: 0,
              flagCount: 0,
              byRule: {},
              byWriter: [],
              byWagerType: [],
              tickets: [],
            },
            bridge3aR2: {
              available: false,
              publicUrl: "",
              state: "error",
              lastModified: null,
              ageSeconds: null,
              generatedAt: null,
              deskDate: null,
              deskHour: null,
              watermark: null,
              rowCount: 0,
              ticketCount: 0,
              legCount: 0,
              alertTwinCount: 0,
              orphanCount: 0,
              byChannel: {},
              byWagerType: {},
            },
            pendingGames: {
              available: false,
              gameCount: 0,
              pendingCount: 0,
              totalWageredCents: 0,
              totalToWinCents: 0,
              capturedAt: null,
              dataSource: null,
              sourcePath: null,
            },
            captureHealth: {
              available: false,
              status: null,
              capturedAt: null,
              ageSeconds: null,
              rowCount: null,
              sourcePath: null,
            },
          });
        }
        return json(req, await deps.getBetTickerPayload({ writer, wagerType }));
      },
    },

    "/api/r2/pipeline": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const refresh = url.searchParams.get("refresh") === "1";
        if (!deps.getR2PipelinePayload) {
          const observedAt = new Date().toISOString();
          return Response.json({
            schemaVersion: 1,
            bucketPublicBase: "",
            observedAt,
            overallStatus: "degraded",
            freshCount: 0,
            totalCount: 0,
            staleKeys: [],
            dataStaleKeys: [],
            sinks: [],
            daemon4020: {
              online: false,
              url: "http://127.0.0.1:4020/health",
              status: null,
              latencyMs: null,
              checkedAt: observedAt,
              reason: "R2 pipeline probe not configured",
            },
          });
        }
        return json(req, await deps.getR2PipelinePayload({ refresh }));
      },
    },

    "/api/r2/pipeline/history": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const refresh = url.searchParams.get("refresh") === "1";
        const rawLimit = url.searchParams.get("limit");
        const parsedLimit = rawLimit === null ? Number.NaN : Number(rawLimit);
        const limit = Number.isFinite(parsedLimit)
          ? Math.min(200, Math.max(1, Math.floor(parsedLimit)))
          : undefined;
        if (!deps.getR2PipelineHistoryPayload) {
          return Response.json({
            schemaVersion: 1,
            observedAt: new Date().toISOString(),
            source: "process-memory",
            sampledSince: null,
            minSampleIntervalSeconds: 0,
            sinks: [],
          });
        }
        return json(
          req,
          await deps.getR2PipelineHistoryPayload({
            refresh,
            ...(limit === undefined ? {} : { limit }),
          }),
        );
      },
    },

    "/api/r2/image-provenance": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const url = new URL(req.url);
        const key = (url.searchParams.get("key") ?? "").trim();
        if (!isSafeImageProvenanceKey(key)) {
          return Response.json(
            {
              error:
                "key must be a relative R2 PNG/WebP key (no scheme, no '..', .png/.webp suffix)",
            },
            { status: 400 },
          );
        }
        if (!deps.getR2ImageProvenancePayload) {
          return Response.json({
            schemaVersion: 1,
            key,
            publicUrl: "",
            fetchedBytes: 0,
            report: {
              available: false,
              format: null,
              width: null,
              height: null,
              byteLength: 0,
              channels: [],
              fields: { streamId: null, genU32: null, merkleRoot: null },
              raw: {},
              issues: ["provenance_probe_not_configured"],
            },
          });
        }
        try {
          return Response.json(await deps.getR2ImageProvenancePayload({ key }));
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 502 },
          );
        }
      },
    },

    "/api/daemon/status": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        if (!deps.getDaemonStatusPayload) {
          return Response.json({
            online: false,
            url: "http://127.0.0.1:4020/health",
            status: null,
            latencyMs: null,
            checkedAt: new Date().toISOString(),
            reason: "Daemon probe not configured",
          });
        }
        return json(req, await deps.getDaemonStatusPayload());
      },
    },

    "/api/automations": {
      GET: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        if (!deps.getAutomationsPayload) {
          return Response.json({
            observedAt: new Date().toISOString(),
            bridgeRollupUpdatedAt: null,
            bridgeJobs: [],
            schedules: [],
            ticketVerification: null,
          });
        }
        return Response.json(await deps.getAutomationsPayload());
      },
    },

    "/api/gslive/verify-tickets": {
      POST: async (req: Request): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        if (!deps.runGsliveTicketVerify) {
          return Response.json(
            { ok: false, error: "GSLive ticket verification not configured" },
            { status: 503 },
          );
        }
        let dryRun = true;
        try {
          const body = (await req.json()) as { dryRun?: unknown };
          if (typeof body.dryRun === "boolean") {
            dryRun = body.dryRun;
          }
        } catch {
          // ignore: empty JSON body is permitted on dryRun toggle (signal-honesty: intentional-empty-json-body-allowed)
        }
        const summary = await deps.runGsliveTicketVerify({ dryRun });
        publishTopic(
          "dashboard",
          JSON.stringify({
            type: "topic-event",
            topic: "dashboard",
            event: "automations-updated",
            timestamp: new Date().toISOString(),
          }),
        );
        return Response.json({ ok: true, summary });
      },
    },
  } satisfies Record<string, SimpleMethodHandlers>;

  const apiFallbackResponse = () =>
    Response.json({ error: "Dashboard API route not found" }, { status: 404 });

  const paramRoutes = {
    "/api/alerts/:id/ack": {
      POST: async (
        req: RouteRequestWithParams<{ readonly id: string }>,
      ): Promise<Response> => {
        const denied = await enforceAlertMutation(req);
        if (denied) return denied;
        const deliveryId = req.params.id;
        let body: { operatorId?: string; notes?: string } = {};
        try {
          body = (await req.json()) as {
            operatorId?: string;
            notes?: string;
          };
        } catch {
          // ignore: empty JSON body is permitted on dryRun toggle (signal-honesty: intentional-empty-json-body-allowed)
        }
        const ok = await deps.alerts.ack({
          deliveryId,
          operatorId: body.operatorId ?? "operator",
          notes: body.notes,
        });
        if (ok) {
          emitAlertsUpdated();
        }
        return Response.json({ ok, deliveryId });
      },
    },

    "/api/alerts/:id/retry": {
      POST: async (
        req: RouteRequestWithParams<{ readonly id: string }>,
      ): Promise<Response> => {
        const denied = await enforceAlertMutation(req);
        if (denied) return denied;
        const deliveryId = req.params.id;
        let body: { operatorId?: string } = {};
        try {
          body = (await req.json()) as { operatorId?: string };
        } catch {
          // ignore: empty JSON body is permitted on dryRun toggle (signal-honesty: intentional-empty-json-body-allowed)
        }
        const newDeliveryId = await deps.alerts.retry({
          deliveryId,
          operatorId: body.operatorId ?? "operator",
        });
        if (!newDeliveryId) {
          return Response.json(
            { error: "Alert not found in dead-letter state" },
            { status: 404 },
          );
        }
        emitAlertsUpdated();
        return Response.json({
          ok: true,
          originalDeliveryId: deliveryId,
          newDeliveryId,
        });
      },
    },

    "/api/agent/:id": {
      GET: async (
        req: RouteRequestWithParams<{ readonly id: string }>,
      ): Promise<Response> => {
        const denied = await enforceAuth(req);
        if (denied) return denied;
        const agentId = decodeURIComponent(req.params.id);
        if (!deps.getAgentDetailPayload) {
          return Response.json({
            schemaVersion: 1,
            agentId: agentId.trim().toUpperCase(),
            found: false,
            masterAgent: null,
            level: null,
            agentType: null,
            childAgents: [],
            conduit30d: null,
            customers: [],
            recentWagers: [],
            observedAt: new Date().toISOString(),
            autoExecute: false,
          });
        }
        return json(req, await deps.getAgentDetailPayload(agentId));
      },
    },

    "/api/agents/:id": {
      GET: async (
        req: RouteRequestWithParams<{ readonly id: string }>,
      ): Promise<Response> => {
        const agentId = decodeURIComponent(req.params.id);
        // `/api/agents/search` is a distinct daemon route (not an agent ID lookup).
        if (agentId.trim().toLowerCase() === "search") {
          return apiFallbackResponse();
        }
        const denied = await enforceAuth(req);
        if (denied) return denied;
        if (!deps.getAgentDetailPayload) {
          return Response.json({
            schemaVersion: 1,
            agentId: agentId.trim().toUpperCase(),
            found: false,
            masterAgent: null,
            level: null,
            agentType: null,
            childAgents: [],
            conduit30d: null,
            customers: [],
            recentWagers: [],
            observedAt: new Date().toISOString(),
            autoExecute: false,
          });
        }
        return json(req, await deps.getAgentDetailPayload(agentId));
      },
    },
  } satisfies Record<string, IdParamMethodHandlers>;

  const routes = {
    ...staticRoutes,
    ...paramRoutes,
    "/incident/*": (req: Request) => fetch(req),
    "/heatmap/*": (req: Request) => fetch(req),
    // A method a `Bun.serve` route does not declare (a POST to a GET route) still has to reach
    // the dispatcher: otherwise the wildcard answers 404 and the 405/`Allow` contract is lost.
    "/api/*": (req: Request) => fetch(req),
  };

  /** Dispatch a dashboard API/health `Request` completely in-memory with zero port bind. */
  const fetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const method = req.method.toUpperCase() as HttpMethod;

    if (/^\/(?:api\/)?(?:incident|heatmap)\//.test(url.pathname)) {
      const denied = await enforceAuth(req);
      if (denied) return denied;
      const response = deps.incidentArtifact
        ? await deps.incidentArtifact(req)
        : new Response(null, { status: 404 });
      return method === "HEAD" ? headOnly(response) : response;
    }

    const exact = (staticRoutes as Record<string, SimpleMethodHandlers>)[
      url.pathname
    ];
    if (exact !== undefined) {
      const handler =
        exact[method] ?? (method === "HEAD" ? exact.GET : undefined);
      if (!handler) return methodNotAllowed(exact);
      const response = await handler(req);
      return method === "HEAD" ? headOnly(response) : response;
    }

    const alertActionMatch = /^\/api\/alerts\/([^/]+)\/(ack|retry)$/.exec(
      url.pathname,
    );
    if (alertActionMatch?.[1] && alertActionMatch[2]) {
      const routeKey =
        alertActionMatch[2] === "ack"
          ? "/api/alerts/:id/ack"
          : "/api/alerts/:id/retry";
      const handlers = paramRoutes[routeKey] as IdParamMethodHandlers;
      const handler =
        handlers[method] ?? (method === "HEAD" ? handlers.GET : undefined);
      if (!handler) return methodNotAllowed(handlers);
      const id = decodeURIComponent(alertActionMatch[1]);
      const reqWithParams = Object.assign(req, {
        params: { id },
      }) as RouteRequestWithParams<{ readonly id: string }>;
      const response = await handler(reqWithParams);
      return method === "HEAD" ? headOnly(response) : response;
    }

    const agentDetailMatch = /^\/api\/agents?\/([^/]+)$/.exec(url.pathname);
    if (agentDetailMatch?.[1]) {
      const id = decodeURIComponent(agentDetailMatch[1]);
      const isPluralSearch =
        url.pathname.startsWith("/api/agents/") &&
        id.trim().toLowerCase() === "search";
      if (!isPluralSearch) {
        const routeKey = url.pathname.startsWith("/api/agents/")
          ? "/api/agents/:id"
          : "/api/agent/:id";
        const handlers = paramRoutes[routeKey] as IdParamMethodHandlers;
        const handler =
          handlers[method] ?? (method === "HEAD" ? handlers.GET : undefined);
        if (!handler) return methodNotAllowed(handlers);
        const reqWithParams = Object.assign(req, {
          params: { id },
        }) as RouteRequestWithParams<{ readonly id: string }>;
        const response = await handler(reqWithParams);
        return method === "HEAD" ? headOnly(response) : response;
      }
    }

    if (url.pathname.startsWith("/api/")) {
      const response = apiFallbackResponse();
      return method === "HEAD" ? headOnly(response) : response;
    }

    const notFound = new Response("Not Found", { status: 404 });
    return method === "HEAD" ? headOnly(notFound) : notFound;
  };

  return {
    routes,
    fetch,
    websocket,
    clients,
    publishTopic,
  };
}
