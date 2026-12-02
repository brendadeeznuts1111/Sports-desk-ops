/**
 * @file tests/design_variants_build.test.ts
 * @description Deterministic design build for `design/tokens.toml` `[variants]`
 * (design/variants.ts) and the semantic token layers it sits on:
 * - the committed desk.css block and design_variants.generated.ts equal a fresh build
 *   (the CI form of `bun design/variants.ts`), and the build is pure / idempotent;
 * - `[variants]` is invisible to gen:tokens (generated dark :root + light unchanged);
 * - the parser fails closed on unknown keys, bad px, unknown tokens and theme gaps;
 * - every semantic layer (surface, ink, border, accent, status, spacing, density,
 *   radius, typography) is a generated token, with 0 raw hex and 0 rgba() anywhere
 *   in the variant artifacts;
 * - the comfortable/md defaults equal the shipped literal desk geometry.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseTokensToml } from "../lib/gen_tokens/tokens_ssot.ts";
import {
  BLOCK_BEGIN,
  BLOCK_END,
  COMPACT_SELECTOR,
  DESK_CSS_PATH,
  HIGH_CONTRAST_SELECTOR,
  MODULE_PATH,
  buildVariants,
  generatedTokenNames,
  parseVariants,
  renderVariantsCss,
  renderVariantsModule,
  spliceDeskCss,
  staleVariantFiles,
} from "../design/variants.ts";
import * as generated from "../packages/ui/src/design_variants.generated.ts";
import {
  THEME_VARIANTS,
  buildRegistryThemeCss,
} from "../packages/ui/src/token_registry.ts";
import {
  LIGHT_THEME_OVERRIDES,
  ROOT_OPTION_DECLARATIONS,
} from "../packages/ui/src/tokens.registry.generated.ts";

const root = resolve(import.meta.dir, "..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");
const TOML_TEXT = read("design/tokens.toml");
const TOML = Bun.TOML.parse(TOML_TEXT) as Record<string, unknown>;
const DESK = read(DESK_CSS_PATH);
const MODULE = read(MODULE_PATH);
const GENERATED_CSS = read("src/dashboard/tokens.generated.css");
const REGISTRY = JSON.parse(read("design/registry.json")) as {
  tokens: {
    themes: Record<string, string>;
    high_contrast_selector: string;
    roles: { role: string; token: string }[];
    variants: {
      artifacts: string[];
      density: { compact_selector: string; values: string[] };
      size: string[];
      surface: string[];
      status: string[];
    };
  };
};
const RAW_HEX = /#[0-9a-f]{3,8}\b/iu;
const RGBA = /rgba?\(|hsla?\(/iu;
const block = DESK.slice(DESK.indexOf(BLOCK_BEGIN));

/** The TOML with `[variants.*]` removed (it sits between [themes.light] and Axis 3). */
const withoutVariants = (() => {
  const start = TOML_TEXT.indexOf("# Variants: [variants.*]");
  const end = TOML_TEXT.indexOf("# Axis 3:");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const lineStart = TOML_TEXT.lastIndexOf("# ----", start);
  const endStart = TOML_TEXT.lastIndexOf("# ----", end);
  return TOML_TEXT.slice(0, lineStart) + TOML_TEXT.slice(endStart);
})();
const clone = (): Record<string, unknown> => structuredClone(TOML);
const variantsOf = (t: Record<string, unknown>) =>
  t.variants as Record<string, Record<string, unknown>>;

describe("design/variants.ts build", () => {
  it("committed desk.css block and generated module equal a fresh build", () => {
    expect(staleVariantFiles(root)).toEqual([]);
  });

  it("is pure and idempotent: two builds are identical and re-splicing is a no-op", () => {
    const a = buildVariants(root, TOML);
    const b = buildVariants(root, clone());
    expect(a.files).toEqual(b.files);
    const css = renderVariantsCss(a.ssot);
    expect(spliceDeskCss(DESK, css)).toBe(DESK);
    expect(spliceDeskCss(spliceDeskCss(DESK, css), css)).toBe(DESK);
    expect(renderVariantsModule(a.ssot)).toBe(MODULE);
  });

  it("the block is the last thing in desk.css, appears once and is opt-in only", () => {
    expect(DESK.split(BLOCK_BEGIN).length - 1).toBe(1);
    expect(DESK.split(BLOCK_END).length - 1).toBe(1);
    expect(DESK.endsWith(`${BLOCK_END}\n`)).toBe(true);
    const selectors = [...block.matchAll(/^([^\s/*}][^{]*)\{$/gmu)].map((m) =>
      m[1]!.trim(),
    );
    expect(selectors.length).toBeGreaterThan(0);
    for (const sel of selectors)
      expect(
        sel.startsWith(COMPACT_SELECTOR) ||
          sel.startsWith(HIGH_CONTRAST_SELECTOR),
      ).toBe(true);
    expect(block).not.toContain("prefers-color-scheme");
  });

  it("variant artifacts carry zero raw hex and zero rgba()/hsla()", () => {
    for (const text of [block, MODULE]) {
      expect(text).not.toMatch(RAW_HEX);
      expect(text).not.toMatch(RGBA);
    }
  });

  it("every var() in the block is a generated token or a --sd-density-* declared in it", () => {
    const known = generatedTokenNames();
    const declared = new Set(
      [...block.matchAll(/(--sd-density-[\w-]+)\s*:/gu)].map((m) => m[1]!),
    );
    expect(declared.size).toBe(10);
    for (const m of block.matchAll(/var\((--[\w-]+)\)/gu))
      expect(known.has(m[1]!) || declared.has(m[1]!)).toBe(true);
    for (const name of declared) expect(block).toContain(`var(${name})`);
  });
});

describe("[variants] is invisible to gen:tokens", () => {
  it("parseTokensToml yields the identical SSOT with or without [variants]", () => {
    expect(parseTokensToml(withoutVariants)).toEqual(
      parseTokensToml(TOML_TEXT),
    );
  });

  it("generated CSS declares no variant selector or --sd-density-* property", () => {
    expect(GENERATED_CSS).not.toContain("high-contrast");
    expect(GENERATED_CSS).not.toContain("data-density");
    expect(GENERATED_CSS).not.toContain("--sd-density-");
  });
});

describe("parseVariants fails closed", () => {
  const mutate = (fn: (v: Record<string, Record<string, unknown>>) => void) => {
    const t = clone();
    fn(variantsOf(t));
    return () => parseVariants(t);
  };

  it("accepts the production table", () => {
    expect(() => parseVariants(TOML)).not.toThrow();
  });

  it("rejects unknown and missing keys", () => {
    expect(
      mutate((v) => {
        v.spacing = {};
      }),
    ).toThrow("variants: keys must be exactly");
    expect(
      mutate((v) => {
        delete (v.density!.compact as Record<string, unknown>).gap_px;
      }),
    ).toThrow("variants.density.compact: keys must be exactly");
    expect(
      mutate((v) => {
        (v.status as Record<string, unknown>).success = "--sd-state-ok";
      }),
    ).toThrow("variants.status: keys must be exactly");
  });

  it("rejects non-integer, negative or absurd px", () => {
    for (const bad of [4.5, -1, 200, "4px"])
      expect(
        mutate((v) => {
          (v.density!.compact as Record<string, unknown>).gap_px = bad;
        }),
      ).toThrow("must be an integer px");
  });

  it("rejects tokens gen:tokens does not emit and bad radius values", () => {
    expect(
      mutate((v) => {
        (v.status as Record<string, unknown>).ok = "--sd-state-success";
      }),
    ).toThrow("must be a generated --sd-* token");
    expect(
      mutate((v) => {
        (v.surface!.card as Record<string, unknown>).radius = "6px";
      }),
    ).toThrow("radius must be one of");
  });

  it("rejects a non-comfortable default or a different attribute", () => {
    expect(
      mutate((v) => {
        v.density!.default = "compact";
      }),
    ).toThrow('default must be "comfortable"');
    expect(
      mutate((v) => {
        v.density!.attribute = "data-size";
      }),
    ).toThrow("attribute must be");
  });

  it("rejects a high-contrast map that is not exactly the light key set or not palette-only", () => {
    expect(
      mutate((v) => {
        delete (v.themes!["high-contrast"] as Record<string, unknown>)[
          "--sd-text-muted"
        ];
      }),
    ).toThrow("(= [themes.light])");
    expect(
      mutate((v) => {
        (v.themes!["high-contrast"] as Record<string, unknown>)[
          "--sd-text-muted"
        ] = "--sd-text-primary";
      }),
    ).toThrow("must be a --sd-palette-* primitive");
    expect(
      mutate((v) => {
        v.themes!.sepia = {};
      }),
    ).toThrow("variants.themes: keys must be exactly");
  });
});

describe("theme variant registry", () => {
  it("high-contrast covers exactly the light key set, in the same order", () => {
    expect(Object.keys(generated.HIGH_CONTRAST_OVERRIDES)).toEqual(
      LIGHT_THEME_OVERRIDES.map((o) => o.token),
    );
  });

  it("buildRegistryThemeCss reproduces both shipped theme blocks byte for byte", () => {
    expect(GENERATED_CSS).toContain(buildRegistryThemeCss("light"));
    expect(DESK).toContain(buildRegistryThemeCss("high-contrast"));
    expect(THEME_VARIANTS["high-contrast"].selector).toBe(
      ':root[data-theme="high-contrast"]',
    );
    expect(THEME_VARIANTS.light.selector).toBe(':root[data-theme="light"]');
  });

  it("design/registry.json declares the variants the build emits", () => {
    const t = REGISTRY.tokens;
    expect(t.themes).toEqual({
      dark: "shipped",
      light: "opt-in",
      "high-contrast": "opt-in",
    });
    expect(t.high_contrast_selector).toBe(HIGH_CONTRAST_SELECTOR);
    expect(t.variants.density.compact_selector).toBe(COMPACT_SELECTOR);
    expect(t.variants.density.values).toEqual([...generated.DENSITIES]);
    expect(t.variants.size).toEqual([...generated.SIZES]);
    expect(t.variants.surface).toEqual(Object.keys(generated.SURFACE_VARIANTS));
    expect(t.variants.status).toEqual(Object.keys(generated.STATUS_VARIANTS));
    expect(t.variants.artifacts).toEqual([DESK_CSS_PATH, MODULE_PATH]);
  });
});

describe("semantic token layers", () => {
  const known = generatedTokenNames();
  const layers: Record<string, RegExp> = {
    surface: /^surface\./u,
    ink: /^text\./u,
    border: /^(border|surface\.border)\b/u,
    accent: /^(accent|state\.accent|focus)\./u,
    status: /^state\.(ok|warn|danger|info)$/u,
    spacing: /^space\./u,
    density: /^density\./u,
    radius: /^radius\./u,
    typography: /^font\./u,
  };

  it("every layer has registry roles and every role is a generated token", () => {
    for (const [layer, re] of Object.entries(layers)) {
      const roles = REGISTRY.tokens.roles.filter((r) => re.test(r.role));
      expect({ layer, n: roles.length > 0 }).toEqual({ layer, n: true });
    }
    for (const r of REGISTRY.tokens.roles)
      expect({ role: r.role, known: known.has(r.token) }).toEqual({
        role: r.role,
        known: true,
      });
  });

  it("density row heights are the generated [layout] row-height tokens", () => {
    const decl = (n: string) =>
      ROOT_OPTION_DECLARATIONS.find((d) => d.includes(`${n}:`))?.trim();
    expect(decl("--sd-layout-row-height-comfortable")).toBe(
      `--sd-layout-row-height-comfortable: ${generated.DENSITY_VARIANTS.comfortable.rowHeightPx}px;`,
    );
    expect(decl("--sd-layout-row-height-compact")).toBe(
      `--sd-layout-row-height-compact: ${generated.DENSITY_VARIANTS.compact.rowHeightPx}px;`,
    );
  });

  it("surface radii are [layout] radius tokens", () => {
    for (const s of Object.values(generated.SURFACE_VARIANTS))
      expect(s.radius === "none" || known.has(s.radius)).toBe(true);
  });
});

describe("comfortable / md defaults = the shipped literal geometry", () => {
  const rule = (selector: string): string => {
    const i = DESK.indexOf(`\n${selector} {`);
    expect(i).toBeGreaterThanOrEqual(0);
    return DESK.slice(i, DESK.indexOf("\n}", i + 1));
  };
  const c = generated.DENSITY_VARIANTS.comfortable;
  const md = generated.SIZE_VARIANTS.md.comfortable;

  it(".sd-ops-toolbar and .kpi-strip literals equal variants.density.comfortable", () => {
    const toolbar = rule(".sd-ops-toolbar");
    expect(toolbar).toContain(`padding: ${c.padYPx}px ${c.padXPx}px;`);
    expect(toolbar).toContain(`gap: ${c.gapPx}px;`);
    const kpi = rule(".kpi-strip");
    expect(kpi).toContain(`gap: ${c.sectionGapPx}px;`);
    expect(kpi).toContain(`margin-bottom: ${c.sectionMarginPx}px;`);
  });

  it(".chip literals equal variants.size.md.comfortable", () => {
    const chip = rule(".chip");
    expect(chip).toContain(`gap: ${md.gapPx}px;`);
    expect(chip).toContain(`padding: ${md.padYPx}px ${md.padXPx}px;`);
    expect(chip).toContain(`font-size: ${md.fontPx}px;`);
  });

  it("compact is strictly tighter than comfortable on every axis", () => {
    const k = generated.DENSITY_VARIANTS.compact;
    for (const key of Object.keys(c) as (keyof typeof c)[])
      expect(k[key]).toBeLessThan(c[key]);
    for (const size of generated.SIZES) {
      const a = generated.SIZE_VARIANTS[size].comfortable;
      const b = generated.SIZE_VARIANTS[size].compact;
      for (const key of Object.keys(a) as (keyof typeof a)[])
        expect(b[key]).toBeLessThanOrEqual(a[key]);
    }
  });

  it("sizes grow sm < md < lg", () => {
    for (const d of generated.DENSITIES) {
      const [sm, md2, lg] = generated.SIZES.map(
        (s) => generated.SIZE_VARIANTS[s][d],
      );
      for (const key of ["fontPx", "padXPx", "gapPx"] as const) {
        expect(sm![key]).toBeLessThan(md2![key]);
        expect(md2![key]).toBeLessThan(lg![key]);
      }
    }
  });
});
