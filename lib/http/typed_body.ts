/**
 * @file lib/http/typed_body.ts
 * @description Defensive request-body builder and SigV4 signed-vs-sent header guard.
 *
 * Bun 1.4.5 omits `Content-Type` on the wire for `string`, `BufferSource`, untyped `Blob`, and
 * `Bun.Archive.blob()`, while normalizing `Blob({ type: "application/json" })` to
 * `application/json;charset=utf-8` (diverging from Node undici's bare `application/json`).
 * Converting payloads to a buffered `Uint8Array` alongside an explicit `content-type` header
 * keeps request framing (`Content-Length`) and SigV4 signatures identical across runtimes.
 */

export type TypedBodyInput =
  string | Uint8Array | ArrayBuffer | ArrayBufferView | Blob;

export interface TypedBodyInit {
  readonly body: Uint8Array;
  readonly headers: Readonly<{ "content-type": string }>;
}

const textEncoder = new TextEncoder();

function normalizeContentType(contentType: string): string {
  if (/[\r\n]/.test(contentType)) {
    throw new Error("typedBody: contentType must not contain CR/LF");
  }
  const trimmed = contentType.trim();
  if (trimmed.length === 0) {
    throw new Error("typedBody: contentType must be a non-empty string");
  }
  return trimmed;
}

/**
 * Convert a string or BufferSource into a buffered `Uint8Array` paired with an explicit
 * `content-type` header. Rejects `Blob` so callers pre-read blobs before signing/sending.
 */
export function typedBody(
  body: TypedBodyInput,
  contentType: string,
): TypedBodyInit {
  const normalizedType = normalizeContentType(contentType);

  if (body instanceof Blob) {
    throw new Error(
      "typedBody: pre-read Blob to Uint8Array before signing (use typedBodyAsync)",
    );
  }

  let bytes: Uint8Array;
  if (typeof body === "string") {
    bytes = textEncoder.encode(body);
  } else if (body instanceof Uint8Array && body.constructor === Uint8Array) {
    bytes = body;
  } else if (body instanceof ArrayBuffer) {
    bytes = new Uint8Array(body);
  } else if (ArrayBuffer.isView(body)) {
    bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  } else {
    throw new Error("typedBody: unsupported body type");
  }

  return {
    body: bytes,
    headers: { "content-type": normalizedType },
  };
}

/**
 * Async companion to `typedBody` that materializes `Blob` inputs into a buffered `Uint8Array`
 * before pairing them with an explicit `content-type` header.
 */
export async function typedBodyAsync(
  body: TypedBodyInput,
  contentType: string,
): Promise<TypedBodyInit> {
  if (body instanceof Blob) {
    const bytes = new Uint8Array(await body.arrayBuffer());
    return typedBody(bytes, contentType);
  }
  return typedBody(body, contentType);
}

const DEFAULT_IGNORED_SIGNED_HEADERS = new Set<string>(["host"]);

/**
 * Reject any `content-type` header that is explicitly present with an empty/whitespace-only value
 * (`Content-Type: ""`). On Bun 1.4.5, an empty string sends an empty `Content-Type:` wire header
 * rather than omitting it, which breaks SigV4 canonical-header matching.
 */
export function assertNoEmptyContentType(
  headers: Headers | Readonly<Record<string, string | undefined>>,
): void {
  if (headers instanceof Headers) {
    if (headers.has("content-type")) {
      const value = headers.get("content-type");
      if (value === null || value.trim().length === 0) {
        throw new Error(
          'assertNoEmptyContentType: "content-type" header is present with an empty value',
        );
      }
    }
    return;
  }
  for (const [rawName, value] of Object.entries(headers)) {
    if (rawName.toLowerCase() !== "content-type") continue;
    if (value !== undefined && value.trim().length === 0) {
      throw new Error(
        `assertNoEmptyContentType: "${rawName}" header is present with an empty value`,
      );
    }
  }
}

/**
 * Reject `FormData` requests that also specify a manual `Content-Type` header (case-insensitive).
 * On Bun 1.4.5, a manual `Content-Type: multipart/form-data` omits `boundary=` on the wire while
 * the request body still emits a random boundary, corrupting multipart parsing.
 */
export function assertFormDataUntouched(init: RequestInit): void {
  if (!(init.body instanceof FormData) || init.headers === undefined) return;
  const h = new Headers(init.headers);
  if (h.has("content-type")) {
    throw new Error(
      `assertFormDataUntouched: do not set manual Content-Type (${JSON.stringify(h.get("content-type"))}) on a FormData request`,
    );
  }
}

/**
 * Build an egress `Response` with a mandatory non-empty `Content-Type`, preventing untyped
 * `Uint8Array`/`ArrayBuffer`/`string` responses from omitting `Content-Type` or later turning
 * into `text/plain;charset=utf-8` via Bun's `Response(bytes).blob()` behavior.
 */
export function typedResponse(
  body: Exclude<TypedBodyInput, Blob>,
  contentType: string,
  init: Omit<ResponseInit, "headers"> & {
    readonly headers?: RequestInit["headers"];
  } = {},
): Response {
  const { body: bytes, headers: ctHeaders } = typedBody(body, contentType);
  const headers = new Headers(init.headers);
  headers.set("content-type", ctHeaders["content-type"]);
  return new Response(bytes, {
    ...init,
    headers,
  });
}

/**
 * Read a `Response` or `Request` into a `Blob` via `.bytes()` while preserving the sender's
 * `Content-Type` header verbatim (or `fallbackMimeType` when the header is absent/empty).
 * Using `.bytes()` instead of `.blob()` avoids Bun 1.4.5's `Response(Uint8Array).blob()` trap,
 * which fabricates `text/plain;charset=utf-8` on untyped binary responses.
 */
export async function preserveResponseBlob(
  source: Response | Request,
  fallbackMimeType = "application/octet-stream",
): Promise<Blob> {
  const headerType = source.headers.get("content-type")?.trim();
  const effectiveType =
    headerType && headerType.length > 0
      ? normalizeContentType(headerType)
      : normalizeContentType(fallbackMimeType);
  const bytes = await source.bytes();
  return new Blob([bytes], { type: effectiveType });
}

/**
 * Assert that every header passed into SigV4 signing (except `host`, which `fetch()` derives from
 * the URL) is present verbatim on the outgoing `Headers` object, that no empty `content-type`
 * header is present, and that every header listed in `Authorization: ... SignedHeaders=...` is
 * present on `sentHeaders`.
 */
export function assertSignedHeadersMatchSent(
  signedHeaders: Readonly<Record<string, string>>,
  sentHeaders: Headers,
  options?: { readonly ignoreNames?: ReadonlySet<string> },
): void {
  assertNoEmptyContentType(signedHeaders);
  assertNoEmptyContentType(sentHeaders);
  const ignore = options?.ignoreNames ?? DEFAULT_IGNORED_SIGNED_HEADERS;

  for (const [rawName, expectedValue] of Object.entries(signedHeaders)) {
    const name = rawName.toLowerCase();
    if (ignore.has(name)) continue;
    const actualValue = sentHeaders.get(name);
    if (actualValue !== expectedValue) {
      throw new Error(
        `SigV4 header mismatch on "${name}": signed=${JSON.stringify(expectedValue)} vs sent=${JSON.stringify(actualValue)}`,
      );
    }
  }

  const auth = sentHeaders.get("authorization");
  if (auth !== null) {
    const match = /\bSignedHeaders=([^,\s]+)/.exec(auth);
    if (match?.[1]) {
      for (const name of match[1].split(";")) {
        const lower = name.trim().toLowerCase();
        if (lower.length === 0 || ignore.has(lower)) continue;
        if (!sentHeaders.has(lower)) {
          throw new Error(
            `SigV4 SignedHeaders includes "${lower}" which is missing from outgoing headers`,
          );
        }
      }
    }
  }
}
