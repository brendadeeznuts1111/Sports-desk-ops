/**
 * @file packages/ui/src/design_variants.generated.ts
 * @description Generated from design/tokens.toml [variants] by `bun design/variants.ts --write`.
 * DO NOT EDIT BY HAND — enforced by tests/design_variants_build.test.ts.
 */

export const DENSITIES = ["comfortable", "compact"] as const;
export type Density = (typeof DENSITIES)[number];
export const DEFAULT_DENSITY: Density = "comfortable";
export const DENSITY_ATTRIBUTE = "data-density" as const;
export const COMPACT_DENSITY_SELECTOR =
  ':root[data-density="compact"]' as const;

/** Desk geometry per density (px). Comfortable = the shipped literal desk.css values. */
export const DENSITY_VARIANTS = {
  comfortable: {
    gapPx: 8,
    padYPx: 8,
    padXPx: 24,
    sectionGapPx: 12,
    sectionMarginPx: 16,
    rowHeightPx: 36,
  },
  compact: {
    gapPx: 4,
    padYPx: 4,
    padXPx: 16,
    sectionGapPx: 8,
    sectionMarginPx: 10,
    rowHeightPx: 28,
  },
} as const;

export const SIZES = ["sm", "md", "lg"] as const;
export type Size = (typeof SIZES)[number];

/** Control/chip box per size and density (px). md/comfortable = desk.css `.chip`. */
export const SIZE_VARIANTS = {
  sm: {
    comfortable: {
      fontPx: 10,
      padYPx: 1,
      padXPx: 6,
      gapPx: 3,
    },
    compact: {
      fontPx: 9,
      padYPx: 0,
      padXPx: 4,
      gapPx: 2,
    },
  },
  md: {
    comfortable: {
      fontPx: 11,
      padYPx: 2,
      padXPx: 8,
      gapPx: 4,
    },
    compact: {
      fontPx: 10,
      padYPx: 1,
      padXPx: 6,
      gapPx: 3,
    },
  },
  lg: {
    comfortable: {
      fontPx: 13,
      padYPx: 4,
      padXPx: 12,
      gapPx: 6,
    },
    compact: {
      fontPx: 12,
      padYPx: 2,
      padXPx: 10,
      gapPx: 4,
    },
  },
} as const;

/** Semantic surface tiers, lowest to highest (`radius` is a layout token or `none`). */
export const SURFACE_VARIANTS = {
  canvas: {
    bg: "--sd-surface-bg",
    border: "--sd-border-subtle",
    radius: "none",
  },
  sunken: {
    bg: "--sd-surface-backdrop",
    border: "--sd-border-subtle",
    radius: "--sd-layout-radius-badge",
  },
  inset: {
    bg: "--sd-surface-inset",
    border: "--sd-border-subtle",
    radius: "--sd-layout-radius-card",
  },
  card: {
    bg: "--sd-surface-card",
    border: "--sd-surface-border",
    radius: "--sd-layout-radius-card",
  },
  elevated: {
    bg: "--sd-surface-elevated",
    border: "--sd-border-strong",
    radius: "--sd-layout-radius-modal",
  },
} as const;
export type SurfaceTier = keyof typeof SURFACE_VARIANTS;

/** Status/chip tones: one foreground token each. */
export const STATUS_VARIANTS = {
  ok: "--sd-state-ok",
  warn: "--sd-state-warn",
  danger: "--sd-state-danger",
  info: "--sd-state-info",
  accent: "--sd-state-accent",
  neutral: "--sd-text-muted",
} as const;
export type Status = keyof typeof STATUS_VARIANTS;

export const HIGH_CONTRAST_SELECTOR =
  ':root[data-theme="high-contrast"]' as const;

/** `[variants.themes.high-contrast]`: token -> palette primitive (same keys as light). */
export const HIGH_CONTRAST_OVERRIDES: Readonly<Record<string, string>> = {
  "--sd-surface-bg": "--sd-palette-black",
  "--sd-surface-cli": "--sd-palette-black",
  "--sd-surface-card": "--sd-palette-ink-254",
  "--sd-surface-elevated": "--sd-palette-ink-436",
  "--sd-surface-hover": "--sd-palette-slate-800",
  "--sd-surface-raised": "--sd-palette-slate-900",
  "--sd-surface-selected": "--sd-palette-ink-1109",
  "--sd-surface-border": "--sd-palette-slate-500",
  "--sd-border-strong": "--sd-palette-slate-200",
  "--sd-focus-ring": "--sd-palette-sky-300",
  "--sd-focus-ring-offset": "--sd-palette-black",
  "--sd-text-primary": "--sd-palette-white",
  "--sd-text-secondary": "--sd-palette-slate-200",
  "--sd-text-muted": "--sd-palette-gray-300",
  "--sd-sla-fresh": "--sd-palette-green-300",
  "--sd-sla-fresh-bg": "--sd-palette-black",
  "--sd-sla-fresh-border": "--sd-palette-green-500",
  "--sd-sla-warn": "--sd-palette-sky-300",
  "--sd-sla-warn-bg": "--sd-palette-black",
  "--sd-sla-warn-border": "--sd-palette-sky-600",
  "--sd-sla-stale": "--sd-palette-amber-300",
  "--sd-sla-stale-bg": "--sd-palette-black",
  "--sd-sla-stale-border": "--sd-palette-amber-400",
  "--sd-sla-poison": "--sd-palette-red-300",
  "--sd-sla-poison-bg": "--sd-palette-black",
  "--sd-sla-poison-border": "--sd-palette-red-400",
  "--sd-cas-committed": "--sd-palette-green-300",
  "--sd-cas-committed-bg": "--sd-palette-black",
  "--sd-cas-committed-border": "--sd-palette-green-500",
  "--sd-cas-retry": "--sd-palette-sky-300",
  "--sd-cas-retry-bg": "--sd-palette-black",
  "--sd-cas-retry-border": "--sd-palette-sky-600",
  "--sd-cas-conflict": "--sd-palette-amber-300",
  "--sd-cas-conflict-bg": "--sd-palette-black",
  "--sd-cas-conflict-border": "--sd-palette-amber-400",
  "--sd-cas-quarantined": "--sd-palette-red-300",
  "--sd-cas-quarantined-bg": "--sd-palette-black",
  "--sd-cas-quarantined-border": "--sd-palette-red-400",
  "--sd-tier-drop": "--sd-palette-gray-300",
  "--sd-tier-retail": "--sd-palette-sky-300",
  "--sd-tier-blocked": "--sd-palette-slate-50",
  "--sd-tier-gateway": "--sd-palette-emerald-300",
  "--sd-tier-alert": "--sd-palette-red-300",
  "--sd-tier-steam": "--sd-palette-amber-300",
  "--sd-tier-whale": "--sd-palette-green-300",
  "--sd-tier-rec-bias": "--sd-palette-blue-400",
  "--sd-tier-live-cws": "--sd-palette-cyan-glow",
  "--sd-tier-phone": "--sd-palette-violet-300",
  "--sd-tier-house": "--sd-palette-sky-100",
  "--sd-route-devig": "--sd-palette-sky-200",
  "--sd-route-sharp": "--sd-palette-purple-300",
  "--sd-route-pending": "--sd-palette-orange-400",
  "--sd-route-manager": "--sd-palette-red-400",
  "--sd-risk-exposure": "--sd-palette-red-300",
  "--sd-risk-watch": "--sd-palette-yellow-400",
  "--sd-risk-elevated": "--sd-palette-orange-400",
  "--sd-surface-backdrop": "--sd-palette-gray-950",
  "--sd-surface-row-hover": "--sd-palette-slate-800",
  "--sd-surface-table-header": "--sd-palette-ink-254",
  "--sd-surface-inset": "--sd-palette-slate-900",
  "--sd-border-subtle": "--sd-palette-slate-500",
  "--sd-border-emphasis": "--sd-palette-slate-200",
  "--sd-text-hover": "--sd-palette-white",
  "--sd-accent-link-hover": "--sd-palette-sky-100",
  "--sd-accent-soft": "--sd-palette-sky-200",
  "--sd-scrollbar-thumb": "--sd-palette-slate-200",
  "--sd-scrollbar-thumb-hover": "--sd-palette-white",
  "--sd-scrollbar-track": "--sd-palette-black",
  "--sd-scrollbar-track-terminal": "--sd-palette-black",
  "--sd-surface-chip": "--sd-palette-black",
  "--sd-text-on-accent": "--sd-palette-black",
  "--sd-text-subtle": "--sd-palette-slate-200",
  "--sd-accent-link": "--sd-palette-sky-300",
};
