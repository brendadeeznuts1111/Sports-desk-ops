/**
 * @file packages/sportsdesk-ops/src/dashboard/search_index_asset.ts
 * @description Deterministic dashboard asset writer for SearchIndexTable.
 * Emits a compact binary column file plus a JSON manifest containing the
 * string columns, folded search text, and verified provenance.
 */

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  SEARCH_INDEX_TABLE_SCHEMA_VERSION,
  type SearchIndexTable,
} from "./search_index_table.ts";
import {
  ERR_SEARCH_INDEX_BLOB_URL_MISMATCH,
  ERR_SEARCH_INDEX_COLUMN_MISMATCH,
} from "./errors.ts";

export const SEARCH_INDEX_MANIFEST_FILE = "search-index.json" as const;
export const SEARCH_INDEX_BINARY_FILE = "search-index.bin" as const;

const TEXT_ENCODER = new TextEncoder();
const PINNED_COMMIT_RE = /^[0-9a-f]{40}$/;

export interface SearchIndexBinaryLayout {
  readonly file: typeof SEARCH_INDEX_BINARY_FILE;
  readonly byteLength: number;
  readonly sha256: string;
  readonly kindsOffset: 0;
  readonly kindsByteLength: number;
  readonly linesOffset: number;
  readonly linesByteLength: number;
  readonly lineEncoding: "uint32-le";
}

export interface SearchIndexAssetManifest {
  readonly schemaVersion: typeof SEARCH_INDEX_TABLE_SCHEMA_VERSION;
  readonly bunTypesVersion: string;
  readonly bunRevision: string;
  readonly rowCount: number;
  readonly binary: SearchIndexBinaryLayout;
  readonly symbols: readonly string[];
  readonly leafPaths: readonly string[];
  readonly blobUrls: readonly string[];
  /**
   * Case-folded `<symbol>\n<leafPath>` text, precomputed so the quick-search
   * keystroke path can call `includes()` without allocating per row.
   */
  readonly searchFolded: readonly string[];
}

export interface EncodedSearchIndexAssets {
  readonly manifest: SearchIndexAssetManifest;
  readonly manifestText: string;
  readonly manifestBytes: Uint8Array;
  readonly manifestSha256: string;
  readonly binary: Uint8Array;
  readonly binarySha256: string;
}

export interface SearchIndexAssetSummary {
  readonly manifestFile: typeof SEARCH_INDEX_MANIFEST_FILE;
  readonly binaryFile: typeof SEARCH_INDEX_BINARY_FILE;
  readonly rowCount: number;
  readonly symbolCount: number;
  readonly bunTypesVersion: string;
  readonly bunRevision: string;
  readonly manifestBytes: number;
  readonly binaryBytes: number;
  readonly manifestSha256: string;
  readonly binarySha256: string;
}

function columnLengths(table: SearchIndexTable): readonly number[] {
  return [
    table.kinds.length,
    table.lines.length,
    table.symbols.length,
    table.leafPaths.length,
    table.blobUrls.length,
  ];
}

function assertColumnAlignment(table: SearchIndexTable): void {
  if (!Number.isInteger(table.rowCount) || table.rowCount < 0) {
    throw new RangeError(
      `${ERR_SEARCH_INDEX_COLUMN_MISMATCH}: rowCount=${table.rowCount}`,
    );
  }
  if (!(table.kinds instanceof Uint8Array)) {
    throw new TypeError(
      `${ERR_SEARCH_INDEX_COLUMN_MISMATCH}: kinds must be Uint8Array`,
    );
  }
  if (!(table.lines instanceof Uint32Array)) {
    throw new TypeError(
      `${ERR_SEARCH_INDEX_COLUMN_MISMATCH}: lines must be Uint32Array`,
    );
  }
  for (const length of columnLengths(table)) {
    if (length !== table.rowCount) {
      throw new RangeError(
        `${ERR_SEARCH_INDEX_COLUMN_MISMATCH}: rowCount=${table.rowCount} column=${length}`,
      );
    }
  }
  if (table.schemaVersion !== SEARCH_INDEX_TABLE_SCHEMA_VERSION) {
    throw new RangeError(
      `${ERR_SEARCH_INDEX_COLUMN_MISMATCH}: schemaVersion=${table.schemaVersion}`,
    );
  }
}

/**
 * Every emitted citation must point at the exact pinned commit, leaf path, and
 * 1-based declaration line represented in the row.
 */
function assertPinnedBlobUrls(table: SearchIndexTable): void {
  if (!PINNED_COMMIT_RE.test(table.bunRevision)) {
    throw new RangeError(
      `${ERR_SEARCH_INDEX_BLOB_URL_MISMATCH}: bunRevision=${table.bunRevision} is not a 40-character lowercase commit SHA`,
    );
  }
  const prefix = `https://github.com/oven-sh/bun/blob/${table.bunRevision}/`;
  for (let index = 0; index < table.rowCount; index += 1) {
    const expected = `${prefix}${table.leafPaths[index]}#L${table.lines[index]}`;
    if (table.blobUrls[index] !== expected) {
      throw new RangeError(
        `${ERR_SEARCH_INDEX_BLOB_URL_MISMATCH}: index=${index} expected=${expected} actual=${String(table.blobUrls[index])}`,
      );
    }
  }
}

function foldSearchText(symbol: string, leafPath: string): string {
  return `${symbol}\n${leafPath}`.toLowerCase();
}

export function validateSearchIndexTable(table: SearchIndexTable): void {
  assertColumnAlignment(table);
  assertPinnedBlobUrls(table);
}

/** Encode the table without touching disk. */
export function encodeSearchIndexAssets(
  table: SearchIndexTable,
): EncodedSearchIndexAssets {
  validateSearchIndexTable(table);

  // Align the Uint32 lines column so clients can create a zero-copy view.
  const linesOffset = Math.ceil(table.rowCount / 4) * 4;
  const binary = new Uint8Array(linesOffset + table.rowCount * 4);
  binary.set(table.kinds, 0);
  const view = new DataView(binary.buffer);
  for (let index = 0; index < table.rowCount; index += 1) {
    view.setUint32(linesOffset + index * 4, table.lines[index]!, true);
  }

  const binarySha256 = new Bun.CryptoHasher("sha256")
    .update(binary)
    .digest("hex");
  const searchFolded: string[] = Array.from<string>({
    length: table.rowCount,
  });
  for (let index = 0; index < table.rowCount; index += 1) {
    searchFolded[index] = foldSearchText(
      table.symbols[index]!,
      table.leafPaths[index]!,
    );
  }

  const manifest: SearchIndexAssetManifest = {
    schemaVersion: table.schemaVersion,
    bunTypesVersion: table.bunTypesVersion,
    bunRevision: table.bunRevision,
    rowCount: table.rowCount,
    binary: {
      file: SEARCH_INDEX_BINARY_FILE,
      byteLength: binary.byteLength,
      sha256: binarySha256,
      kindsOffset: 0,
      kindsByteLength: table.rowCount,
      linesOffset,
      linesByteLength: table.rowCount * 4,
      lineEncoding: "uint32-le",
    },
    symbols: table.symbols,
    leafPaths: table.leafPaths,
    blobUrls: table.blobUrls,
    searchFolded,
  };

  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestBytes = TEXT_ENCODER.encode(manifestText);
  const manifestSha256 = new Bun.CryptoHasher("sha256")
    .update(manifestBytes)
    .digest("hex");

  return {
    manifest,
    manifestText,
    manifestBytes,
    manifestSha256,
    binary,
    binarySha256,
  };
}

/** Write the deterministic search-index assets into a dashboard output dir. */
export async function writeSearchIndexAssets(
  table: SearchIndexTable,
  outdir: string,
): Promise<SearchIndexAssetSummary> {
  const encoded = encodeSearchIndexAssets(table);
  mkdirSync(outdir, { recursive: true });
  await Promise.all([
    Bun.write(
      resolve(outdir, SEARCH_INDEX_MANIFEST_FILE),
      encoded.manifestBytes,
    ),
    Bun.write(resolve(outdir, SEARCH_INDEX_BINARY_FILE), encoded.binary),
  ]);

  return {
    manifestFile: SEARCH_INDEX_MANIFEST_FILE,
    binaryFile: SEARCH_INDEX_BINARY_FILE,
    rowCount: table.rowCount,
    symbolCount: new Set(table.symbols).size,
    bunTypesVersion: table.bunTypesVersion,
    bunRevision: table.bunRevision,
    manifestBytes: encoded.manifestBytes.byteLength,
    binaryBytes: encoded.binary.byteLength,
    manifestSha256: encoded.manifestSha256,
    binarySha256: encoded.binarySha256,
  };
}
