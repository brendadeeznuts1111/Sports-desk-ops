/**
 * @file tests/style_variants.test.ts
 * @description Round 6 typed semantic variants in `sd.primitive.style-primitives`
 * (surfaceVariant / chipBox / statusChip / densityBox), driven by
 * `sd.primitive.design-variants` (design/tokens.toml `[variants]`):
 * - exact outputs, defaults (md, comfortable) equal the shipped literal geometry;
 * - `sunken` resolves to the existing `well` dark values; `inset` has its own
 *   `--sd-surface-inset` step while the legacy `surface("inset")` stays unchanged;
 * - token-only: every var() is a generated token, zero raw hex, zero rgba();
 * - the existing primitives are untouched, so the default render is unchanged.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DENSITIES,
  SIZES,
  STATUS_VARIANTS,
  SURFACE_VARIANTS,
  type Status,
  type SurfaceTier,
} from "../packages/ui/src/design_variants.generated.ts";
import {
  chipBox,
  densityBox,
  statusChip,
  surface,
  surfaceVariant,
  toneChip,
  toggleChip,
} from "../packages/ui/src/style_primitives.ts";
import { darkRootTokens } from "./helpers/dark_style_resolver.ts";

const root = resolve(import.meta.dir, "..");
const CSS = readFileSync(
  resolve(root, "src/dashboard/tokens.generated.css"),
  "utf8",
);
const DARK = darkRootTokens(CSS);
/** Resolves every var() in a declaration value against the dark :root. */
const resolveDark = (value: string): string => {
  let v = value;
  for (let i = 0; i < 10 && v.includes("var("); i++)
    v = v.replace(/var\((--[\w-]+)\)/gu, (_, k: string) => {
      const next = DARK.get(k);
      if (next === undefined) throw new Error(`unresolved ${k}`);
      return next;
    });
  return v;
};
const resolveBag = (bag: object) =>
  Object.fromEntries(
    Object.entries(bag).map(([k, v]) => [
      k,
      typeof v === "string" ? resolveDark(v) : v,
    ]),
  );
const TIERS = Object.keys(SURFACE_VARIANTS) as SurfaceTier[];
const STATUSES = Object.keys(STATUS_VARIANTS) as Status[];

describe("surfaceVariant()", () => {
  it("emits background, hairline border and token radius per tier", () => {
    expect(surfaceVariant("card")).toEqual({
      backgroundColor: "var(--sd-surface-card)",
      border: "1px solid var(--sd-surface-border)",
      borderRadius: "var(--sd-layout-radius-card)",
    });
    expect(surfaceVariant("canvas")).toEqual({
      backgroundColor: "var(--sd-surface-bg)",
      border: "1px solid var(--sd-border-subtle)",
      borderRadius: "0",
    });
    expect(surfaceVariant("elevated").borderRadius).toBe(
      "var(--sd-layout-radius-modal)",
    );
  });

  it("sunken resolves to the same dark values as surface('well')", () => {
    expect(resolveBag(surfaceVariant("sunken"))).toEqual(
      resolveBag(surface("well")),
    );
  });

  it("inset has its own --sd-surface-inset step (distinct from canvas); legacy surface('inset') is unchanged", () => {
    // design-preview defect 1: the inset tier used to share --sd-surface-bg with canvas.
    expect(surfaceVariant("inset")).toEqual({
      backgroundColor: "var(--sd-surface-inset)",
      border: "1px solid var(--sd-border-subtle)",
      borderRadius: "var(--sd-layout-radius-card)",
    });
    const inset = resolveBag(surfaceVariant("inset")).backgroundColor;
    expect(inset).toBe("#0f172a");
    expect(inset).not.toBe(
      resolveBag(surfaceVariant("canvas")).backgroundColor,
    );
    // The shipped SSR primitive keeps its #548 dark value (no dashboard render change).
    expect(resolveBag(surface("inset")).backgroundColor).toBe(
      resolveDark("var(--sd-surface-bg)"),
    );
  });

  it("tiers are ordered canvas < sunken < inset < card < elevated", () => {
    expect(TIERS).toEqual(["canvas", "sunken", "inset", "card", "elevated"]);
  });
});

describe("chipBox()", () => {
  it("defaults (md, comfortable) are exactly the desk .chip / ThemeToggle box", () => {
    expect(chipBox()).toEqual({
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      padding: "2px 8px",
      borderRadius: "999px",
      fontSize: "11px",
      fontWeight: 600,
    });
    expect(Object.keys(chipBox())).toEqual([
      "display",
      "alignItems",
      "gap",
      "padding",
      "borderRadius",
      "fontSize",
      "fontWeight",
    ]);
    expect(chipBox("md", "comfortable")).toEqual(chipBox());
  });

  it("covers every size x density with px values", () => {
    expect(chipBox("sm", "compact")).toMatchObject({
      padding: "0px 4px",
      fontSize: "9px",
      gap: "2px",
    });
    expect(chipBox("lg")).toMatchObject({
      padding: "4px 12px",
      fontSize: "13px",
      gap: "6px",
    });
    for (const s of SIZES)
      for (const d of DENSITIES)
        for (const v of [chipBox(s, d).padding, chipBox(s, d).fontSize])
          expect(String(v)).toMatch(/^\d+px( \d+px)?$/u);
  });
});

describe("statusChip()", () => {
  it("ok / neutral emit token fg, 12% tint fill and a solid hairline by default", () => {
    expect(statusChip("ok")).toEqual({
      ...chipBox(),
      color: "var(--sd-state-ok)",
      backgroundColor:
        "color-mix(in srgb, var(--sd-state-ok) 12%, transparent)",
      border: "1px solid var(--sd-state-ok)",
    });
    expect(statusChip("neutral").color).toBe("var(--sd-text-muted)");
  });

  it("honours size, density, fill and border tint", () => {
    expect(
      statusChip("danger", {
        size: "sm",
        density: "compact",
        fillPct: 20,
        borderPct: 40,
      }),
    ).toEqual({
      ...chipBox("sm", "compact"),
      color: "var(--sd-state-danger)",
      backgroundColor:
        "color-mix(in srgb, var(--sd-state-danger) 20%, transparent)",
      border:
        "1px solid color-mix(in srgb, var(--sd-state-danger) 40%, transparent)",
    });
  });

  it("maps the six statuses onto the semantic state roles", () => {
    expect(STATUS_VARIANTS).toEqual({
      ok: "--sd-state-ok",
      warn: "--sd-state-warn",
      danger: "--sd-state-danger",
      info: "--sd-state-info",
      accent: "--sd-state-accent",
      neutral: "--sd-text-muted",
    });
  });
});

describe("densityBox()", () => {
  it("comfortable is the shipped toolbar geometry; compact is tighter", () => {
    expect(densityBox()).toEqual({
      padding: "8px 24px",
      gap: "8px",
      minHeight: "36px",
    });
    expect(densityBox("compact")).toEqual({
      padding: "4px 16px",
      gap: "4px",
      minHeight: "28px",
    });
  });
});

describe("variant helpers stay token-only", () => {
  const bags = [
    ...TIERS.map((t) => surfaceVariant(t)),
    ...STATUSES.flatMap((s) =>
      SIZES.flatMap((size) =>
        DENSITIES.map((density) => statusChip(s, { size, density })),
      ),
    ),
    ...DENSITIES.map((d) => densityBox(d)),
  ];

  it("every var() resolves against the generated dark :root", () => {
    for (const bag of bags)
      for (const v of Object.values(bag))
        if (typeof v === "string") expect(() => resolveDark(v)).not.toThrow();
  });

  it("zero raw hex and zero rgba() in any variant output", () => {
    const text = JSON.stringify(bags);
    expect(text).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
    expect(text).not.toMatch(/rgba?\(/iu);
  });

  it("existing primitives are unchanged (default render parity)", () => {
    expect(surface("panel")).toEqual({
      backgroundColor: "var(--sd-surface-backdrop)",
      border: "1px solid var(--sd-border-subtle)",
      borderRadius: "8px",
    });
    expect(toneChip("ok", 15, 30)).toEqual({
      color: "var(--sd-state-ok)",
      backgroundColor:
        "color-mix(in srgb, var(--sd-palette-green-500) 15%, transparent)",
      border:
        "1px solid color-mix(in srgb, var(--sd-palette-green-500) 30%, transparent)",
    });
    expect(toggleChip(false)).toEqual({
      backgroundColor: "var(--sd-surface-backdrop)",
      color: "var(--sd-text-muted)",
      border: "1px solid var(--sd-border-subtle)",
    });
  });
});
