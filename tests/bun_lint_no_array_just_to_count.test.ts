/**
 * @file tests/bun_lint_no_array_just_to_count.test.ts
 * @description Native canary fixture for bun/no-array-just-to-count: bad literal
 * one-character split counts are reported, while reused arrays, longer separators,
 * and variable separators are not. The countFunction fix is exercised too.
 */

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  "reports only literal one-character split counts",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-count-rule-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "bunfig.toml"),
      '[lint.rules]\n"bun/no-array-just-to-count" = "error"\n',
    );
    writeFileSync(
      join(dir, "bad.js"),
      'const source = "a\\nb";\n' +
        'const row = "a,b";\n' +
        'const lineCount = source.split("\\n").length;\n' +
        'const commas = row.split(",").length - 1;\n' +
        "console.log(lineCount, commas);\n",
    );
    writeFileSync(
      join(dir, "good.js"),
      'const source = "a\\nb\\n\\nc";\n' +
        'const lines = source.split("\\n");\n' +
        "console.log(lines.length, lines[0]);\n" +
        'const paragraphs = source.split("\\n\\n").length;\n' +
        'const separator = ",";\n' +
        "console.log(source.split(separator).length, paragraphs);\n",
    );
    const result = Bun.spawnSync(
      [native!, "lint", "--no-script", "bad.js", "good.js"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(1);
    const output = result.stdout.toString() + result.stderr.toString();
    expect(output).toContain(
      "`split()` builds an array only to read its length",
    );
    expect(output).toContain("bad.js");
    expect(output).not.toContain("good.js");
  },
  15_000,
);

test.skipIf(native === null)(
  "countFunction fixes literal counts in scope",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-count-fix-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "bunfig.toml"),
      '[lint.rules]\n"bun/no-array-just-to-count" = ["error", { countFunction = "count" }]\n',
    );
    writeFileSync(
      join(dir, "fix.js"),
      'import { count } from "./strings.js";\n' +
        'const row = "a,b,c";\n' +
        'const commas = row.split(",").length - 1;\n' +
        'const fields = row.split(",").length;\n' +
        "console.log(commas, fields);\n",
    );
    const result = Bun.spawnSync(
      [native!, "lint", "--no-script", "--fix", "fix.js"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect([0, 1]).toContain(result.exitCode);
    const fixed = readFileSync(join(dir, "fix.js"), "utf8");
    expect(fixed).toContain('count(row, ",")');
    expect(fixed).toContain('count(row, ",") + 1');
  },
  15_000,
);

test.skipIf(native === null)(
  "fixes preserve operator precedence and skip optional chaining",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-count-precedence-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "bunfig.toml"),
      '[lint.rules]\n"bun/no-array-just-to-count" = ["error", { countFunction = "count" }]\n',
    );
    writeFileSync(
      join(dir, "precedence.js"),
      'import { count } from "./strings.js";\n' +
        'const row = "a,b,c";\n' +
        "const n = 3;\n" +
        "console.log(n * row.split(',').length);\n" +
        "console.log(row.split(',').length + 1);\n" +
        "console.log(1 + row.split(',').length);\n" +
        "console.log(row?.split(',')?.length);\n",
    );
    const result = Bun.spawnSync(
      [native!, "lint", "--no-script", "--fix", "precedence.js"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect([0, 1]).toContain(result.exitCode);
    const fixed = readFileSync(join(dir, "precedence.js"), "utf8");
    expect(fixed).toContain("n * (count(row, ',') + 1)");
    expect(fixed).toContain("(count(row, ',') + 1) + 1");
    expect(fixed).toContain("1 + (count(row, ',') + 1)");
    expect(fixed).toContain("row?.split(',')?.length");
  },
  15_000,
);

test.skipIf(native === null)(
  "fixer parenthesizes unary/subtraction and skips empty/regex separators",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-count-edge-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "bunfig.toml"),
      '[lint.rules]\n"bun/no-array-just-to-count" = ["error", { countFunction = "count" }]\n',
    );
    writeFileSync(
      join(dir, "edge.js"),
      'import { count } from "./strings.js";\n' +
        'const row = "a,b,c";\n' +
        "const n = 3;\n" +
        "console.log(!row.split(',').length);\n" +
        "console.log(-row.split(',').length);\n" +
        "console.log(row.split(',').length === 3);\n" +
        "console.log(n * (row.split(',').length - 1));\n" +
        "console.log(row.split(/,\\s*/).length);\n" +
        "console.log(row.split('').length);\n",
    );
    const result = Bun.spawnSync(
      [native!, "lint", "--no-script", "--fix", "edge.js"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect([0, 1]).toContain(result.exitCode);
    const fixed = readFileSync(join(dir, "edge.js"), "utf8");
    expect(fixed).toContain("!(count(row, ',') + 1)");
    expect(fixed).toContain("-(count(row, ',') + 1)");
    expect(fixed).toContain("count(row, ',') + 1 === 3");
    expect(fixed).toContain("n * (count(row, ','))");
    expect(fixed).toContain("row.split(/,\\s*/).length");
    expect(fixed).toContain("row.split('').length");
  },
  15_000,
);

test.skipIf(native === null)(
  "fixer preserves optional chains and escaped one-character separators",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-count-escapes-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "bunfig.toml"),
      '[lint.rules]\n"bun/no-array-just-to-count" = ["error", { countFunction = "count" }]\n',
    );
    writeFileSync(
      join(dir, "escapes.js"),
      'import { count } from "./strings.js";\n' +
        'const row = "a,b,c";\n' +
        "console.log(row?.split(',').length);\n" +
        "console.log(row.split?.(',').length);\n" +
        "console.log(row.split(',')?.length);\n" +
        "console.log(row?.split(',')?.length);\n" +
        "console.log(row.split('\\u002c').length);\n" +
        "console.log(row.split('\\x2c').length);\n" +
        "console.log(row.split('\\u{1F600}').length);\n" +
        "console.log(row.split('\\uD83D\\uDE00').length);\n",
    );
    const result = Bun.spawnSync(
      [native!, "lint", "--no-script", "--fix", "escapes.js"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect([0, 1]).toContain(result.exitCode);
    const fixed = readFileSync(join(dir, "escapes.js"), "utf8");
    for (const optional of [
      "row?.split(',').length",
      "row.split?.(',').length",
      "row.split(',')?.length",
      "row?.split(',')?.length",
    ]) {
      expect(fixed).toContain(optional);
    }
    expect(fixed).toContain("count(row, '\\u002c') + 1");
    expect(fixed).toContain("count(row, '\\x2c') + 1");
    expect(fixed).toContain("count(row, '\\u{1F600}') + 1");
    expect(fixed).toContain("count(row, '\\uD83D\\uDE00') + 1");
  },
  15_000,
);

test.todo(
  "skip countFunction fix when count is shadowed — issue #638, upstream: https://github.com/oven-sh/bun/issues/50104",
);

test.skipIf(native === null)(
  "countFunction does not fix when the function is out of scope",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-count-scope-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "bunfig.toml"),
      '[lint.rules]\n"bun/no-array-just-to-count" = ["error", { countFunction = "count" }]\n',
    );
    const original =
      'const row = "a,b,c";\n' +
      'const commas = row.split(",").length - 1;\n' +
      "console.log(commas);\n";
    writeFileSync(join(dir, "scope.js"), original);
    const result = Bun.spawnSync(
      [native!, "lint", "--no-script", "--fix", "scope.js"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(1);
    expect(readFileSync(join(dir, "scope.js"), "utf8")).toBe(original);
  },
  15_000,
);
