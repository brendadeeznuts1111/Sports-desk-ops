/**
 * @file lib/gslive_manager_watchlist.ts
 * @description Cross-Venue Watchlist & GSLive Manager (`https://plive.sportswidgets.pro/manager-tools/`)
 *              integration module (`player_[customerlogin]` widget & `getBetReport` contract).
 *
 * Every watchlist entity carries the 4-part identity tuple:
 *   1. `customerLogin`  : Fantasy402 customer login (`Login` / `CustomerID`)
 *   2. `agentId`        : direct owning Fantasy402 sub-agent (`AgentID`), an exact code
 *   3. `gsLivePlayerId` : GSLive Manager widget identifier (`player_[customerlogin]`)
 *   4. `proxyWallet`    : bridged Polymarket CTF `0x` proxy wallet, or `null`
 *
 * No identity, agent code, wallet or partner id lives in this file (issue #304). The roster is
 * loaded from a configured source (`configureWatchlistSource`, or a JSON file named by
 * `GSLIVE_WATCHLIST_PATH`), validated once, cached in memory with `fetchedAt`/`cachedAtMs`, and
 * re-read only when the cache is missing or older than the TTL. A missing, unreadable or invalid
 * source throws `WatchlistSourceError`; there is no in-code fallback roster.
 * `tests/gslive_manager_watchlist_source.test.ts` scans this file for reintroduced literals.
 */

import { readFileSync } from "node:fs";

import { z } from "zod";
import {
  GSLIVE_MANAGER_BASE_URL as CANONICAL_GSLIVE_MANAGER_BASE_URL,
  addDaysYmd,
  buildGsLiveManagerSurfaceUrls,
  computeDeskDayStartEpochSeconds,
  formatGsLivePlayerToken,
  resolveDeskDateYmd,
} from "./gslive_manager_deeplink_sidecar.ts";
import {
  DEFAULT_BET_REPORT_DATE_FILTER,
  type DateFilterBy,
  assertDateFilterBy,
} from "./plive_date_filter.ts";

export const GSLIVE_MANAGER_BASE_URL = CANONICAL_GSLIVE_MANAGER_BASE_URL;
export const GSLIVE_MANAGER_ORIGIN = CANONICAL_GSLIVE_MANAGER_BASE_URL.replace(
  /\/manager-tools\/$/,
  "",
) as "https://plive.sportswidgets.pro";

export interface GsLiveManagerUrls {
  readonly gsLivePlayerId: string;
  readonly playerReportUrl: string;
  readonly bettorReportUrl: string;
  readonly openBetReportUrl: string;
  readonly betHistoryUrl: string;
  readonly summaryByPlayerUrl: string;
}

export interface WatchlistUnifiedEntry {
  readonly rank: number;
  readonly customerLogin: string;
  readonly paddedCustomerId11: string;
  readonly gsLivePlayerId: string;
  readonly agentId: string;
  readonly masterAgentId: string;
  readonly proxyWallet: string | null;
  readonly shortWallet: string | null;
  readonly sourceCategory:
    | "POLY_ONCHAIN_CTF_WHALE"
    | "POLY_PARLAY_SYNDICATE"
    | "SUBNET_BRIDGED_SHARP"
    | "SIX_GATE_BET1_DISCOVERY"
    | "INTERNAL_F402_SHARP"
    | "FUNDING_DISTRIBUTOR_ROOT";
  readonly archetype: string;
  readonly hasPendingWagers: boolean;
  readonly openLegsCount: number;
  readonly openVolumeUsd: number;
  readonly primaryRotations: readonly string[];
  readonly openBetsSummary: string;
  readonly alertPipeline: string;
  readonly enforcementStatus: string;
  readonly f402CustomerProfileUrl: string;
  readonly polymarketProfileUrl: string | null;
  readonly polymarketPositionsApiUrl: string | null;
  readonly polygonscanUrl: string | null;
  readonly gsLiveUrls: GsLiveManagerUrls;
}

/**
 * Formats a raw Fantasy402 customer login into GSLive Manager's `player_[customerlogin]` identifier.
 * Delegates to the canonical formatter so every surface agrees (including underscore-bearing logins).
 */
export function toGsLivePlayerId(customerLogin: string): string {
  return formatGsLivePlayerToken(customerLogin);
}

/**
 * Extracts the raw Fantasy402 `customerLogin` from either `"SYNTH_CUST_1"` or `"player_SYNTH_CUST_1"`.
 */
export function fromGsLivePlayerId(input: string): string {
  return input
    .trim()
    .replace(/^player_/i, "")
    .toUpperCase();
}

/**
 * Builds the GSLive Manager widget deep links for one account.
 * Delegates to `buildGsLiveManagerSurfaceUrls`: the canonical 7-parameter user-report query
 * (bot=true + ISO desk-day window) is reused for the sibling report routes, and the bet-history
 * link carries the full `from`/`to`/`toTime`/`dateFilterBy` sidecar contract instead of a bare
 * `partnerUserId` (which rendered an empty grid).
 */
export function buildGsLiveManagerUrls(
  customerLogin: string,
  options?: { readonly dateYmd?: string; readonly tickEpochMs?: number },
): GsLiveManagerUrls {
  const surfaces = buildGsLiveManagerSurfaceUrls({
    customerLogin,
    ...(options?.dateYmd ? { dateYmd: options.dateYmd } : {}),
    ...(options?.tickEpochMs ? { tickEpochMs: options.tickEpochMs } : {}),
  });

  return {
    gsLivePlayerId: surfaces.gsLivePlayerId,
    playerReportUrl: surfaces.playerReportUrl,
    bettorReportUrl: surfaces.bettorReportUrl,
    openBetReportUrl: surfaces.openBetReportUrl,
    betHistoryUrl: surfaces.betHistoryUrl,
    summaryByPlayerUrl: surfaces.summaryByPlayerUrl,
  };
}

interface DeskTodayWindow {
  readonly dayStartEpoch: number;
  readonly dayEndEpoch: number;
  readonly toTimeSec: number;
}

/** A desk-day window plus the instants (ms) it is valid for: `[validFromMs, validUntilMs)`. */
interface DeskTodayMemo extends DeskTodayWindow {
  readonly validFromMs: number;
  readonly validUntilMs: number;
}

let deskTodayMemo: DeskTodayMemo | null = null;

/**
 * The current desk day's `from` / `to` / `toTime` defaults. The Intl date lookup and the
 * DST-aware epoch math run once per desk day, not once per payload: a memo is only reused while
 * `Date.now()` is inside the exact `[start, next start)` instants it was computed for, so a
 * payload built at any instant is identical to a fresh computation (DST transition days
 * included). A payload that supplies both `fromEpochSec` and `toEpochSec` still carries today's
 * `toTime`, so it reads the same memo instead of recomputing.
 */
function deskTodayWindow(): DeskTodayWindow {
  const nowMs = Date.now();
  const memo = deskTodayMemo;
  if (memo !== null && nowMs >= memo.validFromMs && nowMs < memo.validUntilMs) {
    return memo;
  }
  const dateYmd = resolveDeskDateYmd(new Date(nowMs));
  const dayStartEpoch = computeDeskDayStartEpochSeconds(dateYmd);
  const nextDayStartEpoch = computeDeskDayStartEpochSeconds(
    addDaysYmd(dateYmd, 1),
  );
  const window: DeskTodayWindow = {
    dayStartEpoch,
    dayEndEpoch: nextDayStartEpoch - 1,
    toTimeSec: nextDayStartEpoch - dayStartEpoch - 1,
  };
  const validFromMs = dayStartEpoch * 1000;
  const validUntilMs = nextDayStartEpoch * 1000;
  // Only memoise when "now" provably sits inside the computed day; otherwise stay uncached.
  deskTodayMemo =
    nowMs >= validFromMs && nowMs < validUntilMs
      ? { ...window, validFromMs, validUntilMs }
      : null;
  return window;
}

/**
 * Builds the observed GSLive `getBetReport` payload with `partnerUserId` as the raw login,
 * matching the live `#/events/bet-history` filter.
 *
 * Unfiltered by default (issue #304): `sId: ""` and `period: null`, the same shape
 * `scripts/fetch-bet-tally.ts` sends. A sport id or period token narrows the report only when the
 * caller passes one. `agent` is an EXACT agent-code filter in Manager Tools and does not roll up
 * sub-agents; use `lib/manager_downline.ts` to expand a parent into explicit per-agent queries.
 */
export function buildGsLiveGetBetReportPayload(options: {
  customerLogin?: string;
  agentId?: string;
  betGroupId?: string;
  eventId?: string;
  sId?: string;
  fromEpochSec?: number;
  toEpochSec?: number;
  period?: string | null;
  /** `calcTime` (grade time, default) or `logTime` (bet time); anything else throws. */
  dateFilterBy?: DateFilterBy;
}) {
  const dateFilterBy = assertDateFilterBy(
    options.dateFilterBy,
    "getBetReport",
    DEFAULT_BET_REPORT_DATE_FILTER,
  );
  const today = deskTodayWindow();
  return {
    action: "getBetReport" as const,
    partnerUserId:
      options.customerLogin === undefined
        ? ""
        : fromGsLivePlayerId(options.customerLogin),
    agent: options.agentId ? options.agentId.trim().toUpperCase() : "",
    eventId: options.eventId ?? "",
    freeBetId: "",
    state: "",
    sId: options.sId ?? "",
    minVolume: "0",
    maxTimeUntilScore: "0",
    mId: "",
    from: options.fromEpochSec ?? today.dayStartEpoch,
    fromTime: 0,
    to: options.toEpochSec ?? today.dayEndEpoch,
    toTime: today.toTimeSec,
    betId: "",
    betGroupId: options.betGroupId ?? "",
    group: null,
    dateFilterBy,
    partnerIds: "",
    period: options.period === undefined ? null : options.period,
  };
}

/* -------------------------------------------------------------------------- */
/* Watchlist source: configured, validated, cached with a timestamp           */
/* -------------------------------------------------------------------------- */

export const WATCHLIST_PATH_ENV = "GSLIVE_WATCHLIST_PATH" as const;
export const WATCHLIST_TTL_ENV = "GSLIVE_WATCHLIST_TTL_MS" as const;
/** Default cache lifetime: re-read the source at most every five minutes. */
export const DEFAULT_WATCHLIST_TTL_MS = 5 * 60 * 1000;

const SOURCE_CATEGORIES = [
  "POLY_ONCHAIN_CTF_WHALE",
  "POLY_PARLAY_SYNDICATE",
  "SUBNET_BRIDGED_SHARP",
  "SIX_GATE_BET1_DISCOVERY",
  "INTERNAL_F402_SHARP",
  "FUNDING_DISTRIBUTOR_ROOT",
] as const satisfies readonly WatchlistUnifiedEntry["sourceCategory"][];

const walletSchema = z
  .string()
  .regex(
    /^0x[0-9a-fA-F]{40}$/,
    "proxyWallet must be a 0x-prefixed 40-hex address",
  );

/** One row of the watchlist source. Operational fields are optional: they go stale. */
export const watchlistSourceRowSchema = z.object({
  rank: z.number().int().positive(),
  customerLogin: z.string().trim().min(1),
  agentId: z.string().trim().min(1),
  masterAgentId: z.string().trim().min(1).optional(),
  proxyWallet: walletSchema.nullable().default(null),
  category: z.enum(SOURCE_CATEGORIES),
  archetype: z.string().default(""),
  openVolumeUsd: z.number().nonnegative().default(0),
  openLegsCount: z.number().int().nonnegative().default(0),
  primaryRotations: z.array(z.string()).default([]),
  openBetsSummary: z.string().default(""),
  enforcementStatus: z.string().default(""),
});

export type WatchlistSourceRow = z.output<typeof watchlistSourceRowSchema>;

/** The source document: a bare row array, or `{ masterAgentId?, entries }`. */
export const watchlistSourceSchema = z.union([
  z.array(watchlistSourceRowSchema).min(1),
  z.object({
    schemaVersion: z.number().int().positive().optional(),
    masterAgentId: z.string().trim().min(1).optional(),
    entries: z.array(watchlistSourceRowSchema).min(1),
  }),
]);

export type WatchlistSourceErrorReason =
  | "not_configured"
  | "unreadable"
  | "invalid_json"
  | "invalid_shape"
  | "loader_failed";

/** The watchlist source is missing, unreadable or invalid. Never an empty in-code roster. */
export class WatchlistSourceError extends Error {
  override readonly name = "WatchlistSourceError";
  readonly reason: WatchlistSourceErrorReason;
  readonly source: string;
  constructor(
    reason: WatchlistSourceErrorReason,
    source: string,
    detail: string,
  ) {
    super(`watchlist source ${source}: ${reason} — ${detail}`);
    this.reason = reason;
    this.source = source;
  }
}

/** Synchronous read-only loader returning the raw source document (parsed JSON). */
export type WatchlistSourceLoader = () => unknown;

export interface WatchlistSourceConfig {
  /** JSON file holding the source document. */
  readonly path?: string;
  /** Injected read-only loader (desk config, generated snapshot, report lookup). */
  readonly loader?: WatchlistSourceLoader;
  /** Label for errors and the snapshot when a loader is used. */
  readonly label?: string;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export interface WatchlistSnapshot {
  readonly entries: readonly WatchlistUnifiedEntry[];
  readonly source: string;
  /** ISO timestamp of the load that produced `entries`. */
  readonly fetchedAt: string;
  readonly cachedAtMs: number;
  readonly ttlMs: number;
}

let configuredSource: WatchlistSourceConfig | null = null;
let cachedSnapshot: WatchlistSnapshot | null = null;

/** Point the watchlist at a source (path or loader) and drop any cached snapshot. */
export function configureWatchlistSource(
  config: WatchlistSourceConfig | null,
): void {
  if (
    config !== null &&
    config.path === undefined &&
    config.loader === undefined
  ) {
    throw new WatchlistSourceError(
      "not_configured",
      "<config>",
      "configureWatchlistSource needs a path or a loader",
    );
  }
  configuredSource = config;
  cachedSnapshot = null;
}

/** Drop the cached snapshot so the next read reloads the source. */
export function invalidateWatchlistCache(): void {
  cachedSnapshot = null;
}

function resolveTtlMs(config: WatchlistSourceConfig | null): number {
  if (config?.ttlMs !== undefined) return Math.max(0, config.ttlMs);
  const raw = Bun.env[WATCHLIST_TTL_ENV];
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_WATCHLIST_TTL_MS;
}

function readSourceDocument(config: WatchlistSourceConfig | null): {
  raw: unknown;
  source: string;
} {
  if (config?.loader !== undefined) {
    const source = config.label ?? "<loader>";
    try {
      return { raw: config.loader(), source };
    } catch (error) {
      if (error instanceof WatchlistSourceError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new WatchlistSourceError("loader_failed", source, detail);
    }
  }
  const path = config?.path ?? Bun.env[WATCHLIST_PATH_ENV];
  if (path === undefined || path.trim() === "") {
    throw new WatchlistSourceError(
      "not_configured",
      "<none>",
      `set ${WATCHLIST_PATH_ENV} to a watchlist JSON file or call configureWatchlistSource()`,
    );
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    throw new WatchlistSourceError(
      "unreadable",
      path,
      typeof code === "string" ? code : "read failed",
    );
  }
  try {
    return { raw: JSON.parse(text), source: path };
  } catch {
    throw new WatchlistSourceError(
      "invalid_json",
      path,
      "file is not valid JSON",
    );
  }
}

function toUnifiedEntry(
  r: WatchlistSourceRow,
  masterAgentId: string,
): WatchlistUnifiedEntry {
  const gsLiveUrls = buildGsLiveManagerUrls(r.customerLogin);
  const hasPending = r.openLegsCount > 0 && r.openVolumeUsd > 0;
  return {
    rank: r.rank,
    customerLogin: r.customerLogin,
    paddedCustomerId11: r.customerLogin.padEnd(11, " "),
    gsLivePlayerId: gsLiveUrls.gsLivePlayerId,
    agentId: r.agentId,
    masterAgentId: r.masterAgentId ?? masterAgentId,
    proxyWallet: r.proxyWallet,
    shortWallet: r.proxyWallet
      ? `${r.proxyWallet.slice(0, 6)}...${r.proxyWallet.slice(-4)}`
      : null,
    sourceCategory: r.category,
    archetype: r.archetype,
    hasPendingWagers: hasPending,
    openLegsCount: r.openLegsCount,
    openVolumeUsd: r.openVolumeUsd,
    primaryRotations: r.primaryRotations,
    openBetsSummary: r.openBetsSummary,
    alertPipeline: r.proxyWallet
      ? "<500ms CLOB WSS + getBetTicker ALERT Twin (250ms) + GSLive player_" +
        r.customerLogin
      : "getBetTicker ALERT Twin (250ms) + GSLive player_" + r.customerLogin,
    enforcementStatus: r.enforcementStatus,
    f402CustomerProfileUrl: `https://fantasy402.com/manager.html?customer=${encodeURIComponent(r.customerLogin)}&agent=${encodeURIComponent(r.agentId)}`,
    polymarketProfileUrl: r.proxyWallet
      ? `https://polymarket.com/profile/${r.proxyWallet}`
      : null,
    polymarketPositionsApiUrl: r.proxyWallet
      ? `https://data-api.polymarket.com/v2/positions?user=${r.proxyWallet}`
      : null,
    polygonscanUrl: r.proxyWallet
      ? `https://polygonscan.com/address/${r.proxyWallet}`
      : null,
    gsLiveUrls,
  };
}

/** Validate a raw source document into unified entries; throws `WatchlistSourceError`. */
export function parseWatchlistSource(
  raw: unknown,
  source: string,
): readonly WatchlistUnifiedEntry[] {
  const parsed = watchlistSourceSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join(".") ?? "";
    throw new WatchlistSourceError(
      "invalid_shape",
      source,
      `${where === "" ? "document" : where}: ${issue?.message ?? "invalid"}`,
    );
  }
  const doc = parsed.data;
  const rows = Array.isArray(doc) ? doc : doc.entries;
  const masterAgentId = Array.isArray(doc) ? "" : (doc.masterAgentId ?? "");
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.customerLogin.toUpperCase();
    if (seen.has(key)) {
      throw new WatchlistSourceError(
        "invalid_shape",
        source,
        `duplicate customerLogin at rank ${row.rank}`,
      );
    }
    seen.add(key);
  }
  return Object.freeze(rows.map((row) => toUnifiedEntry(row, masterAgentId)));
}

/**
 * The cached watchlist snapshot. Loads the source when the cache is missing or older than the
 * TTL; otherwise returns the cached entries without touching the source.
 */
export function getWatchlistSnapshot(): WatchlistSnapshot {
  const config = configuredSource;
  const now = config?.now ?? Date.now;
  const nowMs = now();
  const ttlMs = resolveTtlMs(config);
  if (cachedSnapshot !== null && nowMs - cachedSnapshot.cachedAtMs < ttlMs) {
    return cachedSnapshot;
  }
  const { raw, source } = readSourceDocument(config);
  const entries = parseWatchlistSource(raw, source);
  cachedSnapshot = Object.freeze({
    entries,
    source,
    fetchedAt: new Date(nowMs).toISOString(),
    cachedAtMs: nowMs,
    ttlMs,
  });
  return cachedSnapshot;
}

export function getUnifiedWatchlistRegistry(): readonly WatchlistUnifiedEntry[] {
  return getWatchlistSnapshot().entries;
}

export function lookupWatchlistEntity(
  queryStr: string,
): WatchlistUnifiedEntry | undefined {
  const q = queryStr.trim().toLowerCase();
  const cleanLogin = fromGsLivePlayerId(queryStr).toLowerCase();
  return getUnifiedWatchlistRegistry().find(
    (e) =>
      e.customerLogin.toLowerCase() === cleanLogin ||
      e.gsLivePlayerId.toLowerCase() === q ||
      (e.proxyWallet && e.proxyWallet.toLowerCase() === q),
  );
}
