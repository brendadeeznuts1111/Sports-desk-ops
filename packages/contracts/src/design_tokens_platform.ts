/**
 * Multi-OS Platform Design Tokens & Organized Color Tables.
 *
 * Single pure TypeScript module (zero Node/DOM runtime dependencies) that organizes SportsDesk's
 * canonical design tokens (`design/tokens.toml` v1.5.0 + `packages/ui/src/styles/tokens.css`)
 * into structured color tables and multi-OS native platform targets:
 *   - Web (CSS Custom Properties + Display P3 + Light/Dark)
 *   - macOS (AppKit / SwiftUI + Display P3)
 *   - iOS / iPadOS (SwiftUI / UIKit Dynamic Colors + 44pt HIG)
 *   - Windows 11 (WinUI 3 / Fluent XAML ResourceDictionary)
 *   - Android (Jetpack Compose / Material 3 ColorScheme + dp/sp)
 *   - Linux & POSIX CLI (GTK4 @define-color + 24-bit ANSI TrueColor / NO_COLOR)
 *   - W3C DTCG JSON (`tokens.dtcg.json`)
 *
 * @file Packages/contracts/src/design_tokens_platform.ts
 */

export type PlatformOsId =
  "web" | "macos" | "ios" | "windows" | "android" | "linux-cli";
export type PlatformExportFormat = PlatformOsId | "w3c-dtcg";
export type TokenThemeMode = "dark" | "light";
export type ColorTableId =
  | "surfaces-text"
  | "chromatic-risk"
  | "sla-cas"
  | "channels-routes"
  | "ansi-terminal";
export type WcagContrastGrade = "AAA" | "AA" | "AA-Large" | "Fail";

export interface ColorTableGroupSpec {
  readonly id: ColorTableId;
  readonly title: string;
  readonly subtitle: string;
  readonly defaultDarkBgHex: string;
  readonly defaultLightBgHex: string;
}

export interface ColorTableRow {
  readonly id: string;
  readonly table: ColorTableId;
  readonly cssVar: string;
  readonly aliasVar?: string | undefined;
  readonly label: string;
  readonly role: string;
  readonly darkHex: string;
  readonly lightHex: string;
  readonly darkP3?: string | undefined;
  readonly lightP3?: string | undefined;
  readonly oklchDark?: string | undefined;
  readonly glyph?: string | undefined;
  readonly layerId?: string | undefined;
  readonly ansiCode?: number | undefined;
  readonly sgrFg?: string | undefined;
  readonly pairedBgDarkHex?: string | undefined;
  readonly pairedBgLightHex?: string | undefined;
  readonly isSurface?: boolean | undefined;
}

export interface PlatformOsProfile {
  readonly id: PlatformOsId;
  readonly name: string;
  readonly shortName: string;
  readonly family: "Web" | "Apple" | "Microsoft" | "Google" | "Linux / POSIX";
  readonly colorSpace: string;
  readonly unit: "px" | "pt" | "dp";
  readonly fontSans: string;
  readonly fontMono: string;
  readonly minTouchTarget: string;
  readonly borderHairline: string;
  readonly spacingBase: string;
  readonly radii: {
    readonly badge: string;
    readonly card: string;
    readonly modal: string;
  };
  readonly motionFastMs: number;
  readonly modifierKey: string;
  readonly exportFilename: string;
  readonly exportLanguage: string;
  readonly accessibilityNotes: string;
}

export interface SharedGeometryTokenRow {
  readonly id: string;
  readonly cssVar: string;
  readonly category:
    | "Spacing"
    | "Row Density"
    | "Radius"
    | "Focus & Border"
    | "Motion"
    | "Z-Index";
  readonly label: string;
  readonly webValue: string;
  readonly applePt: string;
  readonly windowsPx: string;
  readonly androidDp: string;
  readonly linuxCli: string;
}

export interface PlatformTokenExportArtifact {
  readonly format: PlatformExportFormat;
  readonly theme: TokenThemeMode;
  readonly filename: string;
  readonly mimeType: string;
  readonly language: string;
  readonly tokenCount: number;
  readonly content: string;
}

export const DESIGN_TOKENS_PLATFORM_VERSION = "1.5.0" as const;

export const COLOR_TABLE_GROUPS: readonly ColorTableGroupSpec[] = [
  {
    id: "surfaces-text",
    title: "Surfaces, Borders & Typography",
    subtitle:
      "60/30 neutral canvas, elevation ladder, hairline/interactive borders, and WCAG text ramp",
    defaultDarkBgHex: "#0b1120",
    defaultLightBgHex: "#ffffff",
  },
  {
    id: "chromatic-risk",
    title: "Chromatic Primitives & Risk Grammar",
    subtitle:
      "Wide-gamut Display P3 primaries, desk exposure vs. retained hold surfaces, and system status",
    defaultDarkBgHex: "#0b1120",
    defaultLightBgHex: "#ffffff",
  },
  {
    id: "sla-cas",
    title: "SLA Freshness & R2 CAS Lifecycle",
    subtitle:
      "Paired foreground/background/border triplets with non-color CVD glyphs",
    defaultDarkBgHex: "#0b1120",
    defaultLightBgHex: "#ffffff",
  },
  {
    id: "channels-routes",
    title: "Ingestion Channels (L17–L24D) & Risk Routes (R01–R04)",
    subtitle:
      "Channel provenance accents and decision-route thresholds calibrated for >= 4.5:1 AA",
    defaultDarkBgHex: "#202f4a",
    defaultLightBgHex: "#ffffff",
  },
  {
    id: "ansi-terminal",
    title: "ANSI / PTY 16-Color Terminal Table",
    subtitle:
      "Deterministic xterm-direct / Ghostty / Windows Terminal 0–15 palette & 24-bit TrueColor SGR",
    defaultDarkBgHex: "#04070e",
    defaultLightBgHex: "#f8fafc",
  },
] as const;

export const PLATFORM_COLOR_ROWS: readonly ColorTableRow[] = [
  // ── Table 1: Surfaces, Borders & Typography ────────────────────────────────
  {
    id: "surface.bg",
    table: "surfaces-text",
    cssVar: "--sd-surface-bg",
    aliasVar: "--surface-page",
    label: "Canvas Background",
    role: "Main application canvas & shell backdrop",
    darkHex: "#070b14",
    lightHex: "#f1f5f9",
    oklchDark: "oklch(10% 0.02 260)",
    pairedBgDarkHex: "#f1f5f9",
    pairedBgLightHex: "#0f172a",
    isSurface: true,
  },
  {
    id: "surface.cli",
    table: "surfaces-text",
    cssVar: "--sd-surface-cli",
    aliasVar: "--bg-cli",
    label: "CLI Terminal Surface",
    role: "Locked dark ANSI terminal surface (ignores ambient COLORFGBG)",
    darkHex: "#04070e",
    lightHex: "#0f172a",
    pairedBgDarkHex: "#f1f5f9",
    pairedBgLightHex: "#f1f5f9",
    isSurface: true,
  },
  {
    id: "surface.card",
    table: "surfaces-text",
    cssVar: "--sd-surface-card",
    aliasVar: "--surface-panel",
    label: "Card / Panel Surface",
    role: "Primary content panels, cards, and table bodies",
    darkHex: "#0b1120",
    lightHex: "#ffffff",
    oklchDark: "oklch(14% 0.03 260)",
    pairedBgDarkHex: "#f1f5f9",
    pairedBgLightHex: "#0f172a",
    isSurface: true,
  },
  {
    id: "surface.elevated",
    table: "surfaces-text",
    cssVar: "--sd-surface-elevated",
    aliasVar: "--surface-elevated",
    label: "Elevated Surface",
    role: "Modals, inspector drawers, and floating popovers",
    darkHex: "#121c31",
    lightHex: "#f8fafc",
    oklchDark: "oklch(18% 0.04 260)",
    pairedBgDarkHex: "#f1f5f9",
    pairedBgLightHex: "#0f172a",
    isSurface: true,
  },
  {
    id: "surface.hover",
    table: "surfaces-text",
    cssVar: "--sd-surface-hover",
    aliasVar: "--row-hover",
    label: "Interactive Hover",
    role: "Hovered table rows, cards, and segmented controls",
    darkHex: "#19263d",
    lightHex: "#e2e8f0",
    pairedBgDarkHex: "#f1f5f9",
    pairedBgLightHex: "#0f172a",
    isSurface: true,
  },
  {
    id: "surface.raised",
    table: "surfaces-text",
    cssVar: "--sd-surface-raised",
    aliasVar: "--card-raised",
    label: "Raised Strip",
    role: "Sticky table headers, toolbar strips, and sub-cards",
    darkHex: "#202f4a",
    lightHex: "#e2e8f0",
    pairedBgDarkHex: "#f1f5f9",
    pairedBgLightHex: "#0f172a",
    isSurface: true,
  },
  {
    id: "surface.selected",
    table: "surfaces-text",
    cssVar: "--sd-surface-selected",
    aliasVar: "--card-selected",
    label: "Selected Row / Tab",
    role: "Active roving tab slot and selected data grid row",
    darkHex: "#0f3a5d",
    lightHex: "#dbeafe",
    pairedBgDarkHex: "#f1f5f9",
    pairedBgLightHex: "#0f172a",
    isSurface: true,
  },
  {
    id: "border.hairline",
    table: "surfaces-text",
    cssVar: "--sd-surface-border",
    aliasVar: "--border-default",
    label: "Hairline Border",
    role: "Structural 1px dividers and flat panel boundaries",
    darkHex: "#243247",
    lightHex: "#cbd5e1",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "border.strong",
    table: "surfaces-text",
    cssVar: "--sd-border-strong",
    aliasVar: "--border-strong",
    label: "Strong Interactive Border",
    role: "Input outlines, active controls, and keycap edges (>= 3:1 UI)",
    darkHex: "#7085a1",
    lightHex: "#64748b",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "focus.ring",
    table: "surfaces-text",
    cssVar: "--sd-focus-ring",
    aliasVar: "--accent-primary",
    label: "Keyboard Focus Ring",
    role: "2px visible focus ring for keyboard roving tabindex",
    darkHex: "#38bdf8",
    lightHex: "#0284c7",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "text.primary",
    table: "surfaces-text",
    cssVar: "--sd-text-primary",
    aliasVar: "--text-primary",
    label: "Primary Text",
    role: "Headings, primary metrics, and high-emphasis body copy",
    darkHex: "#f1f5f9",
    lightHex: "#0f172a",
    oklchDark: "oklch(96% 0.01 260)",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "text.secondary",
    table: "surfaces-text",
    cssVar: "--sd-text-secondary",
    aliasVar: "--text-secondary",
    label: "Secondary Text",
    role: "Subheadings, secondary values, and interactive labels",
    darkHex: "#cbd5e1",
    lightHex: "#334155",
    oklchDark: "oklch(84% 0.02 260)",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "text.muted",
    table: "surfaces-text",
    cssVar: "--sd-text-muted",
    aliasVar: "--text-muted",
    label: "Muted Metadata Text",
    role: "Table column headers, captions, and timestamps (>= 4.5:1 AA)",
    darkHex: "#94a3b8",
    lightHex: "#475569",
    oklchDark: "oklch(68% 0.03 260)",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },

  // ── Table 2: Chromatic Primitives & Risk Grammar ───────────────────────────
  {
    id: "color.red",
    table: "chromatic-risk",
    cssVar: "--color-red",
    aliasVar: "--risk-exposure",
    label: "Chromatic Red / Exposure",
    role: "Desk exposure threat, critical alert, originator signal",
    darkHex: "#f87171",
    lightHex: "#dc2626",
    darkP3: "color(display-p3 0.9415 0.4492 0.431)",
    lightP3: "color(display-p3 0.8299 0.1671 0.1052)",
    oklchDark: "oklch(63% 0.22 25)",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "color.amber",
    table: "chromatic-risk",
    cssVar: "--color-amber",
    aliasVar: "--risk-watch",
    label: "Chromatic Amber / Watch",
    role: "Syndicate steam watch, warning advisory, pending threshold",
    darkHex: "#fbbf24",
    lightHex: "#b45309",
    darkP3: "color(display-p3 0.9695 0.7543 0.09)",
    lightP3: "color(display-p3 0.684 0.3313 0.03)",
    oklchDark: "oklch(80% 0.16 80)",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "color.green",
    table: "chromatic-risk",
    cssVar: "--color-green",
    aliasVar: "--risk-retained",
    label: "Chromatic Green / Retained",
    role: "Desk retained hold (+Hold), healthy / nominal operation",
    darkHex: "#4ade80",
    lightHex: "#15803d",
    darkP3: "color(display-p3 0.3974 0.8713 0.4904)",
    lightP3: "color(display-p3 0.1802 0.5025 0.2296)",
    oklchDark: "oklch(80% 0.18 145)",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "color.blue",
    table: "chromatic-risk",
    cssVar: "--color-blue",
    aliasVar: "--accent-primary",
    label: "Chromatic Blue / Accent",
    role: "Primary interactive CTA, active tabs, and focus outline",
    darkHex: "#38bdf8",
    lightHex: "#0284c7",
    darkP3: "color(display-p3 0.3041 0.7362 0.9822)",
    lightP3: "color(display-p3 0.1369 0.5123 0.7896)",
    oklchDark: "oklch(74% 0.14 220)",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "color.violet",
    table: "chromatic-risk",
    cssVar: "--color-violet",
    aliasVar: "--purple",
    label: "Chromatic Violet / Latency Arb",
    role: "Latency arbitrage / sharp shrinkage annotation",
    darkHex: "#c084fc",
    lightHex: "#7c3aed",
    darkP3: "color(display-p3 0.7311 0.5112 0.9986)",
    lightP3: "color(display-p3 0.4603 0.2047 0.9425)",
    oklchDark: "oklch(68% 0.18 300)",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "risk.exposure.bg",
    table: "chromatic-risk",
    cssVar: "--risk-exposure-bg",
    label: "Exposure Row Tint",
    role: "Tinted table row backing for desk exposure alerts",
    darkHex: "#271418",
    lightHex: "#fef2f2",
    oklchDark: "oklch(22% 0.06 25)",
    pairedBgDarkHex: "#f87171",
    pairedBgLightHex: "#dc2626",
    isSurface: true,
  },
  {
    id: "risk.retained.bg",
    table: "chromatic-risk",
    cssVar: "--risk-retained-bg",
    label: "Retained Row Tint",
    role: "Tinted table row backing for positive desk hold",
    darkHex: "#0f241a",
    lightHex: "#f0fdf4",
    oklchDark: "oklch(22% 0.05 155)",
    pairedBgDarkHex: "#4ade80",
    pairedBgLightHex: "#15803d",
    isSurface: true,
  },
  {
    id: "risk.watch.bg",
    table: "chromatic-risk",
    cssVar: "--risk-watch-bg",
    label: "Watch Row Tint",
    role: "Tinted table row backing for steam watch items",
    darkHex: "#262010",
    lightHex: "#fffbeb",
    oklchDark: "oklch(24% 0.04 80)",
    pairedBgDarkHex: "#fbbf24",
    pairedBgLightHex: "#b45309",
    isSurface: true,
  },

  // ── Table 3: SLA Freshness & R2 CAS Lifecycle ──────────────────────────────
  {
    id: "sla.fresh",
    table: "sla-cas",
    cssVar: "--sd-sla-fresh",
    label: "SLA Fresh",
    role: "Publish age & data window within SLA (bg #0a2922 / border #10b981)",
    darkHex: "#34d399",
    lightHex: "#047857",
    glyph: "●",
    pairedBgDarkHex: "#0a2922",
    pairedBgLightHex: "#ecfdf5",
  },
  {
    id: "sla.warn",
    table: "sla-cas",
    cssVar: "--sd-sla-warn",
    label: "SLA Warn",
    role: "Half-window aging advisory; polling active (bg #0c2438 / border #29b6f6)",
    darkHex: "#38bdf8",
    lightHex: "#0369a1",
    glyph: "◐",
    pairedBgDarkHex: "#0c2438",
    pairedBgLightHex: "#f0f9ff",
  },
  {
    id: "sla.stale",
    table: "sla-cas",
    cssVar: "--sd-sla-stale",
    label: "SLA Stale",
    role: "Publish or window lag breached; dashed border (bg #2b200c / border #f59e0b)",
    darkHex: "#fbbf24",
    lightHex: "#b45309",
    glyph: "▲",
    pairedBgDarkHex: "#2b200c",
    pairedBgLightHex: "#fffbeb",
  },
  {
    id: "sla.poison",
    table: "sla-cas",
    cssVar: "--sd-sla-poison",
    label: "SLA Poison",
    role: "Snapshot poison bit or HTML-on-200 quarantine; double border (bg #2d161d)",
    darkHex: "#fca5a5",
    lightHex: "#b91c1c",
    glyph: "✖",
    pairedBgDarkHex: "#2d161d",
    pairedBgLightHex: "#fef2f2",
  },
  {
    id: "cas.committed",
    table: "sla-cas",
    cssVar: "--sd-cas-committed",
    label: "CAS Committed",
    role: "Atomic If-Match ETag manifest pointer committed to R2",
    darkHex: "#34d399",
    lightHex: "#047857",
    glyph: "✓",
    pairedBgDarkHex: "#0a2922",
    pairedBgLightHex: "#ecfdf5",
  },
  {
    id: "cas.retry",
    table: "sla-cas",
    cssVar: "--sd-cas-retry",
    label: "CAS Retry Backoff",
    role: "Bounded CAS jitter retry in progress",
    darkHex: "#38bdf8",
    lightHex: "#0369a1",
    glyph: "↻",
    pairedBgDarkHex: "#0c2438",
    pairedBgLightHex: "#f0f9ff",
  },
  {
    id: "cas.conflict",
    table: "sla-cas",
    cssVar: "--sd-cas-conflict",
    label: "CAS Conflict 412",
    role: "HTTP 412 Precondition Failed ETag race; re-reading latest manifest",
    darkHex: "#fbbf24",
    lightHex: "#b45309",
    glyph: "⚡",
    pairedBgDarkHex: "#2b200c",
    pairedBgLightHex: "#fffbeb",
  },
  {
    id: "cas.quarantined",
    table: "sla-cas",
    cssVar: "--sd-cas-quarantined",
    label: "CAS Quarantined",
    role: "CAS retry budget exhausted or poison bit latched; write halted",
    darkHex: "#fca5a5",
    lightHex: "#b91c1c",
    glyph: "⛔",
    pairedBgDarkHex: "#2d161d",
    pairedBgLightHex: "#fef2f2",
  },

  // ── Table 4: Ingestion Channels (L17–L24D) & Risk Routes (R01–R04) ─────────
  {
    id: "channel.l17.drop",
    table: "channels-routes",
    cssVar: "--sd-tier-drop",
    label: "L17 Non-Sports Drop",
    role: "Stage 1 drop (casino / virtual)",
    layerId: "L17.N0000",
    glyph: "·",
    darkHex: "#94a3b8",
    lightHex: "#475569",
    pairedBgDarkHex: "#0b1120",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "channel.l18.retail",
    table: "channels-routes",
    cssVar: "--sd-tier-retail",
    label: "L18 Retail Internet",
    role: "Retail pregame baseline gate (SLA <= 1500ms)",
    layerId: "L18.N0204",
    glyph: "○",
    darkHex: "#29b6f6",
    lightHex: "#0284c7",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "channel.l19.blocked",
    table: "channels-routes",
    cssVar: "--sd-tier-blocked",
    label: "L19 Blocked Sentinel",
    role: "Zero-stake noise filter & sentinel drop",
    layerId: "L19.N0518",
    glyph: "⊘",
    darkHex: "#8fa3bf",
    lightHex: "#475569",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "channel.l20.gateway",
    table: "channels-routes",
    cssVar: "--sd-tier-gateway",
    aliasVar: "--emerald",
    label: "L20 Equilibrium Gateway",
    role: "Equilibrium confirm & vig gate (SLA <= 1000ms)",
    layerId: "L20.N1105",
    glyph: "◆",
    darkHex: "#22d39a",
    lightHex: "#047857",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "channel.l21.alert",
    table: "channels-routes",
    cssVar: "--sd-tier-alert",
    aliasVar: "--danger",
    label: "L21 Alert Twin",
    role: "Syndicate sub-account syntax & twin buffer (SLA <= 250ms)",
    layerId: "L21.N0884",
    glyph: "▲",
    darkHex: "#ff7878",
    lightHex: "#dc2626",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "channel.l22.steam",
    table: "channels-routes",
    cssVar: "--sd-tier-steam",
    aliasVar: "--amber",
    label: "L22 GSBuilder Steam",
    role: "Steam / line-chase phrasing & SGP builder (SLA <= 1000ms)",
    layerId: "L22.N1402",
    glyph: "⚡",
    darkHex: "#f59e0b",
    lightHex: "#b45309",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "channel.l23.whale",
    table: "channels-routes",
    cssVar: "--sd-tier-whale",
    aliasVar: "--sd-state-ok",
    label: "L23 GSLive Whale",
    role: "Partner 118 in-play whale sizing anomaly (SLA <= 500ms)",
    layerId: "L23.N0412",
    glyph: "★",
    darkHex: "#4ade80",
    lightHex: "#15803d",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "channel.l24.recBias",
    table: "channels-routes",
    cssVar: "--sd-tier-rec-bias",
    aliasVar: "--accent",
    label: "L24 CSLevel2 Rec Bias",
    role: "Secondary syndicate / recreational longshot feed (SLA <= 2000ms)",
    layerId: "L24.N2019",
    glyph: "◇",
    darkHex: "#7dd3fc",
    lightHex: "#0369a1",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "channel.l24b.liveCws",
    table: "channels-routes",
    cssVar: "--sd-tier-live-cws",
    label: "L24B LiveBetting CWS",
    role: "Fantasy402 native in-play feed (SLA <= 750ms)",
    layerId: "L24B.N2110",
    glyph: "◉",
    darkHex: "#67e8f9",
    lightHex: "#0e7490",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "channel.l24c.phone",
    table: "channels-routes",
    cssVar: "--sd-tier-phone",
    aliasVar: "--sd-state-info",
    label: "L24C Phone Clerk",
    role: "Clerk-assisted phone ticket ingestion (SLA <= 1500ms)",
    layerId: "L24C.N2204",
    glyph: "☎",
    darkHex: "#a5b4fc",
    lightHex: "#4338ca",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "channel.l24d.house",
    table: "channels-routes",
    cssVar: "--sd-tier-house",
    label: "L24D House Ledger",
    role: "Agent / admin / house transfer & offset ledger",
    layerId: "L24D.N2308",
    glyph: "▣",
    darkHex: "#e2e8f0",
    lightHex: "#334155",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "route.r04.devig",
    table: "channels-routes",
    cssVar: "--sd-route-devig",
    aliasVar: "--cyan",
    label: "Route 04 Devig Consensus",
    role: "Steam convergence & consensus price arbitration (<= 5000ms lag)",
    layerId: "L25.N1882",
    darkHex: "#22d3ee",
    lightHex: "#0e7490",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "route.r02.sharp",
    table: "channels-routes",
    cssVar: "--sd-route-sharp",
    aliasVar: "--purple",
    label: "Route 02 Sharp Shrinkage",
    role: "Bayesian sharp detection & CLV margin decay (tau* >= 6800 bps)",
    layerId: "L26.N3104",
    darkHex: "#c892ff",
    lightHex: "#7c3aed",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "route.r01.pending",
    table: "channels-routes",
    cssVar: "--sd-route-pending",
    label: "Route 01 Liquidity Breaker",
    role: "Order book exhaustion & circuit breaker halt (>= $1,000 depth)",
    layerId: "L27.N0912",
    darkHex: "#fb923c",
    lightHex: "#c2410c",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },
  {
    id: "route.r03.manager",
    table: "channels-routes",
    cssVar: "--sd-route-manager",
    label: "Route 03 Manager Terminal",
    role: "Terminal risk containment & manager limit clamp (tox >= 80)",
    layerId: "L28.N2501",
    darkHex: "#ff758f",
    lightHex: "#be123c",
    pairedBgDarkHex: "#202f4a",
    pairedBgLightHex: "#ffffff",
  },

  // ── Table 5: ANSI / PTY 16-Color Terminal Palette ──────────────────────────
  {
    id: "ansi.black",
    table: "ansi-terminal",
    cssVar: "--ansi-black",
    label: "ANSI 0 · Black",
    role: "Standard dark slate backing in xterm / Ghostty / Windows Terminal",
    ansiCode: 0,
    sgrFg: "30",
    darkHex: "#0f172a",
    lightHex: "#1e293b",
    pairedBgDarkHex: "#f1f5f9",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.red",
    table: "ansi-terminal",
    cssVar: "--ansi-red",
    label: "ANSI 1 · Red",
    role: "Errors, diff deletions, redacted secrets",
    ansiCode: 1,
    sgrFg: "31",
    darkHex: "#f87171",
    lightHex: "#dc2626",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.green",
    table: "ansi-terminal",
    cssVar: "--ansi-green",
    label: "ANSI 2 · Green",
    role: "Passing checks, diff additions, healthy status",
    ansiCode: 2,
    sgrFg: "32",
    darkHex: "#4ade80",
    lightHex: "#15803d",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.yellow",
    table: "ansi-terminal",
    cssVar: "--ansi-yellow",
    label: "ANSI 3 · Yellow",
    role: "Warnings, inline code highlights, latency caution",
    ansiCode: 3,
    sgrFg: "33",
    darkHex: "#fbbf24",
    lightHex: "#b45309",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.blue",
    table: "ansi-terminal",
    cssVar: "--ansi-blue",
    label: "ANSI 4 · Blue",
    role: "Section headings, commands, and OSC 8 hyperlinks",
    ansiCode: 4,
    sgrFg: "34",
    darkHex: "#38bdf8",
    lightHex: "#0284c7",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.magenta",
    table: "ansi-terminal",
    cssVar: "--ansi-magenta",
    label: "ANSI 5 · Magenta",
    role: "Route markers, keywords, and fixture provenance",
    ansiCode: 5,
    sgrFg: "35",
    darkHex: "#c084fc",
    lightHex: "#7c3aed",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.cyan",
    table: "ansi-terminal",
    cssVar: "--ansi-cyan",
    label: "ANSI 6 · Cyan",
    role: "Paths, symbols, and consensus telemetry",
    ansiCode: 6,
    sgrFg: "36",
    darkHex: "#22d3ee",
    lightHex: "#0e7490",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.white",
    table: "ansi-terminal",
    cssVar: "--ansi-white",
    label: "ANSI 7 · White",
    role: "Primary terminal foreground text",
    ansiCode: 7,
    sgrFg: "37",
    darkHex: "#f1f5f9",
    lightHex: "#0f172a",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.brightBlack",
    table: "ansi-terminal",
    cssVar: "--ansi-bright-black",
    label: "ANSI 8 · Bright Black",
    role: "Comments, dim separators, and gutter line numbers",
    ansiCode: 8,
    sgrFg: "90",
    darkHex: "#334155",
    lightHex: "#64748b",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.brightRed",
    table: "ansi-terminal",
    cssVar: "--ansi-bright-red",
    label: "ANSI 9 · Bright Red",
    role: "High-emphasis panic / poison banner text",
    ansiCode: 9,
    sgrFg: "91",
    darkHex: "#fca5a5",
    lightHex: "#b91c1c",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.brightGreen",
    table: "ansi-terminal",
    cssVar: "--ansi-bright-green",
    label: "ANSI 10 · Bright Green",
    role: "High-emphasis committed / live stream output",
    ansiCode: 10,
    sgrFg: "92",
    darkHex: "#86efac",
    lightHex: "#166534",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.brightYellow",
    table: "ansi-terminal",
    cssVar: "--ansi-bright-yellow",
    label: "ANSI 11 · Bright Yellow",
    role: "High-emphasis conflict / threshold alert",
    ansiCode: 11,
    sgrFg: "93",
    darkHex: "#fde047",
    lightHex: "#92400e",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.brightBlue",
    table: "ansi-terminal",
    cssVar: "--ansi-bright-blue",
    label: "ANSI 12 · Bright Blue",
    role: "Highlighted flags, active focus hints",
    ansiCode: 12,
    sgrFg: "94",
    darkHex: "#7dd3fc",
    lightHex: "#0369a1",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.brightMagenta",
    table: "ansi-terminal",
    cssVar: "--ansi-bright-magenta",
    label: "ANSI 13 · Bright Magenta",
    role: "Bright AST / fixture highlight",
    ansiCode: 13,
    sgrFg: "95",
    darkHex: "#e9d5ff",
    lightHex: "#6d28d9",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.brightCyan",
    table: "ansi-terminal",
    cssVar: "--ansi-bright-cyan",
    label: "ANSI 14 · Bright Cyan",
    role: "Bright live in-play stream highlight",
    ansiCode: 14,
    sgrFg: "96",
    darkHex: "#67e8f9",
    lightHex: "#155e75",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
  {
    id: "ansi.brightWhite",
    table: "ansi-terminal",
    cssVar: "--ansi-bright-white",
    label: "ANSI 15 · Bright White",
    role: "Maximum contrast emphasis on dark terminal",
    ansiCode: 15,
    sgrFg: "97",
    darkHex: "#ffffff",
    lightHex: "#020617",
    pairedBgDarkHex: "#04070e",
    pairedBgLightHex: "#f8fafc",
  },
] as const;

export const MULTI_OS_PLATFORM_PROFILES: readonly PlatformOsProfile[] = [
  {
    id: "web",
    name: "Web (CSS / Display P3)",
    shortName: "Web",
    family: "Web",
    colorSpace: "sRGB fallback + @supports Display P3",
    unit: "px",
    fontSans: '"Plus Jakarta Sans", system-ui, sans-serif',
    fontMono: '"JetBrains Mono", ui-monospace, monospace',
    minTouchTarget: "40px desktop / 44px touch",
    borderHairline: "1px",
    spacingBase: "4px",
    radii: { badge: "4px", card: "6px", modal: "8px" },
    motionFastMs: 140,
    modifierKey: "⌘ / Ctrl",
    exportFilename: "tokens.web.css",
    exportLanguage: "css",
    accessibilityNotes:
      "Honors prefers-color-scheme, prefers-contrast: more, prefers-reduced-motion, and data-dashboard-theme.",
  },
  {
    id: "macos",
    name: "macOS (AppKit / SwiftUI)",
    shortName: "macOS",
    family: "Apple",
    colorSpace: "Display P3 wide gamut (Retina)",
    unit: "pt",
    fontSans: '".AppleSystemUIFont", "SF Pro Text", sans-serif',
    fontMono: '"SF Mono", "JetBrains Mono", monospace',
    minTouchTarget: "28pt pointer / 40pt toolbar",
    borderHairline: "0.5pt (1px @2x)",
    spacingBase: "4pt",
    radii: { badge: "4pt", card: "6pt", modal: "10pt" },
    motionFastMs: 150,
    modifierKey: "⌘ Command",
    exportFilename: "SportsDeskTokens.macOS.swift",
    exportLanguage: "swift",
    accessibilityNotes:
      "Uses NSColor/SwiftUI dynamic Light/Dark providers, Display P3 primaries, and Increase Contrast variants.",
  },
  {
    id: "ios",
    name: "iOS / iPadOS (SwiftUI)",
    shortName: "iOS",
    family: "Apple",
    colorSpace: "Display P3 wide gamut (OLED / ProMotion)",
    unit: "pt",
    fontSans: '"SF Pro Text", system-ui, sans-serif',
    fontMono: '"SF Mono", monospace',
    minTouchTarget: "44pt (Apple HIG minimum)",
    borderHairline: "0.5pt (hairline)",
    spacingBase: "4pt",
    radii: { badge: "6pt", card: "10pt", modal: "14pt" },
    motionFastMs: 180,
    modifierKey: "⌘ (iPadOS keyboard)",
    exportFilename: "SportsDeskTokens.iOS.swift",
    exportLanguage: "swift",
    accessibilityNotes:
      "Enforces 44pt touch targets, Dynamic Type scaling, safe-area insets, and Reduce Motion crossfade fallback.",
  },
  {
    id: "windows",
    name: "Windows 11 (Fluent / WinUI 3)",
    shortName: "Windows",
    family: "Microsoft",
    colorSpace: "sRGB #AARRGGBB + Forced Colors High Contrast",
    unit: "px",
    fontSans: '"Segoe UI Variable", "Segoe UI", sans-serif',
    fontMono: '"Cascadia Mono", Consolas, monospace',
    minTouchTarget: "40px (Fluent control minimum)",
    borderHairline: "1px",
    spacingBase: "4px",
    radii: { badge: "4px", card: "6px", modal: "8px" },
    motionFastMs: 140,
    modifierKey: "Ctrl",
    exportFilename: "SportsDeskTokens.WinUI.xaml",
    exportLanguage: "xml",
    accessibilityNotes:
      "Maps ThemeDictionaries (Dark/Light/HighContrast) to WinUI SolidColorBrush resources with visible focus visuals.",
  },
  {
    id: "android",
    name: "Android (Jetpack Compose / M3)",
    shortName: "Android",
    family: "Google",
    colorSpace: "sRGB 0xAARRGGBB (Material 3 ColorScheme)",
    unit: "dp",
    fontSans: '"Roboto", "Plus Jakarta Sans", sans-serif',
    fontMono: '"JetBrains Mono", "Roboto Mono", monospace',
    minTouchTarget: "48dp (Material 3 minimum)",
    borderHairline: "1dp",
    spacingBase: "4dp",
    radii: { badge: "4dp", card: "8dp", modal: "12dp" },
    motionFastMs: 160,
    modifierKey: "Ctrl (hardware keyboard)",
    exportFilename: "SportsDeskTokens.kt",
    exportLanguage: "kotlin",
    accessibilityNotes:
      "Enforces 48dp touch targets, sp-scaled typography, and darkColorScheme / lightColorScheme parity.",
  },
  {
    id: "linux-cli",
    name: "Linux Desktop & POSIX CLI",
    shortName: "Linux / CLI",
    family: "Linux / POSIX",
    colorSpace: "GTK4 sRGB @define-color + 24-bit ANSI TrueColor",
    unit: "px",
    fontSans: '"Cantarell", "Noto Sans", "Ubuntu", sans-serif',
    fontMono: '"JetBrains Mono", "DejaVu Sans Mono", monospace',
    minTouchTarget: "36px GTK4 / 1 cell TTY",
    borderHairline: "1px",
    spacingBase: "4px",
    radii: { badge: "4px", card: "6px", modal: "8px" },
    motionFastMs: 120,
    modifierKey: "Ctrl / Super",
    exportFilename: "sportsdesk-tokens.gtk.css",
    exportLanguage: "css",
    accessibilityNotes:
      "Locks CLI dark canvas (#04070e) against COLORFGBG drift and degrades cleanly to plain ASCII when NO_COLOR is set.",
  },
] as const;

export const SHARED_GEOMETRY_TOKENS: readonly SharedGeometryTokenRow[] = [
  {
    id: "layout.gridUnit",
    cssVar: "--sd-layout-grid-unit",
    category: "Spacing",
    label: "Base Grid Unit",
    webValue: "4px",
    applePt: "4pt",
    windowsPx: "4px",
    androidDp: "4dp",
    linuxCli: "4px / 1ch",
  },
  {
    id: "layout.cardPadding",
    cssVar: "--sd-layout-card-padding",
    category: "Spacing",
    label: "Container Padding",
    webValue: "12px",
    applePt: "12pt",
    windowsPx: "12px",
    androidDp: "12dp",
    linuxCli: "12px / 2ch",
  },
  {
    id: "layout.rowCompact",
    cssVar: "--sd-layout-row-height-compact",
    category: "Row Density",
    label: "Compact Grid Row",
    webValue: "28px",
    applePt: "28pt",
    windowsPx: "28px",
    androidDp: "32dp",
    linuxCli: "28px / 1 row",
  },
  {
    id: "layout.rowComfortable",
    cssVar: "--sd-layout-row-height-comfortable",
    category: "Row Density",
    label: "Comfortable Grid Row",
    webValue: "36px",
    applePt: "36pt (44pt iOS)",
    windowsPx: "36px",
    androidDp: "48dp",
    linuxCli: "36px / 1 row",
  },
  {
    id: "layout.radiusBadge",
    cssVar: "--sd-layout-radius-badge",
    category: "Radius",
    label: "Control / Badge Radius",
    webValue: "4px",
    applePt: "4pt (6pt iOS)",
    windowsPx: "4px",
    androidDp: "4dp",
    linuxCli: "4px",
  },
  {
    id: "layout.radiusCard",
    cssVar: "--sd-layout-radius-card",
    category: "Radius",
    label: "Card / Panel Radius",
    webValue: "6px",
    applePt: "6pt (10pt iOS)",
    windowsPx: "6px",
    androidDp: "8dp",
    linuxCli: "6px",
  },
  {
    id: "layout.radiusModal",
    cssVar: "--sd-layout-radius-modal",
    category: "Radius",
    label: "Modal / Sheet Radius",
    webValue: "8px",
    applePt: "10pt (14pt iOS)",
    windowsPx: "8px",
    androidDp: "12dp",
    linuxCli: "8px",
  },
  {
    id: "layout.focusRing",
    cssVar: "--sd-layout-focus-ring-width",
    category: "Focus & Border",
    label: "Focus Ring + Offset",
    webValue: "2px / 2px offset",
    applePt: "2pt / 2pt offset",
    windowsPx: "2px / 2px offset",
    androidDp: "2dp / 2dp offset",
    linuxCli: "2px / reverse SGR",
  },
  {
    id: "motion.drawerTransition",
    cssVar: "--sd-motion-drawer-transition",
    category: "Motion",
    label: "Drawer / Micro-Interaction",
    webValue: "140ms",
    applePt: "150ms (180ms iOS)",
    windowsPx: "140ms",
    androidDp: "160ms",
    linuxCli: "120ms / 0ms TTY",
  },
  {
    id: "motion.ariaLiveCoalesce",
    cssVar: "--sd-motion-aria-live-coalesce",
    category: "Motion",
    label: "Live Region Coalesce (<= 2 Hz)",
    webValue: "500ms",
    applePt: "500ms",
    windowsPx: "500ms",
    androidDp: "500ms",
    linuxCli: "500ms",
  },
  {
    id: "zIndex.layers",
    cssVar: "--z-sticky-header .. --z-modal",
    category: "Z-Index",
    label: "Stacking Ladder (Header -> Modal)",
    webValue: "10 / 11 / 20 / 30 / 40 / 50",
    applePt: "zIndex 10..50",
    windowsPx: "Canvas.ZIndex 10..50",
    androidDp: "zIndex(10f..50f)",
    linuxCli: "Overlay stack 10..50",
  },
] as const;

export function hexToRgb(
  hex: string,
): { readonly r: number; readonly g: number; readonly b: number } | null {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

export function formatRgbTuple(hex: string): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  return `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`;
}

export function formatAndroidComposeColor(hex: string): string {
  const clean = hex.trim().replace(/^#/, "").toUpperCase();
  return `Color(0xFF${clean})`;
}

export function formatWinUiColor(hex: string): string {
  const clean = hex.trim().replace(/^#/, "").toUpperCase();
  return `#FF${clean}`;
}

export function formatSwiftUiColor(
  hex: string,
  displayP3?: string | undefined,
): string {
  if (displayP3) {
    const match =
      /color\(\s*display-p3\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)/i.exec(
        displayP3,
      );
    if (match) {
      return `Color(.displayP3, red: ${match[1]}, green: ${match[2]}, blue: ${match[3]})`;
    }
  }
  const rgb = hexToRgb(hex);
  if (!rgb) return `Color("${hex}")`;
  return `Color(red: ${(rgb.r / 255).toFixed(4)}, green: ${(rgb.g / 255).toFixed(4)}, blue: ${(rgb.b / 255).toFixed(4)})`;
}

export function formatAnsiTrueColorSeq(hex: string): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return "";
  return `\\x1b[38;2;${rgb.r};${rgb.g};${rgb.b}m`;
}

function srgbChannelToLinear(channel255: number): number {
  const c = channel255 / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number | null {
  const rgb = hexToRgb(hex);
  if (!rgb) return null;
  return (
    0.2126 * srgbChannelToLinear(rgb.r) +
    0.7152 * srgbChannelToLinear(rgb.g) +
    0.0722 * srgbChannelToLinear(rgb.b)
  );
}

export function computeWcagContrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  if (l1 === null || l2 === null) return 0;
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));
}

export function gradeWcagContrast(ratio: number): WcagContrastGrade {
  if (ratio >= 7.0) return "AAA";
  if (ratio >= 4.5) return "AA";
  if (ratio >= 3.0) return "AA-Large";
  return "Fail";
}

function toCamelIdentifier(id: string): string {
  return id
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part, idx) =>
      idx === 0
        ? part.charAt(0).toLowerCase() + part.slice(1)
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("");
}

function toPascalIdentifier(id: string): string {
  const camel = toCamelIdentifier(id);
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}

function toGtkColorName(id: string): string {
  return `sd_${id.replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase()}`;
}

export function formatTokenForOs(
  row: ColorTableRow,
  os: PlatformOsId,
  theme: TokenThemeMode,
): string {
  const hex = theme === "dark" ? row.darkHex : row.lightHex;
  const p3 = theme === "dark" ? row.darkP3 : row.lightP3;
  switch (os) {
    case "web":
      return p3 ? `var(${row.cssVar}) /* ${p3} */` : `var(${row.cssVar})`;
    case "macos":
    case "ios":
      return formatSwiftUiColor(hex, p3);
    case "windows":
      return `<Color x:Key="Sd${toPascalIdentifier(row.id)}">${formatWinUiColor(hex)}</Color>`;
    case "android":
      return `val ${toPascalIdentifier(row.id)} = ${formatAndroidComposeColor(hex)}`;
    case "linux-cli":
      return row.table === "ansi-terminal"
        ? `${formatAnsiTrueColorSeq(hex)} (SGR ${row.sgrFg ?? "37"})`
        : `@define-color ${toGtkColorName(row.id)} ${hex};`;
  }
}

export function exportPlatformTokenArtifact(
  format: PlatformExportFormat,
  theme: TokenThemeMode = "dark",
): PlatformTokenExportArtifact {
  const rows = PLATFORM_COLOR_ROWS;

  if (format === "web") {
    const darkLines = rows
      .map((r) => `  ${r.cssVar}: ${r.darkHex};`)
      .join("\n");
    const lightLines = rows
      .map((r) => `  ${r.cssVar}: ${r.lightHex};`)
      .join("\n");
    const p3DarkLines = rows
      .filter((r) => Boolean(r.darkP3))
      .map((r) => `    ${r.cssVar}: ${r.darkP3};`)
      .join("\n");
    const p3LightLines = rows
      .filter((r) => Boolean(r.lightP3))
      .map((r) => `    ${r.cssVar}: ${r.lightP3};`)
      .join("\n");
    const content = [
      `/* SportsDesk Multi-OS Web Tokens v${DESIGN_TOKENS_PLATFORM_VERSION} */`,
      `:root {`,
      `  color-scheme: dark;`,
      darkLines,
      `}`,
      ``,
      `[data-dashboard-theme="light"] {`,
      `  color-scheme: light;`,
      lightLines,
      `}`,
      ``,
      `@supports (color: color(display-p3 1 1 1)) {`,
      `  :root {`,
      p3DarkLines,
      `  }`,
      `  [data-dashboard-theme="light"] {`,
      p3LightLines,
      `  }`,
      `}`,
      ``,
    ].join("\n");
    return {
      format,
      theme,
      filename: "tokens.web.css",
      mimeType: "text/css;charset=utf-8",
      language: "css",
      tokenCount: rows.length,
      content,
    };
  }

  if (format === "macos" || format === "ios") {
    const isIos = format === "ios";
    const platformLabel = isIos ? "iOS / iPadOS" : "macOS";
    const structName = isIos ? "SportsDeskTokensIOS" : "SportsDeskTokensMacOS";
    const lines = rows
      .map((r) => {
        const hex = theme === "dark" ? r.darkHex : r.lightHex;
        const p3 = theme === "dark" ? r.darkP3 : r.lightP3;
        return `    public static let ${toCamelIdentifier(r.id)} = ${formatSwiftUiColor(hex, p3)} // ${r.cssVar} (${hex})`;
      })
      .join("\n");
    const content = [
      `// SportsDesk Design Tokens v${DESIGN_TOKENS_PLATFORM_VERSION} — ${platformLabel} (${theme} theme)`,
      `import SwiftUI`,
      ``,
      `public enum ${structName} {`,
      `  public enum Metrics {`,
      `    public static let gridUnit: CGFloat = 4`,
      `    public static let cardPadding: CGFloat = 12`,
      `    public static let minTouchTarget: CGFloat = ${isIos ? 44 : 28}`,
      `    public static let radiusCard: CGFloat = ${isIos ? 10 : 6}`,
      `    public static let radiusModal: CGFloat = ${isIos ? 14 : 10}`,
      `  }`,
      ``,
      `  public enum Colors {`,
      lines,
      `  }`,
      `}`,
      ``,
    ].join("\n");
    return {
      format,
      theme,
      filename: isIos
        ? "SportsDeskTokens.iOS.swift"
        : "SportsDeskTokens.macOS.swift",
      mimeType: "text/plain;charset=utf-8",
      language: "swift",
      tokenCount: rows.length,
      content,
    };
  }

  if (format === "windows") {
    const darkResources = rows
      .map(
        (r) =>
          `      <Color x:Key="Sd${toPascalIdentifier(r.id)}">${formatWinUiColor(r.darkHex)}</Color>`,
      )
      .join("\n");
    const lightResources = rows
      .map(
        (r) =>
          `      <Color x:Key="Sd${toPascalIdentifier(r.id)}">${formatWinUiColor(r.lightHex)}</Color>`,
      )
      .join("\n");
    const content = [
      `<!-- SportsDesk Design Tokens v${DESIGN_TOKENS_PLATFORM_VERSION} — Windows 11 / WinUI 3 -->`,
      `<ResourceDictionary`,
      `    xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"`,
      `    xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">`,
      `  <ResourceDictionary.ThemeDictionaries>`,
      `    <ResourceDictionary x:Key="Dark">`,
      darkResources,
      `    </ResourceDictionary>`,
      `    <ResourceDictionary x:Key="Light">`,
      lightResources,
      `    </ResourceDictionary>`,
      `  </ResourceDictionary.ThemeDictionaries>`,
      `</ResourceDictionary>`,
      ``,
    ].join("\n");
    return {
      format,
      theme,
      filename: "SportsDeskTokens.WinUI.xaml",
      mimeType: "application/xml;charset=utf-8",
      language: "xml",
      tokenCount: rows.length,
      content,
    };
  }

  if (format === "android") {
    const darkVals = rows
      .map(
        (r) =>
          `    val ${toPascalIdentifier(r.id)} = ${formatAndroidComposeColor(r.darkHex)}`,
      )
      .join("\n");
    const lightVals = rows
      .map(
        (r) =>
          `    val ${toPascalIdentifier(r.id)} = ${formatAndroidComposeColor(r.lightHex)}`,
      )
      .join("\n");
    const content = [
      `// SportsDesk Design Tokens v${DESIGN_TOKENS_PLATFORM_VERSION} — Android Jetpack Compose (Material 3)`,
      `package com.sportsdesk.design.tokens`,
      ``,
      `import androidx.compose.ui.graphics.Color`,
      `import androidx.compose.ui.unit.dp`,
      ``,
      `object SportsDeskTokens {`,
      `  object Metrics {`,
      `    val GridUnit = 4.dp`,
      `    val CardPadding = 12.dp`,
      `    val MinTouchTarget = 48.dp`,
      `    val RadiusCard = 8.dp`,
      `    val RadiusModal = 12.dp`,
      `  }`,
      ``,
      `  object DarkColors {`,
      darkVals,
      `  }`,
      ``,
      `  object LightColors {`,
      lightVals,
      `  }`,
      `}`,
      ``,
    ].join("\n");
    return {
      format,
      theme,
      filename: "SportsDeskTokens.kt",
      mimeType: "text/plain;charset=utf-8",
      language: "kotlin",
      tokenCount: rows.length,
      content,
    };
  }

  if (format === "linux-cli") {
    const gtkLines = rows
      .map(
        (r) =>
          `@define-color ${toGtkColorName(r.id)} ${theme === "dark" ? r.darkHex : r.lightHex}; /* ${r.cssVar} */`,
      )
      .join("\n");
    const ansiLines = rows
      .filter((r) => r.table === "ansi-terminal")
      .map(
        (r) =>
          `/* ANSI ${String(r.ansiCode ?? 0).padStart(2, "0")} (${r.sgrFg ?? "37"}): ${r.darkHex} -> ${formatAnsiTrueColorSeq(r.darkHex)} */`,
      )
      .join("\n");
    const content = [
      `/* SportsDesk Design Tokens v${DESIGN_TOKENS_PLATFORM_VERSION} — Linux GTK4 & POSIX CLI (${theme}) */`,
      gtkLines,
      ``,
      `/* POSIX 24-bit TrueColor ANSI Table (surface locked to #04070e; NO_COLOR falls back to ASCII) */`,
      ansiLines,
      ``,
    ].join("\n");
    return {
      format,
      theme,
      filename: "sportsdesk-tokens.gtk.css",
      mimeType: "text/css;charset=utf-8",
      language: "css",
      tokenCount: rows.length,
      content,
    };
  }

  // W3C Design Tokens Community Group (DTCG) JSON format
  const grouped: Record<string, Record<string, unknown>> = {};
  for (const row of rows) {
    const bucket = (grouped[row.table] ??= {});
    bucket[row.id] = {
      $type: "color",
      $value: theme === "dark" ? row.darkHex : row.lightHex,
      $description: row.role,
      $extensions: {
        "com.sportsdesk.modes": {
          dark: row.darkHex,
          light: row.lightHex,
          ...(row.darkP3 ? { darkDisplayP3: row.darkP3 } : {}),
          ...(row.lightP3 ? { lightDisplayP3: row.lightP3 } : {}),
          ...(row.oklchDark ? { oklchDark: row.oklchDark } : {}),
        },
        "com.sportsdesk.cssVar": row.cssVar,
        ...(row.aliasVar ? { "com.sportsdesk.aliasVar": row.aliasVar } : {}),
        ...(row.glyph ? { "com.sportsdesk.cvdGlyph": row.glyph } : {}),
        ...(row.ansiCode !== undefined
          ? {
              "com.sportsdesk.ansi": {
                code: row.ansiCode,
                sgrFg: row.sgrFg,
                trueColor: formatAnsiTrueColorSeq(row.darkHex),
              },
            }
          : {}),
      },
    };
  }
  const dtcgDoc = {
    $schema: "https://tr.designtokens.org/format/",
    $metadata: {
      name: "SportsDesk Multi-OS Design Tokens",
      version: DESIGN_TOKENS_PLATFORM_VERSION,
      defaultTheme: theme,
      platforms: MULTI_OS_PLATFORM_PROFILES.map((p) => p.id),
    },
    color: grouped,
  };
  return {
    format,
    theme,
    filename: "tokens.dtcg.json",
    mimeType: "application/json;charset=utf-8",
    language: "json",
    tokenCount: rows.length,
    content: `${JSON.stringify(dtcgDoc, null, 2)}\n`,
  };
}
