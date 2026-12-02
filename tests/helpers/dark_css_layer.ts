/**
 * @file tests/helpers/dark_css_layer.ts
 * @description Splits tokens.generated.css into its default (dark) layer so tests can
 * prove the opt-in light theme leaves dark output untouched: the first `:root` block's
 * declarations plus every other line (media blocks etc.), with the light block and the
 * generator version stamps removed.
 */
export const LIGHT_BLOCK_RE =
  /\n?\/\* Theme: light[^*]*\*\/\n:root\[data-theme="light"\] \{[^}]*\}\n?/u;

export interface DarkLayer {
  readonly root: Record<string, string>;
  readonly rest: string;
}

export function darkLayer(css: string): DarkLayer {
  const text = css
    .replace(LIGHT_BLOCK_RE, "\n")
    .replace(/tokens\.toml \(v\d+\.\d+\.\d+\)/gu, "tokens.toml (v<version>)");
  const start = text.search(/^:root\s*\{/mu);
  const end = text.indexOf("\n}", start) + 2;
  const root: Record<string, string> = {};
  for (const m of text
    .slice(start, end)
    .matchAll(/^\s*(--[\w-]+)\s*:\s*([^;]+);/gmu)) {
    root[m[1]!] = m[2]!.trim();
  }
  return { root, rest: (text.slice(0, start) + text.slice(end)).trimEnd() };
}
