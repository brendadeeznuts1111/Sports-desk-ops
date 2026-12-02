/**
 * @file lib/plive_ppm_readonly.ts
 * @description One read-only interface for the Manager Tools reports and the PPM push feed.
 *
 * It composes the canonical pieces instead of re-implementing them:
 *
 *   host      `resolvePpmFeedUrl` (production `pandora.ganchrow.com` by default; vendor staging
 *             `spandora.ganchrow.com` only on an explicit override) -> `classifyPpmFeedUrl`
 *   frames    `decodeCoefficientFrame` -> `ppmTicksFromCoefficientPayload` (canonical ticks)
 *   requests  `getBetReport` / `summary-report` builders that require an explicit window,
 *             `dateFilterBy` (`calcTime` | `logTime`) and agent, and pass
 *             `assertManagerRequestAllowed` before they are returned
 *   semantics `lib/plive_report_semantics.ts` (ticket stake vs action amount, player-positive
 *             vs book-positive) -> `reconcileBetReportWithSummary`
 *
 * Nothing here falls back silently: a missing window, an unproven `dateFilterBy`, an unknown
 * agent in the downline source or a non-allow-listed request throws. Nothing here opens a
 * socket, sends a request or reads a session; callers own the transport.
 */

import type { DownlineResolver } from "./manager_downline.ts";
import {
  type ManagerRouteId,
  MANAGER_TOOLS_ORIGIN,
  assertManagerRequestAllowed,
} from "./manager_tools_allowlist.ts";
import { buildGsLiveGetBetReportPayload } from "./gslive_manager_watchlist.ts";
import { type DateFilterBy, assertDateFilterBy } from "./plive_date_filter.ts";
import {
  type ActionCents,
  type BetReportTicketWire,
  type BetReportTotals,
  type BookProfitCents,
  type SummaryReportRow,
  type SummaryReportRowWire,
  type TicketStakeCents,
  type ToWinCents,
  readSummaryReportRow,
  rollUpBetReportTickets,
} from "./plive_report_semantics.ts";
import {
  PPM_PRODUCTION_FEED_HOST,
  PPM_PRODUCTION_FEED_URL,
  PPM_STAGING_FEED_HOST,
  PPM_STAGING_FEED_URL,
  type PpmCoefficientPayload,
  PpmFeedError,
  type ResolvePpmFeedUrlOptions,
  decodeCoefficientFrame,
  resolvePpmFeedUrl,
} from "./ppm_socket_feed.ts";

export {
  BET_REPORT_DATE_FILTERS,
  DEFAULT_BET_REPORT_DATE_FILTER,
  DateFilterByError,
  type DateFilterBy,
  assertDateFilterBy,
  isDateFilterBy,
} from "./plive_date_filter.ts";
export {
  EndpointNotAllowedError,
  MANAGER_TOOLS_ORIGIN,
  assertManagerRequestAllowed,
  guardManagerFetch,
} from "./manager_tools_allowlist.ts";
export {
  type ActionCents,
  type BetReportTicket,
  type BetReportTicketWire,
  type BetReportTotals,
  type BookProfitCents,
  type PlayerNetCents,
  type SummaryReportRow,
  type SummaryReportRowWire,
  type TicketStakeCents,
  type ToWinCents,
  actionAmountOf,
  bookProfitFromPlayerNet,
  playerNetFromBookProfit,
  readBetReportTicket,
  readSummaryReportRow,
  rollUpBetReportTickets,
} from "./plive_report_semantics.ts";
export {
  PPM_FEED_URL,
  PPM_PRODUCTION_FEED_HOST,
  PPM_PRODUCTION_FEED_URL,
  PPM_STAGING_FEED_HOST,
  PPM_STAGING_FEED_URL,
  type PpmCoefficientPayload,
  PpmFeedError,
  type PpmLiveState,
  type PpmMarketPrices,
  coefficientTopic,
  connectPpmFeed,
  decodeCoefficientFrame,
  decodePpmFrame,
  resolvePpmFeedUrl,
} from "./ppm_socket_feed.ts";

/* -------------------------------------------------------------------------- */
/* Host resolution                                                            */
/* -------------------------------------------------------------------------- */

/** `production` / `staging` for the two vendor hosts; `override` for any other explicit URL. */
export type PpmFeedTier = "production" | "staging" | "override";

export interface PpmFeedTarget {
  readonly url: string;
  readonly host: string;
  readonly tier: PpmFeedTier;
}

/** Classify a feed URL by host. A URL that does not parse throws; it is never guessed. */
export function classifyPpmFeedUrl(url: string): PpmFeedTarget {
  // The two canonical vendor URLs are exact constants that parse to a known host; any other
  // string (different casing, port, credentials, trailing characters) still goes through URL.
  if (url === PPM_PRODUCTION_FEED_URL) {
    return { url, host: PPM_PRODUCTION_FEED_HOST, tier: "production" };
  }
  if (url === PPM_STAGING_FEED_URL) {
    return { url, host: PPM_STAGING_FEED_HOST, tier: "staging" };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PpmFeedError(`feed URL does not parse: ${JSON.stringify(url)}`);
  }
  const host = parsed.hostname.toLowerCase();
  const tier: PpmFeedTier =
    host === PPM_PRODUCTION_FEED_HOST
      ? "production"
      : host === PPM_STAGING_FEED_HOST
        ? "staging"
        : "override";
  return { url, host, tier };
}

/** `resolvePpmFeedUrl` precedence (url > staging > env > production), then classified. */
export function resolvePpmFeedTarget(
  options: ResolvePpmFeedUrlOptions = {},
): PpmFeedTarget {
  return classifyPpmFeedUrl(resolvePpmFeedUrl(options));
}

/* -------------------------------------------------------------------------- */
/* Frame decoding -> canonical ticks                                          */
/* -------------------------------------------------------------------------- */

/** One price observation, flattened from either shape of `c`. */
export interface PpmCanonicalTick {
  readonly eventId: string;
  /** `market` when `c` was an object; `vector` when `c` was a flat numeric array. */
  readonly source: "market" | "vector";
  /** Wire period key (`m`, `h1`, `s1`...) for `market` ticks; `null` for `vector` ticks. */
  readonly period: string | null;
  /** Wire market id for `market` ticks; `null` for `vector` ticks. */
  readonly marketId: string | null;
  /** Selection or line key for `market` ticks; the array index (as a string) for `vector`. */
  readonly outcome: string;
  /** Always a list, so a single price and a price ladder read the same way. */
  readonly prices: readonly number[];
  /** `[home, away]` from `m`; both `null` on prematch (`m: null`). */
  readonly homeScore: number | null;
  readonly awayScore: number | null;
  readonly livePeriod: number | null;
  readonly clockSec: number | null;
  readonly updatedAtMs: number | null;
}

/** Flatten a decoded coefficient payload into canonical ticks (stable wire order). */
export function ppmTicksFromCoefficientPayload(
  payload: PpmCoefficientPayload,
): readonly PpmCanonicalTick[] {
  const live = {
    homeScore: payload.live?.homeScore ?? null,
    awayScore: payload.live?.awayScore ?? null,
    livePeriod: payload.live?.period ?? null,
    clockSec: payload.live?.clockSec ?? null,
    updatedAtMs: payload.live?.updatedAtMs ?? null,
  };
  const ticks: PpmCanonicalTick[] = [];
  for (const market of payload.markets) {
    for (const [outcome, price] of Object.entries(market.outcomes)) {
      ticks.push({
        eventId: payload.eventId,
        source: "market",
        period: market.period,
        marketId: market.marketId,
        outcome,
        prices: typeof price === "number" ? [price] : [...price],
        ...live,
      });
    }
  }
  payload.coefficients.forEach((price, index) => {
    ticks.push({
      eventId: payload.eventId,
      source: "vector",
      period: null,
      marketId: null,
      outcome: String(index),
      prices: [price],
      ...live,
    });
  });
  return ticks;
}

/** `decodeCoefficientFrame` then `ppmTicksFromCoefficientPayload`. */
export function decodeCoefficientTicks(bytes: Uint8Array<ArrayBuffer>): {
  readonly payload: PpmCoefficientPayload;
  readonly ticks: readonly PpmCanonicalTick[];
} {
  const payload = decodeCoefficientFrame(bytes);
  return { payload, ticks: ppmTicksFromCoefficientPayload(payload) };
}

/* -------------------------------------------------------------------------- */
/* Allow-listed report requests                                               */
/* -------------------------------------------------------------------------- */

export const MANAGER_AJAX_URL = `${MANAGER_TOOLS_ORIGIN}/manager-tools/ajax.php`;
export const MANAGER_REPORTS_URL = `${MANAGER_TOOLS_ORIGIN}/manager-tools/reports/`;

export type ReadonlyBetReportBody = ReturnType<
  typeof buildGsLiveGetBetReportPayload
>;

export interface ReadonlyManagerRequest<B> {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly body: B;
  /** The allow-list route the request matched; proves the guard ran. */
  readonly routeId: ManagerRouteId | "loopback-test";
}

export interface ReadonlyBetReportOptions {
  readonly fromEpochSec: number;
  readonly toEpochSec: number;
  readonly dateFilterBy: DateFilterBy;
  /** Exact agent code; does not roll up sub-agents (use the downline planner for that). */
  readonly agentId?: string;
  readonly customerLogin?: string;
  readonly eventId?: string;
  readonly betGroupId?: string;
  readonly sId?: string;
  readonly period?: string | null;
}

function assertWindow(fromEpochSec: number, toEpochSec: number): void {
  if (
    !Number.isSafeInteger(fromEpochSec) ||
    !Number.isSafeInteger(toEpochSec) ||
    fromEpochSec < 0 ||
    fromEpochSec > toEpochSec
  ) {
    throw new RangeError(
      "plive: report window must be integer epoch seconds with from <= to",
    );
  }
}

/** Build a `getBetReport` POST and check it against the allow-list before returning it. */
export function buildReadonlyBetReportRequest(
  options: ReadonlyBetReportOptions,
): ReadonlyManagerRequest<ReadonlyBetReportBody> {
  assertWindow(options.fromEpochSec, options.toEpochSec);
  const body = buildGsLiveGetBetReportPayload({
    ...options,
    dateFilterBy: assertDateFilterBy(options.dateFilterBy, "getBetReport"),
  });
  const routeId = assertManagerRequestAllowed({
    method: "POST",
    url: MANAGER_AJAX_URL,
    body,
  });
  return { method: "POST", url: MANAGER_AJAX_URL, body, routeId };
}

export interface ReadonlySummaryReportOptions {
  readonly agent: string;
  readonly fromEpochSec: number;
  readonly toEpochSec: number;
  /** Explicit partner id (digits); there is no built-in default. */
  readonly partnerId: string;
}

/** Agent codes made only of these characters need no percent-encoding in a query value. */
const PLAIN_AGENT = /^[A-Z0-9_-]+$/;

/**
 * The canonical `summary-report` URL. A plain agent code (upper-case letters, digits, `_`, `-`)
 * is spliced into the query directly, which is byte-for-byte what `URLSearchParams` serialises;
 * any other agent code (spaces, `+`, `%`, non-ASCII...) still goes through `URL` so it is
 * encoded exactly as before. `from` / `to` are validated finite integers and `partnerId` is
 * digits, so none of the other values can need encoding.
 */
function summaryReportHref(
  agent: string,
  options: ReadonlySummaryReportOptions,
): string {
  if (PLAIN_AGENT.test(agent)) {
    return `${MANAGER_REPORTS_URL}?agent=${agent}&from=${options.fromEpochSec}&to=${options.toEpochSec}&kind=summary-report&partnerId=${options.partnerId}`;
  }
  const url = new URL(MANAGER_REPORTS_URL);
  url.searchParams.set("agent", agent);
  url.searchParams.set("from", String(options.fromEpochSec));
  url.searchParams.set("to", String(options.toEpochSec));
  url.searchParams.set("kind", "summary-report");
  url.searchParams.set("partnerId", options.partnerId);
  return url.toString();
}

/** Build the `summary-report` GET URL and check it against the allow-list before returning it. */
export function buildReadonlySummaryReportRequest(
  options: ReadonlySummaryReportOptions,
): ReadonlyManagerRequest<undefined> {
  assertWindow(options.fromEpochSec, options.toEpochSec);
  const agent = options.agent.trim().toUpperCase();
  if (agent === "") throw new Error("plive: summary-report needs an agent");
  if (!/^\d+$/.test(options.partnerId)) {
    throw new Error("plive: summary-report partnerId must be digits");
  }
  const href = summaryReportHref(agent, options);
  const routeId = assertManagerRequestAllowed({ method: "GET", url: href });
  return { method: "GET", url: href, body: undefined, routeId };
}

/**
 * One allow-listed `getBetReport` request per exact agent code in the parent's downline (parent
 * first). An agent missing from the downline source throws `DownlineSourceError`.
 */
export async function planReadonlyDownlineBetReports(
  parentAgentCode: string,
  resolver: DownlineResolver,
  options: Omit<ReadonlyBetReportOptions, "agentId">,
): Promise<
  readonly {
    readonly agentCode: string;
    readonly request: ReadonlyManagerRequest<ReadonlyBetReportBody>;
  }[]
> {
  const codes = await resolver.resolve(parentAgentCode);
  return codes.map((agentCode) => ({
    agentCode,
    request: buildReadonlyBetReportRequest({ ...options, agentId: agentCode }),
  }));
}

/* -------------------------------------------------------------------------- */
/* Report reconciliation                                                      */
/* -------------------------------------------------------------------------- */

export interface SummaryReportTotals {
  readonly rowCount: number;
  readonly ticketStake: TicketStakeCents;
  readonly actionAmount: ActionCents;
  readonly toWin: ToWinCents;
  readonly bookProfit: BookProfitCents;
  readonly legCount: number;
}

/** Sum `summary-report` rows after reading each through the semantic contract. */
export function totalSummaryReportRows(
  rows: readonly SummaryReportRowWire[],
): SummaryReportTotals {
  const read: SummaryReportRow[] = rows.map(readSummaryReportRow);
  let ticketStake = 0n;
  let actionAmount = 0n;
  let toWin = 0n;
  let bookProfit = 0n;
  let legCount = 0;
  for (const row of read) {
    ticketStake += row.ticketStake;
    actionAmount += row.actionAmount;
    toWin += row.toWin;
    bookProfit += row.bookProfit;
    legCount += row.legCount;
  }
  return {
    rowCount: read.length,
    ticketStake: ticketStake as TicketStakeCents,
    actionAmount: actionAmount as ActionCents,
    toWin: toWin as ToWinCents,
    bookProfit: bookProfit as BookProfitCents,
    legCount,
  };
}

/** `summary - betReport` per field, in integer cents. Zero everywhere means reconciled. */
export interface ReportDeltas {
  /** `sum(summary.risk) - sum(getBetReport.bet)`. */
  readonly ticketStake: bigint;
  /** `sum(summary.bet) - sum(min(stake, toWin))`. */
  readonly actionAmount: bigint;
  readonly toWin: bigint;
  /** `sum(summary.profit) - (-sum(betGroupResult))`, graded tickets only. */
  readonly bookProfit: bigint;
}

export interface ReportReconciliation {
  readonly betReport: BetReportTotals;
  readonly summary: SummaryReportTotals;
  readonly deltas: ReportDeltas;
  readonly matches: boolean;
}

/**
 * Compare a `getBetReport` pull with a `summary-report` pull for the same agent and window.
 * Both sides go through `lib/plive_report_semantics.ts`, so stake is compared with stake,
 * action with action, and book-positive profit with the sign-flipped player result. A mismatch
 * is reported in `deltas`, never smoothed over.
 */
export function reconcileBetReportWithSummary(
  betRows: readonly BetReportTicketWire[],
  summaryRows: readonly SummaryReportRowWire[],
): ReportReconciliation {
  const betReport = rollUpBetReportTickets(betRows);
  const summary = totalSummaryReportRows(summaryRows);
  const deltas: ReportDeltas = {
    ticketStake: summary.ticketStake - betReport.ticketStake,
    actionAmount: summary.actionAmount - betReport.actionAmount,
    toWin: summary.toWin - betReport.toWin,
    bookProfit: summary.bookProfit - betReport.bookProfit,
  };
  const matches = Object.values(deltas).every((delta) => delta === 0n);
  return { betReport, summary, deltas, matches };
}
