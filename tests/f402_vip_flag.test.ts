import { describe, expect, test } from "bun:test";
import { isF402VipFlag } from "../lib/f402_vip_flag.ts";
import { toLiveWager } from "../lib/live_wagers.ts";

describe("isF402VipFlag", () => {
  test.each([
    ["1", true],
    ["1         ", true],
    ["  1", true],
    ["Y", true],
    ["2", true],
    ["0", false],
    ["0         ", false],
    ["", false],
    ["   ", false],
    ["false", false],
    [" FALSE ", false],
    [true, true],
    [false, false],
    [1, true],
    [0, false],
    [Number.NaN, false],
    [null, false],
    [undefined, false],
    [{}, false],
  ] as const)("%p -> %p", (value, expected) => {
    expect(isF402VipFlag(value)).toBe(expected);
  });
});

describe("VIP readers share the predicate", () => {
  test("toLiveWager trims and rejects the padded zero", () => {
    expect(toLiveWager({ VIP: " 1 " }).vip).toBe(true);
    expect(toLiveWager({ VIP: "0         " }).vip).toBe(false);
    expect(toLiveWager({ VIP: "false" }).vip).toBe(false);
    expect(toLiveWager({}).vip).toBe(false);
  });
});
