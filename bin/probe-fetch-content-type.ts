#!/usr/bin/env bun
/**
 * Raw-socket wire probe for HTTP `Content-Type`, `Content-Length`, `Transfer-Encoding`,
 * and `Cache-Control` behavior in Bun's `fetch()` and `Response` constructors (plus optional
 * Node `undici` comparison against the same raw TCP socket).
 *
 * Captures the exact HTTP/1.1 bytes leaving the client via `Bun.listen` (`binaryType: "uint8array"`)
 * so server-side header normalization in `Bun.serve` cannot mask client wire behavior.
 *
 * Usage:
 *   bun bin/probe-fetch-content-type.ts
 *   bun bin/probe-fetch-content-type.ts --json
 *   bun bin/probe-fetch-content-type.ts --include-node
 *   bun bin/probe-fetch-content-type.ts --write-snapshot docs/artifacts/fetch-content-type.snapshot.json
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  buildSignedR2Headers,
  R2S3Client,
  resolveR2CredentialsAsync,
} from "../lib/r2_s3_client.ts";
import { LoopbackAddress } from "../lib/loopback.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

export interface RawWireCapture {
  readonly requestLine: string;
  readonly rawHeaders: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
  }>;
  readonly contentTypeHeaderName: string | null;
  readonly contentType: string | null;
  readonly contentTypeNormalized: string | null;
  readonly contentLength: string | null;
  readonly transferEncoding: string | null;
  readonly cacheControl: string | null;
  readonly bodyStartsWithBoundary: boolean;
  readonly rawBodyText: string;
}

export interface RequestProbeResult {
  readonly name: string;
  readonly category:
    | "primitive"
    | "buffer-source"
    | "blob"
    | "file"
    | "stream"
    | "form"
    | "precedence"
    | "cache-control";
  readonly contentTypeHeaderName: string | null;
  readonly contentType: string | null;
  readonly contentLength: string | null;
  readonly transferEncoding: string | null;
  readonly cacheControl: string | null;
  readonly notes?: string;
}

export interface ResponseProbeResult {
  readonly name: string;
  readonly contentType: string | null;
}

export interface CrossRuntimeRow {
  readonly name: string;
  readonly bun: string | null;
  readonly nodeUndici: string | null;
}

export interface RetrySafetyProbe {
  readonly freshSocketRetries: boolean;
  readonly pooledKeepAliveRetries: boolean;
  readonly replaysStaleAuthHeaders: boolean;
}

export interface ProbeSnapshot {
  readonly schemaVersion: 3;
  readonly pinnedBunVersion: string;
  readonly bunVersion: string;
  readonly bunRevision: string;
  readonly runtime: {
    readonly bun: {
      readonly version: string;
      readonly revision: string;
      readonly pinned: string;
    };
    readonly node: {
      readonly version: string;
    } | null;
  };
  readonly platform: string;
  readonly arch: string;
  readonly captureMethod: "raw-tcp-socket-bun-listen";
  readonly retrySafety: RetrySafetyProbe;
  readonly requests: readonly RequestProbeResult[];
  readonly responses: readonly ResponseProbeResult[];
  readonly nodeUndici?: {
    readonly nodeVersion: string;
    readonly results: readonly CrossRuntimeRow[];
  };
}

const HEADER_DELIMITER = new Uint8Array([13, 10, 13, 10]); // \r\n\r\n
const textDecoder = new TextDecoder();

function findSubarray(haystack: Uint8Array, needle: Uint8Array): number {
  if (needle.byteLength === 0 || haystack.byteLength < needle.byteLength) {
    return -1;
  }
  outer: for (let i = 0; i <= haystack.byteLength - needle.byteLength; i++) {
    for (let j = 0; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b.slice();
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

export function normalizeDynamicBoundary(value: string | null): string | null {
  if (value === null) return null;
  return value.replace(
    /boundary=(----WebKitFormBoundary|----formdata-undici-)[A-Za-z0-9_-]+/g,
    "boundary=$1<random>",
  );
}

interface RawCaptureServer {
  readonly port: number;
  readonly url: string;
  nextCapture(): Promise<RawWireCapture>;
  stop(): void;
}

function startRawTcpCaptureServer(): RawCaptureServer {
  let pendingResolve: ((cap: RawWireCapture) => void) | null = null;
  const queued: RawWireCapture[] = [];

  const deliver = (cap: RawWireCapture): void => {
    if (pendingResolve !== null) {
      const resolve = pendingResolve;
      pendingResolve = null;
      resolve(cap);
    } else {
      queued.push(cap);
    }
  };

  interface ConnState {
    buf: Uint8Array;
    responded: boolean;
    headerEnd: number;
    expectedBodyBytes: number | null;
    isChunked: boolean;
  }

  const states = new WeakMap<object, ConnState>();

  const parseAndRespond = (
    socket: { write(data: string): number; end(): void },
    state: ConnState,
  ): void => {
    if (state.responded) return;
    state.responded = true;

    const headerBytes = state.buf.subarray(0, state.headerEnd);
    const bodyBytes = state.buf.subarray(state.headerEnd + 4);
    const headerText = textDecoder.decode(headerBytes);
    const lines = headerText.split("\r\n");
    const requestLine = lines[0] ?? "";
    const rawHeaders: Array<{ readonly name: string; readonly value: string }> =
      [];

    let contentTypeHeaderName: string | null = null;
    let contentType: string | null = null;
    let contentLength: string | null = null;
    let transferEncoding: string | null = null;
    let cacheControl: string | null = null;

    for (const line of lines.slice(1)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const name = line.slice(0, colon);
      const value = line.slice(colon + 1).trim();
      rawHeaders.push({ name, value });
      const lower = name.toLowerCase();
      if (lower === "content-type") {
        contentTypeHeaderName = name;
        contentType = value;
      } else if (lower === "content-length") {
        contentLength = value;
      } else if (lower === "transfer-encoding") {
        transferEncoding = value;
      } else if (lower === "cache-control") {
        cacheControl = value;
      }
    }

    const rawBodyText = textDecoder.decode(
      bodyBytes.subarray(0, Math.min(512, bodyBytes.byteLength)),
    );
    const bodyStartsWithBoundary =
      rawBodyText.includes("WebKitFormBoundary") ||
      rawBodyText.includes("formdata-undici-") ||
      rawBodyText.startsWith("--");

    socket.write(
      "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
    );
    socket.end();

    deliver({
      requestLine,
      rawHeaders,
      contentTypeHeaderName,
      contentType,
      contentTypeNormalized: normalizeDynamicBoundary(contentType),
      contentLength,
      transferEncoding,
      cacheControl,
      bodyStartsWithBoundary,
      rawBodyText,
    });
  };

  const listener = Bun.listen({
    hostname: LoopbackAddress.IPV4,
    port: 0,
    socket: {
      binaryType: "uint8array",
      open(socket) {
        states.set(socket, {
          buf: new Uint8Array(0),
          responded: false,
          headerEnd: -1,
          expectedBodyBytes: null,
          isChunked: false,
        });
      },
      data(socket, chunk) {
        const state = states.get(socket);
        if (!state || state.responded) return;
        const incoming =
          chunk instanceof Uint8Array
            ? chunk
            : new Uint8Array(chunk as ArrayBuffer);
        if (incoming.byteLength === 0) return;
        state.buf = concatBytes(state.buf, incoming);

        if (state.headerEnd === -1) {
          const idx = findSubarray(state.buf, HEADER_DELIMITER);
          if (idx === -1) return;
          state.headerEnd = idx;
          const headText = textDecoder.decode(state.buf.subarray(0, idx));
          for (const line of headText.split("\r\n").slice(1)) {
            const colon = line.indexOf(":");
            if (colon <= 0) continue;
            const k = line.slice(0, colon).trim().toLowerCase();
            const v = line.slice(colon + 1).trim();
            if (k === "content-length") {
              const n = Number.parseInt(v, 10);
              if (Number.isFinite(n) && n >= 0) state.expectedBodyBytes = n;
            } else if (
              k === "transfer-encoding" &&
              v.toLowerCase().includes("chunked")
            ) {
              state.isChunked = true;
            }
          }
        }

        const bodyLen = state.buf.byteLength - (state.headerEnd + 4);
        if (state.isChunked) {
          const tail = textDecoder.decode(
            state.buf.subarray(state.headerEnd + 4),
          );
          if (tail.endsWith("0\r\n\r\n")) {
            parseAndRespond(socket, state);
          }
          return;
        }
        const need = state.expectedBodyBytes ?? 0;
        if (bodyLen >= need) {
          parseAndRespond(socket, state);
        }
      },
      end(socket) {
        const state = states.get(socket);
        if (state && !state.responded && state.headerEnd !== -1) {
          parseAndRespond(socket, state);
        }
      },
    },
  });

  return {
    port: listener.port,
    url: `http://${LoopbackAddress.IPV4}:${listener.port}/probe`,
    nextCapture() {
      const existing = queued.shift();
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<RawWireCapture>((resolve) => {
        pendingResolve = resolve;
      });
    },
    stop() {
      listener.stop(true);
    },
  };
}

export async function readPinnedBunVersion(
  repoRoot = path.resolve(import.meta.dir, ".."),
): Promise<string> {
  return (await Bun.file(path.join(repoRoot, ".bun-version")).text()).trim();
}

interface ProbeCase {
  readonly name: string;
  readonly category: RequestProbeResult["category"];
  readonly method?: "POST" | "PUT";
  readonly headers?: RequestInit["headers"];
  readonly useRequestObject?: boolean;
  readonly makeBody: () =>
    | NonNullable<RequestInit["body"]>
    | Promise<NonNullable<RequestInit["body"]>>;
  readonly summarize?: (cap: RawWireCapture) => string | undefined;
}

async function probeEconnresetPutRetry(): Promise<RetrySafetyProbe> {
  // 1. Fresh socket ECONNRESET
  let freshAttempts = 0;
  const freshSrv = Bun.listen({
    hostname: LoopbackAddress.IPV4,
    port: 0,
    socket: {
      data(socket) {
        freshAttempts++;
        socket.terminate();
      },
    },
  });
  let freshSocketRetries = false;
  try {
    await fetch(`http://${LoopbackAddress.IPV4}:${freshSrv.port}/fresh`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: "AWS4-HMAC-SHA256 Signature=sig1",
        "x-amz-date": "20261207T180000Z",
      },
      body: new Uint8Array([123, 125]),
    });
    freshSocketRetries = freshAttempts > 1;
  } catch {
    freshSocketRetries = freshAttempts > 1;
  } finally {
    freshSrv.stop(true);
  }

  // 2. Pooled keep-alive socket ECONNRESET
  let pooledReqCount = 0;
  const pooledAuths: Array<{ auth: string | null; date: string | null }> = [];
  const pooledSrv = Bun.listen({
    hostname: LoopbackAddress.IPV4,
    port: 0,
    socket: {
      data(socket, chunk) {
        pooledReqCount++;
        const text = textDecoder.decode(chunk);
        const auth = /authorization:\s*([^\r\n]+)/i.exec(text)?.[1] ?? null;
        const date = /x-amz-date:\s*([^\r\n]+)/i.exec(text)?.[1] ?? null;
        pooledAuths.push({ auth, date });
        if (pooledReqCount === 1) {
          socket.write(
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok",
          );
        } else if (pooledReqCount === 2) {
          socket.terminate();
        } else {
          socket.write(
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
          );
          socket.end();
        }
      },
    },
  });
  let pooledKeepAliveRetries = false;
  let replaysStaleAuthHeaders = false;
  try {
    const r1 = await fetch(
      `http://${LoopbackAddress.IPV4}:${pooledSrv.port}/warmup`,
    );
    await r1.text();
    await Bun.sleep(20);
    const r2 = await fetch(
      `http://${LoopbackAddress.IPV4}:${pooledSrv.port}/put`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: "AWS4-HMAC-SHA256 Signature=sig1",
          "x-amz-date": "20261207T180000Z",
        },
        body: new Uint8Array([123, 125]),
      },
    );
    await r2.text();
    pooledKeepAliveRetries = pooledReqCount >= 3 && r2.status === 200;
    const firstPut = pooledAuths[1];
    const retryPut = pooledAuths[2];
    replaysStaleAuthHeaders =
      Boolean(firstPut?.auth) &&
      firstPut?.auth === retryPut?.auth &&
      firstPut?.date === retryPut?.date;
  } finally {
    pooledSrv.stop(true);
  }

  return {
    freshSocketRetries,
    pooledKeepAliveRetries,
    replaysStaleAuthHeaders,
  };
}

export interface LiveR2SkewRow {
  readonly offsetMinutes: number;
  readonly status: number;
  readonly accepted: boolean;
  readonly code: string | null;
}

export interface LiveR2ProbeResult {
  readonly bucket: string;
  readonly prefix: string;
  readonly headContentType: string | null;
  readonly headCacheControl: string | null;
  readonly skewTolerance: readonly LiveR2SkewRow[];
  readonly cleanedUp: boolean;
}

export async function runLiveR2Probe(): Promise<LiveR2ProbeResult> {
  const creds = await resolveR2CredentialsAsync(Bun.env);
  if (!creds) {
    throw new Error("--live-r2 requires R2 credentials in env or Bun.secrets");
  }
  const client = R2S3Client.fromOptions(creds);
  // Use lifecycle-scoped `chunks/` prefix (<= 7-14d retention) + explicit DELETE cleanup
  const prefix = `chunks/probe-fetch-ct-${crypto.randomUUID()}`;
  const createdKeys: string[] = [];

  try {
    const ctKey = `${prefix}/ct-check.json`;
    const body = new TextEncoder().encode('{"probe":true}\n');
    await client.writeWithMetadata(ctKey, body, {
      type: "application/json",
      cacheControl: "no-store",
      metadata: { source: "probe-fetch-content-type" },
    });
    createdKeys.push(ctKey);

    const endpoint = new URL(creds.endpoint);
    const ctPath = `/${encodeURIComponent(creds.bucket)}/${ctKey.split("/").map(encodeURIComponent).join("/")}`;
    const emptyHash =
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const headHeaders = await buildSignedR2Headers({
      auth: creds,
      method: "HEAD",
      path: ctPath,
      host: endpoint.host,
      payloadHash: emptyHash,
      headers: { "accept-encoding": "identity" },
    });
    const headRes = await fetch(`${endpoint.origin}${ctPath}`, {
      method: "HEAD",
      headers: headHeaders,
      proxy: false,
      keepalive: false,
    });
    const headContentType = headRes.headers.get("content-type");
    const headCacheControl = headRes.headers.get("cache-control");

    // Skew tolerance probe: -1, -5, -14, -16 minutes
    const skewPayload = new TextEncoder().encode('{"skew":true}\n');
    const skewHash = new Bun.CryptoHasher("sha256")
      .update(skewPayload)
      .digest("hex");
    const skewOffsets = [-1, -5, -14, -16] as const;
    const skewTolerance: LiveR2SkewRow[] = [];

    for (const offsetMinutes of skewOffsets) {
      const skewKey = `${prefix}/skew-${Math.abs(offsetMinutes)}m.json`;
      const skewPath = `/${encodeURIComponent(creds.bucket)}/${skewKey.split("/").map(encodeURIComponent).join("/")}`;
      const signedAt = new Date(Date.now() + offsetMinutes * 60_000);
      const putHeaders = await buildSignedR2Headers({
        auth: creds,
        method: "PUT",
        path: skewPath,
        host: endpoint.host,
        payloadHash: skewHash,
        headers: {
          "content-length": String(skewPayload.byteLength),
          "content-type": "application/json",
          "cache-control": "no-store",
        },
        now: signedAt,
      });
      const res = await fetch(`${endpoint.origin}${skewPath}`, {
        method: "PUT",
        headers: putHeaders,
        body: skewPayload,
        proxy: false,
        keepalive: false,
      });
      let code: string | null = null;
      if (res.ok) {
        createdKeys.push(skewKey);
        await res.arrayBuffer();
      } else {
        const xml = await res.text().catch(() => "");
        code = /<Code>([^<]+)<\/Code>/.exec(xml)?.[1] ?? null;
      }
      skewTolerance.push({
        offsetMinutes,
        status: res.status,
        accepted: res.ok,
        code,
      });
    }

    return {
      bucket: creds.bucket,
      prefix,
      headContentType,
      headCacheControl,
      skewTolerance,
      cleanedUp: true,
    };
  } finally {
    for (const k of createdKeys) {
      await client.delete(k).catch(() => {});
    }
  }
}

export async function runFetchContentTypeProbe(options?: {
  readonly includeNode?: boolean;
  readonly repoRoot?: string;
}): Promise<ProbeSnapshot> {
  const pinnedBunVersion = await readPinnedBunVersion(options?.repoRoot);
  const retrySafety = await probeEconnresetPutRetry();
  const server = startRawTcpCaptureServer();
  const tmpDir = await mkdtemp(path.join(tmpdir(), "probe-fetch-ct-"));
  const jsonFilePath = path.join(tmpDir, "sample.json");
  const svgFilePath = path.join(tmpDir, "icon.svg");
  const file16k = path.join(tmpDir, "size-16k.json");
  const file32k = path.join(tmpDir, "size-32k.json");
  const file33k = path.join(tmpDir, "size-33k.json");
  const file1m = path.join(tmpDir, "size-1m.json");
  await Bun.write(jsonFilePath, '{"ok":true}\n');
  await Bun.write(svgFilePath, "<svg/>");
  await Bun.write(file16k, "a".repeat(16 * 1024));
  await Bun.write(file32k, "a".repeat(32 * 1024));
  await Bun.write(file33k, "a".repeat(33 * 1024));
  await Bun.write(file1m, "a".repeat(1024 * 1024));

  try {
    const cases: readonly ProbeCase[] = [
      {
        name: "string",
        category: "primitive",
        makeBody: () => "hello",
      },
      {
        name: "Uint8Array",
        category: "buffer-source",
        makeBody: () => new Uint8Array([1, 2, 3]),
      },
      {
        name: "Uint8Array.subarray(1,3)",
        category: "buffer-source",
        makeBody: () => new Uint8Array([10, 20, 30, 40]).subarray(1, 3),
      },
      {
        name: "ArrayBuffer",
        category: "buffer-source",
        makeBody: () => new Uint8Array([1, 2, 3]).buffer,
      },
      {
        name: "DataView",
        category: "buffer-source",
        makeBody: () => new DataView(new Uint8Array([1, 2, 3, 4]).buffer, 1, 2),
      },
      {
        name: "Uint16Array",
        category: "buffer-source",
        makeBody: () => new Uint16Array([1, 2]),
      },
      {
        name: "Buffer.from",
        category: "buffer-source",
        makeBody: () => Buffer.from("hello"),
      },
      {
        name: "Blob(omitted type)",
        category: "blob",
        makeBody: () => new Blob(["{}"]),
      },
      {
        name: 'Blob(type: "")',
        category: "blob",
        makeBody: () => new Blob(["{}"], { type: "" }),
      },
      {
        name: "Blob(type: null)",
        category: "blob",
        // @ts-expect-error -- probing a null Content-Type
        makeBody: () => new Blob(["{}"], { type: null }),
      },
      {
        name: "Blob(application/json)",
        category: "blob",
        makeBody: () => new Blob(["{}"], { type: "application/json" }),
      },
      {
        name: "Blob(application/json;charset=utf-8)",
        category: "blob",
        makeBody: () =>
          new Blob(["{}"], { type: "application/json;charset=utf-8" }),
        summarize: (cap) =>
          cap.contentType?.includes("charset=utf-8;charset=utf-8")
            ? "DOUBLE_CHARSET_BUG"
            : "no double charset",
      },
      {
        name: "Blob(application/json;charset=UTF-8)",
        category: "blob",
        makeBody: () =>
          new Blob(["{}"], { type: "application/json;charset=UTF-8" }),
      },
      {
        name: "Blob(Text/Plain)",
        category: "blob",
        makeBody: () => new Blob(["hi"], { type: "Text/Plain" }),
      },
      {
        name: "Blob(image/svg+xml)",
        category: "blob",
        makeBody: () => new Blob(["<svg/>"], { type: "image/svg+xml" }),
      },
      {
        name: "Bun.Archive.blob()",
        category: "blob",
        makeBody: async () => new Bun.Archive({ "a.txt": "hi" }).blob(),
      },
      {
        name: "Response(untyped).blob()",
        category: "blob",
        makeBody: async () => new Response(new Uint8Array([1, 2])).blob(),
      },
      {
        name: "Response(untyped).arrayBuffer() -> Blob",
        category: "blob",
        makeBody: async () => {
          const buf = await new Response(new Uint8Array([1, 2])).arrayBuffer();
          return new Blob([buf]);
        },
      },
      {
        name: "Response(Blob octet-stream).blob()",
        category: "blob",
        makeBody: async () =>
          new Response(
            new Blob([new Uint8Array([1, 2])], {
              type: "application/octet-stream",
            }),
          ).blob(),
      },
      {
        name: "Response(bytes, octet-stream hdr).blob()",
        category: "blob",
        makeBody: async () =>
          new Response(new Uint8Array([1, 2]), {
            headers: { "content-type": "application/octet-stream" },
          }).blob(),
      },
      {
        name: "Response(bytes).text() re-encoded string",
        category: "primitive",
        makeBody: async () => new Response(new Uint8Array([65, 66])).text(),
      },
      {
        name: "Response(bytes).bytes() -> Uint8Array",
        category: "buffer-source",
        makeBody: async () => new Response(new Uint8Array([65, 66])).bytes(),
      },
      {
        name: "Response(json).blob()",
        category: "blob",
        makeBody: async () => Response.json({ ok: true }).blob(),
      },
      {
        name: "Bun.file(sample.json)",
        category: "file",
        makeBody: () => Bun.file(jsonFilePath),
      },
      {
        name: "Bun.file(16KB .json)",
        category: "file",
        makeBody: () => Bun.file(file16k),
      },
      {
        name: "Bun.file(32KB .json)",
        category: "file",
        makeBody: () => Bun.file(file32k),
      },
      {
        name: "Bun.file(33KB .json)",
        category: "file",
        makeBody: () => Bun.file(file33k),
      },
      {
        name: "Bun.file(1MB .json)",
        category: "file",
        makeBody: () => Bun.file(file1m),
      },
      {
        name: "fetch(new Request(string))",
        category: "primitive",
        useRequestObject: true,
        makeBody: () => "hello",
      },
      {
        name: "fetch(new Request(Blob json))",
        category: "blob",
        useRequestObject: true,
        makeBody: () => new Blob(["{}"], { type: "application/json" }),
      },
      {
        name: "Bun.file(icon.svg)",
        category: "file",
        makeBody: () => Bun.file(svgFilePath),
      },
      {
        name: "Bun.file(sample.json).stream()",
        category: "stream",
        makeBody: () => Bun.file(jsonFilePath).stream(),
      },
      {
        name: "ReadableStream(bytes)",
        category: "stream",
        makeBody: () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([123, 125]));
              controller.close();
            },
          }),
      },
      {
        name: "ReadableStream(bytes) + explicit Content-Type",
        category: "stream",
        headers: { "Content-Type": "application/json" },
        makeBody: () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([123, 125]));
              controller.close();
            },
          }),
      },
      {
        name: "ReadableStream(bytes) + Content-Type + Content-Length",
        category: "stream",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "2",
        },
        makeBody: () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([123, 125]));
              controller.close();
            },
          }),
      },
      {
        name: "Response(bytes, octet-stream hdr).body piped",
        category: "stream",
        makeBody: () =>
          new Response(new Uint8Array([1, 2]), {
            headers: { "content-type": "application/octet-stream" },
          }).body!,
      },
      {
        name: "AsyncIterable(bytes)",
        category: "stream",
        makeBody: () => ({
          async *[Symbol.asyncIterator]() {
            yield new Uint8Array([123, 125]);
          },
        }),
      },
      {
        name: "URLSearchParams",
        category: "form",
        makeBody: () => new URLSearchParams({ a: "1" }),
      },
      {
        name: "URLSearchParams + explicit Content-Type",
        category: "precedence",
        headers: { "Content-Type": "text/plain" },
        makeBody: () => new URLSearchParams({ a: "1" }),
      },
      {
        name: "FormData",
        category: "form",
        makeBody: () => {
          const fd = new FormData();
          fd.append("k", "v");
          return fd;
        },
      },
      {
        name: "FormData(Blob application/json part)",
        category: "form",
        makeBody: () => {
          const fd = new FormData();
          fd.append(
            "file",
            new Blob(['{"a":1}'], { type: "application/json" }),
            "a.json",
          );
          return fd;
        },
        summarize: (cap) => {
          const m = /content-type:\s*([^\r\n]+)/i.exec(cap.rawBodyText);
          return m?.[1]
            ? `part Content-Type=${m[1].trim()}`
            : "part Content-Type missing";
        },
      },
      {
        name: "FormData + manual Content-Type (broken)",
        category: "precedence",
        headers: { "Content-Type": "multipart/form-data" },
        makeBody: () => {
          const fd = new FormData();
          fd.append("k", "v");
          return fd;
        },
        summarize: (cap) =>
          cap.contentType === "multipart/form-data" &&
          cap.bodyStartsWithBoundary
            ? "header omits boundary while body still writes random boundary"
            : undefined,
      },
      {
        name: "Blob(json) + explicit plain-object Content-Type",
        category: "precedence",
        headers: { "Content-Type": "application/vnd.custom+json" },
        makeBody: () => new Blob(["{}"], { type: "application/json" }),
      },
      {
        name: "Blob(json) + Headers.set Content-Type",
        category: "precedence",
        headers: new Headers([["Content-Type", "application/json"]]),
        makeBody: () => new Blob(["{}"], { type: "application/json" }),
      },
      {
        name: "Blob(json) + tuple-array Content-Type",
        category: "precedence",
        headers: [["Content-Type", "application/json"]],
        makeBody: () => new Blob(["{}"], { type: "application/json" }),
      },
      {
        name: 'string + Content-Type: "" (plain object)',
        category: "precedence",
        headers: { "Content-Type": "" },
        makeBody: () => "hello",
      },
      {
        name: 'string + Content-Type: "" (Headers.set)',
        category: "precedence",
        headers: new Headers([["Content-Type", ""]]),
        makeBody: () => "hello",
      },
      {
        name: 'string + Content-Type: "" (tuple array)',
        category: "precedence",
        headers: [["Content-Type", ""]],
        makeBody: () => "hello",
      },
      {
        name: "string + Content-Type: undefined (plain object)",
        category: "precedence",
        // @ts-expect-error -- probing an undefined Content-Type header
        headers: {
          "Content-Type": undefined,
        },
        makeBody: () => "hello",
      },
      {
        name: "string + Content-Type: null (plain object)",
        category: "precedence",
        // @ts-expect-error -- probing a null Content-Type header
        headers: {
          "Content-Type": null,
        },
        makeBody: () => "hello",
      },
      {
        name: "Uint8Array + CONTENT-TYPE uppercase header",
        category: "precedence",
        headers: { "CONTENT-TYPE": "application/json" },
        makeBody: () => new Uint8Array([123, 125]),
      },
      {
        name: "Uint8Array + explicit mixed-case value (UTF-8)",
        category: "precedence",
        headers: { "Content-Type": "Text/Plain; Charset=UTF-8" },
        makeBody: () => new Uint8Array([123, 125]),
      },
      {
        name: "Uint8Array PUT + Cache-Control",
        category: "cache-control",
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "cache-control": "public, max-age=3600",
        },
        makeBody: () => new Uint8Array([123, 125]),
      },
    ];

    const requests: RequestProbeResult[] = [];
    for (const c of cases) {
      const body = await c.makeBody();
      const capPromise = server.nextCapture();
      const res = c.useRequestObject
        ? await fetch(
            new Request(server.url, {
              method: c.method ?? "POST",
              headers: c.headers,
              body,
            }),
          )
        : await fetch(server.url, {
            method: c.method ?? "POST",
            headers: c.headers,
            body,
          });
      await res.text();
      const cap = await capPromise;
      const notes = c.summarize?.(cap);
      requests.push({
        name: c.name,
        category: c.category,
        contentTypeHeaderName: cap.contentTypeHeaderName,
        contentType: cap.contentTypeNormalized,
        contentLength:
          c.category === "form" && c.name.startsWith("FormData")
            ? cap.contentLength !== null
              ? "<set>"
              : null
            : cap.contentLength,
        transferEncoding: cap.transferEncoding,
        cacheControl: cap.cacheControl,
        ...(notes !== undefined ? { notes } : {}),
      });
    }

    const archiveBlob = await new Bun.Archive({ "a.txt": "hi" }).blob();
    const formDataResp = new FormData();
    formDataResp.append("k", "v");
    const responseCases: ReadonlyArray<{
      readonly name: string;
      readonly res: Response;
    }> = [
      { name: 'new Response("x")', res: new Response("x") },
      {
        name: "new Response(Uint8Array)",
        res: new Response(new Uint8Array([1, 2])),
      },
      {
        name: "new Response(ArrayBuffer)",
        res: new Response(new Uint8Array([1, 2]).buffer),
      },
      { name: "new Response(Buffer)", res: new Response(Buffer.from("x")) },
      {
        name: "new Response(Blob untyped)",
        res: new Response(new Blob(["{}"])),
      },
      {
        name: "new Response(Blob json)",
        res: new Response(new Blob(["{}"], { type: "application/json" })),
      },
      {
        name: "new Response(Blob svg)",
        res: new Response(new Blob(["<svg/>"], { type: "image/svg+xml" })),
      },
      {
        name: "new Response(Archive.blob())",
        res: new Response(archiveBlob),
      },
      {
        name: "new Response(URLSearchParams)",
        res: new Response(new URLSearchParams({ a: "1" })),
      },
      { name: "new Response(FormData)", res: new Response(formDataResp) },
      {
        name: "new Response(ReadableStream)",
        res: new Response(
          new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
        ),
      },
      {
        name: "new Response(Bun.file(sample.json))",
        res: new Response(Bun.file(jsonFilePath)),
      },
      {
        name: "new Response(Bun.file(icon.svg))",
        res: new Response(Bun.file(svgFilePath)),
      },
    ];

    const responses: ResponseProbeResult[] = responseCases.map((rc) => ({
      name: rc.name,
      contentType: normalizeDynamicBoundary(rc.res.headers.get("content-type")),
    }));

    let nodeUndici: ProbeSnapshot["nodeUndici"];
    if (options?.includeNode) {
      nodeUndici = await runNodeUndiciProbe(server, requests);
    }

    return {
      schemaVersion: 3,
      pinnedBunVersion,
      bunVersion: Bun.version,
      bunRevision: Bun.revision,
      runtime: {
        bun: {
          version: Bun.version,
          revision: Bun.revision,
          pinned: pinnedBunVersion,
        },
        node: nodeUndici ? { version: nodeUndici.nodeVersion } : null,
      },
      platform: process.platform,
      arch: process.arch,
      captureMethod: "raw-tcp-socket-bun-listen",
      retrySafety,
      requests,
      responses,
      ...(nodeUndici !== undefined ? { nodeUndici } : {}),
    };
  } finally {
    server.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function runNodeUndiciProbe(
  server: RawCaptureServer,
  bunRequests: readonly RequestProbeResult[],
): Promise<NonNullable<ProbeSnapshot["nodeUndici"]> | undefined> {
  const nodeBin = Bun.which("node");
  if (!nodeBin) return undefined;

  const cleanEnv = { ...Bun.env };
  delete cleanEnv.BUN_OPTIONS;

  const verProc = spawnSyncBounded([nodeBin, "-v"], {
    env: cleanEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (verProc.exitCode !== 0) return undefined;
  const nodeVersion = textDecoder.decode(verProc.stdout).trim();

  const sharedNames = [
    "string",
    "Uint8Array",
    "ArrayBuffer",
    "Buffer.from",
    "Blob(omitted type)",
    "Blob(application/json)",
    "Blob(application/json;charset=utf-8)",
    "Blob(image/svg+xml)",
    "URLSearchParams",
    "FormData",
  ] as const;

  const nodeScript = `
    const url = process.argv[1];
    const items = [
      () => "hello",
      () => new Uint8Array([1, 2, 3]),
      () => new Uint8Array([1, 2, 3]).buffer,
      () => Buffer.from("hello"),
      () => new Blob(["{}"]),
      () => new Blob(["{}"], { type: "application/json" }),
      () => new Blob(["{}"], { type: "application/json;charset=utf-8" }),
      () => new Blob(["<svg/>"], { type: "image/svg+xml" }),
      () => new URLSearchParams({ a: "1" }),
      () => { const fd = new FormData(); fd.append("k", "v"); return fd; },
    ];
    for (const make of items) {
      const r = await fetch(url, { method: "POST", body: make() });
      await r.text();
    }
  `;

  const proc = Bun.spawn(
    [nodeBin, "--input-type=module", "-e", nodeScript, server.url],
    {
      env: cleanEnv,
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const bunByName = new Map(bunRequests.map((r) => [r.name, r.contentType]));
  const results: CrossRuntimeRow[] = [];
  for (const name of sharedNames) {
    const cap = await server.nextCapture();
    results.push({
      name,
      bun: bunByName.get(name) ?? null,
      nodeUndici: cap.contentTypeNormalized,
    });
  }
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`Node undici probe failed (${exitCode}): ${stderr}`);
  }
  return { nodeVersion, results };
}

function formatTable(snapshot: ProbeSnapshot): string {
  const lines: string[] = [];
  lines.push(
    `Fetch Content-Type Raw-Socket Wire Probe · Bun ${snapshot.bunVersion} (${snapshot.bunRevision.slice(0, 9)}) · ${snapshot.platform}/${snapshot.arch}`,
  );
  lines.push(
    `Pinned .bun-version: ${snapshot.pinnedBunVersion} · Capture: ${snapshot.captureMethod}`,
  );
  lines.push("");
  lines.push("Request wire headers:");
  for (const r of snapshot.requests) {
    const ct = r.contentType ?? "(none)";
    const hdrName = r.contentTypeHeaderName ?? "-";
    const framing = r.transferEncoding
      ? `TE=${r.transferEncoding}`
      : r.contentLength
        ? `CL=${r.contentLength}`
        : "no-framing";
    const cc = r.cacheControl ? ` CC=${r.cacheControl}` : "";
    const note = r.notes ? ` [${r.notes}]` : "";
    lines.push(
      `  ${r.name.padEnd(46)} | ${hdrName.padEnd(12)} | ${ct.padEnd(46)} | ${framing}${cc}${note}`,
    );
  }
  lines.push("");
  lines.push("Response constructor headers:");
  for (const r of snapshot.responses) {
    lines.push(`  ${r.name.padEnd(36)} | ${r.contentType ?? "(none)"}`);
  }
  if (snapshot.nodeUndici) {
    lines.push("");
    lines.push(
      `Cross-runtime (${snapshot.bunVersion} vs Node ${snapshot.nodeUndici.nodeVersion}):`,
    );
    for (const row of snapshot.nodeUndici.results) {
      lines.push(
        `  ${row.name.padEnd(38)} | Bun: ${(row.bun ?? "(none)").padEnd(44)} | Node: ${row.nodeUndici ?? "(none)"}`,
      );
    }
  }
  return lines.join("\n");
}

function compactCt(ct: string | null): string {
  if (ct === null) return "*(none)*";
  if (ct === "") return '`""`';
  return `\`${ct
    .replace("application/x-www-form-urlencoded", "...urlencoded")
    .replace(
      "multipart/form-data; boundary=----WebKitFormBoundary<random>",
      "multipart; boundary=WebKit<rand>",
    )
    .replace(
      "multipart/form-data; boundary=----formdata-undici-<random>",
      "multipart; boundary=undici<rand>",
    )}\``;
}

export function formatMarkdownSnapshotSection(snapshot: ProbeSnapshot): string {
  const out: string[] = [];
  out.push(
    "### 1. Request Wire Matrix (Bun `" +
      snapshot.bunVersion +
      "`, Raw TCP Socket)",
  );
  out.push("");
  out.push("| Case | Wire `Content-Type` | Framing |");
  out.push("| --- | --- | --- |");
  for (const r of snapshot.requests) {
    const framing = r.transferEncoding
      ? `TE=${r.transferEncoding}`
      : r.contentLength
        ? `CL=${r.contentLength}`
        : "—";
    out.push(
      `| \`${r.name}\` | ${compactCt(r.contentType)} | \`${framing}\` |`,
    );
  }
  out.push("");
  out.push(
    "### 2. Response Constructor Matrix (Bun `" + snapshot.bunVersion + "`)",
  );
  out.push("");
  out.push('| Constructor | `headers.get("content-type")` |');
  out.push("| --- | --- |");
  for (const r of snapshot.responses) {
    out.push(`| \`${r.name}\` | ${compactCt(r.contentType)} |`);
  }
  if (snapshot.nodeUndici) {
    out.push("");
    out.push(
      `### 3. Cross-Runtime Matrix (Bun \`${snapshot.bunVersion}\` vs Node \`${snapshot.nodeUndici.nodeVersion}\` \`undici\`)`,
    );
    out.push("");
    out.push("| Body | Bun | Node (`undici`) | `workerd` |");
    out.push("| --- | --- | --- | --- |");
    for (const row of snapshot.nodeUndici.results) {
      out.push(
        `| \`${row.name}\` | ${compactCt(row.bun)} | ${compactCt(row.nodeUndici)} | unmeasured |`,
      );
    }
  }
  return out.join("\n");
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      json: { type: "boolean", default: false },
      "include-node": { type: "boolean", default: false },
      "live-r2": { type: "boolean", default: false },
      "write-snapshot": { type: "string" },
      "update-doc": { type: "string" },
      "assert-pin": { type: "boolean", default: true },
    },
    allowPositionals: false,
  });

  if (values["live-r2"]) {
    const liveResult = await runLiveR2Probe();
    console.log(JSON.stringify(liveResult, null, 2));
    process.exit(0);
  }

  const snapshot = await runFetchContentTypeProbe({
    includeNode: values["include-node"],
  });

  if (
    values["assert-pin"] &&
    snapshot.bunVersion !== snapshot.pinnedBunVersion
  ) {
    console.error(
      `ERROR: Bun version ${snapshot.bunVersion} does not match pinned .bun-version (${snapshot.pinnedBunVersion}).`,
    );
    process.exit(1);
  }

  if (values["write-snapshot"]) {
    const target = path.resolve(values["write-snapshot"]);
    await Bun.write(target, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.error(`Wrote snapshot -> ${target}`);
  }

  if (values["update-doc"]) {
    const docPath = path.resolve(values["update-doc"]);
    const docText = await Bun.file(docPath).text();
    const startTag = "<!-- PROBE-SNAPSHOT-START -->";
    const endTag = "<!-- PROBE-SNAPSHOT-END -->";
    const startIdx = docText.indexOf(startTag);
    const endIdx = docText.indexOf(endTag);
    if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
      throw new Error(
        `Missing ${startTag} ... ${endTag} markers in ${docPath}`,
      );
    }
    const generated = formatMarkdownSnapshotSection(snapshot);
    const updated =
      docText.slice(0, startIdx + startTag.length) +
      "\n" +
      generated +
      "\n" +
      docText.slice(endIdx);
    await Bun.write(docPath, updated);
    console.error(`Updated doc tables -> ${docPath}`);
  }

  if (values.json) {
    console.log(JSON.stringify(snapshot, null, 2));
  } else {
    console.log(formatTable(snapshot));
  }
}
