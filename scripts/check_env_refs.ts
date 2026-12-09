#!/usr/bin/env bun
/**
 * @file scripts/check_env_refs.ts
 * @description Static scan of env-name references, compared with the desk credential registry.
 *
 *   bun run check:env-refs [--root <dir>] [--glob <pattern>] [--repo <owner/name>]
 *                          [--registry <file>] [--json] [--all] [--report-only]
 *
 * Extracts names from process.env / Bun.env / import.meta.env reads and destructuring,
 * Bun.secrets.get/set/delete literal names, workflow `${{ secrets.X }}` / `${{ env.X }}`,
 * .env.example keys and op:// references. It reads source text only, never a live env value.
 *
 * Groups: (a) credential-like names missing from the registry, (b) registry names listed for this
 * repo with no reference, (c) Bun.secrets services that are not declared stores.
 * Exit 1 on group (a) with EnvRefUnregisteredError, unless --report-only.
 */
import path from "node:path";
import { parseArgs } from "node:util";

import { loadCredentialRegistry } from "../lib/credential_registry.ts";
import { NON_SECRET_ALLOWLIST } from "../lib/secret_manifest.ts";
import { listEnvRefFiles, scanEnvRefs } from "../lib/env_refs.ts";
import {
  EnvRefUnregisteredError,
  buildEnvRefReport,
  type EnvRefReport,
} from "../lib/env_ref_report.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const DEFAULT_REPO = "bw496915-cmyk/Sports-desk-ops";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    root: { type: "string" },
    glob: { type: "string" },
    repo: { type: "string" },
    registry: { type: "string" },
    json: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
    "report-only": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
  strict: true,
});

if (values.help) {
  console.log(
    "usage: bun run check:env-refs [--root <dir>] [--glob <pattern>] [--repo <owner/name>] [--registry <file>] [--json] [--all] [--report-only]",
  );
  process.exit(0);
}

const root = path.resolve(values.root ?? REPO_ROOT);
const repo = values.repo ?? DEFAULT_REPO;
const registry = await loadCredentialRegistry(values.registry);
const files = await listEnvRefFiles(root, values.glob);
const refs = await scanEnvRefs(root, values.glob);
const report = buildEnvRefReport({
  root,
  repo,
  refs,
  filesScanned: files.length,
  registry,
  all: values.all,
  nonSecretAllowlist: NON_SECRET_ALLOWLIST,
});

function table(title: string, rows: readonly (readonly string[])[]): string {
  const lines = [`${title} (${rows.length})`];
  if (rows.length === 0) return [...lines, "  (none)"].join("\n");
  const widths = rows[0]!.map((_, col) =>
    Math.max(...rows.map((row) => row[col]!.length)),
  );
  for (const row of rows) {
    lines.push(
      "  " +
        row
          .map((cell, col) =>
            col === row.length - 1 ? cell : cell.padEnd(widths[col]!),
          )
          .join("  "),
    );
  }
  return lines.join("\n");
}

function where(locations: readonly { file: string; line: number }[]): string {
  const shown = locations.slice(0, 3).map((l) => `${l.file}:${l.line}`);
  const more = locations.length - shown.length;
  return shown.join(", ") + (more > 0 ? ` (+${more} more)` : "");
}

function renderText(r: EnvRefReport): string {
  const parts = [
    `check:env-refs: ${r.filesScanned} files, ${r.refsFound} references, repo ${r.repo}`,
    table(
      "(a) credential-like names missing from the registry",
      r.unregisteredCredentialLike.map((item) => [
        item.name,
        where(item.locations),
      ]),
    ),
    table(
      "(a-test) credential-like names seen only in tests or fixtures (not failing)",
      r.testOnlyUnregisteredCredentialLike.map((item) => [
        item.name,
        where(item.locations),
      ]),
    ),
    table(
      `(b) registry names for ${r.repo} with no reference`,
      r.unreferencedRegistryNames.map((item) => [
        item.name,
        item.knownAs.length > 1 ? `known as ${item.knownAs.join(", ")}` : "",
      ]),
    ),
    table(
      "(c) Bun.secrets services not declared as stores",
      r.undeclaredSecretsServices.map((item) => [
        item.service,
        where(item.locations),
      ]),
    ),
  ];
  parts.push(
    table(
      "1Password op:// references",
      r.opRefs.map((ref) => [ref]),
    ),
  );
  if (r.allNames !== undefined) {
    parts.push(
      table(
        "all env names found",
        r.allNames.map((item) => [
          item.name,
          item.inRegistry ? "in registry" : "not in registry",
          item.forms.join(","),
        ]),
      ),
    );
  }
  return parts.join("\n\n");
}

console.log(values.json ? JSON.stringify(report, null, 2) : renderText(report));

if (report.unregisteredCredentialLike.length > 0) {
  const error = new EnvRefUnregisteredError(
    report.unregisteredCredentialLike.map((item) => item.name),
  );
  console.error(`${error.name}: ${error.message}`);
  if (!values["report-only"]) process.exit(1);
}
