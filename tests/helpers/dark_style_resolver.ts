/**
 * @file tests/helpers/dark_style_resolver.ts
 * @description Resolves dashboard style bags to concrete dark-theme colours so a
 * refactor can be proven value-identical: every `var(--sd-*)` is substituted from the
 * default (dark) `:root` of tokens.generated.css, `color-mix(in srgb, C p%, transparent)`
 * becomes `rgba(r, g, b, p/100)`, and every colour is normalised to `rgba(r, g, b, a)`.
 */

type StyleValue = string | number | undefined;
type StyleBag = Record<string, StyleValue>;

/** Custom properties of the first (default, dark) `:root { ... }` block. */
export function darkRootTokens(css: string): Map<string, string> {
  const start = css.search(/^:root\s*\{/mu);
  if (start < 0) throw new Error("no :root block");
  const body = css.slice(start, css.indexOf("\n}", start));
  const map = new Map<string, string>();
  for (const m of body.matchAll(/^\s*(--[\w-]+)\s*:\s*([^;]+);/gmu)) {
    map.set(m[1]!, m[2]!.trim());
  }
  return map;
}

const hexToRgba = (hex: string): string => {
  const h = hex.slice(1);
  const n = (i: number) => Number.parseInt(h.slice(i, i + 2), 16);
  const a = h.length === 8 ? n(6) / 255 : 1;
  return `rgba(${n(0)}, ${n(2)}, ${n(4)}, ${Number(a.toFixed(4))})`;
};

const normaliseRgba = (
  r: string,
  g: string,
  b: string,
  a: string | undefined,
): string =>
  `rgba(${Number(r)}, ${Number(g)}, ${Number(b)}, ${Number(Number(a ?? 1).toFixed(4))})`;

/** Resolves vars, color-mix-with-transparent and colour spellings in one CSS value. */
export function resolveDarkValue(
  value: string,
  tokens: Map<string, string>,
): string {
  let out = value;
  for (let i = 0; i < 20; i++) {
    const next = out.replace(
      /var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/gu,
      (all, name: string, fallback: string | undefined) =>
        tokens.get(name) ?? fallback ?? `<<unresolved ${name}>>`,
    );
    if (next === out) break;
    out = next;
  }
  out = out.replace(/#[0-9a-fA-F]{8}\b|#[0-9a-fA-F]{6}\b/gu, (h) =>
    hexToRgba(h.toLowerCase()),
  );
  out = out.replace(
    /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)/gu,
    (_, r, g, b, a) => normaliseRgba(r, g, b, a),
  );
  out = out.replace(
    /color-mix\(in srgb,\s*rgba\((\d+), (\d+), (\d+), ([\d.]+)\)\s+([\d.]+)%,\s*transparent\)/gu,
    (_, r, g, b, a, p) =>
      normaliseRgba(r, g, b, String((Number(a) * Number(p)) / 100)),
  );
  return out.replace(/\s+/gu, " ").trim();
}

/** Representative arguments for every style function (covers each branch). */
export const STYLE_FUNCTION_ARGS: Record<
  string,
  readonly (readonly unknown[])[]
> = {
  badge: [[true], [false]],
  tabBtn: [[true], [false]],
  quickJumpPill: [
    [
      {
        border: "var(--sd-surface-border)",
        bg: "var(--sd-surface-card)",
        activeBg: "var(--sd-surface-selected)",
        color: "var(--sd-state-accent)",
      },
      true,
    ],
    [
      {
        border: "var(--sd-surface-border)",
        bg: "var(--sd-surface-card)",
        activeBg: "var(--sd-surface-selected)",
        color: "var(--sd-state-accent)",
      },
      false,
    ],
  ],
  pill: [[true], [false]],
  tr: [[true], [false]],
  tierBadge: [
    ["TIER_1_ELITE"],
    ["TIER_2_STEAM"],
    ["TIER_3_DISCIPLINED"],
    ["RECREATIONAL"],
    ["UNKNOWN"],
  ],
  corrBadge: [["CRITICAL"], ["HIGH"], ["MODERATE"], ["LOW"]],
  actionBadge: [["ALERT_OPERATOR"], ["MONITOR"], ["NONE"]],
  progressBarFill: [[42, "var(--sd-state-ok)"]],
  toggleBtn: [[true], [false]],
  telemetryPill: [
    ["var(--sd-state-ok)"],
    [
      "var(--sd-state-warn)",
      "var(--sd-surface-border)",
      "var(--sd-surface-card)",
    ],
  ],
  terminalDot: [["var(--sd-state-danger)"]],
  terminalPaletteRow: [[true], [false]],
  filterPill: [[true], [false]],
  wagerBadge: [
    ["SHARP"],
    ["WHALE"],
    ["RETAIL"],
    ["UNKNOWN"],
    [
      "X",
      {
        X: {
          fg: "var(--sd-state-ok)",
          bg: "var(--sd-surface-card)",
          border: "var(--sd-surface-border)",
        },
      },
    ],
  ],
  wagerRow: [[true], [false]],
};

/** Resolves every static entry and every function variant of a `styles` object. */
export function resolveDarkStyles(
  styles: Record<string, unknown>,
  tokens: Map<string, string>,
): Record<string, Record<string, StyleValue>> {
  const out: Record<string, Record<string, StyleValue>> = {};
  const resolveBag = (bag: StyleBag) =>
    Object.fromEntries(
      Object.entries(bag)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [
          k,
          typeof v === "string" ? resolveDarkValue(v, tokens) : v,
        ]),
    );
  for (const [key, value] of Object.entries(styles).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (typeof value === "function") {
      const argSets = STYLE_FUNCTION_ARGS[key];
      if (argSets === undefined)
        throw new Error(`no STYLE_FUNCTION_ARGS for styles.${key}`);
      argSets.forEach((args, i) => {
        out[`${key}#${i}`] = resolveBag(
          (value as (...a: unknown[]) => StyleBag)(...args),
        );
      });
    } else {
      out[key] = resolveBag(value as StyleBag);
    }
  }
  return out;
}
