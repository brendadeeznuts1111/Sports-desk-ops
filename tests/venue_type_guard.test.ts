import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import {
  contractCount,
  contractPriceCents,
  contractPriceCentsFromDollars,
  isContractCount,
  isContractPriceCents,
} from "../lib/brand.ts";
import {
  VENUE_REGISTRY,
  venueKindForType,
  type VenueId,
  type VenueType,
} from "../lib/domain_venue_registry.ts";
import {
  toKalshiOrderbookCents,
  type KalshiLevelCents,
} from "../lib/kalshi_client.ts";
import {
  toPolymarketBookCents,
  type PolymarketLevelCents,
} from "../lib/polymarket_quote.ts";
import { EXPOSURE_VENDOR_ID, SOA_VENUE_ID } from "../lib/venue_book_soa.ts";
import {
  COLD_VENUE_REGISTRY,
  coldVenueByDomainId,
  coldVenueByNumericId,
  EXPOSURE_VENDOR_TYPE_NAMES,
  LIQUIDITY_VENDOR_TYPE_NAMES,
  RESERVED_VENUE_ID_NOVIG,
  SOA_VENUE_TYPE_NAMES,
  THIN_BOOK_REJECT_TRIP_THRESHOLD,
  type CircuitState,
  type ColdVendorTypeLabel,
} from "../lib/venue_cold_registry.ts";
import {
  compareRatchetBaseline,
  HANDWRITTEN_VENUE_UNIONS_BASELINE_PATH,
  type RatchetBaseline,
  scanRepoHandwrittenVenueUnions,
} from "../scripts/check_code_hygiene_baselines.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

const VALID_VENUE_TYPES: ReadonlySet<VenueType> = new Set([
  "house_banked_sportsbook",
  "clob_prediction_market",
  "p2p_exchange",
  "broker_aggregator",
  "internal",
]);

const FORBIDDEN_IDENTS = [
  "venue_cold_registry",
  "COLD_VENUE_REGISTRY",
  "ColdVenueRecord",
  "coldVenueByNumericId",
  "coldVenueByDomainId",
  "maxUnhedgedCents",
  "thinBookRejects",
  "THIN_BOOK_REJECT_TRIP_THRESHOLD",
] as const;
const FORBIDDEN_IDENT_SET = new Set<string>(FORBIDDEN_IDENTS);

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".ts") || file.endsWith(".mts") || file.endsWith(".cts")) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

function isLocalHelperName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (
    (ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  return false;
}

function parse(source: string, file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(file),
  );
}

/**
 * Module specifiers and value/type identifiers from the cold-registry surface.
 * A string literal, a comment, or a same-named local helper is not a reference.
 */
export function referencesColdRegistry(source: string, file: string): boolean {
  const sf = parse(source, file);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.includes("venue_cold_registry")
    ) {
      found = true;
    } else if (ts.isCallExpression(node) && node.arguments[0] !== undefined) {
      const callee = node.expression;
      const dynamic =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === "require");
      const arg = node.arguments[0];
      if (
        dynamic &&
        ts.isStringLiteralLike(arg) &&
        arg.text.includes("venue_cold_registry")
      ) {
        found = true;
      }
    } else if (
      ts.isIdentifier(node) &&
      FORBIDDEN_IDENT_SET.has(node.text) &&
      !isLocalHelperName(node)
    ) {
      found = true;
    } else if (
      ts.isPropertyAccessExpression(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isPropertySignature(node) ||
      ts.isPropertyDeclaration(node)
    ) {
      const name = node.name;
      if (
        name !== undefined &&
        ts.isIdentifier(name) &&
        FORBIDDEN_IDENT_SET.has(name.text)
      ) {
        found = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * A `circuitState` identifier, property, or type name. String literals and a
 * local helper's own declaration name are not reads of the registry field.
 */
export function referencesCircuitState(source: string, file: string): boolean {
  const sf = parse(source, file);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      ts.isIdentifier(node) &&
      node.text === "circuitState" &&
      !isLocalHelperName(node)
    ) {
      found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("venue-type registry and union guards", () => {
  test("every registered venue has a valid venueType agreeing with kind, and no new venues were registered", () => {
    const ids = (Object.keys(VENUE_REGISTRY) as VenueId[]).sort();
    expect(ids).toEqual([
      "desk",
      "f402",
      "gslive_partner118",
      "kalshi",
      "lakehouse",
      "polymarket",
    ]);

    for (const id of ids) {
      const entry = VENUE_REGISTRY[id];
      expect(VALID_VENUE_TYPES.has(entry.venueType)).toBe(true);
      expect(venueKindForType(entry.venueType)).toBe(entry.kind);
    }
  });

  test("cold AoS registry maps existing tradeable venues to numeric IDs and keeps NOVIG=12 reserved only", () => {
    expect(THIN_BOOK_REJECT_TRIP_THRESHOLD).toBe(3);
    expect(RESERVED_VENUE_ID_NOVIG).toBe(12);
    expect(COLD_VENUE_REGISTRY.length).toBe(4);

    expect(coldVenueByDomainId("f402")?.vendorId).toBe(
      EXPOSURE_VENDOR_ID.FANTASY_402,
    );
    expect(coldVenueByDomainId("gslive_partner118")?.vendorId).toBe(
      EXPOSURE_VENDOR_ID.PARTNER_118,
    );
    expect(coldVenueByNumericId(SOA_VENUE_ID.KALSHI)?.domainVenueId).toBe(
      "kalshi",
    );
    expect(
      coldVenueByNumericId(SOA_VENUE_ID.POLYMARKET_US)?.domainVenueId,
    ).toBe("polymarket");
    expect(coldVenueByNumericId(RESERVED_VENUE_ID_NOVIG)).toBeNull();

    // Enum name tables cover every declared numeric code
    const states: readonly CircuitState[] = ["OPEN", "MAKER_ONLY", "HALTED"];
    expect(states.length).toBe(3);
    const vendorLabel: ColdVendorTypeLabel = EXPOSURE_VENDOR_TYPE_NAMES[0]!;
    expect(vendorLabel).toBe("PPH_PLATFORM");
    expect(LIQUIDITY_VENDOR_TYPE_NAMES[0]).toBe("DIRECT_EXCHANGE_API");
    expect(SOA_VENUE_TYPE_NAMES[0]).toBe("HOUSE_SPORTSBOOK");
    expect(SOA_VENUE_TYPE_NAMES[1]).toBe("PREDICTION_CLOB");
    expect(SOA_VENUE_TYPE_NAMES[2]).toBe("P2P_EXCHANGE");
    expect(SOA_VENUE_TYPE_NAMES[3]).toBe("AGGREGATOR");
  });

  test("no non-test file outside lib/venue_cold_registry.ts imports venue_cold_registry or references maxUnhedgedCents/thinBookRejects, and no execution/hedge/placement path reads circuitState", () => {
    const glob = new Bun.Glob("**/*.{ts,tsx,js,mjs}");
    const importViolations: string[] = [];
    const executionCircuitViolations: string[] = [];
    const executionPathRe =
      /^(?:lib\/(?:execution_|kalshi_|polymarket_|rebet_|live_|weight_tier_|book_walk_fees|venue_book_soa|f402_)|cli\/|services\/)/u;

    for (const rel of glob.scanSync(REPO_ROOT)) {
      if (
        rel === "lib/venue_cold_registry.ts" ||
        rel.startsWith("tests/") ||
        rel.startsWith("node_modules/") ||
        rel.startsWith("dist/") ||
        rel.endsWith(".test.ts") ||
        rel.endsWith(".test.tsx")
      ) {
        continue;
      }
      const src = readFileSync(join(REPO_ROOT, rel), "utf8");
      if (
        FORBIDDEN_IDENTS.some((name) => src.includes(name)) &&
        referencesColdRegistry(src, rel)
      ) {
        importViolations.push(rel);
      }
      if (
        executionPathRe.test(rel) &&
        src.includes("circuitState") &&
        referencesCircuitState(src, rel)
      ) {
        executionCircuitViolations.push(rel);
      }
    }
    expect(importViolations).toEqual([]);
    expect(executionCircuitViolations).toEqual([]);
  });

  test("a comment, a string, and a local helper do not read circuitState or the cold registry", () => {
    const source = [
      "// circuitState venue_cold_registry COLD_VENUE_REGISTRY maxUnhedgedCents",
      'const note = "circuitState thinBookRejects coldVenueByDomainId";',
      "function circuitState(): number { return 0; }",
      "function coldVenueByNumericId(): number { return circuitState(); }",
      "export const label = note;",
    ].join("\n");
    expect(referencesColdRegistry(source, "lib/execution_local.ts")).toBe(
      false,
    );
    // The call `circuitState()` is a read of that name, so the helper above
    // stays a declaration-only false positive in the assertion that follows.
    const declarationOnly = [
      "// circuitState",
      'const note = "circuitState";',
      "function circuitState(): number { return 0; }",
      "export const label = note;",
    ].join("\n");
    expect(
      referencesCircuitState(declarationOnly, "lib/execution_local.ts"),
    ).toBe(false);
    expect(
      referencesCircuitState(
        "export const state = book.circuitState;\n",
        "lib/execution_book.ts",
      ),
    ).toBe(true);
    expect(
      referencesColdRegistry(
        'import { COLD_VENUE_REGISTRY } from "./venue_cold_registry.ts";\nexport const rows = COLD_VENUE_REGISTRY;\n',
        "lib/execution_import.ts",
      ),
    ).toBe(true);
  });

  test("lib/execution_decision.ts does not define or export walkBookWithFees", () => {
    const execSrc = readFileSync(
      join(REPO_ROOT, "lib/execution_decision.ts"),
      "utf8",
    );
    expect(execSrc).not.toContain("walkBookWithFees");
  });

  test("no new hand-written venue string unions appear outside lib/domain_venue_registry.ts", () => {
    const baseline = JSON.parse(
      readFileSync(HANDWRITTEN_VENUE_UNIONS_BASELINE_PATH, "utf8"),
    ) as RatchetBaseline;
    expect(baseline.schemaVersion).toBe(1);
    expect(baseline.metric).toBe("handwritten-venue-unions");

    const handwrittenVenueUnions = scanRepoHandwrittenVenueUnions();
    const diff = compareRatchetBaseline(baseline, handwrittenVenueUnions);
    expect(diff.regressions).toEqual([]);
    expect(diff.ok).toBe(true);
  }, 30_000);

  test("ContractPriceCents and ContractCount brands enforce valid domains and power read-only book views", () => {
    expect(isContractPriceCents(1)).toBe(true);
    expect(isContractPriceCents(55)).toBe(true);
    expect(isContractPriceCents(99)).toBe(true);
    expect(isContractPriceCents(0)).toBe(false);
    expect(isContractPriceCents(100)).toBe(false);
    expect(isContractPriceCents(55.5)).toBe(false);
    expect(isContractPriceCents(Number.NaN)).toBe(false);

    expect<number>(contractPriceCents(57)).toBe(57);
    expect(() => contractPriceCents(0)).toThrow(RangeError);
    expect(() => contractPriceCents(100)).toThrow(RangeError);
    expect(() => contractPriceCents(42.5)).toThrow(RangeError);

    expect(contractPriceCentsFromDollars(0.56)).toBe(contractPriceCents(56));
    expect(contractPriceCentsFromDollars(0)).toBeNull();
    expect(contractPriceCentsFromDollars(1)).toBeNull();

    expect(isContractCount(0)).toBe(true);
    expect(isContractCount(125.5)).toBe(true);
    expect(isContractCount(-1)).toBe(false);
    expect(isContractCount(Number.POSITIVE_INFINITY)).toBe(false);
    expect<number>(contractCount(10)).toBe(10);
    expect(() => contractCount(-0.01)).toThrow(RangeError);

    const polyCents = toPolymarketBookCents({
      bids: [{ price: 0.54, size: 100 }],
      asks: [{ price: 0.56, size: 250 }],
    });
    const expectedPolyBids: readonly PolymarketLevelCents[] = [
      { priceCents: contractPriceCents(54), size: contractCount(100) },
    ];
    expect(polyCents.bids).toEqual(expectedPolyBids);
    expect(polyCents.asks).toEqual([
      { priceCents: contractPriceCents(56), size: contractCount(250) },
    ]);

    const kalshiCents = toKalshiOrderbookCents({
      yes: [{ price: 0.55, size: 80 }],
      no: [{ price: 0.43, size: 120 }],
    });
    const expectedKalshiYes: readonly KalshiLevelCents[] = [
      { priceCents: contractPriceCents(55), size: contractCount(80) },
    ];
    expect(kalshiCents.yes).toEqual(expectedKalshiYes);
    expect(kalshiCents.no).toEqual([
      { priceCents: contractPriceCents(43), size: contractCount(120) },
    ]);
  });
});
