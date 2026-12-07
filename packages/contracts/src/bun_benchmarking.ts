/**
 * Bun Benchmarking, High-Resolution Timing & Dual-Heap (`bun:jsc`) Memory Contracts.
 *
 * Implements cross-runtime (Bun + Node + Browser) utilities and reference metadata aligned with
 * https://bun.com/docs/project/benchmarking:
 * - Measuring time via `performance.now()` and `Bun.nanoseconds()` + `performance.timeOrigin`
 * - Recommended benchmarking tools (`mitata`, `bombardier`, `oha`, `http_load_test`, `hyperfine`,
 *   and why Node-based load generators like `autocannon` bottleneck on the client)
 * - Dual-heap memory architecture (JSC JavaScript heap via `bun:jsc` `heapStats()` vs native RSS)
 * - Statistical microbenchmark runner with warmup iterations and percentiles (`p75`, `p95`, `p99`)
 */

export const BUN_BENCH_REPO_URL =
  "https://github.com/oven-sh/bun/tree/main/bench" as const;
export const BUN_BENCHMARK_DOCS_URL =
  "https://bun.com/docs/project/benchmarking" as const;

export type BenchmarkTimerSource = "Bun.nanoseconds" | "performance.now";

export type BenchmarkToolCategory =
  "microbenchmark" | "http-load" | "cli-script" | "caveat";

export interface BunBenchmarkToolSpec {
  readonly id: string;
  readonly name: string;
  readonly category: BenchmarkToolCategory;
  readonly categoryLabel: string;
  readonly command: string;
  readonly summary: string;
  readonly recommended: boolean;
}

export interface BunBenchmarkTimingApiSpec {
  readonly id: string;
  readonly api: string;
  readonly resolution: string;
  readonly purpose: string;
  readonly snippet: string;
}

export interface BunMemoryDiagnosticNote {
  readonly id: string;
  readonly title: string;
  readonly api: string;
  readonly summary: string;
}

export interface BunBenchmarkTimingSample {
  readonly timerSource: BenchmarkTimerSource;
  readonly bunNanoseconds: number | null;
  readonly performanceNowMs: number;
  readonly timeOriginMs: number;
  readonly unixTimestampMs: number;
  readonly unixTimestampIso: string;
  readonly conversionFormula: string;
}

export interface ObjectTypeCountEntry {
  readonly type: string;
  readonly count: number;
}

export interface JscHeapStatsSummary {
  readonly available: boolean;
  readonly heapSizeBytes: number;
  readonly heapCapacityBytes: number;
  readonly extraMemorySizeBytes: number;
  readonly objectCount: number;
  readonly protectedObjectCount: number;
  readonly globalObjectCount: number;
  readonly protectedGlobalObjectCount: number;
  readonly topObjectTypes: readonly ObjectTypeCountEntry[];
}

export interface ProcessMemoryUsageSummary {
  readonly available: boolean;
  readonly rssBytes: number;
  readonly heapTotalBytes: number;
  readonly heapUsedBytes: number;
  readonly externalBytes: number;
  readonly arrayBuffersBytes: number;
}

export interface BunMemoryBenchmarkSnapshot {
  readonly jsc: JscHeapStatsSummary;
  readonly process: ProcessMemoryUsageSummary;
  readonly nonJsNativeBytes: number;
  readonly jsShareOfRssPct: number | null;
}

export interface BunBenchmarkTelemetrySnapshot {
  readonly source:
    | "bun-in-process"
    | "bun-binary-probe"
    | "node-fallback"
    | "browser-fallback";
  readonly timing: BunBenchmarkTimingSample;
  readonly memory: BunMemoryBenchmarkSnapshot;
  readonly capturedAtIso: string;
}

export interface MicrobenchmarkStats {
  readonly id: string;
  readonly label: string;
  readonly timerSource: BenchmarkTimerSource;
  readonly warmupIterations: number;
  readonly iterations: number;
  readonly totalNs: number;
  readonly minNs: number;
  readonly maxNs: number;
  readonly meanNs: number;
  readonly medianNs: number;
  readonly p75Ns: number;
  readonly p95Ns: number;
  readonly p99Ns: number;
  readonly stdDevNs: number;
  readonly opsPerSec: number;
}

export type BuiltinMicrobenchmarkPresetId =
  "json-roundtrip" | "escape-html" | "semver-order" | "uuid-v7";

export interface BuiltinMicrobenchmarkPresetSpec {
  readonly id: BuiltinMicrobenchmarkPresetId;
  readonly label: string;
  readonly description: string;
  readonly defaultIterations: number;
  readonly defaultWarmup: number;
}

export const BUN_BENCHMARK_TIMING_APIS: readonly BunBenchmarkTimingApiSpec[] = [
  {
    id: "performance-now",
    api: "performance.now()",
    resolution: "Sub-millisecond (float ms)",
    purpose:
      "Web-standard high-resolution timer returning milliseconds elapsed since the process or page timeOrigin.",
    snippet:
      "const start = performance.now();\n// work...\nconst elapsedMs = performance.now() - start;",
  },
  {
    id: "bun-nanoseconds",
    api: "Bun.nanoseconds()",
    resolution: "Nanosecond integer (ns)",
    purpose:
      "Returns monotonic nanoseconds elapsed since the Bun process started—ideal for tight microbenchmark loops.",
    snippet:
      "const startNs = Bun.nanoseconds();\n// work...\nconst elapsedNs = Bun.nanoseconds() - startNs;",
  },
  {
    id: "unix-timestamp-conversion",
    api: "performance.timeOrigin + Bun.nanoseconds() / 1e6",
    resolution: "Nanosecond-offset epoch ms",
    purpose:
      "Converts `Bun.nanoseconds()` relative uptime into a high-precision Unix epoch timestamp using `performance.timeOrigin`.",
    snippet: "const unixMs = performance.timeOrigin + Bun.nanoseconds() / 1e6;",
  },
];

export const BUN_BENCHMARK_TOOLS: readonly BunBenchmarkToolSpec[] = [
  {
    id: "mitata",
    name: "mitata",
    category: "microbenchmark",
    categoryLabel: "Microbenchmarks",
    command: "bun add -d mitata && bun bench/suite.ts",
    summary:
      "Evan Wallace's statistical microbenchmarking harness with automatic JIT warmup, GC compensation, and percentile plots (used in Bun's /bench suite).",
    recommended: true,
  },
  {
    id: "bombardier",
    name: "bombardier",
    category: "http-load",
    categoryLabel: "HTTP Benchmarking",
    command: "bombardier -c 256 -d 10s http://localhost:3000/api/health",
    summary:
      "Go fasthttp-based HTTP load generator capable of saturating native `Bun.serve()` throughput across concurrent connections.",
    recommended: true,
  },
  {
    id: "oha",
    name: "oha",
    category: "http-load",
    categoryLabel: "HTTP Benchmarking",
    command: "oha -z 10s -c 128 http://localhost:3000/api/health",
    summary:
      "Rust Tokio/Hyper HTTP load tester with live terminal latency histogram and status code breakdown.",
    recommended: true,
  },
  {
    id: "http_load_test",
    name: "http_load_test",
    category: "http-load",
    categoryLabel: "HTTP Benchmarking",
    command:
      "bun run http_load_test --connections 256 --duration 10s http://localhost:3000",
    summary:
      "High-throughput native HTTP load driver recommended for measuring `Bun.serve()` and full-stack server ceilings.",
    recommended: true,
  },
  {
    id: "hyperfine",
    name: "hyperfine",
    category: "cli-script",
    categoryLabel: "Scripts & CLI Commands",
    command: "hyperfine --warmup 3 'bun run script.ts' 'node script.mjs'",
    summary:
      "Command-line benchmarking tool for measuring end-to-end startup and execution latency across multiple warmup runs.",
    recommended: true,
  },
  {
    id: "autocannon-caveat",
    name: "autocannon (avoid)",
    category: "caveat",
    categoryLabel: "Client Bottleneck Warning",
    command: "# Avoid autocannon when load-testing Bun.serve()",
    summary:
      "Node.js-based HTTP load generators often saturate the client event loop before reaching Bun's server throughput limit.",
    recommended: false,
  },
];

export const BUN_MEMORY_DIAGNOSTIC_NOTES: readonly BunMemoryDiagnosticNote[] = [
  {
    id: "dual-heap",
    title: "Dual-Heap Architecture (JS + Native)",
    api: "process.memoryUsage().rss vs bun:jsc heapSize",
    summary:
      "Bun maintains two separate memory pools: the JavaScriptCore (JSC) GC heap for JS objects/strings and native allocators for Zig/C++ buffers, sockets, and SQLite. Measuring RSS alone conflates native allocations with JS heap retention.",
  },
  {
    id: "jsc-heap-stats",
    title: "Inspecting the JSC Runtime Heap",
    api: 'import { heapStats } from "bun:jsc"',
    summary:
      "`heapStats()` exposes `heapSize`, `heapCapacity`, `extraMemorySize`, `objectCount`, `protectedObjectCount`, `globalObjectCount`, and per-class `objectTypeCounts` without triggering a full stop-the-world snapshot.",
  },
  {
    id: "bench-directory",
    title: "Upstream Bun Runtime Benchmarks",
    api: "github.com/oven-sh/bun/tree/main/bench",
    summary:
      "Reference benchmarks for `Bun.serve()`, `bun:sqlite`, file I/O, hashing, and runtime primitives are published in the `/bench` directory of the `oven-sh/bun` repository.",
  },
];

export const BUN_MICROBENCHMARK_PRESETS: readonly BuiltinMicrobenchmarkPresetSpec[] =
  [
    {
      id: "json-roundtrip",
      label: "JSON Parse + Stringify",
      description:
        "Measures structured ticket-payload JSON serialization & deserialization per iteration.",
      defaultIterations: 400,
      defaultWarmup: 60,
    },
    {
      id: "escape-html",
      label: "Bun.escapeHTML / Entity Escaping",
      description:
        "Measures XSS HTML escaping on operator log strings (native SIMD under Bun).",
      defaultIterations: 600,
      defaultWarmup: 80,
    },
    {
      id: "semver-order",
      label: "Semver Ordering",
      description:
        "Measures prerelease-aware semver comparison (`Bun.semver.order` or pure-TS).",
      defaultIterations: 500,
      defaultWarmup: 60,
    },
    {
      id: "uuid-v7",
      label: "UUIDv7 Minting",
      description: "Measures monotonic RFC 9562 UUIDv7 generation throughput.",
      defaultIterations: 400,
      defaultWarmup: 60,
    },
  ];

interface BunNanosecondsProvider {
  readonly nanoseconds?: () => number;
  readonly escapeHTML?: (value: string) => string;
  readonly semver?: { readonly order?: (a: string, b: string) => number };
  readonly randomUUIDv7?: (encoding?: "hex", timestamp?: number) => string;
}

function getBunRuntimeNamespace(): BunNanosecondsProvider | null {
  const raw = (globalThis as Record<string, unknown>).Bun;
  if (!raw || typeof raw !== "object") return null;
  return raw as BunNanosecondsProvider;
}

function readTimestampOriginMs(): number {
  if (
    typeof performance !== "undefined" &&
    typeof performance.timeOrigin === "number"
  ) {
    return performance.timeOrigin;
  }
  return (
    Date.now() - (typeof performance !== "undefined" ? performance.now() : 0)
  );
}

function readHighResNowNs(): {
  readonly timerSource: BenchmarkTimerSource;
  readonly ns: number;
} {
  const bunNs = getBunRuntimeNamespace()?.nanoseconds;
  if (typeof bunNs === "function") {
    try {
      const value = bunNs();
      if (typeof value === "number" && Number.isFinite(value)) {
        return { timerSource: "Bun.nanoseconds", ns: value };
      }
    } catch {
      // ignore: Bun.nanoseconds unavailable; fall back to performance.now()
    }
  }
  const ms =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  return { timerSource: "performance.now", ns: ms * 1_000_000 };
}

/** Captures live `Bun.nanoseconds()`, `performance.now()`, and `timeOrigin` Unix conversion. */
export function captureBenchmarkTimingSample(): BunBenchmarkTimingSample {
  const bunNsFn = getBunRuntimeNamespace()?.nanoseconds;
  let bunNanoseconds: number | null = null;
  if (typeof bunNsFn === "function") {
    try {
      const v = bunNsFn();
      if (typeof v === "number" && Number.isFinite(v)) {
        bunNanoseconds = v;
      }
    } catch {
      bunNanoseconds = null;
    }
  }

  const performanceNowMs =
    typeof performance !== "undefined" ? performance.now() : 0;
  const timeOriginMs = readTimestampOriginMs();
  const timerSource: BenchmarkTimerSource =
    bunNanoseconds !== null ? "Bun.nanoseconds" : "performance.now";
  const unixTimestampMs =
    bunNanoseconds !== null
      ? timeOriginMs + bunNanoseconds / 1_000_000
      : timeOriginMs + performanceNowMs;

  return {
    timerSource,
    bunNanoseconds,
    performanceNowMs: Number(performanceNowMs.toFixed(4)),
    timeOriginMs: Number(timeOriginMs.toFixed(4)),
    unixTimestampMs: Number(unixTimestampMs.toFixed(4)),
    unixTimestampIso: new Date(Math.floor(unixTimestampMs)).toISOString(),
    conversionFormula:
      bunNanoseconds !== null
        ? "performance.timeOrigin + Bun.nanoseconds() / 1e6"
        : "performance.timeOrigin + performance.now()",
  };
}

export function formatBenchmarkDurationNs(ns: number): string {
  if (!Number.isFinite(ns) || ns < 0) return "0 ns";
  if (ns < 1_000) return `${ns.toFixed(0)} ns`;
  if (ns < 1_000_000) return `${(ns / 1_000).toFixed(2)} µs`;
  if (ns < 1_000_000_000) return `${(ns / 1_000_000).toFixed(2)} ms`;
  return `${(ns / 1_000_000_000).toFixed(3)} s`;
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function percentileFromSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx]!;
}

export function computeBenchmarkStats(
  id: string,
  label: string,
  samplesNs: readonly number[],
  timerSource: BenchmarkTimerSource,
  warmupIterations = 0,
): MicrobenchmarkStats {
  if (samplesNs.length === 0) {
    return {
      id,
      label,
      timerSource,
      warmupIterations,
      iterations: 0,
      totalNs: 0,
      minNs: 0,
      maxNs: 0,
      meanNs: 0,
      medianNs: 0,
      p75Ns: 0,
      p95Ns: 0,
      p99Ns: 0,
      stdDevNs: 0,
      opsPerSec: 0,
    };
  }

  const sanitized = samplesNs.map((n) =>
    Number.isFinite(n) && n >= 0 ? n : 0,
  );
  const sorted = [...sanitized].sort((a, b) => a - b);
  let totalNs = 0;
  for (const n of sorted) totalNs += n;
  const meanNs = totalNs / sorted.length;

  let varianceSum = 0;
  for (const n of sorted) {
    const diff = n - meanNs;
    varianceSum += diff * diff;
  }
  const stdDevNs = Math.sqrt(varianceSum / sorted.length);
  const effectiveMeanNs = Math.max(meanNs, 1);

  return {
    id,
    label,
    timerSource,
    warmupIterations,
    iterations: sorted.length,
    totalNs: Number(totalNs.toFixed(2)),
    minNs: Number(sorted[0]!.toFixed(2)),
    maxNs: Number(sorted[sorted.length - 1]!.toFixed(2)),
    meanNs: Number(meanNs.toFixed(2)),
    medianNs: Number(percentileFromSorted(sorted, 50).toFixed(2)),
    p75Ns: Number(percentileFromSorted(sorted, 75).toFixed(2)),
    p95Ns: Number(percentileFromSorted(sorted, 95).toFixed(2)),
    p99Ns: Number(percentileFromSorted(sorted, 99).toFixed(2)),
    stdDevNs: Number(stdDevNs.toFixed(2)),
    opsPerSec: Math.round(1_000_000_000 / effectiveMeanNs),
  };
}

export interface RunMicrobenchmarkOptions {
  readonly id: string;
  readonly label: string;
  readonly warmupIterations?: number | undefined;
  readonly iterations?: number | undefined;
}

/**
 * Executes a synchronous microbenchmark loop using `Bun.nanoseconds()` when running under Bun
 * (falling back to `performance.now()` in browsers/Node).
 */
export function runMicrobenchmark(
  options: RunMicrobenchmarkOptions,
  fn: (iterationIndex: number) => unknown,
): MicrobenchmarkStats {
  const warmup = Math.max(
    0,
    Math.min(2_000, Math.floor(options.warmupIterations ?? 50)),
  );
  const iterations = Math.max(
    1,
    Math.min(10_000, Math.floor(options.iterations ?? 300)),
  );

  for (let i = 0; i < warmup; i += 1) {
    fn(i);
  }

  const samplesNs: number[] = [];
  let timerSource: BenchmarkTimerSource = "performance.now";

  for (let i = 0; i < iterations; i += 1) {
    const t0 = readHighResNowNs();
    fn(i);
    const t1 = readHighResNowNs();
    timerSource = t1.timerSource;
    samplesNs.push(Math.max(1, t1.ns - t0.ns));
  }

  return computeBenchmarkStats(
    options.id,
    options.label,
    samplesNs,
    timerSource,
    warmup,
  );
}

const SAMPLE_JSON_PAYLOAD = JSON.stringify({
  desk: "risk-alpha",
  window: "15m",
  bets: [
    { id: "w_101", sport: "NFL", stake: 2500, odds: -110, hedged: false },
    { id: "w_102", sport: "NBA", stake: 1200, odds: +135, hedged: true },
  ],
});

const SAMPLE_HTML_STRINGS = [
  '<script>alert("xss")</script> & ticket="W-904" status=\'OPEN\'',
  "Agent <Alpha> & SubConduit 'North' settled > 0",
] as const;

export function runBuiltinMicrobenchmarkPreset(
  presetId: BuiltinMicrobenchmarkPresetId,
  overrides?: {
    readonly warmupIterations?: number;
    readonly iterations?: number;
  },
): MicrobenchmarkStats {
  const preset =
    BUN_MICROBENCHMARK_PRESETS.find((p) => p.id === presetId) ??
    BUN_MICROBENCHMARK_PRESETS[0]!;
  const bunNs = getBunRuntimeNamespace();
  let sink = 0;

  const warmupIterations = overrides?.warmupIterations ?? preset.defaultWarmup;
  const iterations = overrides?.iterations ?? preset.defaultIterations;

  switch (preset.id) {
    case "json-roundtrip":
      return runMicrobenchmark(
        { id: preset.id, label: preset.label, warmupIterations, iterations },
        (i) => {
          const parsed = JSON.parse(SAMPLE_JSON_PAYLOAD) as {
            readonly bets: readonly unknown[];
          };
          const serialized = JSON.stringify(parsed);
          sink ^= serialized.length + i;
        },
      );

    case "escape-html": {
      const escapeFn =
        typeof bunNs?.escapeHTML === "function"
          ? bunNs.escapeHTML
          : (raw: string) =>
              raw
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;")
                .replace(/'/g, "&#x27;");
      return runMicrobenchmark(
        { id: preset.id, label: preset.label, warmupIterations, iterations },
        (i) => {
          const escaped = escapeFn(
            SAMPLE_HTML_STRINGS[i % SAMPLE_HTML_STRINGS.length]!,
          );
          sink ^= escaped.length;
        },
      );
    }

    case "semver-order": {
      const orderFn =
        typeof bunNs?.semver?.order === "function"
          ? bunNs.semver.order
          : (a: string, b: string) => a.localeCompare(b);
      return runMicrobenchmark(
        { id: preset.id, label: preset.label, warmupIterations, iterations },
        (i) => {
          const cmp = orderFn(
            i % 2 === 0 ? "1.4.2-canary.1" : "1.4.1",
            "1.4.2",
          );
          sink ^= cmp;
        },
      );
    }

    case "uuid-v7": {
      const uuidFn =
        typeof bunNs?.randomUUIDv7 === "function"
          ? () => bunNs.randomUUIDv7!("hex")
          : () =>
              `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
      return runMicrobenchmark(
        { id: preset.id, label: preset.label, warmupIterations, iterations },
        () => {
          const id = uuidFn();
          sink ^= id.length;
        },
      );
    }
  }

  void sink;
}

/**
 * Captures dual-heap memory telemetry:
 * - JavaScriptCore heap metrics from `bun:jsc` `heapStats()` when passed
 * - Process memory metrics (`rss`, `heapTotal`, `heapUsed`, `external`, `arrayBuffers`)
 */
export function captureMemoryBenchmarkSnapshot(
  jscModule?: unknown,
): BunMemoryBenchmarkSnapshot {
  let jsc: JscHeapStatsSummary = {
    available: false,
    heapSizeBytes: 0,
    heapCapacityBytes: 0,
    extraMemorySizeBytes: 0,
    objectCount: 0,
    protectedObjectCount: 0,
    globalObjectCount: 0,
    protectedGlobalObjectCount: 0,
    topObjectTypes: [],
  };

  const jscRecord =
    jscModule && typeof jscModule === "object"
      ? (jscModule as { heapStats?: () => unknown })
      : null;
  if (jscRecord && typeof jscRecord.heapStats === "function") {
    try {
      const raw = jscRecord.heapStats() as Record<string, unknown> | null;
      if (raw && typeof raw === "object") {
        const rawTypes = raw.objectTypeCounts;
        const topObjectTypes: ObjectTypeCountEntry[] =
          rawTypes && typeof rawTypes === "object"
            ? Object.entries(rawTypes as Record<string, unknown>)
                .filter(
                  (entry): entry is [string, number] =>
                    typeof entry[1] === "number",
                )
                .sort((a, b) => b[1] - a[1])
                .slice(0, 8)
                .map(([type, count]) => ({ type, count }))
            : [];

        jsc = {
          available: true,
          heapSizeBytes: Number(raw.heapSize ?? 0) || 0,
          heapCapacityBytes: Number(raw.heapCapacity ?? 0) || 0,
          extraMemorySizeBytes: Number(raw.extraMemorySize ?? 0) || 0,
          objectCount: Number(raw.objectCount ?? 0) || 0,
          protectedObjectCount: Number(raw.protectedObjectCount ?? 0) || 0,
          globalObjectCount: Number(raw.globalObjectCount ?? 0) || 0,
          protectedGlobalObjectCount:
            Number(raw.protectedGlobalObjectCount ?? 0) || 0,
          topObjectTypes,
        };
      }
    } catch {
      // ignore: bun:jsc heapStats unavailable; retain default fallback
    }
  }

  let procMem: ProcessMemoryUsageSummary = {
    available: false,
    rssBytes: 0,
    heapTotalBytes: 0,
    heapUsedBytes: 0,
    externalBytes: 0,
    arrayBuffersBytes: 0,
  };

  const proc = (globalThis as Record<string, unknown>).process as
    { readonly memoryUsage?: () => Record<string, unknown> } | undefined;
  if (proc && typeof proc.memoryUsage === "function") {
    try {
      const usage = proc.memoryUsage();
      procMem = {
        available: true,
        rssBytes: Number(usage.rss ?? 0) || 0,
        heapTotalBytes: Number(usage.heapTotal ?? 0) || 0,
        heapUsedBytes: Number(usage.heapUsed ?? 0) || 0,
        externalBytes: Number(usage.external ?? 0) || 0,
        arrayBuffersBytes: Number(usage.arrayBuffers ?? 0) || 0,
      };
    } catch {
      // ignore: process.memoryUsage unavailable in browser or restricted runtime
    }
  }

  const activeJsHeapBytes = jsc.available
    ? jsc.heapSizeBytes
    : procMem.heapUsedBytes;
  const nonJsNativeBytes =
    procMem.available && procMem.rssBytes > 0
      ? Math.max(0, procMem.rssBytes - activeJsHeapBytes)
      : 0;
  const jsShareOfRssPct =
    procMem.available && procMem.rssBytes > 0
      ? Number(((activeJsHeapBytes / procMem.rssBytes) * 100).toFixed(1))
      : null;

  return {
    jsc,
    process: procMem,
    nonJsNativeBytes,
    jsShareOfRssPct,
  };
}

export function captureBunBenchmarkTelemetrySnapshot(
  jscModule?: unknown,
  sourceOverride?: BunBenchmarkTelemetrySnapshot["source"],
): BunBenchmarkTelemetrySnapshot {
  const g = globalThis as Record<string, unknown>;
  const hasBun = Boolean(g.Bun && typeof g.Bun === "object");
  const proc = g.process as
    { readonly versions?: { readonly node?: string } } | undefined;
  const source: BunBenchmarkTelemetrySnapshot["source"] =
    sourceOverride ??
    (hasBun
      ? "bun-in-process"
      : proc?.versions?.node
        ? "node-fallback"
        : "browser-fallback");

  return {
    source,
    timing: captureBenchmarkTimingSample(),
    memory: captureMemoryBenchmarkSnapshot(jscModule),
    capturedAtIso: new Date().toISOString(),
  };
}
