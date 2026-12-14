/**
 * R2 transport implementations for the LinePros docs registry.
 *
 * `createLineProsDocsR2Transport` adapts the repo's signed `R2S3Client` to the
 * `R2CasTransport` contract used by `ingestLineProsLibraryToR2` (conditional PUT on the manifest,
 * unconditional content-addressed chunk writes, HEAD for ETag + generation).
 *
 * `createMemoryR2CasTransport` is the in-memory twin: it mirrors the same CAS semantics (412 on
 * stale/missing If-Match, 412 on If-None-Match when a manifest exists) and lets the CLI run
 * `--dry-run` without R2 credentials. Tests drive both.
 */

import { R2PreconditionFailedError } from "../../../../lib/r2_s3_client.ts";
import type { R2CasTransport } from "./linepros_docs_r2_ingest.ts";

/** Structural subset of R2S3Client the ingest needs; a fake satisfies it in tests. */
export interface LineProsS3Client {
  headEtag(key: string): Promise<string | null>;
  file(key: string): { text(): Promise<string> };
  write(
    key: string,
    data: Uint8Array | string,
    options?: { readonly type?: string },
  ): Promise<number>;
  writeWithMetadata(
    key: string,
    data: Uint8Array | string,
    options?: {
      readonly type?: string;
      readonly ifMatch?: string;
      readonly ifNoneMatch?: string;
    },
  ): Promise<number>;
}

function isPreconditionFailure(error: unknown): boolean {
  if (error instanceof R2PreconditionFailedError) return true;
  if (typeof error === "object" && error !== null) {
    if (Reflect.get(error, "status") === 412) return true;
    // Only explicit precondition wording counts; a bare "412" substring could be a byte
    // count, port, or URL and must not be relabeled as a CAS conflict.
    const message = error instanceof Error ? error.message : "";
    if (/precondition/i.test(message)) return true;
  }
  return false;
}

function manifestGeneration(text: string): number | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      const value = Reflect.get(parsed, "generationU32");
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
        return value >>> 0;
      }
    }
  } catch {
    // ignore: the caller reports an unparsable manifest as unreadable
  }
  return null;
}

/** Adapts the signed R2 S3 client; a 412 surfaces as an error the ingest retry loop recognizes. */
export function createLineProsDocsR2Transport(
  s3: LineProsS3Client,
): R2CasTransport {
  return {
    async headManifest(key) {
      const etag = await s3.headEtag(key);
      if (etag === null) return { etag: null, generationU32: 0 };
      // An existing manifest whose body cannot be read must NOT read as generation 0: that
      // would let a transient GET failure / unreadable body overwrite generation N with 1
      // using the current ETag. Propagate the failure so the ingest aborts instead.
      const text = await s3.file(key).text();
      const generationU32 = manifestGeneration(text);
      if (generationU32 === null) {
        throw new Error(
          `manifest ${key} exists (etag ${etag}) but has no readable generationU32`,
        );
      }
      return { etag, generationU32 };
    },
    async putChunk(chunkKey, bytes) {
      await s3.write(chunkKey, bytes, { type: "application/octet-stream" });
    },
    async putManifestCas(manifestKey, bodyBytes, ifMatchEtag) {
      try {
        await s3.writeWithMetadata(manifestKey, bodyBytes, {
          type: "application/json",
          ...(ifMatchEtag === null
            ? { ifNoneMatch: "*" }
            : { ifMatch: ifMatchEtag }),
        });
      } catch (error) {
        if (isPreconditionFailure(error)) {
          throw new Error(`412 PreconditionFailed: ${manifestKey}`, {
            cause: error,
          });
        }
        throw error;
      }
      const etag = await s3.headEtag(manifestKey);
      if (etag === null) {
        throw new Error(
          `manifest ${manifestKey} written but its ETag is unreadable`,
        );
      }
      return { etag };
    },
    async readManifest(manifestKey) {
      try {
        return await s3.file(manifestKey).text();
      } catch {
        // ignore: a missing or unreadable manifest is treated as absent for the skip check
        return null;
      }
    },
  };
}

export interface MemoryR2CasState {
  readonly chunks: Map<string, Uint8Array>;
  manifestKey: string | null;
  manifestBytes: Uint8Array | null;
  etag: string | null;
  generationU32: number;
}

/** In-memory transport with the same CAS semantics; used by CLI --dry-run and tests. */
export function createMemoryR2CasTransport(): {
  readonly transport: R2CasTransport;
  readonly state: MemoryR2CasState;
} {
  const state: MemoryR2CasState = {
    chunks: new Map(),
    manifestKey: null,
    manifestBytes: null,
    etag: null,
    generationU32: 0,
  };
  const transport: R2CasTransport = {
    async headManifest(key) {
      if (key !== state.manifestKey) return { etag: null, generationU32: 0 };
      return { etag: state.etag, generationU32: state.generationU32 };
    },
    async putChunk(chunkKey, bytes) {
      state.chunks.set(chunkKey, new Uint8Array(bytes));
    },
    async putManifestCas(manifestKey, bodyBytes, ifMatchEtag) {
      const currentEtag = manifestKey === state.manifestKey ? state.etag : null;
      if (ifMatchEtag !== currentEtag) {
        throw new Error(`412 PreconditionFailed: ${manifestKey}`);
      }
      const generation = manifestGeneration(
        new TextDecoder().decode(bodyBytes),
      );
      if (generation === null) {
        throw new Error(
          `memory manifest ${manifestKey} has no readable generationU32`,
        );
      }
      state.manifestKey = manifestKey;
      state.manifestBytes = new Uint8Array(bodyBytes);
      state.generationU32 = generation;
      state.etag = `"mem-${generation}"`;
      return { etag: state.etag };
    },
    async readManifest(manifestKey) {
      if (manifestKey !== state.manifestKey || state.manifestBytes === null) {
        return null;
      }
      return new TextDecoder().decode(state.manifestBytes);
    },
  };
  return { transport, state };
}
