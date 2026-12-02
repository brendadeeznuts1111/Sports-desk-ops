/**
 * @file tests/design_preview_tokens.test.ts
 * @description Token-level proof for the design-preview PR 1 defects, resolved from the
 * shipped CSS in every theme (dark, light, high-contrast):
 *  1. the `inset` tier has its own `--sd-surface-inset` step (|ΔL| OKLCH >= 0.02 from
 *     canvas, card and elevated), never the canvas colour again;
 *  2. the high-contrast accent is non-amber, >= 7.0 ΔE00 from warn and AAA on every tier;
 *  3. high-contrast primary / secondary / muted text are three distinct shades with
 *     same-direction OKLCH steps >= 0.04, all >= 7:1 on every surface.
 * Also runs the browser audit (design/preview/client.js `runAudit`) on the resolved
 * tokens: every theme is all-PASS today, and the pre-fix values FAIL the same badges.
 */
import { describe, expect, it } from "bun:test";
import {
  calculateContrastRatio,
  calculateDeltaE00,
  hexToRgb,
  rgbToLab,
} from "../lib/validation/token_validator.ts";
import {
  SURFACE_VARIANTS,
  STATUS_VARIANTS,
} from "../packages/ui/src/design_variants.generated.ts";
import {
  AUDIT,
  parseColor,
  runAudit,
  TIER_TOKENS,
  TONE_TOKENS,
  toOklch,
} from "../design/preview/client.js";
import {
  resolveHex,
  THEMES,
  themeTokenMaps,
  type Theme,
} from "./helpers/theme_token_resolver.ts";

const MAPS = themeTokenMaps();
const hex = (t: Theme, token: string) => resolveHex(MAPS[t], token);
const L = (h: string) => toOklch(parseColor(h)!).l;
const ratio = (a: string, b: string) =>
  calculateContrastRatio(hexToRgb(a), hexToRgb(b));
const dE = (a: string, b: string) =>
  calculateDeltaE00(rgbToLab(hexToRgb(a)), rgbToLab(hexToRgb(b)));
const TIERS = Object.keys(
  SURFACE_VARIANTS,
) as (keyof typeof SURFACE_VARIANTS)[];
const tierHex = (t: Theme, tier: keyof typeof SURFACE_VARIANTS) =>
  hex(t, SURFACE_VARIANTS[tier].bg);
const TEXT = [
  "--sd-text-primary",
  "--sd-text-secondary",
  "--sd-text-muted",
] as const;
/** Every surface the HC contrast gate covers (tests/theme_variants_contrast.test.ts) + tiers. */
const ALL_SURFACES = [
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

describe("defect 1: distinct inset surface step", () => {
  it("the inset tier reads --sd-surface-inset, not the canvas token", () => {
    expect(SURFACE_VARIANTS.inset.bg).toBe("--sd-surface-inset");
    expect(SURFACE_VARIANTS.inset.bg).not.toBe(SURFACE_VARIANTS.canvas.bg);
  });

  it("pins the inset value per theme", () => {
    expect(THEMES.map((t) => [t, tierHex(t, "inset")])).toEqual([
      ["dark", "#0f172a"],
      ["light", "#e5e7eb"],
      ["high-contrast", "#0f172a"],
    ]);
  });

  for (const t of THEMES)
    it(`${t}: inset keeps |ΔL| >= ${AUDIT.insetStepL} from canvas, card and elevated and a unique hex`, () => {
      const inset = tierHex(t, "inset");
      for (const n of ["canvas", "card", "elevated"] as const)
        expect({
          n,
          ok: Math.abs(L(inset) - L(tierHex(t, n))) >= AUDIT.insetStepL,
        }).toEqual({ n, ok: true });
      const others = TIERS.filter((x) => x !== "inset").map((x) =>
        tierHex(t, x),
      );
      expect(others).not.toContain(inset);
    });

  it("text stays readable on inset (AA dark/light, AAA high-contrast)", () => {
    for (const t of THEMES)
      for (const fg of TEXT)
        expect(ratio(hex(t, fg), tierHex(t, "inset"))).toBeGreaterThanOrEqual(
          t === "high-contrast" ? 7 : 4.5,
        );
  });
});

describe("defect 2: non-amber high-contrast accent", () => {
  const accent = hex("high-contrast", STATUS_VARIANTS.accent);
  const warn = hex("high-contrast", STATUS_VARIANTS.warn);

  it("accent is sky-300, warn stays amber-300", () => {
    expect(accent).toBe("#7dd3fc");
    expect(warn).toBe("#fcd34d");
  });

  it(`accent vs warn ΔE00 >= ${AUDIT.accentWarnDeltaE} (measured 49.5)`, () => {
    expect(dE(accent, warn)).toBeGreaterThanOrEqual(AUDIT.accentWarnDeltaE);
    expect(Number(dE(accent, warn).toFixed(1))).toBe(49.5);
  });

  it("accent hue is outside the amber/yellow band (OKLCH 50-115 deg)", () => {
    const h = toOklch(parseColor(accent)!).h;
    expect(h < 50 || h > 115).toBe(true);
  });

  it("accent is AAA (>= 7:1) on every high-contrast surface and >= 7 ΔE00 from every other tone", () => {
    for (const bg of ALL_SURFACES)
      expect({ bg, ok: ratio(accent, hex("high-contrast", bg)) >= 7 }).toEqual({
        bg,
        ok: true,
      });
    for (const [tone, token] of Object.entries(STATUS_VARIANTS))
      if (tone !== "accent")
        expect({
          tone,
          ok: dE(accent, hex("high-contrast", token)) >= AUDIT.toneDeltaE,
        }).toEqual({ tone, ok: true });
  });
});

describe("defect 3: distinct high-contrast text hierarchy, all AAA", () => {
  const [p, s, m] = TEXT.map((t) => hex("high-contrast", t)) as [
    string,
    string,
    string,
  ];

  it("primary / secondary / muted are white / slate-200 / gray-300", () => {
    expect([p, s, m]).toEqual(["#ffffff", "#e2e8f0", "#d1d5db"]);
    expect(new Set([p, s, m]).size).toBe(3);
  });

  it(`OKLCH steps run one way and are each >= ${AUDIT.textStepL}`, () => {
    const steps = [L(p) - L(s), L(s) - L(m)];
    for (const d of steps) expect(d).toBeGreaterThanOrEqual(AUDIT.textStepL);
  });

  it("all three are >= 7:1 on every high-contrast surface", () => {
    for (const fg of [p, s, m])
      for (const bg of ALL_SURFACES)
        expect({
          fg,
          bg,
          ok: ratio(fg, hex("high-contrast", bg)) >= 7,
        }).toEqual({ fg, bg, ok: true });
  });
});

describe("live audit (client.js runAudit) on the shipped tokens", () => {
  const reader = (t: Theme) => (token: string) => parseColor(hex(t, token));

  it("client tier/tone tables match design_variants.generated.ts", () => {
    expect(TIER_TOKENS as Record<string, string>).toEqual(
      Object.fromEntries(TIERS.map((t) => [t, SURFACE_VARIANTS[t].bg])),
    );
    expect(TONE_TOKENS).toEqual(STATUS_VARIANTS);
  });

  for (const t of THEMES)
    it(`${t}: every badge passes`, () => {
      const badges = runAudit(reader(t), t);
      expect(badges.map((b) => [b.id, b.grade])).toEqual([
        ["text-contrast", "pass"],
        ["text-hierarchy", "pass"],
        ["accent-warn", "pass"],
        ["inset-step", "pass"],
        ["tone-collisions", "pass"],
        ["tone-contrast", "pass"],
        ["focus-ring", "pass"],
        ["error-border", "pass"],
      ]);
    });

  it("the pre-fix values (main @ #577) fail the inset, accent and hierarchy badges", () => {
    const before = new Map(MAPS["high-contrast"]);
    before.set("--sd-surface-inset", "var(--sd-surface-bg)");
    before.set("--sd-focus-ring", "var(--sd-palette-yellow-400)");
    before.set("--sd-text-secondary", "var(--sd-palette-slate-50)");
    before.set("--sd-text-muted", "var(--sd-palette-slate-200)");
    const grades = Object.fromEntries(
      runAudit(
        (token) => parseColor(resolveHex(before, token)),
        "high-contrast",
      ).map((b) => [b.id, b.grade]),
    );
    expect(grades["inset-step"]).toBe("fail");
    expect(grades["accent-warn"]).not.toBe("pass");
    expect(grades["text-hierarchy"]).not.toBe("pass");
  });
});
