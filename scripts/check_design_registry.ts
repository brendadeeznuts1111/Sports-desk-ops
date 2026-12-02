/**
 * @file scripts/check_design_registry.ts
 * @description `bun run check:design-registry`: validates design/registry.json against
 * design/registry.schema.json and the generated token registry, then follows
 * `source_of_truth.stylesheets_manifest` (design/stylesheets.manifest.json): schema, key order,
 * stylesheet bytes/sha256, load/layer order and variant order. Exit 1 on any violation.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  scanFiles,
  validateStylesheetManifest,
} from "../lib/stylesheets_manifest.ts";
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
export const STYLESHEETS_SCHEMA = "design/stylesheets.manifest.schema.json";
const METADATA_POLICY = "design/metadata-policy.json";

export function checkDesignRegistry(): string[] {
  const read = (p: string): unknown =>
    JSON.parse(readFileSync(resolve(root, p), "utf8"));
  const manifest = read("design/registry.json");
  const schema = read("design/registry.schema.json") as Parameters<
    typeof validateAgainstSchema
  >[1];
  const schemaErrors = validateAgainstSchema(manifest, schema);
  if (schemaErrors.length > 0) return schemaErrors;
  const pointer = stylesheetsManifestPath(manifest);
  if (pointer !== undefined && !existsSync(resolve(root, pointer)))
    return [`source_of_truth.stylesheets_manifest: ${pointer} does not exist`];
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

function stylesheetsManifestPath(manifest: unknown): string | undefined {
  const sot = (
    manifest as { source_of_truth?: { stylesheets_manifest?: string } }
  ).source_of_truth;
  return sot?.stylesheets_manifest;
}

/** Integrity of the manifest `source_of_truth.stylesheets_manifest` points at (async: HTMLRewriter). */
export async function checkStylesheetsManifest(): Promise<string[]> {
  const registry: unknown = JSON.parse(
    readFileSync(resolve(root, "design/registry.json"), "utf8"),
  );
  const path = stylesheetsManifestPath(registry);
  if (path === undefined) return [];
  if (!existsSync(resolve(root, path)))
    return [`source_of_truth.stylesheets_manifest: ${path} does not exist`];
  const policy = JSON.parse(
    readFileSync(resolve(root, METADATA_POLICY), "utf8"),
  ) as { exclude: string[]; stylesheets: { files: string } };
  const findings = await validateStylesheetManifest(
    readFileSync(resolve(root, path), "utf8"),
    {
      file: path,
      read: (p) =>
        existsSync(resolve(root, p))
          ? readFileSync(resolve(root, p))
          : undefined,
      schema: JSON.parse(
        readFileSync(resolve(root, STYLESHEETS_SCHEMA), "utf8"),
      ) as Parameters<typeof validateAgainstSchema>[1],
      trackedCss: await scanFiles(
        root,
        policy.stylesheets.files,
        policy.exclude,
      ),
    },
  );
  return findings.map(
    (f) =>
      `${f.file}${f.pointer ? ` ${f.pointer}` : ""}: ${f.rule}: ${f.detail}`,
  );
}

if (import.meta.main) {
  const errors = [
    ...checkDesignRegistry(),
    ...(await checkStylesheetsManifest()),
  ];
  if (errors.length > 0) {
    for (const e of errors) console.error(`::error::design-registry: ${e}`);
    process.exit(1);
  }
  console.log("design-registry: OK");
}
