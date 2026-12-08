#!/usr/bin/env bun
/**
 * @file packages/contracts/scripts/sync_tokens.ts
 * @description Copy `design/tokens.toml` into the package so the published tarball
 * (`files: ["src","dist"]`) and the `bun` export condition never resolve outside it.
 *
 * The copy is a build artifact: `gen:tokens` records it in the emission manifest and `prepack`
 * refreshes it before publishing. It must stay byte-identical to the root file — `bun fmt` must not
 * touch it, and `tests/contracts_channel_ssot.test.ts` pins the SHA-256 pair.
 */

import { resolve } from "node:path";

const ROOT_TOML = resolve(import.meta.dir, "../../../design/tokens.toml");
const PACKAGE_TOML = resolve(import.meta.dir, "../src/tokens.toml");

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Returns true when the package copy was rewritten. Idempotent. */
export async function syncTokensToml(): Promise<boolean> {
  const source = await Bun.file(ROOT_TOML).bytes();
  if (await Bun.file(PACKAGE_TOML).exists()) {
    const current = await Bun.file(PACKAGE_TOML).bytes();
    if (sameBytes(source, current)) return false;
  }
  await Bun.write(PACKAGE_TOML, source);
  return true;
}

if (import.meta.main) {
  const changed = await syncTokensToml();
  console.log(
    `[contracts] src/tokens.toml ${changed ? "updated" : "unchanged"}`,
  );
}
