/**
 * @file tests/helpers/theme_token_resolver.ts
 * @description Resolves any `--sd-*` token to its hex in each shipped theme: dark (default
 * `:root` of tokens.generated.css), light (`[themes.light]`, same file) and high-contrast
 * (`[variants.themes.high-contrast]`, desk.css). Same approach as
 * tests/theme_variants_contrast.test.ts, reusable by the design-preview tests.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { THEME_VARIANTS } from "../../packages/ui/src/token_registry.ts";
import { darkRootTokens } from "./dark_style_resolver.ts";

export type Theme = "dark" | "light" | "high-contrast";
export const THEMES: readonly Theme[] = ["dark", "light", "high-contrast"];

const root = resolve(import.meta.dir, "../..");

const blockDecls = (css: string, selector: string): [string, string][] => {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no ${selector} block`);
  const body = css.slice(start, css.indexOf("\n}", start));
  return [...body.matchAll(/^\s+(--[\w-]+):\s*([^;]+);$/gmu)].map((m) => [
    m[1]!,
    m[2]!.trim(),
  ]);
};

/** Token maps per theme from the given CSS sources (defaults: the shipped files). */
export function themeTokenMaps(
  tokensCss = readFileSync(
    resolve(root, "src/dashboard/tokens.generated.css"),
    "utf8",
  ),
  deskCss = readFileSync(resolve(root, "packages/ui/src/desk.css"), "utf8"),
): Record<Theme, Map<string, string>> {
  const dark = darkRootTokens(tokensCss);
  const light = new Map(dark);
  const hc = new Map(dark);
  for (const [k, v] of blockDecls(tokensCss, THEME_VARIANTS.light.selector))
    light.set(k, v);
  for (const [k, v] of blockDecls(
    deskCss,
    THEME_VARIANTS["high-contrast"].selector,
  ))
    hc.set(k, v);
  return { dark, light, "high-contrast": hc };
}

/** `#rrggbb` of `token` in `map`, following `var()` chains; throws when unresolved. */
export function resolveHex(
  map: ReadonlyMap<string, string>,
  token: string,
): string {
  let v = `var(${token})`;
  for (let i = 0; i < 10 && v.includes("var("); i++)
    v = v.replace(/var\((--[\w-]+)\)/gu, (_, k: string) => {
      const next = map.get(k);
      if (next === undefined) throw new Error(`unresolved ${k}`);
      return next;
    });
  if (!/^#[0-9a-f]{6}$/iu.test(v)) throw new Error(`${token} -> ${v}`);
  return v.toLowerCase();
}
