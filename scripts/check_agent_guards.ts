#!/usr/bin/env bun
/**
 * @file scripts/check_agent_guards.ts
 * @description Gate for the rules in `lib/agent_guards.ts` over tracked + untracked, non-ignored files.
 *
 *   bun run check:agent-guards            # exit 1 on a violation or a stale allowance
 *   bun run check:agent-guards --json
 *   bun run check:agent-guards --root <dir>
 */
import { readFileSync } from "node:fs";
import {
  AGENT_GUARD_ALLOWLIST,
  AgentGuards,
  type AgentGuardFile,
} from "../lib/agent_guards.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const argv = Bun.argv.slice(2);
const rootIndex = argv.indexOf("--root");
const ROOT =
  rootIndex === -1 ? `${import.meta.dir}/..` : (argv[rootIndex + 1] ?? ".");
const JSON_MODE = argv.includes("--json");
const SCANNED =
  /\.(?:[cm]?[jt]sx?|sh|ya?ml|json|md)$|^bin\/dx$|^bin\/wrangler$|^\.githooks\//;

const listed = spawnSyncBounded(
  ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
);
if (listed.exitCode !== 0) {
  console.error(
    `check:agent-guards: git ls-files failed: ${listed.stderr.toString().trim()}`,
  );
  process.exit(2);
}

const files: AgentGuardFile[] = [];
for (const path of listed.stdout.toString().split("\0")) {
  if (path === "" || !SCANNED.test(path) || path.includes("node_modules/"))
    continue;
  if (path === "lib/agent_guards.ts" || path === "tests/agent_guards.test.ts")
    continue;
  try {
    const bytes = readFileSync(`${ROOT}/${path}`);
    if (bytes.length > 2_000_000) continue;
    files.push({
      path,
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    });
  } catch {
    // ignore: deleted-but-listed or non-UTF-8 file cannot hold a rule hit
  }
}
if (files.length === 0) {
  console.error(
    "check:agent-guards: scanned no files — the listing or the reader is broken",
  );
  process.exit(2);
}

const declaredBins = new Set<string>();
for (const file of files) {
  if (!file.path.endsWith("package.json")) continue;
  try {
    const bin = (JSON.parse(file.text) as { bin?: unknown }).bin;
    if (bin !== null && typeof bin === "object") {
      for (const name of Object.keys(bin)) declaredBins.add(name);
    }
  } catch {
    // ignore: a malformed package.json is reported by typecheck/pm gates
  }
}

const { violations, staleAllowances } = AgentGuards.scan(files, declaredBins);
const ok = violations.length === 0 && staleAllowances.length === 0;

if (JSON_MODE) {
  process.stdout.write(
    `${JSON.stringify({ ok, scannedFiles: files.length, violations, staleAllowances, allowlist: AGENT_GUARD_ALLOWLIST }, null, 2)}\n`,
  );
} else if (ok) {
  console.log(
    `check:agent-guards: ok — ${files.length} file(s), ${AGENT_GUARD_ALLOWLIST.length} allowlisted rule/file pair(s)`,
  );
} else {
  for (const v of violations) {
    console.error(
      `  ${v.path}:${v.line} [${v.rule}] ${v.excerpt}\n    fix: ${v.fix}`,
    );
  }
  for (const a of staleAllowances) {
    console.error(
      `  stale allowance [${a.rule}] ${a.path} — no longer matches; remove it from AGENT_GUARD_ALLOWLIST`,
    );
  }
  console.error(
    `\ncheck:agent-guards: ${violations.length} violation(s), ${staleAllowances.length} stale allowance(s). Rules: lib/agent_guards.ts`,
  );
}
process.exit(ok ? 0 : 1);
