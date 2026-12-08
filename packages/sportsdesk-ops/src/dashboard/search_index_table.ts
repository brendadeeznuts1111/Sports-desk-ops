/**
 * @file packages/sportsdesk-ops/src/dashboard/search_index_table.ts
 * @description Build-time SearchIndexTable extractor. Resolves the local
 * `@types/bun` install, verifies it matches the repo `.bun-version` pin, walks
 * the declaration AST, and emits the packed `kinds` column consumed by the
 * dashboard client.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  collectDtsClosureFiles,
  deriveAmbientDtsKindNumbers,
  resolveBunTypesRootDir,
  searchRootsFromModuleDir,
  type BunSymbolLocation,
} from "../lib/bun_surface_dts_inventory.ts";
import { DOMAIN_BUN_NATIVE } from "./bun_types_kind_pack.ts";
import {
  compilePackedKindsColumn,
  type EntryDomain,
  type RawCatalogIndexRow,
} from "./catalog_kind_adapter.ts";
import {
  assertAstSymbolLocationsInBounds,
  buildValidLeafMaxLines,
} from "../lib/gate_bun_doc_blob_sha.ts";
import {
  ERR_SEARCH_INDEX_BUN_TYPES_MISMATCH,
  ERR_SEARCH_INDEX_BUN_TYPES_PIN,
  ERR_SEARCH_INDEX_LINE_OUT_OF_RANGE,
} from "./errors.ts";

export const SEARCH_INDEX_TABLE_SCHEMA_VERSION = 1 as const;

const MAX_UINT32 = 0xffff_ffff;

/** Flat, column-oriented manifest consumed by the dashboard search index. */
export interface SearchIndexTable {
  readonly schemaVersion: typeof SEARCH_INDEX_TABLE_SCHEMA_VERSION;
  readonly bunTypesVersion: string;
  readonly bunRevision: string;
  readonly rowCount: number;
  /** One packed byte per row: high nibble = domain, low nibble = symbol kind. */
  readonly kinds: Uint8Array;
  readonly symbols: readonly string[];
  readonly leafPaths: readonly string[];
  /** 1-based declaration lines. */
  readonly lines: Uint32Array;
  readonly blobUrls: readonly string[];
}

export interface SearchIndexBuildMetadata {
  readonly bunTypesVersion: string;
  readonly bunRevision: string;
  readonly domain?: EntryDomain;
}

export interface DeriveSearchIndexOptions {
  /** Directory from which to walk upward to the repo `.bun-version`. */
  readonly startDir?: string;
  readonly bunRevision?: string;
  readonly domain?: EntryDomain;
}

export interface PinnedBunTypes {
  readonly repoRoot: string;
  readonly pinVersion: string;
  readonly installedVersion: string;
  readonly packageJsonPath: string;
  readonly entryPath: string;
}

function resolveFromRoot(
  specifier: string,
  repoRoot: string,
  code: string,
): string {
  try {
    return Bun.resolveSync(specifier, repoRoot);
  } catch (cause) {
    throw new Error(`${code}: cannot resolve ${specifier} from ${repoRoot}`, {
      cause,
    });
  }
}

/** Walk upward until the repository's `.bun-version` file is found. */
export function findRepoRoot(startDir: string = process.cwd()): string {
  let current = resolve(startDir);
  for (;;) {
    if (existsSync(join(current, ".bun-version"))) return current;
    const parent = dirname(current);
    if (parent === current) {
      throw new Error(
        `${ERR_SEARCH_INDEX_BUN_TYPES_PIN}: .bun-version not found from ${startDir}`,
      );
    }
    current = parent;
  }
}

/**
 * Resolves the locally installed `@types/bun` and fails closed unless its
 * package version exactly matches `.bun-version`.
 */
export function resolvePinnedBunTypes(
  startDir: string = process.cwd(),
): PinnedBunTypes {
  const repoRoot = findRepoRoot(startDir);
  const pinVersion = readFileSync(
    join(repoRoot, ".bun-version"),
    "utf8",
  ).trim();
  if (pinVersion === "") {
    throw new Error(`${ERR_SEARCH_INDEX_BUN_TYPES_PIN}: empty .bun-version`);
  }

  const packageJsonPath = resolveFromRoot(
    "@types/bun/package.json",
    repoRoot,
    ERR_SEARCH_INDEX_BUN_TYPES_PIN,
  );
  const metadata = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    version?: unknown;
  };
  if (typeof metadata.version !== "string" || metadata.version === "") {
    throw new Error(
      `${ERR_SEARCH_INDEX_BUN_TYPES_PIN}: @types/bun package.json has no version`,
    );
  }
  if (metadata.version !== pinVersion) {
    throw new RangeError(
      `${ERR_SEARCH_INDEX_BUN_TYPES_MISMATCH}: pin=${pinVersion} installed=${metadata.version}`,
    );
  }

  return {
    repoRoot,
    pinVersion,
    installedVersion: metadata.version,
    packageJsonPath,
    entryPath: resolveFromRoot(
      "@types/bun/index.d.ts",
      repoRoot,
      ERR_SEARCH_INDEX_BUN_TYPES_PIN,
    ),
  };
}

/**
 * Converts extracted declaration locations into the flat manifest. String
 * columns remain in row order; the hot-path numeric columns are typed arrays.
 */
export function buildSearchIndexTable(
  rows: readonly BunSymbolLocation[],
  metadata: SearchIndexBuildMetadata,
): SearchIndexTable {
  const domain = metadata.domain ?? DOMAIN_BUN_NATIVE;
  const rawRows: RawCatalogIndexRow[] = rows.map((row) => ({
    domain,
    catalogKind: row.kind,
  }));
  const kinds: Uint8Array = compilePackedKindsColumn(rawRows);
  const lines = new Uint32Array(rows.length);
  const symbols = Array.from<string>({ length: rows.length });
  const leafPaths = Array.from<string>({ length: rows.length });
  const blobUrls = Array.from<string>({ length: rows.length });

  for (const [index, row] of rows.entries()) {
    if (!Number.isInteger(row.line) || row.line < 1 || row.line > MAX_UINT32) {
      throw new RangeError(
        `${ERR_SEARCH_INDEX_LINE_OUT_OF_RANGE}: line=${row.line} symbol=${row.symbol}`,
      );
    }
    lines[index] = row.line;
    symbols[index] = row.symbol;
    leafPaths[index] = row.leafPath;
    blobUrls[index] = row.blobUrl;
  }

  return {
    schemaVersion: SEARCH_INDEX_TABLE_SCHEMA_VERSION,
    bunTypesVersion: metadata.bunTypesVersion,
    bunRevision: metadata.bunRevision,
    rowCount: rows.length,
    kinds,
    symbols,
    leafPaths,
    lines,
    blobUrls,
  };
}

/**
 * End-to-end extraction from the pinned local `@types/bun` AST. The returned
 * manifest is deterministic for a given types package and Bun revision.
 */
export function deriveSearchIndexTableFromBunTypes(
  options: DeriveSearchIndexOptions = {},
): SearchIndexTable {
  const pinned = resolvePinnedBunTypes(options.startDir);
  const packageDashboardDir = resolve(
    pinned.repoRoot,
    "packages/sportsdesk-ops/src/dashboard",
  );
  const searchRoots = [
    pinned.repoRoot,
    ...searchRootsFromModuleDir(packageDashboardDir),
  ];
  const dtsFiles = collectDtsClosureFiles(pinned.entryPath, searchRoots);
  const typesRootDir = resolveBunTypesRootDir(dtsFiles);
  const bunRevision = options.bunRevision ?? Bun.revision;
  const { symbolLocations } = deriveAmbientDtsKindNumbers(
    dtsFiles,
    typesRootDir,
    bunRevision,
  );
  assertAstSymbolLocationsInBounds(
    symbolLocations,
    buildValidLeafMaxLines(dtsFiles, typesRootDir),
  );

  return buildSearchIndexTable(symbolLocations, {
    bunTypesVersion: pinned.installedVersion,
    bunRevision,
    domain: options.domain ?? DOMAIN_BUN_NATIVE,
  });
}
