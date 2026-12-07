import { describe, expect, test } from "bun:test";
import {
  encodeSearchIndexHash,
  ERR_QUICK_SEARCH_HASH_INVALID,
  isSearchIndexHash,
  parseSearchIndexHash,
  QUICK_SEARCH_HASH_PATH,
} from "../packages/ui/src/search_index_hash.ts";

describe("search index hash", () => {
  test("recognizes only the search-index hash", () => {
    expect(isSearchIndexHash(`#${QUICK_SEARCH_HASH_PATH}`)).toBe(true);
    expect(isSearchIndexHash(`#${QUICK_SEARCH_HASH_PATH}?symbol=x`)).toBe(true);
    expect(isSearchIndexHash("#/other")).toBe(false);
    expect(isSearchIndexHash(`#${QUICK_SEARCH_HASH_PATH}x`)).toBe(false);
    expect(isSearchIndexHash("")).toBe(false);
  });

  test("round-trips a selection with encoding and trimming", () => {
    const hash = encodeSearchIndexHash({
      symbol: " Bun.file ",
      leafPath: "packages/bun-types/bun.d.ts",
      line: 42,
    });
    expect(hash).toBe(
      `#${QUICK_SEARCH_HASH_PATH}?symbol=Bun.file&path=packages%2Fbun-types%2Fbun.d.ts&line=42`,
    );
    expect(parseSearchIndexHash(hash)).toEqual({
      symbol: "Bun.file",
      leafPath: "packages/bun-types/bun.d.ts",
      line: 42,
    });
  });

  test("rejects empty fields and invalid line numbers", () => {
    for (const selection of [
      { symbol: "", leafPath: "a.d.ts", line: 1 },
      { symbol: "Bun.file", leafPath: " ", line: 1 },
      { symbol: "Bun.file", leafPath: "a.d.ts", line: 0 },
      { symbol: "Bun.file", leafPath: "a.d.ts", line: -1 },
      { symbol: "Bun.file", leafPath: "a.d.ts", line: 1.5 },
      {
        symbol: "Bun.file",
        leafPath: "a.d.ts",
        line: Number.MAX_SAFE_INTEGER + 1,
      },
    ]) {
      expect(() => encodeSearchIndexHash(selection)).toThrow(
        ERR_QUICK_SEARCH_HASH_INVALID,
      );
    }
  });

  test("returns null for malformed hashes", () => {
    for (const hash of [
      "#/other?symbol=x&path=y&line=1",
      `#${QUICK_SEARCH_HASH_PATH}`,
      `#${QUICK_SEARCH_HASH_PATH}?symbol=&path=y&line=1`,
      `#${QUICK_SEARCH_HASH_PATH}?symbol=x&path=&line=1`,
      `#${QUICK_SEARCH_HASH_PATH}?symbol=x&path=y&line=`,
      `#${QUICK_SEARCH_HASH_PATH}?symbol=x&path=y&line=1.5`,
      `#${QUICK_SEARCH_HASH_PATH}?symbol=x&path=y&line=0`,
    ]) {
      expect(parseSearchIndexHash(hash)).toBeNull();
    }
  });
});
