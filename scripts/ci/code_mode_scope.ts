#!/usr/bin/env bun
/**
 * @file scripts/ci/code_mode_scope.ts
 * @description Decides whether a diff can affect the `code-mode` CI job. The import-reachable
 * inputs are derived, not listed: the relative-import closure of everything under
 * `tests/code_mode/`, the oracle and Stryker helper scripts, and Stryker's `mutate` targets.
 * `STATIC_INPUTS` names only what no import reaches.
 *
 *   git diff --name-only <range> | bun scripts/ci/code_mode_scope.ts
 *
 * Prints the changed inputs and exits 0 when the job must run, or `SKIP_EXIT` when none changed;
 * any other exit (a crash exits 1) means the caller cannot tell and must run the job.
 */
import { existsSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ENTRY_GLOB = "tests/code_mode/**";
const ENTRY_FILES = [
  "scripts/ci/check_oracle_frozen.ts",
  "scripts/ci/restore_after_stryker.ts",
] as const;
const STRYKER_CONFIG = "tests/code_mode/stryker.conf.mjs";
/** Read at runtime (`readFileSync`, git) or change how the job installs and runs. */
const STATIC_INPUTS = [
  "data/profile-snapshot.json",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  ".bun-version",
  ".github/workflows/ci.yml",
  "scripts/ci/code_mode_gates.sh",
  "scripts/ci/changed-code.sh",
  "scripts/ci/code_mode_scope.ts",
] as const;
export const SKIP_EXIT = 10;
const SHEBANG = /^#!.*/;
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const CANDIDATE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  "/index.ts",
] as const;

export class CodeModeScope {
  static async inputs(root: string): Promise<Set<string>> {
    const found = new Set<string>(STATIC_INPUTS);
    const queue: string[] = [...ENTRY_FILES];
    for (const file of new Bun.Glob(ENTRY_GLOB).scanSync({ cwd: root })) {
      queue.push(file);
    }
    const stryker = (await import(resolve(root, STRYKER_CONFIG))) as {
      default: { mutate: readonly string[] };
    };
    queue.push(...stryker.default.mutate);

    const transpiler = new Bun.Transpiler({ loader: "tsx" });
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (found.has(file)) continue;
      found.add(file);
      if (!SOURCE.test(file)) continue;
      const source = (await Bun.file(join(root, file)).text()).replace(
        SHEBANG,
        "",
      );
      for (const { path } of transpiler.scanImports(source)) {
        if (!path.startsWith(".")) continue;
        const target = CodeModeScope.resolveLocal(root, file, path);
        if (target !== null) queue.push(target);
      }
    }
    return found;
  }

  static resolveLocal(
    root: string,
    from: string,
    specifier: string,
  ): string | null {
    const base = resolve(root, dirname(from), specifier);
    for (const suffix of CANDIDATE_SUFFIXES) {
      const candidate = base + suffix;
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return relative(root, candidate);
      }
    }
    return null;
  }

  static affected(
    changed: readonly string[],
    inputs: ReadonlySet<string>,
  ): string[] {
    return changed.filter((file) => inputs.has(file));
  }
}

if (import.meta.main) {
  const changed = (await Bun.stdin.text())
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const hits = CodeModeScope.affected(
    changed,
    await CodeModeScope.inputs(process.cwd()),
  );
  for (const hit of hits) console.log(hit);
  process.exit(hits.length > 0 ? 0 : SKIP_EXIT);
}
