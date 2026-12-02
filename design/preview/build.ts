/**
 * @file design/preview/build.ts
 * @description `bun design/preview/build.ts [--check] [--out <dir>]`
 *  - default: builds the static design preview into `design/preview/public/` (git-ignored);
 *  - `--check`: builds in memory twice, fails on non-determinism or any audit issue.
 * The deploy repo copies the built files 1:1 (see design/preview/README.md).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  auditDesignPreview,
  buildDesignPreview,
  diffBundles,
  PREVIEW_OUT_DIR,
} from "./preview.ts";

const root = resolve(import.meta.dir, "../..");

export function main(argv: readonly string[]): number {
  const check = argv.includes("--check");
  const outIdx = argv.indexOf("--out");
  const out = resolve(
    root,
    outIdx >= 0 ? (argv[outIdx + 1] ?? PREVIEW_OUT_DIR) : PREVIEW_OUT_DIR,
  );
  const bundle = buildDesignPreview(root);
  const audit = auditDesignPreview(bundle);
  const drift = diffBundles(bundle, buildDesignPreview(root));
  for (const i of audit.issues)
    console.error(`[design-preview] ${i.file}: ${i.rule}`);
  if (drift.length > 0)
    console.error(`[design-preview] non-deterministic: ${drift.join(", ")}`);
  if (!audit.ok || drift.length > 0) return 1;
  if (!check) {
    mkdirSync(out, { recursive: true });
    for (const [name, text] of bundle) writeFileSync(join(out, name), text);
  }
  console.log(
    `[design-preview] ${check ? "ok" : `wrote ${out}`}: ${audit.fileCount} files, ${audit.totalBytes} bytes, ${JSON.stringify(audit.counts)}`,
  );
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
