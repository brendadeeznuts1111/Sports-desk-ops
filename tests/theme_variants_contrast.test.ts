/**
 * @file tests/theme_variants_contrast.test.ts
 * @description WCAG contrast parity across every theme variant: dark (default :root),
 * light (`[themes.light]`, generated) and high-contrast (`[variants.themes.high-contrast]`,
 * design/variants.ts -> desk.css). Each theme is resolved to hex from the shipped CSS.
 * - dark and light keep AA (>= 4.5:1) body text on every surface;
 * - high-contrast is AAA (>= 7:1) text, >= 4.5:1 status/tier/route colours and
 *   >= 3:1 borders and focus ring on every surface;
 * - high-contrast is never below dark or light for any role group (parity);
 * - adjacent ingestion tiers stay distinguishable (>= 10 ΔE00, as the dark gate).
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  calculateContrastRatio,
  calculateDeltaE00,
  hexToRgb,
  rgbToLab,
} from "../lib/validation/token_validator.ts";
import { THEME_VARIANTS } from "../packages/ui/src/token_registry.ts";
import { darkRootTokens } from "./helpers/dark_style_resolver.ts";

const root = resolve(import.meta.dir, "..");
const CSS = readFileSync(
  resolve(root, "src/dashboard/tokens.generated.css"),
  "utf8",
);
const DESK = readFileSync(resolve(root, "packages/ui/src/desk.css"), "utf8");

type Theme = "dark" | "light" | "high-contrast";
const THEMES: readonly Theme[] = ["dark", "light", "high-contrast"];

/** `[token, value]` declarations of the theme block shipped in `css`. */
const blockDecls = (css: string, selector: string) => {
  const start = css.indexOf(`${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = css.slice(start, css.indexOf("\n}", start));
  return [...body.matchAll(/^\s+(--[\w-]+):\s*([^;]+);$/gmu)].map(
    (m) => [m[1]!, m[2]!.trim()] as const,
  );
};
const maps: Record<Theme, Map<string, string>> = {
  dark: darkRootTokens(CSS),
  light: new Map(darkRootTokens(CSS)),
  "high-contrast": new Map(darkRootTokens(CSS)),
};
for (const [k, v] of blockDecls(CSS, THEME_VARIANTS.light.selector))
  maps.light.set(k, v);
for (const [k, v] of blockDecls(DESK, THEME_VARIANTS["high-contrast"].selector))
  maps["high-contrast"].set(k, v);

const hex = (theme: Theme, name: string): string => {
  let v = `var(${name})`;
  for (let i = 0; i < 10 && v.includes("var("); i++)
    v = v.replace(/var\((--[\w-]+)\)/gu, (_, k: string) => {
      const next = maps[theme].get(k);
      if (next === undefined) throw new Error(`${theme}: unresolved ${k}`);
      return next;
    });
  if (!/^#[0-9a-f]{6}$/iu.test(v)) throw new Error(`${theme}: ${name} -> ${v}`);
  return v;
};
const ratio = (t: Theme, fg: string, bg: string) =>
  calculateContrastRatio(hexToRgb(hex(t, fg)), hexToRgb(hex(t, bg)));

const SURFACES = [
  "bg",
  "cli",
  "card",
  "elevated",
  "hover",
  "raised",
  "backdrop",
  "row-hover",
  "table-header",
  "chip",
  "inset",
].map((k) => `--sd-surface-${k}`);
const TIERS = [
  "drop",
  "retail",
  "blocked",
  "gateway",
  "alert",
  "steam",
  "whale",
  "rec-bias",
  "live-cws",
  "phone",
  "house",
].map((k) => `--sd-tier-${k}`);
const GROUPS = {
  text: ["primary", "secondary", "muted"].map((k) => `--sd-text-${k}`),
  status: [
    ...["ok", "warn", "danger", "info", "accent"].map((k) => `--sd-state-${k}`),
    "--sd-risk-exposure",
    "--sd-risk-watch",
    "--sd-risk-elevated",
    "--sd-risk-retained",
    ...["fresh", "warn", "stale", "poison"].map((k) => `--sd-sla-${k}`),
  ],
  tiers: [
    ...TIERS,
    ...["devig", "sharp", "pending", "manager"].map((k) => `--sd-route-${k}`),
  ],
  ui: ["--sd-surface-border", "--sd-border-strong", "--sd-focus-ring"],
} as const;
type Group = keyof typeof GROUPS;
/** Worst (lowest) contrast of a role group over every surface. */
const worst = (t: Theme, g: Group) =>
  Math.min(
    ...GROUPS[g].flatMap((fg) => SURFACES.map((bg) => ratio(t, fg, bg))),
  );

const MIN_DARK_LIGHT_TEXT = 4.5;
const HC_FLOOR: Record<Group, number> = {
  text: 7,
  status: 4.5,
  tiers: 4.5,
  ui: 3,
};
/** Same deliberate near pairs the dark gate exempts (tests/verify_tokens.test.ts). */
const DELIBERATE = new Set(
  [
    ["--sd-tier-gateway", "--sd-tier-whale"],
    ["--sd-tier-blocked", "--sd-tier-drop"],
  ].map((p) => [...p].sort().join(":")),
);

describe("theme variants: contrast parity", () => {
  it("every theme resolves every role group on every surface to a hex", () => {
    for (const t of THEMES)
      for (const g of Object.keys(GROUPS) as Group[])
        expect(Number.isFinite(worst(t, g))).toBe(true);
  });

  it("dark and light keep AA body text on every surface", () => {
    for (const t of ["dark", "light"] as const)
      expect({ t, ok: worst(t, "text") >= MIN_DARK_LIGHT_TEXT }).toEqual({
        t,
        ok: true,
      });
  });

  it("high-contrast meets AAA text, AA status/tier and 3:1 UI floors on every surface", () => {
    for (const g of Object.keys(GROUPS) as Group[])
      expect({ g, worst: worst("high-contrast", g) >= HC_FLOOR[g] }).toEqual({
        g,
        worst: true,
      });
  });

  it("high-contrast is never below dark or light for any role group", () => {
    for (const g of Object.keys(GROUPS) as Group[]) {
      const hc = worst("high-contrast", g);
      expect({ g, vsDark: hc >= worst("dark", g) }).toEqual({
        g,
        vsDark: true,
      });
      expect({ g, vsLight: hc >= worst("light", g) }).toEqual({
        g,
        vsLight: true,
      });
    }
  });

  it("text on accent stays AAA in high-contrast (accent chips, pressed toggles)", () => {
    expect(
      ratio("high-contrast", "--sd-text-on-accent", "--sd-state-accent"),
    ).toBeGreaterThanOrEqual(7);
  });

  it("adjacent ingestion tiers stay >= 10 ΔE00 apart in high-contrast", () => {
    for (let i = 0; i < TIERS.length - 1; i++) {
      const [a, b] = [TIERS[i]!, TIERS[i + 1]!];
      if (DELIBERATE.has([a, b].sort().join(":"))) continue;
      const dE = calculateDeltaE00(
        rgbToLab(hexToRgb(hex("high-contrast", a))),
        rgbToLab(hexToRgb(hex("high-contrast", b))),
      );
      expect({ a, b, ok: dE >= 10 }).toEqual({ a, b, ok: true });
    }
  });

  it("high-contrast overrides only palette primitives and declares a dark color-scheme", () => {
    const decls = blockDecls(DESK, THEME_VARIANTS["high-contrast"].selector);
    expect(decls.length).toBe(THEME_VARIANTS["high-contrast"].overrides.length);
    for (const [, v] of decls)
      expect(v).toMatch(/^var\(--sd-palette-[\w-]+\)$/u);
    expect(DESK).toContain(
      ':root[data-theme="high-contrast"] {\n  color-scheme: dark;',
    );
  });
});
