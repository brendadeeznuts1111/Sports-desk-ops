/**
 * @file lib/fourcasters_rest_client.ts
 * @description Read-only REST bootstrap client for 4casters Markets API (https://api.4casters.io).
 *
 * Strict endpoint whitelist — read-only market discovery only, never places/edits/cancels orders:
 * - GET /exchange/getLeagues
 * - GET /exchange/v2/getGames
 * - GET /exchange/v2/getOrderbook
 *
 * Failure is structured data ({ ok: false, reason, status?, traceId }), never a silent fallback
 * or fabricated market. Credentials come from env (FOURCASTERS_API_KEY / FOURCASTERS_TOKEN) or
 * explicit config, and are never logged or embedded in URLs.
 */

import { z } from "zod";
import {
  FOURCASTERS_REST_BASE_URL,
  FourcastersGameSchema,
  FourcastersProtocol,
  type FourcastersGame,
} from "./fourcasters_protocol.ts";

export const FOURCASTERS_REST_TIMEOUT_MS = 10_000;

const LeaguesEnvelopeSchema = z.object({
  data: z.object({
    availableLeagues: z.array(z.string()),
  }),
});

const GamesEnvelopeSchema = z.object({
  data: z.object({
    games: z.array(FourcastersGameSchema),
  }),
});

const OrderbookEnvelopeSchema = z.object({
  data: z.object({
    games: z.array(FourcastersGameSchema),
  }),
});

export interface FourcastersRestLogEntry {
  readonly ts: string;
  readonly level: "info" | "warn" | "error";
  readonly component: "fourcasters-rest";
  readonly traceId: string;
  readonly event: string;
  readonly endpoint?: string | undefined;
  readonly status?: number | undefined;
  readonly detail?: string | undefined;
}

export type FourcastersRestLogSink = (entry: FourcastersRestLogEntry) => void;

export interface FourcastersRestClientOptions {
  readonly baseUrl?: string;
  readonly token?: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly traceId?: string;
  readonly logSink?: FourcastersRestLogSink;
}

export type FourcastersRestResult<T> =
  | {
      readonly ok: true;
      readonly data: T;
      readonly traceId: string;
      readonly status: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly traceId: string;
      readonly status?: number;
    };

export class FourcastersRestClient {
  private readonly baseUrl: string;
  private readonly token: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly logSink: FourcastersRestLogSink;
  readonly traceId: string;

  constructor(options: FourcastersRestClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? FOURCASTERS_REST_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.token =
      options.token !== undefined
        ? options.token
        : FourcastersProtocol.resolveAuthToken(options.env);
    this.timeoutMs = options.timeoutMs ?? FOURCASTERS_REST_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.traceId = options.traceId ?? crypto.randomUUID();
    this.logSink = options.logSink ?? FourcastersRestClient.defaultLogSink;
  }

  static defaultLogSink(_entry: FourcastersRestLogEntry): void {
    // Quiet by default; callers pass a structured JSON log sink when running as a daemon/CLI.
  }

  async getLeagues(
    options: {
      readonly sport?: string;
      readonly traceId?: string;
    } = {},
  ): Promise<FourcastersRestResult<readonly string[]>> {
    const url = new URL(`${this.baseUrl}/exchange/getLeagues`);
    if (options.sport && options.sport.trim().length > 0) {
      url.searchParams.set("sport", options.sport.trim());
    }
    const res = await this.fetchJson(
      url,
      "/exchange/getLeagues",
      options.traceId,
    );
    if (!res.ok) return res;
    const parsed = LeaguesEnvelopeSchema.safeParse(res.data);
    if (!parsed.success) {
      return {
        ok: false,
        reason: `invalid_leagues_schema: ${parsed.error.issues[0]?.message ?? "schema"}`,
        traceId: res.traceId,
        status: res.status,
      };
    }
    return {
      ok: true,
      data: parsed.data.data.availableLeagues,
      traceId: res.traceId,
      status: res.status,
    };
  }

  async getGames(options: {
    readonly league: string;
    readonly sport?: string;
    readonly traceId?: string;
  }): Promise<FourcastersRestResult<readonly FourcastersGame[]>> {
    const league = options.league.trim();
    if (league.length === 0) {
      return {
        ok: false,
        reason: "missing_league_parameter",
        traceId: options.traceId ?? this.traceId,
      };
    }
    const url = new URL(`${this.baseUrl}/exchange/v2/getGames`);
    url.searchParams.set("league", league);
    if (options.sport && options.sport.trim().length > 0) {
      url.searchParams.set("sport", options.sport.trim());
    }
    const res = await this.fetchJson(
      url,
      "/exchange/v2/getGames",
      options.traceId,
    );
    if (!res.ok) return res;
    const parsed = GamesEnvelopeSchema.safeParse(res.data);
    if (!parsed.success) {
      return {
        ok: false,
        reason: `invalid_games_schema: ${parsed.error.issues[0]?.message ?? "schema"}`,
        traceId: res.traceId,
        status: res.status,
      };
    }
    return {
      ok: true,
      data: parsed.data.data.games,
      traceId: res.traceId,
      status: res.status,
    };
  }

  async getOrderbook(options: {
    readonly league?: string;
    readonly sport?: string;
    readonly gameID?: string;
    readonly traceId?: string;
  }): Promise<FourcastersRestResult<readonly FourcastersGame[]>> {
    const traceId = options.traceId ?? this.traceId;
    const gameID = options.gameID?.trim();
    const league = options.league?.trim();
    if (!gameID && !league) {
      return {
        ok: false,
        reason: "missing_gameID_or_league",
        traceId,
      };
    }
    const url = new URL(`${this.baseUrl}/exchange/v2/getOrderbook`);
    if (gameID) {
      url.searchParams.set("gameID", gameID);
    } else if (league) {
      url.searchParams.set("league", league);
      if (options.sport && options.sport.trim().length > 0) {
        url.searchParams.set("sport", options.sport.trim());
      }
    }
    const res = await this.fetchJson(url, "/exchange/v2/getOrderbook", traceId);
    if (!res.ok) return res;
    const parsed = OrderbookEnvelopeSchema.safeParse(res.data);
    if (!parsed.success) {
      return {
        ok: false,
        reason: `invalid_orderbook_schema: ${parsed.error.issues[0]?.message ?? "schema"}`,
        traceId: res.traceId,
        status: res.status,
      };
    }
    return {
      ok: true,
      data: parsed.data.data.games,
      traceId: res.traceId,
      status: res.status,
    };
  }

  private async fetchJson(
    url: URL,
    endpoint: string,
    overrideTraceId?: string,
  ): Promise<FourcastersRestResult<unknown>> {
    const traceId = overrideTraceId ?? this.traceId;
    if (!this.token) {
      this.emitLog(
        "error",
        "auth_missing",
        traceId,
        endpoint,
        undefined,
        "FOURCASTERS_API_KEY/FOURCASTERS_TOKEN not set",
      );
      return {
        ok: false,
        reason: "missing_credentials",
        traceId,
      };
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: this.token,
    };

    try {
      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        const reason = `http_${response.status}`;
        this.emitLog(
          "warn",
          "rest_http_error",
          traceId,
          endpoint,
          response.status,
          reason,
        );
        return {
          ok: false,
          reason,
          status: response.status,
          traceId,
        };
      }

      const body: unknown = await response.json();
      this.emitLog("info", "rest_ok", traceId, endpoint, response.status);
      return {
        ok: true,
        data: body,
        status: response.status,
        traceId,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emitLog(
        "error",
        "rest_network_error",
        traceId,
        endpoint,
        undefined,
        message,
      );
      return {
        ok: false,
        reason: `network_error: ${message}`,
        traceId,
      };
    }
  }

  private emitLog(
    level: "info" | "warn" | "error",
    event: string,
    traceId: string,
    endpoint?: string,
    status?: number,
    detail?: string,
  ): void {
    this.logSink({
      ts: new Date().toISOString(),
      level,
      component: "fourcasters-rest",
      traceId,
      event,
      endpoint,
      status,
      detail,
    });
  }
}
