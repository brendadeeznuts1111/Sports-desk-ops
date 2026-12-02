/**
 * @file tests/tokens_light_theme.test.ts
 * @description The opt-in light theme (`[themes.light]` in design/tokens.toml):
 * - parser/validator rejects unknown themes, non-palette values, alias overrides and gaps;
 * - the shipped CSS meets the same WCAG / ΔE00 gates the dark tokens are held to;
 * - the default (dark) layer is unchanged versus PR #548 (only additive declarations).
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseTokensToml } from "../lib/gen_tokens/tokens_ssot.ts";
import {
  calculateContrastRatio,
  calculateDeltaE00,
  hexToRgb,
  rgbToLab,
} from "../lib/validation/token_validator.ts";
import {
  LIGHT_THEME_OVERRIDES,
  LIGHT_THEME_SELECTOR,
  TOKEN_ALIASES,
} from "../packages/ui/src/tokens.registry.generated.ts";
import { darkLayer, type DarkLayer } from "./helpers/dark_css_layer.ts";
import { darkRootTokens } from "./helpers/dark_style_resolver.ts";

const root = resolve(import.meta.dir, "..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");
const TOML = read("design/tokens.toml");
const CSS = read("src/dashboard/tokens.generated.css");

/** Resolved light hex for a token: light overrides on top of the dark :root. */
const LIGHT_BLOCK = (() => {
  const start = CSS.indexOf(`${LIGHT_THEME_SELECTOR} {`);
  return start < 0 ? "" : CSS.slice(start, CSS.indexOf("\n}", start));
})();
/** `[token, value]` declarations shipped in the CSS light block. */
const CSS_LIGHT_DECLS = [
  ...LIGHT_BLOCK.matchAll(/^\s+(--[\w-]+):\s*([^;]+);$/gmu),
].map((m) => [m[1]!, m[2]!.trim()] as const);
const lightMap = darkRootTokens(CSS);
for (const [token, value] of CSS_LIGHT_DECLS) lightMap.set(token, value);
const light = (name: string): string => {
  let v = `var(${name})`;
  for (let i = 0; i < 10 && v.includes("var("); i++) {
    v = v.replace(/var\((--[\w-]+)\)/gu, (_, k: string) => {
      const next = lightMap.get(k);
      if (next === undefined) throw new Error(`unresolved ${k}`);
      return next;
    });
  }
  if (!/^#[0-9a-f]{6}$/iu.test(v)) throw new Error(`${name} -> ${v}`);
  return v;
};
const contrast = (a: string, b: string) =>
  calculateContrastRatio(hexToRgb(light(a)), hexToRgb(light(b)));
const dE = (a: string, b: string) =>
  calculateDeltaE00(rgbToLab(hexToRgb(light(a))), rgbToLab(hexToRgb(light(b))));

const SURFACES = [
  "bg",
  "cli",
  "card",
  "elevated",
  "hover",
  "raised",
  "selected",
].map((k) => `--sd-surface-${k}`);
// Channel order matches INGESTION_CHANNELS (adjacent ΔE gate).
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
const ROUTES = ["devig", "sharp", "pending", "manager"].map(
  (k) => `--sd-route-${k}`,
);
const SLA = ["fresh", "warn", "stale", "poison"];
/** Same deliberate pairs the dark gate exempts (tests/verify_tokens.test.ts). */
const DELIBERATE_PAIRS = new Set(
  [
    ["--sd-tier-alert", "--sd-route-manager"],
    ["--sd-tier-rec-bias", "--sd-route-devig"],
    ["--sd-tier-steam", "--sd-route-pending"],
    ["--sd-tier-gateway", "--sd-tier-whale"],
    ["--sd-tier-blocked", "--sd-tier-drop"],
    ["--sd-route-devig", "--sd-tier-live-cws"],
    ["--sd-surface-bg", "--sd-surface-cli"],
  ].map((p) => [...p].sort().join(":")),
);

describe("light theme: parser and validator", () => {
  const swap = (from: string, to: string) => {
    expect(TOML).toContain(from);
    return TOML.replace(from, to);
  };
  const lightHeader = "[themes.light]\n";

  it("parses the production theme with every override pointing at a palette primitive", () => {
    const ssot = parseTokensToml(TOML);
    const overrides = Object.entries(ssot.themes?.light ?? {});
    expect(overrides.length).toBe(LIGHT_THEME_OVERRIDES.length);
    for (const [, target] of overrides)
      expect(target).toStartWith("--sd-palette-");
  });

  it("rejects an unknown theme name", () => {
    expect(() =>
      parseTokensToml(swap(lightHeader, "[themes.sepia]\n")),
    ).toThrow("ERR_TOKEN_THEME_UNKNOWN");
  });

  it("rejects a non --sd-* key", () => {
    expect(() =>
      parseTokensToml(
        swap(lightHeader, `${lightHeader}"--bg" = "--sd-palette-white"\n`),
      ),
    ).toThrow("must be an --sd-* custom property");
  });

  it("rejects an unknown token", () => {
    expect(() =>
      parseTokensToml(
        swap(
          lightHeader,
          `${lightHeader}"--sd-not-a-token" = "--sd-palette-white"\n`,
        ),
      ),
    ).toThrow("ERR_TOKEN_THEME_UNKNOWN_TOKEN");
  });

  it("rejects values that are not palette primitives", () => {
    expect(() =>
      parseTokensToml(
        swap(
          '"--sd-surface-bg" = "--sd-palette-slate-50"',
          '"--sd-surface-bg" = "--sd-surface-card"',
        ),
      ),
    ).toThrow("ERR_TOKEN_THEME_TARGET_NOT_PALETTE");
  });

  it("rejects overriding an alias that must follow its (non-palette) target", () => {
    expect(() =>
      parseTokensToml(
        swap(
          lightHeader,
          `${lightHeader}"--sd-state-ok" = "--sd-palette-green-800"\n`,
        ),
      ),
    ).toThrow("ERR_TOKEN_THEME_ALIAS_FOLLOWS_TARGET");
  });

  it("rejects an incomplete theme (a token left on its dark value)", () => {
    expect(() =>
      parseTokensToml(
        swap('"--sd-sla-poison-bg" = "--sd-palette-red-100"\n', ""),
      ),
    ).toThrow("ERR_TOKEN_THEME_INCOMPLETE");
    expect(() =>
      parseTokensToml(
        swap('"--sd-text-subtle" = "--sd-palette-gray-600"\n', ""),
      ),
    ).toThrow("ERR_TOKEN_THEME_INCOMPLETE");
  });
});

describe("light theme: generated CSS", () => {
  it("is opt-in only: one selector, light color-scheme, no prefers-color-scheme switch", () => {
    expect(LIGHT_THEME_SELECTOR).toBe(':root[data-theme="light"]');
    expect(CSS.split(`${LIGHT_THEME_SELECTOR} {`).length - 1).toBe(1);
    expect(CSS).toContain(`${LIGHT_THEME_SELECTOR} {\n  color-scheme: light;`);
    expect(CSS).not.toContain("prefers-color-scheme");
    for (const html of [
      "static/customer-churn-simulation-dashboard.html",
      "static/telegram-miniapp-dashboard.html",
    ]) {
      expect(read(html)).not.toContain('data-theme="light"');
    }
  });

  it("CSS light block and LIGHT_THEME_OVERRIDES (Copy registry) are identical", () => {
    expect(CSS_LIGHT_DECLS).toEqual(
      LIGHT_THEME_OVERRIDES.map((o) => [o.token, `var(${o.target})`] as const),
    );
  });

  it("every themed value is a palette var(), never a raw colour", () => {
    const block = CSS.slice(CSS.indexOf(`${LIGHT_THEME_SELECTOR} {`));
    const body = block.slice(0, block.indexOf("\n}"));
    expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/iu);
    const decls = [
      ...body.matchAll(/^\s+(--[\w-]+):\s*var\((--sd-palette-[\w-]+)\);$/gmu),
    ];
    expect(decls.length).toBe(LIGHT_THEME_OVERRIDES.length);
  });

  it("covers the semantic roles, risk, tier, route, SLA and CAS families", () => {
    const themed = new Set(LIGHT_THEME_OVERRIDES.map((o) => o.token));
    const aliasTarget = new Map(TOKEN_ALIASES.map((a) => [a.alias, a.target]));
    const covered = (t: string) =>
      themed.has(t) || themed.has(aliasTarget.get(t) ?? "");
    const families = [
      ...SURFACES,
      "--sd-surface-border",
      "--sd-text-primary",
      "--sd-text-secondary",
      "--sd-text-muted",
      "--sd-state-ok",
      "--sd-state-warn",
      "--sd-state-danger",
      "--sd-state-info",
      "--sd-state-accent",
      "--sd-focus-ring",
      "--sd-border-strong",
      "--sd-risk-exposure",
      "--sd-risk-watch",
      "--sd-risk-elevated",
      ...TIERS,
      ...ROUTES,
      ...SLA.flatMap((s) => [
        `--sd-sla-${s}`,
        `--sd-sla-${s}-bg`,
        `--sd-sla-${s}-border`,
      ]),
    ];
    expect(families.filter((t) => !covered(t))).toEqual([]);
    const cas = [...themed].filter((t) => t.startsWith("--sd-cas-"));
    expect(cas.length).toBeGreaterThanOrEqual(4);
  });
});

describe("light theme: WCAG and perceptual gates (same thresholds as dark)", () => {
  it("tiers and routes: ≥3:1 on bg/cli and ≥4.5:1 on every dashboard surface", () => {
    for (const t of [...TIERS, ...ROUTES]) {
      expect(contrast(t, "--sd-surface-bg")).toBeGreaterThanOrEqual(3);
      expect(contrast(t, "--sd-surface-cli")).toBeGreaterThanOrEqual(3);
    }
    const fails: string[] = [];
    for (const t of [...TIERS, ...ROUTES]) {
      for (const s of SURFACES) {
        if (contrast(t, s) < 4.5)
          fails.push(`${t} on ${s} ${contrast(t, s).toFixed(2)}`);
      }
    }
    expect(fails).toEqual([]);
  });

  it("text: primary >15:1 on bg, muted ≥7:1 on card, all body text ≥4.5:1 on every surface", () => {
    expect(contrast("--sd-text-primary", "--sd-surface-bg")).toBeGreaterThan(
      15,
    );
    expect(
      contrast("--sd-text-muted", "--sd-surface-card"),
    ).toBeGreaterThanOrEqual(7);
    const fails: string[] = [];
    for (const t of [
      "--sd-text-primary",
      "--sd-text-secondary",
      "--sd-text-muted",
      "--sd-text-subtle",
      "--sd-accent-link",
      "--sd-state-accent",
      "--sd-risk-exposure",
      "--sd-risk-watch",
      "--sd-risk-elevated",
    ]) {
      for (const s of SURFACES) {
        if (contrast(t, s) < 4.5)
          fails.push(`${t} on ${s} ${contrast(t, s).toFixed(2)}`);
      }
    }
    expect(fails).toEqual([]);
    expect(
      contrast("--sd-text-on-accent", "--sd-state-accent"),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast("--sd-text-secondary", "--sd-surface-chip"),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("chrome: border-strong and focus-ring ≥3:1 on every surface", () => {
    for (const t of ["--sd-border-strong", "--sd-focus-ring"]) {
      for (const s of SURFACES)
        expect(contrast(t, s)).toBeGreaterThanOrEqual(3);
    }
  });

  it("surface steps: ΔE00 card→hover and hover→selected ≥7", () => {
    expect(
      dE("--sd-surface-card", "--sd-surface-hover"),
    ).toBeGreaterThanOrEqual(7);
    expect(
      dE("--sd-surface-hover", "--sd-surface-selected"),
    ).toBeGreaterThanOrEqual(7);
  });

  it("SLA: fg ≥4.5:1 on its bg, border ≥3:1 on every surface, fresh/stale borders ΔE00 ≥40", () => {
    for (const s of SLA) {
      expect(
        contrast(`--sd-sla-${s}`, `--sd-sla-${s}-bg`),
      ).toBeGreaterThanOrEqual(4.5);
      for (const surf of SURFACES) {
        expect(contrast(`--sd-sla-${s}-border`, surf)).toBeGreaterThanOrEqual(
          3,
        );
      }
    }
    expect(
      dE("--sd-sla-fresh-border", "--sd-sla-stale-border"),
    ).toBeGreaterThanOrEqual(40);
  });

  it("tier/route palette: unique hex, pairwise ΔE00 ≥7 (deliberate pairs exempt), adjacent channels ≥10", () => {
    const q = [...TIERS, ...ROUTES, "--sd-surface-bg", "--sd-surface-cli"];
    expect(new Set(q.map(light)).size).toBe(q.length);
    const tooClose: string[] = [];
    for (let i = 0; i < q.length; i++) {
      for (let j = i + 1; j < q.length; j++) {
        const key = [q[i]!, q[j]!].sort().join(":");
        if (!DELIBERATE_PAIRS.has(key) && dE(q[i]!, q[j]!) < 7)
          tooClose.push(key);
      }
    }
    expect(tooClose).toEqual([]);
    for (let i = 0; i + 1 < TIERS.length; i++) {
      expect(dE(TIERS[i]!, TIERS[i + 1]!)).toBeGreaterThanOrEqual(10);
    }
  });
});

describe("dark default parity with PR #548", () => {
  const base = JSON.parse(
    read("tests/fixtures/tokens_dark_layer_pr548.json"),
  ) as DarkLayer;
  const now = darkLayer(CSS);

  it("no existing dark :root declaration changed", () => {
    const changed = Object.keys(base.root).filter(
      (k) => now.root[k] !== base.root[k],
    );
    expect(changed).toEqual([]);
  });

  it("only palette primitives and the six desk-role aliases were added, with dark-only values", () => {
    const added = Object.keys(now.root).filter((k) => !(k in base.root));
    const roles = added.filter((k) => !k.startsWith("--sd-palette-"));
    expect(roles.sort()).toEqual(
      [
        "--sd-accent-link",
        "--sd-risk-elevated",
        "--sd-surface-chip",
        "--sd-surface-inset",
        "--sd-text-on-accent",
        "--sd-text-subtle",
      ].sort(),
    );
    // New aliases point at palette values that already existed in #548's dark :root.
    for (const k of roles) {
      const target = /^var\((--sd-palette-[\w-]+)\)$/u.exec(now.root[k]!)?.[1];
      expect(target !== undefined && target in base.root).toBe(true);
    }
  });

  it("everything outside :root is identical apart from @property for added palette primitives", () => {
    let rest = now.rest;
    for (const k of Object.keys(now.root).filter((n) => !(n in base.root))) {
      rest = rest.replace(
        new RegExp(`@property ${k} \\{[^}]*\\}\\n\\n`, "u"),
        "",
      );
    }
    expect(rest).toBe(base.rest);
  });
});
