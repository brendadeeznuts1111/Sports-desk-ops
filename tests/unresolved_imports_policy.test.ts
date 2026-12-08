import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { UnresolvedImports } from "../lib/unresolved_imports.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_SCRIPT = path.join(
  REPO_ROOT,
  "scripts",
  "check_unresolved_imports.ts",
);
const SCRATCH = mkdtempSync(path.join(tmpdir(), "unresolved-imports-test-"));

afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

function createScratchRepo(
  name: string,
  files: Record<string, string>,
): string {
  const dir = path.join(SCRATCH, name);
  mkdirSync(dir, { recursive: true });
  spawnSyncBounded(["git", "init", "-q"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return dir;
}

describe("UnresolvedImports.scanFiles", () => {
  test("accepts valid relative, .d.ts, symlinked shim, builtin, and virtual host imports", () => {
    const dir = createScratchRepo("valid-imports", {
      "lib/real.ts": "export const value = 1;\n",
      "types/ambient.d.ts": "export type Foo = string;\n",
      "data/sample.json": '{"ok":true}\n',
      "lib/consumer.ts": [
        'import { readFileSync } from "node:fs";',
        'import type { Foo } from "../types/ambient.ts";',
        'import { value } from "./real.ts";',
        'import { WorkerEntrypoint } from "cloudflare:workers";',
        'import { mount } from "nsh";',
        'import { Button } from "nsh/base";',
        'export const fixture = new URL("../data/sample.json", import.meta.url);',
        "export { readFileSync, value, WorkerEntrypoint, mount, Button };",
        "export type { Foo };",
      ].join("\n"),
      "tests/synthetic.test.ts":
        'export const u = new URL("./does-not-exist.json", import.meta.url);\n',
    });
    mkdirSync(path.join(dir, "packages/pkg/bin"), { recursive: true });
    symlinkSync(
      "../../../lib/consumer.ts",
      path.join(dir, "packages/pkg/bin/cli.ts"),
    );

    const res = UnresolvedImports.scanFiles(dir, [
      "lib/real.ts",
      "types/ambient.d.ts",
      "data/sample.json",
      "lib/consumer.ts",
      "tests/synthetic.test.ts",
      "packages/pkg/bin/cli.ts",
    ]);
    expect(res.violations).toEqual([]);
    expect(res.scannedFiles).toBe(4);
    expect(res.checkedSpecifiers).toBeGreaterThanOrEqual(3);
  });

  test("catches broken static, type, export, dynamic, require, bare, symlink, and meta-url refs", () => {
    const dir = createScratchRepo("planted-broken", {
      "lib/broken.ts": [
        'import { a } from "./missing.ts";',
        'import type { B } from "../types/missing.ts";',
        'export { c } from "./gone_export.ts";',
        'export type D = import("./gone_type_import.ts").D;',
        'export async function load() { return import("./gone_dynamic.ts"); }',
        'export const r = require("./gone_require.cjs");',
        'import { nope } from "@sportsdesk-ops/does-not-exist";',
        'export const meta = new URL("../fixtures/absent.json", import.meta.url);',
        "export { a, nope };",
        "export type { B };",
      ].join("\n"),
    });
    symlinkSync(
      "../lib/no_such_target.ts",
      path.join(dir, "lib/dangling_link.ts"),
    );

    const res = UnresolvedImports.scanFiles(dir, [
      "lib/broken.ts",
      "lib/dangling_link.ts",
    ]);
    expect(res.violations.map((v) => [v.kind, v.specifier])).toEqual([
      ["import", "./missing.ts"],
      ["import-type", "../types/missing.ts"],
      ["export", "./gone_export.ts"],
      ["type-import", "./gone_type_import.ts"],
      ["dynamic-import", "./gone_dynamic.ts"],
      ["require", "./gone_require.cjs"],
      ["import", "@sportsdesk-ops/does-not-exist"],
      ["dead-meta-url", "../fixtures/absent.json"],
      ["broken-symlink", "lib/dangling_link.ts"],
    ]);
  });

  test("CLI exits 0 on a clean repo and 1 on unresolved imports", () => {
    const clean = createScratchRepo("cli-clean", {
      "lib/a.ts": "export const a = 1;\n",
      "lib/b.ts": 'import { a } from "./a.ts";\nexport const b = a + 1;\n',
    });
    const okProc = spawnSyncBounded(
      [process.execPath, CLI_SCRIPT, "--root", clean],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(okProc.exitCode).toBe(0);
    expect(okProc.stdout.toString()).toContain("check:unresolved-imports: ok");

    const bad = createScratchRepo("cli-bad", {
      "lib/bad.ts": 'import { ghost } from "./ghost.ts";\nexport { ghost };\n',
    });
    const failProc = spawnSyncBounded(
      [process.execPath, CLI_SCRIPT, "--root", bad, "--json"],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(failProc.exitCode).toBe(1);
    const parsed = JSON.parse(failProc.stdout.toString()) as {
      ok: boolean;
      violations: Array<{ kind: string; specifier: string }>;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.violations).toHaveLength(1);
    expect(parsed.violations[0]).toMatchObject({
      kind: "import",
      specifier: "./ghost.ts",
    });
  });
});

describe("repo-wide unresolved imports policy", () => {
  test("every tracked TS/JS file in the repository resolves all imports, exports, requires, symlinks, and prod import.meta.url paths", () => {
    const listed = spawnSyncBounded(
      ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe", timeout: 30_000 },
    );
    expect(listed.exitCode).toBe(0);
    const files = listed.stdout
      .toString()
      .split("\0")
      .filter((entry) => entry !== "");
    const res = UnresolvedImports.scanFiles(REPO_ROOT, files);
    expect(res.scannedFiles).toBeGreaterThan(1000);
    expect(res.violations).toEqual([]);
  }, 30_000);
});
