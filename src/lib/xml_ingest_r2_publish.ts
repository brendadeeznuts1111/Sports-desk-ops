/**
 * @file src/lib/xml_ingest_r2_publish.ts
 * @description The one R2 snapshot publisher for normalized XML ingest (`sportsdesk-ops-reports`).
 *
 * The shipped `xml-parse` run calls `publishXmlIngestSnapshotToR2`, so the function below owns
 * the only xml-ingest manifest-body construction and the only conditional-PUT (If-Match) CAS
 * path. The unit test drives it through a fake client and the CLI e2e test drives it through
 * `createXmlIngestR2Client` against a mock S3 endpoint: tested path === shipped path.
 *
 * Archive contract (R2 is the immutable audit/replay archive):
 * - Chunks (`chunks/<sha256>.bin`, `chunks/soa/<sha256>.bin`) and generations are written once,
 *   with `If-None-Match: *` and `x-amz-meta-sha256` / `x-amz-meta-trace-id`. Nothing here deletes
 *   or overwrites an archived object.
 * - A 412 on a content-addressed chunk means it is already archived; the existing bytes are read
 *   back and must hash to the key, otherwise the run fails closed.
 * - A 412 on a generation is accepted only when the stored body is this run's own earlier write
 *   (same generation, merkle root and `prev_generation_key`, e.g. after a rejected CAS); its body
 *   becomes the manifest, so the manifest never points at a generation it did not describe.
 * - Every generation names its predecessor (`prev_generation_key`), so replay walks the chain
 *   from the manifest head without listing the bucket.
 */

import { BRIDGE_R2_SINK_SPECS } from "../../lib/r2_manifest_cas.ts";
import {
  R2PreconditionFailedError,
  type R2S3Client,
} from "../../lib/r2_s3_client.ts";
import type { TraceId } from "../../lib/trace_id.ts";

/** Canonical xml-ingest sink spec (bucket / manifest key / generation prefix SSOT). */
export const XML_INGEST_SINK = BRIDGE_R2_SINK_SPECS["xml-ingest"];

/** Metadata stored on every immutable object (`x-amz-meta-sha256`, `x-amz-meta-trace-id`). */
export interface XmlIngestImmutableMetadata {
  readonly sha256: string;
  readonly "trace-id": string;
}

export interface XmlIngestR2Client {
  /** Create-only PUT (`If-None-Match: *`); `"exists"` when the key is already present. */
  writeImmutable(
    key: string,
    data: string | Uint8Array,
    opts: {
      readonly type: string;
      readonly metadata: XmlIngestImmutableMetadata;
    },
  ): Promise<"written" | "exists">;
  /** The stored object bytes (used to verify an already-archived key). */
  readBytes(key: string): Promise<Uint8Array>;
  fetch(key: string, init: XmlIngestR2ManifestPut): Promise<Response>;
}

/** The publisher's only mutable request: the conditional manifest PUT. */
export interface XmlIngestR2ManifestPut {
  readonly method: "PUT";
  readonly headers: {
    readonly "Content-Type": string;
    readonly "If-Match"?: string;
    readonly "If-None-Match"?: string;
  };
  readonly body: string;
}

export interface XmlIngestSnapshotPublishInput {
  readonly client: XmlIngestR2Client;
  readonly prevManifestETag: string;
  readonly nextGenerationU32: number;
  /** Key of the generation the current manifest points at; `null` for the first ingest. */
  readonly prevGenerationKey: string | null;
  /** Run-scoped trace id, recorded in every body and in object metadata. */
  readonly traceId: TraceId;
  readonly watermarkCursor: string;
  readonly dataWindowMaxEpochMs: number;
  /** Canonical XML chunk bytes; the CLI serializer is the single owner of that shape. */
  readonly canonicalXmlBytes: Uint8Array;
  /** Rows hydrated into the chunk — recorded in the manifest (`row_count`). */
  readonly rowCount: number;
  /** Rows with an explicit UNKNOWN line — recorded in the manifest (`line_unknown_count`). */
  readonly lineUnknownCount?: number | undefined;
  /** Rows whose event id column is 0 (absent or unparseable `@id`) — `missing_event_id_count`. */
  readonly missingEventIdCount?: number | undefined;
  /** Pre-hydrated SoA sidecar bytes, archived as `chunks/soa/<sha256>.bin` when present. */
  readonly soaSidecarBytes?: Uint8Array | undefined;
  /** `--dry-run`: compute the snapshot without writing, ignoring the CAS entirely. */
  readonly dryRun?: boolean | undefined;
}

export interface XmlIngestSnapshotPublishResult {
  readonly merkleRootSha256: string;
  readonly r2PublishedAtEpochMs: number;
  readonly generationKey: string;
  readonly prevGenerationKey: string | null;
  readonly chunkKey: string;
  readonly soaChunkKey: string | null;
  readonly traceId: TraceId;
  /** The chunk key already held these exact bytes (verified by SHA-256). */
  readonly chunkAlreadyArchived: boolean;
  /**
   * The generation key already held this run's body (an earlier write whose CAS was rejected);
   * the manifest then carries that earlier body, including its `trace_id` and publish time.
   */
  readonly generationReused: boolean;
}

/** Generation object key for `generationU32` over chunk `merkleRootSha256`. */
export function xmlIngestGenerationKey(
  generationU32: number,
  merkleRootSha256: string,
): string {
  return `${XML_INGEST_SINK.generationPrefix}/gen-${generationU32}-${merkleRootSha256.slice(0, 16)}`;
}

/**
 * The generation key a manifest body points at: its `generation_key`, else the key derived from
 * `generation_u32` + `merkle_root_sha256` (bodies written before the field existed). `null` for the
 * pre-first-ingest placeholder or a body without those fields.
 */
export function previousXmlIngestGenerationKey(manifest: {
  readonly generation_u32?: unknown;
  readonly merkle_root_sha256?: unknown;
  readonly generation_key?: unknown;
}): string | null {
  if (
    typeof manifest.generation_key === "string" &&
    manifest.generation_key !== ""
  ) {
    return manifest.generation_key;
  }
  const generation = manifest.generation_u32;
  const merkle = manifest.merkle_root_sha256;
  if (
    typeof generation !== "number" ||
    !Number.isInteger(generation) ||
    generation <= 0 ||
    typeof merkle !== "string" ||
    !/^[0-9a-f]{64}$/.test(merkle)
  ) {
    return null;
  }
  return xmlIngestGenerationKey(generation, merkle);
}

function sha256HexOf(bytes: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/**
 * Adapt the repo's signed-request S3 client to the publisher's surface. `R2S3Client` has no
 * `fetch()`, so the conditional manifest PUT becomes `writeWithMetadata(ifMatch)` and a 412 is
 * surfaced as a `Response(412)`; immutable writes use `ifNoneMatch: "*"` and report a 412 as
 * `"exists"`. The client's own CSPRNG `x-amz-meta-write-id` stays separate from the trace id.
 */
export function createXmlIngestR2Client(s3: R2S3Client): XmlIngestR2Client {
  return {
    async writeImmutable(key, data, opts) {
      try {
        await s3.writeWithMetadata(key, data, {
          type: opts.type,
          metadata: {
            sha256: opts.metadata.sha256,
            "trace-id": opts.metadata["trace-id"],
          },
          ifNoneMatch: "*",
        });
        return "written";
      } catch (error) {
        if (error instanceof R2PreconditionFailedError) return "exists";
        throw error;
      }
    },
    async readBytes(key) {
      return new Uint8Array(await s3.readArrayBufferFromStream(key));
    },
    async fetch(key, init) {
      const ifMatch = init.headers["If-Match"];
      const ifNoneMatch = init.headers["If-None-Match"];
      try {
        await s3.writeWithMetadata(key, init.body, {
          type: init.headers["Content-Type"],
          ...(ifMatch === undefined ? {} : { ifMatch }),
          ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
        });
        return new Response(null, { status: 200 });
      } catch (error) {
        if (error instanceof R2PreconditionFailedError) {
          return new Response(null, { status: 412 });
        }
        throw error;
      }
    },
  };
}

/** Archive one content-addressed object; `true` when it was already present with these bytes. */
async function archiveContentAddressed(
  client: XmlIngestR2Client,
  key: string,
  bytes: Uint8Array,
  sha256: string,
  type: string,
  traceId: TraceId,
): Promise<boolean> {
  const outcome = await client.writeImmutable(key, bytes, {
    type,
    metadata: { sha256, "trace-id": traceId },
  });
  if (outcome === "written") return false;
  const stored = sha256HexOf(await client.readBytes(key));
  if (stored !== sha256) {
    throw new Error(
      `ERR_R2_ARCHIVE_INTEGRITY: ${key} already exists with sha256 ${stored}, expected ${sha256}`,
    );
  }
  return true;
}

export async function publishXmlIngestSnapshotToR2(
  input: XmlIngestSnapshotPublishInput,
): Promise<XmlIngestSnapshotPublishResult> {
  const sink = XML_INGEST_SINK;
  const merkleRootSha256 = sha256HexOf(input.canonicalXmlBytes);
  const chunkKey = `chunks/${merkleRootSha256}.bin`;
  const soaSha256 =
    input.soaSidecarBytes === undefined
      ? null
      : sha256HexOf(input.soaSidecarBytes);
  const soaChunkKey = soaSha256 === null ? null : `chunks/soa/${soaSha256}.bin`;
  const generationKey = xmlIngestGenerationKey(
    input.nextGenerationU32,
    merkleRootSha256,
  );
  const r2PublishedAtEpochMs = input.dryRun === true ? 0 : Date.now();

  // The single generation/manifest body construction for this sink.
  let manifestBody = JSON.stringify({
    domain: sink.domain,
    sink_id: sink.sinkId,
    r2_bucket: sink.r2Bucket,
    r2_manifest_key: sink.manifestKey,
    generation_u32: input.nextGenerationU32,
    generation_key: generationKey,
    prev_generation_key: input.prevGenerationKey,
    trace_id: input.traceId,
    merkle_root_sha256: merkleRootSha256,
    watermark_cursor: input.watermarkCursor,
    data_window_max_epoch_ms: input.dataWindowMaxEpochMs,
    r2_published_at_epoch_ms: r2PublishedAtEpochMs,
    chunk_key: chunkKey,
    soa_chunk_key: soaChunkKey,
    soa_sha256: soaSha256,
    row_count: input.rowCount,
    line_unknown_count: input.lineUnknownCount ?? 0,
    missing_event_id_count: input.missingEventIdCount ?? 0,
    circuit_state: "CLOSED",
    unresolved_gap_cents: "0",
  });

  const result = (
    chunkAlreadyArchived: boolean,
    generationReused: boolean,
  ): XmlIngestSnapshotPublishResult => ({
    merkleRootSha256,
    r2PublishedAtEpochMs,
    generationKey,
    prevGenerationKey: input.prevGenerationKey,
    chunkKey,
    soaChunkKey,
    traceId: input.traceId,
    chunkAlreadyArchived,
    generationReused,
  });

  if (input.dryRun === true) return result(false, false);

  const chunkAlreadyArchived = await archiveContentAddressed(
    input.client,
    chunkKey,
    input.canonicalXmlBytes,
    merkleRootSha256,
    "application/xml",
    input.traceId,
  );
  if (
    input.soaSidecarBytes !== undefined &&
    soaChunkKey !== null &&
    soaSha256 !== null
  ) {
    await archiveContentAddressed(
      input.client,
      soaChunkKey,
      input.soaSidecarBytes,
      soaSha256,
      "application/octet-stream",
      input.traceId,
    );
  }

  let generationReused = false;
  const generationOutcome = await input.client.writeImmutable(
    generationKey,
    manifestBody,
    {
      type: "application/json",
      metadata: {
        sha256: sha256HexOf(manifestBody),
        "trace-id": input.traceId,
      },
    },
  );
  if (generationOutcome === "exists") {
    const storedText = new TextDecoder().decode(
      await input.client.readBytes(generationKey),
    );
    let stored: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(storedText);
      stored =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
    } catch {
      // ignore: an unparseable stored generation is treated as a conflict below (stored = null)
      stored = null;
    }
    if (
      stored === null ||
      stored["generation_u32"] !== input.nextGenerationU32 ||
      stored["merkle_root_sha256"] !== merkleRootSha256 ||
      stored["prev_generation_key"] !== input.prevGenerationKey
    ) {
      throw new Error(
        `ERR_R2_GENERATION_CONFLICT: ${generationKey} already exists and is not this run's generation (prev_generation_key or merkle root differs)`,
      );
    }
    manifestBody = storedText;
    generationReused = true;
  }

  // The single CAS path: If-Match on the previous ETag, zero rebases in place.
  let casResponse: Response;
  try {
    casResponse = await input.client.fetch(sink.manifestKey, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "If-Match": input.prevManifestETag,
      },
      body: manifestBody,
    });
  } catch (error) {
    throw new Error(
      `ERR_R2_SINK_BACKPRESSURE: PUT ${sink.manifestKey} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  if (casResponse.status === 412) {
    // 0 rebases: the caller re-probes instead of retrying the CAS in place.
    throw new Error("ERR_R2_MANIFEST_CAS_REJECTED");
  }
  if (!casResponse.ok) {
    throw new Error(`ERR_R2_SINK_BACKPRESSURE: HTTP ${casResponse.status}`);
  }

  return result(chunkAlreadyArchived, generationReused);
}
