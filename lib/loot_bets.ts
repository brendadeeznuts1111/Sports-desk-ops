/**
 * LOOT-Bets (Leave-One-Out Testing by Betting) — arXiv:2612.40567.
 *
 * Standalone TypeScript port of Francesco Orabona's LOOT-Bets, Zhu & Duchi's
 * deterministic T_bin+ (eq. 18), and randomized ZD-rand (Section 6) tests and
 * confidence intervals, using Appendix E O(n) log-space block-product
 * Gauss-Legendre quadrature (32 nodes per side, strictly in (0, 1)) and
 * Brent/bisection root-finding with one shared seeded mulberry32 draw U.
 */

export type LootBetsMethod = "loot" | "zd" | "zd-rand";

export class LootBetsError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "LootBetsError";
  }
}

export class LootBetsValidationError extends LootBetsError {
  public readonly field: string;

  public constructor(field: string, detail: string) {
    super(`[loot_bets] Invalid ${field}: ${detail}`);
    this.name = "LootBetsValidationError";
    this.field = field;
  }
}

export class LootBetsConvergenceError extends LootBetsError {
  public readonly stage: string;

  public constructor(stage: string, detail: string) {
    super(`[loot_bets] Convergence failure in ${stage}: ${detail}`);
    this.name = "LootBetsConvergenceError";
    this.stage = stage;
  }
}

export interface LooIntegralsResult {
  readonly values: Float64Array;
  readonly shift: number;
  readonly nodeCount: number;
  readonly nodes: readonly number[];
}

export interface LootEvaluationResult {
  readonly wealth: number;
  readonly alphaWealth: number;
  readonly rejectionProbability: number;
}

export interface ZdPValueResult {
  readonly pValue: number;
  readonly logOdds: number;
}

export interface ZdRandEvaluationResult {
  readonly alphaWealth: number;
  readonly rejectionProbability: number;
}

export interface RandomizedTestResult {
  readonly method: "loot" | "zd-rand";
  readonly reject: boolean;
  readonly rejectionProbability: number;
  readonly wealth: number | null;
  readonly alphaWealth: number;
  readonly seed: number | null;
  readonly u: number;
}

export interface DeterministicTestResult {
  readonly method: "zd";
  readonly reject: boolean;
  readonly pValue: number;
  readonly logOdds: number;
}

export interface LowerBoundInput {
  readonly sample: readonly number[];
  readonly alpha: number;
  readonly method?: LootBetsMethod | undefined;
  readonly seed?: number | undefined;
  readonly u?: number | undefined;
}

export interface LowerBoundResult {
  readonly method: LootBetsMethod;
  readonly bound: number;
  readonly alpha: number;
  readonly seed: number | null;
  readonly u: number | null;
  readonly alphaWealth: number | null;
  readonly pValue: number | null;
}

export interface ConfidenceIntervalInput {
  readonly sample: readonly number[];
  readonly delta: number;
  readonly method?: LootBetsMethod | undefined;
  readonly seed?: number | undefined;
  readonly u?: number | undefined;
}

export interface ConfidenceIntervalResult {
  readonly method: LootBetsMethod;
  readonly lower: number;
  readonly upper: number;
  readonly width: number;
  readonly delta: number;
  readonly seed: number | null;
  readonly u: number | null;
  readonly alphaWealth: {
    readonly lower: number | null;
    readonly upper: number | null;
  };
  readonly pValue: {
    readonly lower: number | null;
    readonly upper: number | null;
  };
}

/**
 * Deterministic mulberry32 PRNG for single-draw randomization U in (0, 1).
 */
export class LootBetsPrng {
  public static readonly DEFAULT_SEED = 0x9e3779b9;

  public static mulberry32(seed: number): () => number {
    if (!Number.isFinite(seed) || !Number.isInteger(seed)) {
      throw new LootBetsValidationError(
        "seed",
        `must be a finite integer, got ${String(seed)}`,
      );
    }
    let state = seed >>> 0;
    return (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const u32 = (t ^ (t >>> 14)) >>> 0;
      // Map [0, 2^32 - 1] strictly into (0, 1) so U is never 0 or 1.
      return (u32 + 0.5) / 4294967296;
    };
  }

  public static drawUnitOpen(seed: number): {
    readonly seed: number;
    readonly u: number;
  } {
    const normalizedSeed = seed >>> 0;
    const rng = LootBetsPrng.mulberry32(seed);
    return { seed: normalizedSeed, u: rng() };
  }
}

/**
 * Appendix E O(n) log-space block-product Gauss-Legendre quadrature.
 * Uses 32 nodes on each side of the log-concave peak, strictly in (0, 1).
 */
export class LootBetsQuadrature {
  public static readonly NODES_PER_SIDE = 32;
  public static readonly LOG_DROP = 60.0;

  // Positive half of 32-point Gauss-Legendre nodes & weights on [-1, 1]
  // (exact IEEE-754 double precision matching numpy.polynomial.legendre.leggauss(32)).
  private static readonly POS_NODES: readonly number[] = [
    0.048307665687738324, 0.1444719615827965, 0.23928736225213706,
    0.33186860228212767, 0.42135127613063533, 0.5068999089322294,
    0.5877157572407623, 0.6630442669302152, 0.7321821187402897,
    0.7944837959679424, 0.84936761373257, 0.8963211557660521,
    0.9349060759377397, 0.9647622555875064, 0.9856115115452684,
    0.9972638618494816,
  ];

  private static readonly POS_WEIGHTS: readonly number[] = [
    0.09654008851472766, 0.09563872007927471, 0.09384439908080451,
    0.09117387869576378, 0.08765209300440378, 0.08331192422694671,
    0.07819389578707023, 0.07234579410884834, 0.06582222277636168,
    0.058684093478535565, 0.05099805926237609, 0.042835898022226836,
    0.034273862913021765, 0.025392065309262024, 0.016274394730905743,
    0.007018610009470506,
  ];

  public static readonly NODES: readonly number[] = [
    ...LootBetsQuadrature.POS_NODES.slice()
      .reverse()
      .map((v) => -v),
    ...LootBetsQuadrature.POS_NODES,
  ];

  public static readonly WEIGHTS: readonly number[] = [
    ...LootBetsQuadrature.POS_WEIGHTS.slice().reverse(),
    ...LootBetsQuadrature.POS_WEIGHTS,
  ];

  /**
   * Computes sum_j log(1 + u * d_j) for every node u using block products of
   * at most 32 factors (one Math.log per block, falling back to per-factor log
   * only if a block underflows or overflows).
   */
  public static logProducts(d: Float64Array, u: Float64Array): Float64Array {
    const n = d.length;
    const m = u.length;
    let dMax = 0.0;
    for (let j = 0; j < n; j++) {
      const dj = d[j] ?? 0;
      if (dj > dMax) dMax = dj;
    }
    const rows = Math.max(
      1,
      Math.min(32, Math.floor(280 / Math.log10(10.0 + dMax))),
    );
    const out = new Float64Array(m);

    for (let k = 0; k < m; k++) {
      const uk = u[k] ?? 0;
      let acc = 0.0;
      for (let start = 0; start < n; start += rows) {
        const end = Math.min(start + rows, n);
        let prod = 1.0;
        for (let j = start; j < end; j++) {
          prod *= 1.0 + (d[j] ?? 0) * uk;
        }
        if (prod > 0 && Number.isFinite(prod)) {
          acc += Math.log(prod);
        } else {
          // Exact per-factor log fallback if a block underflowed to 0 or overflowed.
          for (let j = start; j < end; j++) {
            const factor = 1.0 + (d[j] ?? 0) * uk;
            if (factor <= 0) {
              acc = -Infinity;
              break;
            }
            acc += Math.log(factor);
          }
          if (acc === -Infinity) break;
        }
      }
      out[k] = acc;
    }
    return out;
  }

  public static logProduct(d: Float64Array, u: number): number {
    return LootBetsQuadrature.logProducts(d, new Float64Array([u]))[0] ?? 0;
  }

  public static slope(d: Float64Array, u: number): readonly [number, number] {
    let g = 0.0;
    let h = 0.0;
    for (let j = 0; j < d.length; j++) {
      const dj = d[j] ?? 0;
      const r = dj / (1.0 + u * dj);
      g += r;
      h += r * r;
    }
    return [g, h];
  }

  public static mode(d: Float64Array): number {
    let total = 0.0;
    let dMin = Infinity;
    let dSq = 0.0;
    for (let j = 0; j < d.length; j++) {
      const dj = d[j] ?? 0;
      total += dj;
      if (dj < dMin) dMin = dj;
      dSq += dj * dj;
    }
    if (total <= 0) return 0.0;
    if (dMin > -1 && LootBetsQuadrature.slope(d, 1.0)[0] >= 0) return 1.0;

    let lo = 0.0;
    let hi = 1.0;
    let u = Math.min(0.5, dSq > 0 ? total / dSq : 0.5);
    for (let iter = 0; iter < 80; iter++) {
      const [g, h] = LootBetsQuadrature.slope(d, u);
      if (g > 0) {
        lo = u;
      } else {
        hi = u;
      }
      if (Math.abs(g) <= 1e-3 * Math.sqrt(h)) break;
      const v = h > 0 ? u + g / h : 0.5 * (lo + hi);
      u = v > lo && v < hi ? v : 0.5 * (lo + hi);
    }
    return u;
  }

  public static edge(
    d: Float64Array,
    mode: number,
    target: number,
    end: number,
    h: number,
  ): number {
    if (LootBetsQuadrature.logProduct(d, end) >= target) return end;
    let a = mode;
    let b = end;
    let u =
      h > 0
        ? mode +
          Math.sign(end - mode) *
            Math.sqrt((2 * LootBetsQuadrature.LOG_DROP) / h)
        : 0.5 * (a + b);

    for (let iter = 0; iter < 80; iter++) {
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      if (!(lo < u && u < hi)) {
        u = 0.5 * (a + b);
      }
      const s = LootBetsQuadrature.logProduct(d, u);
      if (target - 5 <= s && s <= target) return u;
      if (s > target) {
        a = u;
      } else {
        b = u;
      }
      const [g] = LootBetsQuadrature.slope(d, u);
      u =
        Number.isFinite(s) && Number.isFinite(g) && g !== 0
          ? u - (s - target + 1.0) / g
          : 0.5 * (a + b);
    }
    return b;
  }

  /**
   * Computes int_0^1 prod_{j != i} (1 + u d_j) du / exp(shift) for every i.
   * Every quadrature node lies strictly inside (0, 1).
   */
  public static looIntegrals(d: Float64Array): LooIntegralsResult {
    const mode = LootBetsQuadrature.mode(d);
    const top = LootBetsQuadrature.logProduct(d, mode);
    const [, h] = LootBetsQuadrature.slope(d, mode);
    const lo =
      mode > 0
        ? LootBetsQuadrature.edge(
            d,
            mode,
            top - LootBetsQuadrature.LOG_DROP,
            0.0,
            h,
          )
        : 0.0;
    const hi =
      mode < 1
        ? LootBetsQuadrature.edge(
            d,
            mode,
            top - LootBetsQuadrature.LOG_DROP,
            1.0,
            h,
          )
        : 1.0;

    const parts: [number, number][] = [];
    if (mode > lo) parts.push([lo, mode]);
    if (hi > mode) parts.push([mode, hi]);

    const glNodes = LootBetsQuadrature.NODES;
    const glWeights = LootBetsQuadrature.WEIGHTS;
    const totalNodes = parts.length * glNodes.length;
    const u = new Float64Array(totalNodes);
    const w = new Float64Array(totalNodes);

    let offset = 0;
    for (const [a, b] of parts) {
      const half = 0.5 * (b - a);
      const mid = 0.5 * (a + b);
      for (let k = 0; k < glNodes.length; k++) {
        const uk = half * (glNodes[k] ?? 0) + mid;
        // Clamp defensively inside (0, 1) against floating-point rounding at tiny intervals.
        u[offset] = Math.min(1 - Number.EPSILON, Math.max(Number.EPSILON, uk));
        w[offset] = half * (glWeights[k] ?? 0);
        offset++;
      }
    }

    const logs = LootBetsQuadrature.logProducts(d, u);
    let shift = -Infinity;
    for (let k = 0; k < totalNodes; k++) {
      const lk = logs[k] ?? -Infinity;
      if (lk > shift) shift = lk;
    }

    const scaledW = new Float64Array(totalNodes);
    for (let k = 0; k < totalNodes; k++) {
      scaledW[k] = (w[k] ?? 0) * Math.exp((logs[k] ?? -Infinity) - shift);
    }

    const values = new Float64Array(d.length);
    for (let i = 0; i < d.length; i++) {
      const di = d[i] ?? 0;
      let sum = 0.0;
      for (let k = 0; k < totalNodes; k++) {
        sum += (scaledW[k] ?? 0) / (1.0 + di * (u[k] ?? 0));
      }
      values[i] = sum;
    }

    return {
      values,
      shift,
      nodeCount: totalNodes,
      nodes: Array.from(u),
    };
  }
}

/**
 * Brent's root-finding method with bisection fallback and Acklam normal quantile.
 */
export class LootBetsRootFinder {
  public static ndtri(p: number): number {
    if (!(p > 0 && p < 1)) {
      throw new LootBetsValidationError(
        "p",
        `ndtri requires 0 < p < 1, got ${p}`,
      );
    }
    const a0 = -3.969683028665376e1;
    const a1 = 2.209460984245205e2;
    const a2 = -2.759285104469687e2;
    const a3 = 1.38357751867269e2;
    const a4 = -3.066479806614716e1;
    const a5 = 2.506628277459239;

    const b1 = -5.447609879822406e1;
    const b2 = 1.615858368580409e2;
    const b3 = -1.556989798598866e2;
    const b4 = 6.680131188771972e1;
    const b5 = -1.328068155288572e1;

    const c0 = -7.784894002430293e-3;
    const c1 = -3.223964580411365e-1;
    const c2 = -2.400758277161838;
    const c3 = -2.549732539343734;
    const c4 = 4.374664141464968;
    const c5 = 2.938163982698783;

    const d1 = 7.784695709041462e-3;
    const d2 = 3.224671290700398e-1;
    const d3 = 2.445134137142996;
    const d4 = 3.754408661907416;

    const plow = 0.02425;
    const phigh = 1 - plow;

    if (p < plow) {
      const q = Math.sqrt(-2 * Math.log(p));
      return (
        (((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) /
        ((((d1 * q + d2) * q + d3) * q + d4) * q + 1)
      );
    }
    if (p <= phigh) {
      const q = p - 0.5;
      const r = q * q;
      return (
        ((((((a0 * r + a1) * r + a2) * r + a3) * r + a4) * r + a5) * q) /
        (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1)
      );
    }
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(
      (((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) /
      ((((d1 * q + d2) * q + d3) * q + d4) * q + 1)
    );
  }

  public static brentq(
    f: (x: number) => number,
    aInit: number,
    bInit: number,
    xtol: number,
    rtol = 1e-13,
    maxIter = 200,
  ): number {
    let a = aInit;
    let b = bInit;
    let fa = f(a);
    let fb = f(b);

    if (fa === 0) return a;
    if (fb === 0) return b;
    if ((fa > 0 && fb > 0) || (fa < 0 && fb < 0)) {
      throw new LootBetsConvergenceError(
        "brentq",
        `root not bracketed on [${a}, ${b}]: f(a)=${fa}, f(b)=${fb}`,
      );
    }

    let c = a;
    let fc = fa;
    let d = b - a;
    let e = d;

    for (let iter = 0; iter < maxIter; iter++) {
      if ((fb > 0 && fc > 0) || (fb < 0 && fc < 0)) {
        c = a;
        fc = fa;
        d = b - a;
        e = d;
      }
      if (Math.abs(fc) < Math.abs(fb)) {
        a = b;
        b = c;
        c = a;
        fa = fb;
        fb = fc;
        fc = fa;
      }

      const tol = 2.0 * rtol * Math.abs(b) + 0.5 * xtol;
      const m = 0.5 * (c - b);
      if (Math.abs(m) <= tol || fb === 0) {
        return b;
      }

      if (Math.abs(e) >= tol && Math.abs(fa) > Math.abs(fb)) {
        const s = fb / fa;
        let p: number;
        let q: number;
        if (a === c) {
          p = 2.0 * m * s;
          q = 1.0 - s;
        } else {
          q = fa / fc;
          const r = fb / fc;
          p = s * (2.0 * m * q * (q - r) - (b - a) * (r - 1.0));
          q = (q - 1.0) * (r - 1.0) * (s - 1.0);
        }
        if (p > 0) q = -q;
        p = Math.abs(p);
        if (
          2.0 * p <
          Math.min(3.0 * m * q - Math.abs(tol * q), Math.abs(e * q))
        ) {
          e = d;
          d = p / q;
        } else {
          d = m;
          e = m;
        }
      } else {
        d = m;
        e = m;
      }

      a = b;
      fa = fb;
      if (Math.abs(d) > tol) {
        b += d;
      } else {
        b += m > 0 ? tol : -tol;
      }
      fb = f(b);
    }

    throw new LootBetsConvergenceError(
      "brentq",
      `exceeded ${maxIter} iterations without converging on [${aInit}, ${bInit}]`,
    );
  }

  /**
   * Finds the point in [0, 1] where a nonincreasing function f stops being positive.
   */
  public static lastPositive(
    f: (m: number) => number,
    x: Float64Array,
    alpha: number,
  ): number {
    const eps = 1e-12;
    const n = x.length;
    let sum = 0.0;
    for (let i = 0; i < n; i++) sum += x[i] ?? 0;
    const mean = sum / n;
    let varSum = 0.0;
    for (let i = 0; i < n; i++) {
      const diff = (x[i] ?? 0) - mean;
      varSum += diff * diff;
    }
    const se = Math.max(Math.sqrt(varSum / n) / Math.sqrt(n), 1e-9);

    let a = Math.min(
      Math.max(mean + se * LootBetsRootFinder.ndtri(alpha), 1e-3),
      1 - 1e-3,
    );
    let b = a;
    let fa = f(a);
    let fb = fa;
    let step = Math.max(0.05 * se, 1e-7);

    while (fa <= 0 && a > eps) {
      b = a;
      fb = fa;
      a = Math.max(eps, a - step);
      fa = f(a);
      step *= 3;
    }
    if (fa <= 0) return 0.0;

    while (fb > 0 && b < 1 - eps) {
      a = b;
      fa = fb;
      b = Math.min(1 - eps, b + step);
      fb = f(b);
      step *= 3;
    }
    if (fb > 0) return 1.0;

    return LootBetsRootFinder.brentq(f, a, b, 1e-5 * se + 1e-12, 1e-13);
  }
}

/**
 * Core LOOT-Bets, Zhu & Duchi T_bin+ (eq. 18), and ZD-rand (Section 6) engine.
 */
export class LootBets {
  private static validateSample(
    sample: readonly number[],
    upper: number,
  ): Float64Array {
    if (sample.length === 0) {
      throw new LootBetsValidationError(
        "sample",
        "must be a nonempty array of observations",
      );
    }
    const arr = new Float64Array(sample.length);
    for (let i = 0; i < sample.length; i++) {
      const v = sample[i];
      if (v === undefined || !Number.isFinite(v)) {
        throw new LootBetsValidationError(
          "sample",
          `observation at index ${i} must be finite, got ${String(v)}`,
        );
      }
      if (v < 0 || v > upper) {
        const rangeLabel = upper === 1 ? "[0, 1]" : "[0, Infinity)";
        throw new LootBetsValidationError(
          "sample",
          `observation at index ${i} must be in ${rangeLabel}, got ${v}`,
        );
      }
      arr[i] = v;
    }
    return arr;
  }

  private static validateUnitOpen(name: string, value: number): void {
    if (!Number.isFinite(value) || !(value > 0 && value < 1)) {
      throw new LootBetsValidationError(
        name,
        `must be strictly in (0, 1), got ${String(value)}`,
      );
    }
  }

  private static validatePositive(name: string, value: number): void {
    if (!Number.isFinite(value) || !(value > 0)) {
      throw new LootBetsValidationError(
        name,
        `must be finite and strictly positive, got ${String(value)}`,
      );
    }
  }

  private static validateMethod(method: LootBetsMethod): void {
    if (method !== "loot" && method !== "zd" && method !== "zd-rand") {
      throw new LootBetsValidationError(
        "method",
        `must be "loot", "zd", or "zd-rand", got ${String(method)}`,
      );
    }
  }

  private static resolveRandomDraw(
    seed: number | undefined,
    u: number | undefined,
  ): { readonly seed: number | null; readonly u: number } {
    if (u !== undefined) {
      LootBets.validateUnitOpen("u", u);
      return { seed: seed === undefined ? null : seed >>> 0, u };
    }
    const chosenSeed = seed ?? LootBetsPrng.DEFAULT_SEED;
    return LootBetsPrng.drawUnitOpen(chosenSeed);
  }

  private static expit(x: number): number {
    if (x >= 0) {
      return 1.0 / (1.0 + Math.exp(-x));
    }
    const e = Math.exp(x);
    return e / (1.0 + e);
  }

  /**
   * Unchecked core LOOT-Bets evaluation for x in [0, 1], m in (0, 1), alpha in (0, 1).
   */
  private static lootCore(
    x: Float64Array,
    m: number,
    alpha: number,
  ): LootEvaluationResult {
    const n = x.length;
    const c = new Float64Array(n);
    const d1 = new Float64Array(n);
    const d2 = new Float64Array(n);
    const invM = 1.0 / m;
    const invOneMinusM = 1.0 / (1.0 - m);

    for (let i = 0; i < n; i++) {
      const ci = (x[i] ?? 0) - m;
      c[i] = ci;
      d1[i] = ci * invM;
      d2[i] = -ci * invOneMinusM;
    }

    const { values: allIn, shift: s1 } = LootBetsQuadrature.looIntegrals(d1);
    const { values: just, shift: s2 } = LootBetsQuadrature.looIntegrals(d2);

    const logM = Math.log(m);
    const logOneMinusM = Math.log(1.0 - m);
    const logAlphaOdds = Math.log(1.0 / alpha - 1.0);

    let dot = 0.0;
    for (let i = 0; i < n; i++) {
      const logAllIn = s1 + Math.log(allIn[i] ?? 0) - logM;
      const logJust = s2 + Math.log(just[i] ?? 0) + logAlphaOdds - logOneMinusM;
      dot += (c[i] ?? 0) * Math.exp(Math.min(logAllIn, logJust));
    }

    const wealth = 1.0 + dot;
    const alphaWealth = alpha * wealth;
    const rejectionProbability = Math.min(Math.max(alphaWealth, 0.0), 1.0);
    return { wealth, alphaWealth, rejectionProbability };
  }

  /**
   * Zhu & Duchi T_bin+ log-odds log(T / (1 - T)) (eq. 18) for 0 < m < max(x).
   */
  private static zdLogOddsCore(x: Float64Array, m: number): number {
    const n = x.length;
    const c = new Float64Array(n);
    let maxIdx = 0;
    let maxC = -Infinity;
    for (let i = 0; i < n; i++) {
      const ci = (x[i] ?? 0) - m;
      c[i] = ci;
      if (ci > maxC) {
        maxC = ci;
        maxIdx = i;
      }
    }

    const d1 = new Float64Array(n);
    const d2 = new Float64Array(n);
    const invM = 1.0 / m;
    const invMaxC = 1.0 / maxC;
    for (let i = 0; i < n; i++) {
      const ci = c[i] ?? 0;
      d1[i] = ci * invM;
      d2[i] = -ci * invMaxC;
    }

    const { values: up, shift: s1 } = LootBetsQuadrature.looIntegrals(d1);
    const { values: down, shift: s2 } = LootBetsQuadrature.looIntegrals(d2);

    return (
      s2 +
      Math.log(down[maxIdx] ?? 0) -
      Math.log(maxC) -
      (s1 + Math.log(up[maxIdx] ?? 0) - Math.log(m))
    );
  }

  /**
   * Deterministic evaluation of LOOT-Bets wealth, alpha*Wealth, and rejection
   * probability for H0: E[X] = mean vs H1: E[X] > mean with X in [0, 1].
   */
  public static lootEvaluation(input: {
    readonly sample: readonly number[];
    readonly mean: number;
    readonly alpha: number;
  }): LootEvaluationResult {
    const x = LootBets.validateSample(input.sample, 1.0);
    LootBets.validateUnitOpen("mean", input.mean);
    LootBets.validateUnitOpen("alpha", input.alpha);
    return LootBets.lootCore(x, input.mean, input.alpha);
  }

  /**
   * Randomized LOOT-Bets one-sided hypothesis test using a single mulberry32 draw U.
   */
  public static lootTest(input: {
    readonly sample: readonly number[];
    readonly mean: number;
    readonly alpha: number;
    readonly seed?: number | undefined;
    readonly u?: number | undefined;
  }): RandomizedTestResult {
    const ev = LootBets.lootEvaluation(input);
    const draw = LootBets.resolveRandomDraw(input.seed, input.u);
    return {
      method: "loot",
      reject: draw.u < ev.rejectionProbability,
      rejectionProbability: ev.rejectionProbability,
      wealth: ev.wealth,
      alphaWealth: ev.alphaWealth,
      seed: draw.seed,
      u: draw.u,
    };
  }

  /**
   * Zhu & Duchi (2026) conservative deterministic p-value T_bin+ (eq. 18) for X >= 0.
   */
  public static zdPValue(input: {
    readonly sample: readonly number[];
    readonly mean: number;
  }): ZdPValueResult {
    const x = LootBets.validateSample(input.sample, Infinity);
    LootBets.validatePositive("mean", input.mean);
    let xMax = 0.0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i] ?? 0;
      if (xi > xMax) xMax = xi;
    }
    if (xMax <= input.mean) {
      return { pValue: 1.0, logOdds: Infinity };
    }
    const logOdds = LootBets.zdLogOddsCore(x, input.mean);
    return { pValue: LootBets.expit(logOdds), logOdds };
  }

  /**
   * Deterministic conservative test via Zhu & Duchi T_bin+ (eq. 18): rejects iff T_bin+ <= alpha.
   */
  public static zdTest(input: {
    readonly sample: readonly number[];
    readonly mean: number;
    readonly alpha: number;
  }): DeterministicTestResult {
    LootBets.validateUnitOpen("alpha", input.alpha);
    const { pValue, logOdds } = LootBets.zdPValue(input);
    return {
      method: "zd",
      reject: pValue <= input.alpha,
      pValue,
      logOdds,
    };
  }

  /**
   * Section 6 ZD-rand rejection probability for nonnegative observations X >= 0.
   */
  public static zdRandEvaluation(input: {
    readonly sample: readonly number[];
    readonly mean: number;
    readonly alpha: number;
  }): ZdRandEvaluationResult {
    const x = LootBets.validateSample(input.sample, Infinity);
    LootBets.validatePositive("mean", input.mean);
    LootBets.validateUnitOpen("alpha", input.alpha);

    let top = 0.0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i] ?? 0;
      if (xi > top) top = xi;
    }

    if (top <= input.mean) {
      let logProd = Math.log(input.alpha);
      for (let i = 0; i < x.length; i++) {
        const xi = x[i] ?? 0;
        if (xi === 0) {
          return { alphaWealth: 0.0, rejectionProbability: 0.0 };
        }
        logProd += Math.log(xi / input.mean);
      }
      const alphaWealth = Math.exp(logProd);
      return {
        alphaWealth,
        rejectionProbability: Math.min(Math.max(alphaWealth, 0.0), 1.0),
      };
    }

    const scaled = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      scaled[i] = (x[i] ?? 0) / top;
    }
    const ev = LootBets.lootCore(scaled, input.mean / top, input.alpha);
    return {
      alphaWealth: ev.alphaWealth,
      rejectionProbability: ev.rejectionProbability,
    };
  }

  /**
   * Randomized Section 6 ZD-rand one-sided hypothesis test for X >= 0.
   */
  public static zdRandTest(input: {
    readonly sample: readonly number[];
    readonly mean: number;
    readonly alpha: number;
    readonly seed?: number | undefined;
    readonly u?: number | undefined;
  }): RandomizedTestResult {
    const ev = LootBets.zdRandEvaluation(input);
    const draw = LootBets.resolveRandomDraw(input.seed, input.u);
    return {
      method: "zd-rand",
      reject: draw.u < ev.rejectionProbability,
      rejectionProbability: ev.rejectionProbability,
      wealth: ev.alphaWealth / input.alpha,
      alphaWealth: ev.alphaWealth,
      seed: draw.seed,
      u: draw.u,
    };
  }

  private static lowerBoundCore(
    x: Float64Array,
    alpha: number,
    method: LootBetsMethod,
    u: number | null,
    seed: number | null,
  ): LowerBoundResult {
    let top = 1.0;
    if (method !== "loot") {
      top = 0.0;
      for (let i = 0; i < x.length; i++) {
        const xi = x[i] ?? 0;
        if (xi > top) top = xi;
      }
      if (top === 0) {
        return {
          method,
          bound: 0.0,
          alpha,
          seed: method === "zd" ? null : seed,
          u: method === "zd" ? null : u,
          alphaWealth: method === "zd" ? null : 0.0,
          pValue: method === "zd" ? 1.0 : null,
        };
      }
    }

    const scaled = top === 1.0 ? x : Float64Array.from(x, (v) => v / top);

    if (method === "zd") {
      const goal = Math.log(alpha / (1.0 - alpha));
      const root = LootBetsRootFinder.lastPositive(
        (m) => goal - LootBets.zdLogOddsCore(scaled, m),
        scaled,
        alpha,
      );
      const bound = top * root;
      const pValue =
        root > 0 && root < 1
          ? LootBets.expit(LootBets.zdLogOddsCore(scaled, root))
          : root === 0
            ? 1.0
            : 0.0;
      return {
        method,
        bound,
        alpha,
        seed: null,
        u: null,
        alphaWealth: null,
        pValue,
      };
    }

    if (u === null) {
      throw new LootBetsValidationError(
        "u",
        `method "${method}" is randomized and requires U in (0, 1)`,
      );
    }

    if (method === "zd-rand") {
      let hasZero = false;
      let logProdX = 0.0;
      for (let i = 0; i < scaled.length; i++) {
        const si = scaled[i] ?? 0;
        if (si === 0) {
          hasZero = true;
          break;
        }
        logProdX += Math.log(si);
      }
      if (!hasZero) {
        const logTop = Math.log(alpha) + logProdX;
        const logU = Math.log(u);
        if (logU < logTop) {
          const bound = top * Math.exp((logTop - logU) / scaled.length);
          return {
            method,
            bound,
            alpha,
            seed,
            u,
            alphaWealth: u,
            pValue: null,
          };
        }
      }
    }

    const root = LootBetsRootFinder.lastPositive(
      (m) => LootBets.lootCore(scaled, m, alpha).rejectionProbability - u,
      scaled,
      alpha,
    );
    const bound = top * root;
    const alphaWealth =
      root > 0 && root < 1
        ? LootBets.lootCore(scaled, root, alpha).alphaWealth
        : root === 0
          ? 0.0
          : 1.0;

    return {
      method,
      bound,
      alpha,
      seed,
      u,
      alphaWealth,
      pValue: null,
    };
  }

  /**
   * One-sided (1 - alpha) lower confidence bound for the mean.
   * Observations must be in [0, 1] for "loot" and nonnegative for "zd" / "zd-rand".
   */
  public static lowerBound(input: LowerBoundInput): LowerBoundResult {
    const method = input.method ?? "loot";
    LootBets.validateMethod(method);
    LootBets.validateUnitOpen("alpha", input.alpha);
    const x = LootBets.validateSample(
      input.sample,
      method === "loot" ? 1.0 : Infinity,
    );
    if (method === "zd") {
      return LootBets.lowerBoundCore(x, input.alpha, method, null, null);
    }
    const draw = LootBets.resolveRandomDraw(input.seed, input.u);
    return LootBets.lowerBoundCore(x, input.alpha, method, draw.u, draw.seed);
  }

  /**
   * Two-sided (1 - delta) confidence interval for observations in [0, 1].
   * Randomized methods ("loot", "zd-rand") use ONE shared draw U (with U for
   * the lower bound and 1 - U for the upper bound) for exact coverage.
   */
  public static confidenceInterval(
    input: ConfidenceIntervalInput,
  ): ConfidenceIntervalResult {
    const method = input.method ?? "loot";
    LootBets.validateMethod(method);
    LootBets.validateUnitOpen("delta", input.delta);
    const x = LootBets.validateSample(input.sample, 1.0);
    const oneMinusX = Float64Array.from(x, (v) => 1.0 - v);
    const halfDelta = input.delta / 2;

    if (method === "zd") {
      const lowRes = LootBets.lowerBoundCore(x, halfDelta, "zd", null, null);
      const highComp = LootBets.lowerBoundCore(
        oneMinusX,
        halfDelta,
        "zd",
        null,
        null,
      );
      const lower = lowRes.bound;
      const upper = 1.0 - highComp.bound;
      return {
        method,
        lower,
        upper,
        width: Math.max(0.0, upper - lower),
        delta: input.delta,
        seed: null,
        u: null,
        alphaWealth: { lower: null, upper: null },
        pValue: { lower: lowRes.pValue, upper: highComp.pValue },
      };
    }

    const draw = LootBets.resolveRandomDraw(input.seed, input.u);
    const lowRes = LootBets.lowerBoundCore(
      x,
      halfDelta,
      method,
      draw.u,
      draw.seed,
    );
    const highComp = LootBets.lowerBoundCore(
      oneMinusX,
      halfDelta,
      method,
      1.0 - draw.u,
      draw.seed,
    );
    const lower = lowRes.bound;
    const upper = 1.0 - highComp.bound;

    return {
      method,
      lower,
      upper,
      width: Math.max(0.0, upper - lower),
      delta: input.delta,
      seed: draw.seed,
      u: draw.u,
      alphaWealth: {
        lower: lowRes.alphaWealth,
        upper: highComp.alphaWealth,
      },
      pValue: { lower: null, upper: null },
    };
  }

  /**
   * Closed-form binary LOOT-Bets rejection probability from eq. (24):
   *   alpha * Wealth(k) = min(1, max(0, (alpha - P_{H0}(K > k)) / P_{H0}(K = k)))
   * where K ~ Binomial(n, mean).
   */
  public static binaryClosedFormRejectionProbability(input: {
    readonly n: number;
    readonly k: number;
    readonly mean: number;
    readonly alpha: number;
  }): number {
    const { n, k, mean, alpha } = input;
    if (!Number.isInteger(n) || n <= 0) {
      throw new LootBetsValidationError(
        "n",
        `must be a positive integer, got ${n}`,
      );
    }
    if (!Number.isInteger(k) || k < 0 || k > n) {
      throw new LootBetsValidationError(
        "k",
        `must be an integer in [0, ${n}], got ${k}`,
      );
    }
    LootBets.validateUnitOpen("mean", mean);
    LootBets.validateUnitOpen("alpha", alpha);

    // Compute exact Binomial(n, mean) PMF via log-factorials.
    const logFact = new Float64Array(n + 1);
    for (let i = 2; i <= n; i++) {
      logFact[i] = (logFact[i - 1] ?? 0) + Math.log(i);
    }
    const logP = Math.log(mean);
    const log1mP = Math.log(1.0 - mean);
    const pmf = (j: number): number =>
      Math.exp(
        (logFact[n] ?? 0) -
          (logFact[j] ?? 0) -
          (logFact[n - j] ?? 0) +
          j * logP +
          (n - j) * log1mP,
      );

    const pk = pmf(k);
    let tailGt = 0.0;
    for (let j = k + 1; j <= n; j++) {
      tailGt += pmf(j);
    }
    if (pk === 0) {
      return tailGt < alpha ? 1.0 : 0.0;
    }
    return Math.min(1.0, Math.max(0.0, (alpha - tailGt) / pk));
  }
}
