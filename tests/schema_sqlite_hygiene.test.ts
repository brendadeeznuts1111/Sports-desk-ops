import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

const REPO_ROOT = resolve(import.meta.dir, "..");
/** Sole production site for `new Database(` — all callers use openSportsdeskSqlite*. */
const ALLOWED_RAW_DATABASE = new Set(["lib/sportsdesk_sqlite.ts"]);

/** `new Database(...)` lines. A comment, a string, or `function Database` is not a constructor. */
export function databaseConstructorLines(
  source: string,
  file: string,
): number[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node)) {
      let callee: ts.Expression = node.expression;
      while (
        ts.isParenthesizedExpression(callee) ||
        ts.isAsExpression(callee) ||
        ts.isNonNullExpression(callee)
      ) {
        callee = callee.expression;
      }
      if (ts.isIdentifier(callee) && callee.text === "Database") {
        lines.push(
          sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return lines;
}

function listTsFilesUnder(dirRel: string): string[] {
  const abs = join(REPO_ROOT, dirRel);
  const out: string[] = [];
  for (const name of readdirSync(abs)) {
    const child = join(abs, name);
    const st = statSync(child);
    if (st.isDirectory()) {
      out.push(...listTsFilesUnder(join(dirRel, name)));
      continue;
    }
    if (name.endsWith(".ts")) out.push(join(dirRel, name));
  }
  return out;
}

function listCliSportsdeskEntrypoints(): string[] {
  return listTsFilesUnder("cli").filter((rel) =>
    rel.startsWith("cli/sportsdesk_"),
  );
}

function findRawDatabaseOpens(relPath: string): number[] {
  if (ALLOWED_RAW_DATABASE.has(relPath)) return [];
  const content = readFileSync(join(REPO_ROOT, relPath), "utf8");
  if (!content.includes("Database")) return [];
  return databaseConstructorLines(content, relPath);
}

describe("schema_sqlite_hygiene", () => {
  test("lib/ and sportsdesk_*.ts open SQLite only via sportsdesk_sqlite.ts", () => {
    const relPaths = [
      ...listTsFilesUnder("lib"),
      ...listCliSportsdeskEntrypoints(),
    ];
    const violations: string[] = [];
    for (const rel of relPaths) {
      const norm = relative(REPO_ROOT, join(REPO_ROOT, rel)).replace(
        /\\/g,
        "/",
      );
      for (const line of findRawDatabaseOpens(norm)) {
        violations.push(`${norm}:${line}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("a comment, a string, and a local Database helper are not constructors", () => {
    const source = [
      '// new Database(":memory:")',
      'const note = "new Database(";',
      "function Database(name: string): string { return name; }",
      'export const label = Database("new Database(");',
    ].join("\n");
    expect(databaseConstructorLines(source, "lib/ok.ts")).toEqual([]);
    expect(
      databaseConstructorLines(
        'export const db = new Database(":memory:");\n',
        "lib/bad.ts",
      ),
    ).toEqual([1]);
  });
});
