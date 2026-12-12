#!/usr/bin/env bun
/**
 * Native Bun Lint Rule: no-unsafe-innerhtml
 * Enforces that `.innerHTML` is never assigned a non-literal expression or unescaped concatenation.
 *
 * Disallowed:
 *   element.innerHTML = variable
 *   element.innerHTML = `template ${variable}`
 *   element.innerHTML = a + b
 *
 * Also enforces external-asset integrity in HTML: every absolute http(s) `<script src>` /
 * `<link rel="stylesheet">` must be pinned in `pinned/cdn-manifest.json` and carry the pinned
 * `integrity=` + `crossorigin="anonymous"`. `rel="stylesheet/less"` tags are pin-coverage only:
 * less.js fetches them over XHR, where browsers never consult SRI.
 *
 * Also enforces that every `Bun.markdown.html(...)` / `Bun.markdown.render(...)` call is annotated:
 * the native renderer passes raw HTML and attributes through unsanitized, so its output is a sink
 * wherever it is placed. A call is only accepted with `// trusted-markdown: <reason>` on the same
 * line or the line above, which keeps each raw-HTML decision reviewable.
 *
 * Allowed:
 *   element.innerHTML = "" (literal clearing)
 *   element.innerHTML = "constant static string"
 *   element.innerHTML = expr; // sanitized: <ticket-or-path> — <reason>
 *   Bun.markdown.html(src, opts); // trusted-markdown: <reason>
 */

import path from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";
import { listSourceFiles } from "../lib/source_files.ts";
import { loadCdnManifest } from "../lib/f402_cdn_pin.ts";
import type { CdnManifest } from "../lib/f402_cdn_pin.ts";
import { findSriIssues } from "../lib/f402_sri.ts";
import { BunModuleBindings } from "../lib/bun_module_bindings.ts";
import type { BunBindingSet } from "../lib/bun_module_bindings.ts";

const { values, positionals } = parseArgs({
  options: { verbose: { type: "boolean", default: false } },
  allowPositionals: true,
});
const ROOT = path.resolve(positionals[0] ?? path.join(import.meta.dir, ".."));
const isVerbose = values.verbose;

const EXTERNAL_ASSET_TAG_RE =
  /<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']https?:\/\//i;
const HTML_INNER_RE = /\.innerHTML\s*=\s*(.+?);?$/;
const HTML_MARKDOWN_RE =
  /\b(?:(?:globalThis\.)?Bun\.markdown)\.(?:html|render)\s*\(/;

function unwrap(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAwaitExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function lineText(sf: ts.SourceFile, line: number): string {
  const start = sf.getPositionOfLineAndCharacter(line, 0);
  const end = sf.text.indexOf("\n", start);
  return sf.text.slice(start, end === -1 ? undefined : end);
}

function isStaticMarkup(expr: ts.Expression): boolean {
  return ts.isStringLiteralLike(unwrap(expr));
}

function isInnerHtmlAccess(expr: ts.Expression): boolean {
  const inner = unwrap(expr);
  return (
    ts.isPropertyAccessExpression(inner) && inner.name.text === "innerHTML"
  );
}

function isMarkdownRenderCall(
  node: ts.CallExpression,
  bindings: BunBindingSet,
): boolean {
  const expr = unwrap(node.expression);
  if (!ts.isPropertyAccessExpression(expr)) return false;
  const method = expr.name.text;
  if (method !== "html" && method !== "render") return false;
  const target = unwrap(expr.expression);
  if (ts.isIdentifier(target)) {
    return BunModuleBindings.aliasesFor(bindings, "markdown").includes(
      target.text,
    );
  }
  return (
    ts.isPropertyAccessExpression(target) &&
    target.name.text === "markdown" &&
    BunModuleBindings.isNamespaceExpression(
      target.expression,
      bindings.namespaces,
    )
  );
}

function isTestFile(relPath: string): boolean {
  const norm = `/${relPath.replace(/\\/g, "/").replace(/^\/+/, "")}`;
  return (
    norm.endsWith(".test.ts") ||
    norm.endsWith(".test.js") ||
    norm.includes("/tests/") ||
    norm.includes("/test/") ||
    norm.includes("/fixtures/") ||
    norm.includes("/examples/")
  );
}

function auditHtmlText(content: string): string[] {
  const violations: string[] = [];
  const lines = content.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const stripped = lines[idx]!.trim();
    if (stripped.startsWith("//") || stripped.startsWith("*")) continue;
    if (
      stripped.includes("// sanitized:") ||
      stripped.includes("/* sanitized:")
    ) {
      continue;
    }
    if (
      HTML_MARKDOWN_RE.test(stripped) &&
      !stripped.includes("// trusted-markdown:") &&
      !(lines[idx - 1] ?? "").includes("// trusted-markdown:")
    ) {
      violations.push(
        `Line ${idx + 1}: Unsafe Bun.markdown render sink '${stripped.slice(0, 60)}'. The native renderer passes raw HTML through; annotate with "// trusted-markdown: <reason>" or sanitize the output.`,
      );
    }
    const match = stripped.match(HTML_INNER_RE);
    if (match === null) continue;
    const rhs = match[1]!.trim().replace(/;$/, "");
    if (/^(['"])(?:\\+.|(?!\1)[^\\])*\1$/.test(rhs)) continue;
    violations.push(
      `Line ${idx + 1}: Unsafe innerHTML assignment with dynamic expression '${rhs}'. Use textContent or DOM creation.`,
    );
  }
  return violations;
}

function auditScript(content: string, relPath: string): string[] {
  const sf = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    BunModuleBindings.scriptKind(relPath),
  );
  const bindings = BunModuleBindings.collectFromSourceFile(sf);
  const violations: string[] = [];
  const sanitized = (line: string): boolean =>
    line.includes("// sanitized:") || line.includes("/* sanitized:");
  const trusted = (lineNumber: number): boolean => {
    const current = lineText(sf, lineNumber);
    const previous = lineNumber === 0 ? "" : lineText(sf, lineNumber - 1);
    return (
      current.includes("// trusted-markdown:") ||
      previous.includes("// trusted-markdown:")
    );
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
      isInnerHtmlAccess(node.left)
    ) {
      const line = lineText(sf, lineOf(sf, node) - 1);
      if (!sanitized(line) && !isStaticMarkup(node.right)) {
        const rhs = node.right.getText(sf).trim().replace(/;$/, "");
        violations.push(
          `Line ${lineOf(sf, node)}: Unsafe innerHTML assignment with dynamic expression '${rhs}'. Use textContent or DOM creation.`,
        );
      }
    } else if (
      ts.isJsxAttribute(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "innerHTML"
    ) {
      const line = lineText(sf, lineOf(sf, node) - 1);
      const init = node.initializer;
      const dynamic =
        init === undefined || ts.isJsxExpression(init)
          ? init === undefined ||
            init.expression === undefined ||
            !isStaticMarkup(init.expression)
          : !ts.isStringLiteral(init);
      if (!sanitized(line) && dynamic) {
        const rhs = init === undefined ? "innerHTML" : init.getText(sf);
        violations.push(
          `Line ${lineOf(sf, node)}: Unsafe innerHTML assignment with dynamic expression '${rhs}'. Use textContent or DOM creation.`,
        );
      }
    } else if (
      ts.isCallExpression(node) &&
      isMarkdownRenderCall(node, bindings)
    ) {
      const lineNumber = lineOf(sf, node) - 1;
      if (!trusted(lineNumber)) {
        const stripped = lineText(sf, lineNumber).trim();
        violations.push(
          `Line ${lineNumber + 1}: Unsafe Bun.markdown render sink '${stripped.slice(0, 60)}'. The native renderer passes raw HTML through; annotate with "// trusted-markdown: <reason>" or sanitize the output.`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function auditFile(content: string, relPath: string): string[] {
  if (isTestFile(relPath)) return [];
  if (relPath.endsWith(".html")) return auditHtmlText(content);
  return auditScript(content, relPath);
}

async function main(): Promise<void> {
  let scannedCount = 0;
  let totalViolations = 0;
  let cdnManifest: CdnManifest | null = null;
  try {
    cdnManifest = await loadCdnManifest();
  } catch (error) {
    console.error(`check-innerhtml: ${(error as Error).message}`);
  }

  for (const file of await listSourceFiles(ROOT, [
    "ts",
    "tsx",
    "mts",
    "js",
    "mjs",
    "html",
  ])) {
    if (file.includes("/verification/manager-boot-oracle/pinned/")) continue;
    // Stryker HTML report (vendor bundle); artifact-only, not app-authored DOM.
    if (file.includes("reports/mutation/")) continue;
    scannedCount++;
    const fullPath = path.join(ROOT, file);
    const content = await Bun.file(fullPath).text();
    const violations = auditFile(content, file);

    if (file.endsWith(".html") && !isTestFile(file)) {
      if (cdnManifest === null) {
        if (EXTERNAL_ASSET_TAG_RE.test(content)) {
          violations.push(
            "Line 1: external asset tag present but pinned/cdn-manifest.json is missing",
          );
        }
      } else {
        for (const issue of findSriIssues(content, cdnManifest)) {
          violations.push(
            `Line ${issue.line}: ${issue.message} (${issue.url})`,
          );
        }
      }
    }

    if (violations.length > 0) {
      console.log(`FAIL: ${file}`);
      for (const err of violations) {
        console.log(`  - ${err}`);
      }
      totalViolations += violations.length;
    } else if (isVerbose) {
      console.log(`PASS: ${file}`);
    }
  }

  if (totalViolations === 0) {
    console.log(
      `PASS: ${scannedCount} files scanned across ${ROOT}. Zero unsafe innerHTML assignments.`,
    );
    process.exit(0);
  } else {
    console.error(
      `FAILED: ${totalViolations} unsafe innerHTML violation(s) found across codebase.`,
    );
    process.exit(1);
  }
}

await main();
