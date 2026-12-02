/**
 * @file tests/ui_rgba_zero.test.ts
 * @description packages/ui carries zero rgba()/rgb()/hsl() colour literals (Round 4: 309 → 0).
 * Translucent colours are `tint(<--sd-* token>, pct)` in TS/TSX and the same
 * `color-mix(in srgb, var(<token>) pct%, transparent)` in CSS, so they follow the opt-in
 * light theme. Dark parity of the migration is pinned through the rgb → token map fixture:
 * each token's default (dark) value is exactly the rgb its literals used.
 */
import { describe, expect, it } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { tint } from "../packages/ui/src/style_primitives.ts";
import {
  CANONICAL_TOKENS,
  LIGHT_THEME_OVERRIDES,
  TOKEN_ALIASES,
} from "../packages/ui/src/tokens.registry.generated.ts";
import {
  darkRootTokens,
  resolveDarkValue,
} from "./helpers/dark_style_resolver.ts";
import tintMap from "./fixtures/ui_rgba_tint_map.json" with { type: "json" };

const root = resolve(import.meta.dir, "..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");
const DARK = darkRootTokens(read("src/dashboard/tokens.generated.css"));

/** A numeric colour-function literal (template-built ANSI truecolour like `rgb(${r}, …)` is data, not a literal). */
const COLOUR_LITERAL = /\b(?:rgba?|hsla?)\(\s*\d/gu;
const TINT_CALL = /\btint\(\s*"(--[\w-]+)"\s*,\s*([\d.]+)\s*\)/gu;
const CSS_MIX =
  /color-mix\(in srgb,\s*var\((--[\w-]+)\)\s+([\d.]+)%,\s*transparent\)/gu;

const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:])\/\/.*$/gmu, "$1");

function uiSources(): string[] {
  return [
    ...new Glob("packages/ui/src/**/*.{ts,tsx,css}").scanSync(root),
  ].sort();
}

describe("packages/ui: zero rgba()/hsl() colour literals", () => {
  it("scans the whole package (sanity: the glob is not empty)", () => {
    const files = uiSources();
    expect(files.length).toBeGreaterThan(80);
    expect(files).toContain("packages/ui/src/desk.css");
    expect(files).toContain("packages/ui/src/App.tsx");
  });

  it("no source file contains a numeric rgb()/rgba()/hsl()/hsla() literal", () => {
    const offenders = uiSources().flatMap((f) => {
      const n = [...stripComments(read(f)).matchAll(COLOUR_LITERAL)].length;
      return n === 0 ? [] : [`${f}: ${n}`];
    });
    expect(offenders).toEqual([]);
  });

  it("the detector itself catches the literal shapes it guards against", () => {
    const samples = [
      'border: "1px solid rgba(56, 189, 248, 0.35)"',
      "box-shadow: 0 0 0 4px rgba(248,113,113,0);",
      "color: rgb(15 23 42);",
      "fill: hsla(210, 40%, 50%, 0.5)",
      "background: hsl(0 0% 0%)",
    ];
    for (const s of samples) expect(s.match(COLOUR_LITERAL)).not.toBeNull();
    expect("rgb(${r}, ${g}, ${b})".match(COLOUR_LITERAL)).toBeNull();
    expect(tint("--sd-state-accent", 35).match(COLOUR_LITERAL)).toBeNull();
  });
});

describe("packages/ui: every tint is a generated token that resolves in dark", () => {
  const uses = uiSources().flatMap((f) => {
    const code = stripComments(read(f));
    const re = f.endsWith(".css") ? CSS_MIX : TINT_CALL;
    return [...code.matchAll(re)].map((m) => ({
      file: f,
      token: m[1]!,
      pct: Number(m[2]),
    }));
  });
  const generated = new Set([
    ...CANONICAL_TOKENS.map((t) => t.token),
    ...TOKEN_ALIASES.map((a) => a.alias),
  ]);

  it("finds the migrated tints (≥ 300 call sites across TS/TSX and CSS)", () => {
    expect(uses.length).toBeGreaterThanOrEqual(300);
    expect(uses.some((u) => u.file.endsWith(".css"))).toBe(true);
  });

  it("each tint names a generated --sd-* token with a 0–100 percentage", () => {
    const bad = uses.filter(
      (u) =>
        !u.token.startsWith("--sd-") ||
        !generated.has(u.token) ||
        !(u.pct >= 0 && u.pct <= 100),
    );
    expect(bad).toEqual([]);
  });

  it("each tint resolves to a concrete dark rgba()", () => {
    const unresolved = uses.filter(
      (u) =>
        !/^rgba\(\d+, \d+, \d+, [\d.]+\)$/u.test(
          resolveDarkValue(tint(u.token as `--sd-${string}`, u.pct), DARK),
        ),
    );
    expect(unresolved).toEqual([]);
  });

  it("non-palette tints follow the light theme; palette tints are theme-invariant by design", () => {
    const themed = new Set(LIGHT_THEME_OVERRIDES.map((o) => o.token));
    const aliasTarget = new Map(TOKEN_ALIASES.map((a) => [a.alias, a.target]));
    const follows = (t: string): boolean =>
      themed.has(t) ||
      (aliasTarget.has(t) && follows(aliasTarget.get(t) as string));
    const unthemed = [
      ...new Set(
        uses
          .map((u) => u.token)
          .filter((t) => !t.startsWith("--sd-palette-") && !follows(t)),
      ),
    ];
    expect(unthemed).toEqual([]);
  });
});

describe("rgb → token migration map (dark parity)", () => {
  const entries = Object.entries(tintMap.map);

  it("covers every distinct rgb the 309 literals used", () => {
    expect(entries.length).toBe(32);
  });

  it("every mapped token's dark value is exactly the original rgb", () => {
    for (const [rgb, tokenName] of entries) {
      expect(resolveDarkValue(`var(${tokenName})`, DARK)).toBe(
        `rgba(${rgb}, 1)`,
      );
      expect(
        resolveDarkValue(tint(tokenName as `--sd-${string}`, 35), DARK),
      ).toBe(`rgba(${rgb}, 0.35)`);
    }
  });

  it("every token the sources tint is one of the mapped tokens or an existing style-primitive token", () => {
    const mapped = new Set(entries.map(([, t]) => t));
    const extra = new Set<string>();
    for (const f of uiSources()) {
      const code = stripComments(read(f));
      const re = f.endsWith(".css") ? CSS_MIX : TINT_CALL;
      for (const m of code.matchAll(re))
        if (!mapped.has(m[1]!)) extra.add(m[1]!);
    }
    // dashboard_styles.ts (Round 3) tints a few desk roles directly.
    for (const t of extra) expect(DARK.has(t)).toBe(true);
  });
});
