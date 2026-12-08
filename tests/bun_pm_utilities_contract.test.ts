/**
 * @file tests/bun_pm_utilities_contract.test.ts
 * @description Pins the stable, read-only `bun pm` utilities used by operators.
 * No command here installs, packs, mutates the lockfile, or clears the cache.
 */

import { describe, expect, test } from "bun:test";

function pm(args: readonly string[]): {
  out: string;
  err: string;
  code: number | null;
} {
  const result = Bun.spawnSync([process.execPath, "pm", ...args], {
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    code: result.exitCode,
  };
}

describe("bun pm — read-only utility contract", () => {
  test("bin resolves the local and global node_modules/.bin paths", () => {
    const local = pm(["bin"]);
    expect(local.code).toBe(0);
    expect(local.out.trim().endsWith("/node_modules/.bin")).toBe(true);

    const global = pm(["bin", "-g"]);
    expect(global.code).toBe(0);
    expect(global.out.trim()).toContain("/.bun/bin");
  });

  test("hash, hash-string and hash-print expose three distinct diagnostics", () => {
    const hash = pm(["hash"]);
    expect(hash.code).toBe(0);
    expect(hash.out.trim()).toMatch(/^[0-9A-F-]+$/i);

    const string = pm(["hash-string"]);
    expect(string.code).toBe(0);
    expect(string.out).toContain("-- BEGIN SHA512/256(");
    expect(string.out).toContain("alphabetize(name)");

    const printed = pm(["hash-print"]);
    expect(printed.code).toBe(0);
    expect(printed.out.trim()).toMatch(/^[0-9A-F]+(-[0-9A-F]+){3}$/i);
  });

  test("ls reports the installed tree and honors --prod/--depth", () => {
    const all = pm(["ls", "--depth=0"]);
    const prod = pm(["ls", "--prod"]);
    expect(all.code).toBe(0);
    expect(prod.code).toBe(0);
    expect(all.out).toContain("node_modules");
    expect(prod.out).toContain("node_modules");
    const installed = (out: string): number =>
      Number(out.match(/\((\d+) installed\)/)?.[1] ?? "0");
    expect(installed(all.out)).toBeGreaterThan(installed(prod.out));

    const depth2 = pm(["ls", "--depth=2"]);
    expect(depth2.code).toBe(1);

    const production = pm(["ls", "--production"]);
    expect(production.out).toBe(prod.out);
    expect(pm(["ls", "--omit=dev"]).out).toBe(prod.out);

    const installedCount = (out: string): number =>
      Number(out.match(/\((\d+) installed\)/)?.[1] ?? "0");
    const full = pm(["ls"]);
    expect(
      installedCount(pm(["ls", "--omit=optional"]).out),
    ).toBeLessThanOrEqual(installedCount(full.out));
    expect(installedCount(pm(["ls", "--omit=peer"]).out)).toBeLessThan(
      installedCount(full.out),
    );
    const badOmit = pm(["ls", "--omit=dev,optional"]);
    expect(badOmit.code).toBe(1);
    expect(badOmit.err).toContain("invalid `omit` value: 'dev,optional'");

    const allTree = pm(["ls", "--all"]);
    expect(allTree.code).toBe(0);
    expect(allTree.out.split("\n")[0]).not.toContain("installed");

    const depth1 = pm(["ls", "--depth=1"]);
    expect(depth1.code).toBe(1);
    expect(depth1.err).toContain("only accepts 0");

    const missing = pm(["ls", "no-such-pkg-zz"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("no packages match: no-such-pkg-zz");

    const global = pm(["ls", "-g"]);
    expect(global.code).toBe(0);
    expect(global.out).toContain("/.bun/install/global node_modules");

    const list = Bun.spawnSync([process.execPath, "list"], {
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(list.exitCode).toBe(0);
    expect(list.stdout.toString().split("\n")[0]).toBe(all.out.split("\n")[0]);
  });

  test("cache path and cache mutations have a safe dry-run surface", () => {
    const cache = pm(["cache"]);
    expect(cache.code).toBe(0);
    expect(cache.out.trim().length).toBeGreaterThan(0);

    const remove = pm(["cache", "rm", "--dry-run"]);
    expect(remove.code).toBe(0);
    expect(remove.out).toContain("dry run: would delete");

    const prune = pm(["cache", "prune", "--dry-run", "--max-age", "0"]);
    expect(prune.code).toBe(0);
    expect(prune.out.length).toBeGreaterThan(0);
  });

  test("default-trusted and untrusted report the repo's lifecycle policy", () => {
    const trusted = pm(["default-trusted"]);
    expect(trusted.code).toBe(0);
    expect(trusted.out).toContain("Default trusted dependencies (");

    const untrusted = pm(["untrusted"]);
    expect(untrusted.code).toBe(0);
    expect(untrusted.out).toContain(
      "Found 0 untrusted dependencies with scripts.",
    );
  });
});
