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
  ERR_SD_R2_REPORT_UNAVAILABLE,
  WagerIntegrityError,
} from "./wager_integrity.ts";

export type R2ReportPresence =
  | { readonly status: "VERIFIED_DATA"; readonly recordCount: number }
  | { readonly status: "VERIFIED_ZERO"; readonly recordCount: 0 }
  | { readonly status: "EMPTY_OBJECT"; readonly recordCount: 0 }
  | { readonly status: "UNAVAILABLE"; readonly reason: string };

/** Presence refers to the returned rows only. A sample with no rows cannot prove zero. */
export function classifyR2Report(key: string, doc: unknown): R2ReportPresence {
  const unavailable = (reason: string): R2ReportPresence => ({
    status: "UNAVAILABLE",
    reason,
  });
  if (isRecord(doc) && Object.keys(doc).length === 0)
    return { status: "EMPTY_OBJECT", recordCount: 0 };
  const envelope = isRecord(doc) ? doc : {};
  const meta = isRecord(envelope._meta) ? envelope._meta : {};
  if (
    envelope.error ||
    envelope.success === false ||
    meta.live === false ||
    (envelope.e != null && envelope.e !== 0 && envelope.e !== "0")
  )
    return unavailable("Report refused or offline");
  let count: unknown;
  if (key.startsWith("gslive-tally/") && envelope.kind === "gslive-tally") {
    count = envelope.rowCount;
  } else if (
    key.startsWith("wagers-by-state/") &&
    envelope.kind === "gslive-wagers"
  ) {
    // Distinct tickets can span several buckets. Only the leg counts add up.
    if (!isRecord(envelope.totals) || !Array.isArray(envelope.states))
      return unavailable("Missing state report");
    count = envelope.totals.legs;
    let legs = 0;
    for (const row of envelope.states) {
      if (
        !isRecord(row) ||
        typeof row.legs !== "number" ||
        !Number.isSafeInteger(row.legs) ||
        row.legs < 0
      )
        return unavailable("Malformed state totals");
      legs += row.legs;
    }
    if (count !== legs) return unavailable("Inconsistent leg counts");
  } else {
    const rows = Array.isArray(doc)
      ? doc
      : key.startsWith("live-wagers/")
        ? (envelope.LIST ?? envelope.wagers)
        : key.startsWith("live-bets/")
          ? (envelope.games ?? envelope.rows)
          : undefined;
    if (
      !Array.isArray(rows) ||
      !rows.every((row) => isRecord(row) && Object.keys(row).length > 0)
    )
      return unavailable("Missing or malformed report rows");
    count = rows.length;
  }
  if (
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    (meta.returnedCount !== undefined && meta.returnedCount !== count) ||
    (meta.totalCount !== undefined &&
      (typeof meta.totalCount !== "number" ||
        !Number.isSafeInteger(meta.totalCount) ||
        meta.totalCount < count ||
        (meta.complete === true && meta.totalCount !== count)))
  ) {
    return unavailable("Inconsistent report counts");
  }
  if (count > 0) return { status: "VERIFIED_DATA", recordCount: count };
  if (
    meta.complete !== true ||
    envelope.partial === true ||
    envelope.complete === false ||
    (envelope.pendingCount !== undefined && envelope.pendingCount !== 0)
  ) {
    return unavailable("Zero rows without verified coverage");
  }
  return { status: "VERIFIED_ZERO", recordCount: 0 };
}

export interface LiveFeedObject {
  readonly key: string;
  readonly url: string;
  readonly doc: unknown;
  readonly presence: R2ReportPresence;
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
  const fetchImpl = await resolveLiveFeedFetch(options.fetchImpl);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 5_000,
  );
  try {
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
      presence: classifyR2Report(key, doc),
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
