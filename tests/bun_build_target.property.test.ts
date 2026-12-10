/**
 * @file tests/bun_build_target.property.test.ts
 * @description Property test for the order-sensitive exports-condition resolver.
 * Bun 1.4.5 selects the first active key in package.json `exports` insertion order, not a
 * condition-priority list; this property pins that behavior against arbitrary key orders.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";

let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "bun-target-property-"));
}, 15_000);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
}, 15_000);

const ACTIVE: Record<"bun" | "node" | "browser", readonly string[]> = {
  bun: ["node", "bun", "default"],
  node: ["node", "default"],
  browser: ["browser", "default"],
};

function expected(
  target: "bun" | "node" | "browser",
  order: readonly string[],
): string {
  for (const condition of order) {
    if (ACTIVE[target].includes(condition)) return condition;
  }
  return "default";
}

function buildCase(
  target: "bun" | "node" | "browser",
  order: readonly string[],
): string {
  const dir = mkdtempSync(join(scratch, "case-"));
  try {
    const pkg = join(dir, "node_modules", "probe");
    mkdirSync(pkg, { recursive: true });
    const exportsMap = Object.fromEntries(
      order.map((condition) => [condition, `./${condition}.js`]),
    );
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({
        name: "probe",
        version: "1.0.0",
        exports: { ".": exportsMap },
      }),
    );
    for (const condition of order) {
      writeFileSync(
        join(pkg, `${condition}.js`),
        `export const which = "${condition}";\n`,
      );
    }
    const entry = join(dir, "entry.ts");
    const out = join(dir, "out.js");
    writeFileSync(
      entry,
      'import { which } from "probe"; console.log(which);\n',
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "build",
        entry,
        `--target=${target}`,
        `--outfile=${out}`,
      ],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(0);
    return readFileSync(out, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("exports resolution follows the first active key for every key order", () => {
  fc.assert(
    fc.property(
      fc
        .uniqueArray(fc.constantFrom("browser", "node", "bun", "default"), {
          minLength: 1,
          maxLength: 4,
        })
        .map((conditionOrder) =>
          conditionOrder.includes("default")
            ? conditionOrder
            : [...conditionOrder, "default"],
        ),
      fc.constantFrom("bun", "node", "browser"),
      (order, target) => {
        expect(buildCase(target, order)).toContain(
          `which = "${expected(target, order)}"`,
        );
      },
    ),
    { numRuns: 20, seed: 0x5eed },
  );
});

test("default before bun wins for target bun; bun before default wins", () => {
  expect(buildCase("bun", ["default", "bun"])).toContain('which = "default"');
  expect(buildCase("bun", ["bun", "default"])).toContain('which = "bun"');
});
