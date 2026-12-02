import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  PairwiseChunkIntegrity,
  PairwiseCrossRefError,
  R2_BUCKET,
  SYNDICATE_RINGS_MANIFEST_KEY,
  WAGERS_BY_STATE_MANIFEST_KEY,
  executePairwiseCrossRefFromR2,
  type PairwiseR2Reader,
} from "../packages/sportsdesk-ops/src/bin/sportsdesk-fraud-cross-ref.ts";
import {
  PairwiseWagerColumnStore,
  SOURCE_BRIDGE_IDS,
  asLineHundredths,
  encodePairwiseSoAChunk,
  packSubSportComboKey15,
} from "../src/lib/customer_pairwise_cross_ref.ts";

/** #349: the cross-ref command must verify the fetched SoA chunk against the manifest merkle root. */

const BASE_MS = 1_763_262_300_000;
const encoder = new TextEncoder();

class Fixture {
  static chunk(): Uint8Array {
    const store = new PairwiseWagerColumnStore(8);
    const key = packSubSportComboKey15(1, 0, 0, 0);
    const leg = (login: string, id: bigint, offsetMs: number) =>
      store.appendLeg(
        login,
        id,
        889598,
        key,
        asLineHundredths(-350),
        -110,
        20_000n,
        BASE_MS + offsetMs,
        SOURCE_BRIDGE_IDS.FANTASY_402_BRIDGE_3AB,
        1,
      );
    leg("C001", 1n, 10_000);
    leg("C001", 2n, 20_000);
    leg("C002", 3n, 30_000);
    return encodePairwiseSoAChunk(store);
  }

  static manifests(
    chunkKey: string,
    merkleRoot: unknown,
  ): Map<string, Uint8Array> {
    const wagers: Record<string, unknown> = {
      domain: "[Ops & Governance]",
      sink_id: "wagers-by-state",
      r2_bucket: R2_BUCKET,
      generation_u32: 3,
      watermark_cursor: "wm-3:3",
      data_window_max_epoch_ms: BASE_MS + 30_000,
      r2_published_at_epoch_ms: BASE_MS + 31_000,
      chunk_key: chunkKey,
      circuit_state: "CLOSED",
      unresolved_gap_cents: "0",
    };
    if (merkleRoot !== undefined) wagers.merkle_root_sha256 = merkleRoot;
    return new Map<string, Uint8Array>([
      [WAGERS_BY_STATE_MANIFEST_KEY, encoder.encode(JSON.stringify(wagers))],
      [
        SYNDICATE_RINGS_MANIFEST_KEY,
        encoder.encode(
          JSON.stringify({
            domain: "[DOD Spine]",
            r2_bucket: R2_BUCKET,
            manifest_key: SYNDICATE_RINGS_MANIFEST_KEY,
            generation_u32: 1,
            spine_generation_u32: 3,
            merkle_root_sha256: "f".repeat(64),
            data_window_max_epoch_ms: BASE_MS + 30_000,
            r2_published_at_epoch_ms: BASE_MS + 31_500,
            poison_bit: 0,
            circuit_state: "CLOSED",
            unresolved_gap_cents: "0",
            active_edge_count_u32: 0,
            ring_count_u32: 0,
            rings: [],
          }),
        ),
      ],
    ]);
  }

  static reader(objects: ReadonlyMap<string, Uint8Array>): PairwiseR2Reader {
    return {
      file(key: string) {
        return {
          async text() {
            const buf = objects.get(key);
            if (!buf) throw new Error(`NoSuchKey: ${key}`);
            return new TextDecoder().decode(buf);
          },
          async bytes() {
            const buf = objects.get(key);
            if (!buf) throw new Error(`NoSuchKey: ${key}`);
            return buf;
          },
        };
      },
    };
  }

  static async run(objects: ReadonlyMap<string, Uint8Array>): Promise<unknown> {
    try {
      return await executePairwiseCrossRefFromR2({
        r2: Fixture.reader(objects),
        customerA: "C001",
        customerB: "C002",
      });
    } catch (err) {
      return err;
    }
  }
}

function expectFailClosed(result: unknown, code: string): void {
  expect(result).toBeInstanceOf(PairwiseCrossRefError);
  const err = result as PairwiseCrossRefError;
  expect(err.errorCode).toBe(code);
  expect(err.message).toContain(code);
  expect(err.exitCode).toBe(74);
}

describe("PairwiseChunkIntegrity (#349)", () => {
  test("sha256Hex matches an independent node:crypto digest (including empty input)", () => {
    for (const input of [
      encoder.encode("abc"),
      new Uint8Array(0),
      Fixture.chunk(),
    ]) {
      expect(PairwiseChunkIntegrity.sha256Hex(input)).toBe(
        createHash("sha256").update(input).digest("hex"),
      );
    }
  });

  test("assertMatchesManifestRoot accepts the exact root and rejects any other value", () => {
    const bytes = encoder.encode("chunk");
    const root = PairwiseChunkIntegrity.sha256Hex(bytes);
    expect(() =>
      PairwiseChunkIntegrity.assertMatchesManifestRoot(bytes, root, "k"),
    ).not.toThrow();
    expect(() =>
      PairwiseChunkIntegrity.assertMatchesManifestRoot(
        bytes,
        "0".repeat(64),
        "k",
      ),
    ).toThrow(/ERR_R2_CHUNK_MERKLE_MISMATCH/);
  });

  test("assertMatchesManifestRoot rejects missing / non-string / malformed / uppercase roots", () => {
    const bytes = encoder.encode("chunk");
    const root = PairwiseChunkIntegrity.sha256Hex(bytes);
    for (const bad of [
      undefined,
      null,
      "",
      42,
      {},
      root.slice(1),
      `${root}0`,
      root.toUpperCase(),
      ` ${root}`,
      `${"g".repeat(64)}`,
    ]) {
      expect(() =>
        PairwiseChunkIntegrity.assertMatchesManifestRoot(bytes, bad, "k"),
      ).toThrow(/ERR_R2_CHUNK_MERKLE_ROOT_INVALID/);
    }
  });
});

describe("executePairwiseCrossRefFromR2 merkle verification (#349)", () => {
  test("valid chunk whose sha256 equals the manifest root hydrates and reports lineage", async () => {
    const chunk = Fixture.chunk();
    const root = PairwiseChunkIntegrity.sha256Hex(chunk);
    const key = `chunks/${root}.bin`;
    const objects = Fixture.manifests(key, root);
    objects.set(key, chunk);

    const result = await Fixture.run(objects);
    expect(result).not.toBeInstanceOf(Error);
    const payload = result as Awaited<
      ReturnType<typeof executePairwiseCrossRefFromR2>
    >;
    expect(payload.merkle_root_sha256).toBe(root);
    expect(payload.manifests.wagersByState.merkle_root_sha256).toBe(root);
    expect(payload.hydratedRows).toBe(3);
    expect(payload.analysis.sameSideCount).toBe(1);
  });

  test("single byte flip in the payload fails closed with exit 74 before hydration", async () => {
    const chunk = Fixture.chunk();
    const root = PairwiseChunkIntegrity.sha256Hex(chunk);
    const key = `chunks/${root}.bin`;
    // Flip one bit at the last byte, in the first byte of the payload and in the header version.
    for (const index of [chunk.byteLength - 1, 32, 4]) {
      const tampered = new Uint8Array(chunk);
      tampered[index] = (tampered[index] ?? 0) ^ 0x01;
      const objects = Fixture.manifests(key, root);
      objects.set(key, tampered);
      expectFailClosed(
        await Fixture.run(objects),
        "ERR_R2_CHUNK_MERKLE_MISMATCH",
      );
    }
  });

  test("a different but structurally valid chunk behind the manifest is rejected", async () => {
    const real = Fixture.chunk();
    const root = PairwiseChunkIntegrity.sha256Hex(real);
    const key = `chunks/${root}.bin`;

    const otherStore = new PairwiseWagerColumnStore(2);
    otherStore.appendLeg(
      "C001",
      9n,
      889598,
      packSubSportComboKey15(1, 0, 0, 0),
      asLineHundredths(-350),
      -110,
      1n,
      BASE_MS,
      SOURCE_BRIDGE_IDS.FANTASY_402_BRIDGE_3AB,
      1,
    );
    const other = encodePairwiseSoAChunk(otherStore);
    expect(PairwiseChunkIntegrity.sha256Hex(other)).not.toBe(root);

    const objects = Fixture.manifests(key, root);
    objects.set(key, other);
    expectFailClosed(
      await Fixture.run(objects),
      "ERR_R2_CHUNK_MERKLE_MISMATCH",
    );
  });

  test("truncated and appended chunks fail the merkle gate, not a later parse error", async () => {
    const chunk = Fixture.chunk();
    const root = PairwiseChunkIntegrity.sha256Hex(chunk);
    const key = `chunks/${root}.bin`;
    const appended = new Uint8Array(chunk.byteLength + 1);
    appended.set(chunk);
    for (const mutated of [
      chunk.slice(0, chunk.byteLength - 1),
      chunk.slice(0, 8),
      new Uint8Array(0),
      appended,
    ]) {
      const objects = Fixture.manifests(key, root);
      objects.set(key, mutated);
      expectFailClosed(
        await Fixture.run(objects),
        "ERR_R2_CHUNK_MERKLE_MISMATCH",
      );
    }
  });

  test("manifest with a missing, empty, short, uppercase or non-string root fails closed", async () => {
    const chunk = Fixture.chunk();
    const root = PairwiseChunkIntegrity.sha256Hex(chunk);
    const key = `chunks/${root}.bin`;
    for (const badRoot of [
      undefined,
      "",
      root.slice(2),
      root.toUpperCase(),
      7,
      null,
    ]) {
      const objects = Fixture.manifests(key, badRoot);
      objects.set(key, chunk);
      expectFailClosed(
        await Fixture.run(objects),
        "ERR_R2_CHUNK_MERKLE_ROOT_INVALID",
      );
    }
  });

  test("a correct-looking root that is not the chunk's hash (e.g. all zeros) is rejected", async () => {
    const chunk = Fixture.chunk();
    const key = "chunks/wagers-by-state/latest.bin";
    for (const forged of ["0".repeat(64), "a".repeat(64), "f".repeat(64)]) {
      const objects = Fixture.manifests(key, forged);
      objects.set(key, chunk);
      expectFailClosed(
        await Fixture.run(objects),
        "ERR_R2_CHUNK_MERKLE_MISMATCH",
      );
    }
  });

  test("the merkle gate runs before header parsing: a header-corrupt chunk with a wrong root reports 74, with the right root reports the SoA error (65)", async () => {
    const corrupt = new Uint8Array(16);
    const key = "chunks/corrupt.bin";

    const wrongRoot = Fixture.manifests(key, "a".repeat(64));
    wrongRoot.set(key, corrupt);
    expectFailClosed(
      await Fixture.run(wrongRoot),
      "ERR_R2_CHUNK_MERKLE_MISMATCH",
    );

    const rightRoot = Fixture.manifests(
      key,
      PairwiseChunkIntegrity.sha256Hex(corrupt),
    );
    rightRoot.set(key, corrupt);
    const result = await Fixture.run(rightRoot);
    expect(result).toBeInstanceOf(PairwiseCrossRefError);
    expect((result as PairwiseCrossRefError).exitCode).toBe(65);
  });

  test("a missing chunk object still reports the existing I/O error (65), not an integrity pass", async () => {
    const chunk = Fixture.chunk();
    const root = PairwiseChunkIntegrity.sha256Hex(chunk);
    const objects = Fixture.manifests(`chunks/${root}.bin`, root);
    const result = await Fixture.run(objects);
    expect(result).toBeInstanceOf(PairwiseCrossRefError);
    expect((result as PairwiseCrossRefError).errorCode).toBe(
      "ERR_R2_SINK_BACKPRESSURE",
    );
    expect((result as PairwiseCrossRefError).exitCode).toBe(65);
  });
});
