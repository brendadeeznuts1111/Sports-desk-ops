/**
 * @file packages/ui/src/venue_brand_render_mirror.ts
 * @description UI-only render mirror: compact `Uint32Array` mapping numeric uint16 `venueId`
 * directly to packed `0xRRGGBBAA` accent colors for Canvas/WebGL depth-bar rendering.
 *
 * Built once from `BRAND_ASSET_REGISTRY` (cold UI table). Lives strictly inside `packages/ui`
 * — never imported by hot risk / SoA modules under `lib/`.
 */

import {
  BRAND_ASSET_REGISTRY,
  type BrandAssetRecord,
} from "./venue_brand_registry.ts";

/**
 * Build a dense `Uint32Array` indexed by numeric `venueId` (`entityScope === "VENUE"`),
 * storing packed `0xRRGGBBAA` accent colors (`0` for unmapped IDs).
 */
export function buildBrandAccentByVenueId(
  records: readonly BrandAssetRecord[] = BRAND_ASSET_REGISTRY,
): Uint32Array {
  let maxVenueId = 0;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (rec.entityScope === "VENUE" && rec.entityId > maxVenueId) {
      maxVenueId = rec.entityId;
    }
  }
  const table = new Uint32Array(maxVenueId + 1);
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (rec.entityScope === "VENUE") {
      table[rec.entityId] = rec.accentRgba32 >>> 0;
    }
  }
  return table;
}

/** Prebuilt singleton Canvas/WebGL render mirror indexed by `b_venueId` / `t_venueId`. */
export const brandAccentByVenueId: Uint32Array = buildBrandAccentByVenueId();
