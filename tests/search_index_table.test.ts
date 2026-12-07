import { describe, expect, test } from "bun:test";
import {
  buildSearchIndexTable,
  deriveSearchIndexTableFromBunTypes,
  resolvePinnedBunTypes,
  SEARCH_INDEX_TABLE_SCHEMA_VERSION,
} from "../packages/sportsdesk-ops/src/dashboard/search_index_table.ts";
import {
  DOMAIN_BUN_NATIVE,
  SYM_CLASS,
  SYM_FUNCTION,
  type PackedKind,
  unpackDomain,
  unpackKind,
} from "../packages/sportsdesk-ops/src/dashboard/bun_types_kind_pack.ts";
import { ERR_SEARCH_INDEX_LINE_OUT_OF_RANGE } from "../packages/sportsdesk-ops/src/dashboard/errors.ts";

describe("SearchIndexTable extractor", () => {
  test("pins @types/bun to the repository .bun-version", () => {
    const pinned = resolvePinnedBunTypes(import.meta.dir);
    expect(pinned.installedVersion).toBe(pinned.pinVersion);
    expect(pinned.pinVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(pinned.packageJsonPath).toContain("@types/bun");
    expect(pinned.entryPath).toContain("@types/bun");
  });

  test("builds flat columns in row order with packed kind bytes", () => {
    const revision = "a".repeat(40);
    const table = buildSearchIndexTable(
      [
        {
          symbol: "parse",
          kind: "Function",
          leafPath: "bun.d.ts",
          line: 3,
          blobUrl: `https://example.test/${revision}/bun.d.ts#L3`,
        },
        {
          symbol: "Serve",
          kind: "Class",
          leafPath: "bun.d.ts",
          line: 9,
          blobUrl: `https://example.test/${revision}/bun.d.ts#L9`,
        },
      ],
      { bunTypesVersion: "1.4.5", bunRevision: revision },
    );

    expect(table.schemaVersion).toBe(SEARCH_INDEX_TABLE_SCHEMA_VERSION);
    expect(table.rowCount).toBe(2);
    expect([...table.kinds]).toEqual([0x11, 0x12]);
    expect([...table.lines]).toEqual([3, 9]);
    expect(table.symbols).toEqual(["parse", "Serve"]);
    expect(table.leafPaths).toEqual(["bun.d.ts", "bun.d.ts"]);
    expect(table.kinds).toBeInstanceOf(Uint8Array);
    expect(table.lines).toBeInstanceOf(Uint32Array);
    expect(unpackDomain(table.kinds[0]! as PackedKind)).toBe(DOMAIN_BUN_NATIVE);
    expect(unpackKind(table.kinds[0]! as PackedKind)).toBe(SYM_FUNCTION);
    expect(unpackKind(table.kinds[1]! as PackedKind)).toBe(SYM_CLASS);
  });

  test("rejects declarations without a valid 1-based Uint32 line", () => {
    expect(() =>
      buildSearchIndexTable(
        [
          {
            symbol: "broken",
            kind: "Function",
            leafPath: "bun.d.ts",
            line: 0,
            blobUrl: "https://example.test/bun.d.ts#L0",
          },
        ],
        { bunTypesVersion: "1.4.5", bunRevision: "a".repeat(40) },
      ),
    ).toThrow(ERR_SEARCH_INDEX_LINE_OUT_OF_RANGE);
  });

  test("derives the manifest from the pinned local Bun declaration closure", () => {
    const table = deriveSearchIndexTableFromBunTypes({
      startDir: import.meta.dir,
      bunRevision: "b".repeat(40),
    });

    expect(table.rowCount).toBeGreaterThan(100);
    expect(table.symbols).toHaveLength(table.rowCount);
    expect(table.leafPaths).toHaveLength(table.rowCount);
    expect(table.lines).toHaveLength(table.rowCount);
    expect(table.blobUrls).toHaveLength(table.rowCount);
    expect(table.kinds).toHaveLength(table.rowCount);
    expect(table.symbols).toContain("XML");
    expect(table.bunRevision).toBe("b".repeat(40));

    for (const packed of table.kinds) {
      expect(unpackDomain(packed as PackedKind)).toBe(DOMAIN_BUN_NATIVE);
      expect(unpackKind(packed as PackedKind)).toBeGreaterThanOrEqual(
        SYM_FUNCTION,
      );
      expect(unpackKind(packed as PackedKind)).toBeLessThanOrEqual(0x06);
    }
  });
});
