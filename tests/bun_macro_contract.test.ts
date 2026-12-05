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

  test("bun build prints the bundled macro output to stdout when no outfile is given", () => {
    const root = project();
    write(
      join(root, "random.ts"),
      "export function random() {\n  return 0.6805550949689833;\n}\n",
    );
    write(
      join(root, "cli.ts"),
      'import { random } from "./random.ts" with { type: "macro" };\n\n' +
        "console.log(`Your random number is ${random()}`);\n",
    );
    const result = Bun.spawnSync(
      [process.execPath, "build", "cli.ts", "--target=bun"],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(
      "Your random number is ${0.6805550949689833}",
    );
  });

  test("macros share state with each other, not with the importer, and serialize data formats", async () => {
    const root = project();
    write(
      join(root, "macro.ts"),
      "let count = 0;\n" +
        "export function returnFalse() { return false; }\n" +
        "export function counter() { count += 1; return count; }\n" +
        'export function response() { return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } }); }\n' +
        'export function blob() { return new Blob(["hello"], { type: "text/plain" }); }\n' +
        "export function globalProbe() { return typeof (globalThis as any).__macroProbe; }\n" +
        'export async function asyncText() { return "async"; }\n',
    );
    write(
      join(root, "entry.ts"),
      'import { returnFalse, counter, response, blob, globalProbe, asyncText } from "./macro.ts" with { type: "macro" };\n' +
        '(globalThis as any).__macroProbe = "importer";\n' +
        'if (returnFalse()) { console.log("ELIMINATED"); }\n' +
        "export const one = counter();\n" +
        "export const two = counter();\n" +
        "export const r = response();\n" +
        "export const b = blob();\n" +
        "export const g = globalProbe();\n" +
        "export const a = await asyncText();\n",
    );
    const result = await build(join(root, "entry.ts"), join(root, "out"));
    expect(result.success).toBe(true);
    const js = await result.outputs[0]!.text();
    expect(js).not.toContain("ELIMINATED");
    expect(js).toContain("var one = 1");
    expect(js).toContain("var two = 2");
    expect(js).toContain("ok: true");
    expect(js).toContain('var b = "hello"');
    expect(js).toContain('var g = "undefined"');
    expect(js).toContain('await "async"');
  });

  test("non-serializable function returns fail the build", async () => {
    const root = project();
    write(join(root, "macro.ts"), "export function fn() { return () => 1; }\n");
    write(
      join(root, "entry.ts"),
      'import { fn } from "./macro.ts" with { type: "macro" };\nexport const x = fn();\n',
    );
    const error = await build(join(root, "entry.ts"), join(root, "out")).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AggregateError);
    const details =
      error instanceof AggregateError
        ? error.errors.map(String).join("\n")
        : String(error);
    expect(details).toContain("cannot coerce Function");
  });

  test("fetch and HTMLRewriter execute at bundle time", async () => {
    const root = project();
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/error") {
          return new Response("upstream failed", { status: 500 });
        }
        if (path === "/plain") {
          return new Response("not html", {
            headers: { "content-type": "text/plain" },
          });
        }
        return new Response(
          '<html><head><title>Example Domain</title><meta name="viewport" content="width=device-width"><meta property="og:title" content="OG"></head></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    try {
      write(
        join(root, "meta.ts"),
        "export async function extractMetaTags(url: string) {\n" +
          "  const response = await fetch(url);\n" +
          "  if (!response.ok) throw new Error(`meta fetch failed: ${response.status}`);\n" +
          '  if (!(response.headers.get("content-type") ?? "").includes("text/html")) throw new Error("meta fetch did not return HTML");\n' +
          '  const meta: Record<string, string> = { title: "" };\n' +
          "  const transformed = new HTMLRewriter()\n" +
          '    .on("title", { text(element) { meta.title += element.text; } })\n' +
          '    .on("meta", { element(element) { const name = element.getAttribute("name") || element.getAttribute("property") || element.getAttribute("itemprop"); if (name) meta[name] = element.getAttribute("content") ?? ""; } })\n' +
          "    .transform(response);\n" +
          "  await transformed.text();\n" +
          "  return meta;\n" +
          "}\n",
      );
      write(
        join(root, "entry.ts"),
        'import { extractMetaTags } from "./meta.ts" with { type: "macro" };\n' +
          `export const meta = await extractMetaTags(${JSON.stringify(`http://127.0.0.1:${server.port}/`)});\n`,
      );
      const result = await build(join(root, "entry.ts"), join(root, "out"));
      expect(result.success).toBe(true);
      const js = await result.outputs[0]!.text();
      expect(js).toContain("Example Domain");
      expect(js).toContain("width=device-width");
      expect(js).toContain("OG");
      expect(js).not.toContain("HTMLRewriter");
      expect(js).not.toContain("fetch(url)");

      for (const path of ["error", "plain"]) {
        write(
          join(root, `entry-${path}.ts`),
          'import { extractMetaTags } from "./meta.ts" with { type: "macro" };\n' +
            `export const meta = await extractMetaTags(${JSON.stringify(`http://127.0.0.1:${server.port}/${path}`)});\n`,
        );
        const error = await build(
          join(root, `entry-${path}.ts`),
          join(root, `out-${path}`),
        ).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(AggregateError);
      }
    } finally {
      await server.stop(true);
    }
  });

  test("a macro can capture the git commit hash at bundle time", async () => {
    const root = project();
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
      cwd: process.cwd(),
      stdout: "pipe",
    })
      .stdout.toString()
      .trim();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    write(
      join(root, "getGitCommitHash.ts"),
      "export function getGitCommitHash() {\n" +
        '  const { stdout } = Bun.spawnSync({ cmd: ["git", "rev-parse", "HEAD"], stdout: "pipe" });\n' +
        "  return stdout.toString();\n" +
        "}\n",
    );
    write(
      join(root, "entry.ts"),
      'import { getGitCommitHash } from "./getGitCommitHash.ts" with { type: "macro" };\n' +
        "export const commit = getGitCommitHash();\n",
    );
    const result = await build(join(root, "entry.ts"), join(root, "out"));
    expect(result.success).toBe(true);
    const js = await result.outputs[0]!.text();
    expect(js).toContain(head);
    // stdout.toString() keeps git's trailing newline; the inlined literal does too.
    expect(js).toContain(`\`${head}\n\``);
    expect(js).not.toContain("rev-parse");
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

  test("an imported but uncalled macro has no side effects", async () => {
    const root = project();
    write(
      join(root, "macro.ts"),
      'console.log("MACRO_MODULE_LOADED");\n' +
        'export function unused() { console.log("MACRO_CALLED"); return 1; }\n',
    );
    write(
      join(root, "entry.ts"),
      'import { unused } from "./macro.ts" with { type: "macro" };\nexport const x = 1;\n',
    );
    const result = await build(join(root, "entry.ts"), join(root, "out"));
    expect(result.success).toBe(true);
    const js = await result.outputs[0]!.text();
    expect(js).not.toContain("MACRO_MODULE_LOADED");
    expect(js).not.toContain("unused");
    expect(js).toContain("var x = 1");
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

  test("process.env is a runtime lookup unless the build explicitly inlines it", async () => {
    const root = project();
    write(
      join(root, "entry.ts"),
      "export const commit = process.env.GIT_COMMIT_HASH;\n",
    );
    const plain = await build(join(root, "entry.ts"), join(root, "plain"));
    expect(plain.success).toBe(true);
    expect(await plain.outputs[0]!.text()).toContain(
      "process.env.GIT_COMMIT_HASH",
    );

    const inlined = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "entry.ts",
        "--target=bun",
        "--env=GIT_*",
        "--outfile=inlined.js",
      ],
      {
        cwd: root,
        env: { ...process.env, GIT_COMMIT_HASH: "abc123" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(inlined.exitCode, inlined.stderr.toString()).toBe(0);
    const text = await Bun.file(join(root, "inlined.js")).text();
    expect(text).toContain('var commit = "abc123"');
    expect(text).not.toContain("process.env.GIT_COMMIT_HASH");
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
          import: "./index.js",
          require: "./index.js",
          default: "./index.js",
          macro: "./index.macro.js",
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
    // Tracked: https://github.com/bw496915-cmyk/Sports-desk-ops/issues/634 (upstream: https://github.com/oven-sh/bun/issues/50102)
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
