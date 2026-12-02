/**
 * @file lib/manager_tools_allowlist.ts
 * @description Tier A read-only request allow-list for the Manager Tools host
 * (`https://plive.sportswidgets.pro`). `assertManagerRequestAllowed` runs BEFORE every fetch on
 * the shared Manager Tools paths (`lib/manager_fetch.ts`, `lib/gslive_manager_endpoints.ts`,
 * `scripts/fetch-bet-tally.ts`, `scripts/fetch-live-data.ts`); anything not listed below throws
 * `EndpointNotAllowedError` and no request leaves the process.
 *
 * Allowed (every entry is a read the repo already makes; see MANAGER_TOOLS_ALLOWED_ROUTES):
 *   GET  /manager-tools/reports/                                  kind ∈ MANAGER_READ_REPORT_KINDS
 *   GET  /manager-tools/reports/periods/index.php                 period vocabulary
 *   GET  /manager-tools/partnerConfig/                            partner config (fetch-config)
 *   GET  /api/v3/manager-tools/common/                            common payload (fetch-common)
 *   GET  /manager-tools/translations/v2/getI18nResources/index.php i18n bundle (fetch-i18n)
 *   GET  /live/data                                               public catalog (fetch-live-data)
 *   POST /manager-tools/ajax.php                                  body.action === "getBetReport";
 *                                                                  a body dateFilterBy must be
 *                                                                  calcTime or logTime
 *   POST /api/v3/manager-tools/signin/                            body exactly {checkSession:true}
 *
 * Never: credential sign-in (`username`/`password` bodies), `logout`, `addBetLogEntries`,
 * `getBetLog`, `getEventLog`, settle/regrade/cancel/void or any other ajax action, anything
 * under `/api/Log/`, any other method, host, port, scheme, or path.
 *
 * Loopback hosts (127.0.0.1, ::1, localhost) are accepted only when `NODE_ENV === "test"`
 * (set by `bun test`) so local stand-in servers keep working in unit tests; they cannot reach
 * the book. The deny-list (log API, write actions, credential bodies) still applies there.
 */

import { isDateFilterBy } from "./plive_date_filter.ts";

export const MANAGER_TOOLS_ORIGIN = "https://plive.sportswidgets.pro" as const;

/** Read-only report kinds the desk queries (`MANAGER_ENDPOINT_KINDS` minus non-report probes). */
export const MANAGER_READ_REPORT_KINDS = [
  "users-report",
  "events-report",
  "summary-report",
  "open-bet-report",
  "bettor-report",
] as const;

/** The only `ajax.php` action this desk may send. */
export const MANAGER_ALLOWED_AJAX_ACTIONS = ["getBetReport"] as const;

/** Known write or unapproved actions; named so the error says why, not just "not allowed". */
export const MANAGER_DENIED_AJAX_ACTIONS = [
  "addBetLogEntries",
  "logout",
  "getBetLog",
  "getEventLog",
  "settleBet",
  "settle",
  "regrade",
  "regradeBet",
  "cancelBet",
  "cancel",
  "voidBet",
] as const;

export type ManagerRouteId =
  | "reports"
  | "report-periods"
  | "partner-config"
  | "common"
  | "i18n"
  | "live-data"
  | "getBetReport"
  | "checkSession";

export interface ManagerAllowedRoute {
  readonly id: ManagerRouteId;
  readonly method: "GET" | "POST";
  readonly pathname: string;
  readonly why: string;
}

export const MANAGER_TOOLS_ALLOWED_ROUTES: readonly ManagerAllowedRoute[] = [
  {
    id: "reports",
    method: "GET",
    pathname: "/manager-tools/reports/",
    why: "read-only report kinds (summary, users, events, open-bet, bettor) — probes and pulls",
  },
  {
    id: "report-periods",
    method: "GET",
    pathname: "/manager-tools/reports/periods/index.php",
    why: "period vocabulary (scripts/fetch-report-periods.ts, endpoint probes)",
  },
  {
    id: "partner-config",
    method: "GET",
    pathname: "/manager-tools/partnerConfig/",
    why: "partner config read (scripts/fetch-config.ts)",
  },
  {
    id: "common",
    method: "GET",
    pathname: "/api/v3/manager-tools/common/",
    why: "common payload read (scripts/fetch-common.ts)",
  },
  {
    id: "i18n",
    method: "GET",
    pathname: "/manager-tools/translations/v2/getI18nResources/index.php",
    why: "translation bundle read (scripts/fetch-i18n.ts)",
  },
  {
    id: "live-data",
    method: "GET",
    pathname: "/live/data",
    why: "public sport/league catalog (scripts/fetch-live-data.ts, endpoint probes)",
  },
  {
    id: "getBetReport",
    method: "POST",
    pathname: "/manager-tools/ajax.php",
    why: 'bet report read; body.action must be exactly "getBetReport"',
  },
  {
    id: "checkSession",
    method: "POST",
    pathname: "/api/v3/manager-tools/signin/",
    why: "session probe only: body must be exactly {checkSession:true} (fetch-bet-tally bootstrap); credential bodies are refused",
  },
];

export class EndpointNotAllowedError extends Error {
  override readonly name = "EndpointNotAllowedError";
  readonly method: string;
  readonly target: string;
  readonly reason: string;
  constructor(method: string, target: string, reason: string) {
    super(`Manager Tools request not allowed: ${method} ${target} — ${reason}`);
    this.method = method;
    this.target = target;
    this.reason = reason;
  }
}

export interface ManagerGuardedRequest {
  readonly method?: string | undefined;
  readonly url: string;
  /** The request body: the object about to be serialised, or the serialised string. */
  readonly body?: unknown;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const DENIED_ACTIONS: ReadonlySet<string> = new Set(
  MANAGER_DENIED_AJAX_ACTIONS.map((action) => action.toLowerCase()),
);
const WRITE_ACTION_PATTERN =
  /^(add|set|update|delete|remove|settle|regrade|cancel|void|grade|logout|create|save|post)/i;

function loopbackAllowed(read: (name: string) => string | undefined): boolean {
  return read("NODE_ENV") === "test";
}

function bodyRecord(body: unknown): Record<string, unknown> | null {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") {
    if (body.trim() === "") return null;
    try {
      const parsed: unknown = JSON.parse(body);
      return typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { __unparseable: true };
    } catch {
      return { __unparseable: true };
    }
  }
  if (typeof body === "object" && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return { __unparseable: true };
}

/** Checks that apply on every host, loopback included. */
function assertDenyList(
  method: string,
  url: URL,
  body: Record<string, unknown> | null,
): void {
  const target = `${url.origin}${url.pathname}`;
  const path = url.pathname.toLowerCase();
  if (path.includes("/api/log/") || path.endsWith("/api/log")) {
    throw new EndpointNotAllowedError(
      method,
      target,
      "the /api/Log/ surface is never called",
    );
  }
  const actions = [url.searchParams.get("action"), body?.["action"]].filter(
    (value): value is string => typeof value === "string",
  );
  for (const action of actions) {
    if (DENIED_ACTIONS.has(action.toLowerCase())) {
      throw new EndpointNotAllowedError(
        method,
        target,
        `action "${action}" is a write or unapproved read`,
      );
    }
  }
  if (body !== null && ("password" in body || "username" in body)) {
    throw new EndpointNotAllowedError(
      method,
      target,
      "credential sign-in bodies are never sent",
    );
  }
}

/**
 * Throws `EndpointNotAllowedError` unless the request is on the read-only allow-list.
 * Returns the matched route id. Call it before `fetch`, never after.
 */
export function assertManagerRequestAllowed(
  request: ManagerGuardedRequest,
  read: (name: string) => string | undefined = (name) => Bun.env[name],
): ManagerRouteId | "loopback-test" {
  const method = (request.method ?? "GET").toUpperCase();
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw new EndpointNotAllowedError(
      method,
      "<unparseable url>",
      "URL does not parse",
    );
  }
  const target = `${url.origin}${url.pathname}`;
  if (url.username !== "" || url.password !== "") {
    throw new EndpointNotAllowedError(
      method,
      target,
      "URLs carrying credentials are refused",
    );
  }
  if (method !== "GET" && method !== "POST") {
    throw new EndpointNotAllowedError(
      method,
      target,
      `method ${method} is never used`,
    );
  }
  const body = bodyRecord(request.body);
  if (method === "GET" && body !== null) {
    throw new EndpointNotAllowedError(
      method,
      target,
      "GET requests carry no body",
    );
  }
  assertDenyList(method, url, body);

  if (LOOPBACK_HOSTS.has(url.hostname)) {
    if (loopbackAllowed(read)) return "loopback-test";
    throw new EndpointNotAllowedError(
      method,
      target,
      "loopback hosts are accepted only under bun test",
    );
  }
  if (url.origin !== MANAGER_TOOLS_ORIGIN) {
    throw new EndpointNotAllowedError(
      method,
      target,
      `host ${url.host} is not the Manager Tools origin`,
    );
  }

  const route = MANAGER_TOOLS_ALLOWED_ROUTES.find(
    (candidate) => candidate.pathname === url.pathname,
  );
  if (route === undefined) {
    throw new EndpointNotAllowedError(
      method,
      target,
      "path is not on the read-only allow-list",
    );
  }
  if (route.method !== method) {
    throw new EndpointNotAllowedError(
      method,
      target,
      `only ${route.method} is allowed on this path`,
    );
  }
  if (method === "GET" && url.searchParams.has("action")) {
    throw new EndpointNotAllowedError(
      method,
      target,
      "GET routes take no action parameter",
    );
  }

  switch (route.id) {
    case "reports": {
      const kind = url.searchParams.get("kind");
      if (
        kind === null ||
        !(MANAGER_READ_REPORT_KINDS as readonly string[]).includes(kind)
      ) {
        throw new EndpointNotAllowedError(
          method,
          target,
          `report kind "${kind ?? ""}" is not allow-listed`,
        );
      }
      return route.id;
    }
    case "getBetReport": {
      const action = body?.["action"];
      if (
        typeof action !== "string" ||
        !(MANAGER_ALLOWED_AJAX_ACTIONS as readonly string[]).includes(action)
      ) {
        const shown = typeof action === "string" ? action : "<missing>";
        if (typeof action === "string" && WRITE_ACTION_PATTERN.test(action)) {
          throw new EndpointNotAllowedError(
            method,
            target,
            `ajax action "${shown}" looks like a write`,
          );
        }
        throw new EndpointNotAllowedError(
          method,
          target,
          `ajax action "${shown}" is not allow-listed`,
        );
      }
      if (
        body !== null &&
        "dateFilterBy" in body &&
        !isDateFilterBy(body["dateFilterBy"])
      ) {
        throw new EndpointNotAllowedError(
          method,
          target,
          `dateFilterBy ${JSON.stringify(body["dateFilterBy"]) ?? "<unset>"} is not calcTime or logTime`,
        );
      }
      return route.id;
    }
    case "checkSession": {
      const keys = body === null ? [] : Object.keys(body);
      if (keys.length !== 1 || body?.["checkSession"] !== true) {
        throw new EndpointNotAllowedError(
          method,
          target,
          "signin accepts only the {checkSession:true} probe",
        );
      }
      return route.id;
    }
    default:
      return route.id;
  }
}

/** Wrap a fetch implementation so every call is checked before it can hit the network. */
export function guardManagerFetch<
  F extends (url: string, init: RequestInit) => Promise<Response>,
>(fetchImpl: F): (url: string, init: RequestInit) => Promise<Response> {
  return async (url, init) => {
    assertManagerRequestAllowed({
      method: init.method,
      url,
      body: init.body ?? undefined,
    });
    return await fetchImpl(url, init);
  };
}
