/**
 * @file packages/ui/src/venue_brand_registry.ts
 * @description Cold Array-of-Structures (AoS) branding & visual asset registry, keyed by
 * `(entityScope, entityId)` matching `t_vendorId`/`t_venueId` and `b_vendorId`/`b_venueId`.
 *
 * HARD RULE:
 * Branding and visual assets live ONLY in this cold UI module — NEVER in hot SoA typed arrays
 * (`lib/venue_book_soa.ts`). Hot risk modules must never import this file; UI render layers join
 * numeric IDs to this table only at render time.
 *
 * Placeholder inventory (supply official assets & palette values before production branding):
 *  - Logos: all 8 SVGs under `./assets/brands/*.svg` are geometric shortCode monograms (no
 *    third-party trademark artwork committed).
 *  - Colors: Kalshi (`VENUE:10`) uses B-supplied `#00D285` / `#00D2851A` / `0x00d285ff`.
 *    Fantasy402 (`VENDOR:1`), Partner 118 (`VENDOR:2`), and Polymarket US (`VENUE:11`) use
 *    neutral slate placeholders (`#64748B` / `#64748B1A` / `0x64748bff`) awaiting B's values.
 *  - Novig (`12`) is a reserved numeric venue constant only — intentionally absent here.
 */

import { BRAND_ASSET_HASHES } from "./assets/brands/brand_asset_hashes.generated.ts";
import f402MarkSvg from "./assets/brands/f402-mark.svg";
import f402WordmarkSvg from "./assets/brands/f402-wordmark.svg";
import kalMarkSvg from "./assets/brands/kal-mark.svg";
import kalWordmarkSvg from "./assets/brands/kal-wordmark.svg";
import p118MarkSvg from "./assets/brands/p118-mark.svg";
import p118WordmarkSvg from "./assets/brands/p118-wordmark.svg";
import polyMarkSvg from "./assets/brands/poly-mark.svg";
import polyWordmarkSvg from "./assets/brands/poly-wordmark.svg";
import { CANONICAL_TOKENS } from "./tokens.registry.generated.ts";

export type BrandEntityScope = "VENDOR" | "VENUE";
export type BrandKey = `${BrandEntityScope}:${number}`;

function resolveGeneratedPaletteHex(tokenName: string): `#${string}` {
  const entry = CANONICAL_TOKENS.find((token) => token.token === tokenName);
  if (entry === undefined) {
    throw new Error(`Missing generated palette token: ${tokenName}`);
  }
  return entry.hex.toUpperCase() as `#${string}`;
}

function withHexAlpha(hex: `#${string}`, alphaHex: string): `#${string}` {
  return `${hex}${alphaHex}` as `#${string}`;
}

const SURFACE_TINT_ALPHA_HEX = "1A";

/** Neutral placeholder palette for entities whose official brand colors await owner input. */
export const PLACEHOLDER_NEUTRAL_ACCENT_HEX: `#${string}` =
  resolveGeneratedPaletteHex("--sd-palette-slate-500");
export const PLACEHOLDER_NEUTRAL_SURFACE_HEX: `#${string}` = withHexAlpha(
  PLACEHOLDER_NEUTRAL_ACCENT_HEX,
  SURFACE_TINT_ALPHA_HEX,
);
export const PLACEHOLDER_NEUTRAL_ACCENT_RGBA32 = 0x64748bff as const;

const KALSHI_ACCENT_HEX: `#${string}` = resolveGeneratedPaletteHex(
  "--sd-palette-kalshi-emerald",
);
const KALSHI_SURFACE_HEX: `#${string}` = withHexAlpha(
  KALSHI_ACCENT_HEX,
  SURFACE_TINT_ALPHA_HEX,
);

export interface BrandAssetRecord {
  /** uint16 primary key matching `t_vendorId`/`b_vendorId` (VENDOR) or `t_venueId`/`b_venueId` (VENUE). */
  readonly entityId: number;
  readonly entityScope: BrandEntityScope;
  /** URL-safe ASCII slug (unique within `entityScope`). */
  readonly slug: string;
  /** UTF-8 human display label. */
  readonly displayName: string;
  /** 3–6 character ASCII short code (e.g. `KAL`, `POLY`, `F402`, `P118`). */
  readonly shortCode: string;
  /** Derived `Bun.build` `publicPath` prefix for this resolved asset URL (never hardcoded CDN host). */
  readonly publicPath: string;
  /** 1:1 mark resolved through Bun's file loader + `publicPath`. */
  readonly logoMarkUrl: string;
  /** Horizontal lockup resolved through Bun's file loader + `publicPath`. */
  readonly wordmarkUrl: string;
  /** Optional dark-surface logo URL; `null` falls back to `logoMarkUrl`. */
  readonly logoDarkUrl: string | null;
  readonly accentHex: `#${string}`;
  /** 6- or 8-digit hex surface tint (alpha byte allowed). */
  readonly surfaceHex: `#${string}`;
  /** uint32 packed `0xRRGGBBAA` derived from `accentHex` with alpha `0xff`. */
  readonly accentRgba32: number;
  /** SHA-256 hex digest computed from the SVG asset file bytes (generated, never hand-typed). */
  readonly assetHash: string;
}

/** Pack a 6-digit `#RRGGBB` hex string into uint32 `0xRRGGBBAA` with alpha `0xff`. */
export function packHexToRgba32(hex: `#${string}`, alphaByte = 0xff): number {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (match === null) {
    throw new RangeError(
      `Expected 6-digit hex color "#RRGGBB" (got ${String(hex)})`,
    );
  }
  const rgb = Number.parseInt(match[1]!, 16);
  return ((rgb << 8) | (alphaByte & 0xff)) >>> 0;
}

/** Derive the `Bun.build` `publicPath` prefix from a file-loader resolved asset URL. */
function extractPublicPathPrefix(assetUrl: string): string {
  const slashIdx = assetUrl.lastIndexOf("/");
  if (slashIdx === -1) return "";
  return assetUrl.slice(0, slashIdx + 1);
}

export function brandAssetKey(
  entityScope: BrandEntityScope,
  entityId: number,
): BrandKey {
  return `${entityScope}:${entityId}`;
}

/**
 * Cold AoS branding table keyed logically by `(entityScope, entityId)`.
 * Entity IDs mirror `EXPOSURE_VENDOR_ID` / `SOA_VENUE_ID` (`tests/venue_brand_registry.test.ts`
 * asserts exact equality against `lib/venue_book_soa.ts` and `lib/venue_cold_registry.ts`).
 */
export const BRAND_ASSET_REGISTRY: readonly BrandAssetRecord[] = Object.freeze([
  Object.freeze({
    entityId: 1,
    entityScope: "VENDOR",
    slug: "fantasy402",
    displayName: "Fantasy402",
    shortCode: "F402",
    publicPath: extractPublicPathPrefix(f402MarkSvg),
    logoMarkUrl: f402MarkSvg,
    wordmarkUrl: f402WordmarkSvg,
    logoDarkUrl: null,
    accentHex: PLACEHOLDER_NEUTRAL_ACCENT_HEX,
    surfaceHex: PLACEHOLDER_NEUTRAL_SURFACE_HEX,
    accentRgba32: PLACEHOLDER_NEUTRAL_ACCENT_RGBA32,
    assetHash: BRAND_ASSET_HASHES["VENDOR:1"],
  }),
  Object.freeze({
    entityId: 2,
    entityScope: "VENDOR",
    slug: "partner-118",
    displayName: "Partner 118",
    shortCode: "P118",
    publicPath: extractPublicPathPrefix(p118MarkSvg),
    logoMarkUrl: p118MarkSvg,
    wordmarkUrl: p118WordmarkSvg,
    logoDarkUrl: null,
    accentHex: PLACEHOLDER_NEUTRAL_ACCENT_HEX,
    surfaceHex: PLACEHOLDER_NEUTRAL_SURFACE_HEX,
    accentRgba32: PLACEHOLDER_NEUTRAL_ACCENT_RGBA32,
    assetHash: BRAND_ASSET_HASHES["VENDOR:2"],
  }),
  Object.freeze({
    entityId: 10,
    entityScope: "VENUE",
    slug: "kalshi",
    displayName: "Kalshi DCM",
    shortCode: "KAL",
    publicPath: extractPublicPathPrefix(kalMarkSvg),
    logoMarkUrl: kalMarkSvg,
    wordmarkUrl: kalWordmarkSvg,
    logoDarkUrl: null,
    accentHex: KALSHI_ACCENT_HEX,
    surfaceHex: KALSHI_SURFACE_HEX,
    accentRgba32: packHexToRgba32(KALSHI_ACCENT_HEX, 0xff),
    assetHash: BRAND_ASSET_HASHES["VENUE:10"],
  }),
  Object.freeze({
    entityId: 11,
    entityScope: "VENUE",
    slug: "polymarket-us",
    displayName: "Polymarket US",
    shortCode: "POLY",
    publicPath: extractPublicPathPrefix(polyMarkSvg),
    logoMarkUrl: polyMarkSvg,
    wordmarkUrl: polyWordmarkSvg,
    logoDarkUrl: null,
    accentHex: PLACEHOLDER_NEUTRAL_ACCENT_HEX,
    surfaceHex: PLACEHOLDER_NEUTRAL_SURFACE_HEX,
    accentRgba32: PLACEHOLDER_NEUTRAL_ACCENT_RGBA32,
    assetHash: BRAND_ASSET_HASHES["VENUE:11"],
  }),
]);

export function lookupBrandAsset(
  entityScope: BrandEntityScope,
  entityId: number,
): BrandAssetRecord | null {
  for (let i = 0; i < BRAND_ASSET_REGISTRY.length; i++) {
    const rec = BRAND_ASSET_REGISTRY[i]!;
    if (rec.entityScope === entityScope && rec.entityId === entityId) {
      return rec;
    }
  }
  return null;
}

/** Resolve the logo mark URL for light or dark surfaces; `logoDarkUrl === null` falls back to `logoMarkUrl`. */
export function resolveBrandLogoUrl(
  record: BrandAssetRecord,
  surface: "light" | "dark",
): string {
  if (surface === "dark" && record.logoDarkUrl !== null) {
    return record.logoDarkUrl;
  }
  return record.logoMarkUrl;
}
