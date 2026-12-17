/**
 * @file types/bun_unsafe.d.ts
 * @description Bun.unsafe members (`gcAggressionLevel`, `memoryFootprint`) exist at runtime on
 * Bun 1.4.5 but are omitted from the bun-types 1.4.5 declarations. Declared here so the
 * diagnostics calls are type-checked and the Bun shape usage scan sees `Bun.unsafe`.
 */

declare module "bun" {
  namespace unsafe {
    /** Get (no arg) or set the JSC GC aggression level (0..3); returns the previous level. */
    function gcAggressionLevel(level?: number): number;
    /** Bytes retained per JSC heap accounting (for /healthz + memoryPressure diagnostics). */
    function memoryFootprint(): number;
  }
}
