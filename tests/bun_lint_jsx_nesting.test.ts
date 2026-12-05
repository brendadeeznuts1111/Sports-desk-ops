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
        `  { outer = "a", inner = "a" },\n` +
        `  { outer = "a", inner = "button" },\n` +
        `  { outer = "button", inner = "a" },\n` +
        `  { outer = "button", inner = "button" },\n` +
        `  { outer = "form", inner = "form" },\n` +
        `  { outer = "label", inner = "label" },\n` +
        `  { outer = "a", inner = "DeskButton" },\n` +
        `  { outer = "DeskButton", inner = "DeskButton" },\n` +
        `  { outer = "Link", inner = "Button" },\n` +
        `] }]\n`,
    );
    writeFileSync(
      join(dir, "bad.tsx"),
      'export const direct = <a href="/"><button>Settings</button></a>;\n' +
        'export const deepDefault = <a href="/"><div><button>Settings</button></div></a>;\n' +
        'export const directComponent = <a href="/"><DeskButton label="x" /></a>;\n' +
        'export const deepComponent = <a href="/"><div><DeskButton label="x" /></div></a>;\n' +
        'export const nestedComponent = <DeskButton label="x"><DeskButton label="y" /></DeskButton>;\n' +
        "export const nestedForm = <form><div><form /></div></form>;\n" +
        'export const nestedLink = <Link to="/settings"><span><Button>Settings</Button></span></Link>;\n',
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
