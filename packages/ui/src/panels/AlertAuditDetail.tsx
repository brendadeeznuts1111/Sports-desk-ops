import type React from "react";
import { formatRelativeAge } from "../relative_time.ts";
import type { DashboardAlertRecord } from "../types.ts";
import { tint } from "../style_primitives.ts";

export interface AlertAuditDetailProps {
  readonly alert: DashboardAlertRecord;
  /** Render clock; the panel ticks this so the age stays honest. */
  readonly now: number;
}

function field(label: string, value: React.ReactNode): React.ReactElement {
  return (
    <div
      style={{
        display: "flex",
        gap: "8px",
        alignItems: "baseline",
        fontSize: "11px",
        lineHeight: 1.7,
      }}
    >
      <span
        style={{
          color: "var(--sd-palette-slate-500)",
          minWidth: "86px",
          flexShrink: 0,
        }}
      >
        {label}
      </span>
      <span
        style={{
          color: "var(--sd-palette-slate-200)",
          minWidth: 0,
          overflowWrap: "anywhere",
        }}
      >
        {value}
      </span>
    </div>
  );
}

function card(): React.CSSProperties {
  return {
    flex: "1 1 260px",
    minWidth: 0,
    padding: "10px 12px",
    borderRadius: "6px",
    border: "1px solid var(--sd-palette-slate-800)",
    backgroundColor: tint("--sd-palette-slate-950", 55),
  };
}

/**
 * Full audit record for one delivery: the ticket payload that was screened, the
 * delivery lineage (attempts, message id, final error, replay origin), and the
 * explicit ack. The list row shows only the directive; this is the evidence view.
 */
export function AlertAuditDetail({
  alert,
  now,
}: AlertAuditDetailProps): React.ReactElement {
  const age = formatRelativeAge(
    now,
    Number.isFinite(Date.parse(alert.createdAt))
      ? Date.parse(alert.createdAt)
      : null,
  );
  const payload = alert.payload;
  const shadow = alert.status === "shadow";
  return (
    <div
      data-alert-detail={alert.deliveryId}
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: "10px",
        padding: "10px 0 14px",
      }}
    >
      <div style={card()}>
        <div
          style={{
            fontSize: "10px",
            fontWeight: 700,
            letterSpacing: "0.05em",
            color: "var(--sd-state-accent)",
            marginBottom: "6px",
          }}
        >
          TICKET PAYLOAD
        </div>
        {field("Sport", payload.sport ?? "—")}
        {field("Event", payload.event ?? "—")}
        {field("Selection", payload.selection ?? "—")}
        {field("Odds", payload.oddsAmerican ?? "—")}
        {field("Amount", `$${payload.amountUsd?.toLocaleString() ?? "—"}`)}
        {payload.toWinUsd != null &&
          field("To win", `$${payload.toWinUsd.toLocaleString()}`)}
        {field("CLV", payload.clvCents == null ? "—" : `${payload.clvCents}¢`)}
        {field("Directive", payload.directive ?? "—")}
      </div>

      <div style={card()}>
        <div
          style={{
            fontSize: "10px",
            fontWeight: 700,
            letterSpacing: "0.05em",
            color: "var(--sd-palette-purple-400)",
            marginBottom: "6px",
          }}
        >
          {shadow ? "TICKER SHADOW · NO SEND" : "DELIVERY & LINEAGE"}
        </div>
        {field(
          shadow ? "Shadow ID" : "Delivery ID",
          <code>{alert.deliveryId}</code>,
        )}
        {field("Ticket", alert.wagerId || "—")}
        {field("Status", alert.status.toUpperCase())}
        {field("Tier", alert.tier)}
        {!shadow && (
          <>
            {field("Attempts", `${alert.attempts ?? 1} / 5`)}
            {field("Message ID", alert.messageId ?? "—")}
            {field("Final error", alert.finalError ?? "—")}
            {field("Retried from", alert.retriedFrom ?? "—")}
          </>
        )}
      </div>

      <div style={card()}>
        <div
          style={{
            fontSize: "10px",
            fontWeight: 700,
            letterSpacing: "0.05em",
            color: "var(--sd-state-ok)",
            marginBottom: "6px",
          }}
        >
          {shadow ? "TIMESTAMPS" : "TIMESTAMPS & ACK"}
        </div>
        {field("Created", <code>{alert.createdAt}</code>)}
        {field("Updated", <code>{alert.updatedAt}</code>)}
        {field(
          "Age",
          <span data-alert-detail-age="true">{age ?? "unknown"}</span>,
        )}
        {!shadow && field("Acked by", alert.acknowledgedBy ?? "—")}
        {!shadow && field("Ack notes", alert.acknowledgedNotes ?? "—")}
      </div>
    </div>
  );
}
