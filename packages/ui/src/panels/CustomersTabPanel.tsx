import React, { useEffect, useState } from "react";
import { DASHBOARD_FRESHNESS } from "../config/dashboard.ts";
import { styles } from "../dashboard_styles.ts";
import {
  type CustomerCohortKpiCard,
  type CustomerCohortKpiTone,
  deriveCustomerCohortKpiCards,
  formatProvenanceBadge,
  PENDING_COHORTS_PROVENANCE,
} from "../hydration.ts";
import { getLocalAgentHref } from "../links.ts";
import type { ReverseDnsForensicsView } from "../../../../lib/reverse_dns_forensics.ts";
import { ReverseDnsForensicsCard } from "./ReverseDnsForensicsCard.tsx";
import { SharpnessDecomposition } from "../viz/SharpnessDecomposition.tsx";
import type {
  Billy666BranchCounts,
  Billy666BranchFilter,
  CustomerAccountScope,
  CustomerRatingApiPayload,
  CustomersApiResponse,
  CustomerScopeCounts,
  CustomerSortKey,
  ShowcaseCustomer,
} from "../types.ts";

export interface CustomersTabPanelProps {
  readonly bannerDismissed: boolean;
  readonly onDismissBanner: () => void;
  readonly kpisCollapsed: boolean;
  readonly onToggleKpis: () => void;
  readonly cohortsReport?: CustomersApiResponse | null | undefined;
  readonly cohortsStatus?: "pending" | "ready" | "unavailable" | undefined;
  readonly cohortsError?: string | null | undefined;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (value: string) => void;
  readonly filterTier: string;
  readonly onFilterTierChange: (tier: string) => void;
  readonly sortedCustomers: readonly ShowcaseCustomer[];
  readonly customerSort: {
    readonly key: CustomerSortKey;
    readonly dir: 1 | -1;
  };
  readonly onCustomerSort: (key: CustomerSortKey) => void;
  readonly selectedCustomer: ShowcaseCustomer | null;
  readonly inspectedCustomer?: ShowcaseCustomer | null | undefined;
  readonly onSelectCustomer: (cust: ShowcaseCustomer) => void;
  readonly selectedCustomerRating?: CustomerRatingApiPayload | null | undefined;
  readonly selectedCustomerRatingLoading?: boolean | undefined;
  readonly customerScope?: CustomerAccountScope | undefined;
  readonly onCustomerScopeChange?:
    ((scope: CustomerAccountScope) => void) | undefined;
  readonly scopeCounts?: CustomerScopeCounts | null | undefined;
  readonly formulaKpiCards?:
    readonly CustomerCohortKpiCard[] | null | undefined;
  readonly masterBranchFilter?: Billy666BranchFilter | undefined;
  readonly onMasterBranchFilterChange?:
    ((branch: Billy666BranchFilter) => void) | undefined;
  readonly masterBranchCounts?: Billy666BranchCounts | null | undefined;
  readonly rankingsLoading?: boolean | undefined;
  /** Account id the operator tried to inspect but the curated cohort lacks. */
  readonly customerLookupNotice?: string | null | undefined;
  readonly onClearCustomerLookupNotice?: (() => void) | undefined;
  readonly copiedCliId: string | null;
  readonly onCopyCli: (customerId: string) => void;
  readonly customerReverseForensics?:
    ReverseDnsForensicsView | null | undefined;
  readonly onClearForensicResult: () => void;
  readonly onRunReverseLookup: (ipAddress: string) => void;
  readonly onOpenTerminalProfile: (customerId: string) => void;
  readonly onSelectAgent?: ((agentId: string) => void) | undefined;
  readonly onViewCustomerWagers?: ((customerId: string) => void) | undefined;
  /** Set when no live per-customer profile source exists; replaces the table and inspector. */
  readonly profilesUnavailableReason?: string | null | undefined;
  /** One-line provenance for the rows on screen (counts + source endpoint). */
  readonly profilesProvenance?: string | null | undefined;
  readonly matrixMode?: boolean | undefined;
  readonly matrixProfileOverlay?:
    | {
        readonly total: number;
        readonly liveOpen: number;
        readonly ranked: number;
        readonly cohort: number;
        readonly liveWagersDistinct: number;
      }
    | null
    | undefined;
  readonly onOpenTerminalRadar?: ((customerId: string) => void) | undefined;
}

interface CustomerCohortSummary {
  readonly totalVarUsd: number;
  readonly totalCapUsd: number;
  /** Rows that actually carry a measured VaR / cap; the rest list them in `unknown`. */
  readonly varRows: number;
  readonly capRows: number;
  readonly alertCount: number;
  readonly avgSharpness: string;
}

function summarizeDisplayedCustomers(
  rows: readonly ShowcaseCustomer[],
): CustomerCohortSummary {
  let totalVarUsd = 0;
  let totalCapUsd = 0;
  let varRows = 0;
  let capRows = 0;
  let alertCount = 0;
  let sharpSum = 0;
  for (const row of rows) {
    const unknown = row.unknown ?? [];
    // A row that never measured VaR or a limit is not a zero-dollar contribution.
    if (!unknown.includes("var95")) {
      totalVarUsd += row.var95Usd;
      varRows += 1;
    }
    if (!unknown.includes("limit")) {
      totalCapUsd += row.recommendedLimitUsd;
      capRows += 1;
    }
    if (row.action.includes("ALERT")) alertCount++;
    sharpSum += row.score;
  }
  return {
    totalVarUsd,
    totalCapUsd,
    varRows,
    capRows,
    alertCount,
    avgSharpness: rows.length > 0 ? (sharpSum / rows.length).toFixed(1) : "n/a",
  };
}

interface RadarAxisSpec {
  readonly label: string;
  readonly valueKey:
    "clvScore" | "skillScore" | "sizingScore" | "sigScore" | "timingScore";
  readonly max: number;
}

const RADAR_AXES: readonly RadarAxisSpec[] = [
  {
    label: "CLV Beat Margin",
    valueKey: "clvScore",
    max: 3.0,
  },
  {
    label: "Bayesian Skill",
    valueKey: "skillScore",
    max: 2.5,
  },
  {
    label: "Sizing Discipline",
    valueKey: "sizingScore",
    max: 1.5,
  },
  {
    label: "Signature Specialization",
    valueKey: "sigScore",
    max: 2.0,
  },
  {
    label: "Timing / Parlay Exploitation",
    valueKey: "timingScore",
    max: 1.0,
  },
];

const KPI_TONE_ACCENT: Record<CustomerCohortKpiTone, string> = {
  sky: "var(--sd-state-accent)",
  red: "var(--sd-palette-red-400)",
  amber: "var(--sd-palette-amber-400)",
  slate: "var(--sd-text-muted)",
  emerald: "var(--sd-palette-emerald-400)",
  violet: "var(--sd-palette-violet-400)",
};

export function CustomersTabPanel({
  bannerDismissed,
  onDismissBanner,
  kpisCollapsed,
  onToggleKpis,
  cohortsReport = null,
  cohortsStatus,
  cohortsError = null,
  searchQuery,
  onSearchQueryChange,
  filterTier,
  onFilterTierChange,
  sortedCustomers,
  customerSort,
  onCustomerSort,
  selectedCustomer,
  inspectedCustomer = null,
  onSelectCustomer,
  selectedCustomerRating = null,
  selectedCustomerRatingLoading = false,
  customerScope = "ALL_REAL",
  onCustomerScopeChange,
  scopeCounts = null,
  formulaKpiCards = null,
  masterBranchFilter = "ALL",
  onMasterBranchFilterChange,
  masterBranchCounts = null,
  rankingsLoading = false,
  customerLookupNotice = null,
  onClearCustomerLookupNotice,
  copiedCliId,
  onCopyCli,
  customerReverseForensics = null,
  onClearForensicResult,
  onRunReverseLookup,
  onOpenTerminalProfile,
  onSelectAgent,
  onViewCustomerWagers,
  profilesUnavailableReason = null,
  profilesProvenance = null,
  matrixMode = false,
  matrixProfileOverlay = null,
  onOpenTerminalRadar,
}: CustomersTabPanelProps): React.ReactElement {
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(100);
  useEffect(() => {
    setPage(0);
  }, [
    searchQuery,
    filterTier,
    customerScope,
    masterBranchFilter,
    customerSort.key,
    customerSort.dir,
    sortedCustomers.length,
    pageSize,
  ]);
  const showOpenRisk = sortedCustomers.some((c) => (c.openRiskUsd ?? 0) > 0);
  const inspected = inspectedCustomer ?? selectedCustomer;
  const effectiveStatus: "pending" | "ready" | "unavailable" =
    cohortsStatus ?? (cohortsReport !== null ? "ready" : "pending");
  const legacyKpiCards = deriveCustomerCohortKpiCards({
    report: cohortsReport,
    status: effectiveStatus,
    error: cohortsError,
  });
  const kpiCards = formulaKpiCards ?? legacyKpiCards;
  const usingFormulaCards = formulaKpiCards !== null;
  const isUnknown = (cust: ShowcaseCustomer, field: string): boolean =>
    cust.unknown?.includes(field) ?? false;
  const provenanceBadge = formatProvenanceBadge(
    effectiveStatus === "unavailable"
      ? {
          kind: "unavailable",
          label: cohortsError || "GET /api/customers failed",
          sourcePath: "/api/customers",
          observedAt: "",
        }
      : (cohortsReport?.provenance ?? PENDING_COHORTS_PROVENANCE),
    { staleAfterMinutes: DASHBOARD_FRESHNESS.stale_after_minutes },
  );

  return (
    <div>
      {/* Session Notice Banner (Dismissible) */}
      {!bannerDismissed && (
        <div
          style={{
            marginBottom: "16px",
            padding: "10px 14px",
            borderRadius: "8px",
            background: "rgba(245, 158, 11, 0.1)",
            border: "1px solid rgba(245, 158, 11, 0.2)",
            fontSize: "12px",
            color: "var(--sd-palette-amber-400)",
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: "10px",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: "10px",
            }}
          >
            <span style={{ fontSize: "16px", lineHeight: "1" }}>⚠️</span>
            <div>
              <b>Fantasy402 Portal Session Notice:</b> Direct portal links
              require an active, authenticated manager session in your browser.
              If you encounter <i>"Your session has expired"</i>, log into
              fantasy402.com first. For instant local telemetry, all accounts
              are profiled below; click any row/ID to inspect or use{" "}
              <b>📋 Copy CLI</b>.
            </div>
          </div>
          <button
            type="button"
            style={{
              background: "none",
              border: "none",
              color: "var(--sd-palette-amber-400)",
              fontSize: "16px",
              cursor: "pointer",
              padding: "0 4px",
              lineHeight: "1",
            }}
            onClick={onDismissBanner}
            title="Dismiss notice"
          >
            ✕
          </button>
        </div>
      )}

      {/* Collapsible KPI Strip Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "8px 12px",
          marginBottom: "8px",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "6px 8px",
            minWidth: 0,
          }}
        >
          <span
            style={{
              fontSize: "11px",
              color: "var(--sd-palette-slate-500)",
              textTransform: "uppercase",
              letterSpacing: "0.05em",
              fontWeight: 600,
            }}
          >
            {usingFormulaCards
              ? "Formula Surveillance Cohorts (CLV · Key-Number · Hook · Syndicate · BILLY666 Tree)"
              : "Corpora & Surveillance Cohorts"}
          </span>
          {usingFormulaCards ? (
            <span
              data-customers-formula-badge="true"
              style={{
                fontSize: "10px",
                fontWeight: 700,
                padding: "2px 8px",
                borderRadius: "999px",
                color: "var(--sd-palette-emerald-400)",
                backgroundColor: "rgba(16, 185, 129, 0.14)",
                border: "1px solid rgba(52, 211, 153, 0.4)",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
              title="All 6 cohort cards are derived live from DOD6 CLV formulas, 30d JSONL point-buy regexes, multi-seat/conduit grouping, and BILLY666 hierarchy."
            >
              ƒ COMPUTED LIVE
            </span>
          ) : null}
          <span
            title={provenanceBadge.detail}
            style={{
              fontSize: "10px",
              fontWeight: 700,
              padding: "2px 8px",
              borderRadius: "999px",
              color: provenanceBadge.fg,
              backgroundColor: provenanceBadge.bg,
              border: `1px solid ${provenanceBadge.border}`,
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {provenanceBadge.badgeText}
          </span>
          {!usingFormulaCards && cohortsReport?.provenance.sourcePath ? (
            <span
              style={{ fontSize: "10px", color: "var(--sd-palette-slate-500)" }}
            >
              {cohortsReport.provenance.sourcePath}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="sd-filter-pill"
          style={{
            background: "rgba(56, 189, 248, 0.08)",
            border: "1px solid rgba(56, 189, 248, 0.28)",
            borderRadius: "6px",
            color: "var(--sd-state-accent)",
            fontSize: "11px",
            fontWeight: 600,
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            padding: "4px 10px",
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
          onClick={onToggleKpis}
        >
          {usingFormulaCards
            ? kpisCollapsed
              ? "Show Formulas ▼"
              : "Hide Formulas ▲"
            : kpisCollapsed
              ? "Show Corpora ▼"
              : "Hide Corpora ▲"}
        </button>
      </div>

      {/* KPI Summary Cards (Collapsible, hydrated dynamically from /api/customers) */}
      {!kpisCollapsed && (
        <div className="kpi-strip" style={styles.kpiGrid}>
          {kpiCards.map((card) => {
            const accent =
              card.status === "unavailable"
                ? "var(--sd-palette-red-400)"
                : card.status === "pending"
                  ? "var(--sd-palette-slate-500)"
                  : KPI_TONE_ACCENT[card.tone];
            const isInteractive =
              card.status === "ready" && card.filterTier !== null;
            const isActiveFilter =
              isInteractive &&
              card.filterTier !== "ALL" &&
              filterTier === card.filterTier;
            const { border: _ignoredBorder, ...kpiCardBase } = styles.kpiCard;
            const sideBorder = `1px solid ${isActiveFilter ? accent : "var(--sd-palette-slate-800)"}`;
            const cardStyle: React.CSSProperties = {
              ...kpiCardBase,
              borderTop: sideBorder,
              borderRight: sideBorder,
              borderBottom: sideBorder,
              borderLeft: `3px solid ${accent}`,
              textAlign: "left",
              width: "100%",
              cursor: isInteractive ? "pointer" : "default",
            };
            const content = (
              <>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                  }}
                >
                  <span style={styles.kpiLabel}>{card.label}</span>
                  {card.sharePct !== null &&
                    card.id !== "unique-surveillance" &&
                    card.id !== "billy666-universe" && (
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: 700,
                          color: accent,
                          backgroundColor: "rgba(15, 23, 42, 0.85)",
                          border: "1px solid var(--sd-palette-slate-800)",
                          borderRadius: "999px",
                          padding: "1px 6px",
                          whiteSpace: "nowrap",
                        }}
                        title={`${card.sharePct}% of ${usingFormulaCards ? "Active Universe" : "Unique Surveillance"} (${card.count?.toLocaleString() ?? "?"})`}
                      >
                        {card.sharePct}%
                      </span>
                    )}
                </div>
                <div
                  style={{
                    ...styles.kpiVal,
                    color:
                      card.status === "ready"
                        ? "var(--sd-text-primary)"
                        : card.status === "unavailable"
                          ? "var(--sd-palette-red-300)"
                          : "var(--sd-text-muted)",
                  }}
                >
                  {card.value}
                </div>
                <div style={styles.kpiSub}>{card.sub}</div>
              </>
            );
            return isInteractive ? (
              <button
                key={card.id}
                type="button"
                className="sd-kpi-card"
                style={cardStyle}
                onClick={() => {
                  if (card.filterTier) {
                    onFilterTierChange(card.filterTier);
                  }
                }}
                title={
                  card.filterTier === "ALL"
                    ? "Show all customer profiles"
                    : `Filter profiles to ${card.filterTier}`
                }
              >
                {content}
              </button>
            ) : (
              <div key={card.id} className="sd-kpi-card" style={cardStyle}>
                {content}
              </div>
            );
          })}
        </div>
      )}

      {/* Filter and Search Bar */}
      <div style={styles.filterBar}>
        <input
          className="sd-search-input"
          style={styles.searchInput}
          placeholder="🔍 Search by Customer ID, Name, Agent or Sport..."
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
        />
        <div style={{ ...styles.filterPills, flexWrap: "wrap" }}>
          <button
            type="button"
            className="sd-filter-pill"
            style={styles.pill(filterTier === "ALL")}
            onClick={() => onFilterTierChange("ALL")}
          >
            All Profiles
          </button>
          <button
            type="button"
            className="sd-filter-pill"
            style={styles.pill(filterTier === "ELITE")}
            onClick={() => onFilterTierChange("ELITE")}
          >
            🚨 Elite Sharps
          </button>
          <button
            type="button"
            className="sd-filter-pill"
            style={styles.pill(filterTier === "POSITIVE_CLV")}
            onClick={() => onFilterTierChange("POSITIVE_CLV")}
          >
            📈 +CLV Sharps
          </button>
          {usingFormulaCards ? (
            <>
              <button
                type="button"
                className="sd-filter-pill"
                data-customer-filter="POWERED_POS_CLV"
                style={styles.pill(filterTier === "POWERED_POS_CLV")}
                onClick={() => onFilterTierChange("POWERED_POS_CLV")}
                title="clvLegs ≥ 5 and measured CLV > 0 bps"
              >
                ⚡ Powered +CLV
              </button>
              <button
                type="button"
                className="sd-filter-pill"
                data-customer-filter="PROFITABLE_CLV"
                style={styles.pill(filterTier === "PROFITABLE_CLV")}
                onClick={() => onFilterTierChange("PROFITABLE_CLV")}
                title="Measured CLV > 0 bps and lifetime player net > $0"
              >
                💰 Profitable +CLV
              </button>
              <button
                type="button"
                className="sd-filter-pill"
                data-customer-filter="KEY_NUMBER_BUYER"
                style={styles.pill(filterTier === "KEY_NUMBER_BUYER")}
                onClick={() => onFilterTierChange("KEY_NUMBER_BUYER")}
                title="30d Football spread point-buys on key numbers (3/7/10/14/21) ≥ 3"
              >
                🎯 Key-Num Buyers
              </button>
              <button
                type="button"
                className="sd-filter-pill"
                data-customer-filter="HOOK_OR_SYNDICATE"
                style={styles.pill(filterTier === "HOOK_OR_SYNDICATE")}
                onClick={() => onFilterTierChange("HOOK_OR_SYNDICATE")}
                title="½-pt hook buyers (≥ 5 & ≥ 5%), proxy conduits, or multi-seat accounts"
              >
                🪝 Hook/Syndicates
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="sd-filter-pill"
            style={styles.pill(filterTier === "SYNDICATE")}
            onClick={() => onFilterTierChange("SYNDICATE")}
          >
            🔗 Syndicates
          </button>
          <button
            type="button"
            className="sd-filter-pill"
            style={styles.pill(filterTier === "STEAM")}
            onClick={() => onFilterTierChange("STEAM")}
          >
            ⚡ Steam Chasers
          </button>
          <button
            type="button"
            className="sd-filter-pill"
            style={styles.pill(filterTier === "RECREATIONAL")}
            onClick={() => onFilterTierChange("RECREATIONAL")}
          >
            ✅ High-Hold Whales
          </button>
          {(() => {
            const clvValues = sortedCustomers
              .map((c) => c.clvBps)
              .filter(
                (v): v is number => typeof v === "number" && Number.isFinite(v),
              );
            const avgClv =
              clvValues.length > 0
                ? Math.round(
                    (clvValues.reduce((a, b) => a + b, 0) / clvValues.length) *
                      10,
                  ) / 10
                : null;
            return (
              <span
                data-customers-avg-clv="true"
                style={{
                  ...styles.pill(false),
                  cursor: "default",
                  color:
                    avgClv === null
                      ? "var(--sd-text-muted)"
                      : avgClv > 0
                        ? "var(--sd-state-ok)"
                        : avgClv < 0
                          ? "var(--sd-palette-red-400)"
                          : "var(--sd-palette-slate-200)",
                  border: "1px solid rgba(56, 189, 248, 0.25)",
                }}
                title="Mean measured book/backtest CLV (bps) across visible cohort rows"
              >
                Avg CLV:{" "}
                {avgClv === null
                  ? "—"
                  : `${avgClv > 0 ? "+" : ""}${avgClv.toFixed(1)} bps (n=${clvValues.length})`}
              </span>
            );
          })()}
          {matrixMode ? (
            <>
              {(
                ["TIER_1", "TIER_2", "TIER_3", "TIER_4", "TIER_5"] as const
              ).map((tier) => (
                <button
                  key={tier}
                  type="button"
                  style={styles.pill(filterTier === tier)}
                  onClick={() => onFilterTierChange(tier)}
                  title={`Filter by data tier ${tier} (30d rankings)`}
                >
                  {tier.replace("TIER_", "T")}
                </button>
              ))}
            </>
          ) : null}
        </div>
      </div>

      {scopeCounts && onCustomerScopeChange ? (
        <div
          data-customers-scope-strip="true"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "6px",
            margin: "0 0 12px",
          }}
        >
          <span
            style={{
              fontSize: "11px",
              color: "var(--sd-palette-slate-500)",
              textTransform: "uppercase",
              letterSpacing: "0.04em",
              fontWeight: 600,
              marginRight: "4px",
            }}
          >
            Universe:
          </span>
          {(
            [
              {
                id: "ALL_REAL",
                label: `🌐 All Real (${scopeCounts.allReal.toLocaleString()})`,
                title:
                  "Real profiled, backtest, 30d active, and live-open accounts",
              },
              {
                id: "ACTIVE_7D",
                label: `📅 7d Active (${scopeCounts.active7d.toLocaleString()})`,
                title:
                  "Accounts with wagers in the last 7 days or live open exposure",
              },
              {
                id: "LIVE_OPEN",
                label: `⚡ Live Open (${scopeCounts.liveOpen.toLocaleString()})`,
                title:
                  "Accounts with pending tickets on tonight's live capture",
              },
              {
                id: "WITH_CLV",
                label: `📈 Measured CLV (${scopeCounts.withClv.toLocaleString()})`,
                title:
                  "Accounts with measured closing-line value (book, backtest, or DOD6 spine)",
              },
              {
                id: "CURATED",
                label: `📋 Curated (${scopeCounts.curated.toLocaleString()})`,
                title:
                  "Live customer profiles, harvested profiles, and backtest leaderboard",
              },
              ...(scopeCounts.synthetic > 0
                ? [
                    {
                      id: "ALL_WITH_SYNTHETIC" as const,
                      label: `🧪 + Synthetic (${scopeCounts.synthetic.toLocaleString()})`,
                      title:
                        "Include synthetic fixture demo accounts (SYNTH_*)",
                    },
                  ]
                : []),
            ] as const
          ).map((pill) => (
            <button
              key={pill.id}
              type="button"
              className="sd-filter-pill"
              data-customer-scope={pill.id}
              style={styles.pill(customerScope === pill.id)}
              onClick={() => onCustomerScopeChange(pill.id)}
              title={pill.title}
            >
              {pill.label}
            </button>
          ))}
          {rankingsLoading ? (
            <span
              data-customers-rankings-loading="true"
              style={{
                fontSize: "11px",
                color: "var(--sd-state-accent)",
                marginLeft: "4px",
              }}
            >
              ⏳ Hydrating 30d active accounts…
            </span>
          ) : null}
        </div>
      ) : null}

      {masterBranchCounts && onMasterBranchFilterChange ? (
        <div
          data-customers-billy666-tree="true"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "6px",
            margin: "-4px 0 12px",
          }}
        >
          <span
            style={{
              fontSize: "11px",
              color: "var(--sd-palette-slate-500)",
              textTransform: "uppercase",
              letterSpacing: "0.04em",
              fontWeight: 600,
              marginRight: "4px",
            }}
          >
            BILLY666 Tree:
          </span>
          {(
            [
              {
                id: "ALL",
                label: `🌳 All (${masterBranchCounts.all.toLocaleString()})`,
              },
              {
                id: "NOLAWOLF",
                label: `NOLAWOLF (${masterBranchCounts.NOLAWOLF.toLocaleString()})`,
              },
              {
                id: "BILLY667",
                label: `BILLY667 (${masterBranchCounts.BILLY667.toLocaleString()})`,
              },
              {
                id: "RTEST5",
                label: `RTEST5 (${masterBranchCounts.RTEST5.toLocaleString()})`,
              },
              {
                id: "SAINTS2009",
                label: `SAINTS2009 (${masterBranchCounts.SAINTS2009.toLocaleString()})`,
              },
              ...(masterBranchCounts.OTHER > 0
                ? [
                    {
                      id: "OTHER" as const,
                      label: `Other Sub-Trees (${masterBranchCounts.OTHER.toLocaleString()})`,
                    },
                  ]
                : []),
            ] as const
          ).map((branch) => (
            <button
              key={branch.id}
              type="button"
              className="sd-filter-pill"
              data-billy666-branch={branch.id}
              style={styles.pill(masterBranchFilter === branch.id)}
              onClick={() => onMasterBranchFilterChange(branch.id)}
              title={`Filter Customers by BILLY666 tree branch ${branch.id}`}
            >
              {branch.label}
            </button>
          ))}
        </div>
      ) : null}

      {matrixMode && matrixProfileOverlay ? (
        <div
          data-customers-matrix="overlay"
          style={{
            margin: "0 12px 10px",
            padding: "10px 12px",
            borderRadius: "8px",
            border: "1px solid rgba(56, 189, 248, 0.35)",
            background:
              "linear-gradient(90deg, rgba(56, 189, 248, 0.1), rgba(168, 85, 247, 0.08))",
            fontSize: "12px",
            color: "var(--sd-text-secondary)",
          }}
        >
          <strong style={{ color: "var(--sd-palette-sky-300)" }}>
            Matrix overlay
          </strong>{" "}
          merges <b>{matrixProfileOverlay.cohort}</b> cohort rows,{" "}
          <b>{matrixProfileOverlay.ranked}</b> ranked players, and{" "}
          <b>{matrixProfileOverlay.liveOpen}</b> live-open customers (
          {matrixProfileOverlay.liveWagersDistinct} on the wager tape). Tiers
          and scores follow API payloads — not hardcoded cutoffs.
        </div>
      ) : null}

      {profilesProvenance !== null && (
        <div
          role="status"
          data-profiles-source="cohort"
          style={{
            margin: "0 12px 8px",
            fontSize: "11px",
            color: "var(--sd-text-muted)",
          }}
        >
          {profilesProvenance}
        </div>
      )}

      {customerLookupNotice !== null ? (
        <div
          role="status"
          data-customer-lookup-notice={customerLookupNotice}
          className="sd-card"
          style={{
            margin: "0 12px 10px",
            padding: "10px 14px",
            border: "1px solid rgba(245, 158, 11, 0.45)",
            backgroundColor: "rgba(245, 158, 11, 0.10)",
            color: "var(--sd-palette-amber-300)",
            fontSize: "12px",
          }}
        >
          <strong>
            No curated cohort profile for <code>{customerLookupNotice}</code>.
          </strong>{" "}
          The shadow buyer table contains accounts outside the profile cohort;
          the search is set to this id so a partial match is still visible.
          <div style={{ display: "flex", gap: "6px", marginTop: "8px" }}>
            <button
              type="button"
              className="sd-preset-btn"
              onClick={() => onOpenTerminalProfile(customerLookupNotice)}
            >
              💻 Open terminal profile
            </button>
            {onClearCustomerLookupNotice ? (
              <button
                type="button"
                className="sd-preset-btn"
                onClick={onClearCustomerLookupNotice}
              >
                Dismiss
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Two-Column Grid: Customer Table & Deep Inspector */}
      {(() => {
        if (
          profilesUnavailableReason !== null &&
          !(matrixMode && sortedCustomers.length > 0)
        ) {
          return (
            <div
              role="status"
              data-profiles-source="unavailable"
              style={{
                ...styles.tablePanel,
                textAlign: "center",
                color: "var(--sd-text-muted)",
                fontSize: "13px",
              }}
            >
              <h3
                style={{
                  margin: "0 0 8px",
                  fontSize: "16px",
                  color: "var(--sd-palette-slate-50)",
                }}
              >
                No live profile source yet
              </h3>
              <div>{profilesUnavailableReason}</div>
            </div>
          );
        }
        const cohortSummary = summarizeDisplayedCustomers(sortedCustomers);
        const totalPages = Math.max(
          1,
          Math.ceil(sortedCustomers.length / pageSize),
        );
        const safePage = Math.min(page, totalPages - 1);
        const pagedCustomers = sortedCustomers.slice(
          safePage * pageSize,
          (safePage + 1) * pageSize,
        );
        const hasActiveFilter =
          searchQuery.trim() !== "" ||
          filterTier !== "ALL" ||
          (scopeCounts !== null && customerScope !== "ALL_REAL") ||
          (masterBranchCounts !== null && masterBranchFilter !== "ALL");
        const selectedIndex = selectedCustomer
          ? sortedCustomers.findIndex((c) => c.id === selectedCustomer.id)
          : -1;
        const canStepPrev = selectedIndex > 0;
        const canStepNext =
          selectedIndex >= 0 && selectedIndex < sortedCustomers.length - 1;
        const resetFilters = () => {
          onSearchQueryChange("");
          onFilterTierChange("ALL");
          if (onCustomerScopeChange && customerScope !== "ALL_REAL") {
            onCustomerScopeChange("ALL_REAL");
          }
          if (onMasterBranchFilterChange && masterBranchFilter !== "ALL") {
            onMasterBranchFilterChange("ALL");
          }
        };
        const stepCustomer = (delta: -1 | 1) => {
          if (sortedCustomers.length === 0) return;
          const nextIdx =
            selectedIndex < 0
              ? 0
              : Math.min(
                  sortedCustomers.length - 1,
                  Math.max(0, selectedIndex + delta),
                );
          const next = sortedCustomers[nextIdx];
          if (next) {
            onSelectCustomer(next);
            onClearForensicResult();
            const targetPage = Math.floor(nextIdx / pageSize);
            if (targetPage !== safePage) setPage(targetPage);
          }
        };

        return (
          <div className="sd-showcase-grid" style={styles.showcaseGrid}>
            {/* Left Column: Customers Table */}
            <div style={styles.tablePanel}>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "8px 12px",
                  marginBottom: "10px",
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
                  <h3
                    style={{
                      margin: 0,
                      fontSize: "16px",
                      color: "var(--sd-palette-slate-50)",
                    }}
                  >
                    Profiled Bettors ({sortedCustomers.length})
                  </h3>
                  <span
                    style={{
                      padding: "2px 7px",
                      borderRadius: "4px",
                      backgroundColor: "rgba(56, 189, 248, 0.12)",
                      color: "var(--sd-palette-sky-300)",
                      fontSize: "11px",
                      fontWeight: 600,
                    }}
                  >
                    Avg Sharp: {cohortSummary.avgSharpness}
                  </span>
                  <span
                    style={{
                      padding: "2px 7px",
                      borderRadius: "4px",
                      backgroundColor: "rgba(239, 68, 68, 0.14)",
                      color: "var(--sd-palette-red-300)",
                      fontSize: "11px",
                      fontWeight: 600,
                    }}
                  >
                    {cohortSummary.alertCount} Alerts
                  </span>
                  <span
                    style={{ fontSize: "11px", color: "var(--sd-text-muted)" }}
                  >
                    Σ VaR ({cohortSummary.varRows}/{sortedCustomers.length}
                    ): <b>${cohortSummary.totalVarUsd.toLocaleString()}</b> · Σ
                    Caps ({cohortSummary.capRows}/{sortedCustomers.length}
                    ): <b>${cohortSummary.totalCapUsd.toLocaleString()}</b>
                  </span>
                </div>
                <div
                  style={{ display: "flex", alignItems: "center", gap: "8px" }}
                >
                  {hasActiveFilter && (
                    <button
                      type="button"
                      onClick={resetFilters}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "4px",
                        backgroundColor: "rgba(245, 158, 11, 0.14)",
                        border: "1px solid rgba(251, 191, 36, 0.35)",
                        color: "var(--sd-palette-amber-400)",
                        fontSize: "11px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      ✕ Reset filters
                    </button>
                  )}
                  <span
                    style={{
                      fontSize: "11px",
                      color: "var(--sd-palette-slate-500)",
                    }}
                  >
                    Click header to sort · Pinned Directive
                  </span>
                </div>
              </div>
              {sortedCustomers.length > pageSize ? (
                <div
                  data-customers-pagination="true"
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    marginBottom: "8px",
                    padding: "6px 10px",
                    borderRadius: "6px",
                    border: "1px solid var(--sd-palette-slate-800)",
                    backgroundColor: "rgba(15, 23, 42, 0.72)",
                    fontSize: "11px",
                    color: "var(--sd-text-muted)",
                  }}
                >
                  <span>
                    Showing {(safePage * pageSize + 1).toLocaleString()}–
                    {Math.min(
                      (safePage + 1) * pageSize,
                      sortedCustomers.length,
                    ).toLocaleString()}{" "}
                    of {sortedCustomers.length.toLocaleString()}
                  </span>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    <label style={{ color: "var(--sd-palette-slate-500)" }}>
                      Rows:{" "}
                      <select
                        value={pageSize}
                        onChange={(e) =>
                          setPageSize(Number(e.target.value) || 100)
                        }
                        style={{
                          backgroundColor: "var(--sd-palette-slate-900)",
                          color: "var(--sd-palette-slate-200)",
                          border: "1px solid var(--sd-palette-slate-700)",
                          borderRadius: "4px",
                          padding: "2px 6px",
                          fontSize: "11px",
                        }}
                      >
                        <option value={50}>50</option>
                        <option value={100}>100</option>
                        <option value={250}>250</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className="sd-page-btn"
                      disabled={safePage === 0}
                      onClick={() => setPage((p) => Math.max(0, p - 1))}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "4px",
                        border: "1px solid var(--sd-palette-slate-700)",
                        backgroundColor: "var(--sd-palette-slate-800)",
                        color:
                          safePage === 0
                            ? "var(--sd-palette-slate-600)"
                            : "var(--sd-palette-slate-200)",
                        cursor: safePage === 0 ? "default" : "pointer",
                      }}
                    >
                      ← Prev
                    </button>
                    <span>
                      Page {safePage + 1} / {totalPages}
                    </span>
                    <button
                      type="button"
                      className="sd-page-btn"
                      disabled={safePage >= totalPages - 1}
                      onClick={() =>
                        setPage((p) => Math.min(totalPages - 1, p + 1))
                      }
                      style={{
                        padding: "2px 8px",
                        borderRadius: "4px",
                        border: "1px solid var(--sd-palette-slate-700)",
                        backgroundColor: "var(--sd-palette-slate-800)",
                        color:
                          safePage >= totalPages - 1
                            ? "var(--sd-palette-slate-600)"
                            : "var(--sd-palette-slate-200)",
                        cursor:
                          safePage >= totalPages - 1 ? "default" : "pointer",
                      }}
                    >
                      Next →
                    </button>
                  </div>
                </div>
              ) : null}
              <div className="profiles-wrap">
                <table style={styles.table}>
                  <thead>
                    <tr style={styles.thRow}>
                      <th
                        className="sortable"
                        style={styles.th}
                        onClick={() => onCustomerSort("id")}
                      >
                        Customer
                        <span className="sort-arrow">
                          {customerSort.key === "id"
                            ? customerSort.dir === 1
                              ? "▲"
                              : "▼"
                            : ""}
                        </span>
                      </th>
                      <th
                        className="sortable"
                        style={styles.th}
                        onClick={() => onCustomerSort("score")}
                      >
                        Unified Sharpness
                        <span className="sort-arrow">
                          {customerSort.key === "score"
                            ? customerSort.dir === 1
                              ? "▲"
                              : "▼"
                            : ""}
                        </span>
                      </th>
                      <th
                        className="sortable"
                        style={styles.th}
                        onClick={() => onCustomerSort("clvBps")}
                        title="Sort by measured CLV in basis points"
                      >
                        CLV (bps)
                        <span className="sort-arrow">
                          {customerSort.key === "clvBps"
                            ? customerSort.dir === 1
                              ? "▲"
                              : "▼"
                            : ""}
                        </span>
                      </th>
                      <th
                        className="sortable"
                        style={styles.th}
                        onClick={() => onCustomerSort("gini")}
                      >
                        Sizing Strategy
                        <span className="sort-arrow">
                          {customerSort.key === "gini"
                            ? customerSort.dir === 1
                              ? "▲"
                              : "▼"
                            : ""}
                        </span>
                      </th>
                      <th style={styles.th}>Specialization</th>
                      {showOpenRisk ? (
                        <th style={styles.th} title="Open risk from live tape">
                          24h Open
                        </th>
                      ) : null}
                      <th style={styles.th}>Correlated Par</th>
                      <th
                        className="sortable"
                        style={styles.th}
                        onClick={() => onCustomerSort("var95Usd")}
                      >
                        7d VaR (95%)
                        <span className="sort-arrow">
                          {customerSort.key === "var95Usd"
                            ? customerSort.dir === 1
                              ? "▲"
                              : "▼"
                            : ""}
                        </span>
                      </th>
                      <th
                        className="sortable directive"
                        style={styles.th}
                        onClick={() => onCustomerSort("holdPct")}
                      >
                        Desk Directive
                        <span className="sort-arrow">
                          {customerSort.key === "holdPct"
                            ? customerSort.dir === 1
                              ? "▲"
                              : "▼"
                            : ""}
                        </span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedCustomers.map((cust) => {
                      const isSelected = selectedCustomer?.id === cust.id;
                      const tierClass = cust.tier.includes("TIER_1")
                        ? "tier-1"
                        : cust.tier.includes("TIER_2")
                          ? "tier-2"
                          : cust.tier.includes("TIER_3")
                            ? "tier-3"
                            : cust.tier.includes("TIER_4")
                              ? "tier-4"
                              : "tier-5";

                      const actionClass = cust.action.includes("ALERT")
                        ? "action-alert"
                        : cust.action.includes("MONITOR") ||
                            cust.action.includes("THROTTLE")
                          ? "action-monitor"
                          : "action-accept";

                      return (
                        <tr
                          key={cust.id}
                          style={styles.tr(isSelected)}
                          onClick={() => {
                            onSelectCustomer(cust);
                            onClearForensicResult();
                          }}
                        >
                          <td style={styles.td}>
                            <div style={styles.custCell}>
                              <span
                                style={{
                                  ...styles.custLink,
                                  cursor: "pointer",
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectCustomer(cust);
                                  onClearForensicResult();
                                }}
                              >
                                {cust.id}
                              </span>
                              <a
                                href={`https://fantasy402.com/manager.html?customer=${cust.id}`}
                                target="_blank"
                                rel="noreferrer"
                                style={{
                                  color: "var(--sd-text-muted)",
                                  textDecoration: "none",
                                  fontSize: "11px",
                                }}
                                onClick={(e) => e.stopPropagation()}
                                title="Open in Fantasy402 Manager Portal"
                              >
                                ↗
                              </a>
                              {cust.source !== undefined && (
                                <span
                                  style={{
                                    ...styles.subBadge,
                                    backgroundColor: "rgba(56, 189, 248, 0.14)",
                                    color: "var(--sd-palette-sky-300)",
                                  }}
                                  title={`Row source: ${cust.source}`}
                                >
                                  {cust.source.toUpperCase()}
                                </span>
                              )}
                              {cust.subAccountIndex !== null && (
                                <span style={styles.subBadge}>
                                  Seat #{cust.subAccountIndex}
                                </span>
                              )}
                              {cust.isKeyNumberBuyer ? (
                                <span
                                  style={{
                                    ...styles.subBadge,
                                    backgroundColor: "rgba(251, 191, 36, 0.16)",
                                    color: "var(--sd-palette-amber-400)",
                                  }}
                                  title="Football spread key-number point buyer (3/7/10/14/21)"
                                >
                                  Key# ×{cust.keyNumberBuys30d ?? 0}
                                </span>
                              ) : null}
                              {cust.isHalfPointHookBuyer ? (
                                <span
                                  style={{
                                    ...styles.subBadge,
                                    backgroundColor:
                                      "rgba(167, 139, 250, 0.16)",
                                    color: "var(--sd-palette-violet-300)",
                                  }}
                                  title={`Half-point hook buyer (${cust.halfPointBuyRatePct ?? 0}% of 30d wagers)`}
                                >
                                  ½pt ×{cust.halfPointBuys30d ?? 0}
                                </span>
                              ) : null}
                              {cust.isMultiSeatCluster ? (
                                <span
                                  style={{
                                    ...styles.subBadge,
                                    backgroundColor:
                                      "rgba(248, 113, 113, 0.16)",
                                    color: "var(--sd-palette-red-300)",
                                  }}
                                  title="Multiple CustomerID seats under one Login"
                                >
                                  {cust.seatCount} seats
                                </span>
                              ) : null}
                            </div>
                            <div style={styles.custAgent}>
                              Agent:{" "}
                              <a
                                href={getLocalAgentHref(cust.agentId)}
                                style={{
                                  color: "var(--sd-state-accent)",
                                  textDecoration: "none",
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (
                                    onSelectAgent &&
                                    !e.metaKey &&
                                    !e.ctrlKey &&
                                    e.button === 0
                                  ) {
                                    e.preventDefault();
                                    onSelectAgent(cust.agentId);
                                  }
                                }}
                                title="Open SportsDesk Agent Inspector"
                              >
                                {cust.agentId} ↗
                              </a>
                            </div>
                            {cust.handle30dUsd !== undefined ||
                            cust.lastWagerAt ? (
                              <div style={styles.custSub}>
                                {[
                                  cust.handle30dUsd !== undefined
                                    ? `30d: $${Math.round(cust.handle30dUsd).toLocaleString()}`
                                    : null,
                                  cust.totalWagers !== undefined
                                    ? `${cust.totalWagers}w`
                                    : null,
                                  cust.lastWagerAt
                                    ? `Last: ${cust.lastWagerAt.slice(0, 10)}`
                                    : null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                            ) : null}
                          </td>
                          <td style={styles.td}>
                            <span className={`chip ${tierClass}`}>
                              {cust.score >= 9.0
                                ? "🚨 "
                                : cust.score >= 8.0
                                  ? "⚡ "
                                  : cust.score >= 7.0
                                    ? "⚠️ "
                                    : "✅ "}
                              {cust.score.toFixed(1)} ·{" "}
                              {cust.tier.replace("TIER_", "T")}
                            </span>
                            {cust.tierLabel ? (
                              <div
                                style={{
                                  fontSize: "10px",
                                  color: "var(--sd-text-muted)",
                                  marginTop: "2px",
                                }}
                              >
                                {cust.tierLabel}
                              </div>
                            ) : null}
                          </td>
                          <td style={styles.td}>
                            {typeof cust.clvBps === "number" &&
                            Number.isFinite(cust.clvBps) ? (
                              <span
                                style={{
                                  fontWeight: 700,
                                  color:
                                    cust.clvBps > 0
                                      ? "var(--sd-state-ok)"
                                      : cust.clvBps < 0
                                        ? "var(--sd-palette-red-400)"
                                        : "var(--sd-text-secondary)",
                                }}
                              >
                                {cust.clvBps > 0
                                  ? `+${cust.clvBps}`
                                  : `${cust.clvBps}`}{" "}
                                bps
                              </span>
                            ) : (
                              <span
                                style={{ color: "var(--sd-palette-slate-500)" }}
                              >
                                —
                              </span>
                            )}
                            {typeof cust.clvLegs === "number" &&
                            cust.clvLegs > 0 ? (
                              <div style={styles.custSub}>
                                {cust.clvLegs} matched legs
                              </div>
                            ) : null}
                          </td>
                          <td style={styles.td}>
                            <div>{cust.sizingStrategy}</div>
                            <div style={styles.custSub}>
                              {isUnknown(cust, "gini")
                                ? "Gini: —"
                                : `Gini: ${cust.gini.toFixed(3)}`}
                            </div>
                          </td>
                          <td
                            style={{
                              ...styles.td,
                              maxWidth: "168px",
                              whiteSpace: "normal",
                              overflowWrap: "anywhere",
                            }}
                          >
                            <div>{cust.specialization}</div>
                            <div style={styles.custSub}>
                              {cust.timingArchetype}
                            </div>
                          </td>
                          {showOpenRisk ? (
                            <td style={styles.td}>
                              {(cust.openRiskUsd ?? 0) > 0
                                ? `$${cust.openRiskUsd!.toLocaleString()}`
                                : "—"}
                            </td>
                          ) : null}
                          <td style={styles.td}>
                            {isUnknown(cust, "correlation") ? (
                              <span
                                style={{ color: "var(--sd-palette-slate-500)" }}
                              >
                                —
                              </span>
                            ) : (
                              <span
                                style={styles.corrBadge(cust.correlatedRisk)}
                              >
                                {cust.correlatedRisk}
                              </span>
                            )}
                          </td>
                          <td style={styles.td}>
                            <div>
                              {isUnknown(cust, "var95")
                                ? "—"
                                : `$${cust.var95Usd.toLocaleString()}`}
                            </div>
                            <div
                              className={
                                cust.holdPct < 0 ? "hold-neg" : "hold-pos"
                              }
                              style={{ fontSize: "11px" }}
                            >
                              {isUnknown(cust, "holdPct")
                                ? "Hold: —"
                                : `Hold: ${cust.holdPct}%`}
                            </div>
                          </td>
                          <td className="directive" style={styles.td}>
                            <span className={`chip ${actionClass}`}>
                              {cust.action}
                            </span>
                            <div style={styles.custSub}>
                              {isUnknown(cust, "limit")
                                ? "Cap: —"
                                : `Cap: $${cust.recommendedLimitUsd.toLocaleString()}`}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {sortedCustomers.length === 0 && (
                      <tr>
                        <td
                          colSpan={showOpenRisk ? 9 : 8}
                          style={{
                            padding: "24px 16px",
                            textAlign: "center",
                            color: "var(--sd-text-muted)",
                            fontSize: "12px",
                          }}
                        >
                          No profiled bettors match current filters.{" "}
                          {hasActiveFilter && (
                            <button
                              type="button"
                              onClick={resetFilters}
                              style={{
                                marginLeft: "8px",
                                padding: "3px 10px",
                                borderRadius: "4px",
                                backgroundColor: "rgba(56, 189, 248, 0.16)",
                                border: "1px solid rgba(56, 189, 248, 0.4)",
                                color: "var(--sd-palette-sky-300)",
                                fontSize: "11px",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Reset filters
                            </button>
                          )}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right Column: Deep-Dive Inspector */}
            <div className="detail-panel" style={styles.inspectorPanel}>
              {inspected ? (
                <div>
                  <div style={styles.inspectorHeader}>
                    <div>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "8px",
                        }}
                      >
                        <h2 style={styles.inspectorTitle}>{inspected.id}</h2>
                        {selectedIndex >= 0 && (
                          <span
                            style={{
                              padding: "1px 7px",
                              borderRadius: "999px",
                              backgroundColor: "var(--sd-palette-slate-800)",
                              color: "var(--sd-text-muted)",
                              fontSize: "11px",
                              fontWeight: 600,
                              whiteSpace: "nowrap",
                            }}
                          >
                            #{selectedIndex + 1} / {sortedCustomers.length}
                          </span>
                        )}
                      </div>
                      <div style={styles.inspectorSub}>
                        {inspected.name} · Agent: <b>{inspected.agentId}</b>{" "}
                        (Master: <b>{inspected.masterAgent}</b>)
                      </div>
                      {inspected.handle30dUsd !== undefined ||
                      inspected.totalWagers !== undefined ||
                      inspected.openRiskUsd !== undefined ||
                      inspected.lastWagerAt ? (
                        <div style={{ ...styles.custSub, marginTop: "3px" }}>
                          {[
                            inspected.handle30dUsd !== undefined
                              ? `30d Handle: $${Math.round(inspected.handle30dUsd).toLocaleString()}`
                              : null,
                            inspected.totalWagers !== undefined
                              ? `Wagers: ${inspected.totalWagers.toLocaleString()}`
                              : null,
                            inspected.openRiskUsd !== undefined &&
                            inspected.openRiskUsd > 0
                              ? `Open: $${Math.round(inspected.openRiskUsd).toLocaleString()}`
                              : null,
                            inspected.lastWagerAt
                              ? `Last Wager: ${inspected.lastWagerAt.slice(0, 10)}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      ) : null}
                    </div>
                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        justifyContent: "flex-start",
                        alignItems: "center",
                        gap: "6px",
                        maxWidth: "100%",
                      }}
                    >
                      <button
                        type="button"
                        disabled={!canStepPrev}
                        onClick={() => stepCustomer(-1)}
                        style={{
                          padding: "4px 7px",
                          borderRadius: "4px",
                          backgroundColor: "var(--sd-palette-slate-800)",
                          color: canStepPrev
                            ? "var(--sd-palette-slate-200)"
                            : "var(--sd-palette-slate-600)",
                          border: "1px solid var(--sd-palette-slate-700)",
                          fontSize: "11px",
                          cursor: canStepPrev ? "pointer" : "default",
                        }}
                        title="Previous customer in current sort order"
                      >
                        ← Prev
                      </button>
                      <button
                        type="button"
                        disabled={!canStepNext}
                        onClick={() => stepCustomer(1)}
                        style={{
                          padding: "4px 7px",
                          borderRadius: "4px",
                          backgroundColor: "var(--sd-palette-slate-800)",
                          color: canStepNext
                            ? "var(--sd-palette-slate-200)"
                            : "var(--sd-palette-slate-600)",
                          border: "1px solid var(--sd-palette-slate-700)",
                          fontSize: "11px",
                          cursor: canStepNext ? "pointer" : "default",
                        }}
                        title="Next customer in current sort order"
                      >
                        Next →
                      </button>
                      <button
                        type="button"
                        style={{
                          ...styles.actionBtn,
                          padding: "4px 8px",
                          fontSize: "11px",
                          cursor: "pointer",
                        }}
                        onClick={() => onOpenTerminalProfile(inspected.id)}
                        title="Inspect this customer in Bun.Terminal emulator"
                      >
                        💻 Terminal
                      </button>
                      {onOpenTerminalRadar ? (
                        <button
                          type="button"
                          style={{
                            ...styles.actionBtn,
                            padding: "4px 8px",
                            fontSize: "11px",
                            cursor: "pointer",
                          }}
                          onClick={() => onOpenTerminalRadar(inspected.id)}
                          title="Run profile &lt;id&gt; --radar in Bun.Terminal"
                        >
                          📊 Radar
                        </button>
                      ) : null}
                      {onViewCustomerWagers && (
                        <button
                          type="button"
                          style={{
                            ...styles.actionBtn,
                            padding: "4px 8px",
                            fontSize: "11px",
                            cursor: "pointer",
                          }}
                          onClick={() => onViewCustomerWagers(inspected.id)}
                          title="Filter Live Wagers tape to this customer"
                        >
                          ⚡ Wager Tape
                        </button>
                      )}
                      <button
                        type="button"
                        style={{
                          ...styles.actionBtn,
                          padding: "4px 8px",
                          fontSize: "11px",
                          cursor: "pointer",
                        }}
                        onClick={() => onCopyCli(inspected.id)}
                        title="Copy terminal CLI command to clipboard"
                      >
                        {copiedCliId === inspected.id
                          ? "✓ Copied CLI"
                          : "📋 Copy CLI"}
                      </button>
                      <a
                        href={`https://fantasy402.com/manager.html?customer=${inspected.id}`}
                        target="_blank"
                        rel="noreferrer"
                        style={{
                          ...styles.actionBtn,
                          padding: "4px 8px",
                          fontSize: "11px",
                          textDecoration: "none",
                          color: "var(--sd-palette-slate-900)",
                        }}
                        title="Requires active Fantasy402 manager session in your browser"
                      >
                        Portal ↗
                      </a>
                      <span style={styles.tierBadge(inspected.tier)}>
                        {inspected.tierLabel ?? inspected.tier} (Score:{" "}
                        {inspected.score.toFixed(1)}/10.0)
                      </span>
                      {inspected.source ? (
                        <span
                          style={{
                            fontSize: "10px",
                            padding: "2px 6px",
                            borderRadius: "4px",
                            backgroundColor: "rgba(148, 163, 184, 0.15)",
                            color: "var(--sd-text-muted)",
                          }}
                        >
                          source: {inspected.source}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {/* Decomposed Score: common-scale aligned bars */}
                  <div style={styles.radarCard}>
                    <h4 style={styles.cardHeader}>
                      🎯 Decomposed Sharpness Radars
                    </h4>
                    <SharpnessDecomposition
                      score={inspected.score}
                      components={RADAR_AXES.map((axis) => ({
                        key: axis.valueKey,
                        label: axis.label,
                        value: inspected[axis.valueKey],
                        cap: axis.max,
                      }))}
                    />
                  </div>

                  {/* Sizing & Portfolio Risk */}
                  <div className="sd-detail-grid" style={styles.detailGrid}>
                    <div style={styles.detailCard}>
                      <h4 style={styles.cardHeader}>
                        💰 Stake Sizing & Variance
                      </h4>
                      <div>
                        Strategy:{" "}
                        <b>
                          {isUnknown(inspected, "sizing")
                            ? "—"
                            : inspected.sizingStrategy}
                        </b>
                      </div>
                      <div>
                        Gini Inequality:{" "}
                        <b>
                          {isUnknown(inspected, "gini") ? "—" : inspected.gini}
                        </b>
                      </div>
                      <div>
                        Mean Stake:{" "}
                        <b>
                          {isUnknown(inspected, "meanStake")
                            ? "—"
                            : `$${inspected.meanStake.toLocaleString()}`}
                        </b>
                      </div>
                      <div>
                        VaR / Max Cap:{" "}
                        <b
                          style={{
                            color:
                              !isUnknown(inspected, "var95") &&
                              !isUnknown(inspected, "limit") &&
                              inspected.recommendedLimitUsd > 0 &&
                              inspected.var95Usd > inspected.recommendedLimitUsd
                                ? "var(--sd-palette-red-400)"
                                : "var(--sd-palette-sky-300)",
                          }}
                        >
                          {!isUnknown(inspected, "var95") &&
                          !isUnknown(inspected, "limit") &&
                          inspected.recommendedLimitUsd > 0
                            ? `${Math.round((inspected.var95Usd / inspected.recommendedLimitUsd) * 100)}%`
                            : "n/a"}
                        </b>
                      </div>
                    </div>
                    <div style={styles.detailCard}>
                      <h4 style={styles.cardHeader}>
                        📊 Risk & Expected Value
                      </h4>
                      <div>
                        7d 95% VaR:{" "}
                        <b>
                          {isUnknown(inspected, "var95")
                            ? "—"
                            : `$${inspected.var95Usd.toLocaleString()}`}
                        </b>
                      </div>
                      <div>
                        Expected Shortfall (CVaR):{" "}
                        <b>
                          {isUnknown(inspected, "var95")
                            ? "—"
                            : `$${inspected.cvar95Usd.toLocaleString()}`}
                        </b>
                      </div>
                      <div>
                        Lifetime Hold:{" "}
                        <b
                          style={{
                            color: isUnknown(inspected, "holdPct")
                              ? "var(--sd-text-muted)"
                              : inspected.holdPct < 0
                                ? "var(--sd-palette-red-400)"
                                : "var(--sd-state-ok)",
                          }}
                        >
                          {isUnknown(inspected, "holdPct")
                            ? "—"
                            : `${inspected.holdPct}%`}
                        </b>
                      </div>
                      <div>
                        Projected LTV:{" "}
                        <b>
                          {isUnknown(inspected, "ltv")
                            ? "—"
                            : `$${Math.abs(inspected.ltvUsd).toLocaleString()}${
                                inspected.ltvUsd < 0
                                  ? " (Loss to Desk)"
                                  : " (Desk Hold)"
                              }`}
                        </b>
                      </div>
                    </div>
                  </div>

                  {selectedCustomerRatingLoading || selectedCustomerRating ? (
                    <div
                      data-customer-clv-rating-card="true"
                      style={{
                        ...styles.detailCard,
                        marginBottom: "12px",
                        border: "1px solid rgba(56, 189, 248, 0.28)",
                      }}
                    >
                      <h4 style={styles.cardHeader}>
                        📐 CLV, Bayesian Skill &amp; Kelly Rating
                        (/api/customer/rating)
                      </h4>
                      {selectedCustomerRatingLoading &&
                      !selectedCustomerRating ? (
                        <div
                          style={{
                            color: "var(--sd-text-muted)",
                            fontSize: "12px",
                          }}
                        >
                          Evaluating CLV &amp; Bayesian skill rating…
                        </div>
                      ) : selectedCustomerRating ? (
                        <div
                          style={{
                            ...styles.detailGrid,
                            gridTemplateColumns:
                              "repeat(auto-fit, minmax(220px, 1fr))",
                            overflowWrap: "anywhere",
                          }}
                        >
                          <div>
                            <div>
                              Rating Score:{" "}
                              <b>
                                {selectedCustomerRating.score.toFixed(1)}/10 ·{" "}
                                {selectedCustomerRating.tier}
                              </b>{" "}
                              ({selectedCustomerRating.recommendedAction})
                            </div>
                            <div>
                              Measured CLV:{" "}
                              <b
                                style={{
                                  color:
                                    typeof selectedCustomerRating.clvBps ===
                                    "number"
                                      ? selectedCustomerRating.clvBps > 0
                                        ? "var(--sd-state-ok)"
                                        : selectedCustomerRating.clvBps < 0
                                          ? "var(--sd-palette-red-400)"
                                          : "var(--sd-palette-slate-200)"
                                      : "var(--sd-text-muted)",
                                }}
                              >
                                {typeof selectedCustomerRating.clvBps ===
                                "number"
                                  ? `${selectedCustomerRating.clvBps > 0 ? "+" : ""}${selectedCustomerRating.clvBps} bps`
                                  : "—"}
                              </b>{" "}
                              <span style={styles.subBadge}>
                                source:{" "}
                                {selectedCustomerRating.clvSource ?? "none"}
                              </span>
                            </div>
                            <div>
                              CLV Edge Component:{" "}
                              <b>
                                {selectedCustomerRating.componentScores.clvEdgeScore.toFixed(
                                  1,
                                )}
                                /10
                              </b>
                            </div>
                          </div>
                          <div>
                            <div>
                              CLV Significance:{" "}
                              <b>
                                {selectedCustomerRating.clvSignificance
                                  ? `${selectedCustomerRating.clvSignificance.meanClvPercent > 0 ? "+" : ""}${selectedCustomerRating.clvSignificance.meanClvPercent.toFixed(1)}% (${
                                      selectedCustomerRating.clvSignificance
                                        .sampleCount === 1
                                        ? "n=1 (book aggregate)"
                                        : `n=${selectedCustomerRating.clvSignificance.sampleCount} · p=${selectedCustomerRating.clvSignificance.pValue.toFixed(3)} · ${
                                            selectedCustomerRating
                                              .clvSignificance.isSignificant95
                                              ? "Sig 95%"
                                              : "Not Sig"
                                          }`
                                    })`
                                  : "No CLV samples"}
                              </b>
                            </div>
                            {selectedCustomerRating.bayesianSkill ? (
                              <div>
                                Bayesian Win Rate:{" "}
                                <b>
                                  {(
                                    selectedCustomerRating.bayesianSkill
                                      .posteriorMeanWinRate * 100
                                  ).toFixed(1)}
                                  %
                                </b>{" "}
                                [
                                {(
                                  selectedCustomerRating.bayesianSkill
                                    .credibleInterval95[0] * 100
                                ).toFixed(0)}
                                %–
                                {(
                                  selectedCustomerRating.bayesianSkill
                                    .credibleInterval95[1] * 100
                                ).toFixed(0)}
                                %] ·{" "}
                                {selectedCustomerRating.bayesianSkill.status}
                              </div>
                            ) : null}
                            {selectedCustomerRating.kellyMetrics ? (
                              <div>
                                Kelly Sizing:{" "}
                                <b>
                                  ½Kelly{" "}
                                  {(
                                    selectedCustomerRating.kellyMetrics
                                      .halfKellyFraction * 100
                                  ).toFixed(2)}
                                  % vs Obs{" "}
                                  {(
                                    selectedCustomerRating.kellyMetrics
                                      .observedUnitFraction * 100
                                  ).toFixed(2)}
                                  %
                                </b>{" "}
                                <span
                                  style={{
                                    ...styles.subBadge,
                                    color: selectedCustomerRating.kellyMetrics
                                      .isKellyDisciplined
                                      ? "var(--sd-state-ok)"
                                      : "var(--sd-palette-amber-400)",
                                  }}
                                >
                                  {selectedCustomerRating.kellyMetrics
                                    .isKellyDisciplined
                                    ? "Disciplined"
                                    : "Review"}
                                </span>
                              </div>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Correlated Parlay & Timing */}
                  <div className="sd-detail-grid" style={styles.detailGrid}>
                    <div style={styles.detailCard}>
                      <h4 style={styles.cardHeader}>🔗 Correlated Parlays</h4>
                      <div>
                        Risk Tier:{" "}
                        <span
                          style={styles.corrBadge(inspected.correlatedRisk)}
                        >
                          {inspected.correlatedRisk}
                        </span>
                      </div>
                      <div>
                        Exploit Rate:{" "}
                        <b>
                          {(inspected.correlatedExploitRate * 100).toFixed(0)}%
                        </b>
                      </div>
                    </div>
                    <div style={styles.detailCard}>
                      <h4 style={styles.cardHeader}>⏱️ Timing Fingerprint</h4>
                      <div>
                        Archetype: <b>{inspected.timingArchetype}</b>
                      </div>
                      <div>
                        Downline Syndicate:{" "}
                        <b>
                          {(inspected.syndicateProb * 100).toFixed(0)}% Prob
                        </b>
                      </div>
                    </div>
                  </div>

                  {/* Actionable Operator Directives */}
                  <div style={styles.directiveCard}>
                    <h4 style={styles.cardHeader}>
                      🚨 Actionable Desk Directives
                    </h4>
                    <div style={styles.directiveRow}>
                      <span>Action:</span>
                      <span style={styles.actionBadge(inspected.action)}>
                        {inspected.action}
                      </span>
                    </div>
                    <div style={styles.directiveRow}>
                      <span>Max Stake Ceiling:</span>
                      <b>
                        {isUnknown(inspected, "limit")
                          ? "—"
                          : `$${inspected.recommendedLimitUsd.toLocaleString()}`}
                      </b>
                    </div>
                    <div style={styles.directiveRow}>
                      <span>In-Play Submission Delay:</span>
                      <b>
                        {isUnknown(inspected, "delay")
                          ? "—"
                          : `${inspected.inPlayDelaySec} seconds`}
                      </b>
                    </div>
                    <div style={styles.directiveRow}>
                      <span>Line Shading:</span>
                      <b>{inspected.lineShadeCents}¢ against action</b>
                    </div>
                    <div style={styles.directiveRow}>
                      <span>Shadow Copy Multiplier:</span>
                      <b>{inspected.shadowCopyMultiplier.toFixed(2)}x</b>
                    </div>
                  </div>

                  {/* Cross-Endpoint Portal & Figure-Date Reconciliation Card */}
                  {inspected.portalReconciliation && (
                    <div
                      style={{
                        ...styles.detailCard,
                        marginBottom: "14px",
                        border: "1px solid rgba(56, 189, 248, 0.35)",
                        backgroundColor: "rgba(15, 23, 42, 0.78)",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          flexWrap: "wrap",
                          gap: "6px",
                          marginBottom: "8px",
                        }}
                      >
                        <h4 style={{ ...styles.cardHeader, margin: 0 }}>
                          🧾 Cross-Endpoint Portal & Figure-Date Reconciliation
                        </h4>
                        <span
                          style={{
                            padding: "2px 8px",
                            borderRadius: "999px",
                            fontSize: "10px",
                            fontWeight: 700,
                            backgroundColor: inspected.portalReconciliation
                              .creditEquationBalanced
                              ? "rgba(34, 197, 94, 0.16)"
                              : "rgba(239, 68, 68, 0.18)",
                            color: inspected.portalReconciliation
                              .creditEquationBalanced
                              ? "var(--sd-state-ok)"
                              : "var(--sd-palette-red-400)",
                            border: `1px solid ${
                              inspected.portalReconciliation
                                .creditEquationBalanced
                                ? "rgba(74, 222, 128, 0.4)"
                                : "rgba(248, 113, 113, 0.45)"
                            }`,
                          }}
                        >
                          {inspected.portalReconciliation.creditEquationBalanced
                            ? "✓ CREDIT & CARRYOVER BALANCED (0¢ DELTA)"
                            : "⚠️ LEDGER DELTA"}
                        </span>
                      </div>
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "1fr 1fr",
                          gap: "8px",
                          fontSize: "12px",
                          marginBottom: "8px",
                        }}
                      >
                        <div
                          style={{
                            padding: "8px",
                            borderRadius: "6px",
                            backgroundColor: "var(--sd-palette-ink-481)",
                            border: "1px solid var(--sd-palette-slate-800)",
                          }}
                        >
                          <div
                            style={{
                              fontSize: "10px",
                              color: "var(--sd-text-muted)",
                              textTransform: "uppercase",
                              marginBottom: "4px",
                            }}
                          >
                            getInfoPlayer Credit-Line Identity
                          </div>
                          <div>
                            Credit Limit:{" "}
                            <b>
                              $
                              {inspected.portalReconciliation.creditLimitUsd.toLocaleString()}
                            </b>
                          </div>
                          <div>
                            Current Balance:{" "}
                            <b
                              style={{
                                color:
                                  inspected.portalReconciliation
                                    .currentBalanceUsd < 0
                                    ? "var(--sd-palette-red-400)"
                                    : "var(--sd-state-ok)",
                              }}
                            >
                              {inspected.portalReconciliation
                                .currentBalanceUsd < 0
                                ? `-$${Math.abs(inspected.portalReconciliation.currentBalanceUsd).toLocaleString()}`
                                : `+$${inspected.portalReconciliation.currentBalanceUsd.toLocaleString()}`}
                            </b>
                          </div>
                          <div>
                            Pending Exposure:{" "}
                            <b style={{ color: "var(--sd-palette-amber-400)" }}>
                              $
                              {inspected.portalReconciliation.pendingWagerBalanceUsd.toLocaleString()}
                            </b>{" "}
                            ({inspected.portalReconciliation.pendingWagerCount}{" "}
                            open)
                          </div>
                          <div>
                            Available Balance:{" "}
                            <b style={{ color: "var(--sd-state-accent)" }}>
                              $
                              {inspected.portalReconciliation.availableBalanceUsd.toLocaleString()}
                            </b>
                          </div>
                        </div>
                        <div
                          style={{
                            padding: "8px",
                            borderRadius: "6px",
                            backgroundColor: "var(--sd-palette-ink-481)",
                            border: "1px solid var(--sd-palette-slate-800)",
                          }}
                        >
                          <div
                            style={{
                              fontSize: "10px",
                              color: "var(--sd-text-muted)",
                              textTransform: "uppercase",
                              marginBottom: "4px",
                            }}
                          >
                            getPerformancePlayer ↔ CarryOver Split
                          </div>
                          <div>
                            Carryover Prefix:{" "}
                            <b style={{ color: "var(--sd-palette-red-400)" }}>
                              +$
                              {inspected.portalReconciliation.carryOverUsd.toLocaleString()}
                            </b>{" "}
                            <span
                              style={{
                                fontSize: "10px",
                                color: "var(--sd-state-ok)",
                              }}
                            >
                              (
                              {inspected.portalReconciliation
                                .carryOverParityMatched
                                ? "PreviousBalance × 100 ✓"
                                : "Mismatch"}
                              )
                            </span>
                          </div>
                          <div
                            style={{
                              fontSize: "11px",
                              color: "var(--sd-text-muted)",
                            }}
                          >
                            Window:{" "}
                            {inspected.portalReconciliation.carryOverWindow}
                          </div>
                          <div>
                            Post-Carryover Net:{" "}
                            <b
                              style={{
                                color:
                                  inspected.portalReconciliation
                                    .postCarryOverNetUsd < 0
                                    ? "var(--sd-state-ok)"
                                    : "var(--sd-palette-red-400)",
                              }}
                            >
                              {inspected.portalReconciliation
                                .postCarryOverNetUsd < 0
                                ? `-$${Math.abs(inspected.portalReconciliation.postCarryOverNetUsd).toLocaleString()}`
                                : `+$${inspected.portalReconciliation.postCarryOverNetUsd.toLocaleString()}`}
                            </b>
                          </div>
                          <div>
                            31d Customer Net:{" "}
                            <b style={{ color: "var(--sd-palette-red-400)" }}>
                              +$
                              {inspected.portalReconciliation.net31dUsd.toLocaleString()}
                            </b>{" "}
                            ({inspected.portalReconciliation.winDays31d}W-
                            {inspected.portalReconciliation.lossDays31d}L ·{" "}
                            {inspected.portalReconciliation.activeDays31d}{" "}
                            figureDates)
                          </div>
                        </div>
                      </div>
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: "6px",
                          fontSize: "11px",
                          color: "var(--sd-text-secondary)",
                          marginBottom: "6px",
                        }}
                      >
                        <span>
                          Wager Limit:{" "}
                          <b>
                            $
                            {inspected.portalReconciliation.wagerLimitUsd.toLocaleString()}
                          </b>
                        </span>
                        <span>·</span>
                        <span>
                          Settle Figure:{" "}
                          <b>
                            $
                            {inspected.portalReconciliation.settleFigureUsd.toLocaleString()}
                          </b>
                        </span>
                        <span>·</span>
                        <span>
                          WiseLineWeight:{" "}
                          <b>
                            {
                              inspected.portalReconciliation
                                .wiseLineMovementWeight
                            }
                          </b>
                        </span>
                        <span>·</span>
                        <span>
                          Delay:{" "}
                          <b>
                            {
                              inspected.portalReconciliation
                                .confirmationDelaySec
                            }
                            s
                          </b>
                        </span>
                        <span>·</span>
                        <span>
                          Inet:{" "}
                          <code>
                            {inspected.portalReconciliation.inetTarget}
                          </code>
                        </span>
                        <span>·</span>
                        <span>
                          Parlay:{" "}
                          <b>
                            {inspected.portalReconciliation.assignedParlayName}
                          </b>
                        </span>
                      </div>
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: "5px",
                        }}
                      >
                        {inspected.portalReconciliation.postureFlags.map(
                          (flag) => (
                            <span
                              key={flag}
                              style={{
                                padding: "2px 6px",
                                borderRadius: "4px",
                                fontSize: "10px",
                                fontWeight: 700,
                                fontFamily: "var(--sd-font-mono)",
                                backgroundColor:
                                  flag === "LINE_MOVER_WEIGHT_ACTIVE"
                                    ? "rgba(239, 68, 68, 0.16)"
                                    : flag === "BETTING_ALERTS_DISABLED"
                                      ? "rgba(245, 158, 11, 0.16)"
                                      : "rgba(56, 189, 248, 0.12)",
                                color:
                                  flag === "LINE_MOVER_WEIGHT_ACTIVE"
                                    ? "var(--sd-palette-red-300)"
                                    : flag === "BETTING_ALERTS_DISABLED"
                                      ? "var(--sd-palette-amber-400)"
                                      : "var(--sd-palette-sky-300)",
                                border: "1px solid rgba(148, 163, 184, 0.25)",
                              }}
                            >
                              {flag}
                            </span>
                          ),
                        )}
                      </div>
                    </div>
                  )}

                  {/* Real-time Reverse DNS Forensics Trigger */}
                  <div style={styles.forensicCard}>
                    <h4 style={styles.cardHeader}>
                      🌐 Reverse DNS & Proxy Forensics
                    </h4>
                    <div style={styles.forensicRow}>
                      <span>Observed Login IP:</span>
                      <code>{inspected.ipAddress}</code>
                      <button
                        type="button"
                        style={styles.actionBtnSmall}
                        onClick={() => onRunReverseLookup(inspected.ipAddress)}
                      >
                        🔍 Run Reverse DNS
                      </button>
                    </div>
                    {customerReverseForensics ? (
                      <ReverseDnsForensicsCard
                        view={customerReverseForensics}
                      />
                    ) : null}
                  </div>
                </div>
              ) : (
                <div style={styles.loading}>
                  Select a customer to inspect deep multidimensional profile.
                </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
}
