import type { ListAgentsByAgentEnvelope } from "./f402_list_agents_by_agent.ts";
import { StreamCompression } from "./compression_stream.ts";

/** At-rest zstd packing of a hierarchy capture envelope (see Bun Utils — `Bun.zstdCompress`). */
export class CaptureEnvelopePack {
  /** Zstd level for at-rest capture (Bun's `CompressionStream("zstd")` default is 3). */
  static readonly DEFAULT_LEVEL = 6;

  static #encode(envelope: ListAgentsByAgentEnvelope): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(JSON.stringify(envelope));
  }

  /** Async zstd pack that returns the whole frame in memory (`Bun.zstdCompress`). */
  static async pack(
    envelope: ListAgentsByAgentEnvelope,
    level = CaptureEnvelopePack.DEFAULT_LEVEL,
  ): Promise<Uint8Array> {
    return Bun.zstdCompress(CaptureEnvelopePack.#encode(envelope), { level });
  }

  /**
   * Stream the zstd frame to `path` through `CompressionStream("zstd")`: compressed chunks go to
   * disk as they are produced instead of being held as one buffer. The file is a standard zstd
   * frame, readable by `Bun.zstdDecompress` and `DecompressionStream("zstd")`. Returns the bytes
   * written.
   */
  static async writeFile(
    path: string,
    envelope: ListAgentsByAgentEnvelope,
    level = CaptureEnvelopePack.DEFAULT_LEVEL,
  ): Promise<number> {
    const source = new Blob([CaptureEnvelopePack.#encode(envelope)]).stream();
    return StreamCompression.compressToFile(path, source, "zstd", level);
  }
}
