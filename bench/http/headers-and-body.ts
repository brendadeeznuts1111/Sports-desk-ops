#!/usr/bin/env bun
/**
 * Offline samples for the v1.4.4 Headers iteration and in-memory Response body claims.
 * Run: bun run bench/http/headers-and-body.ts
 */

import { loadavg, release, type } from "node:os";

interface Row {
  readonly operation: string;
  readonly iterations: number;
  readonly bestSampledMs: number;
  readonly nsPerOp: number;
  readonly version: string;
  readonly platform: string;
  readonly os: string;
  readonly threads: number;
  readonly loadAvg1: number;
}

const SAMPLES = 7;

function host(): Pick<
  Row,
  "version" | "platform" | "os" | "threads" | "loadAvg1"
> {
  return {
    version: Bun.version,
    platform: process.platform,
    os: `${type()} ${release()}`,
    threads: navigator.hardwareConcurrency,
    loadAvg1: Number(loadavg()[0]!.toFixed(2)),
  };
}

function measure(
  operation: string,
  iterations: number,
  run: () => number,
): Row {
  let sink = 0;
  for (let index = 0; index < Math.min(iterations, 1000); index++)
    sink += run();
  let bestMs = Infinity;
  for (let sample = 0; sample < SAMPLES; sample++) {
    const start = Bun.nanoseconds();
    for (let index = 0; index < iterations; index++) sink += run();
    bestMs = Math.min(bestMs, (Bun.nanoseconds() - start) / 1e6);
  }
  if (sink === 0) throw new Error(`${operation} measured nothing`);
  return {
    operation,
    iterations,
    bestSampledMs: Number(bestMs.toFixed(4)),
    nsPerOp: Number(((bestMs * 1e6) / iterations).toFixed(2)),
    ...host(),
  };
}

async function measureAsync(
  operation: string,
  iterations: number,
  run: () => Promise<number>,
): Promise<Row> {
  let sink = 0;
  for (let index = 0; index < Math.min(iterations, 100); index++)
    sink += await run();
  let bestMs = Infinity;
  for (let sample = 0; sample < SAMPLES; sample++) {
    const start = Bun.nanoseconds();
    for (let index = 0; index < iterations; index++) sink += await run();
    bestMs = Math.min(bestMs, (Bun.nanoseconds() - start) / 1e6);
  }
  if (sink === 0) throw new Error(`${operation} measured nothing`);
  return {
    operation,
    iterations,
    bestSampledMs: Number(bestMs.toFixed(4)),
    nsPerOp: Number(((bestMs * 1e6) / iterations).toFixed(2)),
    ...host(),
  };
}

function headers(count: number, prefix = "x"): Headers {
  const value = new Headers();
  for (let index = 0; index < count; index++)
    value.set(`${prefix}-${index}`, `v${index}`);
  return value;
}

const three = headers(3);
const fourteen = headers(14);
const custom = headers(14, "x-custom");

const rows: Row[] = [
  measure("for...of, 3 headers", 200_000, () => {
    let total = 0;
    for (const [name, value] of three) total += name.length + value.length;
    return total;
  }),
  measure("for...of, 14 headers", 100_000, () => {
    let total = 0;
    for (const [name, value] of fourteen) total += name.length + value.length;
    return total;
  }),
  measure("for...of, 14 custom X- headers", 100_000, () => {
    let total = 0;
    for (const [name, value] of custom) total += name.length + value.length;
    return total;
  }),
  measure("headers.forEach(), 14 headers", 100_000, () => {
    let total = 0;
    fourteen.forEach((value, name) => {
      total += value.length + name.length;
    });
    return total;
  }),
  measure(
    "[...headers.keys()], 14 headers",
    100_000,
    () => [...fourteen.keys()].length,
  ),
  measure(
    "[...headers.values()], 14 headers",
    100_000,
    () => [...fourteen.values()].length,
  ),
  measure("Object.fromEntries(headers), 14 headers", 100_000, () => {
    const entries = Object.fromEntries(fourteen);
    return Object.keys(entries).length;
  }),
];

for (const size of [100, 4 * 1024, 16 * 1024, 64 * 1024, 1024 * 1024]) {
  const body = "x".repeat(size);
  rows.push(
    await measureAsync(
      `new Response(string).body ${size} B`,
      size >= 1024 * 1024 ? 20 : 500,
      async () => {
        const reader = new Response(body).body!.getReader();
        let bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value?.byteLength ?? 0;
        }
        return bytes;
      },
    ),
  );
}

for (const entry of rows) console.log(JSON.stringify(entry));
