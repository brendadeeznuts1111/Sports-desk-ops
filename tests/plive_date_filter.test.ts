/**
 * @file tests/plive_date_filter.test.ts
 * @description The shared `getBetReport` `dateFilterBy` contract: two proven body values,
 * `betTime` refused, and a fallback only when the caller names one.
 */
import { describe, expect, test } from "bun:test";

import {
  BET_REPORT_DATE_FILTERS,
  DEFAULT_BET_REPORT_DATE_FILTER,
  DateFilterByError,
  assertDateFilterBy,
  isDateFilterBy,
} from "../lib/plive_date_filter.ts";
import * as tallyScript from "../scripts/fetch-bet-tally.ts";

describe("plive dateFilterBy contract", () => {
  test("exactly calcTime and logTime are proven body values", () => {
    expect([...BET_REPORT_DATE_FILTERS]).toEqual(["calcTime", "logTime"]);
    expect(DEFAULT_BET_REPORT_DATE_FILTER).toBe("calcTime");
    for (const value of BET_REPORT_DATE_FILTERS) {
      expect(isDateFilterBy(value)).toBe(true);
      expect(assertDateFilterBy(value)).toBe(value);
    }
  });

  test("betTime, casing drift, empty and non-strings are refused", () => {
    for (const value of ["betTime", "CalcTime", "logtime", "", null, 1, {}]) {
      expect(isDateFilterBy(value)).toBe(false);
      expect(() => assertDateFilterBy(value, "unit")).toThrow(
        DateFilterByError,
      );
    }
    expect(() => assertDateFilterBy("betTime", "unit")).toThrow(
      /unit: unknown dateFilterBy "betTime"; expected calcTime \\| logTime/,
    );
  });

  test("undefined resolves only to a fallback the caller names", () => {
    expect(() => assertDateFilterBy(undefined)).toThrow(DateFilterByError);
    expect(assertDateFilterBy(undefined, "unit", "logTime")).toBe("logTime");
    expect(() => assertDateFilterBy(null, "unit", "logTime")).toThrow(
      DateFilterByError,
    );
  });

  test("the bet-tally script re-exports the same contract", () => {
    expect(tallyScript.BET_REPORT_DATE_FILTERS).toBe(BET_REPORT_DATE_FILTERS);
    expect(tallyScript.isDateFilterBy).toBe(isDateFilterBy);
  });
});
