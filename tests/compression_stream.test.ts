/**
 * `CompressionFormat` and `CompressionStream("zstd" | "brotli")` on Bun 1.4.5: the stream pair
 * roundtrips every format, the zstd output is a real stream (first chunk before the source ends) at
 * the requested level, a streamed file is a standard frame for `Bun.zstdDecompress`, and the repo's
 * format types are Bun's own.
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  expectTypeOf,
  test,
} from "bun:test";
import type { CompressionFormat } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StreamCompression } from "../lib/compression_stream.ts";
import type { DeskCompression } from "../lib/desk-parser.ts";
import { CaptureEnvelopePack } from "../lib/f402_hierarchy_pack.ts";
import type { ListAgentsByAgentEnvelope } from "../lib/f402_list_agents_by_agent.ts";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "compression-stream-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Compressible, non-trivial bytes: a repeating ramp with a noisy stripe per 4 KiB. */
function sample(byteLength: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) bytes[i] = (i * 7) % 251;
  for (let at = 0; at < byteLength; at += 4096) {
    bytes[at] = (at / 4096) & 0xff;
  }
  return bytes;
}

/** A source that yields `chunks` pieces of `size` bytes, counting how many were pulled. */
function countingSource(chunks: number, size: number) {
  const state = { pulled: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (state.pulled >= chunks) {
          controller.close();
          return;
        }
        const chunk = sample(size);
        chunk[0] = state.pulled & 0xff;
        state.pulled += 1;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  return { state, stream };
}

describe("CompressionFormat", () => {
  test("is Bun's union, and the desk wire compression is the same type", () => {
    expectTypeOf<CompressionFormat>().toEqualTypeOf<
      "gzip" | "deflate" | "deflate-raw" | "brotli" | "zstd"
    >();
    expectTypeOf<DeskCompression>().toEqualTypeOf<CompressionFormat>();
    const expected: CompressionFormat[] = [
      "brotli",
      "deflate",
      "deflate-raw",
      "gzip",
      "zstd",
    ];
    expect([...StreamCompression.FORMATS].sort()).toEqual(expected);
  });

  test("isFormat narrows strings and rejects everything else", () => {
    for (const format of StreamCompression.FORMATS) {
      expect(StreamCompression.isFormat(format)).toBe(true);
    }
    for (const bad of ["", "GZIP", "lz4", "none", "br", "zstd "]) {
      expect(StreamCompression.isFormat(bad)).toBe(false);
    }
  });

  test("this runtime constructs a stream for every format, zstd and brotli included", () => {
    for (const format of StreamCompression.FORMATS) {
      expect(StreamCompression.supports(format)).toBe(true);
      expect(() => new CompressionStream(format)).not.toThrow();
    }
    expect(StreamCompression.supports("lz4" as CompressionFormat)).toBe(false);
  });
});

describe("StreamCompression roundtrip", () => {
  test("every format roundtrips a multi-chunk stream", async () => {
    const original = sample(1_500_000);
    for (const format of StreamCompression.FORMATS) {
      const source = new Blob([original]).stream();
      const packed = StreamCompression.compress(source, format);
      const restored = await new Response(
        StreamCompression.decompress(packed, format),
      ).bytes();
      expect(restored.byteLength, format).toBe(original.byteLength);
      expect(Buffer.compare(restored, original), format).toBe(0);
    }
  });

  test("zstd output is a standard frame for Bun.zstdDecompress, and Bun.zstdCompress output streams back", async () => {
    const original = sample(600_000);
    const viaStream = await new Response(
      StreamCompression.compress(new Blob([original]).stream(), "zstd"),
    ).bytes();
    expect(Buffer.compare(await Bun.zstdDecompress(viaStream), original)).toBe(
      0,
    );

    const viaBun = await Bun.zstdCompress(original);
    const restored = await new Response(
      StreamCompression.decompress(new Blob([viaBun]).stream(), "zstd"),
    ).bytes();
    expect(Buffer.compare(restored, original)).toBe(0);
  });

  test("brotli roundtrips through the stream pair and Bun's own gunzip rejects it", async () => {
    const original = new TextEncoder().encode("brotli ".repeat(40_000));
    const packed = await new Response(
      StreamCompression.compress(new Blob([original]).stream(), "brotli", 4),
    ).bytes();
    expect(packed.byteLength).toBeLessThan(original.byteLength / 20);
    const restored = await new Response(
      StreamCompression.decompress(new Blob([packed]).stream(), "brotli"),
    ).text();
    expect(restored).toBe("brotli ".repeat(40_000));
    expect(() => Bun.gunzipSync(packed.slice())).toThrow();
  });
});

describe("zstd really streams", () => {
  test("the first compressed chunk is readable while the source is still producing", async () => {
    const { state, stream } = countingSource(64, 256 * 1024);
    const reader = StreamCompression.compress(stream, "zstd", 3).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value?.byteLength).toBeGreaterThan(0);
    // 64 chunks (16 MiB) exist; the pipe has pulled only a few of them to emit the first output.
    expect(state.pulled).toBeLessThan(64);
    let chunks = 1;
    let bytes = first.value?.byteLength ?? 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks += 1;
      bytes += next.value.byteLength;
    }
    expect(state.pulled).toBe(64);
    expect(chunks).toBeGreaterThan(1);
    expect(bytes).toBeGreaterThan(0);
  });

  test("the level argument changes the frame and every level still decodes", async () => {
    const original = sample(2_000_000);
    const sizes = new Map<number, number>();
    for (const level of [1, 3, 19]) {
      const packed = await new Response(
        StreamCompression.compress(
          new Blob([original]).stream(),
          "zstd",
          level,
        ),
      ).bytes();
      sizes.set(level, packed.byteLength);
      expect(Buffer.compare(await Bun.zstdDecompress(packed), original)).toBe(
        0,
      );
    }
    expect(sizes.size).toBe(3);
    expect(sizes.get(19)!).toBeLessThanOrEqual(sizes.get(1)!);
  });

  test("a corrupt zstd stream errors the reader instead of yielding bytes", async () => {
    const bogus = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])]).stream();
    await expect(
      new Response(StreamCompression.decompress(bogus, "zstd")).bytes(),
    ).rejects.toThrow();
  });
});

describe("compressToFile", () => {
  test("writes a standard zstd file chunk by chunk and reports the compressed size", async () => {
    const file = path.join(dir, "stream.zst");
    const { state, stream } = countingSource(16, 128 * 1024);
    const written = await StreamCompression.compressToFile(
      file,
      stream,
      "zstd",
      6,
    );
    expect(state.pulled).toBe(16);
    expect(written).toBe(Bun.file(file).size);
    const restored = await Bun.zstdDecompress(await Bun.file(file).bytes());
    expect(restored.byteLength).toBe(16 * 128 * 1024);
    const expected = new Uint8Array(16 * 128 * 1024);
    for (let i = 0; i < 16; i++) {
      const chunk = sample(128 * 1024);
      chunk[0] = i & 0xff;
      expected.set(chunk, i * 128 * 1024);
    }
    expect(Buffer.compare(restored, expected)).toBe(0);
  });
});

describe("CaptureEnvelopePack", () => {
  const envelope = {
    agents: Array.from({ length: 2000 }, (_, i) => ({
      id: `agent-${i}`,
      parent: i === 0 ? null : `agent-${Math.floor(i / 10)}`,
    })),
  } as unknown as ListAgentsByAgentEnvelope;

  test("the streamed file and the buffered pack decode to the same JSON", async () => {
    const file = path.join(dir, "envelope.zst");
    const written = await CaptureEnvelopePack.writeFile(file, envelope);
    expect(written).toBeGreaterThan(0);
    const fromFile = new TextDecoder().decode(
      await Bun.zstdDecompress(await Bun.file(file).bytes()),
    );
    const fromBuffer = new TextDecoder().decode(
      await Bun.zstdDecompress(await CaptureEnvelopePack.pack(envelope)),
    );
    expect(fromFile).toBe(JSON.stringify(envelope));
    expect(fromBuffer).toBe(fromFile);
  });

  test("the default level is 6 and both paths accept an explicit level", async () => {
    expect(CaptureEnvelopePack.DEFAULT_LEVEL).toBe(6);
    const file = path.join(dir, "envelope-l1.zst");
    await CaptureEnvelopePack.writeFile(file, envelope, 1);
    const packed = await CaptureEnvelopePack.pack(envelope, 1);
    expect(packed.byteLength).toBeGreaterThan(0);
    expect(Bun.file(file).size).toBeGreaterThan(0);
  });
});
