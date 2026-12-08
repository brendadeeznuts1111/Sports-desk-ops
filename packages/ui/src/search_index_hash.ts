/**
 * @file packages/ui/src/search_index_hash.ts
 * @description Structured hash codec for a selected Bun API search result.
 * The hash carries only row identity (symbol, leaf path, line); the hydrated
 * index remains the source of truth for the pinned blob URL and breadcrumb.
 */

export const QUICK_SEARCH_HASH_PATH = "/search-index" as const;
export const ERR_QUICK_SEARCH_HASH_INVALID = "ERR_QUICK_SEARCH_HASH_INVALID";

import type { HydratedSearchIndex } from "./search_index_hydrator.ts";

export interface SearchIndexSelection {
  readonly symbol: string;
  readonly leafPath: string;
  readonly line: number;
}

export function isSearchIndexHash(hash: string): boolean {
  return (
    hash === `#${QUICK_SEARCH_HASH_PATH}` ||
    hash.startsWith(`#${QUICK_SEARCH_HASH_PATH}?`)
  );
}

export function encodeSearchIndexHash(selection: SearchIndexSelection): string {
  const symbol = selection.symbol.trim();
  const leafPath = selection.leafPath.trim();
  if (symbol === "" || leafPath === "" || selection.line < 1) {
    throw new RangeError(
      `${ERR_QUICK_SEARCH_HASH_INVALID}: symbol, leafPath and line are required`,
    );
  }
  if (!Number.isSafeInteger(selection.line)) {
    throw new RangeError(
      `${ERR_QUICK_SEARCH_HASH_INVALID}: line must be a safe integer`,
    );
  }
  const params = new URLSearchParams();
  params.set("symbol", symbol);
  params.set("path", leafPath);
  params.set("line", String(selection.line));
  return `#${QUICK_SEARCH_HASH_PATH}?${params.toString()}`;
}

export function parseSearchIndexHash(
  hash: string,
): SearchIndexSelection | null {
  if (!isSearchIndexHash(hash)) return null;
  const queryAt = hash.indexOf("?");
  if (queryAt < 0) return null;
  const params = new URLSearchParams(hash.slice(queryAt + 1));
  const symbol = params.get("symbol")?.trim() ?? "";
  const leafPath = params.get("path")?.trim() ?? "";
  const lineRaw = params.get("line") ?? "";
  if (symbol === "" || leafPath === "" || !/^\d+$/.test(lineRaw)) return null;
  const line = Number(lineRaw);
  if (!Number.isSafeInteger(line) || line < 1) return null;
  return { symbol, leafPath, line };
}

/** Find the exact hydrated row represented by a hash selection. */
export function findSearchIndexSelection(
  index: HydratedSearchIndex,
  selection: SearchIndexSelection,
): number {
  for (
    let entryIndex = 0;
    entryIndex < index.manifest.rowCount;
    entryIndex += 1
  ) {
    if (
      index.manifest.symbols[entryIndex] === selection.symbol &&
      index.manifest.leafPaths[entryIndex] === selection.leafPath &&
      index.lines[entryIndex] === selection.line
    ) {
      return entryIndex;
    }
  }
  return -1;
}
