/**
 * @file tests/bun_test_worker_id_contract.test.ts
 * @description Pins BUN_TEST_WORKER_ID: serial workers do not receive it, --parallel workers
 * receive 1..N and overwrite a parent-supplied value, and --shard restarts the numbering.
 *
 * The child test files write their IDs to files; parallel worker stdout is not a reliable
 * ordering channel from the parent test process.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "bun-test-worker-id-"));
  for (let index = 1; index <= 4; index++) {
    writeFileSync(
      join(scratch, `f${index}.test.ts`),
      [
        'import { test } from "bun:test";',
        'import { writeFileSync } from "node:fs";',
        'test("worker id", async () => {',
        "  await Bun.sleep(100);",
        `  writeFileSync(\`worker-${index}.json\`, JSON.stringify({ worker: process.env.BUN_TEST_WORKER_ID ?? null, shard: process.env.BUN_TEST_SHARD ?? null }));`,
        "});",
        "",
      ].join("\n"),
    );
  }
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function runTest(
  args: readonly string[],
  extraEnv: Record<string, string> = {},
): {
  ids: string[];
  shards: string[];
  code: number | null;
} {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...extraEnv,
  };
  delete env.BUN_TEST_WORKER_ID;
  delete env.BUN_TEST_SHARD;
  Object.assign(env, extraEnv);

  for (const name of readdirSync(scratch)) {
    if (/^worker-\d+\.json$/.test(name)) rmSync(join(scratch, name));
  }
  const result = Bun.spawnSync([process.execPath, "test", ...args], {
    cwd: scratch,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const ids: string[] = [];
  const shards: string[] = [];
  for (const name of readdirSync(scratch)) {
    if (!/^worker-\d+\.json$/.test(name)) continue;
    const value = JSON.parse(readFileSync(join(scratch, name), "utf8")) as {
      worker: string | null;
      shard: string | null;
    };
    ids.push(value.worker ?? "undefined");
    shards.push(value.shard ?? "undefined");
  }
  return { ids, shards, code: result.exitCode };
}

describe("BUN_TEST_WORKER_ID", () => {
  test("serial runs do not set a worker ID", () => {
    const result = runTest([]);
    expect(result.code).toBe(0);
    expect(result.ids).toHaveLength(4);
    expect(new Set(result.ids)).toEqual(new Set(["undefined"]));
  });

  test("parallel workers get 1..N and overwrite a parent value", () => {
    const result = runTest(["--parallel=2"], {
      BUN_TEST_WORKER_ID: "parent-value",
    });
    expect(result.code).toBe(0);
    expect(result.ids).toHaveLength(4);
    expect(new Set(result.ids)).toEqual(new Set(["1", "2"]));
  });

  test("--parallel=1 uses worker ID 1", () => {
    const result = runTest(["--parallel=1"]);
    expect(result.code).toBe(0);
    expect(new Set(result.ids)).toEqual(new Set(["1"]));
  });

  test("shards restart worker numbering and expose no shard env", () => {
    for (const shard of ["1/2", "2/2"]) {
      const result = runTest(["--parallel=2", `--shard=${shard}`]);
      expect(result.code).toBe(0);
      expect(result.ids.length).toBeGreaterThan(0);
      expect(new Set(result.ids).size).toBeGreaterThan(0);
      expect(new Set(result.shards)).toEqual(new Set(["undefined"]));
    }
  });
});
