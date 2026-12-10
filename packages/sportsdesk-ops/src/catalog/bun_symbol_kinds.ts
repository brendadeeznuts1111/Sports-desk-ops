/**
 * @file packages/sportsdesk-ops/src/catalog/bun_symbol_kinds.ts
 * @description Catalog governor for the single-letter symbol codes used by the
 * packed dashboard index. The authoritative long-name union lives in
 * `../lib/bun_surface_dts_inventory.ts`; this module maps it to wire codes and
 * labels without redefining the catalog.
 */

import type { BunSymbolKind } from "../lib/bun_surface_dts_inventory.ts";

export type { BunSymbolKind };

/** Wire codes, in nibble order (module is reserved at 0). */
export const BUN_SYMBOL_KINDS = ["F", "C", "I", "T", "N", "V"] as const;

export type BunSymbolCode = (typeof BUN_SYMBOL_KINDS)[number];

/** Code -> long label, as rendered by the dashboard badge. */
export const KIND_LABELS: Readonly<Record<BunSymbolCode, BunSymbolKind>> = {
  F: "Function",
  C: "Class",
  I: "Interface",
  T: "Type",
  N: "Namespace",
  V: "Variable",
};

/** Long catalog name -> single-letter code. */
export const BUN_SYMBOL_KIND_CODES: Readonly<
  Record<BunSymbolKind, BunSymbolCode>
> = {
  Function: "F",
  Class: "C",
  Interface: "I",
  Type: "T",
  Namespace: "N",
  Variable: "V",
};

export function isBunSymbolCode(value: unknown): value is BunSymbolCode {
  return (
    typeof value === "string" &&
    (BUN_SYMBOL_KINDS as readonly string[]).includes(value)
  );
}

/** Runtime guard for untyped catalog rows; the TypeScript union is compile-time only. */
export function isBunSymbolKind(value: unknown): value is BunSymbolKind {
  return (
    typeof value === "string" && Object.hasOwn(BUN_SYMBOL_KIND_CODES, value)
  );
}
