/**
 * @file lib/unresolved_imports.ts
 * @description Repo-wide AST + Bun.resolveSync gate for unresolved import/export/require
 * specifiers, broken symlinks, and dead relative `new URL(..., import.meta.url)` references in
 * production code. CLI: `scripts/check_unresolved_imports.ts` (`bun run check:unresolved-imports`).
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

type UnresolvedImportKind =
  | "import"
  | "import-type"
  | "export"
  | "export-type"
  | "type-import"
  | "dynamic-import"
  | "require"
  | "broken-symlink"
  | "dead-meta-url";

interface UnresolvedImportViolation {
  readonly path: string;
  readonly line: number;
  readonly kind: UnresolvedImportKind;
  readonly specifier: string;
}

interface UnresolvedImportScanResult {
  readonly scannedFiles: number;
  readonly checkedSpecifiers: number;
  readonly violations: readonly UnresolvedImportViolation[];
}

interface UnresolvedImportScanOptions {
  /** Extra directory prefixes skipped from AST scanning (default skips vendored/pinned minified bundles). */
  readonly skipPrefixes?: readonly string[] | undefined;
}

const CODE_FILE_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const TEST_FILE_RE =
  /(?:^tests\/|\.(?:test|spec)\.(?:[cm]?ts|tsx|[cm]?js|jsx)$)/;
const DEFAULT_SKIP_PREFIXES: readonly string[] = [
  "verification/manager-boot-oracle/pinned/",
  "verification/manager-boot-oracle/extracted/",
];

/**
 * Runtime virtual modules injected by external hosts (Cloudflare Workers, Native Shell).
 * Everything else — relative paths, workspace packages, and npm bare specifiers — must resolve.
 */
const VIRTUAL_HOST_MODULES: ReadonlySet<string> = new Set([
  "cloudflare:workers",
  "nsh",
]);

function isVirtualOrBuiltin(specifier: string): boolean {
  if (
    specifier === "bun" ||
    specifier.startsWith("bun:") ||
    specifier.startsWith("node:") ||
    specifier.startsWith("http://") ||
    specifier.startsWith("https://")
  ) {
    return true;
  }
  return VIRTUAL_HOST_MODULES.has(specifier) || specifier.startsWith("nsh/");
}

function canResolveSpecifier(specifier: string, fromDir: string): boolean {
  try {
    Bun.resolveSync(specifier, fromDir);
    return true;
  } catch {
    // TypeScript `moduleResolution: "bundler"` / `rewriteRelativeImportExtensions` allows
    // importing `.d.ts` files through `.ts`/`.js` or extensionless relative specifiers.
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      const candidate = path.resolve(fromDir, specifier);
      const withoutExt = candidate.replace(
        /\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/,
        "",
      );
      for (const alt of [
        candidate,
        `${withoutExt}.d.ts`,
        `${withoutExt}.ts`,
        `${withoutExt}.tsx`,
        `${candidate}.d.ts`,
        path.join(candidate, "index.d.ts"),
      ]) {
        if (existsSync(alt)) return true;
      }
    }
    return false;
  }
}

export class UnresolvedImports {
  static isCodeFile(repoRelPath: string): boolean {
    return CODE_FILE_RE.test(repoRelPath);
  }

  static scanFiles(
    rootDir: string,
    repoRelFiles: readonly string[],
    options?: UnresolvedImportScanOptions,
  ): UnresolvedImportScanResult {
    const skipPrefixes = options?.skipPrefixes ?? DEFAULT_SKIP_PREFIXES;
    const violations: UnresolvedImportViolation[] = [];
    const resolutionCache = new Map<string, boolean>();
    let scannedFiles = 0;
    let checkedSpecifiers = 0;

    const resolveCached = (specifier: string, fromDir: string): boolean => {
      const key = `${fromDir}\0${specifier}`;
      const cached = resolutionCache.get(key);
      if (cached !== undefined) return cached;
      const ok = canResolveSpecifier(specifier, fromDir);
      resolutionCache.set(key, ok);
      return ok;
    };

    for (const rawFile of repoRelFiles) {
      const file = rawFile.replaceAll("\\", "/").replace(/^\.\//, "");
      if (file === "" || file.includes("node_modules/")) continue;

      const abs = path.resolve(rootDir, file);
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        // ignore: deleted-but-listed path cannot be inspected
        continue;
      }

      if (stat.isSymbolicLink()) {
        if (!existsSync(abs)) {
          violations.push({
            path: file,
            line: 1,
            kind: "broken-symlink",
            specifier: file,
          });
        }
        continue;
      }

      if (!stat.isFile() || !CODE_FILE_RE.test(file)) continue;
      if (skipPrefixes.some((prefix) => file.startsWith(prefix))) continue;

      scannedFiles++;
      const source = readFileSync(abs, "utf8");
      if (
        !source.includes("import") &&
        !source.includes("export") &&
        !source.includes("require")
      ) {
        continue;
      }
      const realDir = path.dirname(realpathSync(abs));
      const sf = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        false,
      );
      const isTestFile = TEST_FILE_RE.test(file);

      const checkSpec = (
        node: ts.Node,
        kind: Exclude<UnresolvedImportKind, "broken-symlink" | "dead-meta-url">,
        specifier: string,
      ): void => {
        if (specifier === "" || isVirtualOrBuiltin(specifier)) return;
        checkedSpecifiers++;
        if (!resolveCached(specifier, realDir)) {
          const line =
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push({ path: file, line, kind, specifier });
        }
      };

      const visit = (node: ts.Node): void => {
        if (
          ts.isImportDeclaration(node) &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          checkSpec(
            node,
            node.importClause?.isTypeOnly ? "import-type" : "import",
            node.moduleSpecifier.text,
          );
        } else if (
          ts.isExportDeclaration(node) &&
          node.moduleSpecifier !== undefined &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          checkSpec(
            node,
            node.isTypeOnly ? "export-type" : "export",
            node.moduleSpecifier.text,
          );
        } else if (
          ts.isImportTypeNode(node) &&
          ts.isLiteralTypeNode(node.argument) &&
          ts.isStringLiteral(node.argument.literal)
        ) {
          checkSpec(node, "type-import", node.argument.literal.text);
        } else if (ts.isCallExpression(node)) {
          const arg0 = node.arguments[0];
          if (
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            arg0 !== undefined &&
            ts.isStringLiteral(arg0)
          ) {
            checkSpec(node, "dynamic-import", arg0.text);
          } else if (
            ts.isIdentifier(node.expression) &&
            node.expression.text === "require" &&
            arg0 !== undefined &&
            ts.isStringLiteral(arg0)
          ) {
            checkSpec(node, "require", arg0.text);
          }
        } else if (
          !isTestFile &&
          ts.isNewExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "URL" &&
          node.arguments !== undefined &&
          node.arguments.length === 2
        ) {
          const arg0 = node.arguments[0];
          const arg1 = node.arguments[1];
          if (
            arg0 !== undefined &&
            arg1 !== undefined &&
            ts.isStringLiteral(arg0) &&
            (arg0.text.startsWith("./") || arg0.text.startsWith("../")) &&
            arg1.getText(sf) === "import.meta.url"
          ) {
            checkedSpecifiers++;
            const target = path.resolve(realDir, arg0.text);
            if (!existsSync(target)) {
              const line =
                sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              violations.push({
                path: file,
                line,
                kind: "dead-meta-url",
                specifier: arg0.text,
              });
            }
          }
        }
        ts.forEachChild(node, visit);
      };

      visit(sf);
    }

    return { scannedFiles, checkedSpecifiers, violations };
  }
}
