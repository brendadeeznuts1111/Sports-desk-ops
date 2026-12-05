/**
 * @file tests/bun_glob_contract.test.ts
 * @description Small, filesystem-local unit contract for Bun.Glob matching and scanning.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
