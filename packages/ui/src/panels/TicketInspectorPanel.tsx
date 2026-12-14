/**
 * @file packages/ui/src/panels/TicketInspectorPanel.tsx
 * @description Deep drill-down for a selected live wager (exposure, taxonomy, channel, PTY).
 */

import type React from "react";
import { useMemo } from "react";
import { alertReference } from "../alert_audit.ts";
import { IncidentExport } from "./IncidentExport.tsx";
import { styles } from "../dashboard_styles.ts";
import { clvEdgeTone } from "../config/wagers.ts";
import { DASHBOARD_THRESHOLDS } from "../config/dashboard.ts";
import { sanitizeCaptureText } from "../capture_text.ts";
import { formatWagerSelection } from "../wager_display.ts";
import {
  alertsForWager,
  buildAlertsTabTicketHref,
  buildBookdeskopsWeblogTraceHref,
  buildShadowSliceHrefFromWager,
  buildTicketInspectorPageUrl,
  capUtilizationPct,
  formatImpliedProbability,
  formatOperatorBrief,
  inferMarketKindFromBetType,
  inferPeriodHintFromWager,
  inferTicketInspectorRegime,
  mapWagerToShadowTaxonomy,
  payoutMultiple,
  syncTicketInspectorToLocation,
  ticketPtyFindCommand,
  ticketPtyFindSportCommand,
  ticketPtyProfileCommand,
  ticketPtyWagersCommand,
  ticketQuotedHoldPct,
  wagerChannelLabel,
} from "../ticket_inspector.ts";
import type {
  DashboardAlertRecord,
  LiveWager,
  TierStyleConfig,
} from "../types.ts";
import { flexColumn, flexRow, textTone, tint } from "../style_primitives.ts";
import { UI_COPY } from "../presentation_copy.ts";

export interface TicketInspectorPanelProps {
  readonly wager: LiveWager;
  readonly relatedWagers?: readonly LiveWager[] | undefined;
  readonly matchedAlert?: DashboardAlertRecord | null | undefined;
  readonly alertRecords?: readonly DashboardAlertRecord[] | undefined;
  readonly copiedTicketId: string | null;
  readonly onCopyText: (ticketId: string, text: string) => void;
  readonly onSelectCustomerById: (customerId: string) => void;
  readonly onSelectWager?: ((wager: LiveWager) => void) | undefined;
  readonly onInspectPty: (customerId: string) => void;
  readonly onRunPtyCommand?: ((command: string) => void) | undefined;
  readonly tiersConfig: TierStyleConfig | null;
}

const LINK_ACTION_BTN: React.CSSProperties = {
  ...styles.actionBtn,
  textDecoration: "none",
  color: "var(--sd-palette-slate-900)",
};

const ACTION_BTN_SM: React.CSSProperties = {
  ...styles.actionBtn,
  fontSize: "11px",
};

export function TicketInspectorPanel({
  wager,
  relatedWagers = [],
  matchedAlert: singleAlert,
  alertRecords,
  copiedTicketId,
  onCopyText,
  onSelectCustomerById,
  onSelectWager,
  onInspectPty,
  onRunPtyCommand,
  tiersConfig,
}: TicketInspectorPanelProps): React.ReactElement {
  const deliveries = useMemo(
    () =>
      alertsForWager(alertRecords ?? (singleAlert ? [singleAlert] : []), wager),
    [alertRecords, singleAlert, wager],
  );
  const matchedAlert = deliveries[0];
  const shadowTax = mapWagerToShadowTaxonomy(wager);
  const shadowHref = buildShadowSliceHrefFromWager(wager);
  const regime = inferTicketInspectorRegime(wager);
  const quotedHold = ticketQuotedHoldPct(wager.riskUsd, wager.toWinUsd);
  const implied = formatImpliedProbability(wager.oddsAmerican);
  const marketKind = inferMarketKindFromBetType(wager.betType);
  const periodHint = inferPeriodHintFromWager(wager);
  const capUse = capUtilizationPct(wager.riskUsd, wager.maxRecommendedStake);
  const payoutMult = payoutMultiple(wager.riskUsd, wager.toWinUsd);
  const highRisk = wager.riskUsd >= DASHBOARD_THRESHOLDS.high_risk_wager_usd;
  const bookdeskTrace = buildBookdeskopsWeblogTraceHref(wager);
  const shareUrl = buildTicketInspectorPageUrl(wager.ticketId);
  const brief = formatOperatorBrief(wager);

  const runPty = (cmd: string) => {
    if (onRunPtyCommand) {
      onRunPtyCommand(cmd);
      return;
    }
    if (cmd.startsWith("profile ")) {
      onInspectPty(wager.customerId);
    }
  };

  return (
    <div style={styles.wagerInspectorCard}>
      <div style={styles.inspectorHeader}>
        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              marginBottom: "4px",
              flexWrap: "wrap",
            }}
          >
            <h3
              style={{
                margin: 0,
                fontSize: "18px",
                color: "var(--sd-palette-slate-50)",
              }}
            >
              Ticket Inspector: #{wager.ticketId}
            </h3>
            <span style={styles.wagerBadge(wager.alertTier, tiersConfig)}>
              {wager.alertBadge}
            </span>
            <span className="sd-pill sd-pill-live">
              {wagerChannelLabel(wager)}
            </span>
            {wager.vip === true ? (
              <span className="sd-pill sd-pill-fixture">VIP</span>
            ) : null}
            <span
              className="sd-pill"
              style={{
                fontSize: "10px",
                background: tint("--sd-text-muted", 15),
              }}
            >
              {regime === "live_in_play" ? "⚡ in-play" : "pregame"}
            </span>
          </div>
          <div style={styles.inspectorSub}>
            Placed {wager.timestamp} · {wager.sport}
            {wager.subSport ? ` / ${wager.subSport}` : ""} · {wager.betType} ·{" "}
            {sanitizeCaptureText(wager.lineDisplay)} ({wager.oddsAmerican})
            {wager.ticketWriter
              ? ` · writer ${sanitizeCaptureText(wager.ticketWriter)}`
              : ""}
          </div>
        </div>
        <div style={flexRow("8px", { wrap: true })}>
          {shadowHref ? (
            <a
              href={shadowHref}
              style={LINK_ACTION_BTN}
              title="Open shadow-pricing slice for this sport / subsport"
            >
              📊 Shadow slice
            </a>
          ) : null}
          <button
            type="button"
            style={styles.actionBtn}
            onClick={() => onInspectPty(wager.customerId)}
            title="Inspect Customer in Terminal PTY"
          >
            💻 PTY Profile
          </button>
          <button
            type="button"
            style={styles.actionBtn}
            onClick={() => onSelectCustomerById(wager.customerId)}
            title="Inspect in Customer Showcase"
          >
            👤 Customer Card
          </button>
          <a
            href={bookdeskTrace}
            target="_blank"
            rel="noreferrer"
            style={LINK_ACTION_BTN}
            title={UI_COPY.weblogTraceLinkTitle}
          >
            📓 Weblog trace
          </a>
          <button
            type="button"
            style={styles.actionBtn}
            onClick={() => {
              syncTicketInspectorToLocation(wager.ticketId);
              onCopyText(`${wager.ticketId}:share`, shareUrl);
            }}
            title="Copy deep link (?tab=wagers&ticket=)"
          >
            🔗 Share URL
          </button>
          <button
            type="button"
            style={styles.actionBtn}
            onClick={() => onCopyText(`${wager.ticketId}:brief`, brief)}
            title="Copy operator handoff brief"
          >
            📎 Operator brief
          </button>
          <button
            type="button"
            style={styles.actionBtn}
            onClick={() =>
              onCopyText(wager.ticketId, JSON.stringify(wager, null, 2))
            }
            title="Copy Full Ticket Payload"
          >
            {copiedTicketId === wager.ticketId
              ? "✓ Payload Copied"
              : "📋 Copy Payload"}
          </button>
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: "12px",
          marginBottom: "16px",
        }}
      >
        <div style={styles.radarCard}>
          <div style={styles.cardHeader}>EVENT & SELECTION</div>
          <div
            style={{
              fontSize: "13px",
              fontWeight: 700,
              color: "var(--sd-palette-slate-50)",
              marginBottom: "4px",
            }}
          >
            {wager.event}
          </div>
          <div style={textTone("--sd-state-warn", "12px", 600)}>
            Pick: {formatWagerSelection(wager)}
          </div>
        </div>

        <div style={styles.radarCard}>
          <div style={styles.cardHeader}>FINANCIAL EXPOSURE & EDGE</div>
          <div style={styles.radarRow}>
            <span style={textTone("--sd-text-muted")}>Risk / To Win:</span>
            <span style={textTone("--sd-palette-slate-50", undefined, 700)}>
              ${wager.riskUsd.toLocaleString()} / $
              {wager.toWinUsd.toLocaleString()}
            </span>
          </div>
          {typeof wager.volumeUsd === "number" ? (
            <div style={styles.radarRow}>
              <span style={textTone("--sd-text-muted")}>Reported volume:</span>
              <span style={textTone("--sd-palette-slate-50", undefined, 600)}>
                ${wager.volumeUsd.toLocaleString()}
              </span>
            </div>
          ) : null}
          <div style={styles.radarRow}>
            <span style={textTone("--sd-text-muted")}>CLV Edge Delta:</span>
            <span
              style={{
                fontWeight: 700,
                color: clvEdgeTone(wager.clvCents),
              }}
            >
              {wager.clvCents === null
                ? "— (no closing line)"
                : wager.clvCents > 0
                  ? `+${wager.clvCents}¢`
                  : `${wager.clvCents}¢`}
            </span>
          </div>
          {typeof wager.customerClvBps === "number" ||
          typeof wager.customerSharpScore === "number" ? (
            <div style={styles.radarRow}>
              <span style={textTone("--sd-text-muted")}>
                Customer Book CLV:
              </span>
              <span
                style={{
                  fontWeight: 700,
                  color:
                    typeof wager.customerClvBps === "number"
                      ? wager.customerClvBps > 0
                        ? "var(--sd-state-ok)"
                        : wager.customerClvBps < 0
                          ? "var(--sd-palette-red-400)"
                          : "var(--sd-palette-slate-200)"
                      : "var(--sd-palette-slate-200)",
                }}
              >
                {typeof wager.customerClvBps === "number"
                  ? `${wager.customerClvBps > 0 ? "+" : ""}${wager.customerClvBps} bps`
                  : "—"}
                {typeof wager.customerSharpScore === "number"
                  ? ` · Sharp ${wager.customerSharpScore.toFixed(1)}`
                  : ""}
              </span>
            </div>
          ) : null}
        </div>

        <div style={styles.radarCard}>
          <div style={styles.cardHeader}>LINE, PRICE & TICKET HOLD</div>
          <div style={styles.radarRow}>
            <span style={textTone("--sd-text-muted")}>Implied win prob:</span>
            <span style={textTone("--sd-palette-slate-50", undefined, 700)}>
              {implied}
            </span>
          </div>
          <div style={styles.radarRow}>
            <span style={textTone("--sd-text-muted")}>Quoted ticket hold:</span>
            <span style={textTone("--sd-palette-slate-50", undefined, 700)}>
              {quotedHold === null ? "—" : `${quotedHold}%`}
            </span>
          </div>
          <div style={styles.radarRow}>
            <span style={textTone("--sd-text-muted")}>Line window / CLV:</span>
            <span
              style={{
                fontWeight: 700,
                color: clvEdgeTone(wager.clvCents),
              }}
            >
              {wager.clvCents === null
                ? "No closing line"
                : wager.clvCents > 0
                  ? `Beat move (+${wager.clvCents}¢)`
                  : `Behind move (${wager.clvCents}¢)`}
            </span>
          </div>
        </div>

        <div style={styles.radarCard}>
          <div style={styles.cardHeader}>AGENT & SYNDICATE ROUTING</div>
          <div style={styles.radarRow}>
            <span style={textTone("--sd-text-muted")}>Customer Login:</span>
            <span style={textTone("--sd-state-accent", undefined, 700)}>
              {wager.customerId}
            </span>
          </div>
          <div style={styles.radarRow}>
            <span style={textTone("--sd-text-muted")}>Sub-Agent / Master:</span>
            <span style={textTone("--sd-palette-slate-50", undefined, 600)}>
              {wager.agentId} / {wager.masterAgent}
            </span>
          </div>
        </div>

        <div style={styles.radarCard}>
          <div style={styles.cardHeader}>OPERATOR GUARDRAILS</div>
          <div style={styles.radarRow}>
            <span style={textTone("--sd-text-muted")}>Cap utilization:</span>
            <span
              style={{
                fontWeight: 700,
                color:
                  capUse !== null && capUse > 100
                    ? "var(--sd-palette-red-400)"
                    : "var(--sd-palette-slate-50)",
              }}
            >
              {capUse === null
                ? "—"
                : `${capUse}% of $${wager.maxRecommendedStake.toLocaleString()} cap`}
            </span>
          </div>
          <div style={styles.radarRow}>
            <span style={textTone("--sd-text-muted")}>Payout multiple:</span>
            <span style={textTone("--sd-palette-slate-50", undefined, 600)}>
              {payoutMult === null ? "—" : `${payoutMult}x`}
            </span>
          </div>
          <div style={styles.radarRow}>
            <span style={textTone("--sd-text-muted")}>Stake emphasis:</span>
            <span
              style={{
                fontWeight: 600,
                color: highRisk
                  ? "var(--sd-palette-red-400)"
                  : "var(--sd-state-ok)",
              }}
            >
              {highRisk
                ? "HIGH RISK (≥ dashboard.toml)"
                : "Below emphasis floor"}
            </span>
          </div>
        </div>

        <div style={styles.radarCard}>
          <div style={styles.cardHeader}>SHADOW TAXONOMY MAP</div>
          {shadowTax ? (
            <>
              <div style={styles.radarRow}>
                <span style={textTone("--sd-text-muted")}>
                  Sport → SubSport:
                </span>
                <span style={textTone("--sd-palette-slate-50", undefined, 700)}>
                  {shadowTax.sport} → {shadowTax.subSport}
                </span>
              </div>
              <div style={styles.radarRow}>
                <span style={textTone("--sd-text-muted")}>
                  Market / period:
                </span>
                <span style={textTone("--sd-palette-slate-50", undefined, 600)}>
                  {marketKind}
                  {periodHint ? ` · ${periodHint}` : ""}
                </span>
              </div>
              <div style={styles.radarRow}>
                <span style={textTone("--sd-text-muted")}>Feed regime:</span>
                <span style={textTone("--sd-palette-slate-50", undefined, 600)}>
                  {shadowTax.regime.replace("_", " ")}
                </span>
              </div>
            </>
          ) : (
            <div style={textTone("--sd-text-muted", "12px")}>
              No shadow taxonomy mapping for this row.
            </div>
          )}
        </div>

        <div style={styles.radarCard}>
          <div style={styles.cardHeader}>ALERT QUEUE & CROSS-DESK</div>
          {matchedAlert ? (
            <>
              <div style={styles.radarRow}>
                <span style={textTone("--sd-text-muted")}>
                  {matchedAlert.status === "shadow"
                    ? "Ticker shadow"
                    : "Delivery:"}
                </span>
                <span style={textTone("--sd-palette-slate-50", undefined, 600)}>
                  {matchedAlert.status === "shadow"
                    ? "No send"
                    : matchedAlert.status}{" "}
                  · {alertReference(matchedAlert)}…
                </span>
              </div>
              {matchedAlert.finalError ? (
                <div style={textTone("--sd-palette-red-400", "11px")}>
                  {matchedAlert.finalError}
                </div>
              ) : null}
              <a
                href={buildAlertsTabTicketHref(wager.ticketId)}
                style={textTone("--sd-state-accent", "11px")}
              >
                Open Alerts tab →
              </a>
            </>
          ) : (
            <div style={textTone("--sd-text-muted", "12px")}>
              No DLQ / delivery row for this ticket in the current alert pool.
            </div>
          )}
          <div
            style={{
              marginTop: "8px",
              fontSize: "11px",
              color: "var(--sd-palette-slate-500)",
            }}
          >
            {UI_COPY.weblogJoinNote}
          </div>
        </div>

        <div style={styles.radarCard}>
          <div style={styles.cardHeader}>PTY TRACE (autoExecute: false)</div>
          <div style={flexColumn("6px")}>
            <button
              type="button"
              style={ACTION_BTN_SM}
              onClick={() => runPty(ticketPtyProfileCommand(wager.customerId))}
            >
              profile --radar
            </button>
            <button
              type="button"
              style={ACTION_BTN_SM}
              onClick={() => runPty(ticketPtyWagersCommand(wager.customerId))}
            >
              profile --wagers
            </button>
            <button
              type="button"
              style={ACTION_BTN_SM}
              onClick={() => runPty(ticketPtyFindCommand(wager.customerId))}
            >
              find {wager.customerId}
            </button>
            <button
              type="button"
              style={ACTION_BTN_SM}
              onClick={() =>
                runPty(ticketPtyFindSportCommand(wager.subSport ?? wager.sport))
              }
            >
              find -s {wager.subSport ?? wager.sport}
            </button>
          </div>
        </div>

        {relatedWagers.length > 0 ? (
          <div style={styles.radarCard}>
            <div style={styles.cardHeader}>
              SAME CUSTOMER ({wager.customerId})
            </div>
            <ul style={{ margin: 0, paddingLeft: "16px", fontSize: "11px" }}>
              {relatedWagers.map((row) => (
                <li key={row.ticketId} style={{ marginBottom: "4px" }}>
                  <button
                    type="button"
                    style={{
                      background: "none",
                      border: "none",
                      color: "var(--sd-state-accent)",
                      cursor: "pointer",
                      padding: 0,
                      fontWeight: 600,
                    }}
                    onClick={() => {
                      syncTicketInspectorToLocation(row.ticketId);
                      onSelectWager?.(row);
                    }}
                  >
                    {row.ticketId}
                  </button>{" "}
                  · ${row.riskUsd.toLocaleString()} · {row.betType}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div style={styles.radarCard}>
          <div style={styles.cardHeader}>DESK DIRECTIVE</div>
          <div
            style={{
              fontSize: "12px",
              fontWeight: 700,
              color:
                wager.alertTier === "CRITICAL" || wager.alertTier === "STEAM"
                  ? "var(--sd-palette-red-400)"
                  : "var(--sd-state-ok)",
              marginBottom: "4px",
            }}
          >
            {wager.operatorDirective}
          </div>
          <div style={textTone("--sd-text-muted", "11px")}>
            Max Recommended Stake: ${wager.maxRecommendedStake.toLocaleString()}
          </div>
        </div>
        {matchedAlert && (
          <IncidentExport
            key={JSON.stringify([wager.ticketId, wager.customerId])}
            alerts={deliveries}
            scope="ticket"
          />
        )}
      </div>

      <div
        style={{
          padding: "10px 14px",
          borderRadius: "6px",
          backgroundColor:
            wager.alertTier === "CRITICAL"
              ? tint("--sd-palette-red-500", 12)
              : wager.alertTier === "STEAM"
                ? tint("--sd-risk-elevated", 12)
                : tint("--sd-palette-green-500", 12),
          border: `1px solid ${
            wager.alertTier === "CRITICAL"
              ? tint("--sd-palette-red-500", 30)
              : wager.alertTier === "STEAM"
                ? tint("--sd-risk-elevated", 30)
                : tint("--sd-palette-green-500", 30)
          }`,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "8px",
        }}
      >
        <div style={textTone("--sd-text-primary", "12px")}>
          <b>Action Directive:</b> {wager.operatorDirective} · Safety Invariant:{" "}
          <code>autoExecute: false</code> (operator override in Fantasy402
          Manager)
        </div>
        <span style={textTone("--sd-text-muted", "11px", 600)}>
          Cap: ${wager.maxRecommendedStake.toLocaleString()}
        </span>
      </div>
    </div>
  );
}
