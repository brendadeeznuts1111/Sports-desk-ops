/**
 * @file types/bun-int32.d.ts
 * @description Ambient `int32` for `import type { int32 } from "bun"`.
 *
 * Bun documents `int32` on the `"bun"` module (bun.com/reference/bun/int32), but `@types/bun@1.4.5`
 * (`bun-types@1.4.5`) does not export it yet, so the import fails `bun check` today. The declaration
 * below is identical to the one on `oven-sh/bun` `main` (`packages/bun-types/bun.d.ts`):
 *
 *   type int32 = number & { readonly "bun.int32"?: true };
 *
 * The brand property is optional on purpose: a plain `number` (including the result of `| 0`) stays
 * assignable, which is what makes Bun's own `cursor.column = (cursor.column + by) | 0` example type
 * check. A required brand (as the docs page renders it) would force a cast at every `| 0`.
 *
 * Both this file and the upstream one are `.d.ts`, which `skipLibCheck` does not report duplicate
 * identifiers for; `tests/bun_int32.test.ts` proves the duplicate stays clean. Delete this file once
 * the pinned `@types/bun` exports `int32`.
 */
declare module "bun" {
  type int32 = number & { readonly "bun.int32"?: true };
}
