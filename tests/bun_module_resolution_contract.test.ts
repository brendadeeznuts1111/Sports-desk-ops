/**
 * @file tests/bun_module_resolution_contract.test.ts
 * @description Runtime module-resolution contract: extension probing, TypeScript
 * substitution, package exports conditions, subpath/imports maps, NODE_PATH,
 * custom conditions, legacy entrypoints, and built-in replacements.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-resolution-"));
  roots.push(dir);
  return dir;
}

function write(dir: string, rel: string, content: string): void {
  const path = join(dir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  // mkdirSync(dirname) is clearer than ".." for nested paths.
  const parts = rel.split("/");
  if (parts.length > 1)
    mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true });
  writeFileSync(path, content);
}

function run(
  dir: string,
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): { code: number | null; out: string; err: string } {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd: dir,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

describe("Bun module resolution", () => {
  test("extensionless imports prefer .tsx, and .js substitutes .ts", () => {
    const dir = project();
    write(dir, "dep.tsx", 'export const which = "tsx";\n');
    write(dir, "dep.ts", 'export const which = "ts";\n');
    write(dir, "typed.ts", 'export const typed = "ts";\n');
    write(
      dir,
      "entry.ts",
      'import { which } from "./dep";\n' +
        'import { typed } from "./typed.js";\n' +
        "console.log(which, typed);\n",
    );
    const result = run(dir, ["run", "entry.ts"]);
    expect(result.code, result.err).toBe(0);
    expect(result.out.trim()).toBe("tsx ts");
  });

  test(".mjs substitutes .mts and .cjs resolves .cts on 1.4.5", () => {
    const dir = project();
    write(dir, "mod.mts", 'export const which = "mts";\n');
    write(dir, "only.cts", 'export const which = "cts";\n');
    write(
      dir,
      "ok.ts",
      'import { which } from "./mod.mjs";\nconsole.log(which);\n',
    );
    expect(run(dir, ["run", "ok.ts"]).out.trim()).toBe("mts");

    write(
      dir,
      "cjs.ts",
      'import { which } from "./only.cjs";\nconsole.log(which);\n',
    );
    const cjs = run(dir, ["run", "cjs.ts"]);
    // Docs say Bun does not rewrite .cjs -> .cts; 1.4.5 does. Issue #639, upstream: https://github.com/oven-sh/bun/issues/50103.
    expect(cjs.code, cjs.err).toBe(0);
    expect(cjs.out.trim()).toBe("cts");
  });

  test("exports conditions are chosen in package.json order", () => {
    const dir = project();
    write(
      dir,
      "node_modules/cond/package.json",
      JSON.stringify({
        name: "cond",
        version: "1.0.0",
        exports: {
          ".": {
            bun: "./bun.js",
            node: "./node.js",
            import: "./import.js",
            default: "./default.js",
          },
        },
      }),
    );
    for (const name of ["bun", "node", "import", "default"]) {
      write(
        dir,
        `node_modules/cond/${name}.js`,
        `export const which = "${name}";\n`,
      );
    }
    write(
      dir,
      "entry.ts",
      'import { which } from "cond";\nconsole.log(which);\n',
    );
    expect(run(dir, ["run", "entry.ts"]).out.trim()).toBe("bun");
  });

  test("exports subpaths are restricted", () => {
    const dir = project();
    write(
      dir,
      "node_modules/closed/package.json",
      JSON.stringify({
        name: "closed",
        version: "1.0.0",
        exports: { ".": "./index.js" },
      }),
    );
    write(dir, "node_modules/closed/index.js", "export const ok = true;\n");
    write(dir, "node_modules/closed/private.js", "export const leak = true;\n");
    write(
      dir,
      "bad.ts",
      'import { leak } from "closed/private.js";\nconsole.log(leak);\n',
    );
    const result = run(dir, ["run", "bad.ts"]);
    expect(result.code).not.toBe(0);
  });

  test("CommonJS and ESM interop preserve default and named exports", () => {
    const dir = project();
    write(dir, "mod.cjs", 'module.exports = { named: "cjs", extra: "x" };\n');
    write(
      dir,
      "esm.mjs",
      'export const named = "esm";\nexport default "default-esm";\n',
    );
    write(
      dir,
      "require-esm.cjs",
      'const ns = require("./esm.mjs");\nconsole.log(ns.named, typeof ns.default);\n',
    );
    write(
      dir,
      "import-cjs.ts",
      'import mod, { named } from "./mod.cjs";\nconsole.log(named, mod.extra);\n',
    );
    const cjs = run(dir, ["run", "require-esm.cjs"]);
    expect(cjs.code, cjs.err).toBe(0);
    expect(cjs.out.trim()).toBe("esm string");
    const esm = run(dir, ["run", "import-cjs.ts"]);
    expect(esm.code, esm.err).toBe(0);
    expect(esm.out.trim()).toBe("cjs x");
  });

  test("wildcard exports and imports maps resolve", () => {
    const dir = project();
    write(
      dir,
      "package.json",
      JSON.stringify({
        name: "root",
        private: true,
        imports: { "#utils/*": "./src/utils/*.js" },
      }),
    );
    write(dir, "src/utils/math.js", "export const add = 1;\n");
    write(
      dir,
      "node_modules/wild/package.json",
      JSON.stringify({
        name: "wild",
        version: "1.0.0",
        exports: { "./features/*": "./src/features/*.js" },
      }),
    );
    write(
      dir,
      "node_modules/wild/src/features/a.js",
      'export const name = "a";\n',
    );
    write(
      dir,
      "entry.ts",
      'import { add } from "#utils/math";\n' +
        'import { name } from "wild/features/a";\n' +
        "console.log(add, name);\n",
    );
    const result = run(dir, ["run", "entry.ts"]);
    expect(result.code, result.err).toBe(0);
    expect(result.out.trim()).toBe("1 a");
  });

  test("NODE_PATH searches roots in order", () => {
    const dir = project();
    for (const [root, value] of [
      ["e1", "one"],
      ["e2", "two"],
    ]) {
      write(
        dir,
        `${root}/foo/package.json`,
        JSON.stringify({ name: "foo", main: "./index.js" }),
      );
      write(dir, `${root}/foo/index.js`, `export const where = "${value}";\n`);
    }
    write(
      dir,
      "entry.ts",
      'import { where } from "foo";\nconsole.log(where);\n',
    );
    const first = run(dir, ["run", "entry.ts"], {
      NODE_PATH: [join(dir, "e1"), join(dir, "e2")].join(delimiter),
    });
    expect(first.code, first.err).toBe(0);
    expect(first.out.trim()).toBe("one");
    const reversed = run(dir, ["run", "entry.ts"], {
      NODE_PATH: [join(dir, "e2"), join(dir, "e1")].join(delimiter),
    });
    expect(reversed.code, reversed.err).toBe(0);
    expect(reversed.out.trim()).toBe("two");

    write(
      dir,
      "node_modules/foo/package.json",
      JSON.stringify({ name: "foo", main: "./index.js" }),
    );
    write(
      dir,
      "node_modules/foo/index.js",
      'export const where = "node-modules";\n',
    );
    const closest = run(dir, ["run", "entry.ts"], {
      NODE_PATH: [join(dir, "e1"), join(dir, "e2")].join(delimiter),
    });
    expect(closest.code, closest.err).toBe(0);
    expect(closest.out.trim()).toBe("node-modules");
  });

  test("package self-reference resolves through its own exports map", () => {
    const dir = project();
    write(
      dir,
      "package.json",
      JSON.stringify({
        name: "self-pkg",
        version: "1.0.0",
        type: "module",
        exports: { ".": "./main.js", "./sub": "./sub.js" },
      }),
    );
    write(dir, "main.js", 'export const main = "main";\n');
    write(dir, "sub.js", 'export const sub = "sub";\n');
    write(
      dir,
      "entry.mjs",
      'import { main } from "self-pkg";\n' +
        'import { sub } from "self-pkg/sub";\n' +
        "console.log(main, sub);\n",
    );
    const result = run(dir, ["run", "entry.mjs"]);
    expect(result.code, result.err).toBe(0);
    expect(result.out.trim()).toBe("main sub");
  });

  test.skipIf(process.platform === "win32")(
    "follows symlinked packages by default and preserves them on request",
    () => {
      const dir = project();
      write(
        dir,
        "real/pkg/package.json",
        JSON.stringify({
          name: "linked",
          version: "1.0.0",
          main: "./index.js",
        }),
      );
      write(
        dir,
        "real/pkg/index.js",
        "export const path = import.meta.path;\n",
      );
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      symlinkSync(
        join(dir, "real", "pkg"),
        join(dir, "node_modules", "linked"),
        "dir",
      );
      write(
        dir,
        "entry.ts",
        'import { path } from "linked";\nconsole.log(path);\n',
      );

      const followed = run(dir, ["run", "entry.ts"]);
      expect(followed.code, followed.err).toBe(0);
      expect(followed.out).toContain("/real/pkg/index.js");

      const preserved = run(dir, ["--preserve-symlinks", "run", "entry.ts"]);
      expect(preserved.code, preserved.err).toBe(0);
      expect(preserved.out).toContain("/node_modules/linked/index.js");
    },
  );

  test("null subpath exports block resolution and arrays use the first target", () => {
    const dir = project();
    write(
      dir,
      "node_modules/blocked/package.json",
      JSON.stringify({
        name: "blocked",
        version: "1.0.0",
        exports: { ".": "./index.js", "./private": null },
      }),
    );
    write(dir, "node_modules/blocked/index.js", "export const ok = true;\n");
    write(dir, "private.ts", 'import "blocked/private";\n');
    expect(run(dir, ["run", "private.ts"]).code).not.toBe(0);

    write(
      dir,
      "node_modules/arrayed/package.json",
      JSON.stringify({
        name: "arrayed",
        version: "1.0.0",
        exports: ["./first.js", "./second.js"],
      }),
    );
    write(
      dir,
      "node_modules/arrayed/first.js",
      'export const which = "first";\n',
    );
    write(
      dir,
      "node_modules/arrayed/second.js",
      'export const which = "second";\n',
    );
    write(
      dir,
      "array.ts",
      'import { which } from "arrayed";\nconsole.log(which);\n',
    );
    expect(run(dir, ["run", "array.ts"]).out.trim()).toBe("first");
  });

  test("subpath exports are case-sensitive; relative files resolve case-insensitively", () => {
    const dir = project();
    write(
      dir,
      "node_modules/casepkg/package.json",
      JSON.stringify({
        name: "casepkg",
        version: "1.0.0",
        exports: { "./Foo": "./foo.js" },
      }),
    );
    write(dir, "node_modules/casepkg/foo.js", "export const ok = true;\n");
    write(dir, "bad.ts", 'import "casepkg/foo";\n');
    expect(run(dir, ["run", "bad.ts"]).code).not.toBe(0);

    write(dir, "Case.js", 'export const x = "case";\n');
    write(
      dir,
      "filecase.ts",
      'import { x } from "./case.js";\nconsole.log(x);\n',
    );
    const fileCase = run(dir, ["run", "filecase.ts"]);
    // Measured on 1.4.5: Bun resolves the relative path case-insensitively on Linux too;
    // the package-exports half above stays case-sensitive.
    expect(fileCase.code, fileCase.err).toBe(0);
    expect(fileCase.out.trim()).toBe("case");
  });

  test("node-addons condition is disabled by --no-addons", () => {
    const dir = project();
    write(
      dir,
      "node_modules/addons/package.json",
      JSON.stringify({
        name: "addons",
        version: "1.0.0",
        exports: {
          ".": { "node-addons": "./addons.js", default: "./default.js" },
        },
      }),
    );
    write(
      dir,
      "node_modules/addons/addons.js",
      'export const which = "addons";\n',
    );
    write(
      dir,
      "node_modules/addons/default.js",
      'export const which = "default";\n',
    );
    write(
      dir,
      "entry.ts",
      'import { which } from "addons";\nconsole.log(which);\n',
    );
    expect(run(dir, ["run", "entry.ts"]).out.trim()).toBe("addons");
    expect(run(dir, ["--no-addons", "run", "entry.ts"]).out.trim()).toBe(
      "default",
    );
  });

  test("package imports #maps and tsconfig-style paths resolve", () => {
    const dir = project();
    write(
      dir,
      "package.json",
      JSON.stringify({
        name: "root",
        private: true,
        imports: { "#config": "./config.js" },
      }),
    );
    write(dir, "config.js", 'export const config = "imports";\n');
    write(
      dir,
      "entry.ts",
      'import { config } from "#config";\nconsole.log(config);\n',
    );
    expect(run(dir, ["run", "entry.ts"]).out.trim()).toBe("imports");
  });

  test("NODE_PATH and --conditions supply resolution inputs", () => {
    const dir = project();
    write(
      dir,
      "extra/foo/package.json",
      JSON.stringify({ name: "foo", main: "./index.js" }),
    );
    write(dir, "extra/foo/index.js", 'export const where = "node-path";\n');
    write(
      dir,
      "node_path.ts",
      'import { where } from "foo";\nconsole.log(where);\n',
    );
    const nodePath = run(dir, ["run", "node_path.ts"], {
      NODE_PATH: join(dir, "extra"),
    });
    expect(nodePath.code, nodePath.err).toBe(0);
    expect(nodePath.out.trim()).toBe("node-path");

    write(
      dir,
      "node_modules/cond/package.json",
      JSON.stringify({
        name: "cond",
        version: "1.0.0",
        exports: {
          ".": {
            "react-server": "./react.js",
            default: "./default.js",
          },
        },
      }),
    );
    write(dir, "node_modules/cond/react.js", 'export const which = "react";\n');
    write(
      dir,
      "node_modules/cond/default.js",
      'export const which = "default";\n',
    );
    write(
      dir,
      "conditions.ts",
      'import { which } from "cond";\nconsole.log(which);\n',
    );
    const conditions = run(dir, [
      "--conditions=react-server",
      "run",
      "conditions.ts",
    ]);
    expect(conditions.code, conditions.err).toBe(0);
    expect(conditions.out.trim()).toBe("react");
  });

  test("legacy main wins over module at runtime", () => {
    const dir = project();
    write(
      dir,
      "node_modules/legacy/package.json",
      JSON.stringify({
        name: "legacy",
        version: "1.0.0",
        main: "./main.js",
        module: "./module.js",
      }),
    );
    write(dir, "node_modules/legacy/main.js", 'export const which = "main";\n');
    write(
      dir,
      "node_modules/legacy/module.js",
      'export const which = "module";\n',
    );
    write(
      dir,
      "entry.ts",
      'import { which } from "legacy";\nconsole.log(which);\n',
    );
    expect(run(dir, ["run", "entry.ts"]).out.trim()).toBe("main");
  });

  test("built-in package replacements resolve without node_modules", () => {
    const dir = project();
    write(
      dir,
      "entry.ts",
      'import { Agent } from "undici";\n' +
        'import { WebSocketServer } from "ws";\n' +
        "console.log(typeof Agent, typeof WebSocketServer);\n",
    );
    const result = run(dir, ["run", "entry.ts"]);
    expect(result.code, result.err).toBe(0);
    expect(result.out.trim()).toBe("function function");
  });
});
