#!/usr/bin/env bun
/**
 * @file scripts/check_workspace_packs.ts
 * @description Verifies pack boundaries (`bun pm pack --dry-run`), explicit `files`
 * allowlists, `exports` target existence, and browser/contract dependency isolation
 * across `@sportsdesk-ops/{contracts,ui,backend,api}`.
 */

import { existsSync, readdirSync } from "node:fs";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import path from "node:path";
import { parseArgs } from "node:util";
import { hasGlobMeta, inspectWorkspaces } from "../lib/pm_policy.ts";

export const WORKSPACE_PACK_DIRS = [
  "packages/contracts",
  "packages/ui",
  "packages/backend",
  "packages/api",
] as const;

const SERVER_ONLY_DEPS = new Set<string>([
  "@ganchrowsci/gs-sdk",
  "@modelcontextprotocol/sdk",
  "pele",
]);

const FORBIDDEN_PACK_RE =
  /(?:^|\/)(?:\.env(?:\.|$)|data\/live-|scratch\/|node_modules\/)|\.test\.(?:ts|tsx|js|mjs)$/;

export interface WorkspacePackCheckEntry {
  readonly dir: string;
  readonly name: string;
  readonly packedFiles: readonly string[];
  readonly issues: readonly string[];
}

export interface WorkspacePackReport {
  readonly ok: boolean;
  readonly entries: readonly WorkspacePackCheckEntry[];
}

interface RawWorkspaceManifest {
  readonly name?: string;
  readonly private?: boolean;
  readonly publishConfig?: {
    readonly access?: string;
    readonly registry?: string;
  };
  readonly files?: unknown;
  readonly exports?: unknown;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

/**
 * npm and Bun always include these regardless of "files": the manifest itself,
 * readme, license and changelog (with optional extensions such as README.md).
 */
const AUTO_INCLUDED_FILE =
  /^(?:package\.json|readme(?:\.[a-z0-9]+)?|license(?:\.[a-z0-9]+)?|changelog(?:\.[a-z0-9]+)?)$/i;

/**
 * Is a packed file covered by the manifest's "files" allowlist? Semantics measured
 * against `bun pm pack --dry-run` on 2026-11-14 and matched with Bun.Glob:
 *   "src/**\/*.ts"  matches src/a.ts and src/nested/b.ts
 *   "src/*.ts"      matches src/a.ts only (a single "*" does not cross "/")
 *   "src"           a directory entry covers everything under it
 *   "!src/nested/**" excludes matching files (negation)
 * Auto-included files (manifest, readme, licence, changelog) always pass.
 */
export function isPackedFileAllowed(
  file: string,
  filesAllowlist: readonly string[],
): boolean {
  if (AUTO_INCLUDED_FILE.test(file)) return true;

  const includes: string[] = [];
  const excludes: string[] = [];
  for (const raw of filesAllowlist) {
    const negated = raw.startsWith("!") && !raw.startsWith("!(");
    const entry = (negated ? raw.slice(1) : raw)
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (entry.length === 0) continue;
    (negated ? excludes : includes).push(entry);
  }

  const matches = (entry: string): boolean => {
    if (hasGlobMeta(entry)) return new Bun.Glob(entry).match(file);
    return file === entry || file.startsWith(`${entry}/`);
  };

  if (excludes.some(matches)) return false;
  return includes.some(matches);
}

/**
 * Workspace packages are private by default. Publication is an explicit opt-in:
 * no "private": true plus publishConfig access "public" to an https registry.
 * A loopback or plain-http registry never qualifies. Measured 2026-11-14.
 */
export function isPublishableManifest(manifest: RawWorkspaceManifest): boolean {
  if (manifest.private === true) return false;
  const access = manifest.publishConfig?.access;
  const registry = manifest.publishConfig?.registry ?? "";
  return access === "public" && registry.startsWith("https://");
}

/** Parse file paths emitted by `bun --no-env-file pm pack --dry-run`. */
export function parseBunPackDryRunFiles(output: string): string[] {
  const files: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^packed\s+\S+\s+(.+)$/.exec(line);
    if (match?.[1]) {
      files.push(match[1].trim());
    }
  }
  return files;
}

function collectExportTargets(exportsField: unknown): string[] {
  if (typeof exportsField === "string") return [exportsField];
  if (typeof exportsField !== "object" || exportsField === null) return [];
  const targets: string[] = [];
  for (const value of Object.values(exportsField)) {
    targets.push(...collectExportTargets(value));
  }
  return targets;
}

function listWorkspaceNodeModulesEntries(wsAbs: string): string[] {
  const nm = path.join(wsAbs, "node_modules");
  if (!existsSync(nm)) return [];
  const names: string[] = [];
  for (const entry of readdirSync(nm)) {
    if (entry.startsWith(".")) continue;
    if (entry.startsWith("@")) {
      const scopeDir = path.join(nm, entry);
      for (const scoped of readdirSync(scopeDir)) {
        names.push(`${entry}/${scoped}`);
      }
      continue;
    }
    names.push(entry);
  }
  return names.sort();
}

export async function checkWorkspacePacks(
  root: string,
): Promise<WorkspacePackReport> {
  const inspection = await inspectWorkspaces(root);
  const pkgByName = new Map(
    inspection.packages
      .filter((p) => p.dir !== "")
      .map((p) => [p.name, p] as const),
  );

  const entries: WorkspacePackCheckEntry[] = [];

  for (const relDir of WORKSPACE_PACK_DIRS) {
    const absDir = path.join(root, relDir);
    const manifestPath = path.join(absDir, "package.json");
    const issues: string[] = [];
    let name: string = relDir;
    let packedFiles: string[] = [];

    if (!existsSync(manifestPath)) {
      entries.push({
        dir: relDir,
        name,
        packedFiles,
        issues: [`${relDir}: missing package.json`],
      });
      continue;
    }

    const manifest = (await Bun.file(
      manifestPath,
    ).json()) as RawWorkspaceManifest;
    name = manifest.name ?? relDir;

    if (manifest.private !== true && !isPublishableManifest(manifest)) {
      issues.push(
        `${relDir}: expected "private": true, or publishConfig { access: "public", registry: "https://…" } to publish`,
      );
    }

    const filesAllowlist = Array.isArray(manifest.files)
      ? manifest.files.filter((f): f is string => typeof f === "string")
      : [];
    if (filesAllowlist.length === 0) {
      issues.push(`${relDir}: expected explicit non-empty "files" allowlist`);
    }

    const exportTargets = collectExportTargets(manifest.exports);
    if (exportTargets.length === 0) {
      issues.push(`${relDir}: expected explicit "exports" map`);
    }
    for (const target of exportTargets) {
      const resolved = path.resolve(absDir, target);
      if (!existsSync(resolved)) {
        issues.push(`${relDir}: export target does not exist: ${target}`);
      }
    }

    const packEnv: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "XDG_CONFIG_HOME", "TMPDIR"] as const) {
      const val = Bun.env[key];
      if (val !== undefined) packEnv[key] = val;
    }

    const packProc = spawnSyncBounded(
      [process.execPath, "--no-env-file", "pm", "pack", "--dry-run"],
      {
        cwd: absDir,
        env: packEnv,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const packOut = new TextDecoder().decode(packProc.stdout);
    const packErr = new TextDecoder().decode(packProc.stderr);
    if (packProc.exitCode !== 0) {
      issues.push(
        `${relDir}: bun pm pack --dry-run exited ${packProc.exitCode}: ${packErr.trim() || packOut.trim()}`,
      );
    } else {
      packedFiles = parseBunPackDryRunFiles(packOut);
      if (packedFiles.length === 0) {
        issues.push(
          `${relDir}: bun pm pack --dry-run reported 0 packed files (stdout=${JSON.stringify(packOut.slice(0, 200))}, stderr=${JSON.stringify(packErr.slice(0, 200))})`,
        );
      }
      for (const file of packedFiles) {
        if (FORBIDDEN_PACK_RE.test(file)) {
          issues.push(`${relDir}: forbidden file matched pack output: ${file}`);
        }
        if (!isPackedFileAllowed(file, filesAllowlist)) {
          issues.push(`${relDir}: unexpected file outside allowlist: ${file}`);
        }
      }
    }

    // Browser/contract boundary: contracts and ui must never declare or link server-only packages
    if (relDir === "packages/contracts" || relDir === "packages/ui") {
      const visited = new Set<string>();
      const queue: string[] = [name];
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (visited.has(current)) continue;
        visited.add(current);
        const info = pkgByName.get(current);
        if (!info) continue;
        const depMaps = [
          info.dependencies,
          info.devDependencies,
          info.peerDependencies,
          info.optionalDependencies,
        ];
        for (const map of depMaps) {
          for (const [dep, spec] of Object.entries(map)) {
            if (SERVER_ONLY_DEPS.has(dep)) {
              issues.push(
                `${relDir}: forbidden server-only dependency "${dep}" reachable via ${current}`,
              );
            }
            if (spec.startsWith("workspace:")) {
              queue.push(dep);
            }
          }
        }
      }

      for (const linkedPkg of listWorkspaceNodeModulesEntries(absDir)) {
        if (SERVER_ONLY_DEPS.has(linkedPkg)) {
          issues.push(
            `${relDir}: forbidden server-only link in ${relDir}/node_modules: ${linkedPkg}`,
          );
        }
      }
    }

    entries.push({ dir: relDir, name, packedFiles, issues });
  }

  return {
    ok: entries.every((e) => e.issues.length === 0),
    entries,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  const root = path.resolve(import.meta.dir, "..");
  const report = await checkWorkspacePacks(root);

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const entry of report.entries) {
      const badge = entry.issues.length === 0 ? "OK" : "FAIL";
      console.log(
        `[${badge}] ${entry.name} (${entry.dir}): ${entry.packedFiles.length} packed file(s)`,
      );
      for (const issue of entry.issues) {
        console.error(`  - ${issue}`);
      }
    }
  }

  process.exit(report.ok ? 0 : 1);
}
