#!/usr/bin/env bun
/**
 * Measures the v1.4.4 JSC fast-path claims that are listed as operations in the release notes.
 * Run: bun run bench/bun/jit-1.4.4.ts
 *
 * This is a single-host sample, not a 1.4.3 baseline. Results record version/platform/os/threads.
 */

import { loadavg, release, type } from "node:os";

interface Row {
  readonly operation: string;
  readonly iterations: number;
  readonly elapsedMs: number;
  readonly nsPerOp: number;
  readonly version: string;
  readonly platform: string;
  readonly os: string;
  readonly threads: number;
  readonly loadAvg1: number;
}

function row(operation: string, iterations: number, run: () => void): Row {
  for (let index = 0; index < Math.min(iterations, 1000); index++) run();
  const start = Bun.nanoseconds();
  for (let index = 0; index < iterations; index++) run();
  const elapsed = Bun.nanoseconds() - start;
  return {
    operation,
    iterations,
    elapsedMs: Number((elapsed / 1e6).toFixed(2)),
    nsPerOp: Number((elapsed / iterations).toFixed(2)),
    version: Bun.version,
    platform: process.platform,
    os: `${type()} ${release()}`,
    threads: navigator.hardwareConcurrency,
    loadAvg1: Number(loadavg()[0]!.toFixed(2)),
  };
}

const rows: Row[] = [
  row("number.toLocaleString('en-US')", 100_000, () => {
    (1_234_567).toLocaleString("en-US");
  }),
  row("array build of 1,000,000 integers (Array.from)", 1, () => {
    const values = Array.from({ length: 1_000_000 }, (_, index) => index);
    if (values.length !== 1_000_000) throw new Error("array");
  }),
  row("for (const ch of 1,000,000 mixed chars)", 1, () => {
    let count = 0;
    for (const _ of "aé中".repeat(333_334)) count++;
    if (count === 0) throw new Error("string");
  }),
  row("new Array(3)", 1_000_000, () => {
    new Array(3);
  }),
  row("throw string / catch", 1_000_000, () => {
    try {
      throw "x";
    } catch {}
  }),
  row("throw new Error / catch", 1_000_000, () => {
    try {
      throw new Error("x");
    } catch {}
  }),
  row("new WeakMap + set", 1_000_000, () => {
    const map = new WeakMap<object, number>();
    map.set({}, 1);
  }),
];

for (const entry of rows) console.log(JSON.stringify(entry));
