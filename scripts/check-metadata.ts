/**
 * @file scripts/check-metadata.ts
 * @description `bun run check:metadata` — Phase 0 deterministic metadata gate.
 *
 *   bun --no-env-file scripts/check-metadata.ts [--check] [--json] [--verbose]
 *       [--rule=<id>[,<id>]] [--update-stylesheets]
 *
 * Bun 1.4.5 native and zero-dependency: `Bun.JSONC.parse`, `Bun.YAML.parse`, `HTMLRewriter`,
 * `Bun.Glob`, `Bun.CryptoHasher`. Scanned files are read as text and never imported or
 * executed (MCP schemas and HTTP headers are static literal scans). `Bun.diff.arrays` is
 * feature-detected for mismatch evidence and falls back to a deterministic LCS when the
 * runtime lacks it (1.4.5 stable does). Policy: design/metadata-policy.json — `hard` rules
 * exit 1; `soft` rules warn and only fail when they exceed their `ratchet` ceiling.
 * The gate never writes CSS: generated token CSS and `@layer` / `@import` / `<link>` /
 * LVHA order are checked, never reordered. `--update-stylesheets` only re-measures
 * bytes/sha256/lvhaStatus/tokenPrefixes in design/stylesheets.manifest.json.
 *
 * Exit codes: 0 clean, 1 hard finding or ratchet exceeded, 2 internal/policy error.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkFrontmatter,
  checkHeaderLiterals,
  checkHtmlHead,
  checkJsonc,
  checkKeyOrder,
  checkMcpSchemas,
  checkPackageJson,
  checkWrangler,
  checkCssCascade,
  compareCodeUnits,
  diffEngine,
  type Finding,
} from "../lib/metadata_gate.ts";
import {
  refreshStylesheetManifest,
  scanFiles,
  validateStylesheetManifest,
  type StylesheetManifest,
} from "../lib/stylesheets_manifest.ts";
import {
  DENSITIES,
  HIGH_CONTRAST_SELECTOR,
  SIZES,
  STATUS_VARIANTS,
  SURFACE_VARIANTS,
} from "../packages/ui/src/design_variants.generated.ts";
import { LIGHT_THEME_SELECTOR } from "../packages/ui/src/tokens.registry.generated.ts";

export {
  checkCacheControl,
  checkCssCascade,
  checkFrontmatter,
  checkHeaderLiterals,
  checkHtmlHead,
  checkJsonc,
  checkMcpSchemas,
  checkPackageJson,
  checkVary,
  checkWrangler,
  diffEngine,
  diffEvidence,
  scanLiteral,
  sortMetadataDeep,
} from "../lib/metadata_gate.ts";
export { validateStylesheetManifest } from "../lib/stylesheets_manifest.ts";

export interface MetadataPolicy {
  css: { files: string };
  exclude: string[];
  headers: { files: string[]; skip: string[] };
  html: { canonicalMax: number; files: string; firstThree: string[] };
  json: { keyOrderFiles: string[]; sortedHard: string[] };
  markdown: { files: string; frontmatterFirst: string[] };
  mcp: { files: string; skip: string[] };
  package: { files: string };
  phase: number;
  ratchet: Record<string, number>;
  rules: Record<string, "hard" | "soft">;
  stylesheets: { files: string; manifest: string; schema: string };
  wrangler: { files: string };
}

export const POLICY_PATH = "design/metadata-policy.json";

const themeName = (selector: string): string =>
  /data-theme="([^"]+)"/u.exec(selector)?.[1] ?? selector;

/** Semantic variant order the manifest must mirror (read from the generated modules; the
 *  theme order is the generated dark `:root`, then `[themes.light]`, then high-contrast,
 *  i.e. `SD_THEME_VARIANTS` in packages/ui/src/theme.ts without importing DOM code). */
export const VARIANT_ORDER: Readonly<Record<string, readonly string[]>> = {
  density: DENSITIES,
  size: SIZES,
  status: Object.keys(STATUS_VARIANTS),
  surface: Object.keys(SURFACE_VARIANTS),
  theme: [
    "dark",
    themeName(LIGHT_THEME_SELECTOR),
    themeName(HIGH_CONTRAST_SELECTOR),
  ],
};

export interface MetadataReport {
  readonly diffEngine: string;
  readonly files: number;
  readonly hard: Finding[];
  readonly ratchet: { rule: string; count: number; ceiling: number }[];
  readonly soft: Finding[];
}

const byLocation = (a: Finding, b: Finding): number =>
  compareCodeUnits(a.file, b.file) ||
  (a.line ?? 0) - (b.line ?? 0) ||
  compareCodeUnits(a.rule, b.rule) ||
  compareCodeUnits(a.detail, b.detail);

/** Runs every Phase 0 check over `root`. Deterministic: sorted files, sorted findings. */
export async function runMetadataGate(
  root: string,
  policy: MetadataPolicy,
): Promise<MetadataReport> {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const text = (p: string): string => readFileSync(resolve(root, p), "utf8");
  const bytes = (p: string): Uint8Array | undefined => {
    try {
      return readFileSync(resolve(root, p));
    } catch {
      // ignore: missing asset path returns undefined for caller check
      return undefined;
    }
  };
  const files = async (pattern: string, skip: readonly string[] = []) => {
    const list = await scanFiles(root, pattern, [...policy.exclude, ...skip]);
    for (const f of list) seen.add(f);
    return list;
  };

  // Policy file itself: valid + fully key-sorted.
  const pol = checkJsonc(text(POLICY_PATH), POLICY_PATH);
  findings.push(
    ...pol.findings,
    ...checkKeyOrder(pol.objects, POLICY_PATH, "policy/key-order"),
  );

  for (const f of await files(policy.package.files))
    findings.push(...checkPackageJson(text(f), f));
  for (const f of await files(policy.wrangler.files))
    findings.push(...checkWrangler(text(f), f));

  const hardSorted = new Set(policy.json.sortedHard);
  for (const pattern of policy.json.keyOrderFiles) {
    for (const f of await files(pattern)) {
      if (f === POLICY_PATH || f === policy.stylesheets.manifest) continue;
      const r = checkJsonc(text(f), f);
      findings.push(
        ...r.findings,
        ...checkKeyOrder(
          r.objects,
          f,
          hardSorted.has(f) ? "stylesheets/key-order" : "json/key-order",
        ),
      );
    }
  }

  for (const f of await files(policy.html.files))
    findings.push(
      ...(await checkHtmlHead(text(f), f, {
        canonicalMax: policy.html.canonicalMax,
        firstThree: policy.html.firstThree,
      })),
    );

  const css = await files(policy.css.files);
  for (const f of css) findings.push(...checkCssCascade(text(f), f));

  for (const pattern of policy.headers.files)
    for (const f of await files(pattern, policy.headers.skip)) {
      const t = text(f);
      if (/cache-control|vary/iu.test(t))
        findings.push(...checkHeaderLiterals(t, f));
    }

  for (const f of await files(policy.mcp.files, policy.mcp.skip)) {
    const t = text(f);
    if (/\b(?:inputSchema|outputSchema)\b/u.test(t))
      findings.push(...checkMcpSchemas(t, f));
  }

  for (const f of await files(policy.markdown.files))
    findings.push(
      ...checkFrontmatter(text(f), f, policy.markdown.frontmatterFirst),
    );

  const manifestPath = policy.stylesheets.manifest;
  const manifestText = bytes(manifestPath);
  if (manifestText === undefined)
    findings.push({
      file: manifestPath,
      rule: "stylesheets/missing",
      detail: "stylesheet manifest not found",
    });
  else
    findings.push(
      ...(await validateStylesheetManifest(
        new TextDecoder().decode(manifestText),
        {
          file: manifestPath,
          read: bytes,
          schema: JSON.parse(text(policy.stylesheets.schema)),
          trackedCss: await scanFiles(
            root,
            policy.stylesheets.files,
            policy.exclude,
          ),
          variants: VARIANT_ORDER,
        },
      )),
    );

  const unique = [
    ...new Map(
      findings.map((f) => [
        JSON.stringify([f.file, f.line, f.rule, f.pointer, f.detail]),
        f,
      ]),
    ).values(),
  ];
  const hard = unique
    .filter((f) => (policy.rules[f.rule] ?? "hard") === "hard")
    .sort(byLocation);
  const soft = unique
    .filter((f) => policy.rules[f.rule] === "soft")
    .sort(byLocation);
  const counts = new Map<string, number>();
  for (const f of soft) counts.set(f.rule, (counts.get(f.rule) ?? 0) + 1);
  const ratchet = Object.keys(policy.rules)
    .filter((r) => policy.rules[r] === "soft")
    .sort(compareCodeUnits)
    .map((rule) => ({
      rule,
      count: counts.get(rule) ?? 0,
      ceiling: policy.ratchet[rule] ?? 0,
    }));
  return { diffEngine: diffEngine(), files: seen.size, hard, ratchet, soft };
}

const fmt = (f: Finding): string =>
  `${f.file}${f.line ? `:${f.line}` : ""} ${f.rule}${f.pointer ? ` ${f.pointer}` : ""} ${f.detail}`;

async function main(argv: readonly string[]): Promise<number> {
  const root = resolve(import.meta.dir, "..");
  const flags = new Set(
    argv.filter((a) => a.startsWith("--") && !a.includes("=")),
  );
  const ruleFilter = argv
    .find((a) => a.startsWith("--rule="))
    ?.slice(7)
    .split(",");
  if (!process.execArgv.includes("--no-env-file"))
    console.error(
      "check-metadata: warning: run with `bun --no-env-file` (never load .env for a metadata gate)",
    );
  const policy = JSON.parse(
    readFileSync(resolve(root, POLICY_PATH), "utf8"),
  ) as MetadataPolicy;

  if (flags.has("--update-stylesheets")) {
    const p = resolve(root, policy.stylesheets.manifest);
    const manifest = JSON.parse(readFileSync(p, "utf8")) as StylesheetManifest;
    writeFileSync(
      p,
      refreshStylesheetManifest(manifest, (f) => {
        try {
          return readFileSync(resolve(root, f));
        } catch {
          // ignore: missing asset path returns undefined for caller check
          return undefined;
        }
      }),
    );
    console.log(
      `check-metadata: re-measured ${manifest.stylesheets.length} stylesheets in ${policy.stylesheets.manifest}`,
    );
    return 0;
  }

  const report = await runMetadataGate(root, policy);
  const keep = (f: Finding): boolean =>
    !ruleFilter || ruleFilter.includes(f.rule);
  const hard = report.hard.filter(keep);
  const soft = report.soft.filter(keep);
  const over = report.ratchet.filter(
    (r) => (!ruleFilter || ruleFilter.includes(r.rule)) && r.count > r.ceiling,
  );

  if (flags.has("--json")) {
    console.log(
      JSON.stringify({ ...report, hard, ratchetExceeded: over, soft }, null, 2),
    );
  } else {
    for (const f of hard) console.error(`::error::check-metadata: ${fmt(f)}`);
    if (flags.has("--verbose"))
      for (const f of soft) console.warn(`warn: ${fmt(f)}`);
    for (const r of report.ratchet) {
      if (ruleFilter && !ruleFilter.includes(r.rule)) continue;
      if (r.count > r.ceiling)
        console.error(
          `::error::check-metadata: ratchet ${r.rule} ${r.count} > ceiling ${r.ceiling} (soft drift may only go down)`,
        );
      else if (r.count > 0 || r.ceiling > 0)
        console.warn(
          `warn: ${r.rule} ${r.count} (ceiling ${r.ceiling}${r.count < r.ceiling ? `; lower it to ${r.count}` : ""})`,
        );
    }
    console.log(
      `check-metadata: ${hard.length === 0 && over.length === 0 ? "OK" : "FAIL"} (phase ${policy.phase}; ${report.files} files; hard ${hard.length}; soft ${soft.length}; ratchet exceeded ${over.length}; diff engine ${report.diffEngine})`,
    );
  }
  return hard.length > 0 || over.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exit(await main(Bun.argv.slice(2)));
  } catch (e) {
    console.error(`check-metadata: internal error: ${(e as Error).stack ?? e}`);
    process.exit(2);
  }
}
