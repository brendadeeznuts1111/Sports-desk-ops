/**
 * @file tests/bun_s3file_contract.test.ts
 * @description Exercises S3File laziness, Blob-relative reads, ranges, static methods and s3://
 * against a localhost S3-shaped server. No external traffic or credentials.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

interface Observed {
  readonly method: string;
  readonly path: string;
  readonly range: string | null;
}

const requests: Observed[] = [];
const objects = new Map<string, { body: Uint8Array; type: string }>([
  [
    "hello",
    { body: new TextEncoder().encode("hello world"), type: "text/plain" },
  ],
  [
    "json",
    { body: new TextEncoder().encode('{"a":1}'), type: "application/json" },
  ],
  [
    "utf16",
    {
      body: Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from("hi", "utf16le"),
      ]),
      type: "text/plain",
    },
  ],
  [
    "utf8bom",
    {
      body: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hi")]),
      type: "text/plain",
    },
  ],
]);

let server: ReturnType<typeof Bun.serve>;
let creds: {
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly endpoint: string;
};

const LIST_XML = `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>b</Name><Prefix></Prefix><IsTruncated>false</IsTruncated><Contents><Key>hello</Key><LastModified>2025-01-07T00:19:10.000Z</LastModified><ETag>"e1"</ETag><Size>11</Size><StorageClass>STANDARD</StorageClass></Contents><MaxKeys>1000</MaxKeys><KeyCount>1</KeyCount></ListBucketResult>`;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname);
      requests.push({
        method: request.method,
        path,
        range: request.headers.get("range"),
      });

      if (url.searchParams.has("list-type")) {
        return new Response(LIST_XML, {
          headers: { "content-type": "application/xml" },
        });
      }
      const key = path.split("/").pop() ?? "";
      if (request.method === "PUT") {
        objects.set(key, {
          body: new Uint8Array(await request.arrayBuffer()),
          type: "application/octet-stream",
        });
        return new Response(null, { status: 200, headers: { etag: '"e1"' } });
      }
      if (request.method === "DELETE")
        return new Response(null, { status: 204 });
      if (key === "missing") return new Response(null, { status: 404 });
      const object = objects.get(key);
      if (object === undefined) return new Response(null, { status: 404 });
      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": String(object.body.length),
            "content-type": object.type,
            etag: '"e1"',
            "last-modified": "Tue, 07 Jan 2025 00:19:10 GMT",
          },
        });
      }
      const range = request.headers.get("range");
      if (range !== null) {
        const match = /bytes=(\d+)-(\d*)/.exec(range);
        const start = Number(match?.[1] ?? 0);
        const end = match?.[2] ? Number(match[2]) : object.body.length - 1;
        return new Response(object.body.subarray(start, end + 1), {
          status: 206,
          headers: {
            "content-range": `bytes ${start}-${end}/${object.body.length}`,
            "content-type": object.type,
          },
        });
      }
      return new Response(object.body, {
        status: 200,
        headers: { "content-type": object.type },
      });
    },
  });
  creds = {
    bucket: "b",
    accessKeyId: "a",
    secretAccessKey: "s",
    endpoint: `http://127.0.0.1:${server.port}`,
  };
});

afterAll(() => {
  server.stop(true);
});

function client(): Bun.S3Client {
  return new Bun.S3Client(creds);
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("S3File — lazy Blob and localhost reads", () => {
  test("construction and slice are lazy; slice reads a Range", async () => {
    requests.length = 0;
    const file = client().file("hello");
    expect(requests).toHaveLength(0);
    expect(Number.isNaN(file.size)).toBe(true);

    const partial = file.slice(0, 5);
    expect(requests).toHaveLength(0);
    expect(partial).toBeInstanceOf(Blob);
    expect(typeof (partial as unknown as { exists?: unknown }).exists).toBe(
      "function",
    );
    expect(new TextDecoder().decode(await partial.bytes())).toBe("hello");
    expect(requests).toEqual([
      { method: "GET", path: "/b/hello", range: "bytes=0-4" },
    ]);
  });

  test("text, json, arrayBuffer and stream use the object body", async () => {
    const file = client().file("json");
    expect(await file.text()).toBe('{"a":1}');
    expect(await file.json()).toEqual({ a: 1 });
    expect(new TextDecoder().decode(await file.arrayBuffer())).toBe('{"a":1}');
    expect(await new Response(file.stream()).text()).toBe('{"a":1}');
    // The docs say an S3File works as a Blob/Response body. On 1.4.5 the Blob path
    // reads as empty (its size is NaN); stream() is the working bridge.
    expect(await new Response(file).text()).toBe("");
  });

  test("exists, stat, delete and unlink map to HEAD and DELETE", async () => {
    requests.length = 0;
    const file = client().file("hello");
    expect(await file.exists()).toBe(true);
    const stat = await file.stat();
    expect(stat.size).toBe(11);
    expect(stat.etag).toBe('"e1"');
    expect(stat.type).toBe("text/plain");
    await file.unlink();
    await file.delete();
    expect(requests.map((request) => request.method)).toEqual([
      "HEAD",
      "HEAD",
      "DELETE",
      "DELETE",
    ]);
  });

  test("static methods use the same operation surface", async () => {
    const exists = await Bun.S3Client.exists("hello", creds);
    const size = await Bun.S3Client.size("hello", creds);
    const stat = await Bun.S3Client.stat("hello", creds);
    const list = await Bun.S3Client.list(null, creds);
    expect(exists).toBe(true);
    expect(size).toBe(11);
    expect(stat.etag).toBe('"e1"');
    expect(list.contents?.[0]?.key).toBe("hello");
    await Bun.S3Client.write("written", "abc", creds);
    expect(await client().file("written").text()).toBe("abc");
    await Bun.S3Client.unlink("written", creds);
  });

  test("s3:// works with fetch and Bun.file using explicit credentials", async () => {
    const response = await fetch("s3://b/hello", {
      s3: creds,
    } as RequestInit & { s3: typeof creds });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello world");

    const file = Bun.file("s3://b/hello", creds as never);
    expect(await file.text()).toBe("hello world");
  });

  test("s3:// fetch and Bun.file use S3_* env when no options are passed", async () => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      S3_ACCESS_KEY_ID: "a",
      S3_SECRET_ACCESS_KEY: "s",
      S3_BUCKET: "b",
      S3_ENDPOINT: creds.endpoint,
      S3_REGION: "us-east-1",
    };
    const proc = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        'const r = await fetch("s3://b/hello"); console.log("fetch", r.status, await r.text()); const f = Bun.file("s3://b/hello"); console.log("file", await f.text());',
      ],
      { cwd: process.cwd(), env, stdout: "pipe", stderr: "pipe" },
    );
    const timer = setTimeout(() => proc.kill(), 10_000);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("fetch 200 hello world");
    expect(stdout).toContain("file hello world");
  });

  test("Bun.file takes direct credentials; the {s3} wrapper is not accepted", async () => {
    const direct = Bun.file("s3://b/hello", creds as never);
    expect(await direct.text()).toBe("hello world");

    const wrapped = Bun.file("s3://b/hello", { s3: creds } as never);
    const error = (await captureRejection(wrapped.text())) as Error & {
      code?: string;
    };
    expect(error.name).toBe("S3Error");
    expect(error.code).toBe("ERR_S3_MISSING_CREDENTIALS");
  });

  test("UTF-16 and UTF-8 BOMs are handled on text reads", async () => {
    expect(await client().file("utf16").text()).toBe("hi");
    expect(await client().file("utf8bom").text()).toBe("hi");
  });
});
