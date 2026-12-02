/**
 * @file scripts/check_design_registry.ts
 * @description `bun run check:design-registry`: validates design/registry.json against
 * design/registry.schema.json and the generated token registry. Exit 1 on any violation.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  validateAgainstSchema,
  validateRegistrySemantics,
  type RegistryManifest,
} from "../lib/design_registry.ts";
import {
  CANONICAL_TOKENS,
  LIGHT_THEME_OVERRIDES,
  LIGHT_THEME_SELECTOR,
  ROOT_OPTION_DECLARATIONS,
  TOKEN_ALIASES,
} from "../packages/ui/src/tokens.registry.generated.ts";

export const LOCAL_REPO = "bw496915-cmyk/Sports-desk-ops";
export const REUSE_ALLOWED_IMPORTS = [
  "react",
  "./types.ts",
  "../types.ts",
  "./links.ts",
  "../relative_time.ts",
] as const;

const root = resolve(import.meta.dir, "..");

export function checkDesignRegistry(): string[] {
  const read = (p: string): unknown =>
    JSON.parse(readFileSync(resolve(root, p), "utf8"));
  const manifest = read("design/registry.json");
  const schema = read("design/registry.schema.json") as Parameters<
    typeof validateAgainstSchema
  >[1];
  const schemaErrors = validateAgainstSchema(manifest, schema);
  if (schemaErrors.length > 0) return schemaErrors;
  return validateRegistrySemantics(manifest as RegistryManifest, {
    canonicalTokens: CANONICAL_TOKENS.map((t) => t.token),
    scaleTokens: ROOT_OPTION_DECLARATIONS.flatMap((d) => {
      const m = /^\s*(--[\w-]+)\s*:/u.exec(d);
      return m ? [m[1]!] : [];
    }),
    aliases: TOKEN_ALIASES.map((a) => a.alias),
    localRepo: LOCAL_REPO,
    reuseAllowedImports: REUSE_ALLOWED_IMPORTS,
    lightOverrides: LIGHT_THEME_OVERRIDES.map((o) => o.token),
    lightSelector: LIGHT_THEME_SELECTOR,
    aliasTargets: Object.fromEntries(
      TOKEN_ALIASES.map((a) => [a.alias, a.target]),
    ),
    readLocal: (p) =>
      existsSync(resolve(root, p))
        ? readFileSync(resolve(root, p), "utf8")
        : undefined,
  });
}

if (import.meta.main) {
  const errors = checkDesignRegistry();
  if (errors.length > 0) {
    for (const e of errors) console.error(`::error::design-registry: ${e}`);
    process.exit(1);
  }
  console.log("design-registry: OK");
}
