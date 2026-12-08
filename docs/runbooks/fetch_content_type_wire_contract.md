# Fetch `Content-Type` Wire Contract & R2 SigV4 Hardening

> **Rules of thumb:** For any `fetch` whose body is not a `Blob` with an explicit `type`, set `Content-Type` yourself. For `FormData`, never set `Content-Type`. For R2 `PUT`, buffer to `Uint8Array` + explicit string-equal `content-type` header and assert `signed === sent`. Never call `response.blob()` on untyped binary responses; use `preserveResponseBlob()`.

## Provenance & Reproducibility

- **Last verified:** `2026-12-07` · Bun `1.4.5` (`a7733435c`) · Node `v26.14.0` (`undici`) · `darwin/arm64`
- **Wire capture method:** Raw TCP socket listener via `Bun.listen` (`socket.binaryType: "uint8array"`) in `bin/probe-fetch-content-type.ts`, parsing the exact HTTP/1.1 bytes leaving the client (no `Bun.serve` header normalization).
- **Hub links:**
  - Probe CLI: `bin/probe-fetch-content-type.ts`
  - Snapshot: `docs/artifacts/fetch-content-type.snapshot.json`
  - Regression suite: `tests/fetch_content_type.test.ts`
  - Defensive helpers & SigV4 guards: `lib/http/typed_body.ts`
  - Static RequestInit gate: `bin/check-fetch-init.ts` (+ `tests/check_fetch_init_meta.test.ts`)
  - R2 S3 metadata uploader: `lib/r2_s3_client.ts`
  - Fixed `.blob()` call sites: `lib/blob_ingest.ts`, `scripts/net/record_proxy.ts`

```sh
# Regenerate snapshot + update tables in this runbook (one command)
bun run probe:regen

# Run wire contract + static gate + R2 SigV4 tests
bun bin/check-fetch-init.ts
bun test tests/fetch_content_type.test.ts \
  tests/check_fetch_init_meta.test.ts tests/r2_s3_client.test.ts tests/blob_ingest.test.ts
```

---

## Observed Behavior (Measured `2026-12-07`)

<!-- PROBE-SNAPSHOT-START -->

### 1. Request Wire Matrix (Bun `1.4.5`, Raw TCP Socket)

| Case                                                    | Wire `Content-Type`                | Framing      |
| ------------------------------------------------------- | ---------------------------------- | ------------ |
| `string`                                                | _(none)_                           | `CL=5`       |
| `Uint8Array`                                            | _(none)_                           | `CL=3`       |
| `Uint8Array.subarray(1,3)`                              | _(none)_                           | `CL=2`       |
| `ArrayBuffer`                                           | _(none)_                           | `CL=3`       |
| `DataView`                                              | _(none)_                           | `CL=2`       |
| `Uint16Array`                                           | _(none)_                           | `CL=4`       |
| `Buffer.from`                                           | _(none)_                           | `CL=5`       |
| `Blob(omitted type)`                                    | _(none)_                           | `CL=2`       |
| `Blob(type: "")`                                        | _(none)_                           | `CL=2`       |
| `Blob(type: null)`                                      | _(none)_                           | `CL=2`       |
| `Blob(application/json)`                                | `application/json;charset=utf-8`   | `CL=2`       |
| `Blob(application/json;charset=utf-8)`                  | `application/json;charset=utf-8`   | `CL=2`       |
| `Blob(application/json;charset=UTF-8)`                  | `application/json;charset=utf-8`   | `CL=2`       |
| `Blob(Text/Plain)`                                      | `text/plain`                       | `CL=2`       |
| `Blob(image/svg+xml)`                                   | `image/svg+xml`                    | `CL=6`       |
| `Bun.Archive.blob()`                                    | _(none)_                           | `CL=10240`   |
| `Response(untyped).blob()`                              | `text/plain;charset=utf-8`         | `CL=2`       |
| `Response(untyped).arrayBuffer() -> Blob`               | _(none)_                           | `CL=2`       |
| `Response(Blob octet-stream).blob()`                    | `application/octet-stream`         | `CL=2`       |
| `Response(bytes, octet-stream hdr).blob()`              | `application/octet-stream`         | `CL=2`       |
| `Response(bytes).text() re-encoded string`              | _(none)_                           | `CL=2`       |
| `Response(bytes).bytes() -> Uint8Array`                 | _(none)_                           | `CL=2`       |
| `Response(json).blob()`                                 | `application/json;charset=utf-8`   | `CL=11`      |
| `Bun.file(sample.json)`                                 | `application/json;charset=utf-8`   | `CL=12`      |
| `Bun.file(16KB .json)`                                  | `application/json;charset=utf-8`   | `CL=16384`   |
| `Bun.file(32KB .json)`                                  | `application/json;charset=utf-8`   | `CL=32768`   |
| `Bun.file(33KB .json)`                                  | `application/json;charset=utf-8`   | `CL=33792`   |
| `Bun.file(1MB .json)`                                   | `application/json;charset=utf-8`   | `CL=1048576` |
| `fetch(new Request(string))`                            | _(none)_                           | `CL=5`       |
| `fetch(new Request(Blob json))`                         | `application/json;charset=utf-8`   | `CL=2`       |
| `Bun.file(icon.svg)`                                    | `image/svg+xml`                    | `CL=6`       |
| `Bun.file(sample.json).stream()`                        | _(none)_                           | `TE=chunked` |
| `ReadableStream(bytes)`                                 | _(none)_                           | `TE=chunked` |
| `ReadableStream(bytes) + explicit Content-Type`         | `application/json`                 | `TE=chunked` |
| `ReadableStream(bytes) + Content-Type + Content-Length` | `application/json`                 | `CL=2`       |
| `Response(bytes, octet-stream hdr).body piped`          | _(none)_                           | `CL=2`       |
| `AsyncIterable(bytes)`                                  | _(none)_                           | `TE=chunked` |
| `URLSearchParams`                                       | `...urlencoded;charset=UTF-8`      | `CL=3`       |
| `URLSearchParams + explicit Content-Type`               | `text/plain`                       | `CL=3`       |
| `FormData`                                              | `multipart; boundary=WebKit<rand>` | `CL=<set>`   |
| `FormData(Blob application/json part)`                  | `multipart; boundary=WebKit<rand>` | `CL=<set>`   |
| `FormData + manual Content-Type (broken)`               | `multipart/form-data`              | `CL=165`     |
| `Blob(json) + explicit plain-object Content-Type`       | `application/vnd.custom+json`      | `CL=2`       |
| `Blob(json) + Headers.set Content-Type`                 | `application/json`                 | `CL=2`       |
| `Blob(json) + tuple-array Content-Type`                 | `application/json`                 | `CL=2`       |
| `string + Content-Type: "" (plain object)`              | `""`                               | `CL=5`       |
| `string + Content-Type: "" (Headers.set)`               | `""`                               | `CL=5`       |
| `string + Content-Type: "" (tuple array)`               | `""`                               | `CL=5`       |
| `string + Content-Type: undefined (plain object)`       | `undefined`                        | `CL=5`       |
| `string + Content-Type: null (plain object)`            | `null`                             | `CL=5`       |
| `Uint8Array + CONTENT-TYPE uppercase header`            | `application/json`                 | `CL=2`       |
| `Uint8Array + explicit mixed-case value (UTF-8)`        | `Text/Plain; Charset=UTF-8`        | `CL=2`       |
| `Uint8Array PUT + Cache-Control`                        | `application/json`                 | `CL=2`       |

### 2. Response Constructor Matrix (Bun `1.4.5`)

| Constructor                           | `headers.get("content-type")`      |
| ------------------------------------- | ---------------------------------- |
| `new Response("x")`                   | _(none)_                           |
| `new Response(Uint8Array)`            | _(none)_                           |
| `new Response(ArrayBuffer)`           | _(none)_                           |
| `new Response(Buffer)`                | _(none)_                           |
| `new Response(Blob untyped)`          | _(none)_                           |
| `new Response(Blob json)`             | `application/json;charset=utf-8`   |
| `new Response(Blob svg)`              | `image/svg+xml`                    |
| `new Response(Archive.blob())`        | _(none)_                           |
| `new Response(URLSearchParams)`       | `...urlencoded;charset=UTF-8`      |
| `new Response(FormData)`              | `multipart; boundary=WebKit<rand>` |
| `new Response(ReadableStream)`        | _(none)_                           |
| `new Response(Bun.file(sample.json))` | `application/json;charset=utf-8`   |
| `new Response(Bun.file(icon.svg))`    | `image/svg+xml`                    |

<!-- PROBE-SNAPSHOT-END -->

### Key Empirical Traps

- **Bun is the outlier on both `string` and `Blob`:** Bun omits `Content-Type` for `string` bodies (unlike browsers and Node `undici`'s `text/plain;charset=UTF-8`), and Bun adds `;charset=utf-8` to `Blob("application/json")` while Node `undici` sends bare `application/json` (browsers vary). Treat Bun's omission and charset addition as signing hazards to defend against, never as baseline behavior.
- **Intra-Bun charset casing mismatch:** `Blob("application/json")` and `Blob("application/json;charset=UTF-8")` both normalize to lowercase `;charset=utf-8`, whereas `URLSearchParams` emits uppercase `;charset=UTF-8`. Explicit `headers["Content-Type"]` values (e.g. `Text/Plain; Charset=UTF-8`) **are preserved verbatim** on the wire, while header names normalize to `Content-Type`.
- **`Content-Type: ""`, `undefined`, and `null` are NOT equivalent to omitting:**
  - `Content-Type: ""` sends an empty `Content-Type:` wire header across plain objects, `Headers.set`, and tuple arrays.
  - Plain-object `{ "Content-Type": undefined }` sends literal `Content-Type: undefined`, and `{ "Content-Type": null }` sends literal `Content-Type: null`.
  - `assertNoEmptyContentType()` (called inside `assertSignedHeadersMatchSent()`) rejects empty `Content-Type` before signing/sending.
- **The `Response(Uint8Array).blob()` trap (egress / R2 round-trip):**
  - `new Response(new Uint8Array([1, 2]))` carries no `Content-Type` header, yet calling `.blob()` on it in Bun `1.4.5` fabricates `text/plain;charset=utf-8` on the wire!
  - The trap does **not** reproduce via `await res.arrayBuffer()` → `new Blob([buf])` (wire `Content-Type` stays omitted), and an explicit `Response` `content-type` header (`application/octet-stream`) or typed `Blob` survives `.blob()`.
  - `lib/blob_ingest.ts` (`toBlob`) and `scripts/net/record_proxy.ts` were migrated to `preserveResponseBlob()` to eliminate this fabrication bug.
- **`FormData` boundary prefixes & part-level rewriting:**
  - Boundary prefixes are runtime implementation details and random per request (`----WebKitFormBoundary<random>` in Bun vs `----formdata-undici-<random>` in Node). Never parse, hard-code, or reconstruct a `Content-Type` header from a boundary prefix.
  - Setting manual `Content-Type: multipart/form-data` sends that header **without** `boundary=` while the body still writes a random boundary. Use `assertFormDataUntouched()` to guard callers.
  - Bun also rewrites part-level `Blob("application/json")` headers inside multipart bodies to `application/json;charset=utf-8`.
- **Stream framing vs. R2 `PUT`:**
  - `ReadableStream`, `Bun.file().stream()`, and `AsyncIterable` drop `Content-Type` and send `Transfer-Encoding: chunked` with no `Content-Length`.
  - Explicit `Content-Type` sticks on a stream (`TE=chunked`), and explicit `Content-Length` switches Bun off chunked framing (`CL=2`, no `TE`).
  - Piping `Response(bytes, { headers }).body` drops the `Response` `Content-Type` header even when `Content-Length` carries through (`CL=2`).
  - Passing `Bun.file(path)` directly (not `.stream()`) sends both `Content-Length` and extension-derived `Content-Type` (`application/json;charset=utf-8` for `.json`).

---

## Prescribed Guardrails & Code Enforcement

1. **R2 `PUT` rule (`lib/r2_s3_client.ts`):**
   - R2 `PUT` bodies must be buffered `Uint8Array`; streams require `x-amz-content-sha256: UNSIGNED-PAYLOAD` (or `STREAMING-AWS4-HMAC-SHA256-PAYLOAD`) and default to chunked transfer encoding.
   - `putObjectWithMetadata` always buffers to `Uint8Array`, computes real SHA-256 `x-amz-content-sha256` (not `UNSIGNED-PAYLOAD`), sets explicit `content-length` + `content-type`, and calls `assertSignedHeadersMatchSent(headers, requestHeaders)` before `fetch()`.
2. **Defensive helpers (`lib/http/typed_body.ts`):**
   - `typedBody()` / `typedBodyAsync()` for request payloads.
   - `typedResponse()` for binary/text egress responses.
   - `preserveResponseBlob()` for safe `Response`/`Request` → `Blob` conversion.
   - `assertNoEmptyContentType()`, `assertFormDataUntouched()`, and `assertSignedHeadersMatchSent()`.
3. **Static source gate (`bin/check-fetch-init.ts`):**
   - Enforces explicit `Content-Type` on `BufferSource`, `Blob`, and string/`JSON.stringify` bodies; forbids `Blob` on `PUT`; forbids manual `Content-Type` on `FormData`; forbids R2 streaming bodies without `UNSIGNED-PAYLOAD`; enforces `proxy: false` on R2 fetches; forbids `fetch("s3://...")` in `r2_s3_client` modules; warns on `Connection: close` / `keepalive: false`; counts and prints dynamic-init skips (`skipped (dynamic init)`).
4. **CI wire-contract gate (`.github/workflows/ci.yml`):**
   - `verify-changed` runs `check-fetch-init.ts`, live `probe-fetch-content-type.ts`, and `tests/fetch_content_type.test.ts` on every PR (including `.bun-version` and `bun.lock` diffs) and uploads the live + committed snapshots as CI artifacts (`fetch-content-type-snapshot-<os>`).

---

## R2 Transport, Retry & Runtime Deep-Dive

### Two S3 Paths

- **Plain writes / reads (`Bun.S3Client`):** `R2S3Client.write()` delegates to `Bun.S3Client.write` when no custom `x-amz-meta-*`, `Cache-Control`, or `If-Match` CAS headers are needed.
- **Metadata / CAS `PUT` & `HEAD` (`lib/r2_s3_client.ts`):** `putObjectWithMetadata` and `headEtag` sign SigV4 directly with Web Crypto and call `fetch(..., { proxy: false })` because `Bun.S3Client` / `fetch("s3://...")` drops `If-Match` and cannot sign arbitrary `x-amz-meta-*` headers. `bin/check-fetch-init.ts` forbids `fetch("s3://...")` in modules using `r2_s3_client.ts`.

### Retry & Signature Safety

- **Empirical `ECONNRESET` `PUT` finding (`probeEconnresetPutRetry`):**
  - On a **fresh socket**, `ECONNRESET` throws immediately on attempt 1 (`freshSocketRetries: false`).
  - On a **pooled keep-alive socket**, Bun **silently auto-retries** `PUT` on a new socket (`pooledKeepAliveRetries: true`) and **replays the exact same stale `Authorization` and `x-amz-date` headers** (`replaysStaleAuthHeaders: true`).
- **Live R2 clock-skew tolerance (`bun bin/probe-fetch-content-type.ts --live-r2`):**
  - Measured directly against `sportsdesk-ops-reports` using lifecycle-scoped `chunks/` keys (cleaned up via `DELETE`):
  - `-1 min` → `200`, `-5 min` → `200`, `-14 min` → `200`, `-16 min` → `403 RequestTimeTooSkewed`.
  - R2 enforces a `±15 minute` SigV4 window; `SignatureDoesNotMatch` fails immediately if any signed header drifts on the wire.
- **Mitigation split (`lib/r2_s3_client.ts`):**
  - **Single-object R2 `PUT`/`HEAD`:** pass `keepalive: false` + `proxy: false` so requests never ride a stale pooled socket.
  - **Bulk R2 uploads:** use `createBulkR2FetchSession()` (`new Bun.FetchSession({ idleTimeout: 30, proxy: false })`) so connection pooling stays bounded and proxy-isolated.
  - **Re-sign retry handler:** `putObjectWithMetadata` catches `403` responses containing `SignatureDoesNotMatch` or `RequestTimeTooSkewed`, rebuilds a fresh SigV4 signature via `buildSignedR2Headers()`, and retries once.
  - **`Trimall` (manual SigV4 only):** `buildSignedR2Headers()` must trim leading/trailing whitespace and collapse internal whitespace runs (`Trimall`) in canonical header values; `Bun.S3Client` handles its own canonicalization.
  - `Connection: close` (and `keepalive: false` on non-R2 requests) emit static warnings in `bin/check-fetch-init.ts`.

### Proxy Auto-Application

- Bun's `fetch()` automatically reads `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` from the environment. An ambient proxy can intercept R2 SigV4 requests, alter `Host`/TLS/headers, or receive `Authorization` headers.
- Every R2 `fetch()`/`doFetch()` call in `lib/r2_s3_client.ts`, `lib/r2_canonical_manifests.ts`, `lib/r2_pipeline_kpis.ts`, and `scripts/r2_manifest_cas_promote.ts` sets **`proxy: false`**, enforced statically by `bin/check-fetch-init.ts`.
- R2-writer entrypoints (`R2S3Client.fromEnv` / `R2S3Client.fromEnvOrSecrets`) call `assertNoProxyEnvVars(env)` and fail closed if `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` are set (unless `R2_ALLOW_PROXY=1`).

### `Bun.file()` Memory & Framing

- Raw-socket probes at `16 KB`, `32 KB`, `33 KB`, and `1 MB` confirm `Bun.file()` emits identical extension-derived `Content-Type` (`application/json;charset=utf-8`) and exact `Content-Length` with no `Transfer-Encoding: chunked`.
- Over **HTTPS**, `sendfile(2)` cannot be used across TLS, so `Bun.file()` bodies are always buffered into user-space memory before TLS encryption.

### `Response.bytes()`

- Calling `response.bytes()` on an untyped `Response(new Uint8Array([1, 2]))` returns a raw `Uint8Array` without fabricating `text/plain;charset=utf-8` (unlike `response.blob()`).
- `preserveResponseBlob()` in `lib/http/typed_body.ts` is built on `await source.bytes()` + explicit `content-type` preservation.

### `Request` Construction

- `fetch(new Request(url, init))` produces **identical** wire headers and framing to `fetch(url, init)` (verified in `probe-fetch-content-type.ts` for both `string` and `Blob`).
- `bin/check-fetch-init.ts` inspects inline `new Request(url, { ... })` blocks using the same `RequestInit` window rules.

### Proxy Auth Error Code

- Never treat HTTP `407 Proxy Authentication Required` or a proxy `403` (lacking `cf-ray`) as an R2 credential failure: `classifyR2HttpError()` classifies `403` without `cf-ray` as `egress-policy` (distinct from `r2-auth` S3 XML errors), and `401`/`403`/`407` must fail fast without retry.

---

## Tracked Follow-Ups

| Item                        | Scope                                         | Owner      | Target       |
| --------------------------- | --------------------------------------------- | ---------- | ------------ |
| `workerd`/Miniflare parity  | Port probe to `vitest-pool-workers`           | Desk Infra | `2026-12-14` |
| `brands/*` `Cache-Control`  | Re-`PUT` 7 keys in `bigscreen-cockpit-assets` | Desk Ops   | `2026-12-10` |
| Linux CI snapshot parity    | Diff CI artifact vs `darwin/arm64` baseline   | Desk Infra | `2026-12-10` |
| `capture-requests.md` drift | Re-point `f402_probe.ts:373-378` → `376-381`  | Desk Docs  | `2026-12-10` |
