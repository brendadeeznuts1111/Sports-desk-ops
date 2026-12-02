import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";

import {
  BUN_BENCHMARK_DOCS_URL,
  BUN_BENCHMARK_TIMING_APIS,
  BUN_BENCHMARK_TOOLS,
  BUN_BENCH_REPO_URL,
  BUN_MEMORY_DIAGNOSTIC_NOTES,
  BUN_MICROBENCHMARK_PRESETS,
  captureBenchmarkTimingSample,
  captureBunBenchmarkTelemetrySnapshot,
  captureMemoryBenchmarkSnapshot,
  computeBenchmarkStats,
  formatBenchmarkDurationNs,
  formatBytesCompact,
  runBuiltinMicrobenchmarkPreset,
  runMicrobenchmark,
} from "../packages/contracts/src/bun_benchmarking.ts";

describe("Bun benchmarking contracts, timing, JSC heap telemetry & UI", () => {
  test("documents upstream /bench repo, timing APIs, recommended tools, and autocannon caveat", () => {
    expect(BUN_BENCH_REPO_URL).toBe(
      "https://github.com/oven-sh/bun/tree/main/bench",
    );
    expect(BUN_BENCHMARK_DOCS_URL).toBe(
      "https://bun.com/docs/project/benchmarking",
    );

    expect(BUN_BENCHMARK_TIMING_APIS.map((a) => a.id)).toEqual([
      "performance-now",
      "bun-nanoseconds",
      "unix-timestamp-conversion",
    ]);
    expect(BUN_BENCHMARK_TOOLS.map((t) => t.id)).toEqual([
      "mitata",
      "bombardier",
      "oha",
      "http_load_test",
      "hyperfine",
      "autocannon-caveat",
    ]);
    expect(
      BUN_BENCHMARK_TOOLS.find((t) => t.id === "autocannon-caveat")
        ?.recommended,
    ).toBe(false);
    expect(BUN_MEMORY_DIAGNOSTIC_NOTES.length).toBeGreaterThanOrEqual(3);
  });

  test("captures Bun.nanoseconds() timing sample and Unix conversion via performance.timeOrigin", () => {
    const sample = captureBenchmarkTimingSample();

    expect(sample.timerSource).toBe("Bun.nanoseconds");
    expect(sample.bunNanoseconds).not.toBeNull();
    expect(sample.bunNanoseconds!).toBeGreaterThan(0);
    expect(sample.timeOriginMs).toBeGreaterThan(1_700_000_000_000);

    const expectedUnixMs =
      sample.timeOriginMs + sample.bunNanoseconds! / 1_000_000;
    expect(Math.abs(sample.unixTimestampMs - expectedUnixMs)).toBeLessThan(1);
    expect(sample.conversionFormula).toBe(
      "performance.timeOrigin + Bun.nanoseconds() / 1e6",
    );
    expect(Number.isNaN(Date.parse(sample.unixTimestampIso))).toBe(false);
  });

  test("formats durations and byte counts cleanly", () => {
    expect(formatBenchmarkDurationNs(42)).toBe("42 ns");
    expect(formatBenchmarkDurationNs(12_500)).toBe("12.50 µs");
    expect(formatBenchmarkDurationNs(3_500_000)).toBe("3.50 ms");
    expect(formatBenchmarkDurationNs(1_500_000_000)).toBe("1.500 s");

    expect(formatBytesCompact(512)).toBe("512 B");
    expect(formatBytesCompact(4096)).toBe("4.0 KB");
    expect(formatBytesCompact(5 * 1024 * 1024)).toBe("5.00 MB");
  });

  test("computes microbenchmark statistics and executes warmup + iterations under Bun.nanoseconds()", () => {
    const stats = computeBenchmarkStats(
      "sample",
      "Sample",
      [100, 200, 300, 400, 1000],
      "Bun.nanoseconds",
      10,
    );
    expect(stats.iterations).toBe(5);
    expect(stats.warmupIterations).toBe(10);
    expect(stats.minNs).toBe(100);
    expect(stats.medianNs).toBe(300);
    expect(stats.p75Ns).toBe(400);
    expect(stats.maxNs).toBe(1000);
    expect(stats.meanNs).toBe(400);
    expect(stats.opsPerSec).toBe(2_500_000);

    let calls = 0;
    const bench = runMicrobenchmark(
      {
        id: "loop",
        label: "String split",
        warmupIterations: 25,
        iterations: 120,
      },
      (i) => {
        calls += 1;
        return `tick-${i}`.split("-");
      },
    );
    expect(calls).toBe(145);
    expect(bench.timerSource).toBe("Bun.nanoseconds");
    expect(bench.minNs).toBeGreaterThan(0);
    expect(bench.minNs).toBeLessThanOrEqual(bench.medianNs);
    expect(bench.medianNs).toBeLessThanOrEqual(bench.p95Ns);
    expect(bench.p95Ns).toBeLessThanOrEqual(bench.p99Ns);
    expect(bench.p99Ns).toBeLessThanOrEqual(bench.maxNs);
    expect(bench.opsPerSec).toBeGreaterThan(0);

    for (const preset of BUN_MICROBENCHMARK_PRESETS) {
      const presetResult = runBuiltinMicrobenchmarkPreset(preset.id, {
        warmupIterations: 10,
        iterations: 50,
      });
      expect(presetResult.iterations).toBe(50);
      expect(presetResult.opsPerSec).toBeGreaterThan(0);
    }
  });

  test("captures dual-heap memory stats from real bun:jsc heapStats() and process.memoryUsage()", () => {
    const req = createRequire(import.meta.url);
    const jscMod = req("bun:jsc");
    const mem = captureMemoryBenchmarkSnapshot(jscMod);

    expect(mem.jsc.available).toBe(true);
    expect(mem.jsc.heapSizeBytes).toBeGreaterThan(0);
    expect(mem.jsc.heapCapacityBytes).toBeGreaterThan(0);
    expect(mem.jsc.objectCount).toBeGreaterThan(0);
    expect(mem.jsc.topObjectTypes.length).toBeGreaterThan(0);

    expect(mem.process.available).toBe(true);
    expect(mem.process.rssBytes).toBeGreaterThan(0);
    expect(mem.nonJsNativeBytes).toBeGreaterThanOrEqual(0);
  });
});
