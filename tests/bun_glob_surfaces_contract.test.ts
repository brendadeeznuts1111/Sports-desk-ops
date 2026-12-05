/**
 * @file tests/bun_glob_surfaces_contract.test.ts
 * @description Proves glob syntax reaches Bun's non-match surfaces: --filter, package files,
 * and package sideEffects. Each fixture is local; no registry/network calls.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "bun-glob-surfaces-"));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function run(
  cwd: string,
  args: readonly string[],
): { out: string; err: string; code: number | null } {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(cwd, ".config"),
      NO_COLOR: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    code: result.exitCode,
  };
}

describe("glob syntax across Bun surfaces", () => {
  test("Bun Shell keeps quoted and interpolated glob text literal", async () => {
    const quoted = await Bun.$`printf "%s" "*.ts"`.text();
    expect(quoted).toBe("*.ts");

    const pattern = "*.ts";
    const interpolated = await Bun.$`printf "%s" ${pattern}`.text();
    expect(interpolated).toBe("*.ts");

    const brace = "{1..3}";
    const braceValue = await Bun.$`printf "%s" ${brace}`.text();
    expect(braceValue).toBe("{1..3}");
  });

  test("--filter supports brace and extglob patterns", () => {
    const dir = mkdtempSync(join(scratch, "filter-"));
    try {
      mkdirSync(join(dir, ".config"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "root",
          private: true,
          workspaces: ["packages/*"],
        }),
      );
      for (const name of ["pkg-a", "pkg-b", "skip-c"]) {
        mkdirSync(join(dir, "packages", name), { recursive: true });
        writeFileSync(
          join(dir, "packages", name, "package.json"),
          JSON.stringify({
            name,
            version: "1.0.0",
            scripts: { print: `bun -e 'console.log("${name}")'` },
          }),
        );
      }

      const brace = run(dir, ["run", "--filter", "pkg-{a,b}", "print"]);
      expect(brace.code).toBe(0);
      expect(brace.out).toContain("pkg-a print: pkg-a");
      expect(brace.out).toContain("pkg-b print: pkg-b");
      expect(brace.out).not.toContain("skip-c print: skip-c");

      const extglob = run(dir, ["run", "--filter", "pkg-!(skip-c)", "print"]);
      expect(extglob.code).toBe(0);
      expect(extglob.out).toContain("pkg-a print: pkg-a");
      expect(extglob.out).toContain("pkg-b print: pkg-b");
      expect(extglob.out).not.toContain("skip-c print: skip-c");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scoped --filter uses a leading ! prefix or an extglob segment", () => {
    const dir = mkdtempSync(join(scratch, "filter-scoped-"));
    try {
      mkdirSync(join(dir, ".config"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "root",
          private: true,
          workspaces: ["packages/*"],
        }),
      );
      for (const name of ["api", "backend", "ui"]) {
        mkdirSync(join(dir, "packages", name), { recursive: true });
        writeFileSync(
          join(dir, "packages", name, "package.json"),
          JSON.stringify({
            name: `@scope/${name}`,
            version: "1.0.0",
            scripts: { print: `bun -e 'console.log("${name}")'` },
          }),
        );
      }

      const brace = run(dir, [
        "run",
        "--filter",
        "@scope/{api,backend}",
        "print",
      ]);
      expect(brace.code).toBe(0);
      expect(brace.out).toContain("@scope/api print: api");
      expect(brace.out).toContain("@scope/backend print: backend");
      expect(brace.out).not.toContain("@scope/ui print: ui");

      for (const filter of ["!@scope/ui", "@scope/!(ui)"]) {
        const excluded = run(dir, ["run", "--filter", filter, "print"]);
        expect(excluded.code).toBe(0);
        expect(excluded.out).toContain("@scope/api print: api");
        expect(excluded.out).toContain("@scope/backend print: backend");
        expect(excluded.out).not.toContain("@scope/ui print: ui");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("package files supports extglob negation and brace alternatives", () => {
    const dir = mkdtempSync(join(scratch, "files-"));
    try {
      mkdirSync(join(dir, ".config"), { recursive: true });
      mkdirSync(join(dir, "src", "nested"), { recursive: true });
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "pack-glob",
          version: "1.0.0",
          files: ["src/**/*.ts", "!src/**/*.test.ts", "data/{a,b}.json"],
        }),
      );
      for (const rel of [
        "src/a.ts",
        "src/a.test.ts",
        "src/nested/b.ts",
        "data/a.json",
        "data/b.json",
        "data/c.json",
      ]) {
        writeFileSync(join(dir, rel), "x\n");
      }

      const result = run(dir, ["pm", "pack", "--dry-run"]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("src/a.ts");
      expect(result.out).toContain("src/nested/b.ts");
      expect(result.out).toContain("data/a.json");
      expect(result.out).toContain("data/b.json");
      expect(result.out).not.toContain("src/a.test.ts");
      expect(result.out).not.toContain("data/c.json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("package sideEffects supports brace patterns during tree-shaking", () => {
    const dir = mkdtempSync(join(scratch, "side-effects-"));
    try {
      mkdirSync(join(dir, ".config"), { recursive: true });
      mkdirSync(join(dir, "node_modules", "effects"), { recursive: true });
      writeFileSync(
        join(dir, "node_modules", "effects", "package.json"),
        JSON.stringify({
          name: "effects",
          version: "1.0.0",
          sideEffects: ["{keep,side}-effect.js"],
        }),
      );
      writeFileSync(
        join(dir, "node_modules", "effects", "keep-effect.js"),
        "globalThis.__keep = true;\n",
      );
      writeFileSync(
        join(dir, "node_modules", "effects", "drop-effect.js"),
        "globalThis.__drop = true;\n",
      );
      writeFileSync(
        join(dir, "entry.ts"),
        'import "effects/keep-effect.js";\nimport "effects/drop-effect.js";\nconsole.log("entry");\n',
      );
      const result = run(dir, [
        "build",
        "entry.ts",
        "--target=bun",
        "--outfile=out.js",
      ]);
      expect(result.code).toBe(0);
      const output = readFileSync(join(dir, "out.js"), "utf8");
      expect(output).toContain("globalThis.__keep");
      expect(output).not.toContain("globalThis.__drop");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
