import { describe, expect, test } from "bun:test";
import {
  finiteNumberOrNull,
  median,
  round1,
  round2,
  roundTo,
  toFiniteNumberOrNaN,
} from "./number_math.ts";

describe("round2", () => {
  test("rounds to two places with Math.round semantics", () => {
    expect(round2(1.234)).toBe(1.23);
    expect(round2(1.235)).toBe(1.24);
    expect(round2(-1.125)).toBe(-1.12);
    expect(round2(1.005)).toBe(1);
    expect(round2(0)).toBe(0);
  });

  test("passes non-finite input through", () => {
    expect(round2(Number.NaN)).toBeNaN();
    expect(round2(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("round1", () => {
  test("rounds to one place with Math.round semantics", () => {
    expect(round1(1.24)).toBe(1.2);
    expect(round1(1.25)).toBe(1.3);
    expect(round1(-1.25)).toBe(-1.2);
    expect(round1(Number.NaN)).toBeNaN();
  });
});

describe("median", () => {
  test("is null for an empty list", () => {
    expect(median([])).toBeNull();
  });

  test("takes the middle of an odd count and averages an even count", () => {
    expect(median([5])).toBe(5);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  test("does not reorder its input", () => {
    const values = [3, 1, 2];
    median(values);
    expect(values).toEqual([3, 1, 2]);
  });
});

describe("finiteNumberOrNull", () => {
  test("keeps finite numbers, including 0 and -0", () => {
    expect(finiteNumberOrNull(1.5)).toBe(1.5);
    expect(finiteNumberOrNull(0)).toBe(0);
    expect(Object.is(finiteNumberOrNull(-0), -0)).toBe(true);
  });

  test("rejects NaN, infinities and every non-number without coercion", () => {
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "1",
      1n,
      null,
      undefined,
      true,
      {},
    ]) {
      expect(finiteNumberOrNull(value)).toBeNull();
    }
  });
});

describe("roundTo", () => {
  test("defaults to four places with Math.round semantics", () => {
    expect(roundTo(1.23456)).toBe(1.2346);
    expect(roundTo(-0.00005)).toBe(-0);
    expect(roundTo(0.00005)).toBe(0.0001);
  });

  test("honours an explicit digit count", () => {
    expect(roundTo(1.25, 1)).toBe(1.3);
    expect(roundTo(1234.5, 0)).toBe(1235);
    expect(roundTo(1.005, 2)).toBe(1);
  });
});

describe("toFiniteNumberOrNaN", () => {
  test("keeps finite numbers and coerces other values through Number()", () => {
    expect(toFiniteNumberOrNaN(4.5)).toBe(4.5);
    expect(toFiniteNumberOrNaN("12")).toBe(12);
    expect(toFiniteNumberOrNaN(" 7 ")).toBe(7);
    expect(toFiniteNumberOrNaN("")).toBe(0);
    expect(toFiniteNumberOrNaN(null)).toBe(0);
    expect(toFiniteNumberOrNaN(true)).toBe(1);
  });

  test("returns NaN for anything that is not finite after coercion", () => {
    for (const value of [Number.NaN, Infinity, "abc", undefined, {}]) {
      expect(toFiniteNumberOrNaN(value)).toBeNaN();
    }
  });
});
