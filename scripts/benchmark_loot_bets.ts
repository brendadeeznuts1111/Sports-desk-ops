#!/usr/bin/env bun
/**
 * Read-only confidence interval width benchmark on real settled wager data.
 *
 * Compares LOOT-Bets, ZD-rand (Section 6), and deterministic Zhu & Duchi T_bin+
 * (eq. 18) against Student-t, Wilson (from cli/review.ts), and percentile
 * bootstrap intervals on independent per-game settled observations.
 *
 * Standing rule: ZERO SYNTHETIC DATA. This CLI refuses fixture/mock/synthetic
 * paths and exits with an explicit error if no real settled dataset is supplied.
 */

import { parseArgs } from "node:util";
import { wilsonInterval } from "../cli/review.ts";
import {
  LootBets,
  LootBetsPrng,
  LootBetsRootFinder,
  LootBetsValidationError,
} from "../lib/loot_bets.ts";

export class LootBetsBenchmarkError extends Error {
  public constructor(message: string) {
    super(`[benchmark_loot_bets] ${message}`);
    this.name = "LootBetsBenchmarkError";
  }
}

export interface SettledWagerRow {
  readonly gameId: string;
  readonly value: number;
}

export interface GameAggregatedSample {
  readonly rawWagerCount: number;
  readonly gameCount: number;
  readonly gameIds: readonly string[];
  readonly values: readonly number[];
}

export interface IntervalWidthRow {
  readonly method:
    | "loot-bets"
    | "zd-rand"
    | "zd-tbin-plus"
    | "student-t"
    | "wilson"
    | "percentile-bootstrap";
  readonly lower: number;
  readonly upper: number;
  readonly width: number;
  readonly elapsedMs: number;
  readonly note: string;
}

export interface BenchmarkComparisonResult {
  readonly n: number;
  readonly delta: number;
  readonly minBound: number;
  readonly maxBound: number;
  readonly sampleMean: number;
  readonly seed: number;
  readonly u: number;
  readonly rows: readonly IntervalWidthRow[];
}

const DISALLOWED_PATH_SEGMENTS = [
  "fixtures",
  "fixture",
  "mock",
  "mocks",
  "synthetic",
  "fake",
] as const;

export class LootBetsBenchmark {
  /**
   * Rejects fixture/mock/synthetic dataset paths to enforce zero synthetic data.
   */
  public static assertRealDatasetPath(filePath: string): void {
    const trimmed = filePath.trim();
    if (trimmed.length === 0) {
      throw new LootBetsBenchmarkError(
        "Missing --input <path> to a real settled wager dataset (JSON, JSONL, or CSV). Synthetic or fixture data is prohibited.",
      );
    }
    const lowerParts = trimmed.toLowerCase().split(/[\\/._-]+/);
    for (const bad of DISALLOWED_PATH_SEGMENTS) {
      if (lowerParts.includes(bad)) {
        throw new LootBetsBenchmarkError(
          `Refusing non-real dataset path "${trimmed}" (matched disallowed segment "${bad}"). Provide a real settled wager dataset.`,
        );
      }
    }
  }

  /**
   * Aggregates multiple settled wagers on the same game into 1 observation per game
   * (arithmetic mean within each gameId) so observations are independent across games.
   */
  public static aggregateByGame(
    rows: readonly SettledWagerRow[],
  ): GameAggregatedSample {
    if (rows.length === 0) {
      throw new LootBetsBenchmarkError(
        "Dataset contains zero settled wager rows after parsing.",
      );
    }
    const byGame = new Map<string, { sum: number; count: number }>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      const gameId = row.gameId.trim();
      if (gameId.length === 0) {
        throw new LootBetsBenchmarkError(
          `Settled row at index ${i} has an empty gameId; cannot aggregate to 1 obs/game.`,
        );
      }
      if (!Number.isFinite(row.value)) {
        throw new LootBetsBenchmarkError(
          `Settled row at index ${i} (gameId=${gameId}) has non-finite value ${String(row.value)}.`,
        );
      }
      const acc = byGame.get(gameId);
      if (acc) {
        acc.sum += row.value;
        acc.count += 1;
      } else {
        byGame.set(gameId, { sum: row.value, count: 1 });
      }
    }

    const sortedGameIds = Array.from(byGame.keys()).sort();
    const values: number[] = [];
    for (const id of sortedGameIds) {
      const acc = byGame.get(id);
      if (acc) {
        values.push(acc.sum / acc.count);
      }
    }
    return {
      rawWagerCount: rows.length,
      gameCount: values.length,
      gameIds: sortedGameIds,
      values,
    };
  }

  /**
   * Maps observations from [minBound, maxBound] to [0, 1].
   */
  public static rescaleToUnit(
    values: readonly number[],
    minBound: number,
    maxBound: number,
  ): readonly number[] {
    if (
      !Number.isFinite(minBound) ||
      !Number.isFinite(maxBound) ||
      !(maxBound > minBound)
    ) {
      throw new LootBetsValidationError(
        "bounds",
        `maxBound (${maxBound}) must be strictly greater than minBound (${minBound})`,
      );
    }
    const span = maxBound - minBound;
    const out: number[] = [];
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v === undefined || !Number.isFinite(v)) {
        throw new LootBetsValidationError(
          "values",
          `observation at index ${i} must be finite`,
        );
      }
      if (v < minBound || v > maxBound) {
        throw new LootBetsValidationError(
          "values",
          `observation ${v} at index ${i} falls outside [${minBound}, ${maxBound}]`,
        );
      }
      out.push((v - minBound) / span);
    }
    return out;
  }

  private static logGamma(z: number): number {
    // Lanczos approximation (g = 7, n = 9), accurate to ~1e-15 for z > 0.
    const coeffs = [
      0.99999999999980993, 676.5203681218851, -1259.1392167224028,
      771.32342877765313, -176.61502916214059, 12.507343278686905,
      -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
    ] as const;
    if (z < 0.5) {
      return (
        Math.log(Math.PI / Math.sin(Math.PI * z)) -
        LootBetsBenchmark.logGamma(1 - z)
      );
    }
    const zm1 = z - 1;
    let x = coeffs[0];
    for (let i = 1; i < coeffs.length; i++) {
      x += (coeffs[i] ?? 0) / (zm1 + i);
    }
    const t = zm1 + 7.5;
    return (
      0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x)
    );
  }

  private static betacf(a: number, b: number, x: number): number {
    const fpmin = 1e-30;
    const qab = a + b;
    const qap = a + 1;
    const qam = a - 1;
    let c = 1;
    let d = 1 - (qab * x) / qap;
    if (Math.abs(d) < fpmin) d = fpmin;
    d = 1 / d;
    let h = d;
    for (let m = 1; m <= 200; m++) {
      const m2 = 2 * m;
      let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
      d = 1 + aa * d;
      if (Math.abs(d) < fpmin) d = fpmin;
      c = 1 + aa / c;
      if (Math.abs(c) < fpmin) c = fpmin;
      d = 1 / d;
      h *= d * c;
      aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
      d = 1 + aa * d;
      if (Math.abs(d) < fpmin) d = fpmin;
      c = 1 + aa / c;
      if (Math.abs(c) < fpmin) c = fpmin;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < 3e-14) break;
    }
    return h;
  }

  private static regularizedIncompleteBeta(
    x: number,
    a: number,
    b: number,
  ): number {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    const bt = Math.exp(
      LootBetsBenchmark.logGamma(a + b) -
        LootBetsBenchmark.logGamma(a) -
        LootBetsBenchmark.logGamma(b) +
        a * Math.log(x) +
        b * Math.log(1 - x),
    );
    if (x < (a + 1) / (a + b + 2)) {
      return (bt * LootBetsBenchmark.betacf(a, b, x)) / a;
    }
    return 1 - (bt * LootBetsBenchmark.betacf(b, a, 1 - x)) / b;
  }

  /**
   * Exact two-tailed Student-t critical value t_{1 - delta/2, df}.
   */
  public static studentTCritical(df: number, delta: number): number {
    if (df <= 0) {
      throw new LootBetsValidationError("df", `must be positive, got ${df}`);
    }
    // Two-tailed p-value for |T| >= t is I_{df / (df + t^2)}(df/2, 1/2).
    const twoTailP = (t: number): number =>
      LootBetsBenchmark.regularizedIncompleteBeta(
        df / (df + t * t),
        df / 2,
        0.5,
      );
    let hi = Math.max(
      2.0,
      Math.abs(LootBetsRootFinder.ndtri(1 - delta / 2)) * 2,
    );
    while (twoTailP(hi) > delta) {
      hi *= 2;
    }
    return LootBetsRootFinder.brentq(
      (t) => twoTailP(t) - delta,
      0,
      hi,
      1e-12,
      1e-13,
    );
  }

  /**
   * Classical two-sided Student-t confidence interval (clamped to [0, 1] when requested).
   */
  public static studentTInterval(
    unitValues: readonly number[],
    delta: number,
  ): { readonly lower: number; readonly upper: number } {
    const n = unitValues.length;
    if (n < 2) {
      return { lower: 0, upper: 1 };
    }
    let sum = 0;
    for (const v of unitValues) sum += v;
    const mean = sum / n;
    let ss = 0;
    for (const v of unitValues) {
      const diff = v - mean;
      ss += diff * diff;
    }
    const sd = Math.sqrt(ss / (n - 1));
    const tCrit = LootBetsBenchmark.studentTCritical(n - 1, delta);
    const half = tCrit * (sd / Math.sqrt(n));
    return {
      lower: Math.max(0, mean - half),
      upper: Math.min(1, mean + half),
    };
  }

  /**
   * Deterministic mulberry32-seeded nonparametric percentile bootstrap CI.
   */
  public static percentileBootstrapInterval(
    unitValues: readonly number[],
    delta: number,
    bootstraps: number,
    seed: number,
  ): { readonly lower: number; readonly upper: number } {
    const n = unitValues.length;
    if (n === 0) {
      throw new LootBetsValidationError("unitValues", "must be nonempty");
    }
    const rng = LootBetsPrng.mulberry32(seed);
    const means = new Float64Array(bootstraps);
    for (let b = 0; b < bootstraps; b++) {
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const idx = Math.floor(rng() * n);
        sum += unitValues[idx] ?? 0;
      }
      means[b] = sum / n;
    }
    means.sort();
    const loIdx = Math.max(
      0,
      Math.min(bootstraps - 1, Math.floor((delta / 2) * (bootstraps - 1))),
    );
    const hiIdx = Math.max(
      0,
      Math.min(bootstraps - 1, Math.ceil((1 - delta / 2) * (bootstraps - 1))),
    );
    return {
      lower: means[loIdx] ?? 0,
      upper: means[hiIdx] ?? 1,
    };
  }

  /**
   * Runs all 6 interval methods on bounded per-game observations and rescales
   * intervals back to [minBound, maxBound].
   */
  public static compareIntervalWidths(input: {
    readonly values: readonly number[];
    readonly minBound: number;
    readonly maxBound: number;
    readonly delta?: number | undefined;
    readonly seed?: number | undefined;
    readonly bootstraps?: number | undefined;
  }): BenchmarkComparisonResult {
    const delta = input.delta ?? 0.05;
    const seed = input.seed ?? 42;
    const bootstraps = input.bootstraps ?? 2000;
    const unit = LootBetsBenchmark.rescaleToUnit(
      input.values,
      input.minBound,
      input.maxBound,
    );
    const span = input.maxBound - input.minBound;
    const toOrig = (u: number): number => input.minBound + u * span;

    let rawSum = 0;
    for (const v of input.values) rawSum += v;
    const sampleMean = rawSum / input.values.length;

    const draw = LootBetsPrng.drawUnitOpen(seed);
    const rows: IntervalWidthRow[] = [];

    // 1. LOOT-Bets
    const t0 = performance.now();
    const lootCi = LootBets.confidenceInterval({
      sample: unit,
      delta,
      method: "loot",
      seed: draw.seed,
      u: draw.u,
    });
    rows.push({
      method: "loot-bets",
      lower: toOrig(lootCi.lower),
      upper: toOrig(lootCi.upper),
      width: (lootCi.upper - lootCi.lower) * span,
      elapsedMs: performance.now() - t0,
      note: `exact randomized (seed=${draw.seed}, U=${draw.u.toFixed(6)})`,
    });

    // 2. ZD-rand (Section 6)
    const t1 = performance.now();
    const zdRandCi = LootBets.confidenceInterval({
      sample: unit,
      delta,
      method: "zd-rand",
      seed: draw.seed,
      u: draw.u,
    });
    rows.push({
      method: "zd-rand",
      lower: toOrig(zdRandCi.lower),
      upper: toOrig(zdRandCi.upper),
      width: Math.max(0, zdRandCi.upper - zdRandCi.lower) * span,
      elapsedMs: performance.now() - t1,
      note: "Sec. 6 randomized (shared U)",
    });

    // 3. Zhu & Duchi T_bin+ (eq. 18 deterministic)
    const t2 = performance.now();
    const zdCi = LootBets.confidenceInterval({
      sample: unit,
      delta,
      method: "zd",
    });
    rows.push({
      method: "zd-tbin-plus",
      lower: toOrig(zdCi.lower),
      upper: toOrig(zdCi.upper),
      width: (zdCi.upper - zdCi.lower) * span,
      elapsedMs: performance.now() - t2,
      note: "eq. (18) T_bin+ deterministic",
    });

    // 4. Student-t
    const t3 = performance.now();
    const tCi = LootBetsBenchmark.studentTInterval(unit, delta);
    rows.push({
      method: "student-t",
      lower: toOrig(tCi.lower),
      upper: toOrig(tCi.upper),
      width: (tCi.upper - tCi.lower) * span,
      elapsedMs: performance.now() - t3,
      note: "asymptotic/normal-assumption t interval",
    });

    // 5. Wilson (reuses cli/review.ts wilsonInterval)
    const t4 = performance.now();
    let unitSum = 0;
    for (const v of unit) unitSum += v;
    const zCrit = LootBetsRootFinder.ndtri(1 - delta / 2);
    const wCi = wilsonInterval(unitSum, unit.length, zCrit) ?? {
      low: 0,
      high: 1,
    };
    rows.push({
      method: "wilson",
      lower: toOrig(wCi.low),
      upper: toOrig(wCi.high),
      width: (wCi.high - wCi.low) * span,
      elapsedMs: performance.now() - t4,
      note: "cli/review.ts wilsonInterval (binomial score)",
    });

    // 6. Percentile bootstrap
    const t5 = performance.now();
    const bootCi = LootBetsBenchmark.percentileBootstrapInterval(
      unit,
      delta,
      bootstraps,
      seed,
    );
    rows.push({
      method: "percentile-bootstrap",
      lower: toOrig(bootCi.lower),
      upper: toOrig(bootCi.upper),
      width: (bootCi.upper - bootCi.lower) * span,
      elapsedMs: performance.now() - t5,
      note: `B=${bootstraps} mulberry32 resamples`,
    });

    return {
      n: input.values.length,
      delta,
      minBound: input.minBound,
      maxBound: input.maxBound,
      sampleMean,
      seed: draw.seed,
      u: draw.u,
      rows,
    };
  }

  public static async loadSettledRows(input: {
    readonly filePath: string;
    readonly gameField: string;
    readonly valueField: string;
  }): Promise<readonly SettledWagerRow[]> {
    LootBetsBenchmark.assertRealDatasetPath(input.filePath);
    const file = Bun.file(input.filePath);
    if (!(await file.exists())) {
      throw new LootBetsBenchmarkError(
        `Real settled dataset file not found: ${input.filePath}`,
      );
    }
    const text = (await file.text()).trim();
    if (text.length === 0) {
      throw new LootBetsBenchmarkError(
        `Dataset file is empty: ${input.filePath}`,
      );
    }

    const rawRecords: Record<string, unknown>[] = [];
    if (input.filePath.endsWith(".jsonl")) {
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const parsed: unknown = JSON.parse(trimmed);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed)
        ) {
          rawRecords.push(parsed as Record<string, unknown>);
        }
      }
    } else if (input.filePath.endsWith(".csv")) {
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const headerLine = lines[0];
      if (!headerLine) {
        throw new LootBetsBenchmarkError(
          `CSV missing header row: ${input.filePath}`,
        );
      }
      const headers = headerLine.split(",").map((h) => h.trim());
      for (let i = 1; i < lines.length; i++) {
        const cols = (lines[i] ?? "").split(",").map((c) => c.trim());
        const rec: Record<string, unknown> = {};
        for (let c = 0; c < headers.length; c++) {
          const key = headers[c];
          if (key) rec[key] = cols[c];
        }
        rawRecords.push(rec);
      }
    } else {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            typeof item === "object" &&
            item !== null &&
            !Array.isArray(item)
          ) {
            rawRecords.push(item as Record<string, unknown>);
          }
        }
      } else if (typeof parsed === "object" && parsed !== null) {
        const obj = parsed as Record<string, unknown>;
        const container =
          obj.rows ?? obj.wagers ?? obj.bets ?? obj.data ?? obj.LIST;
        if (!Array.isArray(container)) {
          throw new LootBetsBenchmarkError(
            `JSON object in ${input.filePath} must contain an array under rows, wagers, bets, data, or LIST.`,
          );
        }
        for (const item of container) {
          if (
            typeof item === "object" &&
            item !== null &&
            !Array.isArray(item)
          ) {
            rawRecords.push(item as Record<string, unknown>);
          }
        }
      }
    }

    const out: SettledWagerRow[] = [];
    for (let i = 0; i < rawRecords.length; i++) {
      const rec = rawRecords[i];
      if (!rec) continue;
      const rawGame = rec[input.gameField];
      const rawVal = rec[input.valueField];
      if (
        rawGame === undefined ||
        rawGame === null ||
        rawVal === undefined ||
        rawVal === null
      ) {
        throw new LootBetsBenchmarkError(
          `Row ${i} in ${input.filePath} is missing required fields "${input.gameField}" and/or "${input.valueField}".`,
        );
      }
      const numVal = typeof rawVal === "number" ? rawVal : Number(rawVal);
      if (!Number.isFinite(numVal)) {
        throw new LootBetsBenchmarkError(
          `Row ${i} in ${input.filePath} has non-numeric "${input.valueField}": ${String(rawVal)}`,
        );
      }
      out.push({ gameId: String(rawGame), value: numVal });
    }
    return out;
  }

  public static formatReport(
    agg: GameAggregatedSample,
    res: BenchmarkComparisonResult,
  ): string {
    const lines: string[] = [
      `LOOT-Bets Read-Only Width Benchmark (real settled data, 1 obs/game)`,
      `  raw_wagers=${agg.rawWagerCount}  independent_games=${agg.gameCount}  mean=${res.sampleMean.toFixed(6)}  delta=${res.delta}  bounds=[${res.minBound}, ${res.maxBound}]  seed=${res.seed}  U=${res.u.toFixed(6)}`,
      "",
      "method                | lower      | upper      | width      | ms     | note",
      "----------------------+------------+------------+------------+--------+----------------------------------------",
    ];
    for (const r of res.rows) {
      lines.push(
        `${r.method.padEnd(21)} | ${r.lower.toFixed(6).padStart(10)} | ${r.upper.toFixed(6).padStart(10)} | ${r.width.toFixed(6).padStart(10)} | ${r.elapsedMs.toFixed(2).padStart(6)} | ${r.note}`,
      );
    }
    return lines.join("\n") + "\n";
  }
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      "game-field": { type: "string", default: "gameId" },
      field: { type: "string", default: "clv" },
      min: { type: "string", default: "0" },
      max: { type: "string", default: "1" },
      delta: { type: "string", default: "0.05" },
      seed: { type: "string", default: "42" },
      bootstraps: { type: "string", default: "2000" },
    },
    strict: true,
  });

  if (!values.input) {
    throw new LootBetsBenchmarkError(
      "Missing --input <path> to a real settled wager dataset (JSON, JSONL, or CSV). Zero synthetic data allowed.",
    );
  }

  const rows = await LootBetsBenchmark.loadSettledRows({
    filePath: values.input,
    gameField: values["game-field"] ?? "gameId",
    valueField: values.field ?? "clv",
  });
  const agg = LootBetsBenchmark.aggregateByGame(rows);
  const comparison = LootBetsBenchmark.compareIntervalWidths({
    values: agg.values,
    minBound: Number(values.min ?? "0"),
    maxBound: Number(values.max ?? "1"),
    delta: Number(values.delta ?? "0.05"),
    seed: Number(values.seed ?? "42"),
    bootstraps: Number(values.bootstraps ?? "2000"),
  });
  process.stdout.write(LootBetsBenchmark.formatReport(agg, comparison));
}

if (import.meta.main) {
  runCli().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
