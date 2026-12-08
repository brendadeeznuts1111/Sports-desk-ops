#!/usr/bin/env bun
/**
 * @file scripts/check_unresolved_imports.ts
 * @description Fails CI when any tracked TS/JS file contains an unresolved import/export/require
 * specifier, a broken tracked symlink, or a dead relative `new URL(..., import.meta.url)` path in
 * production code (`lib/unresolved_imports.ts`).
 *
 * Usage:
 *   bun run check:unresolved-imports
 *   bun scripts/check_unresolved_imports.ts [--root <dir>] [--json]
 *
 * Exit codes: 0 clean, 1 unresolved specifier(s), 2 git/usage error.
 */

import path from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { UnresolvedImports } from "../lib/unresolved_imports.ts";

const argv = Bun.argv.slice(2);
const rootIndex = argv.indexOf("--root");
const ROOT =
  rootIndex === -1
    ? path.resolve(import.meta.dir, "..")
    : path.resolve(argv[rootIndex + 1] ?? ".");
const JSON_MODE = argv.includes("--json");

const listed = spawnSyncBounded(
  ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: 30_000 },
);
if (listed.exitCode !== 0) {
  console.error(
    `check:unresolved-imports: git ls-files failed: ${listed.stderr.toString().trim()}`,
  );
  process.exit(2);
}

const files = listed.stdout
  .toString()
  .split("\0")
  .filter((entry) => entry !== "");
const result = UnresolvedImports.scanFiles(ROOT, files);
const ok = result.violations.length === 0;

if (JSON_MODE) {
  process.stdout.write(`${JSON.stringify({ ok, ...result }, null, 2)}\n`);
} else if (ok) {
  console.log(
    `check:unresolved-imports: ok — ${result.scannedFiles} file(s) scanned, ${result.checkedSpecifiers} specifier(s) resolved`,
  );
} else {
  for (const v of result.violations) {
    console.error(`  ${v.path}:${v.line} [${v.kind}] ${v.specifier}`);
  }
  console.error(
    `\ncheck:unresolved-imports: ${result.violations.length} unresolved reference(s) across ${result.scannedFiles} file(s) (lib/unresolved_imports.ts)`,
  );
}

process.exit(ok ? 0 : 1);
