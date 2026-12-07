/**
 * @file lib/compression_stream.ts
 * @description Streaming compression over the Web `CompressionStream` / `DecompressionStream` with
 * Bun's `CompressionFormat` (`"gzip" | "deflate" | "deflate-raw" | "brotli" | "zstd"`).
 *
 * Measured on Bun 1.4.5+a7733435c: every `CompressionFormat` member, `"zstd"` and `"brotli"`
 * included, constructs and roundtrips through the stream pair; the constructor's second argument
 * is Bun's `{ highWaterMark, level }` strategy (`level` is 1-22 for zstd, 0-11 for brotli, 0-9 for
 * the zlib formats), and `@types/bun@1.4.5` types both constructors with `Bun.CompressionFormat`,
 * so no `as never` cast is needed. The output is a real stream: the first compressed chunk is
 * readable while the source is still producing, so a producer's memory is bounded by the stream's
 * `highWaterMark`, not by the payload.
 *
 * Boundaries that stay buffered on purpose: `Bun.gzipSync` / `Bun.zstdCompressSync` (synchronous by
 * contract) and `Bun.Archive` (`ArchiveCompression` is `"gzip"` only and `Archive` yields its bytes
 * whole), so a tarball built by `Bun.Archive` cannot be zstd-streamed without changing its wire
 * format; `src/lib/udp_archive_blob.ts` and `lib/eod_archive.ts` keep their documented `.tar.gz`.
 */
import type { BufferSource, CompressionFormat } from "bun";

export class StreamCompression {
  /** Every format Bun's streams accept, in `@types/bun` order. */
  static readonly FORMATS: readonly CompressionFormat[] = [
    "gzip",
    "deflate",
    "deflate-raw",
    "brotli",
    "zstd",
  ];

  /** Narrow an untrusted string (a header, a CLI flag, a file extension) to a `CompressionFormat`. */
  static isFormat(value: string): value is CompressionFormat {
    return (StreamCompression.FORMATS as readonly string[]).includes(value);
  }

  /** Whether this runtime constructs a `DecompressionStream` for `format` (the constructor throws if not). */
  static supports(format: CompressionFormat): boolean {
    try {
      new DecompressionStream(format);
      return true;
    } catch {
      // ignore: DecompressionStream feature probe returns false when format is unsupported
      return false;
    }
  }

  /** Compress `source` chunk by chunk; `level` is the format's own scale and defaults to Bun's. */
  static compress(
    source: ReadableStream<BufferSource>,
    format: CompressionFormat,
    level?: number,
  ): ReadableStream<Uint8Array> {
    const stream =
      level === undefined
        ? new CompressionStream(format)
        : new CompressionStream(format, { level });
    return source.pipeThrough(stream);
  }

  /** Decompress `source` chunk by chunk. */
  static decompress(
    source: ReadableStream<BufferSource>,
    format: CompressionFormat,
  ): ReadableStream<Uint8Array> {
    return source.pipeThrough(new DecompressionStream(format));
  }

  /**
   * Compress `source` into `path` without holding the compressed bytes: each chunk goes to the file
   * sink as it is produced (awaiting the sink's own backpressure). Returns the number of compressed bytes written.
   */
  static async compressToFile(
    path: string,
    source: ReadableStream<BufferSource>,
    format: CompressionFormat,
    level?: number,
  ): Promise<number> {
    const sink = Bun.file(path).writer();
    let written = 0;
    try {
      for await (const chunk of StreamCompression.compress(
        source,
        format,
        level,
      )) {
        await sink.write(chunk);
        written += chunk.byteLength;
      }
    } finally {
      await sink.end();
    }
    return written;
  }
}
