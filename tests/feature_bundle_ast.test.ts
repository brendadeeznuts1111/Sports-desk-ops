import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Bun rejects `feature()` from "bun:bundle" unless it is the condition of an
 * `if` or a ternary. The compiler is the check; this test fails if that
 * parse error disappears or if a legal form stops bundling.
 */

const PARSE_ERROR =
  'feature() from "bun:bundle" can only be used directly in an if statement or ternary condition';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function bundle(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "feature-ast-"));
  dirs.push(dir);
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, source);
  return Bun.spawnSync(
    ["bun", "build", entry, `--outfile=${join(dir, "out.js")}`],
    { stdout: "pipe", stderr: "pipe" },
  );
}

test("an assigned or passed feature() call fails at parse time", () => {
  for (const source of [
    'import { feature } from "bun:bundle";\nconst enabled = feature("DEBUG");\n',
    'import { feature } from "bun:bundle";\nfunction report(value: boolean) { return value; }\nreport(feature("DEBUG"));\n',
  ]) {
    const run = bundle(source);
    expect(run.exitCode).not.toBe(0);
    expect(run.stderr.toString()).toContain(PARSE_ERROR);
  }
});

test("an if condition and a ternary bundle", () => {
  for (const source of [
    'import { feature } from "bun:bundle";\nif (feature("DEBUG")) console.log("on");\n',
    'import { feature } from "bun:bundle";\nconst enabled = feature("DEBUG") ? true : false;\nconsole.log(enabled);\n',
  ]) {
    const run = bundle(source);
    expect(run.exitCode).toBe(0);
    expect(run.stderr.toString()).not.toContain(PARSE_ERROR);
  }
});
