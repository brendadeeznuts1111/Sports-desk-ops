/**
 * @file tests/bun_pm_licenses_contract.test.ts
 * @description Pins the repo-relevant `bun pm licenses` surface on Bun 1.4.5.
 * Dynamic package counts are not asserted; the shape and the dev/prod split are.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function licenses(
  args: readonly string[],
  cwd: string = process.cwd(),
): {
  out: string;
  err: string;
  code: number | null;
} {
  const result = Bun.spawnSync([process.execPath, "pm", "licenses", ...args], {
    cwd,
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

describe("bun pm licenses — command contract", () => {
  test("--json is keyed by license and carries per-package paths and metadata", () => {
    const result = licenses(["--json", "--prod"]);
    expect(result.code).toBe(0);
    const groups = JSON.parse(result.out) as Record<
      string,
      Array<{
        name: string;
        versions: string[];
        paths: string[];
        license: string;
        author?: string;
        description?: string;
        homepage?: string;
      }>
    >;
    const entries = Object.values(groups).flat();
    expect(entries.length).toBeGreaterThan(0);
    for (const [license, packages] of Object.entries(groups)) {
      expect(Array.isArray(packages)).toBe(true);
      for (const pkg of packages) {
        expect(typeof pkg.name).toBe("string");
        expect(Array.isArray(pkg.versions)).toBe(true);
        expect(Array.isArray(pkg.paths)).toBe(true);
        expect(pkg.license).toBe(license);
      }
    }
    expect(entries.some((pkg) => pkg.author !== undefined)).toBe(true);
    expect(entries.some((pkg) => pkg.description !== undefined)).toBe(true);
  });

  test("the ls alias and the --prod/--dev split are reflected in human output", () => {
    const all = licenses([]);
    const alias = licenses(["ls"]);
    expect(all.code).toBe(0);
    expect(alias.code).toBe(0);
    const withoutTiming = (out: string): string =>
      out.replace(/ \[\d+(?:\.\d+)?ms\]$/m, "");
    expect(withoutTiming(alias.out)).toBe(withoutTiming(all.out));
    expect(all.out).toContain("bun pm licenses v1.4.5");

    const prod = licenses(["--prod"]);
    const dev = licenses(["--dev"]);
    expect(prod.code).toBe(0);
    expect(dev.code).toBe(0);
    expect(dev.out).toContain("(dev)");
    expect(prod.out).not.toContain("(dev)");

    const allJson = licenses(["--json"]);
    const prodJson = licenses(["--json", "--prod"]);
    const devJson = licenses(["--json", "--dev"]);
    const count = (raw: string): number =>
      Object.values(JSON.parse(raw) as Record<string, unknown[]>).reduce(
        (sum, packages) => sum + packages.length,
        0,
      );
    expect(count(allJson.out)).toBeGreaterThanOrEqual(count(prodJson.out));
    expect(count(allJson.out)).toBeGreaterThanOrEqual(count(devJson.out));

    const omitDev = licenses(["--json", "--omit=dev"]);
    expect(omitDev.code).toBe(0);
    expect(omitDev.out).toBe(prodJson.out);

    const countOf = (raw: string): number =>
      Object.values(JSON.parse(raw) as Record<string, unknown[]>).reduce(
        (sum, packages) => sum + packages.length,
        0,
      );
    const optional = licenses(["--json", "--omit=optional"]);
    const peer = licenses(["--json", "--omit=peer"]);
    expect(optional.code).toBe(0);
    expect(peer.code).toBe(0);
    expect(countOf(optional.out)).toBeLessThanOrEqual(countOf(allJson.out));
    expect(countOf(allJson.out) - countOf(peer.out)).toBeGreaterThan(0);
    const comma = licenses(["--omit=dev,optional"]);
    expect(comma.code).toBe(1);
    expect(comma.err).toContain("invalid `omit` value: 'dev,optional'");

    const contracts = licenses(["--prod"], "packages/contracts");
    expect(contracts.code).toBe(0);
    expect(contracts.out).toContain("No packages to list");
    expect(contracts.out).toContain("checked 0 packages in bun.lock");

    const ui = licenses(["--prod"], "packages/ui");
    expect(ui.code).toBe(0);
    expect(ui.out).toContain("react@18.3.1");
    expect(ui.out).toMatch(/\d+ packages across 1 license/);
  });

  test("a lockfile package missing from node_modules is skipped with a warning", () => {
    const root = mkdtempSync(join(tmpdir(), "bun-pm-licenses-"));
    try {
      mkdirSync(join(root, "dep"), { recursive: true });
      writeFileSync(
        join(root, "dep", "package.json"),
        JSON.stringify({ name: "lic-local", version: "1.0.0" }),
      );
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          name: "lic-miss",
          dependencies: { "lic-local": "file:./dep" },
        }),
      );
      const install = Bun.spawnSync([process.execPath, "install"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          NO_COLOR: "1",
          FORCE_COLOR: "0",
          BUN_INSTALL_CACHE_DIR: join(tmpdir(), "bun-pm-licenses-cache"),
        },
      });
      expect(install.exitCode).toBe(0);

      rmSync(join(root, "node_modules"), { recursive: true, force: true });
      const absent = licenses([], root);
      expect(absent.code).toBe(1);
      expect(absent.err).toContain("node_modules not found, nothing to list");

      mkdirSync(join(root, "node_modules"));
      const skipped = licenses([], root);
      expect(skipped.code).toBe(0);
      expect(skipped.out).toContain("No packages to list");
      expect(skipped.out).toContain("checked 1 package in bun.lock");
      expect(skipped.err).toContain(
        "warn: 1 package in bun.lock is not installed and was skipped",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
