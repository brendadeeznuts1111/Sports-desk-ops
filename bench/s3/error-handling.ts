#!/usr/bin/env bun
/**
 * Offline benchmark for the S3 error classifier and synchronous presign signing.
 * No network: presign only constructs the URL and signature.
 *
 *   bun run bench/s3/error-handling.ts
 */

import { loadavg, release, type } from "node:os";

import { isS3Error, S3_ERROR_CODES } from "../../lib/r2_s3_client.ts";

const CLASSIFY_ITERATIONS = 2_000_000;
const PRESIGN_ITERATIONS = 10_000;

const synthetic = S3_ERROR_CODES.map((code) =>
  Object.assign(new Error(code), { code }),
);
const client = new Bun.S3Client({
  bucket: "bench",
  accessKeyId: "access",
  secretAccessKey: "secret",
  endpoint: "https://s3.us-east-1.amazonaws.com",
});

function measure(label: string, iterations: number, run: () => void): void {
  for (let index = 0; index < Math.min(iterations, 10_000); index++) run();
  const start = Bun.nanoseconds();
  for (let index = 0; index < iterations; index++) run();
  const elapsed = Bun.nanoseconds() - start;
  const nsPerOp = elapsed / iterations;
  console.log(
    JSON.stringify({
      label,
      iterations,
      elapsedMs: Number((elapsed / 1e6).toFixed(3)),
      nsPerOp: Number(nsPerOp.toFixed(2)),
      opsPerSec: Math.round(1e9 / nsPerOp),
      version: Bun.version,
      platform: process.platform,
      arch: process.arch,
      os: `${type()} ${release()}`,
      threads: navigator.hardwareConcurrency,
      loadAvg1: Number(loadavg()[0]!.toFixed(2)),
    }),
  );
}

let classifyIndex = 0;
measure("isS3Error(synthetic ERR_S3_*)", CLASSIFY_ITERATIONS, () => {
  isS3Error(synthetic[classifyIndex++ % synthetic.length]);
});
measure("S3Client.presign", PRESIGN_ITERATIONS, () => {
  client.presign("bench/object.txt", { expiresIn: 3600 });
});
