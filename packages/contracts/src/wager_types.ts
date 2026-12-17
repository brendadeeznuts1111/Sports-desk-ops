/**
 * Canonical Fantasy402 wire `WagerType` code table (single source of truth).
 *
 * Mirrors the pinned Fantasy402 vendor `app/util/util.js` `getTypeInfo` switch:
 * - `WAGER_TYPE_UNAMBIGUOUS_LABELS`: 8 context-free wire codes (`A, C, E, L, M, P, S, T`)
 * - `WAGER_TYPE_CONTEXTUAL_LABELS`: 2 contextual wire codes (`G, I`, resolved from `birdCage`/`ARLink`)
 * - `WAGER_TYPE_LABELS`: full 10-code union used by bet-ticker & display projections
 *
 * @file packages/contracts/src/wager_types.ts
 */

export const WAGER_TYPE_UNAMBIGUOUS_LABELS = Object.freeze({
  A: "Manual Play",
  C: "Future/Props",
  E: "Team Total",
  L: "Total",
  M: "Moneyline",
  P: "Parlay",
  S: "Spread",
  T: "Teaser",
} as const satisfies Record<string, string>);

export const WAGER_TYPE_CONTEXTUAL_LABELS = Object.freeze({
  G: "Live/Racebook",
  I: "If-Bet",
} as const satisfies Record<string, string>);

export const WAGER_TYPE_LABELS = Object.freeze({
  ...WAGER_TYPE_UNAMBIGUOUS_LABELS,
  ...WAGER_TYPE_CONTEXTUAL_LABELS,
} as const satisfies Record<string, string>);

export type UnambiguousWagerTypeCode =
  keyof typeof WAGER_TYPE_UNAMBIGUOUS_LABELS;
export type ContextualWagerTypeCode = keyof typeof WAGER_TYPE_CONTEXTUAL_LABELS;
export type WagerTypeCode = keyof typeof WAGER_TYPE_LABELS;

export const KNOWN_WAGER_TYPE_CODES: ReadonlySet<string> =
  new Set<WagerTypeCode>(Object.keys(WAGER_TYPE_LABELS) as WagerTypeCode[]);

export function labelForWagerType(
  codeRaw: string,
  options: {
    readonly strictUnambiguous?: boolean | undefined;
    readonly fallback?: string | undefined;
  } = {},
): string {
  const upper = codeRaw.trim().toUpperCase();
  if (upper === "") return options.fallback ?? "Unknown";
  const table: Readonly<Record<string, string>> =
    options.strictUnambiguous === true
      ? WAGER_TYPE_UNAMBIGUOUS_LABELS
      : WAGER_TYPE_LABELS;
  return table[upper] ?? options.fallback ?? upper;
}

export interface WagerTypeCodeMeta {
  /** Raw wire code as sent (`S`, `M`, …), preserved for unknown codes. */
  readonly code: string;
  /** Canonical `getTypeInfo` codename (`Spread`, `Moneyline`, …). */
  readonly codename: string;
  /**
   * Legacy/report alias for the same wire code (`Straight` for `S`, `Casino`
   * for `C`, `Manual Action` for `A`, `Live` for `G`); equal to the codename
   * where no distinct alias is documented.
   */
  readonly alias: string;
  /** Leg-level shortcode (`spread`, `money`, `team-total`, …). */
  readonly shortcode: string;
}

const WAGER_TYPE_ALIASES: Readonly<Record<WagerTypeCode, string>> =
  Object.freeze({
    A: "Manual Action",
    C: "Casino",
    E: "Team Total",
    G: "Live",
    I: "If Bet",
    L: "Total",
    M: "Moneyline",
    P: "Parlay",
    S: "Straight",
    T: "Teaser",
  });

const WAGER_TYPE_SHORTCODES: Readonly<Record<WagerTypeCode, string>> =
  Object.freeze({
    A: "manual-play",
    C: "future-props",
    E: "team-total",
    G: "live",
    I: "if-bet",
    L: "total",
    M: "money",
    P: "parlay",
    S: "spread",
    T: "teaser",
  });

export const WAGER_TYPE_CODE_META: Readonly<
  Record<WagerTypeCode, WagerTypeCodeMeta>
> = Object.freeze(
  Object.fromEntries(
    Object.entries(WAGER_TYPE_LABELS).map(([code, codename]) => {
      const known = code as WagerTypeCode;
      return [
        known,
        {
          code: known,
          codename,
          alias: WAGER_TYPE_ALIASES[known],
          shortcode: WAGER_TYPE_SHORTCODES[known],
        },
      ];
    }),
  ) as Record<WagerTypeCode, WagerTypeCodeMeta>,
);

/** Resolve display metadata for a wire wager-type code without guessing unknowns. */
export function wagerTypeCodeMeta(
  codeRaw: string,
): WagerTypeCodeMeta & { readonly known: boolean } {
  const upper = codeRaw.trim().toUpperCase();
  const known =
    upper !== "" && upper in WAGER_TYPE_CODE_META
      ? WAGER_TYPE_CODE_META[upper as WagerTypeCode]
      : undefined;
  if (known !== undefined) return { ...known, known: true };
  return {
    code: upper,
    codename: labelForWagerType(upper),
    alias: "—",
    shortcode: upper === "" ? "—" : upper.toLowerCase(),
    known: false,
  };
}
