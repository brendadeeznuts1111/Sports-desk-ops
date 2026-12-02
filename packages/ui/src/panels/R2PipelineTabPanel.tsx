import { resolveDaemon4020State } from "@sportsdesk-ops/contracts";
import { copyText } from "../clipboard.ts";
import type React from "react";
import { useState } from "react";
import { styles } from "../dashboard_styles.ts";
import type {
  R2PipelineApiResponse,
  R2PipelineHistoryApiResponse,
  R2SinkDetail,
  R2SinkHistory,
  R2SinkHistorySample,
} from "../types.ts";
import { formatBytesDecimal } from "../format_bytes.ts";

export interface R2PipelineTabPanelProps {
  readonly data: R2PipelineApiResponse | null;
  /**
   * Process-local freshness series from `/api/r2/pipeline/history`. Optional:
   * without it the cards render their SLA math but no trend block.
   */
  readonly history?: R2PipelineHistoryApiResponse | null;
  readonly historyError?: string | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRefresh: (force?: boolean) => void;
  readonly onVerifyTickets?: (dryRun?: boolean) => void;
  readonly verifyingTickets?: boolean;
  readonly verifyTicketsError?: string | null;
}

function formatAge(ageSeconds: number | null): string {
  if (ageSeconds === null || !Number.isFinite(ageSeconds)) return "—";
  if (ageSeconds < 60) return `${ageSeconds}s`;
  if (ageSeconds < 3600) return `${Math.floor(ageSeconds / 60)}m`;
  if (ageSeconds < 86400) return `${(ageSeconds / 3600).toFixed(1)}h`;
  return `${(ageSeconds / 86400).toFixed(1)}d`;
}

function formatSla(slaSeconds: number): string {
  if (slaSeconds < 3600) return `${Math.round(slaSeconds / 60)}m`;
  return `${(slaSeconds / 3600).toFixed(0)}h`;
}

/**
 * One line under the publish age: when the breach began, or how long the sink has
 * left. Text only — no numbers are derived here that the payload does not carry.
 */
function slaTimingLine(sink: R2SinkDetail): string {
  const sla = sink.sla;
  if (!sla || typeof sla.utilizationPct !== "number") return "SLA n/a";
  const pct = `${sla.utilizationPct.toLocaleString()}% of SLA`;
  if ((sla.breachSeconds ?? 0) > 0) {
    const since = sla.breachStartedAt
      ? `${sla.breachStartedAt.slice(11, 16)}Z`
      : "unknown";
    return `overdue since ${since} · ${pct}`;
  }
  if (typeof sla.remainingSeconds === "number") {
    return `renews in ${formatAge(sla.remainingSeconds)} · ${pct}`;
  }
  return pct;
}

function formatUsdCents(cents: number): string {
  const usd = cents / 100;
  return usd.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: Math.abs(usd) >= 100 ? 0 : 2,
  });
}

const SPARK_WIDTH = 150;
const SPARK_HEIGHT = 30;

/**
 * Publish-age sparkline for one sink. The dashed rule is the SLA; the solid line
 * is the recorded age on the same scale, so "above the line" is overdue. Fewer
 * than two numeric samples render nothing (a single dot is not a trend).
 */
function SlaSparkline({
  samples,
  slaSeconds,
}: {
  readonly samples: readonly R2SinkHistorySample[];
  readonly slaSeconds: number;
}): React.ReactElement | null {
  const points = samples.filter(
    (sample): sample is R2SinkHistorySample & { ageSeconds: number } =>
      sample.ageSeconds !== null && Number.isFinite(sample.ageSeconds),
  );
  if (points.length < 2) return null;
  const maxAge = Math.max(1, slaSeconds, ...points.map((p) => p.ageSeconds));
  const x = (index: number): number =>
    (index / (points.length - 1)) * SPARK_WIDTH;
  const y = (ageSeconds: number): number =>
    SPARK_HEIGHT - Math.min(1, ageSeconds / maxAge) * SPARK_HEIGHT;
  const last = points[points.length - 1]!;
  const tone =
    last.ageSeconds > slaSeconds
      ? "var(--sd-palette-red-400)"
      : "var(--sd-state-ok)";
  const polyline = points
    .map((p, i) => `${x(i).toFixed(1)},${y(p.ageSeconds).toFixed(1)}`)
    .join(" ");
  return (
    <svg
      width={SPARK_WIDTH}
      height={SPARK_HEIGHT}
      role="img"
      aria-label={`Publish age trend over ${points.length} samples, SLA ${formatSla(slaSeconds)}`}
      style={{ display: "block", overflow: "visible" }}
    >
      <line
        x1={0}
        y1={y(slaSeconds).toFixed(1)}
        x2={SPARK_WIDTH}
        y2={y(slaSeconds).toFixed(1)}
        stroke="var(--sd-state-warn)"
        strokeDasharray="3 3"
        strokeWidth={1}
      />
      <polyline points={polyline} fill="none" stroke={tone} strokeWidth={1.5} />
      <circle
        cx={x(points.length - 1)}
        cy={y(last.ageSeconds)}
        r={2.2}
        fill={tone}
      />
    </svg>
  );
}

/** Age direction between the first and last numeric sample. */
function describeSlaTrend(
  samples: readonly R2SinkHistorySample[],
): "rising" | "falling" | "steady" | null {
  const ages = samples
    .map((sample) => sample.ageSeconds)
    .filter((age): age is number => age !== null && Number.isFinite(age));
  if (ages.length < 2) return null;
  const delta = ages[ages.length - 1]! - ages[0]!;
  if (delta > 60) return "rising";
  if (delta < -60) return "falling";
  return "steady";
}

interface BlockerGroup {
  readonly key: string;
  readonly headline: string;
  readonly detail: string;
  readonly suggestedCommand: string;
  readonly sinkIds: string[];
  readonly urgentAuth: boolean;
}

function collectBlockerGroups(
  sinks: readonly R2SinkDetail[],
): readonly BlockerGroup[] {
  const groups: BlockerGroup[] = [];
  const indexByKey: Record<string, number> = Object.create(null);

  for (const sink of sinks) {
    const diag = sink.diagnostic;
    if (!diag) continue;
    const key = `${diag.blockerClass}::${diag.suggestedCommand}`;
    const existingIdx = indexByKey[key];
    if (existingIdx !== undefined) {
      groups[existingIdx]!.sinkIds.push(sink.id);
      continue;
    }
    const urgentAuth =
      diag.blockerClass === "f402_auth_expired" ||
      diag.blockerClass === "gslive_auth_expired" ||
      diag.blockerClass === "sanitization_guard";
    indexByKey[key] = groups.length;
    groups.push({
      key,
      headline: diag.headline,
      detail: diag.detail,
      suggestedCommand: diag.suggestedCommand,
      sinkIds: [sink.id],
      urgentAuth,
    });
  }
  return groups;
}

const SECTION_CARD_STYLE: React.CSSProperties = {
  borderRadius: "8px",
  padding: "14px 16px",
  backgroundColor: "rgba(15, 23, 42, 0.9)",
  border: "1px solid var(--sd-palette-slate-700)",
  display: "flex",
  flexDirection: "column",
  gap: "12px",
};

const METRIC_BOX_STYLE: React.CSSProperties = {
  padding: "6px 8px",
  borderRadius: "5px",
  backgroundColor: "rgba(30, 41, 59, 0.55)",
  border: "1px solid rgba(51, 65, 85, 0.7)",
};

const DAEMON_LINK_PILL_STYLE: React.CSSProperties = {
  ...styles.actionBtn,
  padding: "4px 10px",
  fontSize: "11px",
  textDecoration: "none",
  backgroundColor: "rgba(56, 189, 248, 0.12)",
  border: "1px solid rgba(56, 189, 248, 0.35)",
  color: "var(--sd-state-accent)",
};

function stateBadgeColors(state: R2SinkDetail["state"]): {
  readonly fg: string;
  readonly bg: string;
  readonly border: string;
  readonly label: string;
} {
  if (state === "fresh") {
    return {
      fg: "var(--sd-state-ok)",
      bg: "rgba(34, 197, 94, 0.16)",
      border: "var(--sd-palette-green-500)",
      label: "🟢 FRESH",
    };
  }
  if (state === "stale") {
    return {
      fg: "var(--sd-palette-amber-400)",
      bg: "rgba(245, 158, 11, 0.16)",
      border: "var(--sd-state-warn)",
      label: "🟠 STALE",
    };
  }
  if (state === "missing") {
    return {
      fg: "var(--sd-palette-red-400)",
      bg: "rgba(239, 68, 68, 0.16)",
      border: "var(--sd-palette-red-500)",
      label: "🔴 MISSING (404)",
    };
  }
  return {
    fg: "var(--sd-palette-red-400)",
    bg: "rgba(239, 68, 68, 0.16)",
    border: "var(--sd-palette-red-500)",
    label: "🔴 ERROR",
  };
}

export function R2PipelineTabPanel({
  data,
  history = null,
  historyError = null,
  loading,
  error,
  onRefresh,
  onVerifyTickets,
  verifyingTickets = false,
  verifyTicketsError = null,
}: R2PipelineTabPanelProps): React.ReactElement {
  const [copiedCmdId, setCopiedCmdId] = useState<string | null>(null);
  const automations = data?.automations;
  const ticketVerify = automations?.ticketVerification ?? null;

  const daemon = data?.daemon4020;
  const blockerGroups = collectBlockerGroups(data?.sinks ?? []);
  const historySeriesById = new Map<string, R2SinkHistory>();
  for (const series of history?.sinks ?? []) {
    historySeriesById.set(series.id, series);
  }
  // Worst breach first; the backend keeps target order for machine consumers.
  const orderedSinks = [...(data?.sinks ?? [])].sort(
    (a, b) => (b.sla?.breachSeconds ?? 0) - (a.sla?.breachSeconds ?? 0),
  );
  const breachedSinks = orderedSinks.filter(
    (sink) => (sink.sla?.breachSeconds ?? 0) > 0,
  );
  const worstBreachSink = breachedSinks[0] ?? null;
  const authWarnings: string[] = [];
  if (daemon?.auth?.f402 && daemon.auth.f402.status !== "ok") {
    authWarnings.push(`F402 auth ${daemon.auth.f402.status}`);
  }
  if (daemon?.auth?.gslive && daemon.auth.gslive.status !== "ok") {
    authWarnings.push(`GSLive auth ${daemon.auth.gslive.status}`);
  }
  const failedBridgeJobs = (automations?.bridgeJobs ?? []).filter((j) => !j.ok);
  const daemonState = resolveDaemon4020State(daemon);
  const daemonBannerColor =
    daemonState === "online"
      ? "var(--sd-state-ok)"
      : daemonState === "degraded"
        ? "var(--sd-palette-amber-400)"
        : "var(--sd-palette-amber-400)";
  const daemonBannerBorder =
    daemonState === "online"
      ? "var(--sd-palette-green-500)"
      : "var(--sd-state-warn)";
  const daemonBannerLabel =
    daemonState === "online"
      ? `● SportsDesk Daemon :4020 Online (${daemon?.latencyMs ?? 1}ms)`
      : daemonState === "degraded"
        ? `◐ SportsDesk Daemon :4020 Reachable — ${daemon?.operationalStatus === "down" ? "Auth Down" : "Degraded"} (${daemon?.latencyMs ?? 1}ms)`
        : "○ SportsDesk Daemon :4020 Offline (Standalone :4022 fallback active)";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      {/* Top R2 Overview & Signal Honesty Note */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          padding: "12px 16px",
          borderRadius: "8px",
          backgroundColor: "rgba(30, 41, 59, 0.85)",
          border: "1px solid var(--sd-palette-slate-700)",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                fontWeight: 700,
                fontSize: "14px",
                color: "var(--sd-palette-slate-50)",
              }}
            >
              ☁️ Cloudflare R2 Public Pipeline & Rollup Dereferencer
            </span>
            {data && (
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "999px",
                  fontSize: "11px",
                  fontWeight: 700,
                  color:
                    data.overallStatus === "fresh"
                      ? "var(--sd-state-ok)"
                      : data.overallStatus === "stale"
                        ? "var(--sd-palette-amber-400)"
                        : "var(--sd-palette-red-400)",
                  backgroundColor:
                    data.overallStatus === "fresh"
                      ? "rgba(34, 197, 94, 0.15)"
                      : "rgba(245, 158, 11, 0.15)",
                  border: `1px solid ${
                    data.overallStatus === "fresh"
                      ? "var(--sd-palette-green-500)"
                      : "var(--sd-state-warn)"
                  }`,
                }}
              >
                {data.freshCount}/{data.totalCount} Sinks Within SLA (
                {data.overallStatus.toUpperCase()})
              </span>
            )}
            {data && breachedSinks.length > 0 && (
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "999px",
                  fontSize: "11px",
                  fontWeight: 700,
                  color: "var(--sd-palette-red-300)",
                  backgroundColor: "rgba(239, 68, 68, 0.14)",
                  border: "1px solid var(--sd-palette-red-500)",
                }}
              >
                ⏱ {breachedSinks.length} Overdue · Worst{" "}
                {formatAge(worstBreachSink?.sla?.breachSeconds ?? null)}
                {worstBreachSink ? ` (${worstBreachSink.label})` : ""}
              </span>
            )}
            {data && data.dataStaleKeys.length > 0 && (
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "999px",
                  fontSize: "11px",
                  fontWeight: 700,
                  color: "var(--sd-palette-red-400)",
                  backgroundColor: "rgba(239, 68, 68, 0.14)",
                  border: "1px solid var(--sd-palette-red-500)",
                }}
              >
                ⚠️ {data.dataStaleKeys.length}/{data.totalCount} Data Windows
                &gt;24h
              </span>
            )}
          </div>
          <div style={{ fontSize: "11px", color: "var(--sd-text-muted)" }}>
            ADR #78 Signal Honesty: <b>Publish Age</b> (`Last-Modified` on{" "}
            <code>latest.json</code>) is tracked separately from{" "}
            <b>Data-Window Age</b> (covered event timestamps inside each
            rollup). Bucket:{" "}
            <code>
              {data?.bucketPublicBase ??
                "https://pub-d061f943df0e4477ba7ff200721eddb1.r2.dev"}
            </code>
          </div>
        </div>
        <button
          type="button"
          style={styles.actionBtn}
          onClick={() => onRefresh(true)}
          disabled={loading}
        >
          {loading ? "Probing R2..." : "🔄 Force R2 Probe"}
        </button>
      </div>

      {error && (
        <div
          style={{
            padding: "10px 14px",
            borderRadius: "8px",
            border: "1px solid var(--sd-palette-red-500)",
            backgroundColor: "rgba(239, 68, 68, 0.14)",
            color: "var(--sd-palette-red-300)",
            fontSize: "12px",
          }}
        >
          ⚠️ R2 Pipeline probe error: {error}
        </div>
      )}

      {historyError && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: "8px",
            border: "1px solid var(--sd-state-warn)",
            backgroundColor: "rgba(245, 158, 11, 0.12)",
            color: "var(--sd-palette-amber-300)",
            fontSize: "11px",
          }}
        >
          ⏱ Freshness history unavailable: {historyError} — SLA breach badges
          below still come from the live probe.
        </div>
      )}

      {/* :4020 Companion Daemon Health & Quick Links */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          padding: "10px 14px",
          borderRadius: "8px",
          backgroundColor: "rgba(15, 23, 42, 0.9)",
          border: `1px solid ${daemonBannerBorder}`,
          fontSize: "12px",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "10px",
            flexWrap: "wrap",
          }}
        >
          <span
            style={{
              fontWeight: 700,
              color: daemonBannerColor,
            }}
          >
            {daemonBannerLabel}
          </span>
          {daemon?.reason && daemonState !== "online" && (
            <span style={{ color: "var(--sd-text-muted)" }}>
              ({daemon.reason})
            </span>
          )}
          {authWarnings.map((warning) => (
            <span
              key={warning}
              style={{
                padding: "1px 7px",
                borderRadius: "999px",
                fontSize: "10px",
                fontWeight: 700,
                color: "var(--sd-palette-red-300)",
                backgroundColor: "rgba(239, 68, 68, 0.14)",
                border: "1px solid var(--sd-palette-red-500)",
                whiteSpace: "nowrap",
              }}
            >
              {warning}
            </span>
          ))}
        </div>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          <a
            href="/live-bets"
            target="_blank"
            rel="noreferrer"
            style={DAEMON_LINK_PILL_STYLE}
          >
            📈 Live Bets / Scoreboard ↗
          </a>
          <a
            href="/graph"
            target="_blank"
            rel="noreferrer"
            style={DAEMON_LINK_PILL_STYLE}
          >
            🕸️ Hierarchy Graph ↗
          </a>
          <a
            href="/status"
            target="_blank"
            rel="noreferrer"
            style={DAEMON_LINK_PILL_STYLE}
          >
            🩺 Ops Status ↗
          </a>
        </div>
      </div>

      {blockerGroups.length > 0 && (
        <div
          style={{
            ...SECTION_CARD_STYLE,
            borderColor: "var(--sd-state-warn)",
            backgroundColor: "rgba(69, 26, 3, 0.28)",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "8px",
            }}
          >
            <span
              style={{
                fontWeight: 700,
                fontSize: "13px",
                color: "var(--sd-palette-amber-400)",
              }}
            >
              🛠️ Pipeline Root-Cause &amp; Auth Remediation Triage (
              {blockerGroups.length} active{" "}
              {blockerGroups.length === 1 ? "blocker" : "blockers"})
            </span>
          </div>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "8px",
            }}
          >
            {blockerGroups.map((group) => (
              <div
                key={group.key}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  flexWrap: "wrap",
                  gap: "10px",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  backgroundColor: "rgba(15, 23, 42, 0.78)",
                  border: `1px solid ${group.urgentAuth ? "var(--sd-palette-red-500)" : "var(--sd-state-warn)"}`,
                  fontSize: "11px",
                }}
              >
                <div style={{ flex: "1 1 340px", minWidth: 0 }}>
                  <div
                    style={{
                      fontWeight: 700,
                      color: group.urgentAuth
                        ? "var(--sd-palette-red-300)"
                        : "var(--sd-palette-amber-200)",
                    }}
                  >
                    {group.headline} · Sinks: {group.sinkIds.join(", ")}
                  </div>
                  <div
                    style={{
                      color: "var(--sd-text-secondary)",
                      marginTop: "3px",
                      fontFamily: "var(--sd-font-mono)",
                      wordBreak: "break-word",
                    }}
                  >
                    {group.detail}
                  </div>
                </div>
                <button
                  type="button"
                  style={{
                    ...styles.actionBtn,
                    padding: "4px 8px",
                    fontSize: "11px",
                    fontFamily: "var(--sd-font-mono)",
                    maxWidth: "100%",
                  }}
                  onClick={() => {
                    void copyText(group.suggestedCommand);
                    setCopiedCmdId(`blocker:${group.key}`);
                    setTimeout(() => setCopiedCmdId(null), 1800);
                  }}
                >
                  {copiedCmdId === `blocker:${group.key}`
                    ? "✓ Copied Fix CLI"
                    : `📋 ${group.suggestedCommand}`}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 4 R2 Bridge Sink Cards */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(420px, 1fr))",
          gap: "16px",
        }}
      >
        {orderedSinks.map((sink) => {
          const badge = stateBadgeColors(sink.state);
          const series = historySeriesById.get(sink.id);
          const trend = series ? describeSlaTrend(series.samples) : null;
          return (
            <div
              key={sink.id}
              style={{
                ...styles.tableCard,
                padding: "16px",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: "10px",
                }}
              >
                <div>
                  <div
                    style={{
                      fontSize: "15px",
                      fontWeight: 700,
                      color: "var(--sd-palette-slate-50)",
                    }}
                  >
                    {sink.label}
                  </div>
                  <div
                    style={{
                      fontSize: "11px",
                      color: "var(--sd-text-muted)",
                      marginTop: "2px",
                    }}
                  >
                    {sink.description}
                  </div>
                </div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    flexWrap: "wrap",
                  }}
                >
                  {sink.dataStale && (
                    <span
                      style={{
                        padding: "3px 7px",
                        borderRadius: "999px",
                        fontSize: "10px",
                        fontWeight: 700,
                        color: "var(--sd-palette-red-300)",
                        backgroundColor: "rgba(239, 68, 68, 0.16)",
                        border: "1px solid var(--sd-palette-red-500)",
                        whiteSpace: "nowrap",
                      }}
                    >
                      ⚠️ DATA &gt;24H
                    </span>
                  )}
                  {(sink.sla?.breachSeconds ?? 0) > 0 && (
                    <span
                      style={{
                        padding: "3px 7px",
                        borderRadius: "999px",
                        fontSize: "10px",
                        fontWeight: 700,
                        color: "var(--sd-palette-red-300)",
                        backgroundColor: "rgba(239, 68, 68, 0.16)",
                        border: "1px solid var(--sd-palette-red-500)",
                        whiteSpace: "nowrap",
                      }}
                      title={`Published ${formatAge(sink.sla?.breachSeconds ?? null)} past its ${formatSla(sink.slaSeconds)} SLA`}
                    >
                      ⏱ OVERDUE {formatAge(sink.sla?.breachSeconds ?? null)}
                    </span>
                  )}
                  <span
                    style={{
                      padding: "3px 8px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 700,
                      color: badge.fg,
                      backgroundColor: badge.bg,
                      border: `1px solid ${badge.border}`,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {badge.label}
                  </span>
                </div>
              </div>

              {/* Publish Age vs Data Window Age */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                  gap: "8px",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  backgroundColor: "rgba(15, 23, 42, 0.7)",
                  fontSize: "11px",
                }}
              >
                <div>
                  <div style={{ color: "var(--sd-palette-slate-500)" }}>
                    Publish Age (SLA {formatSla(sink.slaSeconds)})
                  </div>
                  <div
                    style={{
                      fontWeight: 700,
                      color: sink.stale
                        ? "var(--sd-palette-amber-400)"
                        : "var(--sd-state-ok)",
                    }}
                  >
                    {formatAge(sink.ageSeconds)}
                  </div>
                  <div
                    style={{
                      fontSize: "10px",
                      color: "var(--sd-palette-slate-500)",
                    }}
                  >
                    {slaTimingLine(sink)}
                  </div>
                </div>
                <div>
                  <div style={{ color: "var(--sd-palette-slate-500)" }}>
                    Data Window Age (#78)
                  </div>
                  <div
                    style={{
                      fontWeight: 700,
                      color: sink.dataStale
                        ? "var(--sd-palette-red-400)"
                        : "var(--sd-palette-slate-200)",
                    }}
                  >
                    {formatAge(sink.dataAgeSeconds)}
                    {sink.dataStale ? " · ⚠️ >24H" : ""}
                  </div>
                </div>
                <div>
                  <div style={{ color: "var(--sd-palette-slate-500)" }}>
                    Last-Modified
                  </div>
                  <div
                    style={{
                      fontWeight: 600,
                      color: "var(--sd-text-secondary)",
                    }}
                  >
                    {sink.lastModified
                      ? new Date(sink.lastModified).toISOString().slice(0, 16) +
                        "Z"
                      : "—"}
                  </div>
                </div>
              </div>

              {history && series && (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                    padding: "8px 10px",
                    borderRadius: "6px",
                    backgroundColor: "rgba(15, 23, 42, 0.7)",
                    border: "1px solid rgba(51, 65, 85, 0.7)",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: "6px",
                      fontSize: "11px",
                    }}
                  >
                    <span style={{ color: "var(--sd-text-muted)" }}>
                      Freshness Trend · process-local
                    </span>
                    <span
                      style={{
                        fontWeight: 600,
                        color: "var(--sd-text-secondary)",
                      }}
                    >
                      {series.samples.length >= 2
                        ? `${trend ?? "steady"} · ${series.samples.length} samples`
                        : series.samples.length === 1
                          ? "1 sample"
                          : "no samples yet"}
                    </span>
                  </div>
                  <SlaSparkline
                    samples={series.samples}
                    slaSeconds={sink.slaSeconds}
                  />
                  <div
                    style={{
                      fontSize: "10px",
                      color: "var(--sd-palette-slate-500)",
                    }}
                  >
                    dashed line = {formatSla(sink.slaSeconds)} publish SLA
                    (above it = overdue) · oldest sample{" "}
                    {history.sampledSince
                      ? `${history.sampledSince.slice(11, 16)}Z`
                      : "—"}{" "}
                    · resets when the dashboard server restarts
                  </div>
                </div>
              )}

              {(sink.reason || sink.sha256 || sink.contentLength !== null) && (
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: "6px",
                    fontSize: "11px",
                    color: "var(--sd-text-muted)",
                  }}
                >
                  <span>{sink.reason ?? ""}</span>
                  <span style={{ fontFamily: "var(--sd-font-mono)" }}>
                    {sink.contentLength !== null
                      ? formatBytesDecimal(sink.contentLength)
                      : ""}
                    {sink.contentLength !== null && sink.sha256 ? " · " : ""}
                    {sink.sha256 ? `sha256:${sink.sha256.slice(0, 12)}` : ""}
                  </span>
                </div>
              )}

              {sink.diagnostic && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    backgroundColor: "rgba(127, 29, 29, 0.22)",
                    border: "1px solid rgba(239, 68, 68, 0.65)",
                    fontSize: "11px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                  }}
                >
                  <div
                    style={{
                      fontWeight: 700,
                      color: "var(--sd-palette-red-300)",
                    }}
                  >
                    {sink.diagnostic.headline}
                    {sink.diagnostic.failedJobIds.length > 0
                      ? ` (${sink.diagnostic.failedJobIds.join(", ")})`
                      : ""}
                  </div>
                  <div
                    style={{
                      color: "var(--sd-palette-slate-200)",
                      fontFamily: "var(--sd-font-mono)",
                      wordBreak: "break-word",
                    }}
                  >
                    {sink.diagnostic.detail}
                  </div>
                </div>
              )}

              {/* Dereferenced Rollup Metrics */}
              {sink.metrics.length > 0 && (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                    gap: "8px",
                    fontSize: "12px",
                  }}
                >
                  {sink.metrics.map((m) => (
                    <div
                      key={m.label}
                      style={{
                        padding: "6px 8px",
                        borderRadius: "5px",
                        backgroundColor: "rgba(30, 41, 59, 0.55)",
                        border: "1px solid rgba(51, 65, 85, 0.7)",
                      }}
                    >
                      <div
                        style={{
                          fontSize: "10px",
                          color: "var(--sd-text-muted)",
                        }}
                      >
                        {m.label}
                      </div>
                      <div
                        style={{
                          fontWeight: 600,
                          color: "var(--sd-text-primary)",
                          wordBreak: "break-word",
                        }}
                      >
                        {m.value}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Direct Links + CLI Remediation */}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "8px",
                  borderTop: "1px solid var(--sd-palette-slate-700)",
                  paddingTop: "10px",
                  fontSize: "11px",
                }}
              >
                <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
                  <a
                    href={sink.publicUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      color: "var(--sd-state-accent)",
                      textDecoration: "none",
                      fontWeight: 600,
                    }}
                  >
                    {sink.key} ↗
                  </a>
                  {sink.resolvedRollupUrl && (
                    <a
                      href={sink.resolvedRollupUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{
                        color: "var(--sd-state-ok)",
                        textDecoration: "none",
                        fontWeight: 600,
                      }}
                    >
                      {sink.resolvedRollupKey} ↗
                    </a>
                  )}
                </div>
                <button
                  type="button"
                  style={{
                    ...styles.actionBtn,
                    padding: "3px 8px",
                    fontSize: "11px",
                    fontFamily: "var(--sd-font-mono)",
                  }}
                  onClick={() => {
                    void copyText(sink.remediationCommand);
                    setCopiedCmdId(sink.id);
                    setTimeout(() => setCopiedCmdId(null), 1800);
                  }}
                  title="Copy refresh command to clipboard"
                >
                  {copiedCmdId === sink.id
                    ? "✓ Copied CLI"
                    : `📋 ${sink.remediationCommand}`}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* GSLive Ticket Verification & Secret Redaction Canary */}
      {(automations !== undefined || onVerifyTickets !== undefined) && (
        <div style={SECTION_CARD_STYLE}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "10px",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
              }}
            >
              <span
                style={{
                  fontWeight: 700,
                  fontSize: "13px",
                  color: "var(--sd-palette-slate-50)",
                }}
              >
                🎫 GSLive Ticket Verification &amp; #private Redaction Canary
              </span>
              {ticketVerify && (
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 700,
                    color:
                      ticketVerify.canaryPassed && ticketVerify.clientSealed
                        ? "var(--sd-state-ok)"
                        : "var(--sd-palette-red-400)",
                    backgroundColor:
                      ticketVerify.canaryPassed && ticketVerify.clientSealed
                        ? "rgba(34, 197, 94, 0.14)"
                        : "rgba(239, 68, 68, 0.14)",
                    border: `1px solid ${
                      ticketVerify.canaryPassed && ticketVerify.clientSealed
                        ? "var(--sd-palette-green-500)"
                        : "var(--sd-palette-red-500)"
                    }`,
                  }}
                >
                  {ticketVerify.canaryPassed && ticketVerify.clientSealed
                    ? `CANARY PASS · ${ticketVerify.mode.toUpperCase()}`
                    : "CANARY FAIL"}
                </span>
              )}
            </div>
            <div
              style={{
                display: "flex",
                gap: "8px",
                alignItems: "center",
                flexWrap: "wrap",
              }}
            >
              {onVerifyTickets && (
                <button
                  type="button"
                  style={{
                    ...styles.actionBtn,
                    padding: "4px 10px",
                    fontSize: "11px",
                    cursor: verifyingTickets ? "wait" : "pointer",
                  }}
                  disabled={verifyingTickets}
                  onClick={() => onVerifyTickets(true)}
                >
                  {verifyingTickets ? "Verifying…" : "▶ Run Dry-Run Verify"}
                </button>
              )}
              <button
                type="button"
                style={{
                  ...styles.actionBtn,
                  padding: "4px 8px",
                  fontSize: "11px",
                  fontFamily: "var(--sd-font-mono)",
                }}
                onClick={() => {
                  void copyText("bun run verify:gslive-tickets -- --dry-run");
                  setCopiedCmdId("verify-gslive-tickets");
                  setTimeout(() => setCopiedCmdId(null), 1800);
                }}
              >
                {copiedCmdId === "verify-gslive-tickets"
                  ? "✓ Copied CLI"
                  : "📋 bun run verify:gslive-tickets -- --dry-run"}
              </button>
            </div>
          </div>

          {verifyTicketsError && (
            <div
              style={{ fontSize: "12px", color: "var(--sd-palette-red-400)" }}
            >
              {verifyTicketsError}
            </div>
          )}

          {ticketVerify ? (
            <>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: "8px",
                  fontSize: "12px",
                }}
              >
                <div style={METRIC_BOX_STYLE}>
                  <div
                    style={{ fontSize: "10px", color: "var(--sd-text-muted)" }}
                  >
                    Actionable / Rows
                  </div>
                  <div
                    style={{ fontWeight: 700, color: "var(--sd-text-primary)" }}
                  >
                    {ticketVerify.actionableTickets} / {ticketVerify.totalRows}
                  </div>
                </div>
                <div style={METRIC_BOX_STYLE}>
                  <div
                    style={{ fontSize: "10px", color: "var(--sd-text-muted)" }}
                  >
                    Wagered / Volume
                  </div>
                  <div
                    style={{ fontWeight: 700, color: "var(--sd-text-primary)" }}
                  >
                    {formatUsdCents(ticketVerify.totalWageredCents)} /{" "}
                    {formatUsdCents(ticketVerify.totalVolumeCents)}
                  </div>
                </div>
                <div style={METRIC_BOX_STYLE}>
                  <div
                    style={{ fontSize: "10px", color: "var(--sd-text-muted)" }}
                  >
                    Sentinel Noise / ΔVol
                  </div>
                  <div
                    style={{ fontWeight: 700, color: "var(--sd-text-primary)" }}
                  >
                    {ticketVerify.sentinelNoiseCount} noise ·{" "}
                    {ticketVerify.volumeMismatchCount} Δ
                  </div>
                </div>
                <div style={METRIC_BOX_STYLE}>
                  <div
                    style={{ fontSize: "10px", color: "var(--sd-text-muted)" }}
                  >
                    F402 / R2 Status
                  </div>
                  <div
                    style={{ fontWeight: 700, color: "var(--sd-text-primary)" }}
                  >
                    {ticketVerify.f402Status} / {ticketVerify.r2Status}
                  </div>
                </div>
                <div style={METRIC_BOX_STYLE}>
                  <div
                    style={{ fontSize: "10px", color: "var(--sd-text-muted)" }}
                  >
                    Verified At
                  </div>
                  <div
                    style={{
                      fontWeight: 600,
                      color: "var(--sd-text-secondary)",
                    }}
                  >
                    {ticketVerify.verifiedAt
                      ? `${ticketVerify.verifiedAt.slice(0, 16)}Z`
                      : "—"}
                  </div>
                </div>
              </div>
              {(ticketVerify.sourcePath || ticketVerify.r2PublishedKey) && (
                <div
                  style={{
                    fontSize: "11px",
                    color: "var(--sd-text-muted)",
                    fontFamily: "var(--sd-font-mono)",
                  }}
                >
                  {ticketVerify.sourcePath
                    ? `source=${ticketVerify.sourcePath}`
                    : ""}
                  {ticketVerify.sourcePath && ticketVerify.r2PublishedKey
                    ? " · "
                    : ""}
                  {ticketVerify.r2PublishedKey
                    ? `r2=${ticketVerify.r2PublishedKey}`
                    : ""}
                </div>
              )}
            </>
          ) : (
            <div style={{ fontSize: "12px", color: "var(--sd-text-muted)" }}>
              No verification receipt recorded yet. Run Dry-Run Verify or{" "}
              <code>bun run verify:gslive-tickets -- --dry-run</code>.
            </div>
          )}

          {ticketVerify?.error && (
            <div
              style={{ fontSize: "11px", color: "var(--sd-palette-amber-400)" }}
            >
              {ticketVerify.error}
              {ticketVerify.remediation ? ` — ${ticketVerify.remediation}` : ""}
            </div>
          )}
        </div>
      )}

      {/* Automations & Scheduled Jobs */}
      {automations && (
        <div style={SECTION_CARD_STYLE}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "8px",
            }}
          >
            <span
              style={{
                fontWeight: 700,
                fontSize: "13px",
                color: "var(--sd-palette-slate-50)",
              }}
            >
              ⏱️ Scheduled Automations &amp; Bridge Rollups (
              {automations.schedules.filter((s) => s.gateReady).length}/
              {automations.schedules.length} gate-ready)
            </span>
            <span style={{ fontSize: "11px", color: "var(--sd-text-muted)" }}>
              Last bridge cycle:{" "}
              {automations.bridgeRollupUpdatedAt
                ? `${automations.bridgeRollupUpdatedAt.slice(0, 16)}Z`
                : "unrecorded"}
            </span>
          </div>

          {automations.bridgeJobs.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
              {automations.bridgeJobs.map((job) => (
                <span
                  key={job.id}
                  style={{
                    padding: "3px 8px",
                    borderRadius: "6px",
                    fontSize: "11px",
                    fontWeight: 600,
                    color: job.ok
                      ? "var(--sd-state-ok)"
                      : "var(--sd-palette-red-400)",
                    backgroundColor: job.ok
                      ? "rgba(34, 197, 94, 0.12)"
                      : "rgba(239, 68, 68, 0.12)",
                    border: `1px solid ${job.ok ? "var(--sd-palette-green-500)" : "var(--sd-palette-red-500)"}`,
                  }}
                  title={job.error ?? `${job.durationMs}ms`}
                >
                  {job.ok ? "✓" : "✗"} {job.id} ({job.durationMs}ms)
                </span>
              ))}
            </div>
          )}

          {failedBridgeJobs.length > 0 && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "6px",
                padding: "8px 10px",
                borderRadius: "6px",
                backgroundColor: "rgba(127, 29, 29, 0.18)",
                border: "1px solid rgba(239, 68, 68, 0.45)",
                fontSize: "11px",
              }}
            >
              <div
                style={{ fontWeight: 700, color: "var(--sd-palette-red-300)" }}
              >
                Failing Bridge Jobs ({failedBridgeJobs.length})
              </div>
              {failedBridgeJobs.map((job) => (
                <div
                  key={job.id}
                  style={{
                    fontFamily: "var(--sd-font-mono)",
                    color: "var(--sd-palette-slate-200)",
                    wordBreak: "break-word",
                  }}
                >
                  <span
                    style={{
                      color: "var(--sd-palette-red-400)",
                      fontWeight: 700,
                    }}
                  >
                    ✗ {job.id}
                  </span>{" "}
                  <span style={{ color: "var(--sd-text-muted)" }}>
                    ({job.label})
                  </span>
                  : {job.error ?? `exited with failure (${job.durationMs}ms)`}
                </div>
              ))}
            </div>
          )}

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
              gap: "8px",
            }}
          >
            {automations.schedules.map((sched) => (
              <div
                key={sched.id}
                style={{
                  ...METRIC_BOX_STYLE,
                  padding: "8px 10px",
                  borderRadius: "6px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                  fontSize: "11px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  <span
                    style={{ fontWeight: 700, color: "var(--sd-text-primary)" }}
                  >
                    {sched.name}
                  </span>
                  <span
                    style={{
                      padding: "1px 6px",
                      borderRadius: "999px",
                      fontSize: "10px",
                      fontWeight: 700,
                      color: sched.gateReady
                        ? "var(--sd-state-ok)"
                        : "var(--sd-palette-amber-400)",
                      backgroundColor: sched.gateReady
                        ? "rgba(34, 197, 94, 0.12)"
                        : "rgba(245, 158, 11, 0.12)",
                      border: `1px solid ${sched.gateReady ? "var(--sd-palette-green-500)" : "var(--sd-state-warn)"}`,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {sched.gateReady ? "READY" : "GATED"}
                  </span>
                </div>
                <div
                  style={{
                    color: "var(--sd-text-muted)",
                    fontFamily: "var(--sd-font-mono)",
                  }}
                >
                  {sched.scheduleTime} · {sched.tz} · {sched.owner}
                </div>
                {sched.lastTriggeredAt && (
                  <div style={{ color: "var(--sd-text-secondary)" }}>
                    Last run: {sched.lastTriggeredAt.slice(0, 16)}Z
                  </div>
                )}
                {sched.missingRequirements.length > 0 && (
                  <div style={{ color: "var(--sd-palette-amber-400)" }}>
                    Missing: {sched.missingRequirements.join(", ")}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
