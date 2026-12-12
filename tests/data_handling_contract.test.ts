import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import ts from "typescript";

const ROOT = join(import.meta.dir, "..");

function isBooleanKeyword(node: ts.Node): boolean {
  return node.kind === ts.SyntaxKind.BooleanKeyword;
}

function isBooleanArrayType(node: ts.Node): boolean {
  if (ts.isArrayTypeNode(node)) return isBooleanKeyword(node.elementType);
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName)) {
    return false;
  }
  const name = node.typeName.text;
  const arg = node.typeArguments?.[0];
  return (
    (name === "Array" || name === "ReadonlyArray") &&
    arg !== undefined &&
    isBooleanKeyword(arg)
  );
}

/** Lines whose type position is `boolean[]`, `readonly boolean[]`, or `Array`/`ReadonlyArray<boolean>`. */
export function booleanArrayLines(source: string, file: string): number[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const lines = new Set<number>();
  const visit = (node: ts.Node): void => {
    if (isBooleanArrayType(node)) {
      lines.add(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...lines];
}

// Zero-exception contract: every entry is line-anchored AND stale-checked.
const RATCHET: ReadonlyArray<{ file: string; line: number }> = [];

const SCAN_ROOTS = [
  "lib",
  "src",
  "types",
  "cli",
  "services",
  "scripts",
  "bin",
] as const;

describe("runtime data-handling contract", () => {
  test("boolean[] is confined to the pinned ratchet", async () => {
    const ratchetSet = new Set(RATCHET.map((r) => `${r.file}:${r.line}`));
    const offenders: string[] = [];

    for (const root of SCAN_ROOTS) {
      const dir = join(ROOT, root);
      const glob = new Bun.Glob("**/*.ts");
      for await (const path of glob.scan({ cwd: dir, onlyFiles: true })) {
        if (path.includes(".test.")) continue;
        const rel = `${root}/${path}`;
        const text = await Bun.file(join(dir, path)).text();
        if (!text.includes("boolean")) continue;
        for (const line of booleanArrayLines(text, rel)) {
          const key = `${rel}:${line}`;
          if (!ratchetSet.has(key)) offenders.push(key);
        }
      }
    }

    const stale: string[] = [];
    for (const entry of RATCHET) {
      const text = await Bun.file(join(ROOT, entry.file)).text();
      if (!booleanArrayLines(text, entry.file).includes(entry.line)) {
        stale.push(`${entry.file}:${entry.line}`);
      }
    }

    expect(stale).toEqual([]);
    expect(offenders).toEqual([]);
  });

  test("a comment, a string, and a local helper are not boolean[] types", () => {
    const source = [
      "// boolean[] and Array<boolean>",
      'const note = "readonly boolean[]";',
      "function boolean(): boolean { return true; }",
      "export const flags: Array<boolean | undefined> = [];",
      "export const label = note + String(boolean());",
    ].join("\n");
    expect(booleanArrayLines(source, "lib/ok.ts")).toEqual([]);
    expect(
      booleanArrayLines(
        "export const flags: boolean[] = [];\nexport const more: ReadonlyArray<boolean> = [];\n",
        "lib/bad.ts",
      ),
    ).toEqual([1, 2]);
    expect(
      booleanArrayLines(
        "export const flags: readonly boolean[] = [];\n",
        "lib/ro.ts",
      ),
    ).toEqual([1]);
  });
});
