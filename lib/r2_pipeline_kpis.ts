/**
 * Public R2 `latest.json` freshness for `/api/kpis.pipeline.r2` — same SLA as `lib/r2_staleness.ts`.
 * Publish age (HEAD Last-Modified) is separate from **data age** (rollup window end).
 */

import {
  parseWeblogAccountCoverage,
  type WeblogAccountCoverage,
} from "./f402_weblog_capture.ts";
import {
  resolveR2ProbeTransport,
  type R2ProbeFetcher,
} from "./r2_probe_fetch.ts";
import {
  BRIDGE_STALENESS_TARGETS,
  evaluateProbe,
  parseLastModified,
  publicUrlFor,
  R2_PUBLIC_BASE,
  type StalenessProbe,
  type StalenessState,
  type StalenessTarget,
} from "./r2_staleness.ts";

/**
 * The transport moved to `lib/r2_probe_fetch.ts` so the alerter and the live-feed reader use the
 * same one; the name stays for callers and tests written against this module.
 */
export { createR2S3ProbeFetcher as createR2PipelineS3Fetcher } from "./r2_probe_fetch.ts";

/** Data older than this is surfaced as `dataStale` (distinct from publish SLA stale). */
export const R2_DATA_STALE_SECONDS = 86_400;

export interface R2PipelineSinkKpi {
  readonly accountCoverage?: WeblogAccountCoverage | null;
  readonly lastModified: string | null;
  /** Age of the published `latest.json` pointer (publish / Last-Modified). */
  readonly ageSeconds: number | null;
  readonly stale: boolean;
  readonly state: StalenessState;
  readonly reason: string;
  /** Age of the covered data window end (`window.toMs`, epoch end, or observedEnd). */
  readonly dataAgeSeconds: number | null;
  readonly dataStale: boolean;
  readonly dataWindowToMs: number | null;
}

export type R2PipelineKpis = Readonly<Record<string, R2PipelineSinkKpi>>;

/** Injectable for tests (avoids requiring full Bun `fetch` surface). */
export type R2PipelineFetcher = R2ProbeFetcher;

/** @deprecated Use {@link R2PipelineFetcher}. */
export type R2HeadFetcher = R2PipelineFetcher;

const SINK_ID = (key: string) => key.replace(/\/latest\.json$/, "");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Best-effort end-of-window ms from a rollup body or inline latest artifact. */
export function parseDataWindowEndMs(value: unknown): number | null {
  if (!isRecord(value)) return null;
  const window = value.window;
  if (isRecord(window)) {
    if (typeof window.toMs === "number" && Number.isFinite(window.toMs)) {
      return window.toMs;
    }
    const observedEnd = window.observedEnd;
    if (typeof observedEnd === "string" && observedEnd.trim() !== "") {
      const ms = Date.parse(observedEnd);
      if (Number.isFinite(ms)) return ms;
    }
    if (
      typeof window.toEpochSec === "number" &&
      Number.isFinite(window.toEpochSec)
    ) {
      return window.toEpochSec * 1000;
    }
    if (typeof window.to === "number" && Number.isFinite(window.to)) {
      return window.to < 1e12 ? window.to * 1000 : window.to;
    }
  }
  const maxEpochMs =
    value.data_window_max_epoch_ms ?? value.dataWindowMaxEpochMs;
  if (typeof maxEpochMs === "number" && Number.isFinite(maxEpochMs)) {
    return maxEpochMs;
  }
  const generatedAt = value.generatedAt ?? value.capturedAt;
  if (typeof generatedAt === "string" && generatedAt.trim() !== "") {
    const ms = Date.parse(generatedAt);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function artifactUrlFromPointer(pointer: unknown): string | null {
  if (!isRecord(pointer)) return null;
  const key = pointer.key;
  if (typeof key !== "string" || key.trim() === "") return null;
  const trimmed = key.replace(/^\/+/, "");
  return `${R2_PUBLIC_BASE}/${trimmed}`;
}

async function readJsonBody(
  url: string,
  fetchImpl: R2PipelineFetcher,
): Promise<unknown | null> {
  try {
    const response = await fetchImpl(url, { method: "GET" });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch (err) {
    console.warn(
      "[r2_pipeline_kpis] failed to fetch or parse R2 KPI JSON object:",
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

async function resolvePipelineDataEvidence(
  target: StalenessTarget,
  fetchImpl: R2PipelineFetcher,
): Promise<{
  windowToMs: number | null;
  accountCoverage: WeblogAccountCoverage | null;
}> {
  const latestUrl = publicUrlFor(target);
  const latest = await readJsonBody(latestUrl, fetchImpl);
  if (latest === null) return { windowToMs: null, accountCoverage: null };

  const inlineEnd = parseDataWindowEndMs(latest);
  const artifactUrl = artifactUrlFromPointer(latest);
  if (artifactUrl === null)
    return {
      windowToMs: inlineEnd,
      accountCoverage: parseWeblogAccountCoverage(
        isRecord(latest) ? latest.coverage : null,
      ),
    };

  const rollup = await readJsonBody(artifactUrl, fetchImpl);
  return {
    windowToMs: parseDataWindowEndMs(rollup) ?? inlineEnd,
    accountCoverage: parseWeblogAccountCoverage(
      isRecord(rollup) ? rollup.coverage : null,
    ),
  };
}

function applyDataAge(
  kpi: R2PipelineSinkKpi,
  windowToMs: number | null,
  nowMs: number,
): R2PipelineSinkKpi {
  if (windowToMs === null || !Number.isFinite(windowToMs)) {
    return {
      ...kpi,
      dataAgeSeconds: null,
      dataStale: false,
      dataWindowToMs: null,
    };
  }
  const ageSeconds = Math.max(0, Math.round((nowMs - windowToMs) / 1000));
  return {
    ...kpi,
    dataWindowToMs: windowToMs,
    dataAgeSeconds: ageSeconds,
    dataStale: ageSeconds > R2_DATA_STALE_SECONDS,
  };
}

export async function probeR2PipelineKpis(
  now: Date = new Date(),
  fetchImpl?: R2PipelineFetcher,
): Promise<R2PipelineKpis> {
  const { fetch: resolvedFetch } = await resolveR2ProbeTransport(fetchImpl);
  const nowMs = now.getTime();
  const out: Record<string, R2PipelineSinkKpi> = {};
  await Promise.all(
    BRIDGE_STALENESS_TARGETS.map(async (target) => {
      const url = publicUrlFor(target);
      const [probe, evidence] = await Promise.all([
        (async (): Promise<StalenessProbe> => {
          try {
            const response = await resolvedFetch(url, {
              method: "HEAD" as const,
            });
            return {
              target,
              status: response.status,
              lastModifiedMs: parseLastModified(
                response.headers.get("last-modified"),
              ),
            };
          } catch (err) {
            return {
              target,
              status: 0,
              lastModifiedMs: null,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        })(),
        resolvePipelineDataEvidence(target, resolvedFetch),
      ]);
      const verdict = evaluateProbe(probe, nowMs);
      const base: R2PipelineSinkKpi = {
        lastModified:
          probe.lastModifiedMs === null
            ? null
            : new Date(probe.lastModifiedMs).toISOString(),
        ageSeconds:
          verdict.ageMs === null ? null : Math.round(verdict.ageMs / 1000),
        // Any non-fresh state means the pointer is not trustworthy; deriving it this way
        // keeps a future state from silently reading as healthy.
        stale: verdict.state !== "fresh",
        state: verdict.state,
        reason: verdict.reason,
        dataAgeSeconds: null,
        dataStale: false,
        dataWindowToMs: null,
      };
      out[SINK_ID(target.key)] = applyDataAge(
        {
          ...base,
          ...(SINK_ID(target.key) === "f402-weblog"
            ? { accountCoverage: evidence.accountCoverage }
            : {}),
        },
        evidence.windowToMs,
        nowMs,
      );
    }),
  );
  return out;
}
