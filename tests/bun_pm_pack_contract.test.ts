/**
 * @file tests/bun_pm_pack_contract.test.ts
 * @description Pins `bun pm pack` output and flags on Bun 1.4.5.
 * The documented `--ignore-scripts` option is measured against the 1.4.5 behavior where
 * pack does not run prepack/postpack at all.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "bun-pm-pack-"));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

let counter = 0;
function makePackage(): string {
  const dir = join(scratch, `pkg-${counter++}`);
  mkdirSync(join(dir, "node_modules", "ignored"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "pack-probe",
      version: "1.2.3",
      main: "index.js",
      files: ["index.js"],
      scripts: {
        prepack: `node -e "require('fs').writeFileSync('prepack-ran','yes')"`,
        postpack: `node -e "require('fs').writeFileSync('postpack-ran','yes')"`,
      },
    }),
  );
  writeFileSync(join(dir, "index.js"), "module.exports = 1;\n");
  writeFileSync(join(dir, "README.md"), "# readme\n");
  writeFileSync(join(dir, "extra.js"), "module.exports = 2;\n");
  writeFileSync(join(dir, "node_modules", "ignored", "index.js"), "ignored\n");
  return dir;
}

function pack(
  cwd: string,
  args: readonly string[],
): {
  out: string;
  err: string;
  code: number | null;
} {
  const result = Bun.spawnSync([process.execPath, "pm", "pack", ...args], {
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

function tarballs(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith(".tgz"));
}

describe("bun pm pack — output and flags", () => {
  test("default output includes integrity, excludes files/node_modules, and pins lifecycle-script behavior", () => {
    const dir = makePackage();
    const result = pack(dir, []);
    expect(result.code).toBe(0);
    expect(result.out).toContain("bun pack v1.4.5");
    expect(result.out).toContain("Total files: 3");
    expect(result.out).toContain("Shasum:");
    expect(result.out).toContain("Integrity: sha512-");
    expect(result.out).toContain("packed 9B README.md");
    expect(result.out).not.toContain("extra.js");
    expect(result.out).not.toContain("node_modules/ignored");
    expect(tarballs(dir)).toEqual(["pack-probe-1.2.3.tgz"]);

    // Measured on 1.4.5: Linux runs prepack/postpack for `bun pm pack`; macOS does not.
    // `--ignore-scripts` suppresses them on both.
    const runsLifecycle = process.platform === "linux";
    expect(existsSync(join(dir, "prepack-ran"))).toBe(runsLifecycle);
    expect(existsSync(join(dir, "postpack-ran"))).toBe(runsLifecycle);

    rmSync(join(dir, "prepack-ran"), { force: true });
    rmSync(join(dir, "postpack-ran"), { force: true });
    const ignored = pack(dir, ["--ignore-scripts", "--quiet"]);
    expect(ignored.code).toBe(0);
    expect(existsSync(join(dir, "prepack-ran"))).toBe(false);
    expect(existsSync(join(dir, "postpack-ran"))).toBe(false);
  });

  test("--dry-run writes no tarball; --quiet narrows both modes to the filename", () => {
    const dir = makePackage();
    const dry = pack(dir, ["--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("Total files: 3");
    expect(dry.out).not.toContain("Shasum:");
    expect(tarballs(dir)).toEqual([]);

    const quietDry = pack(dir, ["--quiet", "--dry-run"]);
    expect(quietDry.code).toBe(0);
    expect(quietDry.out.trim()).toBe("pack-probe-1.2.3.tgz");
    expect(tarballs(dir)).toEqual([]);

    const quiet = pack(dir, ["--quiet"]);
    expect(quiet.code).toBe(0);
    expect(quiet.out.trim()).toBe("pack-probe-1.2.3.tgz");
    expect(tarballs(dir)).toEqual(["pack-probe-1.2.3.tgz"]);
  });

  test("--destination and --filename are mutually exclusive and honored individually", () => {
    const dir = makePackage();
    const destination = join(dir, "dist");
    mkdirSync(destination);
    const inDist = pack(dir, ["--destination", "./dist"]);
    expect(inDist.code).toBe(0);
    expect(inDist.out).toContain("pack-probe-1.2.3.tgz");
    expect(readdirSync(destination)).toContain("pack-probe-1.2.3.tgz");

    const exact = pack(dir, ["--filename", "exact.tgz"]);
    expect(exact.code).toBe(0);
    expect(existsSync(join(dir, "exact.tgz"))).toBe(true);
    const quietName = pack(dir, ["--filename", "quiet.tgz", "--quiet"]);
    expect(quietName.code).toBe(0);
    expect(quietName.out.trim().endsWith("/quiet.tgz")).toBe(true);

    const both = pack(dir, ["--filename", "x.tgz", "--destination", "./dist"]);
    expect(both.code).toBe(1);
    expect(both.err).toContain("cannot use both filename and destination");
  });

  test("--gzip-level accepts 0..9 and rejects outside the range", () => {
    const dir = makePackage();
    expect(
      pack(dir, ["--quiet", "--gzip-level", "0", "--filename", "g0.tgz"]).code,
    ).toBe(0);
    expect(
      pack(dir, ["--quiet", "--gzip-level", "9", "--filename", "g9.tgz"]).code,
    ).toBe(0);
    expect(statSync(join(dir, "g0.tgz")).size).toBeGreaterThan(
      statSync(join(dir, "g9.tgz")).size,
    );
    const invalid = pack(dir, ["--quiet", "--gzip-level", "10"]);
    expect(invalid.code).toBe(1);
    expect(invalid.err).toContain("between 0 and 9");
  });
});
