/**
 * @file packages/ui/src/style_primitives.ts
 * @description Registry-driven style primitives for `@sportsdesk-ops/ui`
 * (design/registry.json: `sd.primitive.tint`, `sd.primitive.panel-surface`,
 * `sd.primitive.tone-chip`, `sd.primitive.toggle-chip`).
 *
 * Every colour is a `var(--sd-*)` token or a `color-mix()` tint of one, so the
 * opt-in light theme (`:root[data-theme="light"]`) re-skins callers with zero
 * component edits. No raw hex or rgba() literals live here.
 *
 * Layout/text bags (Round 4-5): textTone, monoText, plainLink, textSize, textWeight,
 * alignText, flexRow, flexColumn, scrollX, scrollY. Each returns exactly the inline
 * declarations it replaced (tests/ui_inline_style_dupes.test.ts).
 *
 * Typed semantic variants (Round 6; `design/tokens.toml` `[variants]` via
 * design/variants.ts -> design_variants.generated.ts): `surfaceVariant(tier)`,
 * `chipBox(size, density)`, `statusChip(status, opts)` and `densityBox(density)`.
 * The defaults (size md, density comfortable) return the shipped literal geometry, so
 * adopting a helper never changes the default render (tests/style_variants.test.ts).
 */
import type React from "react";
import {
  DENSITY_VARIANTS,
  SIZE_VARIANTS,
  STATUS_VARIANTS,
  SURFACE_VARIANTS,
  type Density,
  type Size,
  type Status,
  type SurfaceTier,
} from "./design_variants.generated.ts";

export type { Density, Size, Status, SurfaceTier };

/** A generated design token (`design/tokens.toml` → tokens.generated.css). */
export type SdToken = `--sd-${string}`;

/** `var(<token>)`. */
export const token = (name: SdToken): string => `var(${name})`;

/**
 * `<token>` at `pct`% over transparent: identical to `rgba(r, g, b, pct/100)` of the
 * token's colour (CSS Color 5 premultiplied mixing), but follows the active theme.
 */
export const tint = (name: SdToken, pct: number): string =>
  `color-mix(in srgb, var(${name}) ${pct}%, transparent)`;

/** `1px solid var(<token>)` (or a tint of it when `pct` is given). */
export const hairline = (name: SdToken, pct?: number): string =>
  `1px solid ${pct === undefined ? token(name) : tint(name, pct)}`;

/** Named panel surfaces: one definition per background/border/radius combination. */
export const SURFACES = {
  /** Data panels, tables and inspectors. */
  panel: {
    bg: "--sd-surface-backdrop",
    border: "--sd-border-subtle",
    radius: "8px",
  },
  /** Inset cards that sit on a panel (radar, detail, forensic). */
  inset: { bg: "--sd-surface-bg", border: "--sd-border-subtle", radius: "6px" },
  /** Inputs, search boxes and inline bars. */
  field: {
    bg: "--sd-surface-backdrop",
    border: "--sd-border-subtle",
    radius: "6px",
  },
  /** Result wells inside tools. */
  well: {
    bg: "--sd-surface-backdrop",
    border: "--sd-border-subtle",
    radius: "4px",
  },
} as const satisfies Record<
  string,
  { bg: SdToken; border: SdToken; radius: string }
>;

export type SurfaceKind = keyof typeof SURFACES;

/** Background, hairline border and radius for a named surface. */
export function surface(kind: SurfaceKind): React.CSSProperties {
  const s = SURFACES[kind];
  return {
    backgroundColor: token(s.bg),
    border: hairline(s.border),
    borderRadius: s.radius,
  };
}

/** Semantic chip tones: foreground token + the token its translucent fill derives from. */
export const TONES = {
  danger: { fg: "--sd-risk-exposure", fill: "--sd-palette-red-500" },
  elevated: { fg: "--sd-risk-elevated", fill: "--sd-risk-elevated" },
  watch: { fg: "--sd-risk-watch", fill: "--sd-risk-watch" },
  warn: { fg: "--sd-state-warn", fill: "--sd-state-warn" },
  ok: { fg: "--sd-state-ok", fill: "--sd-palette-green-500" },
  accent: { fg: "--sd-state-accent", fill: "--sd-state-accent" },
  muted: { fg: "--sd-text-muted", fill: "--sd-text-muted" },
} as const satisfies Record<string, { fg: SdToken; fill: SdToken }>;

export type Tone = keyof typeof TONES;

/** Foreground + translucent fill (+ optional translucent border) for a tone. */
export function toneChip(
  tone: Tone,
  fillPct: number,
  borderPct?: number,
): React.CSSProperties {
  const t = TONES[tone];
  return {
    color: token(t.fg),
    backgroundColor: tint(t.fill, fillPct),
    ...(borderPct === undefined ? {} : { border: hairline(t.fill, borderPct) }),
  };
}

/** Accent-on / muted-off toggle chip colours shared by pills and filter pills. */
export function toggleChip(active: boolean): React.CSSProperties {
  return {
    backgroundColor: active
      ? tint("--sd-state-accent", 20)
      : token("--sd-surface-backdrop"),
    color: token(active ? "--sd-state-accent" : "--sd-text-muted"),
    border: hairline(active ? "--sd-state-accent" : "--sd-border-subtle"),
  };
}

/**
 * Token text colour with optional size and weight: the most duplicated inline bag in
 * the panels (`{ color: "var(--sd-text-muted)", fontSize: "11px" }` and friends).
 */
export function textTone(
  color: SdToken,
  fontSize?: string,
  fontWeight?: number,
): React.CSSProperties {
  return {
    color: token(color),
    ...(fontSize === undefined ? {} : { fontSize }),
    ...(fontWeight === undefined ? {} : { fontWeight }),
  };
}

/**
 * Flex row layout: `display: flex` (or `inline-flex`) + gap, optionally wrapping,
 * centre-aligned and/or `justify-content: space-between`.
 */
export function flexRow(
  gap: string,
  opts: {
    readonly wrap?: boolean;
    readonly center?: boolean;
    readonly inline?: boolean;
    readonly between?: boolean;
  } = {},
): React.CSSProperties {
  return {
    display: opts.inline === true ? "inline-flex" : "flex",
    ...(opts.center === true ? { alignItems: "center" } : {}),
    ...(opts.wrap === true ? { flexWrap: "wrap" } : {}),
    gap,
    ...(opts.between === true ? { justifyContent: "space-between" } : {}),
  };
}

/** Flex column layout with a gap. */
export function flexColumn(gap: string): React.CSSProperties {
  return { display: "flex", flexDirection: "column", gap };
}

/** Monospace token text (`--sd-font-mono`) with an optional size: ids, hashes, paths. */
export function monoText(
  color: SdToken,
  fontSize?: string,
): React.CSSProperties {
  return {
    color: token(color),
    fontFamily: token("--sd-font-mono"),
    ...(fontSize === undefined ? {} : { fontSize }),
  };
}

/** Undecorated token-coloured link text (`textTone()` + `textDecoration: none`). */
export function plainLink(
  color: SdToken,
  fontSize?: string,
  fontWeight?: number,
): React.CSSProperties {
  return { ...textTone(color, fontSize, fontWeight), textDecoration: "none" };
}

/** Size (and optional weight) on inherited colour: headings, values, captions. */
export function textSize(
  fontSize: string,
  fontWeight?: number,
): React.CSSProperties {
  return { fontSize, ...(fontWeight === undefined ? {} : { fontWeight }) };
}

/** Weight only on inherited colour and size (emphasised cells and labels). */
export function textWeight(fontWeight: number): React.CSSProperties {
  return { fontWeight };
}

/** Text alignment for numeric / centred table cells. */
export function alignText(
  align: "left" | "center" | "right",
): React.CSSProperties {
  return { textAlign: align };
}

/** Horizontal scroll container for wide tables. */
export function scrollX(): React.CSSProperties {
  return { overflowX: "auto" };
}

/** Vertical scroll container capped at `maxHeight`. */
export function scrollY(maxHeight: string): React.CSSProperties {
  return { maxHeight, overflowY: "auto" };
}

// ---------------------------------------------------------------------------
// Typed semantic variants (registry: sd.primitive.design-variants)
// ---------------------------------------------------------------------------

const pxv = (n: number): string => `${n}px`;

/** Background, hairline border and radius for a semantic surface tier. */
export function surfaceVariant(tier: SurfaceTier): React.CSSProperties {
  const s = SURFACE_VARIANTS[tier];
  return {
    backgroundColor: token(s.bg),
    border: hairline(s.border),
    borderRadius: s.radius === "none" ? "0" : token(s.radius),
  };
}

/**
 * Pill box for a control or chip: `inline-flex`, centred, gap, padding, full radius,
 * font size and weight 600. `chipBox()` (md, comfortable) is exactly the desk.css
 * `.chip` / `sd.panel.theme-toggle` geometry.
 */
export function chipBox(
  size: Size = "md",
  density: Density = "comfortable",
): React.CSSProperties {
  const b = SIZE_VARIANTS[size][density];
  return {
    display: "inline-flex",
    alignItems: "center",
    gap: pxv(b.gapPx),
    padding: `${pxv(b.padYPx)} ${pxv(b.padXPx)}`,
    borderRadius: "999px",
    fontSize: pxv(b.fontPx),
    fontWeight: 600,
  };
}

/**
 * Status chip: `chipBox()` plus the status token as foreground, a `fillPct` tint fill
 * and a hairline border (`borderPct` tint, or the solid token when omitted), the same
 * grammar as desk.css `.chip` (currentColor border, 12% fill).
 */
export function statusChip(
  status: Status,
  opts: {
    readonly size?: Size;
    readonly density?: Density;
    readonly fillPct?: number;
    readonly borderPct?: number;
  } = {},
): React.CSSProperties {
  const fg = STATUS_VARIANTS[status];
  return {
    ...chipBox(opts.size, opts.density),
    color: token(fg),
    backgroundColor: tint(fg, opts.fillPct ?? 12),
    border: hairline(fg, opts.borderPct),
  };
}

/** Toolbar/section geometry for a density: padding, gap and row height. */
export function densityBox(
  density: Density = "comfortable",
): React.CSSProperties {
  const d = DENSITY_VARIANTS[density];
  return {
    padding: `${pxv(d.padYPx)} ${pxv(d.padXPx)}`,
    gap: pxv(d.gapPx),
    minHeight: pxv(d.rowHeightPx),
  };
}
