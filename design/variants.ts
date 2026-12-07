/**
 * @file design/variants.ts
 * @description Deterministic build for `design/tokens.toml` `[variants]` (density, size,
 * surface, status and the high-contrast theme). gen:tokens does not read `[variants]`,
 * so the generated dark `:root` and `[themes.light]` stay byte-identical; this build
 * emits the two artifacts that consume it:
 *
 *  - the marked block at the end of `packages/ui/src/desk.css` (opt-in selectors only:
 *    `:root[data-density="compact"]` and `:root[data-theme="high-contrast"]`);
 *  - `packages/ui/src/design_variants.generated.ts` (typed tables for
 *    `sd.primitive.style-primitives` and `sd.primitive.density-preference`).
 *
 * Usage: `bun design/variants.ts` (check, exit 1 on drift) or `--write`.
 * tests/design_variants_build.test.ts runs the same check in CI. Every input is
 * validated fail-closed: unknown keys, non-integer px, unknown tokens, non-palette
 * theme values and a high-contrast key set that differs from `[themes.light]` throw.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import tokensToml from "./tokens.toml";
import {
  CANONICAL_TOKENS,
  LIGHT_THEME_OVERRIDES,
  ROOT_OPTION_DECLARATIONS,
  TOKEN_ALIASES,
} from "../packages/ui/src/tokens.registry.generated.ts";

export const DENSITIES = ["comfortable", "compact"] as const;
export const SIZES = ["sm", "md", "lg"] as const;
export const SURFACE_TIERS = [
  "canvas",
  "sunken",
  "inset",
  "card",
  "elevated",
] as const;
export const STATUSES = [
  "ok",
  "warn",
  "danger",
  "info",
  "accent",
  "neutral",
] as const;
const DENSITY_KEYS = [
  "gap_px",
  "pad_y_px",
  "pad_x_px",
  "section_gap_px",
  "section_margin_px",
  "row_height_px",
] as const;
const SIZE_KEYS = ["font_px", "pad_y_px", "pad_x_px", "gap_px"] as const;
const RADIUS_TOKENS = [
  "none",
  "--sd-layout-radius-badge",
  "--sd-layout-radius-card",
  "--sd-layout-radius-modal",
] as const;

export const DENSITY_ATTRIBUTE = "data-density";
export const COMPACT_SELECTOR = ':root[data-density="compact"]';
export const HIGH_CONTRAST_SELECTOR = ':root[data-theme="high-contrast"]';
export const DESK_CSS_PATH = "packages/ui/src/desk.css";
export const MODULE_PATH = "packages/ui/src/design_variants.generated.ts";
export const BLOCK_BEGIN =
  "/* @generated design-variants:begin (design/tokens.toml [variants]; bun design/variants.ts --write). DO NOT EDIT BY HAND. */";
export const BLOCK_END = "/* @generated design-variants:end */";

type Density = (typeof DENSITIES)[number];
type Size = (typeof SIZES)[number];
type SizeBox = Readonly<Record<(typeof SIZE_KEYS)[number], number>>;

export interface VariantsSsot {
  readonly density: {
    readonly default: "comfortable";
    readonly values: Readonly<
      Record<Density, Readonly<Record<(typeof DENSITY_KEYS)[number], number>>>
    >;
  };
  readonly size: Readonly<Record<Size, Readonly<Record<Density, SizeBox>>>>;
  readonly surface: Readonly<
    Record<
      (typeof SURFACE_TIERS)[number],
      {
        readonly bg: string;
        readonly border: string;
        readonly radius: (typeof RADIUS_TOKENS)[number];
      }
    >
  >;
  readonly status: Readonly<Record<(typeof STATUSES)[number], string>>;
  readonly highContrast: Readonly<Record<string, string>>;
}

const fail = (msg: string): never => {
  throw new Error(`[design/variants] ${msg}`);
};
const isTable = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
function table(v: unknown, ctx: string): Record<string, unknown> {
  return isTable(v) ? v : fail(`${ctx} must be a table`);
}
function exactKeys(
  t: Record<string, unknown>,
  keys: readonly string[],
  ctx: string,
): void {
  const got = Object.keys(t);
  const extra = got.filter((k) => !keys.includes(k));
  const missing = keys.filter((k) => !got.includes(k));
  if (extra.length > 0 || missing.length > 0)
    fail(
      `${ctx}: keys must be exactly ${keys.join(", ")} (extra: ${extra.join(", ") || "-"}; missing: ${missing.join(", ") || "-"})`,
    );
}
function px(v: unknown, ctx: string): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 96
    ? v
    : fail(`${ctx} must be an integer px in 0..96 (got ${String(v)})`);
}
function pxTable<K extends string>(
  v: unknown,
  keys: readonly K[],
  ctx: string,
): Readonly<Record<K, number>> {
  const t = table(v, ctx);
  exactKeys(t, keys, ctx);
  return Object.fromEntries(
    keys.map((k) => [k, px(t[k], `${ctx}.${k}`)]),
  ) as Record<K, number>;
}

/** Every custom property gen:tokens emits (canonical, aliases, scale tokens). */
export function generatedTokenNames(): ReadonlySet<string> {
  return new Set([
    ...CANONICAL_TOKENS.map((t) => t.token),
    ...TOKEN_ALIASES.map((a) => a.alias),
    ...ROOT_OPTION_DECLARATIONS.flatMap((d) => {
      const m = /^\s*(--[\w-]+)\s*:/u.exec(d);
      return m ? [m[1]!] : [];
    }),
  ]);
}

/** Validates the raw `[variants]` table (fail-closed) into a typed SSOT. */
export function parseVariants(
  root: unknown,
  known: ReadonlySet<string> = generatedTokenNames(),
  lightKeys: readonly string[] = LIGHT_THEME_OVERRIDES.map((o) => o.token),
): VariantsSsot {
  const v = table(table(root, "tokens.toml").variants, "variants");
  exactKeys(v, ["density", "size", "surface", "status", "themes"], "variants");
  const token = (name: unknown, ctx: string): string =>
    typeof name === "string" && name.startsWith("--sd-") && known.has(name)
      ? name
      : fail(`${ctx} must be a generated --sd-* token (got ${String(name)})`);

  const d = table(v.density, "variants.density");
  exactKeys(d, ["default", "attribute", ...DENSITIES], "variants.density");
  if (d.default !== "comfortable")
    fail('variants.density.default must be "comfortable"');
  if (d.attribute !== DENSITY_ATTRIBUTE)
    fail(`variants.density.attribute must be "${DENSITY_ATTRIBUTE}"`);
  const densityValues = Object.fromEntries(
    DENSITIES.map((n) => [
      n,
      pxTable(d[n], DENSITY_KEYS, `variants.density.${n}`),
    ]),
  ) as VariantsSsot["density"]["values"];

  const s = table(v.size, "variants.size");
  exactKeys(s, SIZES, "variants.size");
  const size = Object.fromEntries(
    SIZES.map((n) => {
      const t = table(s[n], `variants.size.${n}`);
      exactKeys(t, DENSITIES, `variants.size.${n}`);
      return [
        n,
        Object.fromEntries(
          DENSITIES.map((k) => [
            k,
            pxTable(t[k], SIZE_KEYS, `variants.size.${n}.${k}`),
          ]),
        ),
      ];
    }),
  ) as VariantsSsot["size"];

  const sf = table(v.surface, "variants.surface");
  exactKeys(sf, SURFACE_TIERS, "variants.surface");
  const surface = Object.fromEntries(
    SURFACE_TIERS.map((n) => {
      const t = table(sf[n], `variants.surface.${n}`);
      exactKeys(t, ["bg", "border", "radius"], `variants.surface.${n}`);
      const radius = RADIUS_TOKENS.find((r) => r === t.radius);
      if (radius === undefined)
        fail(
          `variants.surface.${n}.radius must be one of ${RADIUS_TOKENS.join(", ")}`,
        );
      if (radius !== "none") token(radius, `variants.surface.${n}.radius`);
      return [
        n,
        {
          bg: token(t.bg, `variants.surface.${n}.bg`),
          border: token(t.border, `variants.surface.${n}.border`),
          radius: radius!,
        },
      ];
    }),
  ) as VariantsSsot["surface"];

  const st = table(v.status, "variants.status");
  exactKeys(st, STATUSES, "variants.status");
  const status = Object.fromEntries(
    STATUSES.map((n) => [n, token(st[n], `variants.status.${n}`)]),
  ) as VariantsSsot["status"];

  const th = table(v.themes, "variants.themes");
  exactKeys(th, ["high-contrast"], "variants.themes");
  const hc = table(th["high-contrast"], "variants.themes.high-contrast");
  exactKeys(hc, lightKeys, "variants.themes.high-contrast (= [themes.light])");
  const highContrast: Record<string, string> = {};
  for (const [k, target] of Object.entries(hc)) {
    if (
      typeof target !== "string" ||
      !target.startsWith("--sd-palette-") ||
      !known.has(target)
    )
      fail(
        `variants.themes.high-contrast.${k} must be a --sd-palette-* primitive (got ${String(target)})`,
      );
    highContrast[k] = target as string;
  }
  return {
    density: { default: "comfortable", values: densityValues },
    size,
    surface,
    status,
    highContrast,
  };
}

const densityVar = (name: string): string => `--sd-density-${name}`;

/** The opt-in desk.css block (compact density + high-contrast theme). */
export function renderVariantsCss(ssot: VariantsSsot): string {
  const c = ssot.density.values.compact;
  const chip = ssot.size.md.compact;
  const decls: ReadonlyArray<readonly [string, number]> = [
    ["gap", c.gap_px],
    ["pad-y", c.pad_y_px],
    ["pad-x", c.pad_x_px],
    ["section-gap", c.section_gap_px],
    ["section-margin", c.section_margin_px],
    ["row-height", c.row_height_px],
    ["chip-font", chip.font_px],
    ["chip-pad-y", chip.pad_y_px],
    ["chip-pad-x", chip.pad_x_px],
    ["chip-gap", chip.gap_px],
  ];
  const v = (n: string): string => `var(${densityVar(n)})`;
  const rule = (sel: string, body: ReadonlyArray<readonly [string, string]>) =>
    `${COMPACT_SELECTOR} ${sel} {\n${body.map(([p, x]) => `  ${p}: ${x};\n`).join("")}}\n`;
  let css = `${BLOCK_BEGIN}\n\n`;
  css +=
    '/* Density: compact (variants.density.compact). Opt-in via <html data-density="compact">;\n   comfortable is the literal geometry above and emits nothing. */\n';
  css += `${COMPACT_SELECTOR} {\n`;
  for (const [n, value] of decls) css += `  ${densityVar(n)}: ${value}px;\n`;
  css += "}\n\n";
  css += rule(".sd-ops-toolbar", [
    ["padding", `${v("pad-y")} ${v("pad-x")}`],
    ["gap", v("gap")],
  ]);
  css += "\n";
  css += rule(".kpi-strip", [
    ["gap", v("section-gap")],
    ["margin-bottom", v("section-margin")],
  ]);
  css += "\n";
  css += rule(".chip", [
    ["gap", v("chip-gap")],
    ["padding", `${v("chip-pad-y")} ${v("chip-pad-x")}`],
    ["font-size", v("chip-font")],
  ]);
  css += "\n";
  css += rule(".profiles-wrap tbody tr", [["height", v("row-height")]]);
  css += "\n";
  css +=
    '/* Theme: high-contrast (variants.themes.high-contrast). Opt-in via <html data-theme="high-contrast">. */\n';
  css += `${HIGH_CONTRAST_SELECTOR} {\n  color-scheme: dark;\n`;
  for (const [k, target] of Object.entries(ssot.highContrast))
    css += `  ${k}: var(${target});\n`;
  css += "}\n\n";
  css += `${BLOCK_END}\n`;
  return css;
}

const IDENT = /^[A-Za-z_$][\w$]*$/u;
const key = (k: string): string => (IDENT.test(k) ? k : JSON.stringify(k));
function literal(value: unknown, indent: string): string {
  if (!isTable(value)) return JSON.stringify(value);
  const inner = `${indent}  `;
  const lines = Object.entries(value).map(
    ([k, x]) => `${inner}${key(k)}: ${literal(x, inner)},`,
  );
  return `{\n${lines.join("\n")}\n${indent}}`;
}
const camel = (k: string): string =>
  k.replace(/_([a-z])/gu, (_, c: string) => c.toUpperCase());
const camelKeys = (t: Readonly<Record<string, number>>) =>
  Object.fromEntries(Object.entries(t).map(([k, x]) => [camel(k), x]));

/** `packages/ui/src/design_variants.generated.ts`. */
export function renderVariantsModule(ssot: VariantsSsot): string {
  const density = Object.fromEntries(
    DENSITIES.map((n) => [n, camelKeys(ssot.density.values[n])]),
  );
  const size = Object.fromEntries(
    SIZES.map((n) => [
      n,
      Object.fromEntries(DENSITIES.map((k) => [k, camelKeys(ssot.size[n][k])])),
    ]),
  );
  const out = [
    "/**",
    ` * @file ${MODULE_PATH}`,
    " * @description Generated from design/tokens.toml [variants] by `bun design/variants.ts --write`.",
    " * DO NOT EDIT BY HAND — enforced by tests/design_variants_build.test.ts.",
    " */",
    "",
    `export const DENSITIES = ${JSON.stringify(DENSITIES).replaceAll(",", ", ")} as const;`,
    "export type Density = (typeof DENSITIES)[number];",
    `export const DEFAULT_DENSITY: Density = ${JSON.stringify(ssot.density.default)};`,
    `export const DENSITY_ATTRIBUTE = ${JSON.stringify(DENSITY_ATTRIBUTE)} as const;`,
    "export const COMPACT_DENSITY_SELECTOR =",
    `  '${COMPACT_SELECTOR}' as const;`,
    "",
    "/** Desk geometry per density (px). Comfortable = the shipped literal desk.css values. */",
    `export const DENSITY_VARIANTS = ${literal(density, "")} as const;`,
    "",
    'export const SIZES = ["sm", "md", "lg"] as const;',
    "export type Size = (typeof SIZES)[number];",
    "",
    "/** Control/chip box per size and density (px). md/comfortable = desk.css `.chip`. */",
    `export const SIZE_VARIANTS = ${literal(size, "")} as const;`,
    "",
    "/** Semantic surface tiers, lowest to highest (`radius` is a layout token or `none`). */",
    `export const SURFACE_VARIANTS = ${literal(ssot.surface, "")} as const;`,
    "export type SurfaceTier = keyof typeof SURFACE_VARIANTS;",
    "",
    "/** Status/chip tones: one foreground token each. */",
    `export const STATUS_VARIANTS = ${literal(ssot.status, "")} as const;`,
    "export type Status = keyof typeof STATUS_VARIANTS;",
    "",
    "export const HIGH_CONTRAST_SELECTOR =",
    `  '${HIGH_CONTRAST_SELECTOR}' as const;`,
    "",
    "/** `[variants.themes.high-contrast]`: token -> palette primitive (same keys as light). */",
    `export const HIGH_CONTRAST_OVERRIDES: Readonly<Record<string, string>> = ${literal(ssot.highContrast, "")};`,
    "",
  ];
  return out.join("\n");
}

/** Replaces (or appends) the marked block in desk.css. */
export function spliceDeskCss(deskCss: string, block: string): string {
  const start = deskCss.indexOf(BLOCK_BEGIN);
  if (start < 0) return `${deskCss.trimEnd()}\n\n${block}`;
  const end = deskCss.indexOf(BLOCK_END, start);
  if (end < 0) fail(`${DESK_CSS_PATH}: begin marker without end marker`);
  return `${deskCss.slice(0, start)}${block}${deskCss.slice(end + BLOCK_END.length + 1)}`;
}

export interface VariantsBuild {
  readonly ssot: VariantsSsot;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly content: string;
  }>;
}

/** Builds both artifacts from the TOML (pure: reads, never writes). */
export function buildVariants(
  root: string,
  toml: unknown = tokensToml,
): VariantsBuild {
  const ssot = parseVariants(toml);
  const desk = readFileSync(resolve(root, DESK_CSS_PATH), "utf8");
  return {
    ssot,
    files: [
      {
        path: DESK_CSS_PATH,
        content: spliceDeskCss(desk, renderVariantsCss(ssot)),
      },
      { path: MODULE_PATH, content: renderVariantsModule(ssot) },
    ],
  };
}

/** Paths whose committed content differs from the build. */
export function staleVariantFiles(root: string): string[] {
  return buildVariants(root).files.flatMap(({ path, content }) => {
    let current = "";
    try {
      current = readFileSync(resolve(root, path), "utf8");
    } catch {
      // ignore: missing or unreadable output file is treated as stale
      return [path];
    }
    return current === content ? [] : [path];
  });
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  if (process.argv.includes("--write")) {
    for (const { path, content } of buildVariants(root).files)
      writeFileSync(resolve(root, path), content, "utf8");
    process.stdout.write(
      "[design/variants] wrote desk.css block + design_variants.generated.ts\n",
    );
  } else {
    const stale = staleVariantFiles(root);
    if (stale.length > 0) {
      for (const p of stale)
        process.stderr.write(
          `::error::design-variants: ${p} is stale; run bun design/variants.ts --write\n`,
        );
      process.exitCode = 1;
    } else process.stdout.write("design-variants: OK\n");
  }
}
