import { describe, expect, test } from "bun:test";
import path from "node:path";

import {
  type ProbeSnapshot,
  readPinnedBunVersion,
  runFetchContentTypeProbe,
} from "../bin/probe-fetch-content-type.ts";
import {
  assertFormDataUntouched,
  assertNoEmptyContentType,
  assertSignedHeadersMatchSent,
  preserveResponseBlob,
  typedBody,
  typedBodyAsync,
  typedResponse,
} from "../lib/http/typed_body.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SNAPSHOT_PATH = path.join(
  REPO_ROOT,
  "docs/artifacts/fetch-content-type.snapshot.json",
);

describe("fetch Content-Type raw-socket wire contract", () => {
  test("Bun runtime matches .bun-version pin", async () => {
    const pinned = await readPinnedBunVersion(REPO_ROOT);
    expect(Bun.version).toBe(pinned);
  });

  test("raw-socket wire matrix matches committed snapshot and catches regressions", async () => {
    const live = await runFetchContentTypeProbe({ repoRoot: REPO_ROOT });
    const committed = (await Bun.file(SNAPSHOT_PATH).json()) as ProbeSnapshot;

    expect(committed.schemaVersion).toBe(3);
    expect(live.pinnedBunVersion).toBe(committed.pinnedBunVersion);
    expect(live.runtime.bun.version).toBe(committed.runtime.bun.version);
    expect(live.captureMethod).toBe("raw-tcp-socket-bun-listen");
    expect(live.retrySafety).toEqual({
      freshSocketRetries: false,
      pooledKeepAliveRetries: true,
      replaysStaleAuthHeaders: true,
    });
    expect(live.retrySafety).toEqual(committed.retrySafety);

    // If this fails after a Bun upgrade, run `bun run probe:regen` and review the diff.
    expect(live.requests).toEqual(committed.requests);
    expect(live.responses).toEqual(committed.responses);

    const byName = new Map(live.requests.map((r) => [r.name, r]));

    // Primitive & BufferSource omissions:
    expect(byName.get("string")?.contentType).toBeNull();
    expect(byName.get("Uint8Array")?.contentType).toBeNull();
    expect(byName.get("Uint8Array.subarray(1,3)")?.contentType).toBeNull();
    expect(byName.get("ArrayBuffer")?.contentType).toBeNull();
    expect(byName.get("DataView")?.contentType).toBeNull();
    expect(byName.get("Uint16Array")?.contentType).toBeNull();
    expect(byName.get("Buffer.from")?.contentType).toBeNull();
    expect(byName.get("Bun.Archive.blob()")?.contentType).toBeNull();

    // Blob normalization (lowercases UTF-8 & Text/Plain; no double charset; null == "" == omitted):
    expect(byName.get("Blob(type: null)")?.contentType).toBeNull();
    expect(byName.get("Blob(application/json)")?.contentType).toBe(
      "application/json;charset=utf-8",
    );
    expect(
      byName.get("Blob(application/json;charset=utf-8)")?.contentType,
    ).toBe("application/json;charset=utf-8");
    expect(
      byName.get("Blob(application/json;charset=UTF-8)")?.contentType,
    ).toBe("application/json;charset=utf-8");
    expect(byName.get("Blob(Text/Plain)")?.contentType).toBe("text/plain");

    // Explicit header value preserves mixed case verbatim (critical for SigV4):
    expect(
      byName.get("Uint8Array + explicit mixed-case value (UTF-8)")?.contentType,
    ).toBe("Text/Plain; Charset=UTF-8");

    // Empty / undefined / null Content-Type hazards:
    expect(
      byName.get('string + Content-Type: "" (plain object)')?.contentType,
    ).toBe("");
    expect(
      byName.get('string + Content-Type: "" (Headers.set)')?.contentType,
    ).toBe("");
    expect(
      byName.get('string + Content-Type: "" (tuple array)')?.contentType,
    ).toBe("");
    expect(
      byName.get("string + Content-Type: undefined (plain object)")
        ?.contentType,
    ).toBe("undefined");
    expect(
      byName.get("string + Content-Type: null (plain object)")?.contentType,
    ).toBe("null");

    // Response(Uint8Array).blob() trap vs safe arrayBuffer() round-trip:
    expect(byName.get("Response(untyped).blob()")?.contentType).toBe(
      "text/plain;charset=utf-8",
    );
    expect(
      byName.get("Response(untyped).arrayBuffer() -> Blob")?.contentType,
    ).toBeNull();
    expect(byName.get("Response(Blob octet-stream).blob()")?.contentType).toBe(
      "application/octet-stream",
    );
    expect(
      byName.get("Response(bytes, octet-stream hdr).blob()")?.contentType,
    ).toBe("application/octet-stream");

    // Intra-Bun charset casing split (Blob lowercase vs URLSearchParams uppercase):
    expect(byName.get("URLSearchParams")?.contentType).toBe(
      "application/x-www-form-urlencoded;charset=UTF-8",
    );
    expect(
      byName.get("URLSearchParams + explicit Content-Type")?.contentType,
    ).toBe("text/plain");

    // Stream framing: chunked by default, honors explicit Content-Type and explicit Content-Length:
    expect(byName.get("ReadableStream(bytes)")?.transferEncoding).toBe(
      "chunked",
    );
    expect(byName.get("ReadableStream(bytes)")?.contentLength).toBeNull();
    expect(
      byName.get("ReadableStream(bytes) + explicit Content-Type")?.contentType,
    ).toBe("application/json");
    expect(
      byName.get("ReadableStream(bytes) + explicit Content-Type")
        ?.transferEncoding,
    ).toBe("chunked");
    expect(
      byName.get("ReadableStream(bytes) + Content-Type + Content-Length")
        ?.contentLength,
    ).toBe("2");
    expect(
      byName.get("ReadableStream(bytes) + Content-Type + Content-Length")
        ?.transferEncoding,
    ).toBeNull();
    expect(byName.get("AsyncIterable(bytes)")?.transferEncoding).toBe(
      "chunked",
    );
    expect(
      byName.get("Response(bytes, octet-stream hdr).body piped")?.contentType,
    ).toBeNull();

    // FormData manual header breakage & part-level Blob charset rewriting:
    expect(
      byName.get("FormData + manual Content-Type (broken)")?.contentType,
    ).toBe("multipart/form-data");
    expect(
      byName.get("FormData + manual Content-Type (broken)")?.notes,
    ).toContain("omits boundary");
    expect(byName.get("FormData(Blob application/json part)")?.notes).toBe(
      "part Content-Type=application/json;charset=utf-8",
    );

    // Explicit Cache-Control is preserved verbatim on PUT:
    expect(byName.get("Uint8Array PUT + Cache-Control")?.cacheControl).toBe(
      "public, max-age=3600",
    );

    // Response(bytes).bytes() yields raw Uint8Array (no text/plain fabrication):
    expect(
      byName.get("Response(bytes).bytes() -> Uint8Array")?.contentType,
    ).toBeNull();

    // Bun.file() across 16KB / 32KB / 33KB / 1MB preserves CT & exact Content-Length:
    expect(byName.get("Bun.file(16KB .json)")?.contentType).toBe(
      "application/json;charset=utf-8",
    );
    expect(byName.get("Bun.file(16KB .json)")?.contentLength).toBe("16384");
    expect(byName.get("Bun.file(32KB .json)")?.contentLength).toBe("32768");
    expect(byName.get("Bun.file(33KB .json)")?.contentLength).toBe("33792");
    expect(byName.get("Bun.file(1MB .json)")?.contentLength).toBe("1048576");

    // fetch(new Request(...)) has exact wire parity with fetch(url, init):
    expect(byName.get("fetch(new Request(string))")?.contentType).toBeNull();
    expect(byName.get("fetch(new Request(Blob json))")?.contentType).toBe(
      "application/json;charset=utf-8",
    );
  });

  test("exactly one test.failing exists in fetch_content_type.test.ts", async () => {
    const src = await Bun.file(import.meta.path).text();
    const matches = src.match(/\btest\.failing\s*\(/g) ?? [];
    expect(matches.length).toBe(1);
  });

  test.failing(
    "s3:// fetch Content-Type parity against live R2 endpoint (tracked in #711)",
    async () => {
      // Tracked in #711: `fetch("s3://bucket/key")` is forbidden in modules using `r2_s3_client.ts`
      // because Bun.S3Client bypasses our SigV4 header-match guard and drops `If-Match`.
      const res = await fetch(
        "s3://sportsdesk-ops-reports/probes/content-type-parity.json",
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: new Uint8Array([123, 125]),
          s3: {
            accessKeyId: "invalid", // audit:bun-failclosed-ignore BUN-FETCH-S3-INLINE-CREDENTIALS
            secretAccessKey: "invalid", // audit:bun-failclosed-ignore BUN-FETCH-S3-INLINE-CREDENTIALS
            endpoint: "https://127.0.0.1:0",
          },
        },
      );
      expect(res.ok).toBe(true);
    },
  );

  test("Node undici cross-runtime matrix matches when pinned Node version is present", async () => {
    const committed = (await Bun.file(SNAPSHOT_PATH).json()) as ProbeSnapshot;
    const nodeBin = Bun.which("node");
    if (!nodeBin || !committed.runtime.node || !committed.nodeUndici) {
      return;
    }
    const cleanEnv = { ...Bun.env };
    delete cleanEnv.BUN_OPTIONS;
    const ver = new TextDecoder()
      .decode(Bun.spawnSync([nodeBin, "-v"], { env: cleanEnv }).stdout)
      .trim();
    if (ver !== committed.runtime.node.version) {
      console.warn(
        `SKIP Node undici snapshot check: host=${ver} vs snapshot=${committed.runtime.node.version}`,
      );
      return;
    }
    const live = await runFetchContentTypeProbe({
      includeNode: true,
      repoRoot: REPO_ROOT,
    });
    expect(live.nodeUndici?.results).toEqual(committed.nodeUndici.results);
  });
});

describe("lib/http/typed_body", () => {
  test("encodes strings and BufferSources into Uint8Array with exact content-type", () => {
    const fromStr = typedBody('{"a":1}', "application/json");
    expect(fromStr.body).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(fromStr.body)).toBe('{"a":1}');
    expect(fromStr.headers["content-type"]).toBe("application/json");

    const backing = new Uint8Array([9, 10, 11, 12]);
    const fromView = typedBody(
      new DataView(backing.buffer, 1, 2),
      "application/octet-stream",
    );
    expect(Array.from(fromView.body)).toEqual([10, 11]);
    expect(fromView.headers["content-type"]).toBe("application/octet-stream");
  });

  test("rejects Blob synchronously, accepts Blob via typedBodyAsync, rejects CR/LF or empty type", async () => {
    const blob = new Blob(['{"ok":true}'], { type: "application/json" });
    expect(() => typedBody(blob, "application/json")).toThrow(/pre-read Blob/i);
    expect(() => typedBody("hi", "")).toThrow(/non-empty/);
    expect(() => typedBody("hi", "text/plain\r\nX-Inject: 1")).toThrow(
      /CR\/LF/,
    );

    const materialized = await typedBodyAsync(blob, "application/json");
    expect(materialized.body).toBeInstanceOf(Uint8Array);
    expect(materialized.headers["content-type"]).toBe("application/json");
  });

  test("typedResponse enforces explicit content-type on binary/text egress", async () => {
    const res = typedResponse(
      new Uint8Array([1, 2, 3]),
      "application/octet-stream",
      { status: 201, headers: { "x-custom": "1" } },
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("x-custom")).toBe("1");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(() => typedResponse(new Uint8Array([1]), "")).toThrow(/non-empty/);
  });

  test("preserveResponseBlob bypasses Bun Response(Uint8Array).blob() text/plain trap", async () => {
    const untypedRes = new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    // Confirm the underlying Bun trap still exists on raw .blob()
    const rawTrap = await untypedRes.clone().blob();
    expect(rawTrap.type).toBe("text/plain;charset=utf-8");

    // preserveResponseBlob keeps fallbackMimeType instead of fabricating text/plain
    const safe = await preserveResponseBlob(
      untypedRes,
      "application/octet-stream",
    );
    expect(safe.type).toBe("application/octet-stream");

    // Explicit Response header wins over fallback
    const typedRes = new Response(new Uint8Array([1, 2]), {
      headers: { "content-type": "image/webp" },
    });
    const preserved = await preserveResponseBlob(
      typedRes,
      "application/octet-stream",
    );
    expect(preserved.type).toBe("image/webp");
  });

  test("assertNoEmptyContentType and assertFormDataUntouched reject broken headers", () => {
    expect(() => assertNoEmptyContentType({ "Content-Type": "" })).toThrow(
      /empty value/,
    );
    expect(() =>
      assertNoEmptyContentType(new Headers([["content-type", "   "]])),
    ).toThrow(/empty value/);
    expect(() =>
      assertNoEmptyContentType({ "content-type": "application/json" }),
    ).not.toThrow();

    const fd = new FormData();
    fd.append("k", "v");
    expect(() =>
      assertFormDataUntouched({
        method: "POST",
        body: fd,
        headers: { "Content-Type": "multipart/form-data" },
      }),
    ).toThrow(/do not set manual Content-Type/);
    expect(() =>
      assertFormDataUntouched({
        method: "POST",
        body: fd,
        headers: { Accept: "application/json" },
      }),
    ).not.toThrow();
  });

  test("assertSignedHeadersMatchSent catches content-type drift, empty type, and missing SignedHeaders", () => {
    const signed = {
      "content-length": "2",
      "content-type": "application/json",
      "cache-control": "no-store",
    };
    const sentOk = new Headers({
      "content-length": "2",
      "content-type": "application/json",
      "cache-control": "no-store",
      authorization:
        "AWS4-HMAC-SHA256 Credential=k/20261207/auto/s3/aws4_request, SignedHeaders=cache-control;content-length;content-type;host, Signature=deadbeef",
    });
    expect(() => assertSignedHeadersMatchSent(signed, sentOk)).not.toThrow();

    expect(() =>
      assertSignedHeadersMatchSent(
        { "content-type": "" },
        new Headers({ "content-type": "" }),
      ),
    ).toThrow(/empty value/);

    const sentDrifted = new Headers(sentOk);
    sentDrifted.set("content-type", "application/json;charset=utf-8");
    expect(() => assertSignedHeadersMatchSent(signed, sentDrifted)).toThrow(
      /SigV4 header mismatch on "content-type"/,
    );

    const sentMissingSigned = new Headers(sentOk);
    sentMissingSigned.delete("cache-control");
    expect(() =>
      assertSignedHeadersMatchSent(
        { "content-type": "application/json" },
        sentMissingSigned,
      ),
    ).toThrow(/SignedHeaders includes "cache-control" which is missing/);
  });
});
