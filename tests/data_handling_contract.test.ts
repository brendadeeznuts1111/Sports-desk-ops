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

/**
 * Token pre-filter for the boolean-array walk. Trivia is skipped, so a
 * newline or comment between the tokens still counts: this over-approximates
 * `boolean[]` and `Array`/`ReadonlyArray<boolean>`. `scan()` treats the
 * closing backtick of an interpolated template as a new template and would
 * swallow a later declaration, so each substitution `}` is rescanned with
 * `reScanTemplateToken`. The AST walk is the contract.
 */
function tokenWindowMayContainBooleanArray(
  source: string,
  file: string,
): boolean {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") || file.endsWith(".jsx")
      ? ts.LanguageVariant.JSX
      : ts.LanguageVariant.Standard,
    source,
  );
  /** Brace depth of the expression in each open template substitution. */
  const templateBraces: number[] = [];
  let kind0 = ts.SyntaxKind.Unknown;
  let kind1 = ts.SyntaxKind.Unknown;
  let text0 = "";
  let text1 = "";
  while (true) {
    let kind2 = scanner.scan();
    if (kind2 === ts.SyntaxKind.EndOfFileToken) return false;
    const openTemplate = templateBraces.length - 1;
    if (kind2 === ts.SyntaxKind.CloseBraceToken && openTemplate >= 0) {
      const depth = templateBraces[openTemplate] ?? 0;
      if (depth > 0) {
        templateBraces[openTemplate] = depth - 1;
      } else {
        kind2 = scanner.reScanTemplateToken(false);
        if (kind2 === ts.SyntaxKind.TemplateTail) {
          templateBraces.pop();
        } else if (kind2 !== ts.SyntaxKind.TemplateMiddle) {
          return true;
        }
      }
    } else if (kind2 === ts.SyntaxKind.OpenBraceToken && openTemplate >= 0) {
      templateBraces[openTemplate] = (templateBraces[openTemplate] ?? 0) + 1;
    } else if (kind2 === ts.SyntaxKind.TemplateHead) {
      templateBraces.push(0);
    }
    const booleanArray =
      kind0 === ts.SyntaxKind.BooleanKeyword &&
      kind1 === ts.SyntaxKind.OpenBracketToken &&
      kind2 === ts.SyntaxKind.CloseBracketToken;
    const genericBoolean =
      (text0 === "Array" || text0 === "ReadonlyArray") &&
      kind1 === ts.SyntaxKind.LessThanToken &&
      kind2 === ts.SyntaxKind.BooleanKeyword;
    if (booleanArray || genericBoolean) return true;
    kind0 = kind1;
    text0 = text1;
    kind1 = kind2;
    text1 = kind2 === ts.SyntaxKind.Identifier ? scanner.getTokenText() : "";
  }
}

/** Lines whose type position is `boolean[]`, `readonly boolean[]`, or `Array`/`ReadonlyArray<boolean>`. */
export function booleanArrayLines(source: string, file: string): number[] {
  if (!source.includes("boolean")) return [];
  if (!tokenWindowMayContainBooleanArray(source, file)) return [];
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

/** Same budget as the other repo-wide scans (`tests/bun_native_idiom_policy.test.ts`). */
const REPO_SCAN_TIMEOUT_MS = 30_000;

describe("runtime data-handling contract", () => {
  test(
    "boolean[] is confined to the pinned ratchet",
    async () => {
      const ratchetSet = new Set(RATCHET.map((r) => `${r.file}:${r.line}`));
      const offenders: string[] = [];

      for (const root of SCAN_ROOTS) {
        const dir = join(ROOT, root);
        const glob = new Bun.Glob("**/*.ts");
        for await (const path of glob.scan({ cwd: dir, onlyFiles: true })) {
          if (path.includes(".test.")) continue;
          const rel = `${root}/${path}`;
          const text = await Bun.file(join(dir, path)).text();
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
    },
    REPO_SCAN_TIMEOUT_MS,
  );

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
    expect(
      booleanArrayLines(
        [
          "export const spaced: boolean [] = [];",
          "export const inner: boolean[ ] = [];",
          "export const noted: boolean /* c */ [] = [];",
          "export const generic: Array< boolean > = [];",
          "export const wrapped: ReadonlyArray < boolean > = [];",
          "export const broken: Array<",
          "// note",
          "boolean> = [];",
        ].join("\n"),
        "lib/forms.ts",
      ),
    ).toEqual([1, 2, 3, 4, 5, 6]);
    expect(
      booleanArrayLines("export const flags: boolean\n[] = [];\n", "lib/nl.ts"),
    ).toEqual([]);
    expect(
      booleanArrayLines(
        "const label = `${1}`;\nexport const flags: boolean[] = [];\n",
        "lib/template.ts",
      ),
    ).toEqual([2]);
    expect(
      booleanArrayLines(
        "const label = `${1}`;\nexport const flags: Array<boolean> = [];\n",
        "lib/template-generic.ts",
      ),
    ).toEqual([2]);
    expect(
      booleanArrayLines(
        "const label = `${ { x: `${1}` } }`;\nexport const n = 1;\n",
        "lib/template-ok.ts",
      ),
    ).toEqual([]);
  });
});
