import { describe, expect, test } from "bun:test";
import {
  ERR_QUICK_SEARCH_INDEX_DIGEST,
  ERR_QUICK_SEARCH_INDEX_FETCH,
  ERR_QUICK_SEARCH_INDEX_LAYOUT,
  hydrateSearchIndex,
  loadSearchIndex,
  parseSearchIndexManifest,
  type SearchIndexAssetManifest,
} from "../packages/ui/src/search_index_hydrator.ts";
import {
  encodeSearchIndexHash,
  findSearchIndexSelection,
  parseSearchIndexHash,
} from "../packages/ui/src/search_index_hash.ts";

const REVISION = "a".repeat(40);

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

async function fixture(): Promise<{
  manifest: SearchIndexAssetManifest;
  buffer: ArrayBuffer;
}> {
  const rowCount = 2;
  const buffer = new ArrayBuffer(12);
  const bytes = new Uint8Array(buffer);
  bytes[0] = 0x11;
  bytes[1] = 0x20;
  const view = new DataView(buffer);
  view.setUint32(4, 10, true);
  view.setUint32(8, 20, true);
  const manifest: SearchIndexAssetManifest = {
    schemaVersion: 1,
    bunTypesVersion: "1.4.5",
    bunRevision: REVISION,
    rowCount,
    binary: {
      file: "search-index.bin",
      byteLength: buffer.byteLength,
      sha256: await sha256Hex(buffer),
      kindsOffset: 0,
      kindsByteLength: rowCount,
      linesOffset: 4,
      linesByteLength: rowCount * 4,
      lineEncoding: "uint32-le",
    },
    symbols: ["Bun.file", "Bun.write"],
    leafPaths: ["bun.d.ts", "bun.d.ts"],
    blobUrls: ["https://example.test/a", "https://example.test/b"],
    searchFolded: ["bun.file", "bun.write"],
  };
  return { manifest, buffer };
}

describe("search index hydrator", () => {
  test("hydrates zero-copy kinds and lines views", async () => {
    const { manifest, buffer } = await fixture();
    const index = hydrateSearchIndex(manifest, buffer);
    expect([...index.kinds]).toEqual([0x11, 0x20]);
    expect([...index.lines]).toEqual([10, 20]);
    expect(index.kinds.buffer).toBe(buffer);
    expect(index.lines.buffer).toBe(buffer);
    expect(index.buffer).toBe(buffer);
  });

  test("finds the exact hydrated row from a hash selection", async () => {
    const { manifest, buffer } = await fixture();
    const index = hydrateSearchIndex(manifest, buffer);
    const selection = parseSearchIndexHash(
      encodeSearchIndexHash({
        symbol: "Bun.write",
        leafPath: "bun.d.ts",
        line: 20,
      }),
    );
    expect(selection).not.toBeNull();
    if (selection === null) throw new Error("expected a parsed selection");
    expect(findSearchIndexSelection(index, selection)).toBe(1);
    expect(
      findSearchIndexSelection(index, {
        ...selection,
        line: 21,
      }),
    ).toBe(-1);
  });

  test("rejects layout inconsistencies", async () => {
    const { manifest, buffer } = await fixture();
    expect(() =>
      hydrateSearchIndex({ ...manifest, rowCount: 3 }, buffer),
    ).toThrow(ERR_QUICK_SEARCH_INDEX_LAYOUT);
    expect(() =>
      hydrateSearchIndex(
        {
          ...manifest,
          binary: { ...manifest.binary, byteLength: buffer.byteLength + 4 },
        },
        buffer,
      ),
    ).toThrow(ERR_QUICK_SEARCH_INDEX_LAYOUT);
    expect(() =>
      hydrateSearchIndex(
        {
          ...manifest,
          binary: { ...manifest.binary, linesOffset: 3 },
        },
        buffer,
      ),
    ).toThrow(ERR_QUICK_SEARCH_INDEX_LAYOUT);
    expect(() =>
      parseSearchIndexManifest({ ...manifest, schemaVersion: 2 }),
    ).toThrow(ERR_QUICK_SEARCH_INDEX_LAYOUT);
    expect(() =>
      parseSearchIndexManifest({ ...manifest, bunRevision: "a".repeat(39) }),
    ).toThrow(ERR_QUICK_SEARCH_INDEX_LAYOUT);
  });

  test("fetches both assets and verifies the digest", async () => {
    const { manifest, buffer } = await fixture();
    const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("search-index.json")) {
        return Response.json(manifest);
      }
      if (url.endsWith("search-index.bin")) {
        return new Response(new Uint8Array(buffer));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const index = await loadSearchIndex({
      baseUrl: "https://example.test/assets/",
      fetchImpl,
    });
    expect([...index.kinds]).toEqual([0x11, 0x20]);

    const corrupt = new Uint8Array(buffer);
    corrupt[0] = 0x99;
    const corruptFetch = (async (input: RequestInfo | URL) =>
      String(input).endsWith(".json")
        ? Response.json(manifest)
        : new Response(corrupt)) as unknown as typeof fetch;
    await expect(
      loadSearchIndex({
        baseUrl: "https://example.test/assets/",
        fetchImpl: corruptFetch,
      }),
    ).rejects.toThrow(ERR_QUICK_SEARCH_INDEX_DIGEST);

    const failingFetch = (async () =>
      new Response("nope", { status: 500 })) as unknown as typeof fetch;
    await expect(
      loadSearchIndex({
        baseUrl: "https://example.test/assets/",
        fetchImpl: failingFetch,
      }),
    ).rejects.toThrow(ERR_QUICK_SEARCH_INDEX_FETCH);
  });
});
