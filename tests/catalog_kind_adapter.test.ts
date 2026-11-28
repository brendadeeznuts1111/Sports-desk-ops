import { describe, expect, test } from "bun:test";
import {
  BUN_SYMBOL_KINDS,
  BUN_SYMBOL_KIND_CODES,
  KIND_LABELS,
  type BunSymbolCode,
  type BunSymbolKind,
} from "../packages/sportsdesk-ops/src/catalog/bun_symbol_kinds.ts";
import {
  adaptCatalogKindToPackedByte,
  CATALOG_KIND_TO_NIBBLE,
  compilePackedKindsColumn,
  type EntryDomain,
} from "../packages/sportsdesk-ops/src/dashboard/catalog_kind_adapter.ts";
import {
  DOMAIN_BUN_NATIVE,
  DOMAIN_NODE_CORE,
  DOMAIN_NODE_NEXT,
  DOMAIN_SOA_DIM,
  DOMAIN_WEB_GLOBALS,
  packKindByte,
  SYM_CLASS,
  SYM_CONST,
  SYM_FUNCTION,
  SYM_INTERFACE,
  SYM_MODULE,
  SYM_NAMESPACE,
  SYM_TYPE,
  unpackDomain,
  unpackKind,
} from "../packages/sportsdesk-ops/src/dashboard/bun_types_kind_pack.ts";
import { ERR_INDEX_KIND_OUT_OF_RANGE } from "../packages/sportsdesk-ops/src/dashboard/errors.ts";

const TABLE: ReadonlyArray<
  readonly [BunSymbolCode, BunSymbolKind, number, string]
> = [
  ["F", "Function", SYM_FUNCTION, "fn"],
  ["C", "Class", SYM_CLASS, "cls"],
  ["I", "Interface", SYM_INTERFACE, "iface"],
  ["T", "Type", SYM_TYPE, "type"],
  ["N", "Namespace", SYM_NAMESPACE, "ns"],
  ["V", "Variable", SYM_CONST, "val"],
];

describe("catalog kind adapter", () => {
  test("code, label, and nibble agree with the table", () => {
    for (const [code, label, nibble] of TABLE) {
      expect(KIND_LABELS[code]).toBe(label);
      expect(BUN_SYMBOL_KIND_CODES[label]).toBe(code);
      expect(CATALOG_KIND_TO_NIBBLE[label]).toBe(nibble);
    }
    expect(BUN_SYMBOL_KINDS).toHaveLength(TABLE.length);
  });

  test("null maps to the module nibble", () => {
    expect(Number(adaptCatalogKindToPackedByte(DOMAIN_SOA_DIM, null))).toBe(
      0x00,
    );
    expect(Number(adaptCatalogKindToPackedByte(DOMAIN_NODE_CORE, null))).toBe(
      0x30,
    );
    expect(
      unpackKind(adaptCatalogKindToPackedByte(DOMAIN_NODE_CORE, null)),
    ).toBe(SYM_MODULE);
  });

  test("packs domain in the high nibble and kind in the low nibble", () => {
    const packed = adaptCatalogKindToPackedByte(DOMAIN_NODE_CORE, "Class");
    expect(Number(packed)).toBe(0x32);
    expect(unpackDomain(packed)).toBe(DOMAIN_NODE_CORE);
    expect(unpackKind(packed)).toBe(SYM_CLASS);
  });

  test("rejects a domain outside the allocated range", () => {
    expect(() => adaptCatalogKindToPackedByte(5 as EntryDomain, null)).toThrow(
      ERR_INDEX_KIND_OUT_OF_RANGE,
    );
    expect(() => packKindByte(16, SYM_MODULE)).toThrow(RangeError);
    expect(() => packKindByte(0, 16)).toThrow(RangeError);
    expect(() => packKindByte(0, -1)).toThrow(RangeError);
  });

  test("rejects an unknown runtime catalog kind", () => {
    expect(() =>
      adaptCatalogKindToPackedByte(
        DOMAIN_BUN_NATIVE,
        "Enum" as unknown as BunSymbolKind,
      ),
    ).toThrow(ERR_INDEX_KIND_OUT_OF_RANGE);
  });

  test("compiles the packed column in row order", () => {
    const column = compilePackedKindsColumn([
      { domain: DOMAIN_BUN_NATIVE, catalogKind: "Function" },
      { domain: DOMAIN_WEB_GLOBALS, catalogKind: null },
    ]);
    expect([...column]).toEqual([0x11, 0x20]);
  });
});
