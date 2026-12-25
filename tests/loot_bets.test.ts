import { describe, expect, test } from "bun:test";
import {
  LootBets,
  LootBetsConvergenceError,
  LootBetsError,
  LootBetsPrng,
  LootBetsQuadrature,
  LootBetsRootFinder,
  LootBetsValidationError,
} from "../lib/loot_bets.ts";
import {
  LootBetsBenchmark,
  LootBetsBenchmarkError,
} from "../scripts/benchmark_loot_bets.ts";

/**
 * Exact reference vectors generated directly from bremen79/LOOT-Bets
 * (integrals.py, loot_bets.py, zhu_duchi.py, zhu_duchi_randomized.py,
 * confidence_intervals.py).
 */
const REF_SAMPLES = {
  mixedSmall: [0.0, 0.12, 0.35, 0.5, 0.68, 0.81, 0.95, 1.0],
  skewed12: [
    0.02, 0.05, 0.08, 0.11, 0.14, 0.19, 0.22, 0.31, 0.45, 0.52, 0.77, 0.91,
  ],
  binary10_7: [1, 1, 1, 1, 1, 1, 1, 0, 0, 0],
  allZeros8: [0, 0, 0, 0, 0, 0, 0, 0],
  allOnes8: [1, 1, 1, 1, 1, 1, 1, 1],
  interiorStrict: [0.2, 0.3, 0.4, 0.5, 0.6, 0.7],
  unboundedPos: [0.0, 0.4, 1.2, 2.5, 3.8, 5.1, 0.9, 1.7],
} as const;

describe("LootBetsQuadrature (Appendix E O(n) Gauss-Legendre)", () => {
  test("uses 32 symmetric Gauss-Legendre nodes per side strictly inside (0, 1)", () => {
    expect(LootBetsQuadrature.NODES_PER_SIDE).toBe(32);
    expect(LootBetsQuadrature.NODES.length).toBe(32);
    expect(LootBetsQuadrature.WEIGHTS.length).toBe(32);

    let weightSum = 0;
    for (let i = 0; i < 32; i++) {
      const n = LootBetsQuadrature.NODES[i] ?? 0;
      const w = LootBetsQuadrature.WEIGHTS[i] ?? 0;
      expect(n).toBeGreaterThan(-1);
      expect(n).toBeLessThan(1);
      expect(w).toBeGreaterThan(0);
      weightSum += w;
    }
    expect(weightSum).toBeCloseTo(2.0, 14);

    // Every mapped node for an interior mode must lie strictly in (0, 1)
    const d = new Float64Array(
      REF_SAMPLES.mixedSmall.map((v) => (v - 0.3) / 0.3),
    );
    const res = LootBetsQuadrature.looIntegrals(d);
    expect(res.nodeCount).toBe(64);
    for (const u of res.nodes) {
      expect(u).toBeGreaterThan(0);
      expect(u).toBeLessThan(1);
    }
  });

  test("matches bremen79/LOOT-Bets on large n = 2000 without overflow or underflow", () => {
    const largeX: number[] = [];
    for (let i = 1; i <= 2000; i++) {
      largeX.push((i * 0.6180339887498949) % 1.0);
    }

    const lootEv = LootBets.lootEvaluation({
      sample: largeX,
      mean: 0.47,
      alpha: 0.05,
    });
    expect(lootEv.rejectionProbability).toBeCloseTo(1.0, 12);

    const lootCi = LootBets.confidenceInterval({
      sample: largeX,
      delta: 0.05,
      method: "loot",
      u: 0.42,
    });
    expect(lootCi.lower).toBeCloseTo(0.48737889677911667, 7);
    expect(lootCi.upper).toBeCloseTo(0.5126862217650583, 7);

    const zdP = LootBets.zdPValue({ sample: largeX, mean: 0.47 });
    expect(zdP.pValue).toBeCloseTo(1.9815111614927573e-6, 11);

    const zdCi = LootBets.confidenceInterval({
      sample: largeX,
      delta: 0.05,
      method: "zd",
    });
    expect(zdCi.lower).toBeCloseTo(0.4871085101790008, 7);
    expect(zdCi.upper).toBeCloseTo(0.5129032184256498, 7);

    const zdRandCi = LootBets.confidenceInterval({
      sample: largeX,
      delta: 0.05,
      method: "zd-rand",
      u: 0.42,
    });
    expect(zdRandCi.lower).toBeCloseTo(0.4873788967791166, 7);
    expect(zdRandCi.upper).toBeCloseTo(0.5126862217650583, 7);
  });
});

describe("Accuracy verification against bremen79/LOOT-Bets reference", () => {
  test("matches loot_rejection_probability across mixed, skewed, binary, interior, and degenerate samples", () => {
    expect(
      LootBets.lootEvaluation({
        sample: REF_SAMPLES.mixedSmall,
        mean: 0.3,
        alpha: 0.05,
      }).rejectionProbability,
    ).toBeCloseTo(0.8748090183734103, 12);

    expect(
      LootBets.lootEvaluation({
        sample: REF_SAMPLES.skewed12,
        mean: 0.3,
        alpha: 0.05,
      }).rejectionProbability,
    ).toBeCloseTo(0.000246270054242459, 12);

    expect(
      LootBets.lootEvaluation({
        sample: REF_SAMPLES.skewed12,
        mean: 0.5,
        alpha: 0.05,
      }).rejectionProbability,
    ).toBeCloseTo(5.360763039141681e-7, 12);

    expect(
      LootBets.lootEvaluation({
        sample: REF_SAMPLES.interiorStrict,
        mean: 0.3,
        alpha: 0.05,
      }).rejectionProbability,
    ).toBeCloseTo(0.3540182037613664, 12);

    expect(
      LootBets.lootEvaluation({
        sample: REF_SAMPLES.interiorStrict,
        mean: 0.5,
        alpha: 0.05,
      }).rejectionProbability,
    ).toBeCloseTo(0.01612800000000001, 12);

    expect(
      LootBets.lootEvaluation({
        sample: REF_SAMPLES.allZeros8,
        mean: 0.3,
        alpha: 0.05,
      }).rejectionProbability,
    ).toBe(0);

    expect(
      LootBets.lootEvaluation({
        sample: REF_SAMPLES.allOnes8,
        mean: 0.3,
        alpha: 0.05,
      }).rejectionProbability,
    ).toBe(1);
  });

  test("matches binary closed-form eq. (24) across multiple (n, k, mean, alpha)", () => {
    const cases = [
      { n: 10, k: 7, mean: 0.35, alpha: 0.05 },
      { n: 10, k: 6, mean: 0.3, alpha: 0.05 },
      { n: 10, k: 5, mean: 0.3, alpha: 0.05 },
      { n: 25, k: 17, mean: 0.5, alpha: 0.05 },
      { n: 25, k: 16, mean: 0.5, alpha: 0.05 },
      { n: 40, k: 27, mean: 0.55, alpha: 0.025 },
      { n: 12, k: 0, mean: 0.2, alpha: 0.1 },
      { n: 12, k: 12, mean: 0.8, alpha: 0.05 },
    ] as const;

    for (const c of cases) {
      const sample = [
        ...Array.from({ length: c.k }, () => 1),
        ...Array.from({ length: c.n - c.k }, () => 0),
      ];
      const quadProb = LootBets.lootEvaluation({
        sample,
        mean: c.mean,
        alpha: c.alpha,
      }).rejectionProbability;
      const closedForm = LootBets.binaryClosedFormRejectionProbability(c);
      expect(Math.abs(quadProb - closedForm)).toBeLessThan(1e-11);
    }
  });

  test("matches two-sided confidence intervals for loot, zd (T_bin+), and zd-rand", () => {
    const checks = [
      {
        sample: REF_SAMPLES.mixedSmall,
        loot: [0.3032822448970466, 0.7902987818330266],
        zd: [0.25242088990378864, 0.8165356568837701],
        zdRand: [0.3032822448970466, 0.7902987818330266],
      },
      {
        sample: REF_SAMPLES.skewed12,
        loot: [0.18561954132842476, 0.5248858310168071],
        zd: [0.1591997291870188, 0.5484735654384454],
        zdRand: [0.1855986193321274, 0.5248858337949125],
      },
      {
        sample: REF_SAMPLES.binary10_7,
        loot: [0.39231299395103847, 0.9227107179028917],
        zd: [0.3475471433714942, 0.9332603711467837],
        zdRand: [0.39231299395103847, 0.9227107179028917],
      },
      {
        sample: REF_SAMPLES.allZeros8,
        loot: [0.0, 0.3319254429441896],
        zd: [0.0, 0.36941664755281944],
        zdRand: [0.0, 0.3319254429441896],
      },
      {
        sample: REF_SAMPLES.allOnes8,
        loot: [0.7140313588876752, 1.0],
        zd: [0.6305833524471806, 1.0],
        zdRand: [0.7140313588876752, 1.0],
      },
      {
        sample: REF_SAMPLES.interiorStrict,
        loot: [0.26484670284771433, 0.6957000684184553],
        zd: [0.21248310641730386, 0.7321909103709622],
        zdRand: [0.26458566916711135, 0.6956143213657233],
      },
    ] as const;

    for (const c of checks) {
      const lootCi = LootBets.confidenceInterval({
        sample: c.sample,
        delta: 0.05,
        method: "loot",
        u: 0.37,
      });
      expect(lootCi.lower).toBeCloseTo(c.loot[0], 6);
      expect(lootCi.upper).toBeCloseTo(c.loot[1], 6);

      const zdCi = LootBets.confidenceInterval({
        sample: c.sample,
        delta: 0.05,
        method: "zd",
      });
      expect(zdCi.lower).toBeCloseTo(c.zd[0], 6);
      expect(zdCi.upper).toBeCloseTo(c.zd[1], 6);
      expect(zdCi.seed).toBeNull();
      expect(zdCi.u).toBeNull();

      const zdRandCi = LootBets.confidenceInterval({
        sample: c.sample,
        delta: 0.05,
        method: "zd-rand",
        u: 0.37,
      });
      expect(zdRandCi.lower).toBeCloseTo(c.zdRand[0], 6);
      expect(zdRandCi.upper).toBeCloseTo(c.zdRand[1], 6);
    }
  });

  test("matches Section 6 ZD-rand and T_bin+ (eq. 18) on unbounded nonnegative observations", () => {
    const zdP = LootBets.zdPValue({
      sample: REF_SAMPLES.unboundedPos,
      mean: 0.3,
    });
    expect(zdP.pValue).toBeCloseTo(8.245670273554441e-5, 11);

    const zdRandP = LootBets.zdRandEvaluation({
      sample: REF_SAMPLES.unboundedPos,
      mean: 0.3,
      alpha: 0.05,
    });
    expect(zdRandP.rejectionProbability).toBeCloseTo(0.9999999999999999, 12);

    const zdLb = LootBets.lowerBound({
      sample: REF_SAMPLES.unboundedPos,
      alpha: 0.05,
      method: "zd",
    });
    expect(zdLb.bound).toBeCloseTo(0.8880003119073012, 6);

    const zdRandLb = LootBets.lowerBound({
      sample: REF_SAMPLES.unboundedPos,
      alpha: 0.05,
      method: "zd-rand",
      u: 0.37,
    });
    expect(zdRandLb.bound).toBeCloseTo(1.1298206795495316, 6);

    // When mean >= max(x), ZD-rand uses alpha * prod(x / mean) and T_bin+ is 1
    const aboveMax = LootBets.zdRandEvaluation({
      sample: [2, 3, 4],
      mean: 5,
      alpha: 0.05,
    });
    expect(aboveMax.rejectionProbability).toBeCloseTo(
      0.05 * (2 / 5) * (3 / 5) * (4 / 5),
      14,
    );
    expect(LootBets.zdPValue({ sample: [2, 3, 4], mean: 5 }).pValue).toBe(1.0);
  });
});

describe("Shared seeded mulberry32 U, alpha*Wealth reporting, and T_bin+ vs naive wealth", () => {
  test("reproduces identical two-sided CI with same seed and returns seed, U, and alpha*Wealth", () => {
    const a = LootBets.confidenceInterval({
      sample: REF_SAMPLES.skewed12,
      delta: 0.05,
      method: "loot",
      seed: 12345,
    });
    const b = LootBets.confidenceInterval({
      sample: REF_SAMPLES.skewed12,
      delta: 0.05,
      method: "loot",
      seed: 12345,
    });
    expect(a).toEqual(b);
    expect(a.seed).toBe(12345);
    expect(a.u).not.toBeNull();
    expect(a.u!).toBeGreaterThan(0);
    expect(a.u!).toBeLessThan(1);
    expect(a.alphaWealth.lower).toBeCloseTo(a.u!, 4);
    expect(a.alphaWealth.upper).toBeCloseTo(1 - a.u!, 4);

    // Monotonicity in delta: smaller delta (higher confidence) gives wider interval
    const wider = LootBets.confidenceInterval({
      sample: REF_SAMPLES.skewed12,
      delta: 0.01,
      method: "loot",
      seed: 12345,
    });
    expect(wider.lower).toBeLessThanOrEqual(a.lower);
    expect(wider.upper).toBeGreaterThanOrEqual(a.upper);
    expect(wider.width).toBeGreaterThan(a.width);
  });

  test("genuine T_bin+ (eq. 18) rejects on strictly interior samples where naive Wealth >= 1/alpha never rejects", () => {
    // Paper Section 8 ("Why randomize?"): when every X_i < 1, LOOT-Bets alpha*Wealth < 1
    // for every m in (0, 1), so naive deterministic "reject iff Wealth >= 1/alpha" NEVER rejects.
    const lootEv = LootBets.lootEvaluation({
      sample: REF_SAMPLES.interiorStrict,
      mean: 0.15,
      alpha: 0.05,
    });
    expect(lootEv.alphaWealth).toBeLessThan(1.0);

    // Genuine Zhu & Duchi T_bin+ (eq. 18) DOES reject H0: mean = 0.15 at alpha = 0.05!
    const zdTest = LootBets.zdTest({
      sample: REF_SAMPLES.interiorStrict,
      mean: 0.15,
      alpha: 0.05,
    });
    expect(zdTest.reject).toBe(true);
    expect(zdTest.pValue).toBeLessThanOrEqual(0.05);
  });

  test("mulberry32 always draws U strictly inside (0, 1)", () => {
    for (const seed of [0, 1, 42, -1, 0x7fffffff, 0xffffffff]) {
      const { u } = LootBetsPrng.drawUnitOpen(seed);
      expect(u).toBeGreaterThan(0);
      expect(u).toBeLessThan(1);
    }
  });
});

describe("Named error classes on invalid inputs", () => {
  test("throws LootBetsValidationError on empty, out-of-range, NaN, and invalid probability inputs", () => {
    expect(() =>
      LootBets.lootEvaluation({ sample: [], mean: 0.5, alpha: 0.05 }),
    ).toThrow(LootBetsValidationError);

    expect(() =>
      LootBets.lootEvaluation({ sample: [0.5, 1.2], mean: 0.5, alpha: 0.05 }),
    ).toThrow(LootBetsValidationError);

    expect(() =>
      LootBets.lootEvaluation({ sample: [-0.01, 0.5], mean: 0.5, alpha: 0.05 }),
    ).toThrow(LootBetsValidationError);

    expect(() =>
      LootBets.lootEvaluation({
        sample: [0.5, Number.NaN],
        mean: 0.5,
        alpha: 0.05,
      }),
    ).toThrow(LootBetsValidationError);

    expect(() =>
      LootBets.lootEvaluation({
        sample: [0.5, Number.POSITIVE_INFINITY],
        mean: 0.5,
        alpha: 0.05,
      }),
    ).toThrow(LootBetsValidationError);

    expect(() =>
      LootBets.lootEvaluation({ sample: [0.2, 0.8], mean: 0, alpha: 0.05 }),
    ).toThrow(LootBetsValidationError);

    expect(() =>
      LootBets.lootEvaluation({ sample: [0.2, 0.8], mean: 1, alpha: 0.05 }),
    ).toThrow(LootBetsValidationError);

    expect(() =>
      LootBets.confidenceInterval({ sample: [0.2, 0.8], delta: 0 }),
    ).toThrow(LootBetsValidationError);

    expect(() =>
      LootBets.confidenceInterval({ sample: [0.2, 0.8], delta: 1 }),
    ).toThrow(LootBetsValidationError);

    expect(() =>
      LootBets.confidenceInterval({
        sample: [0.2, 0.8],
        delta: 0.05,
        u: 0,
      }),
    ).toThrow(LootBetsValidationError);

    expect(() => LootBetsPrng.mulberry32(1.5)).toThrow(LootBetsValidationError);
  });

  test("throws LootBetsConvergenceError when brentq bracket does not straddle a root", () => {
    expect(() =>
      LootBetsRootFinder.brentq((x) => x * x + 1, 0, 1, 1e-9),
    ).toThrow(LootBetsConvergenceError);
    expect(new LootBetsConvergenceError("test", "detail")).toBeInstanceOf(
      LootBetsError,
    );
  });
});

describe("Benchmark harness unit tests (mathematical test vectors only — NOT real settled data)", () => {
  test("rejects missing, fixture, mock, and synthetic dataset paths", () => {
    expect(() => LootBetsBenchmark.assertRealDatasetPath("")).toThrow(
      LootBetsBenchmarkError,
    );
    expect(() =>
      LootBetsBenchmark.assertRealDatasetPath("tests/fixtures/wagers.json"),
    ).toThrow(LootBetsBenchmarkError);
    expect(() =>
      LootBetsBenchmark.assertRealDatasetPath("/tmp/synthetic_clv.csv"),
    ).toThrow(LootBetsBenchmarkError);
    expect(() =>
      LootBetsBenchmark.assertRealDatasetPath("/tmp/settled-clv-2026-12.jsonl"),
    ).not.toThrow();
  });

  test("aggregates multiple wagers per game to 1 independent observation per game and compares all 6 methods", () => {
    // Small mathematical unit-test vector (NOT real desk data)
    const agg = LootBetsBenchmark.aggregateByGame([
      { gameId: "g1", value: 0.2 },
      { gameId: "g1", value: 0.4 },
      { gameId: "g2", value: 0.7 },
      { gameId: "g3", value: 0.1 },
      { gameId: "g4", value: 0.9 },
      { gameId: "g5", value: 0.5 },
      { gameId: "g6", value: 0.6 },
    ]);
    expect(agg.rawWagerCount).toBe(7);
    expect(agg.gameCount).toBe(6);
    expect(agg.values[0]).toBeCloseTo(0.3, 12);

    const cmp = LootBetsBenchmark.compareIntervalWidths({
      values: agg.values,
      minBound: 0,
      maxBound: 1,
      delta: 0.05,
      seed: 42,
      bootstraps: 500,
    });
    expect(cmp.rows.length).toBe(6);
    for (const row of cmp.rows) {
      expect(row.lower).toBeGreaterThanOrEqual(0);
      expect(row.upper).toBeLessThanOrEqual(1);
      expect(row.width).toBeGreaterThan(0);
    }
  });
});
