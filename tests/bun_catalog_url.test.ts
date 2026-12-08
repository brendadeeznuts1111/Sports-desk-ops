import { describe, expect, test } from "bun:test";

import {
  assertCanonicalReferencePathname,
  CATALOG_URL_ERROR_CODES,
  CatalogUrlError,
  catalogDescriptorForSymbol,
  resolveCatalogReference,
  type AstSymbolDescriptor,
  type CatalogLane,
  type CatalogPillar,
} from "../lib/bun_catalog_url.ts";
import { BUN_ROOT_REFERENCE_SYMBOLS } from "../lib/bun_urls.ts";

interface CatalogCase {
  readonly descriptor: AstSymbolDescriptor;
  readonly expectedPathname: string;
  readonly expectedPillar: CatalogPillar;
  readonly expectedLane: CatalogLane;
}

const CATALOG_CASES: readonly CatalogCase[] = [
  // Bun.* -> /reference/bun/*
  {
    descriptor: { sourceModule: "Bun", symbolPath: "Bun", kind: "N" },
    expectedPathname: "/reference/bun",
    expectedPillar: "bun-apis",
    expectedLane: "runtime",
  },
  {
    descriptor: {
      sourceModule: "Bun",
      symbolPath: "Bun.FormDataEntryValue",
      kind: "I",
    },
    expectedPathname: "/reference/bun/FormDataEntryValue",
    expectedPillar: "bun-apis",
    expectedLane: "runtime",
  },
  {
    descriptor: {
      sourceModule: "Bun",
      symbolPath: "ArchiveOptions.format",
      kind: "P",
    },
    expectedPathname: "/reference/bun/ArchiveOptions/format",
    expectedPillar: "bun-apis",
    expectedLane: "runtime",
  },
  {
    descriptor: {
      sourceModule: "Bun",
      symbolPath: "Bun.inspect.custom",
      kind: "Co",
    },
    expectedPathname: "/reference/bun/inspect/custom",
    expectedPillar: "bun-apis",
    expectedLane: "runtime",
  },
  {
    descriptor: {
      sourceModule: "Bun",
      symbolPath: "Bun.dns.getCacheStats",
      kind: "M",
    },
    expectedPathname: "/reference/bun/dns/getCacheStats",
    expectedPillar: "bun-apis",
    expectedLane: "runtime",
  },
  {
    descriptor: { sourceModule: "Bun", symbolPath: "Bun.S3Client", kind: "C" },
    expectedPathname: "/reference/bun/S3Client",
    expectedPillar: "bun-apis",
    expectedLane: "runtime",
  },
  {
    descriptor: { sourceModule: "Bun", symbolPath: "Bun.diff", kind: "N" },
    expectedPathname: "/reference/bun/diff",
    expectedPillar: "bun-apis",
    expectedLane: "runtime",
  },

  // bun:test -> /reference/bun/test/* (isolated test lane)
  {
    descriptor: { sourceModule: "bun:test", symbolPath: "bun:test", kind: "N" },
    expectedPathname: "/reference/bun/test",
    expectedPillar: "bun-apis",
    expectedLane: "test",
  },
  {
    descriptor: { sourceModule: "bun:test", symbolPath: "Test.for", kind: "M" },
    expectedPathname: "/reference/bun/test/Test/for",
    expectedPillar: "bun-apis",
    expectedLane: "test",
  },
  {
    descriptor: {
      sourceModule: "bun:test",
      symbolPath: "Test.each",
      kind: "M",
    },
    expectedPathname: "/reference/bun/test/Test/each",
    expectedPillar: "bun-apis",
    expectedLane: "test",
  },
  {
    descriptor: {
      sourceModule: "bun:test",
      symbolPath: "TestWithContext.aroundEach",
      kind: "M",
    },
    expectedPathname: "/reference/bun/test/TestWithContext/aroundEach",
    expectedPillar: "bun-apis",
    expectedLane: "test",
  },
  {
    descriptor: {
      sourceModule: "bun:test",
      symbolPath: "TestWithContext.override",
      kind: "M",
    },
    expectedPathname: "/reference/bun/test/TestWithContext/override",
    expectedPillar: "bun-apis",
    expectedLane: "test",
  },

  // Other bun:* modules
  {
    descriptor: {
      sourceModule: "bun:sqlite",
      symbolPath: "Database.query",
      kind: "M",
    },
    expectedPathname: "/reference/bun/sqlite/Database/query",
    expectedPillar: "bun-apis",
    expectedLane: "runtime",
  },
  {
    descriptor: { sourceModule: "bun:ffi", symbolPath: "dlopen", kind: "F" },
    expectedPathname: "/reference/bun/ffi/dlopen",
    expectedPillar: "bun-apis",
    expectedLane: "runtime",
  },

  // namespace bun -> globals pillar, canonical /reference/bun (legacy /reference/globals/bun 404s)
  {
    descriptor: { sourceModule: "namespace bun", symbolPath: "bun", kind: "N" },
    expectedPathname: "/reference/bun",
    expectedPillar: "globals",
    expectedLane: "runtime",
  },
  {
    descriptor: { sourceModule: "namespace bun", symbolPath: "Bun", kind: "N" },
    expectedPathname: "/reference/bun",
    expectedPillar: "globals",
    expectedLane: "runtime",
  },
  {
    descriptor: {
      sourceModule: "namespace bun",
      symbolPath: "main",
      kind: "V",
    },
    expectedPathname: "/reference/bun/main",
    expectedPillar: "globals",
    expectedLane: "runtime",
  },
  {
    descriptor: {
      sourceModule: "namespace bun",
      symbolPath: "WhichOptions.PATH",
      kind: "P",
    },
    expectedPathname: "/reference/bun/WhichOptions/PATH",
    expectedPillar: "globals",
    expectedLane: "runtime",
  },
  {
    descriptor: {
      sourceModule: "namespace bun",
      symbolPath: "Server.hostname",
      kind: "P",
    },
    expectedPathname: "/reference/bun/Server/hostname",
    expectedPillar: "globals",
    expectedLane: "runtime",
  },
];

describe("resolveCatalogReference", () => {
  test.each(CATALOG_CASES)(
    "maps $descriptor.sourceModule :: $descriptor.symbolPath -> $expectedPathname",
    ({ descriptor, expectedPathname, expectedPillar, expectedLane }) => {
      const resolved = resolveCatalogReference(descriptor);
      expect(resolved.pathname).toBe(expectedPathname);
      expect(resolved.url).toBe(`https://bun.com${expectedPathname}`);
      expect(resolved.pillar).toBe(expectedPillar);
      expect(resolved.lane).toBe(expectedLane);
      // The legacy uppercase spelling can never be emitted.
      expect(resolved.pathname.startsWith("/reference/globals/Bun")).toBe(
        false,
      );
      expect(resolved.pathname.startsWith("/reference/globals/")).toBe(false);
    },
  );

  test("every root reference symbol maps to /reference/bun/<symbol>", () => {
    const mismatched: string[] = [];
    for (const symbol of BUN_ROOT_REFERENCE_SYMBOLS) {
      const { pathname } = resolveCatalogReference({
        sourceModule: "Bun",
        symbolPath: `Bun.${symbol}`,
        kind: "N",
      });
      if (pathname !== `/reference/bun/${symbol}`)
        mismatched.push(`${symbol} -> ${pathname}`);
    }
    expect(mismatched).toEqual([]);
  });
});

describe("catalogDescriptorForSymbol", () => {
  test("qualified names carry their module; bare identifiers stay unguessed", () => {
    expect(catalogDescriptorForSymbol("Bun.diff")).toEqual({
      sourceModule: "Bun",
      symbolPath: "Bun.diff",
      kind: "N",
    });
    expect(catalogDescriptorForSymbol("bun:sqlite.Database.query")).toEqual({
      sourceModule: "bun:sqlite",
      symbolPath: "Database.query",
      kind: "N",
    });
    expect(catalogDescriptorForSymbol("bun:test")).toEqual({
      sourceModule: "bun:test",
      symbolPath: "bun:test",
      kind: "N",
    });
    for (const bare of ["AnsiTheme", "toString", "constructor", ""])
      expect(catalogDescriptorForSymbol(bare)).toBeNull();
  });
});

describe("CatalogUrlError fail-closed guards", () => {
  test("rejects uppercase /reference/globals/Bun paths and globals/Bun sourceModule", () => {
    expect(() =>
      assertCanonicalReferencePathname(
        "/reference/globals/Bun/WhichOptions/PATH",
      ),
    ).toThrow(CatalogUrlError);
    try {
      assertCanonicalReferencePathname("/reference/globals/Bun/main");
      throw new Error("expected CatalogUrlError");
    } catch (error) {
      expect((error as CatalogUrlError).code).toBe(
        CATALOG_URL_ERROR_CODES.UPPERCASE_GLOBALS_BUN,
      );
    }

    try {
      resolveCatalogReference({
        sourceModule: "globals/Bun",
        symbolPath: "main",
        kind: "V",
      });
      throw new Error("expected CatalogUrlError");
    } catch (error) {
      expect((error as CatalogUrlError).code).toBe(
        CATALOG_URL_ERROR_CODES.UPPERCASE_GLOBALS_BUN,
      );
    }
  });

  test("rejects malformed pathnames", () => {
    for (const pathname of [
      "bun/ImportKind",
      "/reference/bun/ImportKind/",
      "/reference/bun//ImportKind",
      "/reference/bun/ImportKind?x=1",
      "/reference/bun/ImportKind#frag",
      "/reference/../etc/passwd",
    ]) {
      expect(() => assertCanonicalReferencePathname(pathname)).toThrow(
        CatalogUrlError,
      );
    }
  });

  test("enforces runtime vs test lane decoupling", () => {
    expect(() =>
      resolveCatalogReference({
        sourceModule: "bun:test",
        symbolPath: "Test.for",
        kind: "M",
        expectedLane: "runtime",
      }),
    ).toThrow(CATALOG_URL_ERROR_CODES.LANE_MISMATCH);

    expect(() =>
      resolveCatalogReference({
        sourceModule: "namespace bun",
        symbolPath: "fileURLToPath",
        kind: "F",
        expectedLane: "test",
      }),
    ).toThrow(CATALOG_URL_ERROR_CODES.LANE_MISMATCH);
  });

  test("rejects path traversal, malformed segments and unsupported modules", () => {
    for (const symbolPath of [
      "S3Client..secret",
      "../etc/passwd",
      "S3Client/secrets",
      "S3Client\\secrets",
      "S3Client?x",
      "S3Client#frag",
    ]) {
      expect(() =>
        resolveCatalogReference({
          sourceModule: "Bun",
          symbolPath,
          kind: "C",
        }),
      ).toThrow(CATALOG_URL_ERROR_CODES.UNSAFE_SEGMENT);
    }

    expect(() =>
      resolveCatalogReference({
        sourceModule: "node:fs",
        symbolPath: "readFile",
        kind: "F",
      }),
    ).toThrow(CATALOG_URL_ERROR_CODES.UNSUPPORTED_MODULE);
  });
});
