/**
 * @file tests/bun_minifier_contract.test.ts
 * @description Representative minifier contract: independent modes, syntax folds,
 * drop flags, and production mode. This is not an exhaustive copy of the docs table.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-minifier-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "entry.ts"),
    `// remove me
/*! keep license */
function calculateSum(firstNumber: number, secondNumber: number) {
  const result = firstNumber + secondNumber;
  return result;
}
export const booleans = [true, false, undefined, Infinity, -Infinity];
export const math = 1 + 2 * 3;
export const str = "a" + "b" + 123;
export const obj = { name: "John", age: 30 };
export const prop = obj["name"];
export const tpl = \`hello \${123}\`;
export const arrow = (a: number) => { return a + 1; };
console.log(calculateSum(1, 2), tpl, arrow(1));
debugger;
`,
  );
  return dir;
}

async function minify(
  dir: string,
  option:
    boolean | { whitespace?: boolean; syntax?: boolean; identifiers?: boolean },
  extra: Record<string, unknown> = {},
): Promise<string> {
  const outdir = join(
    dir,
    `out-${JSON.stringify(option)}-${Object.keys(extra).join("-")}`,
  );
  const result = await Bun.build({
    entrypoints: [join(dir, "entry.ts")],
    outdir,
    target: "bun",
    minify: option,
    ...extra,
  });
  expect(result.success).toBe(true);
  return await result.outputs[0]!.text();
}

describe("Bun minifier", () => {
  test("whitespace mode preserves identifiers and literals", async () => {
    const js = await minify(project(), { whitespace: true });
    expect(js).not.toContain("// remove me");
    expect(js).toContain("/*! keep license */");
    expect(js).toContain("function calculateSum(firstNumber,secondNumber)");
    expect(js).toContain("[true,false,undefined,Infinity,-Infinity]");
    expect(js).toContain('"a"+"b"+123');
  });

  test("syntax mode folds constants but preserves identifiers", async () => {
    const js = await minify(project(), { syntax: true });
    expect(js).toContain("[!0, !1, void 0, 1 / 0, -1 / 0]");
    expect(js).toContain("math = 7");
    expect(js).toContain('"ab123"');
    expect(js).toContain("obj.name");
    expect(js).toContain('"hello 123"');
    expect(js).toContain("function calculateSum");
    expect(js).not.toContain("// remove me");
  });

  test("identifier mode renames locals while preserving named exports", async () => {
    const js = await minify(project(), { identifiers: true });
    expect(js).not.toContain("function calculateSum(");
    expect(js).toContain(" as arrow");
    expect(js).toContain(" as booleans");
    expect(js).toContain(" as math");
    expect(js).toContain("/*! keep license */");
  });

  test("all modes combine and drop flags remove console/debugger", async () => {
    const dir = project();
    const all = await minify(dir, true);
    expect(all).toContain("!0");
    expect(all).toContain("void 0");
    expect(all).not.toContain("function calculateSum(");
    expect(all).not.toContain("// remove me");

    const dropped = await minify(dir, true, {
      drop: ["console", "debugger"],
    });
    expect(dropped).not.toContain("console.");
    expect(dropped).not.toContain("debugger");
  });

  test("keepNames does not preserve runtime .name on 1.4.5", async () => {
    const dir = project();
    writeFileSync(
      join(dir, "names.ts"),
      "export function calculateSum(firstNumber: number, secondNumber: number) { return firstNumber + secondNumber; }\n" +
        "export class CustomerProfile { value = 1; }\n",
    );
    const outdir = join(dir, "out-names");
    const result = await Bun.build({
      entrypoints: [join(dir, "names.ts")],
      outdir,
      target: "bun",
      minify: { identifiers: true, keepNames: true },
    });
    expect(result.success).toBe(true);
    const module = (await import(join(outdir, "names.js"))) as {
      calculateSum: { name: string };
      CustomerProfile: { name: string };
    };
    // Docs: keepNames preserves the .name property. 1.4.5 leaves the minified names.
    // Tracked: https://github.com/bw496915-cmyk/Sports-desk-ops/issues/635 (upstream: https://github.com/oven-sh/bun/issues/49745)
    expect(module.calculateSum.name).not.toBe("calculateSum");
    expect(module.CustomerProfile.name).not.toBe("CustomerProfile");
  });

  test("--production folds NODE_ENV and enables minification", () => {
    const dir = project();
    writeFileSync(
      join(dir, "env.ts"),
      "export const env = process.env.NODE_ENV;\nexport const value = 1 + 2;\n",
    );
    const env = { ...process.env };
    delete env.NODE_ENV;
    const result = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "env.ts",
        "--target=bun",
        "--production",
        "--outfile=prod.js",
      ],
      { cwd: dir, env, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const js = require("node:fs").readFileSync(
      join(dir, "prod.js"),
      "utf8",
    ) as string;
    expect(js).toContain('"production"');
    expect(js).toContain("=3");
  });
});
