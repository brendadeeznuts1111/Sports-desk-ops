import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import {
  EXPOSURE_VENDOR_ID,
  ExposurePositionsSoA,
  LiquidityBookSoA,
  SOA_VENUE_ID,
} from "../lib/venue_book_soa.ts";
import {
  COLD_VENUE_REGISTRY,
  RESERVED_VENUE_ID_NOVIG,
} from "../lib/venue_cold_registry.ts";
import {
  BRAND_ASSET_REGISTRY,
  brandAssetKey,
  lookupBrandAsset,
  packHexToRgba32,
  PLACEHOLDER_NEUTRAL_ACCENT_HEX,
  PLACEHOLDER_NEUTRAL_ACCENT_RGBA32,
  PLACEHOLDER_NEUTRAL_SURFACE_HEX,
  resolveBrandLogoUrl,
} from "../packages/ui/src/venue_brand_registry.ts";
import {
  brandAccentByVenueId,
  buildBrandAccentByVenueId,
} from "../packages/ui/src/venue_brand_render_mirror.ts";
import {
  BRAND_SVG_FILE_MANIFEST,
  computeBrandAssetHashFromBytes,
  computeBrandAssetHashesFromDisk,
} from "../scripts/compute_brand_asset_hashes.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

const BRAND_SPECIFIER =
  /venue_brand_(?:registry|render_mirror)(?:\.ts)?(?:$|["'])/;

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".ts") || file.endsWith(".mts") || file.endsWith(".cts")) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

function specifierText(node: ts.Node): string | null {
  return ts.isStringLiteralLike(node) ? node.text : null;
}

/** True when the file imports or re-exports a brand table. Comments and ordinary strings do not. */
export function importsBrandTable(source: string, file: string): boolean {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(file),
  );
  let found = false;
  const matches = (spec: string): boolean => BRAND_SPECIFIER.test(spec);
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined
    ) {
      const spec = specifierText(node.moduleSpecifier);
      if (spec !== null && matches(spec)) found = true;
    } else if (ts.isCallExpression(node) && node.arguments[0] !== undefined) {
      const callee = node.expression;
      const dynamic =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) &&
          (callee.text === "require" || callee.text === "req"));
      const spec = specifierText(node.arguments[0]);
      if (dynamic && spec !== null && matches(spec)) found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:])\/\/.*$/gmu, "$1");
}

describe("cold AoS branding / asset registry (packages/ui/src/venue_brand_registry.ts)", () => {
  test("holds VENDOR (F402=1, P118=2) and VENUE (Kalshi=10, Polymarket US=11) with Novig=12 absent", () => {
    expect(BRAND_ASSET_REGISTRY.length).toBe(4);

    const f402 = lookupBrandAsset("VENDOR", EXPOSURE_VENDOR_ID.FANTASY_402);
    const p118 = lookupBrandAsset("VENDOR", EXPOSURE_VENDOR_ID.PARTNER_118);
    const kalshi = lookupBrandAsset("VENUE", SOA_VENUE_ID.KALSHI);
    const poly = lookupBrandAsset("VENUE", SOA_VENUE_ID.POLYMARKET_US);

    expect(f402).not.toBeNull();
    expect(p118).not.toBeNull();
    expect(kalshi).not.toBeNull();
    expect(poly).not.toBeNull();

    // Novig (12) is reserved constant only — no brand record
    expect(lookupBrandAsset("VENUE", RESERVED_VENUE_ID_NOVIG)).toBeNull();
    expect(lookupBrandAsset("VENDOR", RESERVED_VENUE_ID_NOVIG)).toBeNull();

    // Kalshi uses owner-supplied palette and display metadata
    expect(kalshi!.displayName).toBe("Kalshi DCM");
    expect(kalshi!.shortCode).toBe("KAL");
    expect(kalshi!.accentHex).toBe("#00D285");
    expect(kalshi!.surfaceHex).toBe("#00D2851A");
    expect(kalshi!.accentRgba32).toBe(0x00d285ff);

    // Others use clearly marked neutral placeholder colors awaiting owner values
    for (const rec of [f402!, p118!, poly!]) {
      expect(rec.accentHex).toBe(PLACEHOLDER_NEUTRAL_ACCENT_HEX);
      expect(rec.surfaceHex).toBe(PLACEHOLDER_NEUTRAL_SURFACE_HEX);
      expect(rec.accentRgba32).toBe(PLACEHOLDER_NEUTRAL_ACCENT_RGBA32);
    }

    // Entity IDs match cold registry numeric IDs
    for (const cold of COLD_VENUE_REGISTRY) {
      if (
        cold.venueId === SOA_VENUE_ID.KALSHI ||
        cold.venueId === SOA_VENUE_ID.POLYMARKET_US
      ) {
        expect(lookupBrandAsset("VENUE", cold.venueId)).not.toBeNull();
      } else {
        expect(lookupBrandAsset("VENDOR", cold.vendorId)).not.toBeNull();
      }
    }
  });

  test("accentRgba32 matches accentHex (alpha ff), shortCode is 3-6 ASCII, slug is URL-safe and unique per scope", () => {
    const seenKeys = new Set<string>();
    const seenSlugsPerScope = new Set<string>();

    for (const rec of BRAND_ASSET_REGISTRY) {
      expect(Number.isInteger(rec.entityId)).toBe(true);
      expect(rec.entityId).toBeGreaterThanOrEqual(0);
      expect(rec.entityId).toBeLessThanOrEqual(0xffff);

      const key = brandAssetKey(rec.entityScope, rec.entityId);
      expect(seenKeys.has(key)).toBe(false);
      seenKeys.add(key);

      expect(rec.shortCode).toMatch(/^[A-Z0-9]{3,6}$/);
      expect(rec.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      const scopedSlug = `${rec.entityScope}:${rec.slug}`;
      expect(seenSlugsPerScope.has(scopedSlug)).toBe(false);
      seenSlugsPerScope.add(scopedSlug);

      expect(rec.accentHex).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(rec.surfaceHex).toMatch(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/);
      expect(rec.accentRgba32).toBe(packHexToRgba32(rec.accentHex, 0xff));

      expect(rec.logoMarkUrl.endsWith(".svg")).toBe(true);
      expect(rec.wordmarkUrl.endsWith(".svg")).toBe(true);
    }

    expect(() => packHexToRgba32("#123" as `#${string}`)).toThrow(RangeError);
  });

  test("logoDarkUrl fallback helper returns logoMarkUrl when null and logoDarkUrl when supplied", () => {
    const kalshi = lookupBrandAsset("VENUE", SOA_VENUE_ID.KALSHI)!;
    expect(kalshi.logoDarkUrl).toBeNull();
    expect(resolveBrandLogoUrl(kalshi, "light")).toBe(kalshi.logoMarkUrl);
    expect(resolveBrandLogoUrl(kalshi, "dark")).toBe(kalshi.logoMarkUrl);

    const withDark = { ...kalshi, logoDarkUrl: "/assets/kal-mark-dark.svg" };
    expect(resolveBrandLogoUrl(withDark, "light")).toBe(kalshi.logoMarkUrl);
    expect(resolveBrandLogoUrl(withDark, "dark")).toBe(
      "/assets/kal-mark-dark.svg",
    );
  });

  test("assetHash matches SHA-256 recomputed directly from SVG bytes on disk", () => {
    const recomputed = computeBrandAssetHashesFromDisk(REPO_ROOT);
    expect(BRAND_SVG_FILE_MANIFEST.length).toBe(BRAND_ASSET_REGISTRY.length);

    for (const rec of BRAND_ASSET_REGISTRY) {
      const key = brandAssetKey(
        rec.entityScope,
        rec.entityId,
      ) as keyof typeof recomputed;
      expect(rec.assetHash).toMatch(/^[0-9a-f]{64}$/);
      expect(rec.assetHash).toBe(recomputed[key]);
    }

    // Sanity-check pure byte hasher sensitivity
    const a = computeBrandAssetHashFromBytes(
      new Uint8Array([1, 2]),
      new Uint8Array([3, 4]),
    );
    const b = computeBrandAssetHashFromBytes(
      new Uint8Array([1, 2]),
      new Uint8Array([3, 5]),
    );
    expect(a).not.toBe(b);
  });

  test("Bun.build publicPath resolves SVG file-loader imports without hardcoding cdn.example.com in runtime code", async () => {
    const src = readFileSync(
      join(REPO_ROOT, "packages/ui/src/venue_brand_registry.ts"),
      "utf8",
    );
    expect(src).not.toContain("example.com");

    const outdir = mkdtempSync(join(tmpdir(), "brand-assets-build-"));
    try {
      const result = await Bun.build({
        entrypoints: [
          join(REPO_ROOT, "packages/ui/src/venue_brand_registry.ts"),
        ],
        outdir,
        publicPath: "https://assets.example.com/static/",
      });
      expect(result.success).toBe(true);
      const jsOut = result.outputs.find((o) => o.path.endsWith(".js"));
      expect(jsOut).toBeDefined();
      const bundleText = await jsOut!.text();
      expect(bundleText).toContain("https://assets.example.com/static/");
      expect(bundleText).toContain(".svg");
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  });

  test("UI render mirror brandAccentByVenueId maps VENUE numeric IDs to uint32 RGBA", () => {
    expect(brandAccentByVenueId).toBeInstanceOf(Uint32Array);
    expect(brandAccentByVenueId[SOA_VENUE_ID.KALSHI]).toBe(0x00d285ff);
    expect(brandAccentByVenueId[SOA_VENUE_ID.POLYMARKET_US]).toBe(
      PLACEHOLDER_NEUTRAL_ACCENT_RGBA32,
    );
    expect(brandAccentByVenueId[0]).toBe(0);
    // Vendor IDs (1, 2) are NOT written into the VENUE-indexed table
    expect(brandAccentByVenueId[EXPOSURE_VENDOR_ID.FANTASY_402]).toBe(0);
    expect(brandAccentByVenueId[EXPOSURE_VENDOR_ID.PARTNER_118]).toBe(0);

    const rebuilt = buildBrandAccentByVenueId(BRAND_ASSET_REGISTRY);
    expect(rebuilt).toEqual(brandAccentByVenueId);
  });
});

describe("hot-path & UI-only branding isolation guards", () => {
  test("lib/venue_book_soa.ts does not import branding or cold registry modules, and columns are strictly TypedArrays", () => {
    const soaSrc = stripComments(
      readFileSync(join(REPO_ROOT, "lib/venue_book_soa.ts"), "utf8"),
    );
    expect(soaSrc).not.toContain("venue_brand_registry");
    expect(soaSrc).not.toContain("venue_brand_render_mirror");
    expect(soaSrc).not.toContain("venue_cold_registry");

    const exposure = new ExposurePositionsSoA(2);
    for (const [key, val] of Object.entries(exposure)) {
      if (key === "capacity" || key === "length") continue;
      expect(ArrayBuffer.isView(val)).toBe(true);
    }

    const book = new LiquidityBookSoA(2);
    for (const [key, val] of Object.entries(book)) {
      if (key === "capacity" || key === "length") continue;
      expect(ArrayBuffer.isView(val)).toBe(true);
    }
  });

  test("only UI/render modules (packages/ui/src/**) and tests import the brand table or render mirror", () => {
    const glob = new Bun.Glob("**/*.{ts,tsx,js,mjs}");
    const violations: string[] = [];

    for (const rel of glob.scanSync(REPO_ROOT)) {
      if (
        rel.startsWith("node_modules/") ||
        rel.startsWith("dist/") ||
        rel.startsWith("packages/ui/src/") ||
        rel.startsWith("tests/")
      ) {
        continue;
      }
      const src = readFileSync(join(REPO_ROOT, rel), "utf8");
      if (!src.includes("venue_brand_")) continue;
      if (importsBrandTable(src, rel)) violations.push(rel);
    }
    expect(violations).toEqual([]);
  });

  test("a comment, a string, and a local helper do not import the brand table", () => {
    const source = [
      '// from "./venue_brand_registry.ts"',
      "const note = 'import(\"./venue_brand_render_mirror\")';",
      "function venue_brand_registry(): string { return note; }",
      "export const label = venue_brand_registry();",
    ].join("\n");
    expect(importsBrandTable(source, "lib/ok.ts")).toBe(false);
    expect(
      importsBrandTable(
        'import { brand } from "./venue_brand_registry.ts";\nexport const name = brand;\n',
        "lib/bad.ts",
      ),
    ).toBe(true);
  });
});
