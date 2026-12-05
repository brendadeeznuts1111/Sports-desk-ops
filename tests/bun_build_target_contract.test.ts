/**
 * @file tests/bun_build_target_contract.test.ts
 * @description Pins `--target` for the CLI and `Bun.build` on Bun 1.4.5.
 * Default target is browser here, not bun.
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
let entry = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "bun-build-target-"));
  entry = join(scratch, "entry.ts");
  writeFileSync(
    entry,
    'import { readFileSync } from "node:fs";\nconsole.log(typeof Bun, typeof process, readFileSync);\n',
  );
  for (const name of ["conditions", "bunfallback", "browserfield"]) {
    mkdirSync(join(scratch, "node_modules", name), { recursive: true });
  }
  writeFileSync(
    join(scratch, "node_modules/conditions/package.json"),
    JSON.stringify({
      name: "conditions",
      version: "1.0.0",
      exports: {
        ".": {
          browser: "./browser.js",
          node: "./node.js",
          bun: "./bun.js",
          default: "./default.js",
        },
      },
    }),
  );
  for (const name of ["browser", "node", "bun", "default"]) {
    writeFileSync(
      join(scratch, `node_modules/conditions/${name}.js`),
      `export const which = "${name}";\n`,
    );
  }
  writeFileSync(
    join(scratch, "node_modules/bunfallback/package.json"),
    JSON.stringify({
      name: "bunfallback",
      version: "1.0.0",
      exports: {
        ".": {
          browser: "./browser.js",
          bun: "./bun.js",
          default: "./default.js",
        },
      },
    }),
  );
  for (const name of ["browser", "bun", "default"]) {
    writeFileSync(
      join(scratch, `node_modules/bunfallback/${name}.js`),
      `export const which = "${name}";\n`,
    );
  }
  writeFileSync(
    join(scratch, "node_modules/browserfield/package.json"),
    JSON.stringify({
      name: "browserfield",
      version: "1.0.0",
      main: "./main.js",
      browser: "./browser-field.js",
    }),
  );
  writeFileSync(
    join(scratch, "node_modules/browserfield/main.js"),
    'export const which = "main";\n',
  );
  writeFileSync(
    join(scratch, "node_modules/browserfield/browser-field.js"),
    'export const which = "browser-field";\n',
  );
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function cli(args: readonly string[]): {
  out: string;
  err: string;
  code: number | null;
} {
  const result = Bun.spawnSync([process.execPath, "build", entry, ...args], {
    cwd: scratch,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    code: result.exitCode,
  };
}

function buildSource(source: string, target: string, name: string): string {
  const sourcePath = join(scratch, `${name}.ts`);
  const outPath = join(scratch, `${name}-${target}.js`);
  writeFileSync(sourcePath, source);
  const result = Bun.spawnSync(
    [
      process.execPath,
      "build",
      sourcePath,
      `--target=${target}`,
      `--outfile=${outPath}`,
    ],
    { cwd: scratch, stdout: "pipe", stderr: "pipe" },
  );
  expect(result.exitCode).toBe(0);
  return readFileSync(outPath, "utf8");
}

function outputFor(target?: string): string {
  const file = join(scratch, `${target ?? "default"}.js`);
  const args = [
    target === undefined ? "" : `--target=${target}`,
    `--outfile=${file}`,
  ].filter(Boolean);
  const result = cli(args);
  expect(result.code).toBe(0);
  return readFileSync(file, "utf8");
}

describe("bun build --target", () => {
  test("bun target rewrites node:fs and emits the // @bun banner", () => {
    const text = outputFor("bun");
    expect(text.startsWith("// @bun\n")).toBe(true);
    expect(text).toContain('from "fs"');
    expect(text).not.toContain('from "node:fs"');
  });

  test("node target keeps node:fs", () => {
    const text = outputFor("node");
    expect(text.startsWith("// @bun")).toBe(false);
    expect(text).toContain('from "node:fs"');
  });

  test("browser target stubs node:fs", () => {
    const text = outputFor("browser");
    expect(text).toContain("var {readFileSync} = (() => ({}));");
    expect(text).not.toContain("node:fs");
  });

  test("the omitted target is browser, not bun", () => {
    const text = outputFor();
    expect(text).toContain("var {readFileSync} = (() => ({}));");
    expect(text.startsWith("// @bun")).toBe(false);
  });

  test("an unknown target is an invalid argument", () => {
    const result = cli(["--target=deno", "--outfile=bad.js"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("Invalid Argument");
  });

  test("package exports conditions are target-specific", () => {
    const source = 'import { which } from "conditions"; console.log(which);\n';
    expect(buildSource(source, "bun", "conditions-bun")).toContain(
      'which = "node"',
    );
    expect(buildSource(source, "node", "conditions-node")).toContain(
      'which = "node"',
    );
    expect(buildSource(source, "browser", "conditions-browser")).toContain(
      'which = "browser"',
    );
  });

  test("bun falls back to its condition when node is absent; node falls to default", () => {
    const source = 'import { which } from "bunfallback"; console.log(which);\n';
    expect(buildSource(source, "bun", "fallback-bun")).toContain(
      'which = "bun"',
    );
    expect(buildSource(source, "node", "fallback-node")).toContain(
      'which = "default"',
    );
    expect(buildSource(source, "browser", "fallback-browser")).toContain(
      'which = "browser"',
    );
  });

  test("a browser field wins only for the browser target", () => {
    const source =
      'import { which } from "browserfield"; console.log(which);\n';
    expect(buildSource(source, "browser", "field-browser")).toContain(
      'which = "browser-field"',
    );
    expect(buildSource(source, "bun", "field-bun")).toContain('which = "main"');
    expect(buildSource(source, "node", "field-node")).toContain(
      'which = "main"',
    );
  });

  test("builtins and require are rewritten per target; browser retains source dirs", () => {
    const source = [
      'import fsNode from "node:fs";',
      'import fsPlain from "fs";',
      'const req = require("node:path");',
      "export const values = [typeof fsNode, typeof fsPlain, typeof req, __dirname, __filename];",
      "",
    ].join("\n");
    const bun = buildSource(source, "bun", "builtins-bun");
    expect(bun).toContain('import fsNode from "fs";');
    expect(bun).toContain('__require("path")');
    expect(bun).toContain(scratch);

    const node = buildSource(source, "node", "builtins-node");
    expect(node).toContain('import fsNode from "node:fs";');
    expect(node).toContain('__require("node:path")');
    expect(node).toContain("createRequire");

    const browser = buildSource(source, "browser", "builtins-browser");
    expect(browser).not.toContain("node:fs");
    expect(browser).toContain("function _format(sep, pathObject)");
    expect(browser).toContain(scratch);
  });

  test("built-in package replacements are target-specific", () => {
    mkdirSync(join(scratch, "node_modules", "undici"), { recursive: true });
    writeFileSync(
      join(scratch, "node_modules", "undici", "package.json"),
      JSON.stringify({
        name: "undici",
        version: "0.0.0-fake",
        main: "./index.js",
        exports: {
          ".": "./index.js",
          "./package.json": "./package.json",
        },
      }),
    );
    writeFileSync(
      join(scratch, "node_modules", "undici", "index.js"),
      'export const Agent = "fake-agent";\n',
    );

    const source = 'import { Agent } from "undici";\nconsole.log(Agent);\n';
    const bun = buildSource(source, "bun", "undici-bun");
    expect(bun).toContain('from "undici"');
    expect(bun).not.toContain("fake-agent");

    for (const target of ["node", "browser"]) {
      const bundled = buildSource(source, target, `undici-${target}`);
      expect(bundled).toContain("fake-agent");
      expect(bundled).not.toContain('from "undici"');
    }

    const subpath = buildSource(
      'import pkg from "undici/package.json" with { type: "json" };\nconsole.log(pkg.version);\n',
      "bun",
      "undici-subpath",
    );
    expect(subpath).toContain("0.0.0-fake");
  });

  test("Bun.build uses the same target matrix; its default is browser", async () => {
    const read = async (
      target?: "bun" | "node" | "browser",
    ): Promise<string> => {
      const build = await Bun.build(
        target === undefined
          ? { entrypoints: [entry] }
          : { entrypoints: [entry], target },
      );
      expect(build.success).toBe(true);
      return build.outputs[0]?.text() ?? "";
    };
    expect((await read("bun")).startsWith("// @bun\n")).toBe(true);
    expect(await read("node")).toContain('from "node:fs"');
    expect(await read("browser")).toContain(
      "var {readFileSync} = (() => ({}));",
    );
    expect(await read()).toContain("var {readFileSync} = (() => ({}));");
  });
});
