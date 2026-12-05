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

test("repo config keeps every default and component pair", async () => {
  const root = join(import.meta.dir, "..");
  const config = Bun.TOML.parse(
    await Bun.file(join(root, "bunfig.toml")).text(),
  ) as {
    lint?: { rules?: Record<string, unknown> };
  };
  const rule = config.lint?.rules?.["bun/jsx-no-forbidden-nesting"];
  if (!Array.isArray(rule) || typeof rule[1] !== "object" || rule[1] === null) {
    throw new Error(
      "bun/jsx-no-forbidden-nesting is not configured with options",
    );
  }
  const pairs = (rule[1] as { pairs?: Array<{ outer: string; inner: string }> })
    .pairs;
  if (pairs === undefined) throw new Error("pairs are missing");
  const keys = new Set(pairs.map((pair) => `${pair.outer}>${pair.inner}`));
  for (const expected of [
    "a>a",
    "a>button",
    "button>a",
    "button>button",
    "form>form",
    "label>label",
    "a>DeskButton",
    "a>DeskIconButton",
    "DeskButton>DeskButton",
    "Link>Button",
  ]) {
    expect(keys, `missing ${expected}`).toContain(expected);
  }
});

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
