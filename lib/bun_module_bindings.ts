/**
 * @file lib/bun_module_bindings.ts
 * @description Local names bound to Bun's surface, whether reached through the `Bun` global or
 * the `"bun"` built-in module. On Bun 1.4.5 the module's named exports are the same objects as the
 * global's members (`import { markdown } from "bun"` is `Bun.markdown`), so a scanner that only
 * matches `Bun.<name>` misses every module-imported read.
 *
 * Recognised forms (any depth, comments and strings ignored by construction):
 *  - namespaces: `Bun`, `globalThis.Bun`, `import * as ns from "bun"`, `import B from "bun"`,
 *    `const ns = await import("bun")`, `const ns = require("bun")`, `const ns = Bun`;
 *  - members: `import { x, y as z } from "bun"`, `const { x, y: z } = <namespace>`,
 *    `const { x } = await import("bun")`, `const { x } = require("bun")`;
 *  - type-only members are also listed in `types`: `import type { int32 } from "bun"`,
 *    `import { type int32 } from "bun"`.
 */
import * as ts from "typescript";

/** Names a source file binds to Bun's surface. */
export interface BunBindingSet {
  /** Locals that hold the whole surface; always includes `Bun`. */
  readonly namespaces: ReadonlySet<string>;
  /** Local name → the Bun member it is bound to (value or type, as named in the import). */
  readonly members: ReadonlyMap<string, string>;
  /**
   * The subset of `members` bound by `import type { int32 } from "bun"` or
   * `import { type int32 } from "bun"`. Types erase at compile time, so `aliasesFor` skips them:
   * a scanner looking for runtime reads cannot mistake `int32` for a value.
   */
  readonly types: ReadonlyMap<string, string>;
}

/** Collects `Bun` global and `"bun"` module bindings from one source file. */
export class BunModuleBindings {
  /** The built-in module specifier whose exports mirror the `Bun` global. */
  static readonly SPECIFIER = "bun";
  /**
   * Types the `"bun"` module documents but `@types/bun` has not shipped yet, declared locally in
   * `types/bun-int32.d.ts`. They are type-only (no runtime export, nothing for `Bun.<name>` to
   * resolve to), so the shape scanner does not count them as Bun surface; remove a name here when
   * `@types/bun` exports it and the shim is deleted.
   */
  static readonly SHIM_TYPES: ReadonlySet<string> = new Set(["int32"]);
  /** The global namespace identifier. */
  static readonly GLOBAL = "Bun";

  /** Script kind for a path, so `.tsx`/`.jsx` parse with JSX enabled. */
  static scriptKind(file: string): ts.ScriptKind {
    if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
    if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
    if (/\.(?:ts|mts|cts)$/.test(file)) return ts.ScriptKind.TS;
    return ts.ScriptKind.JS;
  }

  /** Strip `await` and parentheses around an expression. */
  static unwrap(expr: ts.Expression): ts.Expression {
    let current = expr;
    while (
      ts.isAwaitExpression(current) ||
      ts.isParenthesizedExpression(current)
    ) {
      current = current.expression;
    }
    return current;
  }

  /** `import("bun")`, `await import("bun")` or `require("bun")`. */
  static isModuleLoad(expr: ts.Expression): boolean {
    const inner = BunModuleBindings.unwrap(expr);
    if (!ts.isCallExpression(inner) || inner.arguments.length !== 1) {
      return false;
    }
    const arg = inner.arguments[0]!;
    if (
      !ts.isStringLiteralLike(arg) ||
      arg.text !== BunModuleBindings.SPECIFIER
    ) {
      return false;
    }
    return (
      inner.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(inner.expression) && inner.expression.text === "require")
    );
  }

  /** True when `expr` evaluates to Bun's whole surface under `namespaces`. */
  static isNamespaceExpression(
    expr: ts.Expression,
    namespaces: ReadonlySet<string>,
  ): boolean {
    const inner = BunModuleBindings.unwrap(expr);
    if (ts.isIdentifier(inner)) return namespaces.has(inner.text);
    if (
      ts.isPropertyAccessExpression(inner) &&
      ts.isIdentifier(inner.expression) &&
      inner.expression.text === "globalThis" &&
      inner.name.text === BunModuleBindings.GLOBAL
    ) {
      return true;
    }
    return BunModuleBindings.isModuleLoad(inner);
  }

  /** Parse `text` and collect its bindings. */
  static collect(text: string, file = "source.ts"): BunBindingSet {
    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      BunModuleBindings.scriptKind(file),
    );
    return BunModuleBindings.collectFromSourceFile(sf);
  }

  /** Collect bindings from an already-parsed source file. */
  static collectFromSourceFile(sf: ts.SourceFile): BunBindingSet {
    const namespaces = new Set<string>([BunModuleBindings.GLOBAL]);
    const members = new Map<string, string>();
    const types = new Map<string, string>();
    const declarations: ts.VariableDeclaration[] = [];

    const visit = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === BunModuleBindings.SPECIFIER &&
        node.importClause !== undefined
      ) {
        const clause = node.importClause;
        if (clause.name) namespaces.add(clause.name.text);
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          namespaces.add(bindings.name.text);
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const imported = (el.propertyName ?? el.name).text;
            members.set(el.name.text, imported);
            // `import type { x }` and `import { type x }` bind a type; record it as one too.
            if (clause.isTypeOnly || el.isTypeOnly) {
              types.set(el.name.text, imported);
            }
          }
        }
      } else if (
        ts.isVariableDeclaration(node) &&
        node.initializer !== undefined
      ) {
        declarations.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    // `const a = Bun; const b = a;` chains resolve in source order, so iterate to a fixed point.
    let changed = true;
    while (changed) {
      changed = false;
      for (const decl of declarations) {
        if (
          !BunModuleBindings.isNamespaceExpression(
            decl.initializer!,
            namespaces,
          )
        ) {
          continue;
        }
        if (ts.isIdentifier(decl.name)) {
          if (!namespaces.has(decl.name.text)) {
            namespaces.add(decl.name.text);
            changed = true;
          }
        } else if (ts.isObjectBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            if (el.dotDotDotToken || !ts.isIdentifier(el.name)) continue;
            const prop = el.propertyName ?? el.name;
            if (!ts.isIdentifier(prop) && !ts.isStringLiteral(prop)) continue;
            members.set(el.name.text, prop.text);
          }
        }
      }
    }
    return { namespaces, members, types };
  }

  /** Every local bound to the Bun type `name`, e.g. `int32` and `i32` for `int32`. */
  static typeAliasesFor(set: BunBindingSet, name: string): string[] {
    return [...set.types]
      .filter(([, bound]) => bound === name)
      .map(([local]) => local)
      .sort();
  }

  /** Every runtime local bound to `member`, e.g. `markdown` and `md` for `markdown`. */
  static aliasesFor(set: BunBindingSet, member: string): string[] {
    return [...set.members]
      .filter(([local, bound]) => bound === member && !set.types.has(local))
      .map(([local]) => local)
      .sort();
  }
}
