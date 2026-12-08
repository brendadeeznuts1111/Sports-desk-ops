/**
 * @file tests/bun_glob.property.test.ts
 * @description Property tests for brace numeric ranges and extglob negation.
 */

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

const RUNS = 100;

function inNumericRange(
  start: number,
  end: number,
  step: number,
  value: number,
): boolean {
  if (start === end) return value === start;
  if (step === 0) {
    return value >= Math.min(start, end) && value <= Math.max(start, end);
  }
  const direction = end > start ? 1 : -1;
  for (let current = start; direction > 0 ? current <= end : current >= end;) {
    if (current === value) return true;
    current += direction * Math.abs(step);
  }
  return false;
}

describe("Bun.Glob properties", () => {
  test("numeric brace ranges match exactly the arithmetic sequence", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -8, max: 8 }),
        fc.integer({ min: -8, max: 8 }),
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: -10, max: 10 }),
        (start, end, step, value) => {
          const pattern = `{${start}..${end}..${step}}`;
          expect(new Bun.Glob(pattern).match(String(value))).toBe(
            inNumericRange(start, end, step, value),
          );
        },
      ),
      { numRuns: RUNS, seed: 0x6c0b },
    );
  });

  test("glob metacharacters in path names never stop **/*.ts from matching", () => {
    const name = fc
      .array(
        fc.constantFrom(
          "a",
          "b",
          "(",
          ")",
          "{",
          "}",
          "!",
          "+",
          "@",
          "?",
          "[",
          "]",
          "-",
          "_",
          "*",
        ),
        { minLength: 1, maxLength: 12 },
      )
      .map((parts) => parts.join(""));
    fc.assert(
      fc.property(name, (stem) => {
        expect(new Bun.Glob("**/*.ts").match(`root/${stem}.ts`)).toBe(true);
      }),
      { numRuns: RUNS, seed: 0x6c0e },
    );
  });

  test("parentheses are literal unless an extglob operator precedes them", () => {
    const segment = fc
      .array(fc.constantFrom("a", "b", "c", "-", "_"), {
        minLength: 1,
        maxLength: 8,
      })
      .map((parts) => parts.join(""));
    fc.assert(
      fc.property(segment, (name) => {
        const literal = new Bun.Glob(`app/(${name})/**`);
        expect(literal.match(`app/(${name})/page.ts`)).toBe(true);
        expect(literal.match(`app/${name}/page.ts`)).toBe(false);

        const grouped = new Bun.Glob(`app/@(${name})/**`);
        expect(grouped.match(`app/${name}/page.ts`)).toBe(true);
        expect(grouped.match(`app/(${name})/page.ts`)).toBe(false);
      }),
      { numRuns: RUNS, seed: 0x6c0d },
    );
  });

  test("negated extglob matches exactly the non-listed segment", () => {
    const segment = fc
      .array(fc.constantFrom("a", "b", "c", "x", "1", "-", "_"), {
        minLength: 1,
        maxLength: 8,
      })
      .map((parts) => parts.join(""));
    fc.assert(
      fc.property(segment, (name) => {
        const path = `root/${name}.ts`;
        expect(new Bun.Glob("**/!(a|b).ts").match(path)).toBe(
          name !== "a" && name !== "b",
        );
        expect(new Bun.Glob("**/@(a|b).ts").match(path)).toBe(
          name === "a" || name === "b",
        );
      }),
      { numRuns: RUNS, seed: 0x6c0c },
    );
  });
});
