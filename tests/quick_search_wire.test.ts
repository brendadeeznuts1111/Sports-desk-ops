import { describe, expect, test } from "bun:test";
import { hydrateSearchIndex } from "../packages/ui/src/search_index_hydrator.ts";
import { encodeSearchIndexHash } from "../packages/ui/src/search_index_hash.ts";
import {
  commitSelection,
  ERR_QUICK_SEARCH_SELECTION_INVALID,
  filterSearchIndex,
  selectionAt,
} from "../src/dashboard/quick_search_wire.ts";

function fixture() {
  const symbols = ["Bun.file", "Bun.write", "Bun.spawn"];
  const leafPaths = ["bun.d.ts", "bun.d.ts", "bun.d.ts"];
  const blobUrls = [
    "https://example.test/a",
    "https://example.test/b",
    "https://example.test/c",
  ];
  const rowCount = symbols.length;
  const buffer = new ArrayBuffer(16);
  const bytes = new Uint8Array(buffer);
  bytes.set([0x11, 0x20, 0x33]);
  const view = new DataView(buffer);
  view.setUint32(4, 10, true);
  view.setUint32(8, 20, true);
  view.setUint32(12, 30, true);
  const index = hydrateSearchIndex(
    {
      schemaVersion: 1,
      bunTypesVersion: "1.4.5",
      bunRevision: "a".repeat(40),
      rowCount,
      binary: {
        file: "search-index.bin",
        byteLength: buffer.byteLength,
        sha256: "0".repeat(64),
        kindsOffset: 0,
        kindsByteLength: rowCount,
        linesOffset: 4,
        linesByteLength: rowCount * 4,
        lineEncoding: "uint32-le",
      },
      symbols,
      leafPaths,
      blobUrls,
      searchFolded: symbols.map((symbol) => symbol.toLowerCase()),
    },
    buffer,
  );
  return index;
}

describe("quick search wire", () => {
  test("filters folded rows and honours the output cap", () => {
    const index = fixture();
    const out = new Uint32Array(10);
    expect(filterSearchIndex(index, "write", out)).toBe(1);
    expect([...out.subarray(0, 1)]).toEqual([1]);
    expect(filterSearchIndex(index, "  BUN  ", out)).toBe(3);
    expect([...out.subarray(0, 3)]).toEqual([0, 1, 2]);
    expect(filterSearchIndex(index, "missing", out)).toBe(0);
    const capped = new Uint32Array(2);
    expect(filterSearchIndex(index, "", capped)).toBe(2);
    expect([...capped]).toEqual([0, 1]);
  });

  test("selects a row without allocating an object per filter pass", () => {
    const index = fixture();
    expect(selectionAt(index, 2)).toEqual({
      symbol: "Bun.spawn",
      leafPath: "bun.d.ts",
      line: 30,
    });
  });

  test("commits a valid selection to the hash only once", () => {
    const index = fixture();
    const win = { location: { hash: "" } };
    const selection = selectionAt(index, 1);
    expect(commitSelection(win, index, selection)).toBe(true);
    expect(win.location.hash).toBe(encodeSearchIndexHash(selection));
    expect(commitSelection(win, index, selection)).toBe(false);
  });

  test("rejects a selection that is not in the hydrated index", () => {
    const index = fixture();
    expect(() =>
      commitSelection({ location: { hash: "" } }, index, {
        symbol: "Bun.missing",
        leafPath: "bun.d.ts",
        line: 10,
      }),
    ).toThrow(ERR_QUICK_SEARCH_SELECTION_INVALID);
  });
});
