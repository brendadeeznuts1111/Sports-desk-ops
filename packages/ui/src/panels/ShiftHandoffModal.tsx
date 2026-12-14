import type React from "react";
import type { ShiftSummaryData, TickerShadowStatus } from "../types.ts";
import { flexRow, textSize, textTone, tint } from "../style_primitives.ts";

/** One handoff KPI card (six per summary): defined once instead of six inline bags. */
const KPI_CARD: React.CSSProperties = {
  background: "var(--sd-palette-ink-487)",
  border: "1px solid var(--sd-palette-slate-800)",
  borderRadius: "8px",
  padding: "12px 14px",
};

const KPI_LABEL: React.CSSProperties = {
  ...textTone("--sd-text-muted", "11px"),
  marginBottom: "4px",
};

const SHADOW_EVIDENCE_CARD: React.CSSProperties = {
  ...KPI_CARD,
  ...textTone("--sd-text-primary", "13px"),
};

/** Shared evidence summary for Alerts and Shift Handoff. The poll time is independent of each ticket's timestamp. */
export function TickerShadowSummary({
  poll,
}: {
  readonly poll: TickerShadowStatus;
}): React.ReactElement {
  return (
    <section aria-label="Ticker shadow evidence" style={SHADOW_EVIDENCE_CARD}>
      <div style={flexRow("12px", { wrap: true, center: true })}>
        <strong style={textTone("--sd-state-accent")}>
          Ticker shadow · no send
        </strong>
        <span>
          Last poll ·{" "}
          <time dateTime={poll.observedAt}>
            {poll.observedAt.slice(0, 19).replace("T", " ")} UTC
          </time>
        </span>
        {poll.baseline && <span>Baseline · prior rows skipped</span>}
      </div>
      <p>
        {poll.recorded} new {poll.recorded === 1 ? "incident" : "incidents"} ·{" "}
        {poll.excluded} excluded {poll.excluded === 1 ? "row" : "rows"} ·{" "}
        {poll.skipped} unreadable {poll.skipped === 1 ? "line" : "lines"}
      </p>
      <div style={flexRow("16px", { wrap: true })}>
        <span>
          {poll.waiting} waiting for a pending ticket or customer score
        </span>
        <span
          style={textTone(poll.held ? "--sd-state-warn" : "--sd-text-muted")}
        >
          {poll.held} held for identity or amount conflicts
        </span>
      </div>
    </section>
  );
}

export interface ShiftHandoffModalProps {
  readonly tickerShadow?: TickerShadowStatus | null | undefined;
  readonly sourcePending?: boolean | undefined;
  /** Optional slot (e.g. IncidentExport) so this reuse component imports only allowed sources. */
  readonly footer?: React.ReactNode;
  readonly shiftOperator: string;
  readonly onShiftOperatorChange: (operatorId: string) => void;
  readonly shiftLoading: boolean;
  readonly onRefresh: (operatorId: string) => void;
  readonly shiftSummary: ShiftSummaryData | null;
  readonly onClose: () => void;
}

export function ShiftHandoffModal({
  tickerShadow,
  sourcePending,
  footer,
  shiftOperator,
  onShiftOperatorChange,
  shiftLoading,
  onRefresh,
  shiftSummary,
  onClose,
}: ShiftHandoffModalProps): React.ReactElement {
  const refresh = (
    <button
      type="button"
      onClick={() => onRefresh(shiftOperator)}
      disabled={shiftLoading}
      style={{
        padding: "4px 10px",
        borderRadius: "4px",
        fontSize: "12px",
        fontWeight: 600,
        background: "var(--sd-palette-blue-600)",
        border: "none",
        color: "var(--sd-palette-white)",
        cursor: shiftLoading ? "wait" : "pointer",
      }}
    >
      {shiftLoading ? "..." : "Refresh"}
    </button>
  );
  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: tint("--sd-palette-gray-950", 75),
        backdropFilter: "blur(6px)",
        zIndex: 9999,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "20px",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: "580px",
          maxWidth: "100%",
          backgroundColor: "var(--sd-palette-ink-694)",
          border: "1px solid var(--sd-palette-slate-800)",
          borderRadius: "12px",
          boxShadow: `0 25px 50px -12px ${tint("--sd-palette-black", 50)}`,
          maxHeight: "calc(100dvh - 40px)",
          overflowY: "auto",
        }}
      >
        {/* Modal Header */}
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid var(--sd-palette-slate-800)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            background: tint("--sd-surface-chip", 60),
          }}
        >
          <div style={flexRow("10px", { center: true })}>
            <span style={textSize("18px")}>📋</span>
            <div>
              <h3
                style={{
                  margin: 0,
                  fontSize: "16px",
                  color: "var(--sd-palette-slate-50)",
                }}
              >
                Operator Shift Handoff Summary
              </h3>
              <div style={textTone("--sd-text-muted", "11px")}>
                {sourcePending
                  ? "Checking incident source"
                  : tickerShadow
                    ? "Read-only incidents and evidence"
                    : "Surveillance alerts, DLQ disposition, and security audit log"}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: "transparent",
              border: "none",
              color: "var(--sd-text-muted)",
              fontSize: "18px",
              cursor: "pointer",
              padding: "4px 8px",
            }}
          >
            ✕
          </button>
        </div>

        {/* Modal Body */}
        <div
          style={{
            padding: "20px",
            display: "flex",
            flexDirection: "column",
            gap: "16px",
          }}
        >
          {sourcePending || tickerShadow ? (
            <>
              {tickerShadow ? (
                <TickerShadowSummary poll={tickerShadow} />
              ) : (
                <span role="status">
                  {shiftLoading
                    ? "Loading incident records…"
                    : "Incident source unavailable"}
                </span>
              )}
              {refresh}
              {tickerShadow && footer}
            </>
          ) : (
            <>
              {/* Operator & Window Selector */}
              <div
                style={{
                  display: "flex",
                  gap: "10px",
                  alignItems: "center",
                  background: "var(--sd-palette-ink-1109)",
                  padding: "10px 14px",
                  borderRadius: "8px",
                  border: "1px solid var(--sd-palette-slate-800)",
                }}
              >
                <label style={textTone("--sd-text-muted", "12px", 600)}>
                  Operator:
                </label>
                <input
                  value={shiftOperator}
                  onChange={(e) => onShiftOperatorChange(e.target.value)}
                  style={{
                    background: "var(--sd-surface-bg)",
                    border: "1px solid var(--sd-palette-slate-700)",
                    color: "var(--sd-text-primary)",
                    padding: "4px 8px",
                    borderRadius: "4px",
                    fontSize: "12px",
                    flex: 1,
                  }}
                  placeholder="operator_id"
                />
                {refresh}
              </div>

              {/* Shift Date Label */}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: "11px",
                  color: "var(--sd-text-muted)",
                }}
              >
                <span>
                  <b>Handoff Window:</b> {shiftSummary?.date ?? "Today"}{" "}
                  (Rolling 24h & Shift Span)
                </span>
                <span>
                  <b>Audit Ledger:</b> JSONL Verified
                </span>
              </div>

              {/* Shift Metrics Grid */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(2, 1fr)",
                  gap: "10px",
                }}
              >
                <div style={KPI_CARD}>
                  <div style={KPI_LABEL}>Total Surveillance Alerts</div>
                  <div style={textTone("--sd-state-accent", "20px", 700)}>
                    {shiftSummary?.totalAlerts ?? 0}
                  </div>
                  <div style={textTone("--sd-palette-slate-500", "10px")}>
                    Classified by TOML risk engine
                  </div>
                </div>

                <div style={KPI_CARD}>
                  <div style={KPI_LABEL}>Delivered to Telegram</div>
                  <div style={textTone("--sd-state-ok", "20px", 700)}>
                    {shiftSummary?.deliveredAlerts ?? 0}
                  </div>
                  <div style={textTone("--sd-palette-slate-500", "10px")}>
                    200 OK from Bot API
                  </div>
                </div>

                <div style={KPI_CARD}>
                  <div style={KPI_LABEL}>Dead-Letter DLQ Alerts</div>
                  <div
                    style={{
                      fontSize: "20px",
                      fontWeight: 700,
                      color:
                        (shiftSummary?.deadLetterAlerts ?? 0) > 0
                          ? "var(--sd-palette-red-400)"
                          : "var(--sd-state-ok)",
                    }}
                  >
                    {shiftSummary?.deadLetterAlerts ?? 0}
                  </div>
                  <div style={textTone("--sd-palette-slate-500", "10px")}>
                    Exceeded retry ceiling
                  </div>
                </div>

                <div style={KPI_CARD}>
                  <div style={KPI_LABEL}>Operator Acknowledged</div>
                  <div style={textTone("--sd-palette-purple-400", "20px", 700)}>
                    {shiftSummary?.acknowledgedAlerts ?? 0}
                  </div>
                  <div style={textTone("--sd-palette-slate-500", "10px")}>
                    Cleared via Ack or Replay
                  </div>
                </div>

                <div style={KPI_CARD}>
                  <div style={KPI_LABEL}>Delivery Retries & Errors</div>
                  <div style={textTone("--sd-palette-amber-400", "20px", 700)}>
                    {shiftSummary?.failedAttempts ?? 0}
                  </div>
                  <div style={textTone("--sd-palette-slate-500", "10px")}>
                    429 backoff or network retries
                  </div>
                </div>

                <div style={KPI_CARD}>
                  <div style={KPI_LABEL}>PTY Terminal Commands</div>
                  <div style={textTone("--sd-palette-slate-200", "20px", 700)}>
                    {shiftSummary?.terminalCommandsCount ?? 0}
                  </div>
                  <div style={textTone("--sd-palette-slate-500", "10px")}>
                    Interactive terminal forensics
                  </div>
                </div>
              </div>

              {footer}

              {/* Handoff Status Note */}
              <div
                style={{
                  padding: "10px 14px",
                  borderRadius: "6px",
                  background:
                    (shiftSummary?.deadLetterAlerts ?? 0) > 0
                      ? tint("--sd-palette-red-500", 10)
                      : tint("--sd-palette-green-500", 10),
                  border: `1px solid ${
                    (shiftSummary?.deadLetterAlerts ?? 0) > 0
                      ? "var(--sd-palette-red-500)"
                      : "var(--sd-palette-green-500)"
                  }`,
                  fontSize: "12px",
                  color:
                    (shiftSummary?.deadLetterAlerts ?? 0) > 0
                      ? "var(--sd-palette-red-400)"
                      : "var(--sd-state-ok)",
                }}
              >
                {(shiftSummary?.deadLetterAlerts ?? 0) > 0
                  ? `⚠️ Handoff Warning: ${shiftSummary?.deadLetterAlerts} dead alert(s) in DLQ require operator acknowledgment or replay before shift close.`
                  : "✓ Shift Handoff Ready: Zero dead-letter alerts pending. All critical and steam wagers accounted for."}
              </div>
            </>
          )}
        </div>

        {/* Modal Footer */}
        <div
          style={{
            padding: "12px 20px",
            borderTop: "1px solid var(--sd-palette-slate-800)",
            display: "flex",
            justifyContent: "flex-end",
            background: tint("--sd-surface-chip", 60),
          }}
        >
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: "6px 16px",
              borderRadius: "6px",
              fontSize: "12px",
              fontWeight: 600,
              background: "var(--sd-palette-slate-800)",
              border: "1px solid var(--sd-palette-slate-700)",
              color: "var(--sd-text-primary)",
              cursor: "pointer",
            }}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
