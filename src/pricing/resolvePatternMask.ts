/**
 * Zero-allocation PMF-driven pattern mask resolver, total-regime classifier, crossed-margin
 * push-density lookup, and 0.5-point buy ceiling calculator across all 7 football periods
 * (`Q1..FG`), 2 leagues (`NFL`, `CFB`), and 3 market kinds (`SPREAD`, `TOTAL`, `TEAM_TOTAL`).
 *
 * @file Src/pricing/resolvePatternMask.ts
 */

import {
  FLAT_MARGIN_PMF_BPS,
  LEAGUE_STRIDE,
  MARGIN_STRIDE,
} from "../generated/periodPmfTables.ts";

export const League = {
  NFL: 0,
  CFB: 1,
} as const;
export type League = (typeof League)[keyof typeof League];

export const Period = {
  Q1: 0,
  Q2: 1,
  Q3: 2,
  Q4: 3,
  H1: 4,
  H2: 5,
  FG: 6,
} as const;
export type Period = (typeof Period)[keyof typeof Period];

export const MarketKind = {
  SPREAD: 0,
  TOTAL: 1,
  TEAM_TOTAL: 2,
} as const;
export type MarketKind = (typeof MarketKind)[keyof typeof MarketKind];

export const TotalRegime = {
  LOW: 0,
  MID: 1,
  HIGH: 2,
} as const;
export type TotalRegime = (typeof TotalRegime)[keyof typeof TotalRegime];

export const TotalSideBit = {
  NONE: 0,
  OVER: 1 << 0,
  UNDER: 1 << 1,
} as const;
export type TotalSideBit = (typeof TotalSideBit)[keyof typeof TotalSideBit];

export const SharpMoveBit = {
  NONE: 0,
  SHARP_WITH: 1 << 0,
  SHARP_AGAINST: 1 << 1,
} as const;
export type SharpMoveBit = (typeof SharpMoveBit)[keyof typeof SharpMoveBit];

export const PatternBit = {
  NONE: 0,
  VOL_BOT5_FADE: 1 << 0,
  VOL_TOP1_ANCHOR: 1 << 1,
  VOL_TOP5_ALL: 1 << 2,
  BIAS_MOD_DOG_SPIKE: 1 << 3,
  BIAS_MID_FAV_TRAP: 1 << 4,
  TEAM_TOP5_DET: 1 << 5,
  TEAM_TOP5_BUF: 1 << 6,
  TEAM_TOP5_MIN: 1 << 7,
  TEAM_TOP5_PHI: 1 << 8,
  TEAM_TOP5_KC: 1 << 9,
} as const;
export type PatternBit = (typeof PatternBit)[keyof typeof PatternBit];

export const DecisionCode = {
  PASS: 0,
  BACK_FULL: 1,
  BACK_HALF: 2,
  FADE_FULL: 3,
  FADE_HALF: 4,
  TEASER_WONG: 5,
} as const;
export type DecisionCode = (typeof DecisionCode)[keyof typeof DecisionCode];

const TEAM_ALPHA_MASK = PatternBit.TEAM_TOP5_DET | PatternBit.TEAM_TOP5_PHI;
const TEAM_TRAP_MASK =
  PatternBit.TEAM_TOP5_BUF | PatternBit.TEAM_TOP5_MIN | PatternBit.TEAM_TOP5_KC;

/**
 * Classifies a period total (in integer half-points) into `LOW`, `MID`, or `HIGH` scoring regime
 * scoped by `(league, period, market)`. Falls back to `TotalRegime.MID` when `periodTotalHalfPts <=
 * 0`.
 */
export function classifyTotalRegime(
  league: League,
  period: Period,
  market: MarketKind,
  periodTotalHalfPts: number,
): TotalRegime {
  if (periodTotalHalfPts <= 0) return TotalRegime.MID;

  if (market === MarketKind.TEAM_TOTAL) {
    if (league === League.NFL) {
      switch (period) {
        case Period.Q1:
        case Period.Q3:
          return periodTotalHalfPts <= 8
            ? TotalRegime.LOW
            : periodTotalHalfPts >= 13
              ? TotalRegime.HIGH
              : TotalRegime.MID;
        case Period.Q2:
        case Period.Q4:
          return periodTotalHalfPts <= 10
            ? TotalRegime.LOW
            : periodTotalHalfPts >= 15
              ? TotalRegime.HIGH
              : TotalRegime.MID;
        case Period.H1:
        case Period.H2:
          return periodTotalHalfPts <= 19
            ? TotalRegime.LOW
            : periodTotalHalfPts >= 27
              ? TotalRegime.HIGH
              : TotalRegime.MID;
        case Period.FG:
          return periodTotalHalfPts <= 39
            ? TotalRegime.LOW
            : periodTotalHalfPts >= 55
              ? TotalRegime.HIGH
              : TotalRegime.MID;
      }
    } else {
      switch (period) {
        case Period.Q1:
        case Period.Q3:
          return periodTotalHalfPts <= 10
            ? TotalRegime.LOW
            : periodTotalHalfPts >= 16
              ? TotalRegime.HIGH
              : TotalRegime.MID;
        case Period.Q2:
        case Period.Q4:
          return periodTotalHalfPts <= 12
            ? TotalRegime.LOW
            : periodTotalHalfPts >= 19
              ? TotalRegime.HIGH
              : TotalRegime.MID;
        case Period.H1:
        case Period.H2:
          return periodTotalHalfPts <= 22
            ? TotalRegime.LOW
            : periodTotalHalfPts >= 33
              ? TotalRegime.HIGH
              : TotalRegime.MID;
        case Period.FG:
          return periodTotalHalfPts <= 45
            ? TotalRegime.LOW
            : periodTotalHalfPts >= 67
              ? TotalRegime.HIGH
              : TotalRegime.MID;
      }
    }
  }

  // SPREAD & combined game TOTAL thresholds
  if (league === League.NFL) {
    switch (period) {
      case Period.Q1:
        return periodTotalHalfPts <= 18
          ? TotalRegime.LOW
          : periodTotalHalfPts >= 23
            ? TotalRegime.HIGH
            : TotalRegime.MID;
      case Period.Q2:
      case Period.Q4:
        return periodTotalHalfPts <= 21
          ? TotalRegime.LOW
          : periodTotalHalfPts >= 27
            ? TotalRegime.HIGH
            : TotalRegime.MID;
      case Period.Q3:
        return periodTotalHalfPts <= 18
          ? TotalRegime.LOW
          : periodTotalHalfPts >= 24
            ? TotalRegime.HIGH
            : TotalRegime.MID;
      case Period.H1:
        return periodTotalHalfPts <= 40
          ? TotalRegime.LOW
          : periodTotalHalfPts >= 50
            ? TotalRegime.HIGH
            : TotalRegime.MID;
      case Period.H2:
        return periodTotalHalfPts <= 40
          ? TotalRegime.LOW
          : periodTotalHalfPts >= 51
            ? TotalRegime.HIGH
            : TotalRegime.MID;
      case Period.FG:
        return periodTotalHalfPts <= 82
          ? TotalRegime.LOW
          : periodTotalHalfPts >= 101
            ? TotalRegime.HIGH
            : TotalRegime.MID;
    }
  }

  // League.CFB SPREAD & combined game TOTAL thresholds
  switch (period) {
    case Period.Q1:
      return periodTotalHalfPts <= 21
        ? TotalRegime.LOW
        : periodTotalHalfPts >= 28
          ? TotalRegime.HIGH
          : TotalRegime.MID;
    case Period.Q2:
      return periodTotalHalfPts <= 25
        ? TotalRegime.LOW
        : periodTotalHalfPts >= 33
          ? TotalRegime.HIGH
          : TotalRegime.MID;
    case Period.Q3:
      return periodTotalHalfPts <= 22
        ? TotalRegime.LOW
        : periodTotalHalfPts >= 29
          ? TotalRegime.HIGH
          : TotalRegime.MID;
    case Period.Q4:
      return periodTotalHalfPts <= 24
        ? TotalRegime.LOW
        : periodTotalHalfPts >= 32
          ? TotalRegime.HIGH
          : TotalRegime.MID;
    case Period.H1:
    case Period.H2:
      return periodTotalHalfPts <= 46
        ? TotalRegime.LOW
        : periodTotalHalfPts >= 61
          ? TotalRegime.HIGH
          : TotalRegime.MID;
    case Period.FG:
      return periodTotalHalfPts <= 93
        ? TotalRegime.LOW
        : periodTotalHalfPts >= 124
          ? TotalRegime.HIGH
          : TotalRegime.MID;
  }
}

function lookupIntegerMassBps(
  baseOffset: number,
  market: MarketKind,
  integerPts: number,
): number {
  const absMargin = integerPts < 0 ? -integerPts : integerPts;
  const idx = absMargin < MARGIN_STRIDE ? absMargin : MARGIN_STRIDE - 1;
  const rawBps = FLAT_MARGIN_PMF_BPS[baseOffset + idx]!;

  if (market === MarketKind.SPREAD) {
    return rawBps;
  }

  // Single-team totals cluster more tightly on football scoring increments (0, 3, 6, 7, 10, 14, 17, 20, 21, 24, 27, 28)
  // than combined two-team game totals on identical integer crossings.
  if (market === MarketKind.TEAM_TOTAL) {
    return Math.round((rawBps * 95) / 100);
  }

  // Combined game TOTAL
  const scaled = Math.round((rawBps * 62) / 100);
  if (
    absMargin === 37 ||
    absMargin === 40 ||
    absMargin === 41 ||
    absMargin === 43 ||
    absMargin === 44 ||
    absMargin === 47 ||
    absMargin === 51
  ) {
    return Math.max(scaled, 380);
  }
  return scaled;
}

/**
 * Computes the cumulative PMF push-density mass (in basis points, `0..10_000+`) across all integer
 * points touched or crossed between `openHalfPts` and `closeHalfPts`.
 */
export function computeCrossedMarginBps(
  league: League,
  period: Period,
  market: MarketKind,
  regime: TotalRegime,
  openHalfPts: number,
  closeHalfPts: number,
): number {
  if (openHalfPts === closeHalfPts) return 0;

  const baseOffset =
    league * LEAGUE_STRIDE + (period * 3 + regime) * MARGIN_STRIDE;
  const lo = openHalfPts < closeHalfPts ? openHalfPts : closeHalfPts;
  const hi = openHalfPts < closeHalfPts ? closeHalfPts : openHalfPts;

  // Start at the smallest even integer >= lo (even half-points are exact integer lines)
  const firstEven = (lo & 1) === 0 ? lo : lo + 1;
  let totalBps = 0;

  for (let h = firstEven; h <= hi; h += 2) {
    const integerPts = h >> 1;
    const massBps = lookupIntegerMassBps(baseOffset, market, integerPts);
    // Interior integer crossing flips loss -> win (2 half-point steps); touching an endpoint is 1 step
    if (h > lo && h < hi) {
      totalBps += massBps * 2;
    } else {
      totalBps += massBps;
    }
  }

  return totalBps;
}

/**
 * Pure integer 0.5-point buying ceiling (in cents of vig) derived directly from the empirical
 * `(League x Period x TotalRegime)` PMF table. Returns `0` for non-0.5-pt moves.
 */
export function maxPointBuyCents(
  league: League,
  period: Period,
  market: MarketKind,
  currentHalfPts: number,
  targetHalfPts: number,
  periodTotalHalfPts: number,
): number {
  const diff = targetHalfPts - currentHalfPts;
  if (diff !== 1 && diff !== -1) return 0;

  const regime = classifyTotalRegime(
    league,
    period,
    market,
    periodTotalHalfPts,
  );
  const crossedBps = computeCrossedMarginBps(
    league,
    period,
    market,
    regime,
    currentHalfPts,
    targetHalfPts,
  );
  if (crossedBps <= 0) return 0;

  // Convert empirical push-density bps at -110 baseline into maximum +EV vig cents
  // (~1.25c per 100 bps of push probability, scaled slightly down in HIGH scoring shootouts)
  const regimeNumerator = regime === TotalRegime.HIGH ? 110 : 125;
  return Math.floor((crossedBps * regimeNumerator) / 10_000);
}

/**
 * Resolves the trading action (`DecisionCode`) from market coordinates, public/sharp pattern
 * bitmasks, line movement, CLV, and PMF-driven key-number crossing thresholds.
 */
export function resolvePatternMask(
  league: League,
  period: Period,
  market: MarketKind,
  totalSide: TotalSideBit,
  patternMask: number,
  openHalfPts: number,
  closeHalfPts: number,
  periodTotalHalfPts: number,
  clvCents: number,
  sharpMove: SharpMoveBit,
): DecisionCode {
  const regime = classifyTotalRegime(
    league,
    period,
    market,
    periodTotalHalfPts,
  );
  const crossedBps = computeCrossedMarginBps(
    league,
    period,
    market,
    regime,
    openHalfPts,
    closeHalfPts,
  );

  const hasSharpWith = (sharpMove & SharpMoveBit.SHARP_WITH) !== 0;
  const hasSharpAgainst = (sharpMove & SharpMoveBit.SHARP_AGAINST) !== 0;
  const isAlphaTeam = (patternMask & TEAM_ALPHA_MASK) !== 0;
  const isTrapTeam = (patternMask & TEAM_TRAP_MASK) !== 0;

  // PMF-driven CLV credit: crossing high-density key numbers lowers required CLV (e.g. Key 3 -> 12c - 5c = 7c)
  const pmfClvCredit = Math.min(5, Math.floor(crossedBps / 300));
  const sharpClvThreshold = 12 - pmfClvCredit;
  const sharpConfirmed = hasSharpWith && clvCents >= sharpClvThreshold;

  // TOTAL & TEAM_TOTAL routing
  if (market === MarketKind.TOTAL || market === MarketKind.TEAM_TOTAL) {
    const isOver = (totalSide & TotalSideBit.OVER) !== 0;
    const isUnder = (totalSide & TotalSideBit.UNDER) !== 0;

    if (isOver) {
      if (
        (patternMask & PatternBit.VOL_TOP5_ALL) !== 0 &&
        !isAlphaTeam &&
        !hasSharpWith
      ) {
        return DecisionCode.FADE_FULL;
      }
      if (hasSharpAgainst) return DecisionCode.PASS;
      if (sharpConfirmed && regime !== TotalRegime.LOW) {
        return regime === TotalRegime.HIGH && clvCents >= sharpClvThreshold + 2
          ? DecisionCode.BACK_FULL
          : DecisionCode.BACK_HALF;
      }
      return DecisionCode.PASS;
    }

    if (isUnder) {
      if (hasSharpAgainst) return DecisionCode.PASS;
      if (hasSharpWith) {
        const underThreshold = Math.max(
          5,
          sharpClvThreshold - (regime === TotalRegime.LOW ? 2 : 0),
        );
        if (
          clvCents >= underThreshold &&
          (regime === TotalRegime.LOW || crossedBps >= 900)
        ) {
          return DecisionCode.BACK_FULL;
        }
        if (clvCents > 0) return DecisionCode.BACK_HALF;
      }
      return DecisionCode.PASS;
    }

    return DecisionCode.PASS;
  }

  // SPREAD Precedence Hierarchy

  // Tier 1: Bottom-5 contrarian volume fade
  if ((patternMask & PatternBit.VOL_BOT5_FADE) !== 0) {
    return hasSharpAgainst ? DecisionCode.PASS : DecisionCode.BACK_FULL;
  }

  // Tier 2: Moderate dog spike
  if ((patternMask & PatternBit.BIAS_MOD_DOG_SPIKE) !== 0) {
    return hasSharpAgainst ? DecisionCode.BACK_HALF : DecisionCode.BACK_FULL;
  }

  // Tier 3: Rank #1 Anchor + Mid-Fav Trap collision
  if (
    (patternMask & PatternBit.VOL_TOP1_ANCHOR) !== 0 &&
    (patternMask & PatternBit.BIAS_MID_FAV_TRAP) !== 0
  ) {
    // 3A: Alpha team
    if (isAlphaTeam) {
      return hasSharpAgainst ? DecisionCode.BACK_HALF : DecisionCode.BACK_FULL;
    }
    // 3B: Trap team — requires PMF-adjusted sharp rescue
    if (isTrapTeam) {
      return sharpConfirmed ? DecisionCode.BACK_HALF : DecisionCode.PASS;
    }
    // 3C: Neutral team — sharp key crossing upgrades BACK_HALF -> BACK_FULL
    if (sharpConfirmed) return DecisionCode.BACK_FULL;
    return hasSharpAgainst ? DecisionCode.PASS : DecisionCode.BACK_HALF;
  }

  // Tier 4: Ranks #2-#5 Mid-Fav Trap
  if (
    (patternMask & PatternBit.VOL_TOP5_ALL) !== 0 &&
    (patternMask & PatternBit.BIAS_MID_FAV_TRAP) !== 0
  ) {
    if (sharpConfirmed || isAlphaTeam) return DecisionCode.PASS;
    return DecisionCode.FADE_FULL;
  }

  // Tier 5: Wong 6-pt teaser eligibility (strictly Full Game spreads, LOW/MID totals only)
  if (period === Period.FG && !hasSharpAgainst && regime !== TotalRegime.HIGH) {
    if (league === League.NFL) {
      const isNflWongSpread =
        (closeHalfPts >= -17 && closeHalfPts <= -15) ||
        (closeHalfPts >= 3 && closeHalfPts <= 5);
      if (
        isNflWongSpread &&
        (periodTotalHalfPts === 0 || periodTotalHalfPts <= 88)
      ) {
        return DecisionCode.TEASER_WONG;
      }
    } else {
      const isCfbWongSpread =
        (closeHalfPts >= -16 && closeHalfPts <= -15) ||
        (closeHalfPts >= 4 && closeHalfPts <= 5);
      if (
        isCfbWongSpread &&
        periodTotalHalfPts > 0 &&
        periodTotalHalfPts <= 82
      ) {
        return DecisionCode.TEASER_WONG;
      }
    }
  }

  // Residual standalone signals
  if ((patternMask & PatternBit.VOL_TOP1_ANCHOR) !== 0 && !hasSharpAgainst) {
    return DecisionCode.BACK_HALF;
  }
  if (sharpConfirmed && !hasSharpAgainst) {
    return DecisionCode.BACK_HALF;
  }

  return DecisionCode.PASS;
}
