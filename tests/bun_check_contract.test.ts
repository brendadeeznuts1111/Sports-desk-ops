/**
 * @file tests/bun_check_contract.test.ts
 * @description Re-measures the `bun check` / `bun --check` behaviours that
 * `docs/bun-upstream-reference.md` documents for the pinned runtime.
 *
 * Re-measures only the rows named in `docs/bun-upstream-reference.md`. It does
 * not claim `--no-follow-imports`, `bun check --aot`, `bun compile`, stdin,
 * an empty `@list`, `--watch`, `--filter` / `--parallel` / `--sequential`,
 * `--conditions`, HTML entries, or `checkJs`. Those stay historical notes.
 */

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TSCONFIG = {
  compilerOptions: {
    target: "ESNext",
    module: "Preserve",
    moduleResolution: "bundler",
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  },
  include: ["**/*.ts"],
};

async function tempProject(
  tsconfig: Readonly<Record<string, unknown>> = TSCONFIG,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bun-check-contract-"));
  await writeFile(join(dir, "tsconfig.json"), `${JSON.stringify(tsconfig)}\n`);
  return dir;
}

function run(
  args: readonly string[],
  cwd: string,
): { exitCode: number; output: string } {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

async function listArtifacts(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const pattern of ["**/*.d.ts", "**/*.tsbuildinfo"]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
      found.push(file);
    }
  }
  return found.sort();
}

describe("bun check CLI semantics", () => {
  test("a named file reports errors from the files it imports", async () => {
    const repo = await tempProject();
    await writeFile(
      join(repo, "dep.ts"),
      "export const dep: number = 'bad';\n",
    );
    await writeFile(
      join(repo, "entry.ts"),
      'import { dep } from "./dep";\nexport const use: number = dep;\n',
    );

    const result = run(["check", "entry.ts"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("dep.ts");
    expect(result.output).toContain("TS2322");
  });

  test("a directory outside include is still checked", async () => {
    const repo = await tempProject({ ...TSCONFIG, include: ["src"] });
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "ok.ts"), "export const ok = 1;\n");
    await mkdir(join(repo, "scripts"));
    await writeFile(
      join(repo, "scripts", "outside.ts"),
      "export const outside: number = 'bad';\n",
    );

    const result = run(["check", "scripts"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("scripts/outside.ts");
  });

  test("@file lists select the named files", async () => {
    const repo = await tempProject({ ...TSCONFIG, include: ["src"] });
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "ok.ts"), "export const ok = 1;\n");
    await mkdir(join(repo, "scripts"));
    await writeFile(
      join(repo, "scripts", "outside.ts"),
      "export const outside: number = 'bad';\n",
    );
    const list = join(repo, "changed.txt");
    await writeFile(list, "src/ok.ts\n");

    const result = run(["check", `@${list}`], repo);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("in 1 file");
    expect(result.output).not.toContain("scripts/outside.ts");
  });

  test("referenced projects are read from source without a build or artifacts", async () => {
    const repo = await tempProject({
      files: [],
      references: [{ path: "./pkg" }],
    });
    await mkdir(join(repo, "pkg"));
    await writeFile(
      join(repo, "pkg", "tsconfig.json"),
      `${JSON.stringify({ ...TSCONFIG, include: ["*.ts"] })}\n`,
    );
    await writeFile(
      join(repo, "pkg", "index.ts"),
      "export const bad: number = 'nope';\n",
    );

    const result = run(["check", "-b", "-p", "tsconfig.json"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("pkg/index.ts");
    expect(await listArtifacts(repo)).toEqual([]);
  });
});

describe("bun --check runtime semantics", () => {
  test("eval code is checked as TSX and reported at [eval]", () => {
    const result = run(
      ["--check", "-e", "const n: number = 'x';"],
      process.cwd(),
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("[eval]");
    expect(result.output).toContain("TS2322");
  });

  test("--tsconfig-override replaces the nearest tsconfig", async () => {
    const repo = await tempProject();
    await writeFile(
      join(repo, "loose.ts"),
      "export function f(x) { return x; }\n",
    );
    await writeFile(
      join(repo, "loose.json"),
      `${JSON.stringify({ ...TSCONFIG, compilerOptions: { ...TSCONFIG.compilerOptions, strict: false } })}\n`,
    );

    const strict = run(["--check", "loose.ts"], repo);
    expect(strict.exitCode).not.toBe(0);
    expect(strict.output).toContain("TS7006");

    const overridden = run(
      ["--check", "--tsconfig-override", "loose.json", "loose.ts"],
      repo,
    );
    expect(overridden.exitCode).toBe(0);
  });

  test("--loader .js:ts checks JavaScript as TypeScript", async () => {
    const repo = await tempProject();
    await writeFile(join(repo, "typed.js"), "const n: number = 1;\n");

    const plain = run(["--check", "typed.js"], repo);
    expect(plain.exitCode).not.toBe(0);
    expect(plain.output).toContain("TS8010");

    const loaded = run(["--check", "--loader", ".js:ts", "typed.js"], repo);
    expect(loaded.exitCode).toBe(0);
  });
});

describe("build-time checks", () => {
  test("bun build --check fails before writing output", async () => {
    const repo = await tempProject();
    await writeFile(
      join(repo, "bad.ts"),
      "const n: number = 'x';\nexport { n };\n",
    );

    const result = run(["build", "--check", "bad.ts", "--outdir", "out"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("TS2322");
    await expect(readdir(join(repo, "out"))).rejects.toThrow();
  });

  test("Bun.build({ check: true }) reports TypeScript logs", async () => {
    const repo = await tempProject();
    await writeFile(
      join(repo, "bad.ts"),
      "const n: number = 'x';\nexport { n };\n",
    );

    const result = await Bun.build({
      entrypoints: [join(repo, "bad.ts")],
      outdir: join(repo, "out"),
      tsconfig: join(repo, "tsconfig.json"),
      check: true,
      throw: false,
    });

    expect(result.success).toBe(false);
    expect(result.logs.some((log) => log.message.includes("TS2322"))).toBe(
      true,
    );
  });
});
