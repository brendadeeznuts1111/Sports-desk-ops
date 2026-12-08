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
 * Also counts and surfaces dynamic `fetch()` init call sites (`fetch(url, initVar)`,
 * `fetch(url, makeInit())`, `fetch(url, cond ? a : b)`, `{ ...spread }`) so blind spots are
 * visible rather than silent.
 *
 * Allowlist:
 * - Test files (*.test.ts, *.test.js, test/**, tests/**) are exempt.
 * - Proxy documentation and fixtures (bun-fetch-proxy) are exempt for example strings.
 * - bin/probe-fetch-content-type.ts is exempt (deliberately probes raw broken/untyped wire cases).
 */

import path from "node:path";
import { parseArgs } from "node:util";
import { listSourceFiles } from "../lib/source_files.ts";

const { values, positionals } = parseArgs({
  options: { verbose: { type: "boolean", default: false } },
  allowPositionals: true,
});
const ROOT = path.resolve(positionals[0] ?? path.join(import.meta.dir, ".."));
const isVerbose = values.verbose;

const FETCH_CALL_RE = /\bfetch\s*\(/g;
const METHOD_LOWERCASE_RE =
  /\bmethod\s*:\s*["'](delete|get|head|options|post|put|patch)["']/;
const URL_CREDENTIALS_RE = /https?:\/\/[^"'\s/:]+:[^"'\s/@]+@[^"'\s/]+/;
const OBJECT_BODY_PROPERTY_RE =
  /(?<!let\s)(?<!const\s)(?<!var\s)(?<!interface\s)(?<!type\s)\bbody\s*:\s*\{[^}]*\}/;
// A `--body` flag declared in a util.parseArgs options table, not a RequestInit body.
const PARSE_ARGS_OPTION_RE =
  /\bbody\s*:\s*\{\s*type\s*:\s*["'](?:string|boolean)["']/;
const BUFFER_BODY_RE =
  /\bbody\s*:\s*(?:new\s+(?:Uint8Array|Uint8ClampedArray|Int8Array|Uint16Array|Int16Array|Uint32Array|Int32Array|Float32Array|Float64Array|BigInt64Array|BigUint64Array|ArrayBuffer|DataView)|Buffer\.(?:from|alloc))/;
const BLOB_BODY_RE = /\bbody\s*:\s*new\s+Blob\s*\(/;
const FORMDATA_BODY_RE = /\bbody\s*:\s*(?:new\s+FormData\s*\(|formData\b|fd\b)/;
const STRING_BODY_RE = /(?<!\.)\bbody\s*:\s*(?:JSON\.stringify\s*\(|["'`])/;
const STREAM_BODY_RE =
  /(?<!\.)\bbody\s*:\s*(?:new\s+ReadableStream\b|[^\n,}]+\.stream\s*\(|[^\n,}]+\.body\b)/;
const R2_ENDPOINT_RE =
  /r2\.cloudflarestorage\.com|\$\{endpoint\.origin\}|\br2endpoint\b|\br2url\b|\br2_endpoint\b/;
const R2_FETCH_CALL_RE = /\b(?:fetch|doFetch)\s*\(/;
const S3_URL_FETCH_RE = /\bfetch\s*\(\s*["'`]s3:\/\//;
const CONNECTION_CLOSE_OR_KEEPALIVE_RE =
  /["']?connection["']?\s*:\s*["']close["']|\bkeepalive\s*:\s*false\b/i;
const DYNAMIC_FETCH_INIT_RE = /\bfetch\s*\(\s*[^,)]+,\s*(?![{\s])/;
const SPREAD_INIT_RE = /\bfetch\s*\(\s*[^,)]+,\s*\{\s*\.\.\./;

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

/**
 * Extract the lowercased non-comment lines belonging to the enclosing RequestInit object around
 * `idx`, stopping at prior statement boundaries (`});` or `fetch(`/`new Request(`) so adjacent
 * requests never bleed headers into each other.
 */
function extractRequestInitWindow(
  lines: readonly string[],
  idx: number,
): string {
  let start = idx;
  for (let i = idx - 1; i >= Math.max(0, idx - 10); i--) {
    const trimmed = lines[i]!.trim();
    if (/^\}\s*\)\s*;?$/.test(trimmed)) break;
    start = i;
    if (/\bfetch\s*\(|\bnew\s+Request\s*\(/.test(trimmed)) break;
  }
  let end = idx + 1;
  for (let i = idx + 1; i < Math.min(lines.length, idx + 6); i++) {
    const trimmed = lines[i]!.trim();
    end = i + 1;
    if (/^\}\s*\)\s*;?$/.test(trimmed)) break;
  }
  return lines
    .slice(start, end)
    .filter(
      (candidate) =>
        !candidate.trim().startsWith("//") && !candidate.trim().startsWith("*"),
    )
    .join("\n")
    .toLowerCase();
}

function auditContent(content: string, relPath: string): AuditResult {
  const fetchMatches = content.match(FETCH_CALL_RE) || [];
  const fetchCount = fetchMatches.length;

  if (isTestOrDoc(relPath)) {
    return { violations: [], warnings: [], fetchCount, skippedDynamicInit: 0 };
  }

  const violations: string[] = [];
  const warnings: string[] = [];
  let skippedDynamicInit = 0;
  const usesR2S3Client = content.includes("r2_s3_client");
  const lines = content.split("\n");
  // `body: {...}` is only a request body where requests are built; elsewhere it is any object
  // key, e.g. a `parseArgs` option spec `body: { type: "string" }`.
  const buildsRequests =
    fetchCount > 0 || /\bnew\s+Request\s*\(|\bRequestInit\b/.test(content);

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const stripped = line.trim();
    if (
      stripped.startsWith("//") ||
      stripped.startsWith("*") ||
      stripped.startsWith("/*")
    ) {
      continue;
    }

    // Track dynamic/spread fetch init blind spots explicitly so skips are never silent
    if (DYNAMIC_FETCH_INIT_RE.test(line) || SPREAD_INIT_RE.test(line)) {
      skippedDynamicInit++;
    }

    // 1. Lowercase method literal in request options
    const methodMatch = line.match(METHOD_LOWERCASE_RE);
    if (methodMatch) {
      violations.push(
        `Line ${idx + 1}: Lowercase HTTP method '${methodMatch[1]}' in request options. Use explicit uppercase.`,
      );
    }

    // 2. URL credentials in production code
    const credMatch = line.match(URL_CREDENTIALS_RE);
    if (credMatch) {
      violations.push(
        `Line ${idx + 1}: URL-embedded credentials found ('${credMatch[0]}'). Use explicit Authorization headers.`,
      );
    }

    // 3. BufferSource without Content-Type
    if (BUFFER_BODY_RE.test(line)) {
      const start = Math.max(0, idx - 4);
      const end = Math.min(lines.length, idx + 4);
      const block = lines
        .slice(start, end)
        .filter(
          (candidate) =>
            !candidate.trim().startsWith("//") &&
            !candidate.trim().startsWith("*"),
        )
        .join("\n")
        .toLowerCase();
      if (!block.includes("content-type")) {
        violations.push(
          `Line ${idx + 1}: BufferSource body without explicit Content-Type in request init.`,
        );
      }
    }

    // 4. Plain object body in fetch init
    if (
      buildsRequests &&
      OBJECT_BODY_PROPERTY_RE.test(line) &&
      !PARSE_ARGS_OPTION_RE.test(line)
    ) {
      // `body:` is a request body only when it sits in a RequestInit: a sibling `method`/
      // `headers`, a `RequestInit` annotation, or the `fetch(`/`new Request(` call itself. A
      // result object such as `{ status: 502, body: {...} }` in a file that also makes requests
      // is not one, and flagging it turns a handler return type into a false positive
      // (services/sportsdesk_webview_server.ts: xmlOddsSoaHttpResult).
      const context = lines
        .slice(Math.max(0, idx - 6), idx + 1)
        .filter(
          (candidate) =>
            !candidate.trim().startsWith("//") &&
            !candidate.trim().startsWith("*"),
        )
        .join("\n")
        .toLowerCase();
      const inRequestInit =
        /\bmethod\s*:|\bheaders\s*:|\brequestinit\b|\bfetch\s*\(|\bnew\s+request\s*\(/.test(
          context,
        );
      if (
        inRequestInit &&
        !stripped.endsWith(";") &&
        !line.toLowerCase().includes("json.stringify") &&
        !line.includes("type ") &&
        !line.includes("let ")
      ) {
        violations.push(
          `Line ${idx + 1}: Plain object literal passed to body (WebIDL coerces to [object Object]).`,
        );
      }
    }

    // 5. Blob body on PUT (breaks SigV4 via Bun charset normalization) or without Content-Type
    if (buildsRequests && BLOB_BODY_RE.test(line)) {
      const block = extractRequestInitWindow(lines, idx);
      if (/\bmethod\s*:\s*["']put["']/.test(block)) {
        violations.push(
          `Line ${idx + 1}: Blob passed directly to PUT body (pre-read to Uint8Array with explicit Content-Type).`,
        );
      } else if (!block.includes("content-type")) {
        violations.push(
          `Line ${idx + 1}: Blob body without explicit Content-Type in request init.`,
        );
      }
    }

    // 6. FormData request with manual Content-Type header (drops multipart boundary)
    if (buildsRequests && FORMDATA_BODY_RE.test(line)) {
      const initBlock = extractRequestInitWindow(lines, idx);
      const declBlock = lines
        .slice(Math.max(0, idx - 10), idx + 1)
        .filter(
          (candidate) =>
            !candidate.trim().startsWith("//") &&
            !candidate.trim().startsWith("*"),
        )
        .join("\n")
        .toLowerCase();
      const usesFormData =
        /new\s+formdata\s*\(/.test(declBlock) ||
        /\bbody\s*:\s*formdata\b/.test(line.toLowerCase());
      if (usesFormData && initBlock.includes("content-type")) {
        violations.push(
          `Line ${idx + 1}: Manual Content-Type header on FormData request (omit it so runtime sets boundary).`,
        );
      }
    }

    // 7. String / JSON.stringify body in RequestInit without Content-Type (Bun omits Content-Type for strings)
    if (
      buildsRequests &&
      STRING_BODY_RE.test(line) &&
      !/\?[^:]*\bbody\s*:/.test(line)
    ) {
      const context = extractRequestInitWindow(lines, idx);
      const inRequestInit =
        /\bmethod\s*:|\bheaders\s*:|\brequestinit\b|\bfetch\s*\(|\bnew\s+request\s*\(/.test(
          context,
        );
      // Skip if headers are supplied via a non-literal identifier (e.g. `headers: reqHeaders` or shorthand `headers,`)
      const hasExternalHeaders =
        /\bheaders\s*:\s*(?!\{|\[)[a-z_$]/.test(context) ||
        /(?:^|[{,\s])headers\s*(?:,|})/.test(context);
      if (
        inRequestInit &&
        !hasExternalHeaders &&
        !context.includes("content-type") &&
        !context.includes("contenttype")
      ) {
        violations.push(
          `Line ${idx + 1}: String/JSON body without explicit Content-Type (Bun omits Content-Type for string bodies).`,
        );
      }
    }

    // 8. Stream body on an R2 endpoint without UNSIGNED-PAYLOAD (streams default to chunked TE)
    if (buildsRequests && STREAM_BODY_RE.test(line)) {
      const context = extractRequestInitWindow(lines, idx);
      if (
        R2_ENDPOINT_RE.test(context) &&
        !context.includes("unsigned-payload")
      ) {
        violations.push(
          `Line ${idx + 1}: Streaming body on R2 request without UNSIGNED-PAYLOAD (buffer to Uint8Array or sign STREAMING/UNSIGNED-PAYLOAD).`,
        );
      }
    }

    // 9. Enforce `proxy: false` on explicit R2 fetch/doFetch calls
    if (buildsRequests && R2_FETCH_CALL_RE.test(line)) {
      const callBlock = lines
        .slice(idx, Math.min(lines.length, idx + 8))
        .filter(
          (candidate) =>
            !candidate.trim().startsWith("//") &&
            !candidate.trim().startsWith("*"),
        )
        .join("\n")
        .toLowerCase();
      if (
        R2_ENDPOINT_RE.test(callBlock) &&
        callBlock.includes("{") &&
        !/\bproxy\s*:\s*false\b/.test(callBlock)
      ) {
        violations.push(
          `Line ${idx + 1}: R2 fetch/doFetch call missing \`proxy: false\` (ambient HTTP_PROXY/HTTPS_PROXY can hijack or fail SigV4).`,
        );
      }
    }

    // 10. Forbid s3:// fetch in modules that use r2_s3_client.ts
    if (usesR2S3Client && S3_URL_FETCH_RE.test(line)) {
      violations.push(
        `Line ${idx + 1}: fetch("s3:" + "//...") is forbidden in modules using r2_s3_client.ts (use R2S3Client methods instead).`,
      );
    }

    // 11. Warn on Connection close (always) or keepalive false on non-R2 requests
    if (buildsRequests && CONNECTION_CLOSE_OR_KEEPALIVE_RE.test(line)) {
      const context = extractRequestInitWindow(lines, idx);
      const isR2KeepaliveFalse =
        /\bkeepalive\s*:\s*false\b/.test(line) &&
        !/connection/i.test(line) &&
        R2_ENDPOINT_RE.test(context);
      if (!isR2KeepaliveFalse) {
        warnings.push(
          `Line ${idx + 1}: Connection close / keepalive false is not a reliable keep-alive or ECONNRESET mitigation in Bun.`,
        );
      }
    }

    // 12. S3-write-API guards: forbid weak ETags in If-Match/If-None-Match and virtualHostedStyle: true
    if (
      /["']?if-(?:none-)?match["']?\s*:\s*["']W\//i.test(line) ||
      /\bif(?:None)?Match\s*:\s*["']W\//i.test(line)
    ) {
      violations.push(
        `Line ${idx + 1}: Weak ETag (W/"...") forbidden in If-Match/If-None-Match on R2 CAS writes.`,
      );
    }
    if (/\bvirtualHostedStyle\s*:\s*true\b/.test(line)) {
      violations.push(
        `Line ${idx + 1}: virtualHostedStyle` +
          ": true makes Bun.S3Client ignore bucket when endpoint is set; use false.",
      );
    }
  }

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

await main();
