// test/resolvePatternMask.test.ts
import { describe, expect, test } from "bun:test";

import {
  FLAT_MARGIN_PMF_BPS,
  LEAGUE_STRIDE,
  MARGIN_STRIDE,
} from "../src/generated/periodPmfTables.ts";
import {
  classifyTotalRegime,
  computeCrossedMarginBps,
  DecisionCode,
  League,
  MarketKind,
  maxPointBuyCents,
  PatternBit,
  Period,
  resolvePatternMask,
  SharpMoveBit,
  TotalRegime,
  TotalSideBit,
} from "../src/pricing/resolvePatternMask.ts";

const LEAGUE_COUNT = 2;
const PERIOD_COUNT = 7;
const REGIME_COUNT = 3;

describe("FLAT_MARGIN_PMF_BPS Table Invariants (42 Slices x 36 Margins)", () => {
  test("exact array length is 1,512 elements (3,024 bytes)", () => {
    expect(FLAT_MARGIN_PMF_BPS.length).toBe(
      LEAGUE_COUNT * PERIOD_COUNT * REGIME_COUNT * MARGIN_STRIDE,
    );
    expect(FLAT_MARGIN_PMF_BPS.byteLength).toBe(3024);
  });

  test("every (League x Period x TotalRegime) slice sums strictly to 10,000 bps", () => {
    for (let league = 0; league < LEAGUE_COUNT; league++) {
      for (let period = 0; period < PERIOD_COUNT; period++) {
        for (let regime = 0; regime < REGIME_COUNT; regime++) {
          const baseOffset =
            league * LEAGUE_STRIDE + (period * 3 + regime) * MARGIN_STRIDE;
          let sliceSum = 0;
          for (let m = 0; m < MARGIN_STRIDE; m++) {
            sliceSum += FLAT_MARGIN_PMF_BPS[baseOffset + m]!;
          }
          expect(sliceSum).toBe(10_000);
        }
      }
    }
  });

  test("Overtime tie-break censorship suppresses FG margin 0 while preserving Q1/Q3 tie peak", () => {
    const nflQ1MidOffset =
      League.NFL * LEAGUE_STRIDE +
      (Period.Q1 * 3 + TotalRegime.MID) * MARGIN_STRIDE;
    const nflFgMidOffset =
      League.NFL * LEAGUE_STRIDE +
      (Period.FG * 3 + TotalRegime.MID) * MARGIN_STRIDE;
    const cfbFgMidOffset =
      League.CFB * LEAGUE_STRIDE +
      (Period.FG * 3 + TotalRegime.MID) * MARGIN_STRIDE;

    const nflQ1TieBps = FLAT_MARGIN_PMF_BPS[nflQ1MidOffset]!;
    const nflFgTieBps = FLAT_MARGIN_PMF_BPS[nflFgMidOffset]!;
    const cfbFgTieBps = FLAT_MARGIN_PMF_BPS[cfbFgMidOffset]!;

    // NFL 1Q tie density > 2,000 bps (20%), whereas NFL FG tie < 100 bps (<1%) and CFB FG tie === 0
    expect(nflQ1TieBps).toBeGreaterThan(2000);
    expect(nflFgTieBps).toBeLessThan(100);
    expect(cfbFgTieBps).toBe(0);
  });

  test("2Q two-minute warning lifts Key 3 above 1Q, and 4Q two-point conversions elevate 1, 2, 6, 8", () => {
    const q1Offset =
      League.NFL * LEAGUE_STRIDE +
      (Period.Q1 * 3 + TotalRegime.MID) * MARGIN_STRIDE;
    const q2Offset =
      League.NFL * LEAGUE_STRIDE +
      (Period.Q2 * 3 + TotalRegime.MID) * MARGIN_STRIDE;
    const q4Offset =
      League.NFL * LEAGUE_STRIDE +
      (Period.Q4 * 3 + TotalRegime.MID) * MARGIN_STRIDE;

    // Key 3 in Q2 >= Key 3 in Q1; Tie (0) in Q2 < Tie (0) in Q1
    expect(FLAT_MARGIN_PMF_BPS[q2Offset + 3]!).toBeGreaterThanOrEqual(
      FLAT_MARGIN_PMF_BPS[q1Offset + 3]!,
    );
    expect(FLAT_MARGIN_PMF_BPS[q2Offset + 0]!).toBeLessThan(
      FLAT_MARGIN_PMF_BPS[q1Offset + 0]!,
    );

    // 4Q two-point conversion margins (1, 2, 6, 8) exceed Q1 two-point margins
    const q1TwoPtMass =
      FLAT_MARGIN_PMF_BPS[q1Offset + 1]! +
      FLAT_MARGIN_PMF_BPS[q1Offset + 2]! +
      FLAT_MARGIN_PMF_BPS[q1Offset + 6]! +
      FLAT_MARGIN_PMF_BPS[q1Offset + 8]!;
    const q4TwoPtMass =
      FLAT_MARGIN_PMF_BPS[q4Offset + 1]! +
      FLAT_MARGIN_PMF_BPS[q4Offset + 2]! +
      FLAT_MARGIN_PMF_BPS[q4Offset + 6]! +
      FLAT_MARGIN_PMF_BPS[q4Offset + 8]!;

    expect(q4TwoPtMass).toBeGreaterThan(q1TwoPtMass * 1.4);
  });
});

describe("classifyTotalRegime", () => {
  test("classifies LOW, MID, and HIGH regimes accurately across Q1..FG and TEAM_TOTAL", () => {
    // NFL Q1 Spread/Total thresholds: <=18 LOW, >=23 HIGH
    expect(
      classifyTotalRegime(League.NFL, Period.Q1, MarketKind.SPREAD, 17),
    ).toBe(TotalRegime.LOW);
    expect(
      classifyTotalRegime(League.NFL, Period.Q1, MarketKind.SPREAD, 20),
    ).toBe(TotalRegime.MID);
    expect(
      classifyTotalRegime(League.NFL, Period.Q1, MarketKind.SPREAD, 24),
    ).toBe(TotalRegime.HIGH);

    // NFL Q2 thresholds: <=21 LOW, >=27 HIGH
    expect(
      classifyTotalRegime(League.NFL, Period.Q2, MarketKind.SPREAD, 20),
    ).toBe(TotalRegime.LOW);
    expect(
      classifyTotalRegime(League.NFL, Period.Q2, MarketKind.SPREAD, 28),
    ).toBe(TotalRegime.HIGH);

    // NFL FG Team Total thresholds: <=39 LOW (19.5), >=55 HIGH (27.5)
    expect(
      classifyTotalRegime(League.NFL, Period.FG, MarketKind.TEAM_TOTAL, 38),
    ).toBe(TotalRegime.LOW);
    expect(
      classifyTotalRegime(League.NFL, Period.FG, MarketKind.TEAM_TOTAL, 45),
    ).toBe(TotalRegime.MID);
    expect(
      classifyTotalRegime(League.NFL, Period.FG, MarketKind.TEAM_TOTAL, 56),
    ).toBe(TotalRegime.HIGH);

    // Fallback when total unavailable (<= 0)
    expect(
      classifyTotalRegime(League.CFB, Period.FG, MarketKind.SPREAD, 0),
    ).toBe(TotalRegime.MID);
  });
});

describe("computeCrossedMarginBps & maxPointBuyCents", () => {
  test("zero movement or non-0.5pt step returns 0 cents", () => {
    expect(
      computeCrossedMarginBps(
        League.NFL,
        Period.FG,
        MarketKind.SPREAD,
        TotalRegime.MID,
        -6,
        -6,
      ),
    ).toBe(0);
    expect(
      maxPointBuyCents(League.NFL, Period.FG, MarketKind.SPREAD, -5, -7, 90), // 1.0 pt move rejected
    ).toBe(0);
  });

  test("1Q PK (-0.5 -> PK) carries high point-buy ceiling in NFL LOW vs near-zero in FG", () => {
    const q1LowBuy = maxPointBuyCents(
      League.NFL,
      Period.Q1,
      MarketKind.SPREAD,
      -1,
      0,
      17,
    );
    const fgMidBuy = maxPointBuyCents(
      League.NFL,
      Period.FG,
      MarketKind.SPREAD,
      -1,
      0,
      90,
    );

    expect(q1LowBuy).toBeGreaterThanOrEqual(30);
    expect(fgMidBuy).toBeLessThanOrEqual(2);
  });

  test("Key 3 (-2.5 -> -3.0) point-buy ceiling exceeds dead-number (-4.5 -> -5.0) across Q1..FG", () => {
    const periods: Period[] = [
      Period.Q1,
      Period.Q2,
      Period.Q3,
      Period.Q4,
      Period.H1,
      Period.H2,
      Period.FG,
    ];

    for (const period of periods) {
      const key3Cents = maxPointBuyCents(
        League.NFL,
        period,
        MarketKind.SPREAD,
        -5,
        -6,
        0,
      );
      const dead5Cents = maxPointBuyCents(
        League.NFL,
        period,
        MarketKind.SPREAD,
        -9,
        -10,
        0,
      );
      expect(key3Cents).toBeGreaterThan(dead5Cents);
      expect(key3Cents).toBeGreaterThanOrEqual(14);
    }
  });

  test("TEAM_TOTAL scales push density higher than combined game TOTAL on identical integer crossings", () => {
    const ttBps = computeCrossedMarginBps(
      League.NFL,
      Period.Q1,
      MarketKind.TEAM_TOTAL,
      TotalRegime.LOW,
      7, // 3.5 -> 3.0
      6,
    );
    const totalBps = computeCrossedMarginBps(
      League.NFL,
      Period.Q1,
      MarketKind.TOTAL,
      TotalRegime.LOW,
      7, // 3.5 -> 3.0
      6,
    );

    expect(ttBps).toBeGreaterThan(totalBps);
    expect(
      maxPointBuyCents(League.NFL, Period.Q1, MarketKind.TEAM_TOTAL, 7, 6, 7),
    ).toBeGreaterThan(
      maxPointBuyCents(League.NFL, Period.Q1, MarketKind.TOTAL, 7, 6, 17),
    );
  });
});

describe("resolvePatternMask Precedence & PMF-Driven Thresholds", () => {
  test("Tier 1: VOL_BOT5_FADE backs contrarian side unless vetoed by sharp steam against", () => {
    const backFull = resolvePatternMask(
      League.NFL,
      Period.FG,
      MarketKind.SPREAD,
      TotalSideBit.NONE,
      PatternBit.VOL_BOT5_FADE,
      7,
      7,
      90,
      0,
      SharpMoveBit.NONE,
    );
    expect(backFull).toBe(DecisionCode.BACK_FULL);

    const vetoedPass = resolvePatternMask(
      League.NFL,
      Period.FG,
      MarketKind.SPREAD,
      TotalSideBit.NONE,
      PatternBit.VOL_BOT5_FADE,
      7,
      5,
      90,
      -15,
      SharpMoveBit.SHARP_AGAINST,
    );
    expect(vetoedPass).toBe(DecisionCode.PASS);
  });

  test("Tier 2: BIAS_MOD_DOG_SPIKE backs moderate dog full-unit, stepping to half-unit under sharp opposition", () => {
    const cleanDog = resolvePatternMask(
      League.NFL,
      Period.FG,
      MarketKind.SPREAD,
      TotalSideBit.NONE,
      PatternBit.VOL_TOP1_ANCHOR |
        PatternBit.BIAS_MOD_DOG_SPIKE |
        PatternBit.TEAM_TOP5_BUF,
      13,
      13,
      90,
      0,
      SharpMoveBit.NONE,
    );
    expect(cleanDog).toBe(DecisionCode.BACK_FULL);

    const opposedDog = resolvePatternMask(
      League.NFL,
      Period.FG,
      MarketKind.SPREAD,
      TotalSideBit.NONE,
      PatternBit.BIAS_MOD_DOG_SPIKE,
      13,
      11,
      90,
      -14,
      SharpMoveBit.SHARP_AGAINST,
    );
    expect(opposedDog).toBe(DecisionCode.BACK_HALF);
  });

  test("Tier 3: Rank #1 Anchor + Mid-Fav Trap collision sub-partitions by Alpha vs Trap vs Neutral + PMF CLV credit", () => {
    const baseMask = PatternBit.VOL_TOP1_ANCHOR | PatternBit.BIAS_MID_FAV_TRAP;

    // 3A: Alpha team (DET) -> BACK_FULL
    expect(
      resolvePatternMask(
        League.NFL,
        Period.FG,
        MarketKind.SPREAD,
        TotalSideBit.NONE,
        baseMask | PatternBit.TEAM_TOP5_DET,
        -7,
        -7,
        90,
        0,
        SharpMoveBit.NONE,
      ),
    ).toBe(DecisionCode.BACK_FULL);

    // 3B: Trap team (BUF) without sharp rescue -> PASS
    expect(
      resolvePatternMask(
        League.NFL,
        Period.FG,
        MarketKind.SPREAD,
        TotalSideBit.NONE,
        baseMask | PatternBit.TEAM_TOP5_BUF,
        -7,
        -7,
        90,
        0,
        SharpMoveBit.NONE,
      ),
    ).toBe(DecisionCode.PASS);

    // 3B rescued: Trap team (BUF) + sharp steam crossing Key 3 (-2.5 -> -3.0, +8c CLV >= 7c PMF-adjusted threshold) -> BACK_HALF
    expect(
      resolvePatternMask(
        League.NFL,
        Period.FG,
        MarketKind.SPREAD,
        TotalSideBit.NONE,
        baseMask | PatternBit.TEAM_TOP5_BUF,
        -5,
        -6,
        90,
        8,
        SharpMoveBit.SHARP_WITH,
      ),
    ).toBe(DecisionCode.BACK_HALF);

    // 3C: Neutral team crossing Key 3 (-2.5 -> -3.0) with +8c CLV upgrades BACK_HALF -> BACK_FULL
    expect(
      resolvePatternMask(
        League.NFL,
        Period.FG,
        MarketKind.SPREAD,
        TotalSideBit.NONE,
        baseMask,
        -5,
        -6,
        90,
        8,
        SharpMoveBit.SHARP_WITH,
      ),
    ).toBe(DecisionCode.BACK_FULL);
  });

  test("Tier 4: Ranks #2-#5 Mid-Fav Trap fades chalk unless rescued by sharp key-number crossing", () => {
    const rank3TrapMask =
      PatternBit.VOL_TOP5_ALL |
      PatternBit.BIAS_MID_FAV_TRAP |
      PatternBit.TEAM_TOP5_MIN;

    expect(
      resolvePatternMask(
        League.NFL,
        Period.FG,
        MarketKind.SPREAD,
        TotalSideBit.NONE,
        rank3TrapMask,
        -7,
        -7,
        90,
        0,
        SharpMoveBit.NONE,
      ),
    ).toBe(DecisionCode.FADE_FULL);

    // Sharp steam crossing Key 3 (-2.5 -> -3.0) with +8c CLV blocks fading into sharp steam -> PASS
    expect(
      resolvePatternMask(
        League.NFL,
        Period.FG,
        MarketKind.SPREAD,
        TotalSideBit.NONE,
        rank3TrapMask,
        -5,
        -6,
        90,
        8,
        SharpMoveBit.SHARP_WITH,
      ),
    ).toBe(DecisionCode.PASS);
  });

  test("Wong 6-pt teaser routing activates in NFL FG LOW/MID (-7.5..-8.5 or +1.5..+2.5) and disables in HIGH totals & derivatives", () => {
    // NFL FG -7.5 (-15 half-pts) in MID total -> TEASER_WONG
    expect(
      resolvePatternMask(
        League.NFL,
        Period.FG,
        MarketKind.SPREAD,
        TotalSideBit.NONE,
        0,
        -15,
        -15,
        86,
        0,
        SharpMoveBit.NONE,
      ),
    ).toBe(DecisionCode.TEASER_WONG);

    // Same spread in HIGH total (>= 101 half-pts) -> PASS
    expect(
      resolvePatternMask(
        League.NFL,
        Period.FG,
        MarketKind.SPREAD,
        TotalSideBit.NONE,
        0,
        -15,
        -15,
        106,
        0,
        SharpMoveBit.NONE,
      ),
    ).toBe(DecisionCode.PASS);

    // Same spread in H1 derivative -> PASS (Wong teasers restricted to FG)
    expect(
      resolvePatternMask(
        League.NFL,
        Period.H1,
        MarketKind.SPREAD,
        TotalSideBit.NONE,
        0,
        -15,
        -15,
        40,
        0,
        SharpMoveBit.NONE,
      ),
    ).toBe(DecisionCode.PASS);
  });

  test("TEAM_TOTAL & TOTAL routing penalizes unconfirmed public Overs and rewards sharp Unders", () => {
    // Unconfirmed Top-5 non-Alpha FG Team Total Over -> FADE_FULL
    expect(
      resolvePatternMask(
        League.NFL,
        Period.FG,
        MarketKind.TEAM_TOTAL,
        TotalSideBit.OVER,
        PatternBit.VOL_TOP5_ALL,
        41,
        41,
        41,
        0,
        SharpMoveBit.NONE,
      ),
    ).toBe(DecisionCode.FADE_FULL);

    // Sharp-backed Q1 Team Total Under crossing Key 3 (3.5 -> 3.0) in LOW regime -> BACK_FULL
    expect(
      resolvePatternMask(
        League.NFL,
        Period.Q1,
        MarketKind.TEAM_TOTAL,
        TotalSideBit.UNDER,
        0,
        7,
        6,
        7,
        6,
        SharpMoveBit.SHARP_WITH,
      ),
    ).toBe(DecisionCode.BACK_FULL);
  });
});
