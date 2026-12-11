import { describe, expect, test } from "bun:test";
import {
  R2PreconditionFailedError,
  type R2S3Client,
} from "../lib/r2_s3_client.ts";
import { traceId } from "../lib/trace_id.ts";
import {
  createXmlIngestR2Client,
  previousXmlIngestGenerationKey,
  publishXmlIngestSnapshotToR2,
  xmlIngestGenerationKey,
  type XmlIngestImmutableMetadata,
  type XmlIngestR2Client,
  type XmlIngestR2ManifestPut,
  type XmlIngestSnapshotPublishInput,
} from "../src/lib/xml_ingest_r2_publish.ts";

const TRACE_A = traceId("0190a6e4-3c5b-7d2e-9f10-123456789abc");
const TRACE_B = traceId("0190a6e4-3c5b-7d2e-9f10-cba987654321");
const MANIFEST_KEY = "manifests/xml-ingest/latest";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sha256(bytes: string | Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

function canonicalXml(tag: string): Uint8Array {
  return encoder.encode(
    `<?xml version="1.0" encoding="UTF-8"?><sportsdeskXmlFeed watermarkCursor="${tag}" rowCount="1"><event id="7"/></sportsdeskXmlFeed>`,
  );
}

/** In-memory archive with real create-only semantics and an ETag-checked manifest. */
class FakeArchive implements XmlIngestR2Client {
  readonly objects = new Map<string, Uint8Array>();
  readonly immutableWrites: Array<{
    key: string;
    type: string;
    metadata: XmlIngestImmutableMetadata;
    outcome: "written" | "exists";
  }> = [];
  readonly reads: string[] = [];
  readonly manifestPuts: XmlIngestR2ManifestPut[] = [];
  manifestEtag = "";
  rejectNextCas = false;

  async writeImmutable(
    key: string,
    data: string | Uint8Array,
    opts: {
      readonly type: string;
      readonly metadata: XmlIngestImmutableMetadata;
    },
  ): Promise<"written" | "exists"> {
    const outcome = this.objects.has(key) ? "exists" : "written";
    if (outcome === "written") {
      this.objects.set(
        key,
        typeof data === "string" ? encoder.encode(data) : data,
      );
    }
    this.immutableWrites.push({
      key,
      type: opts.type,
      metadata: opts.metadata,
      outcome,
    });
    return outcome;
  }

  async readBytes(key: string): Promise<Uint8Array> {
    this.reads.push(key);
    const bytes = this.objects.get(key);
    if (bytes === undefined) throw new Error(`missing ${key}`);
    return bytes;
  }

  async fetch(key: string, init: XmlIngestR2ManifestPut): Promise<Response> {
    this.manifestPuts.push(init);
    if (
      this.rejectNextCas ||
      (init.headers["If-Match"] ?? "") !== this.manifestEtag
    ) {
      this.rejectNextCas = false;
      return new Response(null, { status: 412 });
    }
    this.objects.set(key, encoder.encode(init.body));
    this.manifestEtag = `"m${this.manifestPuts.length}"`;
    return new Response(null, { status: 200 });
  }

  manifest(): Record<string, unknown> {
    return JSON.parse(
      decoder.decode(this.objects.get(MANIFEST_KEY)!),
    ) as Record<string, unknown>;
  }
}

function input(
  archive: FakeArchive,
  overrides: Partial<XmlIngestSnapshotPublishInput> = {},
): XmlIngestSnapshotPublishInput {
  return {
    client: archive,
    prevManifestETag: archive.manifestEtag,
    nextGenerationU32: 1,
    prevGenerationKey: null,
    traceId: TRACE_A,
    watermarkCursor: "wm-1",
    dataWindowMaxEpochMs: 1_700_000_000_000,
    canonicalXmlBytes: canonicalXml("wm-1"),
    rowCount: 1,
    ...overrides,
  };
}

describe("immutable archive writes", () => {
  test("chunk and generation are create-only with sha256 and trace-id metadata", async () => {
    const archive = new FakeArchive();
    const res = await publishXmlIngestSnapshotToR2(input(archive));
    expect(archive.immutableWrites.map((w) => [w.key, w.outcome])).toEqual([
      [res.chunkKey, "written"],
      [res.generationKey, "written"],
    ]);
    const [chunk, generation] = archive.immutableWrites;
    expect(chunk!.metadata).toEqual({
      sha256: res.merkleRootSha256,
      "trace-id": TRACE_A,
    });
    expect(chunk!.type).toBe("application/xml");
    const generationBytes = archive.objects.get(res.generationKey)!;
    expect(generation!.metadata).toEqual({
      sha256: sha256(generationBytes),
      "trace-id": TRACE_A,
    });
    expect(archive.manifestPuts).toHaveLength(1);
    expect(archive.manifestPuts[0]!.headers["If-None-Match"]).toBeUndefined();
    expect(archive.manifestPuts[0]!.body).toBe(decoder.decode(generationBytes));
    expect(res.chunkAlreadyArchived).toBe(false);
    expect(res.generationReused).toBe(false);
  });

  test("bodies carry trace_id, the chain link, missing ids and the SoA sidecar", async () => {
    const archive = new FakeArchive();
    const soa = new Uint8Array([1, 2, 3, 4]);
    const res = await publishXmlIngestSnapshotToR2(
      input(archive, {
        missingEventIdCount: 3,
        lineUnknownCount: 2,
        soaSidecarBytes: soa,
      }),
    );
    const manifest = archive.manifest();
    expect(manifest["trace_id"]).toBe(TRACE_A);
    expect(manifest["generation_key"]).toBe(res.generationKey);
    expect(manifest["prev_generation_key"]).toBeNull();
    expect(manifest["missing_event_id_count"]).toBe(3);
    expect(manifest["line_unknown_count"]).toBe(2);
    expect(manifest["soa_sha256"]).toBe(sha256(soa));
    expect(manifest["soa_chunk_key"]).toBe(`chunks/soa/${sha256(soa)}.bin`);
    expect(res.soaChunkKey).toBe(manifest["soa_chunk_key"] as string);
    expect(archive.objects.get(res.soaChunkKey!)).toEqual(soa);
    const soaWrite = archive.immutableWrites.find(
      (w) => w.key === res.soaChunkKey,
    );
    expect(soaWrite?.metadata).toEqual({
      sha256: sha256(soa),
      "trace-id": TRACE_A,
    });
  });

  test("absent sidecar and counts record null and 0", async () => {
    const archive = new FakeArchive();
    await publishXmlIngestSnapshotToR2(input(archive));
    const manifest = archive.manifest();
    expect(manifest["soa_chunk_key"]).toBeNull();
    expect(manifest["soa_sha256"]).toBeNull();
    expect(manifest["missing_event_id_count"]).toBe(0);
  });
});

describe("412 on a content-addressed chunk", () => {
  test("is verified by reading it back and accepted when the sha256 matches", async () => {
    const archive = new FakeArchive();
    const bytes = canonicalXml("wm-1");
    archive.objects.set(`chunks/${sha256(bytes)}.bin`, bytes);
    const res = await publishXmlIngestSnapshotToR2(
      input(archive, { canonicalXmlBytes: bytes }),
    );
    expect(res.chunkAlreadyArchived).toBe(true);
    expect(archive.reads).toEqual([res.chunkKey]);
    expect(archive.manifestPuts).toHaveLength(1);
  });

  test("fails closed when the stored bytes do not hash to the key", async () => {
    const archive = new FakeArchive();
    const bytes = canonicalXml("wm-1");
    const key = `chunks/${sha256(bytes)}.bin`;
    archive.objects.set(key, encoder.encode("tampered"));
    await expect(
      publishXmlIngestSnapshotToR2(
        input(archive, { canonicalXmlBytes: bytes }),
      ),
    ).rejects.toThrow("ERR_R2_ARCHIVE_INTEGRITY");
    expect(archive.immutableWrites.map((w) => w.key)).toEqual([key]);
    expect(archive.manifestPuts).toHaveLength(0);
    expect(decoder.decode(archive.objects.get(key)!)).toBe("tampered");
  });
});

describe("prev_generation_key chain", () => {
  test("each generation names its predecessor and replay walks it from the manifest", async () => {
    const archive = new FakeArchive();
    const keys: string[] = [];
    let prev: string | null = null;
    for (let generation = 1; generation <= 3; generation++) {
      const res = await publishXmlIngestSnapshotToR2(
        input(archive, {
          nextGenerationU32: generation,
          prevGenerationKey: prev,
          canonicalXmlBytes: canonicalXml(`wm-${generation}`),
          watermarkCursor: `wm-${generation}`,
        }),
      );
      keys.push(res.generationKey);
      prev = previousXmlIngestGenerationKey(archive.manifest());
      expect(prev).toBe(res.generationKey);
    }
    const walked: string[] = [];
    let cursor: string | null = archive.manifest()["generation_key"] as string;
    while (cursor !== null) {
      walked.push(cursor);
      const body = JSON.parse(decoder.decode(archive.objects.get(cursor)!)) as {
        prev_generation_key: string | null;
      };
      cursor = body.prev_generation_key;
    }
    expect(walked).toEqual([...keys].reverse());
  });

  test("a generation left by a rejected CAS is reused on the rerun, never duplicated", async () => {
    const archive = new FakeArchive();
    archive.rejectNextCas = true;
    await expect(publishXmlIngestSnapshotToR2(input(archive))).rejects.toThrow(
      "ERR_R2_MANIFEST_CAS_REJECTED",
    );
    const generationKey = xmlIngestGenerationKey(
      1,
      sha256(canonicalXml("wm-1")),
    );
    const orphan = archive.objects.get(generationKey)!;
    const rerun = await publishXmlIngestSnapshotToR2(
      input(archive, { traceId: TRACE_B }),
    );
    expect(rerun.chunkAlreadyArchived).toBe(true);
    expect(rerun.generationReused).toBe(true);
    expect(archive.objects.get(generationKey)).toBe(orphan);
    expect(decoder.decode(archive.objects.get(MANIFEST_KEY)!)).toBe(
      decoder.decode(orphan),
    );
    expect(archive.manifest()["trace_id"]).toBe(TRACE_A);
  });

  test("a different generation under the same key is a conflict and the manifest does not move", async () => {
    const archive = new FakeArchive();
    const bytes = canonicalXml("wm-1");
    const generationKey = xmlIngestGenerationKey(1, sha256(bytes));
    archive.objects.set(
      generationKey,
      encoder.encode(
        JSON.stringify({
          generation_u32: 1,
          merkle_root_sha256: sha256(bytes),
          prev_generation_key: "generations/xml-ingest/gen-0-elsewhere",
        }),
      ),
    );
    await expect(publishXmlIngestSnapshotToR2(input(archive))).rejects.toThrow(
      "ERR_R2_GENERATION_CONFLICT",
    );
    expect(archive.manifestPuts).toHaveLength(0);
  });

  test("previousXmlIngestGenerationKey prefers generation_key and derives it for older bodies", () => {
    const merkle = "c".repeat(64);
    expect(
      previousXmlIngestGenerationKey({
        generation_key: "generations/xml-ingest/x",
      }),
    ).toBe("generations/xml-ingest/x");
    expect(
      previousXmlIngestGenerationKey({
        generation_u32: 41,
        merkle_root_sha256: merkle,
      }),
    ).toBe(`generations/xml-ingest/gen-41-${"c".repeat(16)}`);
    expect(previousXmlIngestGenerationKey({ generation_u32: 0 })).toBeNull();
    expect(
      previousXmlIngestGenerationKey({
        generation_u32: 3,
        merkle_root_sha256: "short",
      }),
    ).toBeNull();
  });
});

describe("dry-run", () => {
  test("plans the keys and trace without any archive or manifest request", async () => {
    const archive = new FakeArchive();
    const res = await publishXmlIngestSnapshotToR2(
      input(archive, { dryRun: true }),
    );
    expect(res.traceId).toBe(TRACE_A);
    expect(res.generationKey).toBe(
      xmlIngestGenerationKey(1, res.merkleRootSha256),
    );
    expect(archive.immutableWrites).toHaveLength(0);
    expect(archive.manifestPuts).toHaveLength(0);
  });
});

describe("createXmlIngestR2Client", () => {
  function fakeS3(existing: ReadonlySet<string>) {
    const calls: Array<{ key: string; options: Record<string, unknown> }> = [];
    let deletes = 0;
    const s3 = {
      async writeWithMetadata(
        key: string,
        _data: unknown,
        options: Record<string, unknown>,
      ) {
        calls.push({ key, options });
        if (options["ifNoneMatch"] === "*" && existing.has(key)) {
          throw new R2PreconditionFailedError(key);
        }
        return 0;
      },
      async readArrayBufferFromStream(key: string) {
        return encoder.encode(`body:${key}`).buffer;
      },
      async delete() {
        deletes += 1;
      },
      async unlink() {
        deletes += 1;
      },
    };
    return { s3: s3 as unknown as R2S3Client, calls, deletes: () => deletes };
  }

  test("writeImmutable sends If-None-Match * with sha256/trace-id metadata and maps 412 to exists", async () => {
    const fake = fakeS3(new Set(["chunks/old.bin"]));
    const client = createXmlIngestR2Client(fake.s3);
    const metadata = { sha256: "a".repeat(64), "trace-id": TRACE_A };
    expect(
      await client.writeImmutable("chunks/new.bin", "x", {
        type: "application/xml",
        metadata,
      }),
    ).toBe("written");
    expect(
      await client.writeImmutable("chunks/old.bin", "x", {
        type: "application/xml",
        metadata,
      }),
    ).toBe("exists");
    expect(fake.calls[0]).toEqual({
      key: "chunks/new.bin",
      options: { type: "application/xml", metadata, ifNoneMatch: "*" },
    });
    expect(decoder.decode(await client.readBytes("chunks/old.bin"))).toBe(
      "body:chunks/old.bin",
    );
    expect(fake.deletes()).toBe(0);
  });
});
