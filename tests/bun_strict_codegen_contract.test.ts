/**
 * @file tests/bun_strict_codegen_contract.test.ts
 * @description Strict code-generation policy audit: the one compiled strict entrypoint
 * must not bundle dynamic-code modules, and new production hazards must be allowlisted.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const HAZARDS = [
  {
    label: "new Function/new AsyncFunction",
    pattern: /\bnew\s+(?:Async)?Function\s*\(/,
  },
  { label: "eval call", pattern: /\beval\s*\(/ },
  { label: "macro import", pattern: /with\s*\{\s*type:\s*"macro"\s*\}/ },
  { label: "plugin contents return", pattern: /return\s*\{\s*contents\s*:/ },
] as const;

const ALLOWED = new Map<string, string>([
  [
    "lib/code_mode.ts",
    "Code Mode intentionally evaluates guest-adjacent cells with AsyncFunction; it is not in a strict compiled entrypoint.",
  ],
  [
    "lib/f402_portal_hierarchy_oracle.ts",
    "Extracted portal method parser uses Function; verification tooling only, not in a strict compiled entrypoint.",
  ],
  [
    "scripts/build_plugins/slab_config_guard.ts",
    "Build-time Bun plugin returns TOML contents; dashboard builds do not enable strict codegen.",
  ],
  [
    "design/tokens.macro.ts",
    "Macro module is build-time only; its comment contains the macro-import syntax, not a runtime import.",
  ],
  [
    "dsh-plugin-ui/verify-load.mjs",
    "Verifier intentionally lists forbidden tokens as strings to reject them in generated client code.",
  ],
]);

function isProductionSource(path: string): boolean {
  if (!/\.(?:ts|tsx|js|mjs|cjs)$/.test(path)) return false;
  if (/(^|\/)(tests?|__tests__|fixtures?)(\/|$)/.test(path)) return false;
  if (/\.(?:test|spec)\./.test(path)) return false;
  if (
    /(^|\/)(node_modules|dist|coverage|\.git|\.worktrees|\.agents|Scratch)(\/|$)/.test(
      path,
    )
  ) {
    return false;
  }
  return true;
}

describe("strict code-generation policy", () => {
  test("production hazards are exactly the reviewed allowlist", async () => {
    const findings: string[] = [];
    for await (const rel of new Bun.Glob("**/*.{ts,tsx,js,mjs,cjs}").scan({
      cwd: ROOT,
      dot: true,
      onlyFiles: true,
    })) {
      if (!isProductionSource(rel)) continue;
      const path = join(ROOT, rel);
      const text = await Bun.file(path).text();
      for (const hazard of HAZARDS) {
        if (hazard.pattern.test(text))
          findings.push(`${rel} :: ${hazard.label}`);
      }
    }
    const unexpected = findings.filter((finding) => {
      const [file] = finding.split(" :: ");
      return !ALLOWED.has(file!);
    });
    expect(unexpected).toEqual([]);
    expect(
      new Set(findings.map((finding) => finding.split(" :: ")[0])),
    ).toEqual(new Set(ALLOWED.keys()));
  });

  test("the strict compiled shadow-price binary starts and excludes codegen modules", () => {
    const dir = scratch("strict-compile-");
    const exe = join(dir, "shadow-price");
    const meta = join(dir, "meta.json");
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "scripts/shadow_price.ts",
        "--compile",
        "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
        `--metafile=${meta}`,
        `--outfile=${exe}`,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(build.exitCode, build.stderr.toString()).toBe(0);

    const run = Bun.spawnSync([exe, "--help"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toContain("--help");

    const inputs = Object.keys(
      (
        JSON.parse(readFileSync(meta, "utf8")) as {
          inputs: Record<string, unknown>;
        }
      ).inputs,
    );
    const forbidden = inputs.filter((input) =>
      /(?:^|\/)(code_mode|quickjs_code_mode|f402_portal_hierarchy_oracle|tokens\.macro|slab_config_guard)\./.test(
        relative(ROOT, resolve(ROOT, input)),
      ),
    );
    expect(forbidden).toEqual([]);
  }, 15_000);
});
