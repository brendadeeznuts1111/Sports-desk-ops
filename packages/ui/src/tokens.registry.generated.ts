/**
 * @file packages/ui/src/tokens.registry.generated.ts
 * @description Generated from design/tokens.toml (v1.6.0) via `bun run gen:tokens`.
 * DO NOT EDIT BY HAND — enforced by `bun run gen:tokens:gate`.
 */

/** tokens.toml SSOT version this module was generated from. */
export const TOKENS_TOML_VERSION = "1.6.0" as const;

export type GeneratedTokenGroup =
  "surfaces" | "ui" | "sla" | "ingestion" | "routes" | "palette";

export interface GeneratedToken {
  /** `--sd-*` custom property name. */
  readonly token: string;
  /** Canonical value emitted into both `@property` and `:root`. */
  readonly hex: string;
  /** Emitting section; the palette groups by this. */
  readonly group: GeneratedTokenGroup;
}

export interface GeneratedAlias {
  /** Alias emitted into `:root` as `<alias>: var(<target>)`. */
  readonly alias: string;
  /** Canonical token the alias resolves to. */
  readonly target: string;
  /** `legacy` ships in every stylesheet; `dashboard` only in the dashboard CSS. */
  readonly scope: "legacy" | "dashboard";
}

/** Canonical tokens in `:root` emission order. */
export const CANONICAL_TOKENS: readonly GeneratedToken[] = [
  { token: "--sd-surface-bg", hex: "#070b14", group: "surfaces" },
  { token: "--sd-surface-cli", hex: "#04070e", group: "surfaces" },
  { token: "--sd-surface-card", hex: "#0b1120", group: "ui" },
  { token: "--sd-surface-elevated", hex: "#121c31", group: "ui" },
  { token: "--sd-surface-hover", hex: "#19263d", group: "ui" },
  { token: "--sd-surface-raised", hex: "#202f4a", group: "ui" },
  { token: "--sd-surface-selected", hex: "#0f3a5d", group: "ui" },
  { token: "--sd-surface-border", hex: "#243247", group: "ui" },
  { token: "--sd-border-strong", hex: "#7085a1", group: "ui" },
  { token: "--sd-focus-ring", hex: "#38bdf8", group: "ui" },
  { token: "--sd-focus-ring-offset", hex: "#070b14", group: "ui" },
  { token: "--sd-text-primary", hex: "#f1f5f9", group: "ui" },
  { token: "--sd-text-secondary", hex: "#cbd5e1", group: "ui" },
  { token: "--sd-text-muted", hex: "#94a3b8", group: "ui" },
  { token: "--sd-sla-fresh", hex: "#34d399", group: "sla" },
  { token: "--sd-sla-fresh-bg", hex: "#0a2922", group: "sla" },
  { token: "--sd-sla-fresh-border", hex: "#10b981", group: "sla" },
  { token: "--sd-sla-warn", hex: "#38bdf8", group: "sla" },
  { token: "--sd-sla-warn-bg", hex: "#0c2438", group: "sla" },
  { token: "--sd-sla-warn-border", hex: "#29b6f6", group: "sla" },
  { token: "--sd-sla-stale", hex: "#fbbf24", group: "sla" },
  { token: "--sd-sla-stale-bg", hex: "#2b200c", group: "sla" },
  { token: "--sd-sla-stale-border", hex: "#f59e0b", group: "sla" },
  { token: "--sd-sla-poison", hex: "#fca5a5", group: "sla" },
  { token: "--sd-sla-poison-bg", hex: "#2d161d", group: "sla" },
  { token: "--sd-sla-poison-border", hex: "#ff7878", group: "sla" },
  { token: "--sd-tier-drop", hex: "#94a3b8", group: "ingestion" },
  { token: "--sd-tier-retail", hex: "#29b6f6", group: "ingestion" },
  { token: "--sd-tier-blocked", hex: "#8fa3bf", group: "ingestion" },
  { token: "--sd-tier-gateway", hex: "#22d39a", group: "ingestion" },
  { token: "--sd-tier-alert", hex: "#ff7878", group: "ingestion" },
  { token: "--sd-tier-steam", hex: "#f59e0b", group: "ingestion" },
  { token: "--sd-tier-whale", hex: "#4ade80", group: "ingestion" },
  { token: "--sd-tier-rec-bias", hex: "#7dd3fc", group: "ingestion" },
  { token: "--sd-tier-live-cws", hex: "#67e8f9", group: "ingestion" },
  { token: "--sd-tier-phone", hex: "#a5b4fc", group: "ingestion" },
  { token: "--sd-tier-house", hex: "#e2e8f0", group: "ingestion" },
  { token: "--sd-route-devig", hex: "#22d3ee", group: "routes" },
  { token: "--sd-route-sharp", hex: "#c892ff", group: "routes" },
  { token: "--sd-route-pending", hex: "#fb923c", group: "routes" },
  { token: "--sd-route-manager", hex: "#ff758f", group: "routes" },
  { token: "--sd-palette-slate-50", hex: "#f8fafc", group: "palette" },
  { token: "--sd-palette-slate-200", hex: "#e2e8f0", group: "palette" },
  { token: "--sd-palette-slate-500", hex: "#64748b", group: "palette" },
  { token: "--sd-palette-slate-600", hex: "#475569", group: "palette" },
  { token: "--sd-palette-slate-700", hex: "#334155", group: "palette" },
  { token: "--sd-palette-slate-800", hex: "#1e293b", group: "palette" },
  { token: "--sd-palette-slate-900", hex: "#0f172a", group: "palette" },
  { token: "--sd-palette-ink-254", hex: "#060913", group: "palette" },
  { token: "--sd-palette-ink-338", hex: "#070c18", group: "palette" },
  { token: "--sd-palette-ink-365", hex: "#090d16", group: "palette" },
  { token: "--sd-palette-ink-374", hex: "#080d1a", group: "palette" },
  { token: "--sd-palette-ink-412", hex: "#090e1c", group: "palette" },
  { token: "--sd-palette-ink-481", hex: "#091020", group: "palette" },
  { token: "--sd-palette-ink-487", hex: "#0a1020", group: "palette" },
  { token: "--sd-palette-ink-549", hex: "#0b1220", group: "palette" },
  { token: "--sd-palette-ink-559", hex: "#0b1222", group: "palette" },
  { token: "--sd-palette-ink-631", hex: "#0b1424", group: "palette" },
  { token: "--sd-palette-ink-694", hex: "#0d1527", group: "palette" },
  { token: "--sd-palette-ink-944", hex: "#111a2e", group: "palette" },
  { token: "--sd-palette-ink-1109", hex: "#131d35", group: "palette" },
  { token: "--sd-palette-red-300", hex: "#fca5a5", group: "palette" },
  { token: "--sd-palette-red-400", hex: "#f87171", group: "palette" },
  { token: "--sd-palette-red-500", hex: "#ef4444", group: "palette" },
  { token: "--sd-palette-orange-400", hex: "#fb923c", group: "palette" },
  { token: "--sd-palette-amber-200", hex: "#fde68a", group: "palette" },
  { token: "--sd-palette-amber-300", hex: "#fcd34d", group: "palette" },
  { token: "--sd-palette-amber-400", hex: "#fbbf24", group: "palette" },
  { token: "--sd-palette-yellow-400", hex: "#facc15", group: "palette" },
  { token: "--sd-palette-green-300", hex: "#86efac", group: "palette" },
  { token: "--sd-palette-green-500", hex: "#22c55e", group: "palette" },
  { token: "--sd-palette-emerald-300", hex: "#6ee7b7", group: "palette" },
  { token: "--sd-palette-emerald-400", hex: "#34d399", group: "palette" },
  { token: "--sd-palette-emerald-500", hex: "#10b981", group: "palette" },
  { token: "--sd-palette-sky-100", hex: "#e0f2fe", group: "palette" },
  { token: "--sd-palette-sky-200", hex: "#bae6fd", group: "palette" },
  { token: "--sd-palette-sky-300", hex: "#7dd3fc", group: "palette" },
  { token: "--sd-palette-sky-600", hex: "#0284c7", group: "palette" },
  { token: "--sd-palette-cyan-500", hex: "#06b6d4", group: "palette" },
  { token: "--sd-palette-blue-400", hex: "#60a5fa", group: "palette" },
  { token: "--sd-palette-blue-500", hex: "#3b82f6", group: "palette" },
  { token: "--sd-palette-blue-600", hex: "#2563eb", group: "palette" },
  { token: "--sd-palette-violet-300", hex: "#c4b5fd", group: "palette" },
  { token: "--sd-palette-violet-400", hex: "#a78bfa", group: "palette" },
  { token: "--sd-palette-purple-400", hex: "#c084fc", group: "palette" },
  { token: "--sd-palette-purple-500", hex: "#a855f7", group: "palette" },
  { token: "--sd-palette-white", hex: "#ffffff", group: "palette" },
];

/** `:root` aliases in emission order (legacy first, then dashboard). */
export const TOKEN_ALIASES: readonly GeneratedAlias[] = [
  { alias: "--sd-theme-emerald", target: "--sd-tier-gateway", scope: "legacy" },
  { alias: "--bg", target: "--sd-surface-bg", scope: "dashboard" },
  { alias: "--bg-cli", target: "--sd-surface-cli", scope: "dashboard" },
  { alias: "--card", target: "--sd-surface-card", scope: "dashboard" },
  {
    alias: "--card-elevated",
    target: "--sd-surface-elevated",
    scope: "dashboard",
  },
  { alias: "--card-hover", target: "--sd-surface-hover", scope: "dashboard" },
  { alias: "--card-raised", target: "--sd-surface-raised", scope: "dashboard" },
  {
    alias: "--card-selected",
    target: "--sd-surface-selected",
    scope: "dashboard",
  },
  { alias: "--border", target: "--sd-surface-border", scope: "dashboard" },
  {
    alias: "--border-strong",
    target: "--sd-border-strong",
    scope: "dashboard",
  },
  { alias: "--focus-ring", target: "--sd-focus-ring", scope: "dashboard" },
  { alias: "--text", target: "--sd-text-primary", scope: "dashboard" },
  {
    alias: "--text-secondary",
    target: "--sd-text-secondary",
    scope: "dashboard",
  },
  { alias: "--muted", target: "--sd-text-muted", scope: "dashboard" },
  { alias: "--accent", target: "--sd-tier-rec-bias", scope: "dashboard" },
  { alias: "--emerald", target: "--sd-tier-gateway", scope: "dashboard" },
  { alias: "--amber", target: "--sd-tier-steam", scope: "dashboard" },
  { alias: "--danger", target: "--sd-tier-alert", scope: "dashboard" },
  { alias: "--purple", target: "--sd-route-sharp", scope: "dashboard" },
  { alias: "--cyan", target: "--sd-route-devig", scope: "dashboard" },
  { alias: "--sd-state-ok", target: "--sd-tier-whale", scope: "dashboard" },
  { alias: "--sd-state-warn", target: "--sd-tier-steam", scope: "dashboard" },
  { alias: "--sd-state-danger", target: "--sd-tier-alert", scope: "dashboard" },
  { alias: "--sd-state-info", target: "--sd-tier-phone", scope: "dashboard" },
  { alias: "--sd-state-accent", target: "--sd-focus-ring", scope: "dashboard" },
  {
    alias: "--sd-surface-backdrop",
    target: "--sd-palette-ink-694",
    scope: "dashboard",
  },
  {
    alias: "--sd-surface-row-hover",
    target: "--sd-palette-ink-1109",
    scope: "dashboard",
  },
  {
    alias: "--sd-surface-table-header",
    target: "--sd-palette-slate-900",
    scope: "dashboard",
  },
  {
    alias: "--sd-border-subtle",
    target: "--sd-palette-slate-800",
    scope: "dashboard",
  },
  {
    alias: "--sd-border-emphasis",
    target: "--sd-palette-slate-700",
    scope: "dashboard",
  },
  {
    alias: "--sd-text-hover",
    target: "--sd-palette-slate-50",
    scope: "dashboard",
  },
  {
    alias: "--sd-accent-link-hover",
    target: "--sd-palette-sky-300",
    scope: "dashboard",
  },
  {
    alias: "--sd-accent-soft",
    target: "--sd-palette-sky-200",
    scope: "dashboard",
  },
  {
    alias: "--sd-scrollbar-thumb",
    target: "--sd-palette-slate-700",
    scope: "dashboard",
  },
  {
    alias: "--sd-scrollbar-thumb-hover",
    target: "--sd-palette-slate-600",
    scope: "dashboard",
  },
  {
    alias: "--sd-scrollbar-track",
    target: "--sd-palette-ink-365",
    scope: "dashboard",
  },
  {
    alias: "--sd-scrollbar-track-terminal",
    target: "--sd-palette-ink-254",
    scope: "dashboard",
  },
  {
    alias: "--sd-risk-exposure",
    target: "--sd-palette-red-400",
    scope: "dashboard",
  },
  {
    alias: "--sd-risk-retained",
    target: "--sd-tier-whale",
    scope: "dashboard",
  },
  {
    alias: "--sd-risk-watch",
    target: "--sd-palette-amber-400",
    scope: "dashboard",
  },
];

/** Untyped `:root` declarations for [layout], [motion] and [cas_states]. */
export const ROOT_OPTION_DECLARATIONS: readonly string[] = [
  "  --sd-layout-grid-unit: 4px;",
  "  --sd-layout-card-padding: 12px;",
  "  --sd-layout-row-height-compact: 28px;",
  "  --sd-layout-row-height-comfortable: 36px;",
  "  --sd-layout-border-hairline-width: 1px;",
  "  --sd-layout-border-interactive-width: 1px;",
  "  --sd-layout-focus-ring-width: 2px;",
  "  --sd-layout-focus-ring-offset: 2px;",
  "  --sd-layout-radius-badge: 4px;",
  "  --sd-layout-radius-card: 6px;",
  "  --sd-layout-radius-modal: 8px;",
  "  --sd-motion-aria-live-coalesce: 500ms;",
  "  --sd-motion-tooltip-delay: 250ms;",
  "  --sd-motion-drawer-transition: 140ms;",
  "  --sd-motion-pulse-critical-period: 1600ms;",
  "  --sd-cas-committed: #34d399;",
  "  --sd-cas-committed-bg: #0a2922;",
  "  --sd-cas-committed-border: #10b981;",
  '  --sd-cas-committed-glyph: "✓";',
  "  --sd-cas-retry: #38bdf8;",
  "  --sd-cas-retry-bg: #0c2438;",
  "  --sd-cas-retry-border: #29b6f6;",
  '  --sd-cas-retry-glyph: "↻";',
  "  --sd-cas-conflict: #fbbf24;",
  "  --sd-cas-conflict-bg: #2b200c;",
  "  --sd-cas-conflict-border: #f59e0b;",
  '  --sd-cas-conflict-glyph: "⚡";',
  "  --sd-cas-quarantined: #fca5a5;",
  "  --sd-cas-quarantined-bg: #2d161d;",
  "  --sd-cas-quarantined-border: #ff7878;",
  '  --sd-cas-quarantined-glyph: "⛔";',
  "  --sd-font-sans:",
  '    -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans", Ubuntu,',
  '    Cantarell, "Helvetica Neue", sans-serif;',
  "  --sd-font-mono:",
  '    ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono",',
  "    monospace;",
  "  --sd-z-sticky-header: 10;",
  "  --sd-z-frozen-col: 11;",
  "  --sd-z-inspector: 20;",
  "  --sd-z-pty: 30;",
  "  --sd-z-banner: 40;",
  "  --sd-z-modal: 50;",
];
