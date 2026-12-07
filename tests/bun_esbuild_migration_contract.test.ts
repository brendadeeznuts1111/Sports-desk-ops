/**
 * @file tests/bun_esbuild_migration_contract.test.ts
 * @description Representative CLI migration differences from esbuild on Bun 1.4.5.
 * Focuses on places where copying an esbuild command can change behavior silently.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-esbuild-migration-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "entry.ts"),
    'import { x } from "./dep.ts";\nconsole.log(x);\n',
  );
  writeFileSync(join(dir, "dep.ts"), "export const x = 1;\n");
  writeFileSync(join(dir, "note.txt"), "hello text");
  writeFileSync(
    join(dir, "textentry.ts"),
    'import note from "./note.txt";\nconsole.log(note);\n',
  );
  writeFileSync(
    join(dir, "nodeentry.ts"),
    'import { readFileSync } from "node:fs";\nconsole.log(typeof readFileSync);\n',
  );
  return dir;
}

function cli(
  cwd: string,
  args: readonly string[],
): { stdout: string; stderr: string; code: number | null } {
  const result = Bun.spawnSync([process.execPath, "build", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    code: result.exitCode,
  };
}

describe("esbuild → Bun CLI migration", () => {
  test("Bun bundles by default; --no-bundle transpiles the entry only", () => {
    const dir = project();
    expect(cli(dir, ["entry.ts", "--outdir=default"]).code).toBe(0);
    expect(readFileSync(join(dir, "default/entry.js"), "utf8")).not.toContain(
      'from "./dep.ts"',
    );

    expect(cli(dir, ["entry.ts", "--no-bundle", "--outdir=plain"]).code).toBe(
      0,
    );
    expect(readFileSync(join(dir, "plain/entry.js"), "utf8")).toContain(
      'from "./dep.ts"',
    );
  });

  test("--target=node changes builtins; --platform=node is accepted but ignored", () => {
    const dir = project();
    expect(
      cli(dir, ["nodeentry.ts", "--target=node", "--outfile=target.js"]).code,
    ).toBe(0);
    const target = readFileSync(join(dir, "target.js"), "utf8");
    expect(target).toContain("node:fs");

    expect(
      cli(dir, ["nodeentry.ts", "--platform=node", "--outfile=platform.js"])
        .code,
    ).toBe(0);
    const platform = readFileSync(join(dir, "platform.js"), "utf8");
    expect(platform).not.toContain("node:fs");
    expect(platform).toContain("(() => ({}))");
    // Accepted but ignored rather than rejected: issue #636, upstream: https://github.com/oven-sh/bun/issues/50101.
  });

  test("loader accepts both Bun and esbuild spellings", () => {
    const dir = project();
    expect(
      cli(dir, [
        "textentry.ts",
        "--loader",
        ".txt:text",
        "--target=bun",
        "--outfile=bun-loader.js",
      ]).code,
    ).toBe(0);
    expect(readFileSync(join(dir, "bun-loader.js"), "utf8")).toContain(
      "hello text",
    );

    expect(
      cli(dir, [
        "textentry.ts",
        "--loader:.txt=text",
        "--target=bun",
        "--outfile=esbuild-loader.js",
      ]).code,
    ).toBe(0);
    expect(readFileSync(join(dir, "esbuild-loader.js"), "utf8")).toContain(
      "hello text",
    );
  });

  test("--define uses space syntax; the esbuild colon form is ignored", () => {
    const dir = project();
    writeFileSync(join(dir, "flag.ts"), "export const flag = FLAG;\n");

    expect(
      cli(dir, ["flag.ts", "--define", "FLAG=42", "--outfile=defined.js"]).code,
    ).toBe(0);
    expect(readFileSync(join(dir, "defined.js"), "utf8")).toContain(
      "flag = 42",
    );

    expect(
      cli(dir, ["flag.ts", "--define:FLAG=42", "--outfile=colon.js"]).code,
    ).toBe(0);
    // The esbuild spelling is accepted but ignored: issue #637, upstream: https://github.com/oven-sh/bun/issues/40558.
    expect(readFileSync(join(dir, "colon.js"), "utf8")).toContain(
      "flag = FLAG",
    );
  });

  test("--external keeps imports and --format selects cjs/iife", () => {
    const dir = project();
    writeFileSync(
      join(dir, "external.ts"),
      'import React from "react";\nexport const x = React;\n',
    );
    expect(
      cli(dir, ["external.ts", "--external", "react", "--outfile=external.js"])
        .code,
    ).toBe(0);
    expect(readFileSync(join(dir, "external.js"), "utf8")).toContain(
      'import React from "react"',
    );

    writeFileSync(join(dir, "format.ts"), "export const value = 1;\n");
    expect(
      cli(dir, ["format.ts", "--format=cjs", "--outfile=cjs.js"]).code,
    ).toBe(0);
    expect(readFileSync(join(dir, "cjs.js"), "utf8")).toContain("__toCommonJS");

    expect(
      cli(dir, ["format.ts", "--format=iife", "--outfile=iife.js"]).code,
    ).toBe(0);
    expect(readFileSync(join(dir, "iife.js"), "utf8")).toMatch(/^\(\(\) => \{/);
  });

  test("Bun.build naming.entry controls output filenames", async () => {
    const dir = project();
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, "b.ts"), "export const b = 2;\n");
    const result = await Bun.build({
      entrypoints: [join(dir, "a.ts"), join(dir, "b.ts")],
      outdir: join(dir, "named"),
      naming: { entry: "[name].[ext]" },
    });
    expect(result.success).toBe(true);
    expect(readdirSync(join(dir, "named")).sort()).toEqual(["a.js", "b.js"]);
  });

  test("package build scripts do not use silently ignored esbuild flags", async () => {
    const manifest = (await Bun.file(
      join(process.cwd(), "package.json"),
    ).json()) as { scripts?: Record<string, string> };
    const offenders: string[] = [];
    for (const [name, command] of Object.entries(manifest.scripts ?? {})) {
      if (!/\bbun build\b/.test(command)) continue;
      if (/--define:/.test(command)) offenders.push(`${name}: --define:`);
      if (/--platform(?:=|\s)/.test(command)) {
        offenders.push(`${name}: --platform`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("sourcemap=both is rejected; linked produces a map", () => {
    const dir = project();
    const both = cli(dir, ["entry.ts", "--sourcemap=both", "--outdir=both"]);
    expect(both.code).not.toBe(0);
    expect(both.stderr + both.stdout).toContain(
      'Invalid sourcemap setting: "both"',
    );

    expect(
      cli(dir, ["entry.ts", "--sourcemap=linked", "--outdir=linked"]).code,
    ).toBe(0);
    expect(readdirSync(join(dir, "linked"))).toContain("entry.js.map");
  });
});
