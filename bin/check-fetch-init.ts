#!/usr/bin/env bun
/**
 * Repository RequestInit source gate, executed by Bun.
 * Enforces RequestInit & fetch invariants across source files:
 * 1. No lowercase HTTP method literals in fetch/Request options (method: "post", etc.)
 * 2. No BufferSource bodies without an explicit Content-Type in request init
 * 3. No plain-object literals passed directly to body (WebIDL coerces to [object Object])
 * 4. No URL-embedded credentials (http(s)://user:pass@host) in production code/config
 * 5. No `new Blob(...)` passed directly as a PUT body or without explicit Content-Type
 * 6. No manual `Content-Type` header on `FormData` requests (drops auto multipart boundary)
 * 7. No string-literal / `JSON.stringify(...)` body in a RequestInit without explicit Content-Type
 * 8. No streaming body (`ReadableStream` / `.stream()` / `.body`) to an R2 endpoint without `UNSIGNED-PAYLOAD`
 * 9. Enforce `proxy: false` on R2 `fetch()`/`doFetch()` calls (prevents ambient proxy auto-application)
 * 10. Forbid `fetch("s3://...")` in modules using `r2_s3_client.ts`
 * 11. Warn on `Connection: close` (and `keepalive: false` outside R2 endpoints) in RequestInit
 * 12. Forbid weak ETags (`W/"..."`) in `If-Match`/`If-None-Match` and `virtualHostedStyle: true` on `Bun.S3Client`
 *
 * Call sites and object-literal properties are read from the TypeScript AST. A comment, a string
 * literal, or a local helper named `fetch` is not a request. Dynamic and spread inits stay
 * visible as skipped blind spots; their own literal properties are still inspected.
 *
 * Allowlist:
 * - Test files (*.test.ts, *.test.js, test/**, tests/**) are exempt.
 * - Proxy documentation and fixtures (bun-fetch-proxy) are exempt for example strings.
 * - bin/probe-fetch-content-type.ts is exempt (deliberately probes raw broken/untyped wire cases).
 */

import path from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";
import { listSourceFiles } from "../lib/source_files.ts";

const { values, positionals } = parseArgs({
  options: { verbose: { type: "boolean", default: false } },
  allowPositionals: true,
});
const ROOT = path.resolve(positionals[0] ?? path.join(import.meta.dir, ".."));
const isVerbose = values.verbose;

const LOWERCASE_METHODS = new Set([
  "delete",
  "get",
  "head",
  "options",
  "post",
  "put",
  "patch",
]);
const BUFFER_CTORS = new Set([
  "Uint8Array",
  "Uint8ClampedArray",
  "Int8Array",
  "Uint16Array",
  "Int16Array",
  "Uint32Array",
  "Int32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "ArrayBuffer",
  "DataView",
]);
const URL_CREDENTIALS_RE = /https?:\/\/[^"'\s/:]+:[^"'\s/@]+@[^"'\s/]+/;
const R2_ENDPOINT_RE =
  /r2\.cloudflarestorage\.com|\$\{endpoint\.origin\}|\br2endpoint\b|\br2url\b|\br2_endpoint\b/;
const REQUEST_SHAPE = new Set(["method", "headers", "keepalive", "proxy"]);

function isTestOrDoc(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  return (
    norm.endsWith(".test.ts") ||
    norm.endsWith(".test.js") ||
    norm.includes("/tests/") ||
    norm.includes("/test/") ||
    norm.includes("/fixtures/") ||
    norm.includes("bun-fetch-proxy") ||
    norm.includes("/docs/") ||
    norm === "bin/probe-fetch-content-type.ts" ||
    norm.endsWith("/bin/probe-fetch-content-type.ts")
  );
}

interface AuditResult {
  readonly violations: string[];
  readonly warnings: string[];
  readonly fetchCount: number;
  readonly skippedDynamicInit: number;
}

function scriptKind(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (
    filePath.endsWith(".ts") ||
    filePath.endsWith(".mts") ||
    filePath.endsWith(".cts")
  ) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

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

function propName(name: ts.PropertyName): string | null {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  if (
    ts.isComputedPropertyName(name) &&
    ts.isStringLiteralLike(name.expression)
  ) {
    return name.expression.text;
  }
  return null;
}

function calleeName(expr: ts.Expression): string | null {
  const inner = unwrap(expr);
  if (ts.isIdentifier(inner)) return inner.text;
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text;
  if (
    ts.isElementAccessExpression(inner) &&
    ts.isStringLiteralLike(inner.argumentExpression)
  ) {
    return inner.argumentExpression.text;
  }
  return null;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isContentTypeName(name: string): boolean {
  return name.toLowerCase().replaceAll("-", "") === "contenttype";
}

function isFetchCall(expr: ts.Expression): boolean {
  return calleeName(expr) === "fetch";
}

function isFetchOrDoFetch(expr: ts.Expression): boolean {
  const name = calleeName(expr);
  return name === "fetch" || name === "doFetch";
}

function isRequestConstructor(expr: ts.Expression): boolean {
  return calleeName(expr) === "Request";
}

function objectLiteral(expr: ts.Expression): ts.ObjectLiteralExpression | null {
  const inner = unwrap(expr);
  return ts.isObjectLiteralExpression(inner) ? inner : null;
}

function propertyInit(
  obj: ts.ObjectLiteralExpression,
  name: string,
): ts.Expression | null {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    if (propName(prop.name) === name) return prop.initializer;
  }
  return null;
}

function identName(expr: ts.Expression): string | null {
  const inner = unwrap(expr);
  return ts.isIdentifier(inner) ? inner.text : null;
}

function isJsonStringify(expr: ts.Expression): boolean {
  const inner = unwrap(expr);
  return (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    inner.expression.name.text === "stringify" &&
    identName(inner.expression.expression) === "JSON"
  );
}

function isStringLikeBody(expr: ts.Expression): boolean {
  const inner = unwrap(expr);
  return (
    ts.isStringLiteralLike(inner) ||
    ts.isTemplateExpression(inner) ||
    isJsonStringify(expr)
  );
}

function isBufferBody(expr: ts.Expression): boolean {
  const inner = unwrap(expr);
  if (ts.isNewExpression(inner)) {
    const name = identName(inner.expression);
    return name !== null && BUFFER_CTORS.has(name);
  }
  if (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression)
  ) {
    const name = inner.expression.name.text;
    return (
      (name === "from" || name === "alloc") &&
      identName(inner.expression.expression) === "Buffer"
    );
  }
  return false;
}

function isBlobBody(expr: ts.Expression): boolean {
  const inner = unwrap(expr);
  return ts.isNewExpression(inner) && calleeName(inner.expression) === "Blob";
}

function isStreamBody(expr: ts.Expression): boolean {
  const inner = unwrap(expr);
  if (
    ts.isNewExpression(inner) &&
    calleeName(inner.expression) === "ReadableStream"
  ) {
    return true;
  }
  if (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    inner.expression.name.text === "stream"
  ) {
    return true;
  }
  return ts.isPropertyAccessExpression(inner) && inner.name.text === "body";
}

function isFormDataConstruction(expr: ts.Expression): boolean {
  const inner = unwrap(expr);
  return (
    ts.isNewExpression(inner) && calleeName(inner.expression) === "FormData"
  );
}

function formDataNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      isFormDataConstruction(node.initializer)
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

function isFormDataBody(
  expr: ts.Expression,
  formData: ReadonlySet<string>,
): boolean {
  if (isFormDataConstruction(expr)) return true;
  const inner = unwrap(expr);
  if (!ts.isIdentifier(inner)) return false;
  return inner.text === "formData" || formData.has(inner.text);
}

function objectHasContentType(obj: ts.ObjectLiteralExpression): boolean {
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) continue;
    if (ts.isPropertyAssignment(prop)) {
      const name = propName(prop.name);
      if (name !== null && isContentTypeName(name)) return true;
    }
  }
  return false;
}

interface HeaderFacts {
  readonly external: boolean;
  readonly hasContentType: boolean;
}

function headerFacts(obj: ts.ObjectLiteralExpression): HeaderFacts {
  let external = false;
  let hasContentType = objectHasContentType(obj);
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) continue;
    if (
      ts.isShorthandPropertyAssignment(prop) &&
      prop.name.text === "headers"
    ) {
      external = true;
      continue;
    }
    if (!ts.isPropertyAssignment(prop) || propName(prop.name) !== "headers") {
      continue;
    }
    const init = unwrap(prop.initializer);
    if (ts.isObjectLiteralExpression(init)) {
      if (objectHasContentType(init)) hasContentType = true;
      continue;
    }
    if (ts.isNewExpression(init) && calleeName(init.expression) === "Headers") {
      const arg = init.arguments?.[0];
      const literal = arg === undefined ? null : objectLiteral(arg);
      if (literal !== null && objectHasContentType(literal)) {
        hasContentType = true;
      } else {
        external = true;
      }
      continue;
    }
    external = true;
  }
  return { external, hasContentType };
}

function hasUnsignedPayload(obj: ts.ObjectLiteralExpression): boolean {
  const seen = (value: string): boolean =>
    value.toLowerCase().includes("unsigned-payload");
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = propName(prop.name);
    if (name !== null && seen(name)) return true;
    const init = unwrap(prop.initializer);
    if (ts.isStringLiteralLike(init) && seen(init.text)) return true;
    if (ts.isObjectLiteralExpression(init) && hasUnsignedPayload(init)) {
      return true;
    }
    if (
      ts.isNewExpression(init) &&
      calleeName(init.expression) === "Headers" &&
      init.arguments?.[0] !== undefined
    ) {
      const literal = objectLiteral(init.arguments[0]);
      if (literal !== null && hasUnsignedPayload(literal)) return true;
    }
  }
  return false;
}

function methodLiteral(obj: ts.ObjectLiteralExpression): string | null {
  const init = propertyInit(obj, "method");
  if (init === null) return null;
  const inner = unwrap(init);
  return ts.isStringLiteralLike(inner) ? inner.text : null;
}

function hasProxyFalse(obj: ts.ObjectLiteralExpression): boolean {
  const init = propertyInit(obj, "proxy");
  if (init === null) return false;
  return unwrap(init).kind === ts.SyntaxKind.FalseKeyword;
}

function isR2Text(text: string): boolean {
  return R2_ENDPOINT_RE.test(text.toLowerCase());
}

function fileBuildsRequests(sf: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && isFetchCall(node.expression)) found = true;
    if (ts.isNewExpression(node) && isRequestConstructor(node.expression)) {
      found = true;
    }
    if (ts.isIdentifier(node) && node.text === "RequestInit") found = true;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function usesR2S3Client(sf: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.includes("r2_s3_client")
    ) {
      found = true;
    }
    if (ts.isStringLiteralLike(node) && node.text.includes("r2_s3_client")) {
      found = true;
    }
    if (ts.isIdentifier(node) && node.text.includes("r2_s3_client"))
      found = true;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function isDirectInit(node: ts.ObjectLiteralExpression): boolean {
  let current: ts.Node = node;
  while (
    ts.isAsExpression(current.parent) ||
    ts.isSatisfiesExpression(current.parent) ||
    ts.isParenthesizedExpression(current.parent) ||
    ts.isNonNullExpression(current.parent)
  ) {
    current = current.parent;
  }
  const parent = current.parent;
  if (ts.isNewExpression(parent) && isRequestConstructor(parent.expression)) {
    return parent.arguments?.[1] === current;
  }
  if (ts.isCallExpression(parent) && isFetchOrDoFetch(parent.expression)) {
    return parent.arguments[1] === current;
  }
  return false;
}

function isRequestInitObject(node: ts.ObjectLiteralExpression): boolean {
  if (isDirectInit(node)) return true;
  for (const prop of node.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = propName(prop.name);
      if (name !== null && REQUEST_SHAPE.has(name)) return true;
    }
    if (
      ts.isShorthandPropertyAssignment(prop) &&
      REQUEST_SHAPE.has(prop.name.text)
    ) {
      return true;
    }
  }
  return false;
}

function leadingSpread(obj: ts.ObjectLiteralExpression): boolean {
  const first = obj.properties[0];
  return first !== undefined && ts.isSpreadAssignment(first);
}

function callTextIsR2(node: ts.Node, sf: ts.SourceFile): boolean {
  let current: ts.Node | undefined = node;
  while (current !== undefined) {
    if (
      (ts.isCallExpression(current) && isFetchOrDoFetch(current.expression)) ||
      (ts.isNewExpression(current) && isRequestConstructor(current.expression))
    ) {
      return isR2Text(current.getText(sf));
    }
    current = current.parent;
  }
  return isR2Text(node.getText(sf));
}

function stringParts(node: ts.Node): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (!ts.isTemplateExpression(node)) return [];
  const parts = [node.head.text];
  for (const span of node.templateSpans) parts.push(span.literal.text);
  return parts;
}

/**
 * AST audit of one source file. Test and doc paths still count `fetch()` calls and
 * report no violations, matching the historical gate.
 */
export function auditContent(content: string, relPath: string): AuditResult {
  const sf = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(relPath),
  );
  let fetchCount = 0;
  const countVisit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isFetchCall(node.expression)) fetchCount++;
    ts.forEachChild(node, countVisit);
  };
  countVisit(sf);
  if (isTestOrDoc(relPath)) {
    return { violations: [], warnings: [], fetchCount, skippedDynamicInit: 0 };
  }

  const violations: string[] = [];
  const warnings: string[] = [];
  let skippedDynamicInit = 0;
  const buildsRequests = fileBuildsRequests(sf);
  const formData = formDataNames(sf);
  const r2Client = usesR2S3Client(sf);
  const push = (node: ts.Node, message: string): void => {
    violations.push(`Line ${lineOf(sf, node)}: ${message}`);
  };
  const warn = (node: ts.Node, message: string): void => {
    warnings.push(`Line ${lineOf(sf, node)}: ${message}`);
  };

  const visit = (node: ts.Node): void => {
    for (const part of stringParts(node)) {
      const cred = URL_CREDENTIALS_RE.exec(part);
      if (cred !== null) {
        push(
          node,
          `URL-embedded credentials found ('${cred[0]}'). Use explicit Authorization headers.`,
        );
        break;
      }
    }

    if (ts.isCallExpression(node) && isFetchCall(node.expression)) {
      const init = node.arguments[1];
      if (init !== undefined) {
        const literal = objectLiteral(init);
        if (literal === null || leadingSpread(literal)) skippedDynamicInit++;
      }
      if (r2Client) {
        const url = node.arguments[0];
        const urlText = url === undefined ? "" : stringParts(url).join("");
        if (urlText.startsWith("s3://")) {
          push(
            node,
            'fetch("s3:" + "//...") is forbidden in modules using r2_s3_client.ts (use R2S3Client methods instead).',
          );
        }
      }
    }

    if (
      buildsRequests &&
      ts.isCallExpression(node) &&
      isFetchOrDoFetch(node.expression)
    ) {
      const init = node.arguments[1];
      const literal = init === undefined ? null : objectLiteral(init);
      if (
        literal !== null &&
        isR2Text(node.getText(sf)) &&
        !hasProxyFalse(literal)
      ) {
        push(
          node,
          "R2 fetch/doFetch call missing `proxy: false` (ambient HTTP_PROXY/HTTPS_PROXY can hijack or fail SigV4).",
        );
      }
    }

    if (ts.isObjectLiteralExpression(node)) {
      inspectObject(node);
    }
    ts.forEachChild(node, visit);
  };

  const inspectObject = (obj: ts.ObjectLiteralExpression): void => {
    const request = buildsRequests && isRequestInitObject(obj);
    const headers = headerFacts(obj);
    const contentTypeKnown = headers.hasContentType || headers.external;
    const method = methodLiteral(obj);

    if (method !== null && LOWERCASE_METHODS.has(method)) {
      push(
        obj,
        `Lowercase HTTP method '${method}' in request options. Use explicit uppercase.`,
      );
    }

    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = propName(prop.name);
      if (
        name === "virtualHostedStyle" &&
        unwrap(prop.initializer).kind === ts.SyntaxKind.TrueKeyword
      ) {
        push(
          prop,
          "virtualHostedStyle: true makes Bun.S3Client ignore bucket when endpoint is set; use false.",
        );
      }
      if (
        name !== null &&
        (/^if-?(?:none-)?match$/i.test(name) || /^if(?:None)?Match$/.test(name))
      ) {
        const value = unwrap(prop.initializer);
        if (ts.isStringLiteralLike(value) && value.text.startsWith("W/")) {
          push(
            prop,
            'Weak ETag (W/"...") forbidden in If-Match/If-None-Match on R2 CAS writes.',
          );
        }
      }
      if (
        buildsRequests &&
        name !== null &&
        name.toLowerCase() === "connection"
      ) {
        const value = unwrap(prop.initializer);
        if (
          ts.isStringLiteralLike(value) &&
          value.text.toLowerCase() === "close"
        ) {
          warn(
            prop,
            "Connection close / keepalive false is not a reliable keep-alive or ECONNRESET mitigation in Bun.",
          );
        }
      }
      if (
        buildsRequests &&
        name === "keepalive" &&
        unwrap(prop.initializer).kind === ts.SyntaxKind.FalseKeyword
      ) {
        if (!callTextIsR2(obj, sf)) {
          warn(
            prop,
            "Connection close / keepalive false is not a reliable keep-alive or ECONNRESET mitigation in Bun.",
          );
        }
      }
      if (name !== "body") continue;
      const body = prop.initializer;
      if (isBufferBody(body) && !contentTypeKnown) {
        push(
          prop,
          "BufferSource body without explicit Content-Type in request init.",
        );
      }
      if (!request) continue;
      if (ts.isObjectLiteralExpression(unwrap(body))) {
        push(
          prop,
          "Plain object literal passed to body (WebIDL coerces to [object Object]).",
        );
      }
      if (isBlobBody(body)) {
        if (method !== null && method.toLowerCase() === "put") {
          push(
            prop,
            "Blob passed directly to PUT body (pre-read to Uint8Array with explicit Content-Type).",
          );
        } else if (!contentTypeKnown) {
          push(
            prop,
            "Blob body without explicit Content-Type in request init.",
          );
        }
      }
      if (isFormDataBody(body, formData) && headers.hasContentType) {
        push(
          prop,
          "Manual Content-Type header on FormData request (omit it so runtime sets boundary).",
        );
      }
      if (isStringLikeBody(body) && !contentTypeKnown) {
        push(
          prop,
          "String/JSON body without explicit Content-Type (Bun omits Content-Type for string bodies).",
        );
      }
      if (
        isStreamBody(body) &&
        callTextIsR2(obj, sf) &&
        !hasUnsignedPayload(obj)
      ) {
        push(
          prop,
          "Streaming body on R2 request without UNSIGNED-PAYLOAD (buffer to Uint8Array or sign STREAMING/UNSIGNED-PAYLOAD).",
        );
      }
    }
  };

  visit(sf);
  return { violations, warnings, fetchCount, skippedDynamicInit };
}

async function main(): Promise<void> {
  let scannedCount = 0;
  let totalFetchCalls = 0;
  let totalSkippedDynamicInit = 0;
  let filesWithFetch = 0;
  let totalViolations = 0;
  let totalWarnings = 0;

  for (const file of await listSourceFiles(ROOT, [
    "ts",
    "tsx",
    "mts",
    "js",
    "mjs",
  ])) {
    scannedCount++;
    const fullPath = path.join(ROOT, file);
    const content = await Bun.file(fullPath).text();
    const { violations, warnings, fetchCount, skippedDynamicInit } =
      auditContent(content, file);

    totalFetchCalls += fetchCount;
    totalSkippedDynamicInit += skippedDynamicInit;
    if (fetchCount > 0) {
      filesWithFetch++;
      if (isVerbose) {
        console.log(
          `INFO: ${file} contains ${fetchCount} fetch() call site(s)` +
            (skippedDynamicInit > 0
              ? ` (${skippedDynamicInit} dynamic-init skipped)`
              : ""),
        );
      }
    }

    if (warnings.length > 0) {
      console.warn(`WARN: ${file}`);
      for (const warn of warnings) {
        console.warn(`  - ${warn}`);
      }
      totalWarnings += warnings.length;
    }

    if (violations.length > 0) {
      console.log(`FAIL: ${file}`);
      for (const err of violations) {
        console.log(`  - ${err}`);
      }
      totalViolations += violations.length;
    }
  }

  if (totalViolations === 0) {
    console.log(
      `PASS: ${scannedCount} files scanned across ${ROOT}. Inspected ${totalFetchCalls} fetch() call site(s) across ${filesWithFetch} files; ${totalSkippedDynamicInit} skipped (dynamic init); ${totalWarnings} warning(s). Zero RequestInit violations found.`,
    );
    process.exitCode = 0;
  } else {
    console.error(
      `FAILED: ${totalViolations} RequestInit violation(s) across codebase (${totalFetchCalls} fetch calls inspected; ${totalSkippedDynamicInit} skipped dynamic init; ${totalWarnings} warning(s)).`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
