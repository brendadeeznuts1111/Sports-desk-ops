/**
 * @file packages/ui/src/presentation_copy.ts
 * @description Read-only presentation copy for `@sportsdesk-ops/ui`: the static display
 * strings (titles, tooltips, link labels) that carry product names live here, not inline
 * in panel logic, so copy changes are a one-file edit. Every string is verbatim from the
 * panels it came from (no renames). Data only: no imports, no effects.
 */
export const UI_COPY = Object.freeze({
  /** App header `<h1>`. */
  headerTitle: "⚡ SportsDesk & Fantasy402 Operations",
  /** App header brand-lockup link `aria-label`. */
  brandLockupLabel: "SportsDesk Ops Surveillance — Risk Overview",
  /** Tooltip on every agent-id link that opens the Agent Inspector. */
  agentInspectorLinkTitle: "Open SportsDesk Agent Inspector",
  /** Tooltip on customer-id links that open the customer profile. */
  customerProfileLinkTitle: "Inspect Customer in SportsDesk Profiles",
  /** Header quick link to the serve-local tokens desk. */
  tokensDeskLinkTitle:
    "BookDeskOps serve-local tokens desk (DCE compile-time anchor)",
  tokensDeskLinkLabel: "📎 BookDeskOps tokens",
  /** Header quick link to the serve-local static directory inspector. */
  staticDirLinkTitle:
    "BookDeskOps serve-local /static/* directory route inspector & HTTP probes",
  /** Ticket inspector weblog trace link and its footnote. */
  weblogTraceLinkTitle:
    "BookDeskOps serve-local customer weblog join with traceTicket",
  weblogJoinNote:
    "BookDeskOps join hydrates Manager getWebLog + traceTicket for forensic correlate (local serve-local).",
  /** Build matrix drawer evidence directory link. */
  buildMatrixInspectLinkLabel: "📁 Inspect in BookDeskOps ↗",
  /** Operator terminal window title. */
  terminalTitle:
    "SportsDesk Operator Terminal · Bun.Terminal (PTY) + Bun.spawn",
} as const);

export type UiCopyKey = keyof typeof UI_COPY;
