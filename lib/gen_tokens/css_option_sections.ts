/**
 * @file lib/gen_tokens/css_option_sections.ts
 * @description Renders the optional `design/tokens.toml` sections that the colour
 * pipeline does not cover: `[layout]`, `[motion]`, `[cas_states]`, and the
 * `aliases.accessibility` overrides.
 *
 * These were parsed and validated but emitted nowhere, so the CSS could not see
 * them. Every name is prefixed with its section (`--sd-layout-*`, `--sd-motion-*`,
 * `--sd-cas-*`) because the bare keys would collide with the UI colour tokens
 * (`--sd-border-hairline`, `--sd-border-interactive`).
 *
 * `[cas_states]` mirrors the SLA shape: `--sd-cas-<state>`, `-bg`, `-border`, and
 * a quoted `-glyph`, so a consumer reads them exactly like `--sd-sla-fresh`.
 *
 * Units are part of the emitted value: px for length, ms for time. The TOML keeps
 * integers only (no floats), which is why every key carries its unit in its name.
 */

import type {
  AliasToml,
  CasStateToml,
  PaletteToml,
  TokensLayoutToml,
  TokensMotionToml,
  TypographyToml,
  ZIndexToml,
} from "./tokens_ssot.ts";

const LAYOUT_KEYS = [
  ["grid_unit_px", "grid-unit", "px"],
  ["card_padding_px", "card-padding", "px"],
  ["row_height_compact_px", "row-height-compact", "px"],
  ["row_height_comfortable_px", "row-height-comfortable", "px"],
  ["border_hairline_px", "border-hairline-width", "px"],
  ["border_interactive_px", "border-interactive-width", "px"],
  ["focus_ring_width_px", "focus-ring-width", "px"],
  ["focus_ring_offset_px", "focus-ring-offset", "px"],
  ["radius_badge_px", "radius-badge", "px"],
  ["radius_card_px", "radius-card", "px"],
  ["radius_modal_px", "radius-modal", "px"],
] as const satisfies ReadonlyArray<
  readonly [keyof TokensLayoutToml, string, "px"]
>;

const MOTION_KEYS = [
  ["aria_live_coalesce_ms", "aria-live-coalesce", "ms"],
  ["tooltip_delay_ms", "tooltip-delay", "ms"],
  ["drawer_transition_ms", "drawer-transition", "ms"],
  ["pulse_critical_period_ms", "pulse-critical-period", "ms"],
] as const satisfies ReadonlyArray<
  readonly [keyof TokensMotionToml, string, "ms"]
>;

/** `@property` names emitted for `[layout]` and `[motion]` — none: they are untyped. */
export const LAYOUT_CSS_NAMES: readonly string[] = LAYOUT_KEYS.map(
  ([, name]) => `--sd-layout-${name}`,
);

export const MOTION_CSS_NAMES: readonly string[] = MOTION_KEYS.map(
  ([, name]) => `--sd-motion-${name}`,
);

/** `@property` names emitted for `[cas_states]` (colours only — the glyph is untyped). */
export function casPropertyNames(
  casStates: readonly CasStateToml[] | undefined,
): string[] {
  const names: string[] = [];
  for (const state of casStates ?? []) {
    names.push(
      state.token_name,
      `${state.token_name}-bg`,
      `${state.token_name}-border`,
    );
  }
  return names;
}

/** `:root` names emitted for `[cas_states]`, including the quoted `-glyph`. */
export function casRootNames(
  casStates: readonly CasStateToml[] | undefined,
): string[] {
  const names: string[] = [];
  for (const state of casStates ?? []) {
    names.push(
      state.token_name,
      `${state.token_name}-bg`,
      `${state.token_name}-border`,
      `${state.token_name}-glyph`,
    );
  }
  return names;
}

/** `:root` declarations for `[layout]` and `[motion]`. Indented for a `:root` body. */
export function renderLayoutMotionVars(
  layout: TokensLayoutToml | undefined,
  motion: TokensMotionToml | undefined,
): string {
  let css = "";
  if (layout !== undefined) {
    for (const [key, name, unit] of LAYOUT_KEYS) {
      css += `  --sd-layout-${name}: ${layout[key]}${unit};\n`;
    }
  }
  if (motion !== undefined) {
    for (const [key, name, unit] of MOTION_KEYS) {
      css += `  --sd-motion-${name}: ${motion[key]}${unit};\n`;
    }
  }
  return css;
}

/**
 * Houdini `@property` blocks for `[cas_states]` colours, so a `var(--sd-cas-*)`
 * never silently falls back to an untyped value.
 */
export function renderCasHoudiniProperties(
  casStates: readonly CasStateToml[] | undefined,
  indent = "  ",
): string {
  if (casStates === undefined) return "";
  let css = "";
  for (const state of casStates) {
    for (const [suffix, hex] of [
      ["", state.fg_hex],
      ["-bg", state.bg_hex],
      ["-border", state.border_hex],
    ] as const) {
      css += `${indent}@property ${state.token_name}${suffix} {\n`;
      css += `${indent}  syntax: "<color>";\n`;
      css += `${indent}  inherits: true;\n`;
      css += `${indent}  initial-value: ${hex};\n`;
      css += `${indent}}\n`;
    }
  }
  return css;
}

/** `:root` declarations for `[cas_states]`, mirroring the SLA token shape. */
export function renderCasVars(
  casStates: readonly CasStateToml[] | undefined,
): string {
  if (casStates === undefined) return "";
  let css = "";
  for (const state of casStates) {
    css += `  ${state.token_name}: ${state.fg_hex};\n`;
    css += `  ${state.token_name}-bg: ${state.bg_hex};\n`;
    css += `  ${state.token_name}-border: ${state.border_hex};\n`;
    css += `  ${state.token_name}-glyph: ${JSON.stringify(state.glyph)};\n`;
  }
  return css;
}

/**
 * `@media (prefers-contrast: more)` overrides from `aliases.accessibility`.
 * Emitted at top level (never inside `:root`), so it only appears in the
 * standalone stylesheet — the inlined dashboard tokens are spliced inside their
 * own `:root` and cannot host a media query.
 */
export function renderAccessibilityMedia(
  aliases: readonly AliasToml[] | undefined,
): string {
  if (aliases === undefined || aliases.length === 0) return "";
  let css = "";
  css +=
    "/* Accessibility: prefers-contrast alias overrides (aliases.accessibility) */\n";
  css += "@media (prefers-contrast: more) {\n";
  css += "  :root {\n";
  for (const entry of aliases) {
    css += `    ${entry.alias}: var(${entry.target});\n`;
  }
  css += "  }\n";
  css += "}\n";
  return css;
}

/** Houdini `@property` blocks for `[palette]` primitives (`--sd-palette-*`). */
export function renderPaletteHoudiniProperties(
  palette: PaletteToml | undefined,
  indent = "",
): string {
  if (palette === undefined) return "";
  let css = "";
  for (const [name, hex] of Object.entries(palette)) {
    css += `${indent}@property --sd-palette-${name} {\n`;
    css += `${indent}  syntax: "<color>";\n`;
    css += `${indent}  inherits: true;\n`;
    css += `${indent}  initial-value: ${hex};\n`;
    css += `${indent}}\n\n`;
  }
  return css;
}

/** Canonical `--sd-palette-*` tokens in TOML order (dashboard-only emission). */
export function paletteTokens(
  palette: PaletteToml | undefined,
): { token_name: string; hex: string }[] {
  return Object.entries(palette ?? {}).map(([name, hex]) => ({
    token_name: `--sd-palette-${name}`,
    hex,
  }));
}

/**
 * `:root` declarations for `[typography]` and `[z_index]`.
 * Dashboard-only: the static snapshots keep their own theme mapping.
 */
export function renderDesignScaleVars(
  typography: TypographyToml | undefined,
  zIndex: ZIndexToml | undefined,
): string {
  let css = "";
  for (const [name, stack] of Object.entries(typography ?? {})) {
    css += renderWrappedDeclaration(`--sd-font-${name}`, stack);
  }
  for (const [name, z] of Object.entries(zIndex ?? {})) {
    css += `  --sd-z-${name}: ${z};\n`;
  }
  return css;
}

const CSS_PRINT_WIDTH = 80;

/**
 * One `:root` declaration, pre-wrapped the way `bun fmt` prints long
 * comma lists (name on its own line, values greedily filled at 4-space
 * indent). Emitting the formatted shape keeps the registry's
 * `ROOT_OPTION_DECLARATIONS` byte-identical to the formatted stylesheet.
 */
function renderWrappedDeclaration(name: string, value: string): string {
  const single = `  ${name}: ${value};`;
  if (single.length <= CSS_PRINT_WIDTH) return `${single}\n`;
  const parts = value.split(/,\s*/u);
  const lines: string[] = [];
  let line = "   ";
  for (const [i, part] of parts.entries()) {
    const piece = ` ${part}${i === parts.length - 1 ? ";" : ","}`;
    if (
      line.length + piece.length > CSS_PRINT_WIDTH &&
      line.trim().length > 0
    ) {
      lines.push(line);
      line = "   ";
    }
    line += piece;
  }
  lines.push(line);
  return `  ${name}:\n${lines.join("\n")}\n`;
}

/** Selector for the opt-in light theme; the dark `:root` stays the default. */
export const LIGHT_THEME_SELECTOR = ':root[data-theme="light"]';

/**
 * `[themes.light]` as an opt-in override block. Every value is a palette primitive, so
 * the block introduces no colour of its own; aliases follow their targets for free.
 */
export function renderLightTheme(
  light: Readonly<Record<string, string>> | undefined,
): string {
  if (light === undefined || Object.keys(light).length === 0) return "";
  let css =
    '/* Theme: light (themes.light). Opt-in via <html data-theme="light">; dark :root stays the default. */\n';
  css += `${LIGHT_THEME_SELECTOR} {\n`;
  css += "  color-scheme: light;\n";
  for (const [token, target] of Object.entries(light)) {
    css += `  ${token}: var(${target});\n`;
  }
  css += "}\n";
  return css;
}
