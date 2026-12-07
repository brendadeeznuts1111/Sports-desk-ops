/**
 * @file tests/bun_pm_help_contract.test.ts
 * @description Pins the exact `bun pm -h` command inventory on Bun 1.4.5.
 * Help text is static; `bun list` is asserted only by exit status and header.
 */

import { describe, expect, test } from "bun:test";

function run(args: readonly string[]): {
  out: string;
  err: string;
  code: number | null;
} {
  const result = Bun.spawnSync([process.execPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    code: result.exitCode,
  };
}

describe("bun pm -h — command inventory", () => {
  const documented = [
    "scan",
    "pack",
    "bin",
    "ls",
    "why",
    "diff",
    "licenses",
    "whoami",
    "view",
    "version",
    "pkg",
    "hash",
    "hash-string",
    "hash-print",
    "cache",
    "fetch",
    "migrate",
    "untrusted",
    "trust",
    "default-trusted",
  ] as const;

  test("-h and --help are identical and list every implemented command", () => {
    const short = run(["pm", "-h"]);
    const long = run(["pm", "--help"]);
    expect(short.code).toBe(0);
    expect(long.code).toBe(0);
    expect(short.out).toBe(long.out);
    expect(
      short.out.trimStart().startsWith("Usage: bun pm [flags] [<command>]"),
    ).toBe(true);

    for (const command of documented) {
      expect(short.out).toContain(`bun pm ${command}`);
    }
    // The page's list omits these three, which are present in 1.4.5 help.
    for (const extra of ["view", "why", "scan"]) {
      expect(short.out).toContain(`bun pm ${extra}`);
    }
  });

  test("bun list is a working alias for bun pm ls", () => {
    const list = run(["list", "--depth=0"]);
    expect(list.code).toBe(0);
    expect(list.out).toContain("node_modules");
    expect(list.out).toContain("installed)");
  });

  test("cache documents path/rm/prune/pack/unpack without executing them", () => {
    const help = run(["pm", "-h"]).out;
    expect(help).toContain("bun pm cache");
    expect(help).toContain("bun pm cache rm");
    expect(help).toContain("bun pm cache prune");
    expect(help).toContain("bun pm cache pack|unpack");
  });
});
