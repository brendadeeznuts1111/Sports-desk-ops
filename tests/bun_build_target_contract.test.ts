/**
 * @file tests/bun_build_target_contract.test.ts
 * @description Pins `--target` for the CLI and `Bun.build` on Bun 1.4.5.
 * Default target is browser here, not bun.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let scratch = "";
let entry = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "bun-build-target-"));
  entry = join(scratch, "entry.ts");
  writeFileSync(
    entry,
    'import { readFileSync } from "node:fs";\nconsole.log(typeof Bun, typeof process, readFileSync);\n',
  );
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function cli(args: readonly string[]): {
  out: string;
  err: string;
  code: number | null;
} {
  const result = Bun.spawnSync([process.execPath, "build", entry, ...args], {
    cwd: scratch,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    code: result.exitCode,
  };
}

function outputFor(target?: string): string {
  const file = join(scratch, `${target ?? "default"}.js`);
  const args = [
    target === undefined ? "" : `--target=${target}`,
    `--outfile=${file}`,
  ].filter(Boolean);
  const result = cli(args);
  expect(result.code).toBe(0);
  return readFileSync(file, "utf8");
}

describe("bun build --target", () => {
  test("bun target rewrites node:fs and emits the // @bun banner", () => {
    const text = outputFor("bun");
    expect(text.startsWith("// @bun\n")).toBe(true);
    expect(text).toContain('from "fs"');
    expect(text).not.toContain('from "node:fs"');
  });

  test("node target keeps node:fs", () => {
    const text = outputFor("node");
    expect(text.startsWith("// @bun")).toBe(false);
    expect(text).toContain('from "node:fs"');
  });

  test("browser target stubs node:fs", () => {
    const text = outputFor("browser");
    expect(text).toContain("var {readFileSync} = (() => ({}));");
    expect(text).not.toContain("node:fs");
  });

  test("the omitted target is browser, not bun", () => {
    const text = outputFor();
    expect(text).toContain("var {readFileSync} = (() => ({}));");
    expect(text.startsWith("// @bun")).toBe(false);
  });

  test("an unknown target is an invalid argument", () => {
    const result = cli(["--target=deno", "--outfile=bad.js"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("Invalid Argument");
  });

  test("Bun.build uses the same target matrix; its default is browser", async () => {
    const read = async (
      target?: "bun" | "node" | "browser",
    ): Promise<string> => {
      const build = await Bun.build(
        target === undefined
          ? { entrypoints: [entry] }
          : { entrypoints: [entry], target },
      );
      expect(build.success).toBe(true);
      return build.outputs[0]?.text() ?? "";
    };
    expect((await read("bun")).startsWith("// @bun\n")).toBe(true);
    expect(await read("node")).toContain('from "node:fs"');
    expect(await read("browser")).toContain(
      "var {readFileSync} = (() => ({}));",
    );
    expect(await read()).toContain("var {readFileSync} = (() => ({}));");
  });
});
