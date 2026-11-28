import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeSearchIndexAssets,
  SEARCH_INDEX_BINARY_FILE,
  SEARCH_INDEX_MANIFEST_FILE,
  validateSearchIndexTable,
  writeSearchIndexAssets,
} from "../packages/sportsdesk-ops/src/dashboard/search_index_asset.ts";
import { buildSearchIndexTable } from "../packages/sportsdesk-ops/src/dashboard/search_index_table.ts";
import {
  ERR_SEARCH_INDEX_BLOB_URL_MISMATCH,
  ERR_SEARCH_INDEX_COLUMN_MISMATCH,
} from "../packages/sportsdesk-ops/src/dashboard/errors.ts";

const REVISION = "a".repeat(40);
const PINNED_PREFIX = `https://github.com/oven-sh/bun/blob/${REVISION}/`;

function sampleTable() {
  return buildSearchIndexTable(
    [
      {
        symbol: "parse",
        kind: "Function",
        leafPath: "packages/bun-types/bun.d.ts",
        line: 3,
        blobUrl: `${PINNED_PREFIX}packages/bun-types/bun.d.ts#L3`,
      },
      {
        symbol: "Serve",
        kind: "Class",
        leafPath: "packages/bun-types/serve.d.ts",
        line: 9,
        blobUrl: `${PINNED_PREFIX}packages/bun-types/serve.d.ts#L9`,
      },
    ],
    { bunTypesVersion: "1.4.5", bunRevision: REVISION },
  );
}

describe("SearchIndexTable dashboard assets", () => {
  test("encodes kinds then little-endian lines into one flat binary", () => {
    const encoded = encodeSearchIndexAssets(sampleTable());

    expect(encoded.binary).toHaveLength(12);
    expect([...encoded.binary.subarray(0, 2)]).toEqual([0x11, 0x12]);
    const view = new DataView(encoded.binary.buffer);
    expect(view.getUint32(4, true)).toBe(3);
    expect(view.getUint32(8, true)).toBe(9);
    expect(encoded.manifest.binary).toMatchObject({
      file: SEARCH_INDEX_BINARY_FILE,
      byteLength: 12,
      kindsOffset: 0,
      kindsByteLength: 2,
      linesOffset: 4,
      linesByteLength: 8,
      lineEncoding: "uint32-le",
    });
    expect(encoded.manifest.symbols).toEqual(["parse", "Serve"]);
    expect(encoded.manifest.leafPaths).toEqual([
      "packages/bun-types/bun.d.ts",
      "packages/bun-types/serve.d.ts",
    ]);
    expect(encoded.manifest.searchFolded).toEqual([
      "parse\npackages/bun-types/bun.d.ts",
      "serve\npackages/bun-types/serve.d.ts",
    ]);
    expect(encoded.binarySha256).toHaveLength(64);
    expect(encoded.manifestSha256).toHaveLength(64);
  });

  test("writes search-index.json and search-index.bin with matching hashes", async () => {
    const outdir = mkdtempSync(join(tmpdir(), "sd-search-index-asset-"));
    try {
      const summary = await writeSearchIndexAssets(sampleTable(), outdir);
      expect(summary.rowCount).toBe(2);
      expect(summary.symbolCount).toBe(2);

      const binaryFile = Bun.file(join(outdir, SEARCH_INDEX_BINARY_FILE));
      const manifestFile = Bun.file(join(outdir, SEARCH_INDEX_MANIFEST_FILE));
      expect(await binaryFile.exists()).toBe(true);
      expect(await manifestFile.exists()).toBe(true);

      const binary = new Uint8Array(await binaryFile.arrayBuffer());
      const manifestBytes = new Uint8Array(await manifestFile.arrayBuffer());
      const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as {
        binary: { sha256: string };
        rowCount: number;
      };
      expect(manifest.rowCount).toBe(2);
      expect(manifest.binary.sha256).toBe(
        new Bun.CryptoHasher("sha256").update(binary).digest("hex"),
      );
      expect(summary.binarySha256).toBe(manifest.binary.sha256);
      expect(summary.manifestSha256).toBe(
        new Bun.CryptoHasher("sha256").update(manifestBytes).digest("hex"),
      );
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  });

  test("fails closed on an unpinned blob URL", () => {
    const table = sampleTable();
    const broken = {
      ...table,
      blobUrls: [
        "https://github.com/oven-sh/bun/blob/main/bun.d.ts#L3",
        `${PINNED_PREFIX}packages/bun-types/serve.d.ts#L9`,
      ],
    };
    expect(() => validateSearchIndexTable(broken)).toThrow(
      ERR_SEARCH_INDEX_BLOB_URL_MISMATCH,
    );
  });

  test("fails closed on a non-SHA Bun revision", () => {
    const unpublished = buildSearchIndexTable(
      [
        {
          symbol: "parse",
          kind: "Function",
          leafPath: "packages/bun-types/bun.d.ts",
          line: 3,
          blobUrl:
            "https://github.com/oven-sh/bun/blob/main/packages/bun-types/bun.d.ts#L3",
        },
      ],
      { bunTypesVersion: "1.4.5", bunRevision: "main" },
    );
    expect(() => validateSearchIndexTable(unpublished)).toThrow(
      ERR_SEARCH_INDEX_BLOB_URL_MISMATCH,
    );
  });

  test("fails closed when a column length drifts from rowCount", () => {
    const table = sampleTable();
    const broken = { ...table, symbols: table.symbols.slice(1) };
    expect(() => validateSearchIndexTable(broken)).toThrow(
      ERR_SEARCH_INDEX_COLUMN_MISMATCH,
    );
  });
});
