/**
 * Cloudflare Worker entrypoint for `ticks.bookdeskops.com` (`ppm-live-ticks`).
 *
 * Routes:
 *  - `GET  /health`                          — safe non-PII collector status (unauthenticated)
 *  - `GET  /ticks?eids=1,2&from=...&to=...`  — query Partner 118 live ticks (bearer-authenticated)
 *  - `GET  /lines?eids=1,2&closingOnly=1`    — query standard/closing market lines (bearer)
 *  - `GET  /leagues?ids=...`                 — query hydrated leagues (bearer)
 *  - `GET  /sports?ids=...`                  — query hydrated sports catalog (bearer)
 *  - `GET  /markets?standardOnly=1&codec=...` — query 9-codec wagerTypes catalog (bearer)
 *  - `GET  /events?sportId=...&inPlayOnly=1` — query event/team tuples (bearer)
 *  - `POST /evaluate`                        — evaluate a bet timing window against ticks (bearer)
 *  - `POST /flush`                           — trigger immediate R2 ETag CAS flush (bearer)
 *  - `POST /start`                           — start/ensure collector & alarm watchdog (bearer)
 *  - `POST /stop`                            — stop collector & clear alarm watchdog (bearer)
 *  - `POST /_internal/sqlite-inspect`        — read-only SQLite schema/stat1/EXPLAIN via DO
 *                                              (service-binding `internal` host, else bearer)
 *  - `scheduled()`                           — cron watchdog keeping singleton DO alive
 *
 * @file workers/ppm-live-ticks/src/index.ts
 */

import { timingSafeBearerMatch } from "./clocks.ts";
import {
  PpmLiveTicksCollectorDO,
  type BetAnomalyEvaluationInput,
} from "./collector_do.ts";
import type { PpmFeedFlavor } from "./spandora_wire.ts";
import type { SqliteInspectRequest } from "./sqlite_inspect.ts";

export { PpmLiveTicksCollectorDO };

function parseFlavor(raw: string | null): PpmFeedFlavor {
  return raw?.trim().toLowerCase() === "prematch" ? "prematch" : "live";
}

function collectorNameForFlavor(flavor: PpmFeedFlavor): string {
  return flavor === "prematch" ? "partner-118-prematch" : "partner-118-live";
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

type ParseResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false };

const CANONICAL_POS_INT_RE = /^[1-9]\d*$/;

function parseOptionalIdListParam(
  raw: string | null,
  maxIds = 100,
): ParseResult<number[]> {
  if (raw === null || raw.trim() === "") {
    return { ok: true, value: [] };
  }
  const out: number[] = [];
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (token === "") continue;
    if (!CANONICAL_POS_INT_RE.test(token)) {
      return { ok: false };
    }
    const n = Number(token);
    if (!Number.isSafeInteger(n) || n <= 0) {
      return { ok: false };
    }
    out.push(n);
    if (out.length >= maxIds) break;
  }
  return out.length > 0 ? { ok: true, value: out } : { ok: false };
}

function parseOptionalFiniteNumber(
  raw: string | null,
  fallback: number,
): ParseResult<number> {
  if (raw === null || raw.trim() === "") {
    return { ok: true, value: fallback };
  }
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) {
    return { ok: false };
  }
  return { ok: true, value: n };
}

function parseOptionalPositiveInt(
  raw: string | null,
): ParseResult<number | null> {
  if (raw === null || raw.trim() === "") {
    return { ok: true, value: null };
  }
  const token = raw.trim();
  if (!CANONICAL_POS_INT_RE.test(token)) {
    return { ok: false };
  }
  const n = Number(token);
  if (!Number.isSafeInteger(n) || n <= 0) {
    return { ok: false };
  }
  return { ok: true, value: n };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const flavor = parseFlavor(url.searchParams.get("flavor"));
    const stub = env.PPM_TICKS_COLLECTOR.getByName(
      collectorNameForFlavor(flavor),
    );

    if (request.method === "GET" && url.pathname === "/health") {
      const status = await stub.getStatus();
      return jsonResponse({ ok: true, status });
    }

    if (url.pathname === "/_internal/sqlite-inspect") {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "POST" },
        });
      }
      // Service-binding calls from bookdeskops-mcp arrive with hostname
      // "internal"; public ticks.bookdeskops.com calls require
      // TICKS_API_TOKEN (existing SHA-256 constant-time helper, as below).
      const isInternalBinding = url.hostname === "internal";
      if (
        !isInternalBinding &&
        !(await timingSafeBearerMatch(
          request.headers.get("authorization"),
          env.TICKS_API_TOKEN,
        ))
      ) {
        return new Response("Unauthorized", { status: 401 });
      }

      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "invalid JSON body" }, 400);
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return jsonResponse(
          { ok: false, error: "request body must be an object" },
          400,
        );
      }
      const body = rawBody as SqliteInspectRequest;
      if (
        body.flavor !== undefined &&
        body.flavor !== "live" &&
        body.flavor !== "prematch"
      ) {
        return jsonResponse({ ok: false, error: "invalid flavor" }, 400);
      }
      const inspectStub = env.PPM_TICKS_COLLECTOR.getByName(
        collectorNameForFlavor(body.flavor ?? "live"),
      );
      return inspectStub.fetch("http://do/_internal/sqlite-inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    // All operational & query routes fail closed unless TICKS_API_TOKEN matches in constant time.
    const authorized = await timingSafeBearerMatch(
      request.headers.get("authorization"),
      env.TICKS_API_TOKEN,
    );
    if (!authorized) {
      console.error(
        JSON.stringify({
          service: "ppm-live-ticks",
          message: "unauthorized request",
          method: request.method,
          path: url.pathname,
        }),
      );
      return jsonResponse({ ok: false, error: "unauthorized" }, 401);
    }

    if (request.method === "GET" && url.pathname === "/ticks") {
      const parsedEids = parseOptionalIdListParam(url.searchParams.get("eids"));
      if (!parsedEids.ok || parsedEids.value.length === 0) {
        return jsonResponse(
          { ok: false, error: "missing valid eids query param" },
          400,
        );
      }
      const fromRes = parseOptionalFiniteNumber(
        url.searchParams.get("from"),
        0,
      );
      const toRes = parseOptionalFiniteNumber(
        url.searchParams.get("to"),
        Number.MAX_SAFE_INTEGER,
      );
      const limitRes = parseOptionalPositiveInt(url.searchParams.get("limit"));
      if (!fromRes.ok || !toRes.ok || !limitRes.ok) {
        return jsonResponse(
          { ok: false, error: "invalid numeric query parameter" },
          400,
        );
      }
      const ticks = await stub.queryTicks(
        parsedEids.value,
        fromRes.value,
        toRes.value,
        limitRes.value ?? 2000,
      );
      return jsonResponse({
        ok: true,
        taxonomy: {
          office: env.OFFICE,
          supplier: env.SUPPLIER,
          partnerId: Number(env.PARTNER_ID),
          endpoint: env.ENDPOINT,
          provenance: env.PROVENANCE,
        },
        count: ticks.length,
        ticks,
      });
    }

    if (request.method === "GET" && url.pathname === "/lines") {
      const parsedEids = parseOptionalIdListParam(url.searchParams.get("eids"));
      if (!parsedEids.ok || parsedEids.value.length === 0) {
        return jsonResponse(
          { ok: false, error: "missing valid eids query param" },
          400,
        );
      }
      const fromRes = parseOptionalFiniteNumber(
        url.searchParams.get("from"),
        0,
      );
      const toRes = parseOptionalFiniteNumber(
        url.searchParams.get("to"),
        Number.MAX_SAFE_INTEGER,
      );
      const limitRes = parseOptionalPositiveInt(url.searchParams.get("limit"));
      if (!fromRes.ok || !toRes.ok || !limitRes.ok) {
        return jsonResponse(
          { ok: false, error: "invalid numeric query parameter" },
          400,
        );
      }
      const closingOnly =
        url.searchParams.get("closingOnly") === "1" ||
        url.searchParams.get("closingOnly")?.toLowerCase() === "true";
      const lines = await stub.queryLines(parsedEids.value, {
        fromMs: fromRes.value,
        toMs: toRes.value,
        closingOnly,
        marketKind: url.searchParams.get("market"),
        periodKind: url.searchParams.get("period"),
        limit: limitRes.value ?? 2000,
      });
      return jsonResponse({
        ok: true,
        flavor,
        lineSet: env.PPM_LINE_SET,
        taxonomy: {
          office: env.OFFICE,
          supplier: env.SUPPLIER,
          partnerId: Number(env.PARTNER_ID),
          endpoint: env.ENDPOINT,
          provenance: env.PROVENANCE,
        },
        count: lines.length,
        lines,
      });
    }

    if (request.method === "POST" && url.pathname === "/evaluate") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "invalid JSON body" }, 400);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonResponse(
          { ok: false, error: "request body must be an object" },
          400,
        );
      }
      const raw = body as Record<string, unknown>;
      const eventId = Number(raw.eventId);
      const placedMs = Number(raw.placedMs);
      const acceptedMs = Number(raw.acceptedMs ?? raw.placedMs);
      if (
        !Number.isSafeInteger(eventId) ||
        eventId <= 0 ||
        !Number.isFinite(placedMs) ||
        !Number.isFinite(acceptedMs)
      ) {
        return jsonResponse(
          { ok: false, error: "eventId and placedMs are required" },
          400,
        );
      }
      const snipeThresholdMs =
        typeof raw.snipeThresholdMs === "number" &&
        Number.isFinite(raw.snipeThresholdMs) &&
        raw.snipeThresholdMs >= 0
          ? raw.snipeThresholdMs
          : undefined;
      const stallWindowMs =
        typeof raw.stallWindowMs === "number" &&
        Number.isFinite(raw.stallWindowMs) &&
        raw.stallWindowMs >= 0
          ? raw.stallWindowMs
          : undefined;
      const evalInput: BetAnomalyEvaluationInput = {
        eventId,
        placedMs,
        acceptedMs,
        ...(snipeThresholdMs !== undefined ? { snipeThresholdMs } : {}),
        ...(stallWindowMs !== undefined ? { stallWindowMs } : {}),
      };
      const evaluation = await stub.evaluateBet(evalInput);
      return jsonResponse({ ok: true, evaluation });
    }

    if (request.method === "GET" && url.pathname === "/leagues") {
      const parsedIds = parseOptionalIdListParam(url.searchParams.get("ids"));
      const limitRes = parseOptionalPositiveInt(url.searchParams.get("limit"));
      if (!parsedIds.ok || !limitRes.ok) {
        return jsonResponse(
          { ok: false, error: "invalid ids or limit query param" },
          400,
        );
      }
      const leagues = await stub.queryLeagues(
        parsedIds.value.length > 0 ? parsedIds.value : undefined,
        limitRes.value ?? 200,
      );
      return jsonResponse({ ok: true, flavor, count: leagues.length, leagues });
    }

    if (request.method === "GET" && url.pathname === "/sports") {
      const parsedIds = parseOptionalIdListParam(url.searchParams.get("ids"));
      const limitRes = parseOptionalPositiveInt(url.searchParams.get("limit"));
      if (!parsedIds.ok || !limitRes.ok) {
        return jsonResponse(
          { ok: false, error: "invalid ids or limit query param" },
          400,
        );
      }
      const sports = await stub.querySports(
        parsedIds.value.length > 0 ? parsedIds.value : undefined,
        limitRes.value ?? 300,
      );
      return jsonResponse({ ok: true, flavor, count: sports.length, sports });
    }

    if (request.method === "GET" && url.pathname === "/markets") {
      const parsedIds = parseOptionalIdListParam(url.searchParams.get("ids"));
      const limitRes = parseOptionalPositiveInt(url.searchParams.get("limit"));
      if (!parsedIds.ok || !limitRes.ok) {
        return jsonResponse(
          { ok: false, error: "invalid ids or limit query param" },
          400,
        );
      }
      const standardOnly =
        url.searchParams.get("standardOnly") === "1" ||
        url.searchParams.get("standardOnly")?.toLowerCase() === "true";
      const codec = url.searchParams.get("codec");
      const markets = await stub.queryMarkets({
        ...(parsedIds.value.length > 0 ? { marketIds: parsedIds.value } : {}),
        standardOnly,
        codec,
        limit: limitRes.value ?? 3000,
      });
      return jsonResponse({ ok: true, flavor, count: markets.length, markets });
    }

    if (request.method === "GET" && url.pathname === "/events") {
      const parsedEids = parseOptionalIdListParam(url.searchParams.get("eids"));
      const sportIdRes = parseOptionalPositiveInt(
        url.searchParams.get("sportId"),
      );
      const limitRes = parseOptionalPositiveInt(url.searchParams.get("limit"));
      if (!parsedEids.ok || !sportIdRes.ok || !limitRes.ok) {
        return jsonResponse(
          { ok: false, error: "invalid eids, sportId, or limit query param" },
          400,
        );
      }
      const inPlayOnly =
        url.searchParams.get("inPlayOnly") === "1" ||
        url.searchParams.get("inPlayOnly")?.toLowerCase() === "true";
      const events = await stub.queryEvents({
        ...(parsedEids.value.length > 0 ? { eventIds: parsedEids.value } : {}),
        sportId: sportIdRes.value,
        inPlayOnly,
        limit: limitRes.value ?? 500,
      });
      return jsonResponse({ ok: true, flavor, count: events.length, events });
    }

    if (request.method === "POST" && url.pathname === "/flush") {
      const result = await stub.flushNow();
      const status = await stub.getStatus();
      return jsonResponse({
        ok: true,
        result,
        catalogFlush: status.lastCatalogFlush,
        catalogError: status.lastCatalogError,
      });
    }

    if (request.method === "POST" && url.pathname === "/start") {
      const status = await stub.ensureRunning(flavor);
      return jsonResponse({ ok: true, status });
    }

    if (request.method === "POST" && url.pathname === "/stop") {
      const status = await stub.stopCollector();
      return jsonResponse({ ok: true, status });
    }

    if (request.method === "POST" && url.pathname === "/reset") {
      try {
        await stub.resetIsolate();
      } catch {
        // ignore: ctx.abort() terminates the old DO isolate immediately so the next call loads new code
      }
      return jsonResponse({ ok: true, reset: true });
    }

    return jsonResponse({ ok: false, error: "not_found" }, 404);
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const flavors: readonly PpmFeedFlavor[] = ["live", "prematch"];
    ctx.waitUntil(
      Promise.allSettled(
        flavors.map(async (flavor) => {
          const stub = env.PPM_TICKS_COLLECTOR.getByName(
            collectorNameForFlavor(flavor),
          );
          await stub.noteCronRun();
          const status = await stub.ensureRunning(flavor);
          console.log(
            JSON.stringify({
              service: "ppm-live-ticks",
              flavor,
              message: "cron watchdog ensured collector running",
              connected: status.connected,
              subscribedEvents: status.subscribedEvents,
              ticksUnflushed: status.ticksUnflushed,
            }),
          );
          // Daily-gated ANALYZE (persisted last_analyzed_at in the DO); the
          // 5-minute cron calls it, the DO no-ops unless 24h have elapsed.
          const result = await stub.analyzeIfStale();
          if (result.analyzed || result.error) {
            console.log(
              JSON.stringify({
                service: "ppm-live-ticks",
                flavor,
                message: "cron watchdog ANALYZE check",
                analyzed: result.analyzed,
                stat1Rows: result.stat1Rows,
                error: result.error,
              }),
            );
          }
        }),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
