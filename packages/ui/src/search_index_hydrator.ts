/// <reference lib="dom" />
/**
 * @file packages/ui/src/search_index_hydrator.ts
 * @description Zero-copy client hydrator for the dashboard's generated
 * `search-index.json` + `search-index.bin` asset pair. The manifest describes
 * one ArrayBuffer: packed `kinds` at offset 0 and 4-byte-aligned little-endian
 * `lines`. Both columns are viewed in place, never copied.
 */

export const ERR_QUICK_SEARCH_INDEX_FETCH = "ERR_QUICK_SEARCH_INDEX_FETCH";
export const ERR_QUICK_SEARCH_INDEX_LAYOUT = "ERR_QUICK_SEARCH_INDEX_LAYOUT";
export const ERR_QUICK_SEARCH_INDEX_DIGEST = "ERR_QUICK_SEARCH_INDEX_DIGEST";

export interface SearchIndexBinaryLayout {
  readonly file: "search-index.bin";
  readonly byteLength: number;
  readonly sha256: string;
  readonly kindsOffset: 0;
  readonly kindsByteLength: number;
  readonly linesOffset: number;
  readonly linesByteLength: number;
  readonly lineEncoding: "uint32-le";
}

export interface SearchIndexAssetManifest {
  readonly schemaVersion: 1;
  readonly bunTypesVersion: string;
  readonly bunRevision: string;
  readonly rowCount: number;
  readonly binary: SearchIndexBinaryLayout;
  readonly symbols: readonly string[];
  readonly leafPaths: readonly string[];
  readonly blobUrls: readonly string[];
  readonly searchFolded: readonly string[];
}

export interface HydratedSearchIndex {
  readonly manifest: SearchIndexAssetManifest;
  /** The single fetched buffer; both typed columns are views over it. */
  readonly buffer: ArrayBuffer;
  readonly kinds: Uint8Array;
  readonly lines: Uint32Array;
}

export interface LoadSearchIndexOptions {
  /** Base directory containing both assets. Defaults to document.baseURI. */
  readonly baseUrl?: string | URL | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const TEXT_DECODER = new TextDecoder();
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function fail(detail: string): never {
  throw new RangeError(`${ERR_QUICK_SEARCH_INDEX_LAYOUT}: ${detail}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value === "") {
    fail(`${key} must be a non-empty string`);
  }
  return value;
}

function integerField(
  record: Record<string, unknown>,
  key: string,
  minimum = 0,
): number {
  const value = record[key];
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    fail(`${key} must be an integer >= ${minimum}`);
  }
  return value as number;
}

function stringArrayField(
  record: Record<string, unknown>,
  key: string,
  rowCount: number,
): readonly string[] {
  const value = record[key];
  if (!Array.isArray(value) || value.length !== rowCount) {
    fail(`${key} must be an array of length ${rowCount}`);
  }
  for (let index = 0; index < value.length; index += 1) {
    if (typeof value[index] !== "string") {
      fail(`${key}[${index}] must be a string`);
    }
  }
  return value as readonly string[];
}

/** Validate the untrusted manifest published next to the binary asset. */
export function parseSearchIndexManifest(
  value: unknown,
): SearchIndexAssetManifest {
  if (!isRecord(value)) fail("manifest must be an object");
  if (value.schemaVersion !== 1) fail("schemaVersion must be 1");

  const bunTypesVersion = stringField(value, "bunTypesVersion");
  const bunRevision = stringField(value, "bunRevision");
  if (!COMMIT_RE.test(bunRevision)) {
    fail("bunRevision must be a 40-character lowercase commit SHA");
  }

  const rowCount = integerField(value, "rowCount");
  const binaryRaw = value.binary;
  if (!isRecord(binaryRaw)) fail("binary must be an object");
  if (binaryRaw.file !== "search-index.bin") {
    fail("binary.file must be search-index.bin");
  }
  const byteLength = integerField(binaryRaw, "byteLength");
  const sha256 = stringField(binaryRaw, "sha256");
  if (!SHA256_RE.test(sha256)) {
    fail("binary.sha256 must be a 64-character lowercase SHA-256");
  }
  if (binaryRaw.kindsOffset !== 0) fail("binary.kindsOffset must be 0");
  const kindsByteLength = integerField(binaryRaw, "kindsByteLength");
  const linesOffset = integerField(binaryRaw, "linesOffset");
  const linesByteLength = integerField(binaryRaw, "linesByteLength");
  if (binaryRaw.lineEncoding !== "uint32-le") {
    fail("binary.lineEncoding must be uint32-le");
  }
  if (kindsByteLength !== rowCount) {
    fail("binary.kindsByteLength must equal rowCount");
  }
  if (linesByteLength !== rowCount * 4) {
    fail("binary.linesByteLength must equal rowCount * 4");
  }
  if (linesOffset % 4 !== 0) {
    fail("binary.linesOffset must be 4-byte aligned");
  }
  if (linesOffset + linesByteLength > byteLength) {
    fail("lines column exceeds binary.byteLength");
  }

  return {
    schemaVersion: 1,
    bunTypesVersion,
    bunRevision,
    rowCount,
    binary: {
      file: "search-index.bin",
      byteLength,
      sha256,
      kindsOffset: 0,
      kindsByteLength,
      linesOffset,
      linesByteLength,
      lineEncoding: "uint32-le",
    },
    symbols: stringArrayField(value, "symbols", rowCount),
    leafPaths: stringArrayField(value, "leafPaths", rowCount),
    blobUrls: stringArrayField(value, "blobUrls", rowCount),
    searchFolded: stringArrayField(value, "searchFolded", rowCount),
  };
}

/** Construct the zero-copy views after structural validation. */
export function hydrateSearchIndex(
  manifestValue: unknown,
  buffer: ArrayBuffer,
): HydratedSearchIndex {
  const manifest = parseSearchIndexManifest(manifestValue);
  if (!LITTLE_ENDIAN) {
    fail("uint32-le hydration requires a little-endian host");
  }
  if (buffer.byteLength !== manifest.binary.byteLength) {
    fail(
      `byteLength mismatch: manifest=${manifest.binary.byteLength} fetched=${buffer.byteLength}`,
    );
  }
  if (manifest.binary.linesOffset % 4 !== 0) {
    fail("binary.linesOffset is not 4-byte aligned");
  }
  if (
    manifest.binary.linesOffset + manifest.binary.linesByteLength >
    buffer.byteLength
  ) {
    fail("lines view exceeds the fetched ArrayBuffer");
  }

  return {
    manifest,
    buffer,
    kinds: new Uint8Array(buffer, 0, manifest.rowCount),
    lines: new Uint32Array(
      buffer,
      manifest.binary.linesOffset,
      manifest.rowCount,
    ),
  };
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

async function fetchAsset(
  url: URL,
  kind: "json" | "binary",
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      cache: "no-cache",
      credentials: "same-origin",
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (cause) {
    throw new Error(
      `${ERR_QUICK_SEARCH_INDEX_FETCH}: ${kind} request failed for ${url.href}`,
      { cause },
    );
  }
  if (!response.ok) {
    throw new Error(
      `${ERR_QUICK_SEARCH_INDEX_FETCH}: ${kind} ${url.href} returned HTTP ${response.status}`,
    );
  }
  return response;
}

/**
 * Fetch and hydrate both assets in parallel. The binary SHA-256 is checked
 * before producing any column views.
 */
export async function loadSearchIndex(
  options: LoadSearchIndexOptions = {},
): Promise<HydratedSearchIndex> {
  const baseUrl =
    options.baseUrl ??
    (typeof document === "undefined" ? "http://localhost/" : document.baseURI);
  const base = baseUrl instanceof URL ? baseUrl : new URL(baseUrl);
  const manifestUrl = new URL("search-index.json", base);
  const binaryUrl = new URL("search-index.bin", base);
  const fetchImpl = options.fetchImpl ?? fetch;

  const [manifestResponse, binaryResponse] = await Promise.all([
    fetchAsset(manifestUrl, "json", fetchImpl, options.signal),
    fetchAsset(binaryUrl, "binary", fetchImpl, options.signal),
  ]);
  const [manifestValue, buffer] = await Promise.all([
    manifestResponse.json() as Promise<unknown>,
    binaryResponse.arrayBuffer(),
  ]);
  const manifest = parseSearchIndexManifest(manifestValue);
  const digest = await sha256Hex(buffer);
  if (digest !== manifest.binary.sha256) {
    throw new Error(
      `${ERR_QUICK_SEARCH_INDEX_DIGEST}: expected=${manifest.binary.sha256} actual=${digest}`,
    );
  }
  return hydrateSearchIndex(manifest, buffer);
}

export function searchIndexTextDecoder(): TextDecoder {
  return TEXT_DECODER;
}
