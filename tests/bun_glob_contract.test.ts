/**
 * @file tests/bun_glob_contract.test.ts
 * @description Small, filesystem-local unit contract for Bun.Glob matching and scanning.
 */

import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("Bun.Glob — unit contract", () => {
  test("match is path-segment aware", () => {
    expect(new Bun.Glob("**/*.ts").match("a/b.ts")).toBe(true);
    expect(new Bun.Glob("**/*.ts").match("a/b.js")).toBe(false);
    expect(new Bun.Glob("*.ts").match("a/b.ts")).toBe(false);
    expect(new Bun.Glob("*.ts").match("b.ts")).toBe(true);
    expect(new Bun.Glob("a/?.ts").match("a/x.ts")).toBe(true);
    expect(new Bun.Glob("a/?.ts").match("a/xy.ts")).toBe(false);
  });

  test("matches internal-package extensions without crossing package boundaries incorrectly", () => {
    const internalTs = new Bun.Glob("**/*.internal.ts");
    expect(
      internalTs.match("packages/internal-api/src/client.internal.ts"),
    ).toBe(true);
    expect(internalTs.match("packages/internal-api/src/client.ts")).toBe(false);
    expect(internalTs.match("node_modules/@scope/pkg/client.internal.ts")).toBe(
      true,
    );

    const internalAny = new Bun.Glob("**/*.internal");
    expect(internalAny.match("packages/internal-api/src/client.internal")).toBe(
      true,
    );
    expect(
      internalAny.match("packages/internal-api/src/client.internal.ts"),
    ).toBe(false);

    const packageInternal = new Bun.Glob("**/internal/*.ts");
    expect(packageInternal.match("packages/foo/internal/api.ts")).toBe(true);
    expect(packageInternal.match("packages/foo/src/internal.ts")).toBe(false);
  });

  test("scan finds .internal.ts files in workspace and node_modules trees", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-glob-internal-"));
    try {
      mkdirSync(join(dir, "packages", "internal-api", "src"), {
        recursive: true,
      });
      mkdirSync(join(dir, "node_modules", "@scope", "pkg"), {
        recursive: true,
      });
      writeFileSync(
        join(dir, "packages", "internal-api", "src", "client.internal.ts"),
        "export {};\n",
      );
      writeFileSync(
        join(dir, "packages", "internal-api", "src", "client.ts"),
        "export {};\n",
      );
      writeFileSync(
        join(dir, "node_modules", "@scope", "pkg", "index.internal.ts"),
        "export {};\n",
      );

      const seen: string[] = [];
      for await (const rel of new Bun.Glob("**/*.internal.ts").scan({
        cwd: dir,
      })) {
        seen.push(rel);
      }
      expect(seen.sort()).toEqual([
        "node_modules/@scope/pkg/index.internal.ts",
        "packages/internal-api/src/client.internal.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extglobs support negation, optional, one-or-more, and grouped alternatives", () => {
    const nonTest = new Bun.Glob("**/!(*.test).ts");
    expect(nonTest.match("src/cart.ts")).toBe(true);
    expect(nonTest.match("src/cart.test.ts")).toBe(false);

    const optional = new Bun.Glob("**/?(x).ts");
    expect(optional.match("x.ts")).toBe(true);
    expect(optional.match("a/x.ts")).toBe(true);
    expect(optional.match("a.ts")).toBe(false);

    const oneOrMore = new Bun.Glob("**/+(a|b).ts");
    expect(oneOrMore.match("a.ts")).toBe(true);
    expect(oneOrMore.match("a/b.ts")).toBe(true);
    expect(oneOrMore.match("x/c.ts")).toBe(false);

    const grouped = new Bun.Glob("src/@(app|lib)/**/*.ts");
    expect(grouped.match("src/app/a/b.ts")).toBe(true);
    expect(grouped.match("src/lib/c.ts")).toBe(true);
    expect(grouped.match("src/other/d.ts")).toBe(false);
  });

  test("zero-or-more extglob and brace steps", () => {
    const zeroOrMore = new Bun.Glob("x*(a|b).ts");
    expect(zeroOrMore.match("x.ts")).toBe(true);
    expect(zeroOrMore.match("xab.ts")).toBe(true);
    expect(zeroOrMore.match("xc.ts")).toBe(false);

    expect(new Bun.Glob("shard-{01..10}.json").match("shard-02.json")).toBe(
      true,
    );
    expect(new Bun.Glob("shard-{01..10}.json").match("shard-2.json")).toBe(
      false,
    );
    expect(new Bun.Glob("letter-{a..e}.txt").match("letter-c.txt")).toBe(true);
    expect(new Bun.Glob("letter-{a..e}.txt").match("letter-f.txt")).toBe(false);
    expect(new Bun.Glob("step-{1..9..2}.json").match("step-3.json")).toBe(true);
    expect(new Bun.Glob("step-{1..9..2}.json").match("step-2.json")).toBe(
      false,
    );
    expect(new Bun.Glob("step-{1..9..2}.json").match("step-9.json")).toBe(true);
  });

  test("patterns follow the 1.4.4 extglob and brace semantics", () => {
    const star = new Bun.Glob("*(1).txt");
    expect(star.match("copy(1).txt")).toBe(false);
    expect(star.match("1.txt")).toBe(true);
    expect(star.match("11.txt")).toBe(true);
    expect(star.match(".txt")).toBe(true);

    const literalParen = new Bun.Glob("*[(]1).txt");
    expect(literalParen.match("copy(1).txt")).toBe(true);
    expect(literalParen.match("copy1.txt")).toBe(false);

    const notG = new Bun.Glob("!(g)/a.ts");
    expect(notG.match("x/a.ts")).toBe(true);
    expect(notG.match("g/a.ts")).toBe(false);
    // !(...) is one path segment; a bare root file has no folder to negate.
    expect(notG.match("a.ts")).toBe(false);

    expect(new Bun.Glob("{1..3}").match("1")).toBe(true);
    expect(new Bun.Glob("{1..3}").match("3")).toBe(true);
    expect(new Bun.Glob("{1..3}").match("1..3")).toBe(false);
    const literalBraces = new Bun.Glob("\\{1..3\\}");
    expect(literalBraces.match("{1..3}")).toBe(true);
  });

  test("parentheses are literal unless preceded by an extglob operator", () => {
    const literal = new Bun.Glob("app/(marketing)/**");
    expect(literal.match("app/(marketing)/page.ts")).toBe(true);
    expect(literal.match("app/marketing/page.ts")).toBe(false);

    const grouped = new Bun.Glob("app/@(marketing)/**");
    expect(grouped.match("app/marketing/page.ts")).toBe(true);
    expect(grouped.match("app/(marketing)/page.ts")).toBe(false);

    const plain = new Bun.Glob("foo(bar)");
    expect(plain.match("foo(bar)")).toBe(true);
    expect(plain.match("foobar")).toBe(false);

    const optional = new Bun.Glob("x?(y)");
    expect(optional.match("x")).toBe(true);
    expect(optional.match("xy")).toBe(true);
  });

  test("v1.4.3-literal patterns have explicit escapes", () => {
    const literalBang = new Bun.Glob("\\!(g)/a.ts");
    expect(literalBang.match("!(g)/a.ts")).toBe(true);
    expect(literalBang.match("x/a.ts")).toBe(false);

    const literalQuestion = new Bun.Glob("\\?(a)");
    expect(literalQuestion.match("?(a)")).toBe(true);
    const literalAt = new Bun.Glob("\\@(a)");
    expect(literalAt.match("@(a)")).toBe(true);
    const literalPlus = new Bun.Glob("\\+(a)");
    expect(literalPlus.match("+(a)")).toBe(true);
    const literalStarParen = new Bun.Glob("*[(]1).txt");
    expect(literalStarParen.match("copy(1).txt")).toBe(true);
    const literalBraces = new Bun.Glob("\\{1..3\\}");
    expect(literalBraces.match("{1..3}")).toBe(true);
  });

  test("files with glob metacharacters in their names are still paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-glob-literal-paths-"));
    try {
      const names = [
        "copy(1).ts",
        "{1..3}.ts",
        "a+b.ts",
        "a!b.ts",
        "x@(y).ts",
        "file[1].ts",
        "q?.ts",
      ];
      for (const name of names) writeFileSync(join(dir, name), "export {};\n");

      const seen: string[] = [];
      for await (const rel of new Bun.Glob("**/*.ts").scan({ cwd: dir })) {
        seen.push(rel);
      }
      expect(seen.sort()).toEqual([...names].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Next.js route-group directories match during scan, not just match()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-glob-route-group-"));
    try {
      mkdirSync(join(dir, "app", "(marketing)"), { recursive: true });
      mkdirSync(join(dir, "app", "marketing"), { recursive: true });
      writeFileSync(
        join(dir, "app", "(marketing)", "page.tsx"),
        "export default 1;\n",
      );
      writeFileSync(
        join(dir, "app", "marketing", "page.tsx"),
        "export default 2;\n",
      );

      const seen: string[] = [];
      for await (const rel of new Bun.Glob("app/(marketing)/**").scan({
        cwd: dir,
      })) {
        seen.push(rel);
      }
      expect(seen).toEqual(["app/(marketing)/page.tsx"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("literal parentheses remain route-group characters, not pattern groups", () => {
    const routeGroup = new Bun.Glob("app/(marketing)/**");
    expect(routeGroup.match("app/(marketing)/page.ts")).toBe(true);
    expect(routeGroup.match("app/marketing/page.ts")).toBe(false);

    const allTs = new Bun.Glob("**/*.ts");
    for (const path of ["copy(1).ts", "{1..3}.ts", "a+b.ts", "a!b.ts"]) {
      expect(allTs.match(path)).toBe(true);
    }
  });

  test("brace ranges cover ascending, descending, padded, letters, and steps", () => {
    const cases: Array<
      [pattern: string, yes: readonly string[], no: readonly string[]]
    > = [
      ["{1..3}", ["1", "2", "3"], ["0", "4"]],
      ["{01..10}", ["01", "02", "09", "10"], ["1", "00", "11"]],
      ["{a..e}", ["a", "b", "d", "e"], ["f", "A"]],
      ["{1..9..2}", ["1", "3", "5", "7", "9"], ["2", "4", "6", "8"]],
      ["{3..1}", ["1", "2", "3"], ["0", "4"]],
      ["{01..10..2}", ["01", "03", "05", "07", "09"], ["02", "04", "10"]],
      ["{a..e..2}", ["a", "c", "e"], ["b", "d"]],
      ["{5..1..-2}", ["5", "3", "1"], ["4", "2"]],
      ["{1..3..0}", ["1", "2", "3"], ["0", "4"]],
    ];
    for (const [pattern, yes, no] of cases) {
      const glob = new Bun.Glob(pattern);
      for (const value of yes) expect(glob.match(value)).toBe(true);
      for (const value of no) expect(glob.match(value)).toBe(false);
    }
  });

  test("workspace extglob excludes internal packages during install", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-glob-workspaces-"));
    try {
      mkdirSync(join(dir, ".config"), { recursive: true });
      mkdirSync(join(dir, "packages", "foo"), { recursive: true });
      mkdirSync(join(dir, "packages", "internal"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "root",
          private: true,
          workspaces: ["packages/!(internal)"],
        }),
      );
      writeFileSync(
        join(dir, "packages", "foo", "package.json"),
        JSON.stringify({ name: "foo", version: "1.0.0" }),
      );
      writeFileSync(
        join(dir, "packages", "internal", "package.json"),
        JSON.stringify({ name: "internal", version: "1.0.0" }),
      );

      const env = { ...process.env, XDG_CONFIG_HOME: join(dir, ".config") };
      const install = Bun.spawnSync(
        [process.execPath, "install", "--lockfile-only", "--no-env-file"],
        { cwd: dir, env, stdout: "pipe", stderr: "pipe" },
      );
      expect(install.exitCode).toBe(0);
      const lock = readFileSync(join(dir, "bun.lock"), "utf8");
      expect(lock).toContain('"packages/foo"');
      expect(lock).not.toContain('"packages/internal"');

      const list = Bun.spawnSync([process.execPath, "pm", "ls", "--all"], {
        cwd: dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(list.exitCode).toBe(0);
      expect(list.stdout.toString()).toContain("foo@workspace:packages/foo");
      expect(list.stdout.toString()).not.toContain("internal@workspace");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("brace ranges and comma alternatives expand", () => {
    const range = new Bun.Glob("shard-{1..3}.json");
    expect(range.match("shard-1.json")).toBe(true);
    expect(range.match("shard-2.json")).toBe(true);
    expect(range.match("shard-3.json")).toBe(true);
    expect(range.match("shard-4.json")).toBe(false);

    const alternatives = new Bun.Glob("shard-{1,3}.json");
    expect(alternatives.match("shard-1.json")).toBe(true);
    expect(alternatives.match("shard-2.json")).toBe(false);
  });

  test("scan applies negated test-file extglob and grouped directory extglob", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-glob-extglob-"));
    try {
      mkdirSync(join(dir, "src", "app", "a"), { recursive: true });
      mkdirSync(join(dir, "src", "lib"), { recursive: true });
      mkdirSync(join(dir, "src", "other"), { recursive: true });
      for (const rel of [
        "src/cart.ts",
        "src/cart.test.ts",
        "src/app/a/b.ts",
        "src/lib/c.ts",
        "src/other/d.ts",
      ]) {
        writeFileSync(join(dir, rel), "export {};\n");
      }

      const nonTest: string[] = [];
      for await (const rel of new Bun.Glob("**/!(*.test).ts").scan({
        cwd: dir,
      })) {
        nonTest.push(rel);
      }
      expect(nonTest.sort()).toEqual([
        "src/app/a/b.ts",
        "src/cart.ts",
        "src/lib/c.ts",
        "src/other/d.ts",
      ]);

      const grouped: string[] = [];
      for await (const rel of new Bun.Glob("src/@(app|lib)/**/*.ts").scan({
        cwd: dir,
      })) {
        grouped.push(rel);
      }
      expect(grouped.sort()).toEqual(["src/app/a/b.ts", "src/lib/c.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("matches text/unit/lang extension trees", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-glob-text-unit-lang-"));
    try {
      mkdirSync(join(dir, "text", "unit", "lang"), { recursive: true });
      for (const name of ["notes.text", "cases.unit", "messages.lang"]) {
        writeFileSync(join(dir, "text", "unit", "lang", name), "content\n");
      }
      mkdirSync(join(dir, "text", "unit", "lang", "nested"), {
        recursive: true,
      });
      writeFileSync(
        join(dir, "text", "unit", "lang", "nested", "deep.unit"),
        "content\n",
      );
      writeFileSync(join(dir, "text", "unit", "lang", "README.md"), "# skip\n");

      const seen: string[] = [];
      for await (const rel of new Bun.Glob(
        "text/unit/lang/**/*.{text,unit,lang}",
      ).scan({ cwd: dir })) {
        seen.push(rel);
      }
      expect(seen.sort()).toEqual([
        "text/unit/lang/cases.unit",
        "text/unit/lang/messages.lang",
        "text/unit/lang/nested/deep.unit",
        "text/unit/lang/notes.text",
      ]);

      const extension = new Bun.Glob("**/*.{text,unit,lang}");
      expect(extension.match("text/unit/lang/notes.text")).toBe(true);
      expect(extension.match("text/unit/lang/README.md")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scan honors dot, absolute, onlyFiles, and followSymlinks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-glob-options-"));
    try {
      mkdirSync(join(dir, ".hidden"), { recursive: true });
      mkdirSync(join(dir, "dir"), { recursive: true });
      writeFileSync(join(dir, ".hidden", "h.ts"), "export {};\n");
      writeFileSync(join(dir, "dir", "a.ts"), "export {};\n");
      writeFileSync(join(dir, "root.ts"), "export {};\n");
      symlinkSync("dir", join(dir, "link"), "dir");

      const scan = async (options: Bun.GlobScanOptions): Promise<string[]> => {
        const out: string[] = [];
        for await (const rel of new Bun.Glob("**/*.ts").scan({
          cwd: dir,
          ...options,
        })) {
          out.push(rel);
        }
        return out.sort();
      };

      expect(await scan({})).toEqual(["dir/a.ts", "root.ts"]);
      expect(await scan({ dot: true })).toContain(".hidden/h.ts");
      expect(await scan({ absolute: true })).toEqual(
        ["dir/a.ts", "root.ts"].map((rel) => join(dir, rel)).sort(),
      );
      expect(await scan({ followSymlinks: true })).toContain("link/a.ts");
      expect(await scan({ followSymlinks: false })).not.toContain("link/a.ts");

      const all: string[] = [];
      for await (const rel of new Bun.Glob("**").scan({
        cwd: dir,
        onlyFiles: false,
      })) {
        all.push(rel);
      }
      expect(all).toContain("dir");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scan sees files, creates no directories, and skips dotfiles by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-glob-unit-"));
    try {
      mkdirSync(join(dir, "nested"));
      writeFileSync(join(dir, "a.txt"), "a\n");
      writeFileSync(join(dir, "nested", "b.txt"), "b\n");
      writeFileSync(join(dir, ".hidden.txt"), "h\n");

      const seen: string[] = [];
      for await (const rel of new Bun.Glob("**/*.txt").scan({ cwd: dir })) {
        seen.push(rel);
      }
      expect(seen.sort()).toEqual(["a.txt", "nested/b.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
