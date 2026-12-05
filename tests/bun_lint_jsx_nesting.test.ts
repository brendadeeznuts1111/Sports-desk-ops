/**
 * @file tests/bun_lint_jsx_nesting.test.ts
 * @description Proves the custom component pairs in bun/jsx-no-forbidden-nesting
 * actually match component tag names. Skipped when no native lint binary exists.
 */

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  candidateBunLintBins,
  hasNativeBunLint,
} from "../scripts/lint_native.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const native =
  candidateBunLintBins().find((bin) => hasNativeBunLint(bin)) ?? null;

test.skipIf(native === null)(
  "custom DeskButton pairs are reported by the native rule",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-jsx-nesting-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "bunfig.toml"),
      `[lint.rules]\n"bun/jsx-no-forbidden-nesting" = ["error", { pairs = [\n` +
        `  { outer = "a", inner = "DeskButton" },\n` +
        `  { outer = "DeskButton", inner = "DeskButton" },\n` +
        `] }]\n`,
    );
    writeFileSync(
      join(dir, "bad.tsx"),
      'export const x = <a href="/"><DeskButton label="x" /></a>;\n' +
        'export const y = <DeskButton label="x"><DeskButton label="y" /></DeskButton>;\n',
    );
    writeFileSync(
      join(dir, "good.tsx"),
      'export const x = <article><a href="/">link</a><DeskButton label="x" /></article>;\n',
    );
    const result = Bun.spawnSync(
      [native!, "lint", "--no-script", "bad.tsx", "good.tsx"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(1);
    const output = result.stdout.toString() + result.stderr.toString();
    expect(output).toContain("`<DeskButton>` cannot be inside `<a>`");
    expect(output).toContain("`<DeskButton>` cannot be inside `<DeskButton>`");
    expect(output).not.toContain("good.tsx");
  },
  15_000,
);
