import { describe, expect, test } from "bun:test";
import { createTtlMemo, ttlMsFromEnv } from "../lib/ttl_memo.ts";

describe("createTtlMemo", () => {
  test("reuses a value within the TTL and reloads after it", async () => {
    let clock = 0;
    let loads = 0;
    const memo = createTtlMemo(
      60_000,
      async () => ++loads,
      () => clock,
    );
    expect(await memo.get()).toBe(1);
    clock = 59_999;
    expect(await memo.get()).toBe(1);
    clock = 60_000;
    expect(await memo.get()).toBe(2);
    expect(loads).toBe(2);
  });

  test("concurrent callers share one load", async () => {
    let loads = 0;
    const memo = createTtlMemo(60_000, async () => {
      loads += 1;
      await Bun.sleep(5);
      return loads;
    });
    const results = await Promise.all([memo.get(), memo.get(), memo.get()]);
    expect(results).toEqual([1, 1, 1]);
    expect(loads).toBe(1);
  });

  test("a rejection is not cached", async () => {
    let attempts = 0;
    const memo = createTtlMemo(60_000, async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("boom");
      return "ok";
    });
    await expect(memo.get()).rejects.toThrow("boom");
    expect(await memo.get()).toBe("ok");
  });

  test("a zero TTL disables caching", async () => {
    let loads = 0;
    const memo = createTtlMemo(0, async () => ++loads);
    await memo.get();
    await memo.get();
    expect(loads).toBe(2);
  });
});

describe("ttlMsFromEnv", () => {
  test("parses, and falls back on unset or invalid input", () => {
    expect(ttlMsFromEnv(undefined, 60_000)).toBe(60_000);
    expect(ttlMsFromEnv("", 60_000)).toBe(60_000);
    expect(ttlMsFromEnv("abc", 60_000)).toBe(60_000);
    expect(ttlMsFromEnv("-5", 60_000)).toBe(60_000);
    expect(ttlMsFromEnv("0", 60_000)).toBe(0);
    expect(ttlMsFromEnv("1500", 60_000)).toBe(1500);
  });
});
