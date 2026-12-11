/**
 * The design docs claim "zero collection-heap allocations on the aggregation path" (no `Map`,
 * `Set`, `boolean[]`, dynamic `T[]`) in the TypedArray-arena design. The shipped
 * `lib/gslive_tally_rollup.ts` now meets the collection half of that target: fixed-capacity
 * gid/cell radix tables, SoA TypedArray columns, fixed label tables and Uint32 bitsets.
 *
 * This ratchet is the enforceable zero: a new `Map`/`Set` in the projection module fails it.
 * JS still gives no stack-allocation guarantee; "inline capacity" here means fixed capacity and
 * no growth, not a language-level stack object.
 */
import { describe, expect, test } from "bun:test";
import { auditSourceCodeNamingCompliance } from "../lib/specification_naming_police.ts";

/** Tier-0 board modules: probe, rebuild, swap, diff and sidecar paths. */
const BOARD_TIER0_SOURCES = [
  "src/lib/board_probe_table.ts",
  "src/lib/board_snapshot.ts",
  "src/lib/board_delta.ts",
  "src/lib/board_soa_sidecar.ts",
] as const;

const SOURCES = [
  "lib/gslive_tally_rollup.ts",
  "lib/f402_bet_ticker_delta.ts",
  "lib/f402_pending_rollup.ts",
  "lib/board_match_core.ts",
  ...BOARD_TIER0_SOURCES,
] as const;
const BASELINE_COLLECTION_ALLOCATIONS = 0;

function countCollectionAllocations(text: string): readonly string[] {
  const pattern = /\bnew\s+(Map|Set|WeakMap|WeakSet)\s*[<(]/g;
  return [...text.matchAll(pattern)].map((match) => match[0]);
}

describe("tally aggregation allocation invariant (design target)", () => {
  for (const sourcePath of SOURCES) {
    describe(sourcePath, () => {
      test(`keeps its collection allocations at or below ${BASELINE_COLLECTION_ALLOCATIONS}`, async () => {
        const source = await Bun.file(sourcePath).text();
        const allocations = countCollectionAllocations(source);
        // If this starts failing with a higher count, a `Map`/`Set` was added to the aggregation path:
        // either restore the arena discipline or move the allocation out of the projection.
        expect(allocations.length).toBeLessThanOrEqual(
          BASELINE_COLLECTION_ALLOCATIONS,
        );
      });

      test("no boolean[] on the aggregation path; flags are Uint32 bitsets", async () => {
        const source = await Bun.file(sourcePath).text();
        expect(source).not.toMatch(/\bboolean\s*\[\s*\]/);
        expect(source).not.toMatch(/Array<\s*boolean\s*>/);
        expect(source).toContain("new Uint32Array");
      });
    });
  }

  test("board Tier-0 sources pass the naming police (no heap caches, boolean[], untyped throws)", async () => {
    for (const sourcePath of BOARD_TIER0_SOURCES) {
      const source = await Bun.file(sourcePath).text();
      expect(() =>
        auditSourceCodeNamingCompliance(source, sourcePath),
      ).not.toThrow();
    }
  });

  test("the design docs state the measured status instead of implying the invariant holds", async () => {
    for (const path of [
      "docs/design/bridge3b_f402_pending.md",
      "docs/design/bridge3c_gslive_tally.md",
      "docs/design/bridge3d_f402_graded.md",
    ]) {
      const doc = await Bun.file(path).text();
      expect(doc).toContain("Status (measured 2026-11-04)");
      expect(doc).toContain("tally_allocation_invariant.test.ts");
    }
  });
});
