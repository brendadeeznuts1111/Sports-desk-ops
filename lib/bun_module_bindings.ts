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

  /**
   * The `"bun"` module's type aliases as bun.com/reference/bun lists them ("Types 82", the
   * `oven-sh/bun` `main` reference page, page order). `$` is the Bun Shell function type.
   * Eighty of the 82 are exported by the pinned `@types/bun@1.4.5`; the other two are
   * {@link UPSTREAM_ONLY_TYPES}. `tests/bun_module_types.test.ts` re-derives the installed side from
   * `declare module "bun"` with the TypeScript checker, so a bump that adds or removes an alias fails
   * there instead of leaving this list quietly stale.
   */
  static readonly UPSTREAM_TYPES: readonly string[] = [
    "$",
    "AotReport",
    "ArchiveCompression",
    "ArchiveInput",
    "ArrayBufferView",
    "ArrayType",
    "BeforeExitListener",
    "BinaryType",
    "BlobOrStringOrBuffer",
    "BlobPart",
    "BodyInit",
    "BufferSource",
    "BunLockFile",
    "BunLockFileBasePackageInfo",
    "BunLockFilePackageArray",
    "BunLockFilePackageInfo",
    "BunLockFileWorkspacePackage",
    "ColorInput",
    "CompressionFormat",
    "CookieSameSite",
    "CronWithAutocomplete",
    "CSRFAlgorithm",
    "DigestEncoding",
    "DisconnectListener",
    "DOMHighResTimeStamp",
    "Encoding",
    "EventListenerOrEventListenerObject",
    "ExitListener",
    "FetchProxyOption",
    "FFIFunctionCallable",
    "FormDataEntryValue",
    "HeadersInit",
    "HMREvent",
    "HMREventNames",
    "ImportKind",
    "int32",
    "JavaScriptLoader",
    "Loader",
    "MacroMap",
    "MaybePromise",
    "MessageEvent",
    "MessageEventSource",
    "MessageListener",
    "MultipleResolveType",
    "NullSubprocess",
    "NullSyncSubprocess",
    "OnBeforeParseCallback",
    "OnEndCallback",
    "OnLoadCallback",
    "OnLoadResult",
    "OnResolveCallback",
    "OnStartCallback",
    "PathLike",
    "PipedSubprocess",
    "ReadableStreamController",
    "ReadableStreamDefaultReadResult",
    "ReadableStreamReader",
    "ReadableSubprocess",
    "ReadableSyncSubprocess",
    "RejectionHandledListener",
    "ServerWebSocketSendStatus",
    "ShellExpression",
    "SignalsListener",
    "StringLike",
    "StringOrBuffer",
    "SupportedCryptoAlgorithms",
    "Target",
    "TimerHandler",
    "Transferable",
    "UncaughtExceptionOrigin",
    "WarningListener",
    "WebSocketCompressor",
    "WebSocketOptions",
    "WebSocketOptionsCompression",
    "WebSocketOptionsHeaders",
    "WebSocketOptionsProtocolsOrProtocol",
    "WebSocketOptionsProxy",
    "WebSocketOptionsTLS",
    "WebSocketReadyState",
    "WorkerType",
    "WritableSubprocess",
    "XMLHttpRequestBodyInit",
  ];
  /** The count the reference page shows for the `"bun"` module's Types section. */
  static readonly UPSTREAM_TYPE_COUNT = 82;
  /**
   * Upstream aliases `@types/bun@1.4.5` does not export yet. `int32` is shimmed locally
   * ({@link SHIM_TYPES}); `AotReport` (the `aotExplain` build option's report names, `bun.d.ts` on
   * `main`) is not, because nothing in this repo uses it. Drop a name here when the pin exports it.
   */
  static readonly UPSTREAM_ONLY_TYPES: ReadonlySet<string> = new Set([
    "AotReport",
    "int32",
  ]);
  /**
   * Aliases `@types/bun@1.4.5` exports from `declare module "bun"` that the reference page's Types
   * section does not list (deprecated names, SQL/shell helper types and process-event listener
   * aliases). They resolve under `import type { ... } from "bun"` today.
   */
  static readonly INSTALLED_ONLY_TYPES: readonly string[] = [
    "Platform",
    "Architecture",
    "UncaughtExceptionListener",
    "UnhandledRejectionListener",
    "MultipleResolveListener",
    "ServeOptions",
    "SQLQuery",
    "SQLTransactionContextCallback",
    "SQLSavepointContextCallback",
    "SQLOptions",
    "Errorlike",
    "ShellFunction",
    "ReadableIO",
  ];
  /**
   * Module types this repo imports by name (`import type { X } from "bun"`): `int32` in
   * `lib/int32.ts`, `ServerWebSocketSendStatus` in `lib/ws_send_status.ts`, `CompressionFormat` and
   * `BufferSource` in `lib/compression_stream.ts`, `ReadableSubprocess` / `ReadableSyncSubprocess`
   * in `lib/spawn_output.ts`.
   */
  static readonly ADOPTED_TYPES: readonly string[] = [
    "BufferSource",
    "CompressionFormat",
    "ReadableSubprocess",
    "ReadableSyncSubprocess",
    "ServerWebSocketSendStatus",
    "int32",
  ];

  /** The reference page's aliases that the pinned `@types/bun` exports (82 minus the upstream-only two). */
  static installedTypes(): string[] {
    return BunModuleBindings.UPSTREAM_TYPES.filter(
      (name) => !BunModuleBindings.UPSTREAM_ONLY_TYPES.has(name),
    );
  }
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
