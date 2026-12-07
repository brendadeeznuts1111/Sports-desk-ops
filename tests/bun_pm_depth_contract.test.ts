/**
 * @file tests/bun_pm_depth_contract.test.ts
 * @description Separates the `bun pm ls --depth` contract from the broader utility suite.
 * Only `--depth=0` (the default) is accepted on Bun 1.4.5.
 */

import { describe, expect, test } from "bun:test";

function pmLs(args: readonly string[]): {
  out: string;
  err: string;
  code: number | null;
} {
  const result = Bun.spawnSync([process.execPath, "pm", "ls", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    code: result.exitCode,
  };
}

describe("bun pm ls --depth", () => {
  test("depth 0 is accepted as the direct-dependency default", () => {
    const result = pmLs(["--depth=0"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("node_modules");
  });

  test("depth 1 and depth 2 are rejected with the documented message", () => {
    for (const depth of ["1", "2"]) {
      const result = pmLs([`--depth=${depth}`]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("only accepts 0");
    }
  });

  test("a bare --depth is a usage error", () => {
    const result = pmLs(["--depth"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("Usage: bun pm");
  });
});
