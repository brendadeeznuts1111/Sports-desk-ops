/**
 * @file packages/sportsdesk-ops/src/dashboard/catalog_kind_adapter.ts
 * @description Build-time adapter from catalog symbol kinds to the packed
 * one-byte dashboard index kind. The catalog governor owns the long-name
 * union; this module owns the nibble mapping.
 */

import {
  DOMAIN_SOA_DIM,
  DOMAIN_BUN_NATIVE,
  DOMAIN_WEB_GLOBALS,
  DOMAIN_NODE_CORE,
  DOMAIN_NODE_NEXT,
  SYM_MODULE,
  SYM_FUNCTION,
  SYM_CLASS,
  SYM_INTERFACE,
  SYM_TYPE,
  SYM_NAMESPACE,
  SYM_CONST,
  packKindByte,
  type PackedKind,
} from "./bun_types_kind_pack.ts";
import {
  isBunSymbolKind,
  type BunSymbolKind,
} from "../catalog/bun_symbol_kinds.ts";
import { ERR_INDEX_KIND_OUT_OF_RANGE } from "./errors.ts";

export type EntryDomain =
  | typeof DOMAIN_SOA_DIM
  | typeof DOMAIN_BUN_NATIVE
  | typeof DOMAIN_WEB_GLOBALS
  | typeof DOMAIN_NODE_CORE
  | typeof DOMAIN_NODE_NEXT;

const MIN_DOMAIN = DOMAIN_SOA_DIM;
const MAX_DOMAIN = DOMAIN_NODE_NEXT;

/**
 * Compile-time exhaustive map from the catalog governor's `BunSymbolKind`
 * to the 4-bit low nibble used by `SearchIndexTable.kinds`. A new catalog kind
 * breaks this file until it is mapped.
 */
export const CATALOG_KIND_TO_NIBBLE: Readonly<Record<BunSymbolKind, number>> = {
  Function: SYM_FUNCTION,
  Class: SYM_CLASS,
  Interface: SYM_INTERFACE,
  Type: SYM_TYPE,
  Namespace: SYM_NAMESPACE,
  Variable: SYM_CONST,
};

export interface RawCatalogIndexRow {
  readonly domain: EntryDomain;
  /** `null` for module-level headers or SoA dimension roots. */
  readonly catalogKind: BunSymbolKind | null;
}

function assertValidDomain(domain: number): asserts domain is EntryDomain {
  if (!Number.isInteger(domain) || domain < MIN_DOMAIN || domain > MAX_DOMAIN) {
    throw new RangeError(`${ERR_INDEX_KIND_OUT_OF_RANGE}: domain=${domain}`);
  }
}

/**
 * Build-time adapter: validates domain and catalog kind, then packs into one
 * byte. Fails fast during AST index compilation instead of masking a bad nibble.
 */
export function adaptCatalogKindToPackedByte(
  domain: EntryDomain,
  catalogKind: BunSymbolKind | null,
): PackedKind {
  assertValidDomain(domain);

  if (catalogKind === null) {
    return packKindByte(domain, SYM_MODULE);
  }

  // The type is compile-time only; catalog rows can arrive from JSON/CLI.
  if (!isBunSymbolKind(catalogKind)) {
    throw new RangeError(
      `${ERR_INDEX_KIND_OUT_OF_RANGE}: catalogKind=${String(catalogKind)}`,
    );
  }

  return packKindByte(domain, CATALOG_KIND_TO_NIBBLE[catalogKind]);
}

/**
 * Emits the packed `kinds: Uint8Array` column for SearchIndexTable.
 */
export function compilePackedKindsColumn(
  rows: readonly RawCatalogIndexRow[],
): Uint8Array {
  const out = new Uint8Array(rows.length);
  for (const [index, row] of rows.entries()) {
    out[index] = adaptCatalogKindToPackedByte(row.domain, row.catalogKind);
  }
  return out;
}
