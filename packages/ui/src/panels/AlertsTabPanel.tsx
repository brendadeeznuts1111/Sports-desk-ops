import type React from "react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  alertAuditJson,
  alertMatchesQuery,
  countAlerts,
  formatAlertAuditJsonl,
} from "../alert_audit.ts";
import { copyText } from "../clipboard.ts";
import { styles } from "../dashboard_styles.ts";
import { formatRelativeAge } from "../relative_time.ts";
import type {
  AlertFilter,
  AlertToastState,
  DashboardAlertRecord,
  HealthData,
  TierStyleConfig,
} from "../types.ts";
import { AlertAuditDetail } from "./AlertAuditDetail.tsx";

export interface AlertsTabPanelProps {
  readonly alertToast: AlertToastState | null;
  readonly onDismissToast: () => void;
  readonly onCopyDeliveryId: (deliveryId: string) => void;
  readonly healthData: HealthData | null;
  readonly alertFilter: AlertFilter;
  readonly onFilterChange: (filter: AlertFilter) => void;
  readonly alertLoading: boolean;
  readonly onSweepAlerts: () => void;
  readonly onRefreshAlerts: () => void;
  readonly onOpenShiftModal: () => void;
  readonly alertRecords: readonly DashboardAlertRecord[];
  readonly tiersConfig: TierStyleConfig | null;
  readonly onAckAlert: (deliveryId: string, notes?: string) => void;
  readonly onRetryAlert: (deliveryId: string) => void;
}

export function AlertsTabPanel({
  alertToast,
  onDismissToast,
  onCopyDeliveryId,
  healthData,
  alertFilter,
  onFilterChange,
  alertLoading,
  onSweepAlerts,
  onRefreshAlerts,
  onOpenShiftModal,
  alertRecords,
  tiersConfig,
  onAckAlert,
  onRetryAlert,
}: AlertsTabPanelProps): React.ReactElement {
  const [query, setQuery] = useState<string>("");
  const [expanded, setExpanded] = useState<readonly string[]>([]);
  const [now, setNow] = useState<number>(() => Date.now());
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [copiedJsonId, setCopiedJsonId] = useState<string | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jsonTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(interval);
  }, []);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
      if (jsonTimer.current !== null) clearTimeout(jsonTimer.current);
    },
    [],
  );

  const visibleRecords = useMemo(
    () => alertRecords.filter((alert) => alertMatchesQuery(alert, query)),
    [alertRecords, query],
  );
  const visibleCounts = useMemo(
    () => countAlerts(visibleRecords),
    [visibleRecords],
  );

  const toggleExpanded = (deliveryId: string) => {
    setExpanded((prev) =>
      prev.includes(deliveryId)
        ? prev.filter((id) => id !== deliveryId)
        : [...prev, deliveryId],
    );
  };

  const copyAudit = () => {
    const text = formatAlertAuditJsonl(visibleRecords);
    if (text.length === 0) return;
    void copyText(text).then((result) => {
      setCopyState(result.ok ? "copied" : "failed");
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopyState("idle"), 1_800);
    });
  };

  const copyAlertJson = (alert: DashboardAlertRecord) => {
    void copyText(alertAuditJson(alert)).then((result) => {
      if (!result.ok) {
        setCopyState("failed");
        return;
      }
      setCopiedJsonId(alert.deliveryId);
      if (jsonTimer.current !== null) clearTimeout(jsonTimer.current);
      jsonTimer.current = setTimeout(() => setCopiedJsonId(null), 1_800);
    });
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      {/* Alert Toast Notification Banner */}
      {alertToast && (
        <div
          style={{
            padding: "12px 18px",
            borderRadius: "8px",
            background:
              alertToast.type === "success"
                ? "rgba(34, 197, 94, 0.15)"
                : alertToast.type === "error"
                  ? "rgba(239, 68, 68, 0.15)"
                  : "rgba(56, 189, 248, 0.15)",
            border: `1px solid ${
              alertToast.type === "success"
                ? "var(--sd-palette-green-500)"
                : alertToast.type === "error"
                  ? "var(--sd-palette-red-500)"
                  : "var(--sd-state-accent)"
            }`,
            color:
              alertToast.type === "success"
                ? "var(--sd-state-ok)"
                : alertToast.type === "error"
                  ? "var(--sd-palette-red-400)"
                  : "var(--sd-state-accent)",
            fontSize: "13px",
            fontWeight: 600,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>{alertToast.message}</span>
          <button
            type="button"
            onClick={onDismissToast}
            style={{
              background: "transparent",
              border: "none",
              color: "inherit",
              cursor: "pointer",
              fontSize: "16px",
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Alert Health & DLQ KPI Grid */}
      <div style={styles.kpiGrid}>
        <div style={styles.kpiCard}>
          <div style={styles.kpiLabel}>Surveillance Status</div>
          <div
            style={{
              ...styles.kpiVal,
              color:
                healthData?.alerts?.status === "degraded"
                  ? "var(--sd-palette-red-400)"
                  : healthData?.alerts?.status === "warning"
                    ? "var(--sd-palette-amber-400)"
                    : "var(--sd-state-ok)",
            }}
          >
            {healthData?.alerts?.status?.toUpperCase() ?? "OK"}
          </div>
          <div style={styles.kpiSub}>
            O(1) in-memory probe · zero disk parse
          </div>
        </div>
        <div style={styles.kpiCard}>
          <div style={styles.kpiLabel}>Dead-Letter Queue (DLQ)</div>
          <div
            style={{
              ...styles.kpiVal,
              color:
                (healthData?.alerts?.dead ?? 0) > 0
                  ? "var(--sd-palette-red-400)"
                  : "var(--sd-state-ok)",
            }}
          >
            {healthData?.alerts?.dead ?? 0} Dead
          </div>
          <div style={styles.kpiSub}>
            Exceeded max attempts · operator ack or replay
          </div>
        </div>
        <div style={styles.kpiCard}>
          <div style={styles.kpiLabel}>Active Queue Backlog</div>
          <div style={styles.kpiVal}>
            {healthData?.alerts?.backlog ?? 0} Pending
          </div>
          <div style={styles.kpiSub}>Draining on 5s sweep interval</div>
        </div>
        <div style={styles.kpiCard}>
          <div style={styles.kpiLabel}>Telegram Dispatched</div>
          <div style={{ ...styles.kpiVal, color: "var(--sd-state-accent)" }}>
            {healthData?.alerts?.delivered ?? 0} Dispatched
          </div>
          <div style={styles.kpiSub}>
            Auto-formatted HTML cards · autoExecute: false
          </div>
        </div>
      </div>

      {/* Filter and Action Bar */}
      <div style={styles.filterBar}>
        <div style={styles.tierFilterGroup}>
          {(
            [
              { id: "ALL", label: "All Alerts" },
              {
                id: "DEAD",
                label: `🚨 Dead DLQ (${healthData?.alerts?.dead ?? 0})`,
              },
              {
                id: "QUEUED",
                label: `⏳ Queued (${healthData?.alerts?.backlog ?? 0})`,
              },
              {
                id: "DELIVERED",
                label: `📬 Delivered (${healthData?.alerts?.delivered ?? 0})`,
              },
              {
                id: "ACKNOWLEDGED",
                label: `✅ Acknowledged (${healthData?.alerts?.acknowledged ?? 0})`,
              },
            ] as const
          ).map((pill) => (
            <button
              key={pill.id}
              type="button"
              style={styles.filterPill(alertFilter === pill.id)}
              onClick={() => onFilterChange(pill.id)}
            >
              {pill.label}
            </button>
          ))}
        </div>

        <div
          style={{
            display: "flex",
            gap: "8px",
            alignItems: "center",
            flexWrap: "wrap",
          }}
        >
          <input
            type="search"
            data-alert-search="true"
            aria-label="Filter alerts by delivery id, ticket, customer, tier or error"
            placeholder="delivery id, ticket, customer, error…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            style={{
              width: "230px",
              padding: "6px 10px",
              borderRadius: "6px",
              border: "1px solid var(--sd-palette-slate-800)",
              backgroundColor: "var(--sd-palette-ink-694)",
              color: "var(--sd-text-primary)",
              fontSize: "11px",
            }}
          />
          <button
            type="button"
            onClick={onSweepAlerts}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              fontSize: "12px",
              fontWeight: 600,
              background: "rgba(56, 189, 248, 0.15)",
              border: "1px solid var(--sd-state-accent)",
              color: "var(--sd-state-accent)",
              cursor: "pointer",
            }}
            title="Immediately sweep active queue without waiting for 5s daemon tick"
          >
            ⚡ Sweep Queue Now
          </button>
          <button
            type="button"
            onClick={onRefreshAlerts}
            disabled={alertLoading}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              fontSize: "12px",
              fontWeight: 600,
              background: "var(--sd-palette-slate-800)",
              border: "1px solid var(--sd-palette-slate-700)",
              color: "var(--sd-text-primary)",
              cursor: alertLoading ? "wait" : "pointer",
            }}
          >
            {alertLoading ? "Loading..." : "🔄 Refresh"}
          </button>
          <button
            type="button"
            onClick={onOpenShiftModal}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              fontSize: "12px",
              fontWeight: 600,
              background: "rgba(168, 85, 247, 0.15)",
              border: "1px solid var(--sd-palette-purple-500)",
              color: "var(--sd-palette-purple-400)",
              cursor: "pointer",
            }}
          >
            📋 Shift Handoff
          </button>
        </div>
      </div>

      {/* Alerts Table Card */}
      <div style={styles.tableCard}>
        <div style={styles.tableHeader}>
          <h3 style={styles.tableTitle}>
            🚨 Surveillance Alert Audit Stream & Dead-Letter Management
          </h3>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              flexWrap: "wrap",
            }}
          >
            <span
              style={{ fontSize: "11px", color: "var(--sd-palette-slate-500)" }}
            >
              Showing {visibleRecords.length}/{alertRecords.length}
              {visibleCounts.dead > 0 ? ` · ${visibleCounts.dead} dead` : ""} ·
              durable JSONL audit log · replay lineage via retriedFrom
            </span>
            <button
              type="button"
              data-alert-copy-audit="true"
              onClick={copyAudit}
              disabled={visibleRecords.length === 0}
              title={
                visibleRecords.length === 0
                  ? "No visible audit rows to copy"
                  : `Copy ${visibleRecords.length} visible audit row(s) as newline-delimited JSON`
              }
              style={{
                padding: "4px 9px",
                borderRadius: "6px",
                fontSize: "11px",
                fontWeight: 600,
                backgroundColor: "rgba(34, 197, 94, 0.12)",
                border: "1px solid rgba(34, 197, 94, 0.38)",
                color:
                  visibleRecords.length === 0
                    ? "var(--sd-palette-slate-600)"
                    : "var(--sd-state-ok)",
                cursor: visibleRecords.length === 0 ? "default" : "pointer",
              }}
            >
              {copyState === "copied"
                ? "✓ Copied"
                : copyState === "failed"
                  ? "⚠ Copy blocked"
                  : `⧉ Copy audit (${visibleRecords.length})`}
            </button>
          </div>
        </div>

        <div style={styles.tableScroll}>
          <table style={styles.table}>
            <thead>
              <tr>
                <th scope="col" style={styles.th}>
                  Timestamp
                </th>
                <th scope="col" style={styles.th}>
                  Status
                </th>
                <th scope="col" style={styles.th}>
                  Delivery ID
                </th>
                <th scope="col" style={styles.th}>
                  Ticket / Wager
                </th>
                <th scope="col" style={styles.th}>
                  Customer
                </th>
                <th scope="col" style={styles.th}>
                  Tier
                </th>
                <th scope="col" style={styles.th}>
                  Amount / CLV
                </th>
                <th scope="col" style={styles.th}>
                  Attempts
                </th>
                <th scope="col" style={styles.th}>
                  Directive / Final Error
                </th>
                <th scope="col" style={styles.th}>
                  Operator Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {alertRecords.length === 0 ? (
                <tr>
                  <td
                    colSpan={10}
                    style={{
                      padding: "36px",
                      textAlign: "center",
                      color: "var(--sd-palette-slate-500)",
                      fontSize: "13px",
                    }}
                  >
                    {alertRecords.length === 0
                      ? `No alerts matching filter "${alertFilter}".`
                      : `No audit rows match "${query}" in this filter.`}
                  </td>
                </tr>
              ) : (
                visibleRecords.map((alert) => {
                  const isDead = alert.status === "dead";
                  const isAcked = alert.status === "acknowledged";
                  const isQueued = alert.status === "queued";
                  const isDelivered = alert.status === "delivered";
                  const isExpanded = expanded.includes(alert.deliveryId);

                  return (
                    <Fragment key={alert.deliveryId}>
                      <tr
                        style={{
                          borderBottom: "1px solid var(--sd-palette-slate-800)",
                          background: isDead
                            ? "rgba(239, 68, 68, 0.06)"
                            : "transparent",
                        }}
                      >
                        <td style={styles.td}>
                          <div
                            style={{
                              display: "flex",
                              alignItems: "flex-start",
                              gap: "6px",
                            }}
                          >
                            <button
                              type="button"
                              data-alert-expand={alert.deliveryId}
                              aria-expanded={isExpanded}
                              aria-controls={`alert-detail-${alert.deliveryId}`}
                              onClick={() => toggleExpanded(alert.deliveryId)}
                              title={
                                isExpanded
                                  ? "Collapse the audit record"
                                  : "Expand the full audit record"
                              }
                              style={{
                                background: "none",
                                border: "none",
                                color: "var(--sd-state-accent)",
                                cursor: "pointer",
                                fontSize: "11px",
                                lineHeight: 1.2,
                                padding: "0 2px",
                              }}
                            >
                              {isExpanded ? "▾" : "▸"}
                            </button>
                            <div>
                              <div
                                style={{
                                  fontSize: "12px",
                                  color: "var(--sd-text-primary)",
                                }}
                              >
                                {new Date(alert.createdAt).toLocaleTimeString()}
                              </div>
                              <div
                                style={{
                                  fontSize: "10px",
                                  color: "var(--sd-palette-slate-500)",
                                }}
                                data-alert-age="true"
                              >
                                {formatRelativeAge(
                                  now,
                                  Date.parse(alert.createdAt),
                                ) ?? "—"}{" "}
                                ·{" "}
                                {
                                  new Date(alert.createdAt)
                                    .toISOString()
                                    .split("T")[0]
                                }
                              </div>
                            </div>
                          </div>
                        </td>
                        <td style={styles.td}>
                          <span
                            style={{
                              display: "inline-block",
                              padding: "2px 8px",
                              borderRadius: "4px",
                              fontSize: "10px",
                              fontWeight: 700,
                              background: isDead
                                ? "rgba(239, 68, 68, 0.2)"
                                : isQueued
                                  ? "rgba(245, 158, 11, 0.2)"
                                  : isDelivered
                                    ? "rgba(34, 197, 94, 0.2)"
                                    : "rgba(168, 85, 247, 0.2)",
                              color: isDead
                                ? "var(--sd-palette-red-400)"
                                : isQueued
                                  ? "var(--sd-palette-amber-400)"
                                  : isDelivered
                                    ? "var(--sd-state-ok)"
                                    : "var(--sd-palette-purple-400)",
                              border: `1px solid ${
                                isDead
                                  ? "var(--sd-palette-red-500)"
                                  : isQueued
                                    ? "var(--sd-state-warn)"
                                    : isDelivered
                                      ? "var(--sd-palette-green-500)"
                                      : "var(--sd-palette-purple-500)"
                              }`,
                            }}
                          >
                            {alert.status.toUpperCase()}
                          </span>
                        </td>
                        <td style={styles.td}>
                          <span
                            style={{
                              fontFamily: "var(--sd-font-mono)",
                              fontSize: "11px",
                              color: "var(--sd-text-muted)",
                              cursor: "pointer",
                            }}
                            title={`Click to copy: ${alert.deliveryId}`}
                            onClick={() => onCopyDeliveryId(alert.deliveryId)}
                          >
                            {alert.deliveryId.slice(0, 8)}...
                          </span>
                          {alert.retriedFrom && (
                            <div
                              style={{
                                fontSize: "9px",
                                color: "var(--sd-palette-slate-500)",
                              }}
                              title={`Retried from prior delivery: ${alert.retriedFrom}`}
                            >
                              ↳ retried from {alert.retriedFrom.slice(0, 6)}
                            </div>
                          )}
                        </td>
                        <td style={styles.td}>
                          <span
                            style={{
                              fontFamily: "var(--sd-font-mono)",
                              fontWeight: 600,
                              color: "var(--sd-state-accent)",
                            }}
                          >
                            {alert.wagerId || "—"}
                          </span>
                        </td>
                        <td style={styles.td}>
                          <span
                            style={{
                              fontWeight: 600,
                              color: "var(--sd-text-primary)",
                            }}
                          >
                            {alert.payload.customerId}
                          </span>
                        </td>
                        <td style={styles.td}>
                          <span
                            style={{
                              ...styles.wagerBadge(alert.tier, tiersConfig),
                              display: "inline-block",
                              padding: "2px 6px",
                              borderRadius: "4px",
                              fontSize: "11px",
                              fontWeight: 700,
                            }}
                          >
                            {alert.tier}
                          </span>
                        </td>
                        <td style={styles.td}>
                          <div
                            style={{
                              fontWeight: 600,
                              color: "var(--sd-text-primary)",
                            }}
                          >
                            ${alert.payload.amountUsd?.toLocaleString() ?? "—"}
                          </div>
                          <div
                            style={{
                              fontSize: "10px",
                              color:
                                (alert.payload.clvCents ?? 0) >= 7
                                  ? "var(--sd-state-ok)"
                                  : "var(--sd-text-muted)",
                            }}
                          >
                            CLV: {alert.payload.clvCents ?? 0}¢
                          </div>
                        </td>
                        <td style={styles.td}>
                          <span
                            style={{
                              fontSize: "11px",
                              color: "var(--sd-text-muted)",
                            }}
                          >
                            {alert.attempts ?? 1} / 5
                          </span>
                        </td>
                        <td style={styles.td}>
                          {isDead ? (
                            <div
                              style={{
                                fontSize: "11px",
                                color: "var(--sd-palette-red-400)",
                                fontFamily: "var(--sd-font-mono)",
                              }}
                            >
                              ❌{" "}
                              {alert.finalError ??
                                "Max delivery attempts exceeded"}
                            </div>
                          ) : isAcked ? (
                            <div
                              style={{
                                fontSize: "11px",
                                color: "var(--sd-palette-purple-400)",
                              }}
                            >
                              ✓ Acked by {alert.acknowledgedBy ?? "operator"}
                              {alert.acknowledgedNotes
                                ? ` · "${alert.acknowledgedNotes}"`
                                : ""}
                            </div>
                          ) : isDelivered ? (
                            <div
                              style={{
                                fontSize: "11px",
                                color: "var(--sd-state-ok)",
                              }}
                            >
                              📬 Delivered (Msg #{alert.messageId ?? "sent"})
                            </div>
                          ) : (
                            <div
                              style={{
                                fontSize: "11px",
                                color: "var(--sd-state-accent)",
                              }}
                            >
                              ⏳ {alert.payload.directive ?? "Pending sweep"}
                            </div>
                          )}
                        </td>
                        <td style={styles.td}>
                          <div style={{ display: "flex", gap: "6px" }}>
                            {isDead && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => onAckAlert(alert.deliveryId)}
                                  style={{
                                    padding: "3px 8px",
                                    borderRadius: "4px",
                                    fontSize: "11px",
                                    fontWeight: 600,
                                    background: "rgba(168, 85, 247, 0.2)",
                                    border:
                                      "1px solid var(--sd-palette-purple-500)",
                                    color: "var(--sd-palette-purple-400)",
                                    cursor: "pointer",
                                  }}
                                  title="Clear dead status and acknowledge alert"
                                >
                                  Ack
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onRetryAlert(alert.deliveryId)}
                                  style={{
                                    padding: "3px 8px",
                                    borderRadius: "4px",
                                    fontSize: "11px",
                                    fontWeight: 600,
                                    background: "rgba(56, 189, 248, 0.2)",
                                    border: "1px solid var(--sd-state-accent)",
                                    color: "var(--sd-state-accent)",
                                    cursor: "pointer",
                                  }}
                                  title="Replay from DLQ with linkage and trigger immediate send"
                                >
                                  Retry DLQ
                                </button>
                              </>
                            )}
                            {isQueued && (
                              <button
                                type="button"
                                onClick={() =>
                                  onAckAlert(
                                    alert.deliveryId,
                                    "Discarded from queue",
                                  )
                                }
                                style={{
                                  padding: "3px 8px",
                                  borderRadius: "4px",
                                  fontSize: "11px",
                                  fontWeight: 600,
                                  background: "var(--sd-palette-slate-800)",
                                  border:
                                    "1px solid var(--sd-palette-slate-700)",
                                  color: "var(--sd-text-muted)",
                                  cursor: "pointer",
                                }}
                              >
                                Ack / Clear
                              </button>
                            )}
                            {isAcked && (
                              <button
                                type="button"
                                onClick={() => onRetryAlert(alert.deliveryId)}
                                style={{
                                  padding: "3px 8px",
                                  borderRadius: "4px",
                                  fontSize: "11px",
                                  fontWeight: 600,
                                  background: "rgba(56, 189, 248, 0.15)",
                                  border: "1px solid var(--sd-state-accent)",
                                  color: "var(--sd-state-accent)",
                                  cursor: "pointer",
                                }}
                              >
                                Re-queue
                              </button>
                            )}
                            {isDelivered && (
                              <span
                                style={{
                                  fontSize: "11px",
                                  color: "var(--sd-state-ok)",
                                }}
                              >
                                ✓ Sent
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isExpanded ? (
                        <tr
                          id={`alert-detail-${alert.deliveryId}`}
                          data-alert-detail-row={alert.deliveryId}
                        >
                          <td
                            colSpan={10}
                            style={{
                              padding: "0 12px",
                              borderBottom:
                                "1px solid var(--sd-palette-slate-800)",
                              backgroundColor: "rgba(2, 6, 23, 0.55)",
                            }}
                          >
                            <AlertAuditDetail alert={alert} now={now} />
                            <div
                              style={{
                                display: "flex",
                                gap: "8px",
                                paddingBottom: "12px",
                              }}
                            >
                              <button
                                type="button"
                                data-alert-copy-json={alert.deliveryId}
                                onClick={() => copyAlertJson(alert)}
                                style={{
                                  padding: "3px 8px",
                                  borderRadius: "4px",
                                  fontSize: "11px",
                                  fontWeight: 600,
                                  background: "rgba(34, 197, 94, 0.12)",
                                  border: "1px solid rgba(34, 197, 94, 0.38)",
                                  color: "var(--sd-state-ok)",
                                  cursor: "pointer",
                                }}
                                title="Copy this delivery record as one JSON line"
                              >
                                {copiedJsonId === alert.deliveryId
                                  ? "✓ JSON"
                                  : "⧉ JSON"}
                              </button>
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
