/**
 * @file tests/bun_jsc_semantics_contract.test.ts
 * @description Pins the JSC semantic changes listed for Bun v1.4.4 on the 1.4.5 pin.
 * The labeled-function hoisting row is a measured contradiction of the release note.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function runCjs(source: string, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-jsc-semantics-"));
  dirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, source);
  const result = Bun.spawnSync([process.execPath, file], {
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
  return result.stdout.toString().trim();
}

describe("JSC v1.4.4 semantic changes", () => {
  test("using is allowed in a function nested inside a switch case", () => {
    class Resource {
      disposed = false;
      [Symbol.dispose](): void {
        this.disposed = true;
      }
    }
    const nested = (value: number): number => {
      switch (value) {
        case 1: {
          using resource = new Resource();
          return resource.disposed ? 0 : 1;
        }
        case 2: {
          function inner(): number {
            using resource = new Resource();
            return resource.disposed ? 0 : 2;
          }
          return inner();
        }
        default:
          return -1;
      }
    };
    expect(nested(1)).toBe(1);
    expect(nested(2)).toBe(2);
    expect(nested(3)).toBe(-1);
  });

  test("toLocaleString with a locale matches a cached Intl.NumberFormat", () => {
    const formatter = new Intl.NumberFormat("en-US");
    for (const value of [0, 1_234_567, -42]) {
      expect(value.toLocaleString("en-US")).toBe(formatter.format(value));
    }
    for (const value of [0n, 1_234_567n, -42n]) {
      expect(value.toLocaleString("en-US")).toBe(formatter.format(value));
    }
    expect(1_234_567n.toLocaleString("en-US")).toBe("1,234,567");
  });

  test("unary plus on a BigInt throws TypeError", () => {
    // Runtime-only: TypeScript rejects mixing number and BigInt before the expression runs.
    // eslint-disable-next-line no-eval -- runtime-only BigInt check.
    expect(() => eval("+1n * 2n")).toThrow(TypeError);
  });

  test("+a * b() evaluates a.valueOf() before b()", () => {
    const order: string[] = [];
    const a = {
      valueOf() {
        order.push("valueOf");
        return 2;
      },
    };
    const b = () => {
      order.push("b");
      return 3;
    };
    expect(+a * b()).toBe(6);
    expect(order).toEqual(["valueOf", "b"]);
  });

  test("for...in over a function visits indexed properties", () => {
    function target(): void {}
    const indexed = target as unknown as Record<string, string>;
    indexed[0] = "zero";
    indexed.named = "named";
    const keys: string[] = [];
    for (const key in target) keys.push(key);
    expect(keys).toContain("0");
    expect(keys).toContain("named");
  });

  test("(x + y + 0.5) | 0 keeps the JavaScript overflow result", () => {
    const x = 0xffffffff;
    const y = 1;
    expect((x + y + 0.5) | 0).toBe(0);
  });

  test("optimized code throws RangeError for new Uint8Array(-1)", () => {
    const allocate = (length: number): number => new Uint8Array(length).length;
    for (let index = 0; index < 10_000; index++) allocate(1);
    expect(() => allocate(-1)).toThrow(RangeError);
  });

  test("sloppy labeled function declaration is not hoisted on 1.4.5", () => {
    // Release note: sloppy `label: function f() {}` is hoisted like an unlabeled function.
    // Measured on 1.4.5 and Node 26.14 differs: Bun prints `undefined`, Node prints `function`.
    // Tracked: https://github.com/bw496915-cmyk/Sports-desk-ops/issues/633
    const output = runCjs(
      'label: function f() { return 1; }\nconsole.log(typeof f, typeof f === "function" ? f() : null);\n',
      "labeled.cjs",
    );
    expect(output).toBe("undefined null");
  });
});
