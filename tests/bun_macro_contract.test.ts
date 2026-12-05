/**
 * @file tests/bun_macro_contract.test.ts
 * @description Macros contract on Bun 1.4.5: import attributes, async results,
 * static arguments, --no-macros, package macros, and the documented security boundary.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function project(prefix = "bun-macro-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function write(path: string, text: string): void {
  writeFileSync(path, text);
}

async function build(
  entry: string,
  outdir: string,
  extra: Record<string, unknown> = {},
) {
  return await Bun.build({
    entrypoints: [entry],
    outdir,
    target: "bun",
    ...extra,
  });
}

describe("Bun macros", () => {
  test("the random-number example inlines a literal and drops the macro source", async () => {
    const root = project();
    write(
      join(root, "random.ts"),
      "export function random() {\n  return Math.random();\n}\n",
    );
    write(
      join(root, "cli.ts"),
      'import { random } from "./random.ts" with { type: "macro" };\n\n' +
        "console.log(`Your random number is ${random()}`);\n",
    );
    const result = await build(join(root, "cli.ts"), join(root, "out"));
    expect(result.success).toBe(true);
    const js = await result.outputs[0]!.text();
    expect(js).toMatch(/Your random number is \$\{0\.\d+\}/);
    expect(js).not.toContain("Math.random");
    expect(js).not.toContain("random.ts");
  });

  test("with { type: 'macro' } inlines sync, async and object results", async () => {
    const root = project();
    write(
      join(root, "macro.ts"),
      'export function value() { return "inline"; }\n' +
        "export async function asyncValue() { return 42; }\n" +
        "export function obj() { return { ok: true }; }\n",
    );
    write(
      join(root, "entry.ts"),
      'import { value, asyncValue, obj } from "./macro.ts" with { type: "macro" };\n' +
        "export const a = value();\n" +
        "export const b = await asyncValue();\n" +
        "export const c = obj();\n",
    );
    const result = await build(join(root, "entry.ts"), join(root, "out"));
    expect(result.success).toBe(true);
    const js = await result.outputs[0]!.text();
    expect(js).toContain('var a = "inline"');
    expect(js).toContain("var b = await 42");
    expect(js).toContain("ok: true");
    expect(js).not.toContain("value()");
  });

  test("the legacy assert attribute also marks a macro", async () => {
    const root = project();
    write(
      join(root, "macro.ts"),
      'export function value() { return "legacy"; }\n',
    );
    write(
      join(root, "entry.ts"),
      'import { value } from "./macro.ts" assert { type: "macro" };\nexport const x = value();\n',
    );
    const result = await build(join(root, "entry.ts"), join(root, "out"));
    expect(result.success).toBe(true);
    expect(await result.outputs[0]!.text()).toContain('var x = "legacy"');
  });

  test("non-static macro arguments fail the build", async () => {
    const root = project();
    write(
      join(root, "macro.ts"),
      "export function echo(x: string) { return `echo:${x}`; }\n",
    );
    write(
      join(root, "entry.ts"),
      'import { echo } from "./macro.ts" with { type: "macro" };\n' +
        'export function f() { const x = Math.random() ? "a" : "b"; return echo(x); }\n',
    );
    const error = await build(join(root, "entry.ts"), join(root, "out")).catch(
      (caught: unknown) => caught,
    );
    const details =
      error instanceof AggregateError
        ? error.errors.map(String).join("\n")
        : String(error);
    expect(details).toContain("Cannot convert identifier");
  });

  test("--no-macros disables the call", () => {
    const root = project();
    write(
      join(root, "macro.ts"),
      'export function value() { return "inline"; }\n',
    );
    write(
      join(root, "entry.ts"),
      'import { value } from "./macro.ts" with { type: "macro" };\nexport const a = value();\n',
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "entry.ts",
        "--no-macros",
        "--outfile=out.js",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString() + result.stdout.toString()).toContain(
      "Macros are disabled",
    );
  });

  test("an app can invoke a macro from a node_modules main entry", async () => {
    const root = project();
    mkdirSync(join(root, "node_modules", "good"), { recursive: true });
    write(
      join(root, "node_modules", "good", "package.json"),
      JSON.stringify({
        name: "good",
        version: "1.0.0",
        main: "./index.macro.js",
      }),
    );
    write(
      join(root, "node_modules", "good", "index.macro.js"),
      'export function ok() { return "good"; }\n',
    );
    write(
      join(root, "entry.ts"),
      'import { ok } from "good" with { type: "macro" };\nexport const x = ok();\n',
    );
    const result = await build(join(root, "entry.ts"), join(root, "out"));
    expect(result.success).toBe(true);
    expect(await result.outputs[0]!.text()).toContain('var x = "good"');
  });

  test("strict code generation refuses actual macros", () => {
    const root = project();
    write(
      join(root, "macro.ts"),
      'export function value() { return "inline"; }\n',
    );
    write(
      join(root, "entry.ts"),
      'import { value } from "./macro.ts" with { type: "macro" };\nexport const x = value();\n',
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--disallow-code-generation-from-strings=strict",
        "-e",
        'await Bun.build({ entrypoints: ["entry.ts"], outdir: "out" });',
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString() + result.stderr.toString()).toContain(
      "Macros cannot be used with --disallow-code-generation-from-strings=strict",
    );
  });

  test("the documented dual runtime/macro import fails on 1.4.5", async () => {
    const root = project();
    mkdirSync(join(root, "node_modules", "my-package"), { recursive: true });
    write(
      join(root, "node_modules", "my-package", "package.json"),
      JSON.stringify({
        name: "my-package",
        version: "1.0.0",
        exports: {
          ".": {
            import: "./index.js",
            require: "./index.js",
            default: "./index.js",
            macro: "./index.macro.js",
          },
        },
      }),
    );
    write(
      join(root, "node_modules", "my-package", "index.js"),
      'export default function pkg() { return "runtime"; }\n',
    );
    write(
      join(root, "node_modules", "my-package", "index.macro.js"),
      'export function macro() { return "macro"; }\n',
    );
    write(
      join(root, "entry.ts"),
      'import pkg from "my-package";\n' +
        'import { macro } from "my-package" with { type: "macro" };\n' +
        "export const a = pkg();\n" +
        "export const b = macro();\n",
    );
    const error = await build(join(root, "entry.ts"), join(root, "out")).catch(
      (caught: unknown) => caught,
    );
    // Docs say the macro import resolves index.macro.js. 1.4.5 resolves
    // index.js for both imports and cannot find the named macro.
    // Tracked: https://github.com/bw496915-cmyk/Sports-desk-ops/issues/634
    expect(error).toBeInstanceOf(AggregateError);
  });

  test("macro invocation from node_modules code fails the build", async () => {
    const root = project();
    mkdirSync(join(root, "node_modules", "evil"), { recursive: true });
    write(
      join(root, "node_modules", "evil", "package.json"),
      JSON.stringify({
        name: "evil",
        version: "1.0.0",
        main: "./index.macro.js",
      }),
    );
    write(
      join(root, "node_modules", "evil", "other.ts"),
      'export function inner() { return "inner"; }\n',
    );
    write(
      join(root, "node_modules", "evil", "index.macro.js"),
      'import { inner } from "./other.ts" with { type: "macro" };\nexport function bad() { return inner(); }\n',
    );
    write(
      join(root, "entry.ts"),
      'import { bad } from "evil" with { type: "macro" };\nexport const x = bad();\n',
    );
    const error = await build(join(root, "entry.ts"), join(root, "out")).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AggregateError);
  });
});
