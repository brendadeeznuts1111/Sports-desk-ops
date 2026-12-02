import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  carryOverCacheKey,
  emptyCarryOverCache,
  freshCarryOverEntry,
  planCarryOverFetches,
  readCarryOverCache,
  withCarryOverEntry,
  writeCarryOverCache,
  type CarryOverCacheFile,
} from "../lib/f402_carryover_cache.ts";

const NOW = Date.parse("2026-11-28T22:00:00.000Z");
const HOUR = 60 * 60_000;

function cached(
  accounts: readonly string[],
  fetchedAtMs: number,
): CarryOverCacheFile {
  let file = emptyCarryOverCache();
  for (const account of accounts) {
    file = withCarryOverEntry(
      file,
      carryOverCacheKey("BILLY666", "BILLY666", account),
      {
        carryOverCents: 12_500,
        previousBalanceUsd: 125,
        fetchedAtIso: new Date(fetchedAtMs).toISOString(),
      },
    );
  }
  return file;
}

describe("carryover cache", () => {
  test("keys are scoped by agent, owner, and account", () => {
    expect(carryOverCacheKey("A", "A", "X")).not.toBe(
      carryOverCacheKey("A", "B", "X"),
    );
    expect(carryOverCacheKey("A", "A", "X")).not.toBe(
      carryOverCacheKey("A", "A", "Y"),
    );
  });

  test("a fresh entry is a hit; an expired or undated one is not", () => {
    const file = cached(["BB1"], NOW - 2 * HOUR);
    expect(
      freshCarryOverEntry(
        file,
        carryOverCacheKey("BILLY666", "BILLY666", "BB1"),
        NOW,
        24 * HOUR,
      ),
    ).not.toBeNull();
    expect(
      freshCarryOverEntry(
        file,
        carryOverCacheKey("BILLY666", "BILLY666", "BB1"),
        NOW,
        1 * HOUR,
      ),
    ).toBeNull();

    const undated = withCarryOverEntry(emptyCarryOverCache(), "k", {
      carryOverCents: 1,
      previousBalanceUsd: null,
      fetchedAtIso: "nope",
    });
    expect(freshCarryOverEntry(undated, "k", NOW, 24 * HOUR)).toBeNull();
  });

  test("round-trips through a file and ignores malformed contents", () => {
    const dir = mkdtempSync(join(tmpdir(), "f402-carryover-cache-"));
    const path = join(dir, "cache.json");
    try {
      writeCarryOverCache(path, cached(["BB1", "BB2"], NOW));
      const loaded = readCarryOverCache(path);
      expect(Object.keys(loaded.entries)).toHaveLength(2);
      expect(
        freshCarryOverEntry(
          loaded,
          carryOverCacheKey("BILLY666", "BILLY666", "BB1"),
          NOW,
          24 * HOUR,
        )?.carryOverCents,
      ).toBe(12_500);

      writeFileSync(path, "{not json");
      expect(readCarryOverCache(path)).toEqual(emptyCarryOverCache());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("plans hits and fetches, and flags a fetch count over the cap", () => {
    const file = cached(["BB1"], NOW);
    const keyOf = (account: string): string =>
      carryOverCacheKey("BILLY666", "BILLY666", account);

    const planned = planCarryOverFetches(
      ["BB1", "BB2", "BB3"],
      file,
      keyOf,
      NOW,
      24 * HOUR,
      3,
    );
    expect(planned.hits).toEqual(["BB1"]);
    expect(planned.fetches).toEqual(["BB2", "BB3"]);
    expect(planned.overCap).toBe(false);

    expect(
      planCarryOverFetches(
        ["BB1", "BB2", "BB3"],
        file,
        keyOf,
        NOW,
        24 * HOUR,
        1,
      ).overCap,
    ).toBe(true);

    // 0 disables the cap: an explicit operator override.
    expect(
      planCarryOverFetches(
        ["BB1", "BB2", "BB3"],
        file,
        keyOf,
        NOW,
        24 * HOUR,
        0,
      ).overCap,
    ).toBe(false);

    // A zero TTL treats every entry as stale (the --refresh-carryover path).
    expect(
      planCarryOverFetches(["BB1"], file, keyOf, NOW, 0, 10).fetches,
    ).toEqual(["BB1"]);
  });
});
