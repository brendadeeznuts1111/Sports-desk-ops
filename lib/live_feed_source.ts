/**
 * @file lib/live_feed_source.ts
 * @description Read the live-positions artifacts from the public R2 gateway.
 *
 * The 10-minute cron publishes `data/live-wagers.json` and `data/live-bets.json` to
 * `live-wagers/latest.json` and `live-bets/latest.json` in the public bucket. This reader fetches
 * one object and reports the URL, the payload's own `observedAt`, the fetch time and the byte
 * count, so a caller can record where a position came from and how stale it is. It never falls
 * back silently; the caller decides what to do with an error.
 */

import { resolveR2ProbeTransport } from "./r2_probe_fetch.ts";
import { R2_PUBLIC_BASE } from "./r2_staleness.ts";
import { isRecord } from "./shared_primitives.ts";
import {
  BET_TICKER_OPERATION,
  LIVE_TICKER_SOURCE_PREFIX,
} from "./live_wagers.ts";
import {
  ERR_SD_R2_REPORT_UNAVAILABLE,
  WagerIntegrityError,
} from "./wager_integrity.ts";

export type R2ReportPresence =
  | { readonly status: "VERIFIED_DATA"; readonly recordCount: number }
  | { readonly status: "VERIFIED_ZERO"; readonly recordCount: 0 }
  | { readonly status: "EMPTY_OBJECT"; readonly recordCount: 0 }
  | { readonly status: "UNAVAILABLE"; readonly reason: string };

export interface ReportInspection {
  readonly presence: R2ReportPresence;
  /** Unknown when the publisher provides no trustworthy coverage signal. */
  readonly complete: boolean | null;
  readonly totalCount: number | null;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Presence refers to the returned rows only. A sample with no rows cannot prove zero. */
export function inspectR2Report(key: string, doc: unknown): ReportInspection {
  const unavailable = (reason: string): ReportInspection => ({
    presence: { status: "UNAVAILABLE", reason },
    complete: null,
    totalCount: null,
  });
  if (isRecord(doc) && Object.keys(doc).length === 0)
    return {
      presence: { status: "EMPTY_OBJECT", recordCount: 0 },
      complete: null,
      totalCount: null,
    };
  const envelope = isRecord(doc) ? doc : {};
  const meta = isRecord(envelope._meta) ? envelope._meta : {};
  const ticker = key.startsWith("live-wagers/");
  const pending = key.startsWith("live-bets/");
  if (
    envelope.error ||
    envelope.ok === false ||
    envelope.success === false ||
    envelope.live === false ||
    meta.live === false ||
    (envelope.e != null && envelope.e !== 0 && envelope.e !== "0")
  )
    return unavailable("Report refused or offline");
  if (
    (envelope._meta !== undefined && !isRecord(envelope._meta)) ||
    (meta.live !== undefined && typeof meta.live !== "boolean") ||
    (envelope.live !== undefined && typeof envelope.live !== "boolean") ||
    (meta.partial !== undefined && typeof meta.partial !== "boolean") ||
    (meta.complete !== undefined && typeof meta.complete !== "boolean") ||
    (envelope.partial !== undefined && typeof envelope.partial !== "boolean") ||
    (envelope.complete !== undefined && typeof envelope.complete !== "boolean")
  )
    return unavailable("Invalid coverage metadata");

  // The stream bridge also uses betTickerFile for a bounded replay. Only the
  // liveTickerFile provenance identifies a direct full-window read.
  const directTicker =
    ticker &&
    envelope.schemaVersion === 1 &&
    Array.isArray(envelope.LIST) &&
    envelope.partial === false &&
    typeof envelope.observedAt === "string" &&
    Number.isFinite(Date.parse(envelope.observedAt)) &&
    envelope.source ===
      `${LIVE_TICKER_SOURCE_PREFIX}${BET_TICKER_OPERATION}@${envelope.observedAt}`;
  const full = meta.complete === true || directTicker;
  let partial =
    meta.partial === true ||
    meta.complete === false ||
    envelope.partial === true ||
    envelope.complete === false;
  let count: number;
  if (key.startsWith("gslive-tally/") && envelope.kind === "gslive-tally") {
    // The producer increments rowCount before validating each input leg.
    const rejected =
      envelope.malformedRowCount === undefined ? 0 : envelope.malformedRowCount;
    if (
      !validCount(envelope.rowCount) ||
      !validCount(rejected) ||
      rejected > envelope.rowCount
    )
      return unavailable("Malformed tally counts");
    count = envelope.rowCount - rejected;
    if (envelope.totals !== undefined) {
      if (!isRecord(envelope.totals) || envelope.totals.legCount !== count)
        return unavailable("Inconsistent tally leg count");
      const tickets = envelope.totals.ticketCount;
      if (tickets !== undefined && (!validCount(tickets) || tickets > count))
        return unavailable("Inconsistent tally ticket count");
    }
    if (rejected > 0) partial = true;
  } else if (
    key.startsWith("wagers-by-state/") &&
    envelope.kind === "gslive-wagers"
  ) {
    // Distinct tickets can span several buckets. Only the leg counts add up.
    if (!isRecord(envelope.totals) || !Array.isArray(envelope.states))
      return unavailable("Missing state report");
    const { legs: totalLegs, wagers } = envelope.totals;
    if (!validCount(totalLegs) || (wagers != null && !validCount(wagers)))
      return unavailable("Malformed report totals");
    count = totalLegs;
    let legs = 0;
    let maxWagers = 0;
    for (const row of envelope.states) {
      if (!isRecord(row) || !validCount(row.legs))
        return unavailable("Malformed state totals");
      if (
        row.wagers != null &&
        (!validCount(row.wagers) ||
          row.wagers > row.legs ||
          (wagers != null && row.wagers > wagers))
      )
        return unavailable("Inconsistent state ticket count");
      // Overlap makes the sum an upper bound. Unknown buckets can hold at most one ticket per leg.
      maxWagers += row.wagers ?? row.legs;
      legs += row.legs;
    }
    if (count !== legs) return unavailable("Inconsistent leg counts");
    if (wagers != null && wagers > maxWagers)
      return unavailable("Inconsistent report ticket count");
  } else if (ticker || pending) {
    if (
      (ticker && envelope.LIST != null && envelope.wagers != null) ||
      (pending && envelope.games != null && envelope.rows != null)
    )
      return unavailable("Ambiguous report rows");
    const rows = Array.isArray(doc)
      ? doc
      : ticker
        ? (envelope.LIST ?? envelope.wagers)
        : (envelope.games ?? envelope.rows);
    if (
      !Array.isArray(rows) ||
      !rows.every((row) => isRecord(row) && Object.keys(row).length > 0)
    )
      return unavailable("Missing or malformed report rows");
    count = rows.length;
  } else return unavailable("Unrecognized report shape");
  const claimsFull = full || envelope.complete === true;
  if (claimsFull && partial)
    return unavailable("Conflicting coverage metadata");
  if (
    (pending &&
      envelope.pendingCount !== undefined &&
      envelope.pendingCount !== count) ||
    (meta.returnedCount !== undefined && meta.returnedCount !== count) ||
    (meta.totalCount !== undefined &&
      (!validCount(meta.totalCount) ||
        meta.totalCount < count ||
        (claimsFull && meta.totalCount !== count)))
  ) {
    return unavailable("Inconsistent report counts");
  }
  if (count === 0 && !full) {
    return unavailable("Zero rows without verified coverage");
  }
  const totalCount =
    typeof meta.totalCount === "number" ? meta.totalCount : full ? count : null;
  return {
    presence:
      count === 0
        ? { status: "VERIFIED_ZERO", recordCount: 0 }
        : { status: "VERIFIED_DATA", recordCount: count },
    complete: full
      ? true
      : partial || (totalCount !== null && totalCount > count)
        ? false
        : null,
    totalCount,
  };
}

export function classifyR2Report(key: string, doc: unknown): R2ReportPresence {
  return inspectR2Report(key, doc).presence;
}

export interface LiveFeedObject extends ReportInspection {
  readonly key: string;
  readonly url: string;
  readonly doc: unknown;
  /** The payload's own observation time (`observedAt`, else `capturedAt`), or null. */
  readonly observedAtIso: string | null;
  readonly fetchedAtIso: string;
  readonly bytes: number;
}

export type LiveFeedFetcher = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface LiveFeedFetchOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: LiveFeedFetcher;
  readonly timeoutMs?: number;
}

function observedAtOf(doc: unknown): string | null {
  if (doc === null || typeof doc !== "object") return null;
  const record = doc as Record<string, unknown>;
  const value = record.observedAt ?? record.capturedAt;
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * The live-feed reader hits the same public base as the freshness probes, so it inherits their
 * transport: presigned when credentials resolve, anonymous otherwise. An injected fetcher (tests,
 * or an explicit `baseUrl`) wins and is never wrapped; a foreign base URL passes through the
 * presign wrapper untouched because only `R2_PUBLIC_BASE` keys are signed.
 */
async function resolveLiveFeedFetch(
  injected: LiveFeedFetcher | undefined,
): Promise<LiveFeedFetcher> {
  if (injected !== undefined) return injected;
  const { fetch: probeFetch } = await resolveR2ProbeTransport();
  return (url, init) => {
    const signal = init?.signal ?? undefined;
    return probeFetch(url, {
      method: "GET",
      ...(init?.headers === undefined ? {} : { headers: init.headers }),
      ...(signal === undefined ? {} : { signal }),
    });
  };
}

/** Fetch one published live artifact. Throws on transport, HTTP or JSON failure. */
export async function fetchLiveFeedObject(
  key: string,
  options: LiveFeedFetchOptions = {},
): Promise<LiveFeedObject> {
  const base = (options.baseUrl ?? R2_PUBLIC_BASE).replace(/\/$/, "");
  const url = `${base}/${key.replace(/^\//, "")}`;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 5_000,
  );
  try {
    const fetchImpl = await resolveLiveFeedFetch(options.fetchImpl);
    const response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new WagerIntegrityError(
        ERR_SD_R2_REPORT_UNAVAILABLE,
        `live feed ${key} returned HTTP ${response.status}`,
      );
    }
    const text = await response.text();
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new WagerIntegrityError(
        ERR_SD_R2_REPORT_UNAVAILABLE,
        `live feed ${key} did not return JSON`,
      );
    }
    return {
      key,
      url,
      doc,
      ...inspectR2Report(key, doc),
      observedAtIso: observedAtOf(doc),
      fetchedAtIso: new Date().toISOString(),
      bytes: text.length,
    };
  } catch (error) {
    if (error instanceof WagerIntegrityError) throw error;
    throw new WagerIntegrityError(
      ERR_SD_R2_REPORT_UNAVAILABLE,
      `live feed ${key} read failed`,
    );
  } finally {
    clearTimeout(timer);
  }
}
