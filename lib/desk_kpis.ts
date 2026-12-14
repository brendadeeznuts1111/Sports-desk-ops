/**
 * The dashboard's headline figures, derived from the artifacts the daemon already serves.
 *
 * The KPI strip used to be literals in the markup (668 agents, 9,435 accounts, $2.79M handle,
 * $10.49M hold) that traced to no capture. Each figure here carries its source, when it was
 * observed and whether that is too old to trust, so a stale capture reads as stale instead of
 * as today's book.
 *
 * Counts and sums only: no login, customer id or agent key leaves this module, which is what lets
 * `/api/kpis` stay public (`aggregate`) while `/api/live-bets` and `/api/live-wagers` stay guarded.
 */

import { isFixtureAgentTreeGraphSource } from "./agent_tree.ts";
import type { LiveBetsArtifact } from "./live_bets.ts";
import { summarizeLiveWagers, type WagerListArtifact } from "./live_wagers.ts";
import { R2_PUBLIC_BASE } from "./r2_staleness.ts";
import { isRecord } from "./shared_primitives.ts";

/** `fixture` is demo data; it is shown so the card is not empty, never as the book. */
export type KpiBasis = "capture" | "paste" | "fixture";

/** Map artifact `source` / `dataSource` strings to KPI basis (`live:` counts as capture). */
export function kpiBasisFromSource(source: string): KpiBasis {
  if (source.startsWith("paste:")) return "paste";
  if (source.startsWith("capture:") || source.startsWith("live:"))
    return "capture";
  // Only a key on the configured mirror is a bridge capture.
  if (source.startsWith("https://")) {
    const url = URL.parse(source);
    if (
      url?.origin === R2_PUBLIC_BASE &&
      !url.username &&
      !url.password &&
      url.pathname !== "/"
    )
      return "capture";
  }
  if (source.startsWith("data/")) return "capture";
  return "fixture";
}

export interface KpiProvenance {
  readonly source: string;
  readonly basis: KpiBasis;
  /** When the data was observed: the artifact's own timestamp, else the file's mtime. */
  readonly asOf: string;
  readonly asOfFrom: "artifact" | "file-mtime";
  readonly ageSeconds: number;
  /** Older than `STALE_AFTER_SECONDS` for its kind. Fixtures are never stale, only fixtures. */
  readonly stale: boolean;
  /** The artifact says it is a subset of what the portal showed. */
  readonly partial: boolean;
}

/** An artifact as read from disk, with the file's mtime for artifacts that record no time. */
export interface KpiInput<T> {
  readonly value: T;
  readonly mtime: Date;
}

export interface AgentTreeNodes {
  /** Input graph path stamped by `build:agent-tree` (`source` on `AgentTreeFile`). */
  readonly source?: string;
  readonly nodes?: Record<string, { readonly t?: string | null }>;
}

/** The part of `data/customer-profiles.json` the strip reads. */
export interface CustomerBookSummary {
  readonly generatedAt: string | null;
  readonly book: string;
  readonly customers: number;
  readonly tickets: number;
  readonly lifetimeNetUsd: number;
  /** Fixture rows the generator excluded; >0 means this artifact publishes no synthetic rows. */
  readonly syntheticRowsExcluded?: number;
  /** Whether the generator read a live wager feed (R2 or captured) for this artifact. */
  readonly liveFeedBacked?: boolean;
  /** At least one of the two profile feeds lacks verified full coverage. */
  readonly liveFeedPartial?: boolean;
}

export interface DeskKpiInputs {
  readonly agentTree: KpiInput<AgentTreeNodes> | null;
  readonly liveBets: KpiInput<LiveBetsArtifact> | null;
  readonly liveWagers: KpiInput<WagerListArtifact> | null;
  readonly customerBook: KpiInput<CustomerBookSummary> | null;
}

export interface DeskKpis {
  readonly agents: {
    readonly total: number;
    /** Node type `A` in the tree. */
    readonly agents: number;
    /** Node type `M` in the tree. */
    readonly masters: number;
    /** Nodes with neither `A` nor `M`; the total is agents + masters + unclassified. */
    readonly unclassified: number;
    readonly provenance: KpiProvenance;
  } | null;
  readonly pending: {
    readonly wagers: number;
    readonly tickets: number;
    readonly wageredCents: number;
    readonly toWinCents: number;
    readonly provenance: KpiProvenance;
  } | null;
  readonly ticker: {
    /** Rows that are not `ALERT` mirrors or `BLOCKED` sentinels; risk and volume cover these. */
    readonly wagers: number;
    /** `ALERT` plus `BLOCKED` rows left out of every ticker figure. */
    readonly excludedRows: number;
    readonly live: number;
    readonly riskCents: number;
    readonly volumeCents: number;
    readonly provenance: KpiProvenance;
  } | null;
  readonly customerBook: {
    readonly customers: number;
    readonly tickets: number;
    /** Customer-side lifetime net: negative means the customers lost to the book. */
    readonly customerNetCents: number;
    readonly provenance: KpiProvenance;
  } | null;
}

/** A pending or ticker capture an hour old no longer describes the open book. */
export const STALE_AFTER_SECONDS = {
  agentTree: 7 * 24 * 3600,
  liveBets: 3600,
  liveWagers: 3600,
} as const;

/** How far a recorded time may run ahead of this host's clock and still be believed. */
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * An artifact's own observation time in ms, or `null` when it is missing, unparseable or in the
 * future: a future time would never go stale and would outrank every real capture.
 */
export function recordedTime(
  recorded: string | null,
  now: Date,
): number | null {
  const parsed = recorded === null ? Number.NaN : Date.parse(recorded);
  return Number.isFinite(parsed) && parsed <= now.getTime() + MAX_FUTURE_SKEW_MS
    ? parsed
    : null;
}

/**
 * How old an artifact is: its own `recorded` time when `recordedTime` accepts it, else the
 * file's mtime. `staleAfterSeconds: null` means never stale.
 */
export function freshness(
  recorded: string | null,
  mtime: Date,
  staleAfterSeconds: number | null,
  now: Date,
): {
  asOf: string;
  asOfFrom: "artifact" | "file-mtime";
  ageSeconds: number;
  stale: boolean;
} {
  const parsed = recordedTime(recorded, now);
  const fromArtifact = parsed !== null;
  const asOfMs = parsed ?? mtime.getTime();
  const ageSeconds = Math.max(0, Math.floor((now.getTime() - asOfMs) / 1000));
  return {
    asOf: new Date(asOfMs).toISOString(),
    asOfFrom: fromArtifact ? "artifact" : "file-mtime",
    ageSeconds,
    stale: staleAfterSeconds !== null && ageSeconds > staleAfterSeconds,
  };
}

function provenance(
  source: string,
  basis: KpiBasis,
  recorded: string | null,
  mtime: Date,
  staleAfterSeconds: number | null,
  partial: boolean,
  now: Date,
): KpiProvenance {
  const fresh = freshness(recorded, mtime, staleAfterSeconds, now);
  return {
    source,
    basis,
    ...fresh,
    stale: basis !== "fixture" && fresh.stale,
    partial,
  };
}

export function deriveDeskKpis(inputs: DeskKpiInputs, now: Date): DeskKpis {
  const { agentTree, liveBets, liveWagers, customerBook } = inputs;

  const agents = (() => {
    if (agentTree === null) return null;
    const nodes = Object.values(agentTree.value.nodes ?? {});
    const graphSource = (agentTree.value.source ?? "").trim();
    const basis: KpiBasis = isFixtureAgentTreeGraphSource(graphSource)
      ? "fixture"
      : "capture";
    const provenanceSource =
      graphSource !== "" ? graphSource : "data/agent-tree.json";
    return {
      total: nodes.length,
      agents: nodes.filter((node) => node.t === "A").length,
      masters: nodes.filter((node) => node.t === "M").length,
      unclassified: nodes.filter((node) => node.t !== "A" && node.t !== "M")
        .length,
      provenance: provenance(
        provenanceSource,
        basis,
        null,
        agentTree.mtime,
        STALE_AFTER_SECONDS.agentTree,
        false,
        now,
      ),
    };
  })();

  const pending = (() => {
    if (liveBets === null) return null;
    const artifact = liveBets.value;
    return {
      wagers: artifact.pendingCount,
      tickets: artifact.games.length,
      wageredCents: artifact.games.reduce((sum, g) => sum + g.wagered, 0),
      toWinCents: artifact.games.reduce((sum, g) => sum + g.toWin, 0),
      provenance: provenance(
        artifact.dataSource,
        kpiBasisFromSource(artifact.dataSource),
        artifact.capturedAt,
        liveBets.mtime,
        STALE_AFTER_SECONDS.liveBets,
        artifact.partial === true,
        now,
      ),
    };
  })();

  const ticker = (() => {
    if (liveWagers === null) return null;
    const { wagers, provenance: filed } = liveWagers.value;
    const summary = summarizeLiveWagers(wagers);
    return {
      wagers: summary.counted,
      excludedRows: summary.excluded.alert + summary.excluded.blocked,
      live: summary.live,
      riskCents: summary.risk,
      volumeCents: summary.volume,
      provenance: provenance(
        filed.source,
        kpiBasisFromSource(filed.source),
        filed.observedAt,
        liveWagers.mtime,
        STALE_AFTER_SECONDS.liveWagers,
        filed.partial,
        now,
      ),
    };
  })();

  // A book that declared and excluded synthetic fixture rows and was built from a live feed is
  // measured data, not a fixture. Older artifacts (and test inputs) stay labelled `fixture`.
  const book = (() => {
    if (customerBook === null) return null;
    const summary = customerBook.value;
    const basis: KpiBasis =
      summary.liveFeedBacked === true &&
      (summary.syntheticRowsExcluded ?? 0) > 0
        ? "capture"
        : "fixture";
    return {
      customers: summary.customers,
      tickets: summary.tickets,
      customerNetCents: Math.round(summary.lifetimeNetUsd * 100),
      provenance: provenance(
        summary.book,
        basis,
        summary.generatedAt,
        customerBook.mtime,
        null,
        summary.liveFeedPartial === true,
        now,
      ),
    };
  })();

  return { agents, pending, ticker, customerBook: book };
}

function finite(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Only the selected feed contributes evidence. Never forward raw failure details to /api/kpis. */
function bookFeedCoverage(feed: unknown): "complete" | "partial" | null {
  if (!isRecord(feed)) return null;
  const { source, presence, complete, totalCount } = feed;
  if (source !== "r2" && source !== "local" && source !== "local-fallback")
    return null;
  // Older builders recorded a successful R2 read without counts or completeness.
  if (
    presence === undefined &&
    complete === undefined &&
    totalCount === undefined
  )
    return source === "r2" ? "partial" : null;
  if (!isRecord(presence)) return null;
  const { status, recordCount } = presence;
  if (typeof recordCount !== "number" || !Number.isSafeInteger(recordCount))
    return null;
  if (status === "VERIFIED_ZERO")
    return complete === true && recordCount === 0 && totalCount === 0
      ? "complete"
      : null;
  if (status !== "VERIFIED_DATA" || recordCount <= 0) return null;
  if (
    totalCount != null &&
    (typeof totalCount !== "number" ||
      !Number.isSafeInteger(totalCount) ||
      totalCount < recordCount)
  )
    return null;
  if (complete === true) return totalCount === recordCount ? "complete" : null;
  return complete == null || complete === false ? "partial" : null;
}

/** Boundary parse for `data/customer-profiles.json`; `null` when the file is not that shape. */
export function readCustomerBookSummary(
  raw: unknown,
): CustomerBookSummary | null {
  if (typeof raw !== "object" || raw === null) return null;
  const file = raw as {
    generatedAt?: unknown;
    source?: {
      book?: unknown;
      syntheticRowsExcluded?: unknown;
      liveFeed?: unknown;
    };
    summary?: {
      customers?: unknown;
      tickets?: unknown;
      lifetimeNetUsd?: unknown;
    };
  };
  if (typeof file.summary !== "object" || file.summary === null) return null;
  const feeds = file.source?.liveFeed;
  const pending = bookFeedCoverage(isRecord(feeds) ? feeds.liveBets : null);
  const ticker = bookFeedCoverage(isRecord(feeds) ? feeds.liveWagers : null);
  const liveFeedBacked = pending !== null || ticker !== null;
  return {
    generatedAt: typeof file.generatedAt === "string" ? file.generatedAt : null,
    book:
      typeof file.source?.book === "string"
        ? file.source.book
        : "data/customer-profiles.json",
    customers: finite(file.summary.customers),
    tickets: finite(file.summary.tickets),
    lifetimeNetUsd: finite(file.summary.lifetimeNetUsd),
    syntheticRowsExcluded: finite(file.source?.syntheticRowsExcluded),
    liveFeedBacked,
    liveFeedPartial:
      liveFeedBacked && (pending !== "complete" || ticker !== "complete"),
  };
}
