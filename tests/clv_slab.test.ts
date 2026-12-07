import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BitPlanes,
  CLV_PLANE_COUNT,
  PLANE_BEAT_CLOSE,
  PLANE_KEY_CROSS,
  PLANE_SPIKE,
  PLANE_STEAM_ALIGN,
  RowAttrMask,
  bitPlaneAnd3NotCount,
  bitPlaneAndNotCount,
  packRowAttrMask,
  popcnt32,
  unpackRowAttrMask,
} from "../lib/clv_bit_planes.ts";
import {
  ClvSlabKernel,
  evaluateClvSlabKernel,
} from "../lib/clv_slab_kernel.ts";
import {
  CLV_SLAB_MAGIC,
  CLV_SLAB_PREFIX_BYTES,
  COL_CLV_BPS,
  COL_EVENT_ID,
  COL_STAKE_CENTS,
  ClvSlab,
  ClvSlabHeader,
  ClvSlabLayoutCalculator,
  ROLLUP_BEAT_CLOSE_COUNT,
  ROLLUP_KEY_CROSS_COUNT,
  ROLLUP_ROWS,
  ROLLUP_SPIKE_COUNT,
  ROLLUP_STEAM_ALIGN_COUNT,
  ROLLUP_SUM_CLV_BPS,
  ROLLUP_SUM_STAKE_CENTS,
  ROLLUP_SUM_STAKE_X_CLV,
  SlabWireError,
  type ClvRowInput,
  type SlabWireErrorCode,
} from "../lib/clv_slab_view.ts";

/** Deterministic xorshift32 so every run builds identical rows. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
}

function row(next: () => number, i: number): ClvRowInput {
  const taken = 300_000 + (next() % 400_000);
  const open = taken + ((next() % 60_000) - 30_000);
  const close = taken + ((next() % 80_000) - 40_000);
  const lineTaken = ((next() % 241) - 120) | 0;
  const lineClose = lineTaken + ((next() % 41) - 20);
  return {
    eventId: 1000 + (i % 97),
    selectionId: i,
    stakeCents: 100 + (next() % 500_000),
    takenProbPpm: taken,
    openProbPpm: open,
    closeProbPpm: close,
    lineTakenX10: lineTaken,
    lineCloseX10: lineClose,
    placedTsSec: 1_800_000_000 + i,
    attrMask: packRowAttrMask({
      sport: next() % 16,
      market: next() % 16,
      book: next() % 256,
      side: next() % 4,
      flags: next() % 1024,
      signals: 0,
    }),
  };
}

function filledSlab(capacity: number, rows: number, seed = 7): ClvSlab {
  const slab = ClvSlab.create(capacity);
  const next = rng(seed);
  for (let i = 0; i < rows; i++) slab.appendRow(row(next, i));
  return slab;
}

function expectSlabError(
  fn: () => unknown,
  code: SlabWireErrorCode,
  field?: string,
): void {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(SlabWireError);
  const err = caught as SlabWireError;
  expect(err.code).toBe(code);
  if (field !== undefined) expect(err.field).toBe(field);
}

/** Copy of a valid slab's bytes with one header field rewritten. */
function patched(write: (v: DataView) => void, capacity = 100): Uint8Array {
  const bytes = filledSlab(capacity, 10).toWireBytes().slice();
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  write(v);
  return bytes;
}

function snapshot(slab: ClvSlab): string {
  const parts: string[] = [
    `len=${slab.length}`,
    `roll=${[...slab.rollups].join(",")}`,
  ];
  for (let p = 0; p < CLV_PLANE_COUNT; p++) {
    parts.push(`p${p}=${[...slab.plane(p as 0 | 1 | 2 | 3)].join(",")}`);
  }
  parts.push(`masks=${slab.rowMasks.subarray(0, slab.length).join(",")}`);
  for (const c of slab.columns)
    parts.push(c.subarray(0, slab.length).join(","));
  return parts.join("|");
}

describe("popcnt32 and plane algebra", () => {
  test("popcnt32 matches a naive count", () => {
    const next = rng(99);
    const samples = [0, 1, 0xffffffff, 0x80000000, 0x55555555, 0xaaaaaaaa, -1];
    for (let i = 0; i < 2000; i++) samples.push(next());
    for (const w of samples) {
      let naive = 0;
      for (let b = 0; b < 32; b++) naive += (w >>> b) & 1;
      expect(popcnt32(w)).toBe(naive);
    }
  });

  test("tail bits past bitLength never reach a count", () => {
    for (const len of [1, 31, 32, 33, 63, 64, 65, 100, 1000]) {
      const words = BitPlanes.wordCount(len);
      const a = new Uint32Array(words).fill(0xffffffff);
      const b = new Uint32Array(words);
      const c = new Uint32Array(words);
      expect(BitPlanes.count(a, len)).toBe(len);
      expect(bitPlaneAndNotCount(a, b, len)).toBe(len);
      expect(bitPlaneAnd3NotCount(a, a, c, len)).toBe(len);
      expect(bitPlaneAnd3NotCount(a, a, a, len)).toBe(0);
    }
    expect(BitPlanes.count(new Uint32Array(0), 0)).toBe(0);
  });

  test("3-plane algebra matches per-bit reference at non-multiple-of-32 lengths", () => {
    for (const len of [37, 129, 1000, 4097]) {
      const next = rng(len);
      const words = BitPlanes.wordCount(len);
      const a = new Uint32Array(words);
      const b = new Uint32Array(words);
      const c = new Uint32Array(words);
      for (let w = 0; w < words; w++) {
        a[w] = next();
        b[w] = next();
        c[w] = next();
      }
      let andNot = 0;
      let and3Not = 0;
      let cntA = 0;
      for (let i = 0; i < len; i++) {
        const ai = BitPlanes.testBit(a, i);
        const bi = BitPlanes.testBit(b, i);
        const ci = BitPlanes.testBit(c, i);
        if (ai) cntA++;
        if (ai && !bi) andNot++;
        if (ai && bi && !ci) and3Not++;
      }
      expect(BitPlanes.count(a, len)).toBe(cntA);
      expect(bitPlaneAndNotCount(a, b, len)).toBe(andNot);
      expect(bitPlaneAnd3NotCount(a, b, c, len)).toBe(and3Not);
    }
  });

  test("set/clear/test bit and span checks", () => {
    const p = new Uint32Array(2);
    BitPlanes.setBit(p, 0);
    BitPlanes.setBit(p, 31);
    BitPlanes.setBit(p, 32);
    expect(BitPlanes.testBit(p, 31)).toBe(true);
    expect(p[0]).toBe(0x80000001);
    BitPlanes.clearBit(p, 31);
    expect(BitPlanes.testBit(p, 31)).toBe(false);
    expect(BitPlanes.count(p, 64)).toBe(2);
    expect(BitPlanes.tailMask(32)).toBe(0xffffffff);
    expect(BitPlanes.tailMask(33)).toBe(1);
    expect(() => BitPlanes.count(p, 65)).toThrow(RangeError);
    expect(() => BitPlanes.count(p, -1)).toThrow(RangeError);
  });
});

describe("packRowAttrMask", () => {
  test("roundtrips every field at its bounds", () => {
    const max = {
      sport: 15,
      market: 15,
      book: 255,
      side: 3,
      flags: 1023,
      signals: 15,
    };
    expect(packRowAttrMask(max)).toBe(0xffffffff);
    expect(unpackRowAttrMask(packRowAttrMask(max))).toEqual(max);
    const mixed = {
      sport: 9,
      market: 2,
      book: 200,
      side: 1,
      flags: 513,
      signals: 6,
    };
    expect(unpackRowAttrMask(packRowAttrMask(mixed))).toEqual(mixed);
    expect(
      packRowAttrMask({
        sport: 0,
        market: 0,
        book: 0,
        side: 0,
        flags: 0,
        signals: 0,
      }),
    ).toBe(0);
  });

  test("clamps out-of-range, negative, fractional and non-finite input", () => {
    const m = packRowAttrMask({
      sport: 99,
      market: -4,
      book: 1e9,
      side: 2.9,
      flags: Number.NaN,
      signals: Number.POSITIVE_INFINITY,
    });
    expect(unpackRowAttrMask(m)).toEqual({
      sport: 15,
      market: 0,
      book: 255,
      side: 2,
      flags: 0,
      signals: 15,
    });
  });

  test("withSignals keeps caller bits", () => {
    const m = packRowAttrMask({
      sport: 3,
      market: 4,
      book: 5,
      side: 1,
      flags: 77,
      signals: 0,
    });
    const s = RowAttrMask.withSignals(m, 0b1010);
    expect(RowAttrMask.signals(s)).toBe(0b1010);
    expect(s & RowAttrMask.CALLER_BITS_MASK).toBe(m);
  });
});

describe("ClvSlab layout and wire format", () => {
  test("layout is deterministic and 64-byte aligned", () => {
    for (const cap of [1, 31, 32, 33, 100, 4096, 100_000]) {
      const l = ClvSlabLayoutCalculator.compute(cap);
      expect(l).toEqual(ClvSlabLayoutCalculator.compute(cap));
      expect(l.offI64).toBe(64);
      expect(l.offBits).toBe(128);
      for (const off of [
        l.offBits,
        l.offRowMasks,
        l.offCols,
        l.colStrideBytes,
      ]) {
        expect(off % 64).toBe(0);
      }
      expect(l.planeWords).toBe(Math.ceil(cap / 32));
      expect(l.offRowMasks).toBeGreaterThanOrEqual(
        l.offBits + 4 * l.planeWords * 4,
      );
      expect(l.offCols).toBeGreaterThanOrEqual(l.offRowMasks + cap * 4);
      expect(l.slabBytes).toBe(l.offCols + 10 * l.colStrideBytes);
    }
  });

  test("header is self-describing", () => {
    const slab = filledSlab(100, 3);
    const h = slab.header;
    expect(h.getUint32(0, true)).toBe(CLV_SLAB_MAGIC);
    const bytes = slab.toWireBytes();
    expect(
      String.fromCharCode(bytes[3]!, bytes[2]!, bytes[1]!, bytes[0]!),
    ).toBe("SDSB");
    expect(h.getUint16(ClvSlabHeader.MAJOR, true)).toBe(1);
    expect(h.getUint16(ClvSlabHeader.MINOR, true)).toBe(0);
    expect(slab.length).toBe(3);
    expect(h.getUint32(ClvSlabHeader.SLAB_BYTES, true)).toBe(bytes.byteLength);
  });

  test("aligned attach is zero-copy and shares memory", () => {
    const slab = filledSlab(64, 40);
    evaluateClvSlabKernel(slab);
    const attached = ClvSlab.fromWireBytes(slab.toWireBytes());
    expect(attached.buffer).toBe(slab.buffer);
    expect(snapshot(attached)).toBe(snapshot(slab));
    attached.column(COL_EVENT_ID)[0] = 424242;
    expect(slab.column(COL_EVENT_ID)[0]).toBe(424242);
  });

  test("unaligned slice (byteOffset % 8 !== 0) attaches via one aligned copy", () => {
    const slab = filledSlab(77, 77);
    evaluateClvSlabKernel(slab);
    const wire = slab.toWireBytes();
    for (const shift of [1, 3, 4, 5, 7]) {
      const host = new Uint8Array(wire.byteLength + 16);
      host.set(wire, shift);
      const slice = host.subarray(shift, shift + wire.byteLength);
      expect(slice.byteOffset % 8).not.toBe(0);
      const attached = ClvSlab.fromWireBytes(slice);
      expect(attached.buffer).not.toBe(host.buffer);
      expect(attached.byteOffset).toBe(0);
      expect(snapshot(attached)).toBe(snapshot(slab));
    }
  });

  test("trailing bytes past slabBytes are ignored", () => {
    const slab = filledSlab(40, 5);
    const host = new Uint8Array(slab.layout.slabBytes + 24);
    host.set(slab.toWireBytes());
    expect(snapshot(ClvSlab.fromWireBytes(host))).toBe(snapshot(slab));
  });

  test("Bun.mmap roundtrip through a temp file", () => {
    const slab = filledSlab(1000, 999, 11);
    evaluateClvSlabKernel(slab);
    const dir = mkdtempSync(join(tmpdir(), "clv-slab-"));
    try {
      const path = join(dir, "slab.bin");
      writeFileSync(path, slab.toWireBytes());
      const mapped = Bun.mmap(path, { shared: false });
      const attached = ClvSlab.fromWireBytes(mapped);
      expect(snapshot(attached)).toBe(snapshot(slab));
      const summary = ClvSlab.readHeaderAndRollups(mapped);
      expect(summary.length).toBe(999);
      expect(summary.rollups[ROLLUP_ROWS]).toBe(999n);
      // An evaluation over the mapped view reproduces the rollups.
      evaluateClvSlabKernel(attached);
      expect([...attached.rollups]).toEqual([...slab.rollups]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Bun.zstdCompress / zstdDecompress roundtrip", async () => {
    const slab = filledSlab(5000, 4321, 13);
    evaluateClvSlabKernel(slab);
    const packed = await Bun.zstdCompress(slab.toWireBytes());
    expect(packed.byteLength).toBeLessThan(slab.layout.slabBytes);
    const unpacked = await Bun.zstdDecompress(packed);
    expect(snapshot(ClvSlab.fromWireBytes(unpacked))).toBe(snapshot(slab));
    const sync = Bun.zstdDecompressSync(
      Bun.zstdCompressSync(slab.toWireBytes()),
    );
    expect(snapshot(ClvSlab.fromWireBytes(sync))).toBe(snapshot(slab));
  });

  test("compact 128-byte header+rollup slice reads without the body", () => {
    const slab = filledSlab(10_000, 2500, 17);
    evaluateClvSlabKernel(slab);
    const prefix = slab.prefixBytes().slice();
    expect(prefix.byteLength).toBe(CLV_SLAB_PREFIX_BYTES);
    const out = new BigInt64Array(8);
    const summary = ClvSlab.readHeaderAndRollups(prefix, out);
    expect(summary.rollups).toBe(out);
    expect([...out]).toEqual([...slab.rollups]);
    expect(summary).toMatchObject({
      major: 1,
      minor: 0,
      capacity: 10_000,
      length: 2500,
      slabBytes: slab.layout.slabBytes,
    });
    // Unaligned prefix copy reads the same values.
    const host = new Uint8Array(CLV_SLAB_PREFIX_BYTES + 3);
    host.set(prefix, 3);
    expect([...ClvSlab.readHeaderAndRollups(host.subarray(3)).rollups]).toEqual(
      [...out],
    );
    // The full attach refuses the prefix alone.
    expectSlabError(
      () => ClvSlab.fromWireBytes(prefix),
      "ERR_SLAB_WIRE_TRUNCATED",
      "slabBytes",
    );
    expect(() =>
      ClvSlab.readHeaderAndRollups(prefix, new BigInt64Array(4)),
    ).toThrow(RangeError);
  });
});

describe("evaluateClvSlabKernel", () => {
  test("hand-built rows produce exact CLV, planes, masks and rollups", () => {
    const slab = ClvSlab.create(40);
    const base = {
      eventId: 1,
      selectionId: 1,
      placedTsSec: 1,
      attrMask: packRowAttrMask({
        sport: 2,
        market: 1,
        book: 9,
        side: 1,
        flags: 5,
        signals: 15,
      }),
    };
    // 0: beat close by 1000 bps, steam, key cross (2.5 -> 3.5)
    slab.appendRow({
      ...base,
      stakeCents: 1000,
      takenProbPpm: 500_000,
      openProbPpm: 480_000,
      closeProbPpm: 550_000,
      lineTakenX10: -25,
      lineCloseX10: -35,
    });
    // 1: lost close by 200 bps, no spike, no key (line flat)
    slab.appendRow({
      ...base,
      stakeCents: 2000,
      takenProbPpm: 500_000,
      openProbPpm: 500_000,
      closeProbPpm: 490_000,
      lineTakenX10: 70,
      lineCloseX10: 70,
    });
    // 2: invalid taken prob -> CLV 0, no signals
    slab.appendRow({
      ...base,
      stakeCents: 3000,
      takenProbPpm: 0,
      openProbPpm: 0,
      closeProbPpm: 0,
      lineTakenX10: 10,
      lineCloseX10: 20,
    });
    // 3: big negative CLV -> spike only; line lands on 7
    slab.appendRow({
      ...base,
      stakeCents: 500,
      takenProbPpm: 400_000,
      openProbPpm: 400_000,
      closeProbPpm: 300_000,
      lineTakenX10: 65,
      lineCloseX10: 70,
    });
    const res = evaluateClvSlabKernel(slab);
    const clv = slab.column(COL_CLV_BPS);
    expect([...clv.subarray(0, 4)]).toEqual([1000, -200, 0, -2500]);
    expect(res).toEqual({
      rows: 4,
      spike: 2,
      beatClose: 1,
      steamAlign: 1,
      keyCross: 2,
    });
    expect(slab.plane(PLANE_SPIKE)[0]).toBe(0b1001);
    expect(slab.plane(PLANE_BEAT_CLOSE)[0]).toBe(0b0001);
    expect(slab.plane(PLANE_STEAM_ALIGN)[0]).toBe(0b0001);
    expect(slab.plane(PLANE_KEY_CROSS)[0]).toBe(0b1001);
    expect(slab.plane(PLANE_SPIKE)[1]).toBe(0);
    expect(
      [0, 1, 2, 3].map((i) => RowAttrMask.signals(slab.rowMasks[i]!)),
    ).toEqual([0b1111, 0b0000, 0b0000, 0b1001]);
    // Caller bits survive the kernel.
    expect(RowAttrMask.book(slab.rowMasks[1]!)).toBe(9);
    expect(RowAttrMask.flags(slab.rowMasks[1]!)).toBe(5);
    const r = slab.rollups;
    expect(r[ROLLUP_ROWS]).toBe(4n);
    expect(r[ROLLUP_SUM_STAKE_CENTS]).toBe(6500n);
    expect(r[ROLLUP_SUM_CLV_BPS]).toBe(1000n - 200n - 2500n);
    expect(r[ROLLUP_SUM_STAKE_X_CLV]).toBe(
      1000n * 1000n - 2000n * 200n - 500n * 2500n,
    );
    expect(ClvSlabKernel.clvBps(500_000, 550_000)).toBe(1000);
    expect(ClvSlabKernel.crossesKey(-25, -35)).toBe(true);
    expect(ClvSlabKernel.crossesKey(70, 70)).toBe(false);
  });

  test("rollups and counts agree with planes and a scalar reference", () => {
    for (const [cap, rows] of [
      [33, 33],
      [1000, 777],
      [4097, 4097],
    ] as const) {
      const slab = filledSlab(cap, rows, cap);
      const res = evaluateClvSlabKernel(slab);
      const r = slab.rollups;
      expect(BitPlanes.count(slab.plane(PLANE_SPIKE), rows)).toBe(res.spike);
      expect(BitPlanes.count(slab.plane(PLANE_BEAT_CLOSE), rows)).toBe(
        res.beatClose,
      );
      expect(BitPlanes.count(slab.plane(PLANE_STEAM_ALIGN), rows)).toBe(
        res.steamAlign,
      );
      expect(BitPlanes.count(slab.plane(PLANE_KEY_CROSS), rows)).toBe(
        res.keyCross,
      );
      expect(r[ROLLUP_SPIKE_COUNT]).toBe(BigInt(res.spike));
      expect(r[ROLLUP_BEAT_CLOSE_COUNT]).toBe(BigInt(res.beatClose));
      expect(r[ROLLUP_STEAM_ALIGN_COUNT]).toBe(BigInt(res.steamAlign));
      expect(r[ROLLUP_KEY_CROSS_COUNT]).toBe(BigInt(res.keyCross));
      let stake = 0n;
      let clvSum = 0n;
      let weighted = 0n;
      const stakeCol = slab.column(COL_STAKE_CENTS);
      const clvCol = slab.column(COL_CLV_BPS);
      for (let i = 0; i < rows; i++) {
        stake += BigInt(stakeCol[i]!);
        clvSum += BigInt(clvCol[i]!);
        weighted += BigInt(stakeCol[i]!) * BigInt(clvCol[i]!);
      }
      expect(r[ROLLUP_SUM_STAKE_CENTS]).toBe(stake);
      expect(r[ROLLUP_SUM_CLV_BPS]).toBe(clvSum);
      expect(r[ROLLUP_SUM_STAKE_X_CLV]).toBe(weighted);
      // No bit past `rows` is ever set.
      for (let p = 0; p < CLV_PLANE_COUNT; p++) {
        const plane = slab.plane(p as 0 | 1 | 2 | 3);
        let raw = 0;
        for (const w of plane) raw += popcnt32(w);
        expect(raw).toBe(BitPlanes.count(plane, rows));
      }
      // Cross-plane algebra on kernel output: beat & steam & ~spike.
      let ref = 0;
      for (let i = 0; i < rows; i++) {
        const sig = RowAttrMask.signals(slab.rowMasks[i]!);
        if ((sig & 2) !== 0 && (sig & 4) !== 0 && (sig & 1) === 0) ref++;
      }
      expect(
        bitPlaneAnd3NotCount(
          slab.plane(PLANE_BEAT_CLOSE),
          slab.plane(PLANE_STEAM_ALIGN),
          slab.plane(PLANE_SPIKE),
          rows,
        ),
      ).toBe(ref);
    }
  });

  test("deterministic across runs and clears stale plane words", () => {
    const a = filledSlab(500, 500, 3);
    const b = filledSlab(500, 500, 3);
    evaluateClvSlabKernel(a);
    evaluateClvSlabKernel(b);
    evaluateClvSlabKernel(b);
    expect(snapshot(a)).toBe(snapshot(b));
    a.planes.fill(0xffffffff);
    a.clear();
    a.planes.fill(0xffffffff);
    const next = rng(5);
    for (let i = 0; i < 40; i++) a.appendRow(row(next, i));
    evaluateClvSlabKernel(a);
    for (let p = 0; p < CLV_PLANE_COUNT; p++) {
      const plane = a.plane(p as 0 | 1 | 2 | 3);
      expect(plane[1]! >>> 8).toBe(0);
      for (let w = 2; w < plane.length; w++) expect(plane[w]).toBe(0);
    }
  });

  test("weighted sum stays exact past 2^53", () => {
    const slab = ClvSlab.create(64);
    for (let i = 0; i < 64; i++) {
      slab.appendRow({
        eventId: i,
        selectionId: i,
        stakeCents: 0x7fffffff,
        takenProbPpm: 1,
        openProbPpm: 1,
        closeProbPpm: 1_000_000,
        lineTakenX10: 0,
        lineCloseX10: 0,
        placedTsSec: 0,
        attrMask: 0,
      });
    }
    evaluateClvSlabKernel(slab);
    expect(slab.rollups[ROLLUP_SUM_STAKE_X_CLV]).toBe(
      64n * 0x7fffffffn * 1_000_000n,
    );
    expect(slab.rollups[ROLLUP_SUM_STAKE_CENTS]).toBe(64n * 0x7fffffffn);
  });
});

describe("fault paths", () => {
  const H = ClvSlabHeader;

  test("truncated header", () => {
    expectSlabError(
      () => ClvSlab.fromWireBytes(new Uint8Array(0)),
      "ERR_SLAB_WIRE_TRUNCATED",
      "header",
    );
    expectSlabError(
      () => ClvSlab.fromWireBytes(new Uint8Array(127)),
      "ERR_SLAB_WIRE_TRUNCATED",
      "header",
    );
    expectSlabError(
      () => ClvSlab.readHeaderAndRollups(new Uint8Array(64)),
      "ERR_SLAB_WIRE_TRUNCATED",
    );
  });

  test("truncated body", () => {
    const wire = filledSlab(100, 10).toWireBytes();
    expectSlabError(
      () => ClvSlab.fromWireBytes(wire.subarray(0, wire.byteLength - 1)),
      "ERR_SLAB_WIRE_TRUNCATED",
      "slabBytes",
    );
    expectSlabError(
      () => ClvSlab.fromWireBytes(wire.slice(1, wire.byteLength)),
      "ERR_SLAB_WIRE_MAGIC",
    );
  });

  test("bad magic", () => {
    const bytes = patched((v) => v.setUint32(H.MAGIC, 0x42534453, true));
    expectSlabError(
      () => ClvSlab.fromWireBytes(bytes),
      "ERR_SLAB_WIRE_MAGIC",
      "magic",
    );
    expectSlabError(
      () => ClvSlab.readHeaderAndRollups(bytes),
      "ERR_SLAB_WIRE_MAGIC",
    );
  });

  test("bad schema version", () => {
    for (const [major, minor] of [
      [0, 0],
      [2, 0],
      [1, 1],
    ] as const) {
      const bytes = patched((v) => {
        v.setUint16(H.MAJOR, major, true);
        v.setUint16(H.MINOR, minor, true);
      });
      expectSlabError(
        () => ClvSlab.fromWireBytes(bytes),
        "ERR_SLAB_WIRE_VERSION",
        "version",
      );
      expectSlabError(
        () => ClvSlab.readHeaderAndRollups(bytes),
        "ERR_SLAB_WIRE_VERSION",
      );
    }
  });

  test("capacity <= 0", () => {
    for (const cap of [0, -1, -2147483648]) {
      const bytes = patched((v) => v.setInt32(H.CAPACITY, cap, true));
      expectSlabError(
        () => ClvSlab.fromWireBytes(bytes),
        "ERR_SLAB_WIRE_LAYOUT",
        "capacity",
      );
    }
    for (const cap of [0, -5, 1.5, Number.NaN]) {
      expectSlabError(
        () => ClvSlab.create(cap),
        "ERR_SLAB_WIRE_LAYOUT",
        "capacity",
      );
    }
  });

  test("integer overflow in region arithmetic", () => {
    for (const cap of [0x7fffffff, 0x10000000, 100_000_000]) {
      const bytes = patched((v) => v.setInt32(H.CAPACITY, cap, true));
      expectSlabError(
        () => ClvSlab.fromWireBytes(bytes),
        "ERR_SLAB_WIRE_LAYOUT",
        "slabBytes",
      );
    }
    expectSlabError(
      () => ClvSlabLayoutCalculator.compute(2 ** 31),
      "ERR_SLAB_WIRE_LAYOUT",
      "capacity",
    );
  });

  test("length > capacity and negative length", () => {
    for (const len of [101, 0x7fffffff, -1]) {
      const bytes = patched((v) => v.setInt32(H.LENGTH, len, true));
      expectSlabError(
        () => ClvSlab.fromWireBytes(bytes),
        "ERR_SLAB_WIRE_LAYOUT",
        "length",
      );
    }
  });

  test.each([
    ["headerBytes", H.HEADER_BYTES],
    ["offI64", H.OFF_I64],
    ["offBits", H.OFF_BITS],
    ["offRowMasks", H.OFF_ROW_MASKS],
    ["offCols", H.OFF_COLS],
    ["colStrideBytes", H.COL_STRIDE_BYTES],
    ["slabBytes", H.SLAB_BYTES],
    ["planeWords", H.PLANE_WORDS],
  ] as const)("mismatched header field %s", (field, at) => {
    for (const delta of [1, -1, 8, 64]) {
      const bytes = patched((v) =>
        v.setUint32(at, (v.getUint32(at, true) + delta) >>> 0, true),
      );
      expectSlabError(
        () => ClvSlab.fromWireBytes(bytes),
        "ERR_SLAB_WIRE_LAYOUT",
        field,
      );
    }
    const zeroed = patched((v) => v.setUint32(at, 0, true));
    expectSlabError(
      () => ClvSlab.fromWireBytes(zeroed),
      "ERR_SLAB_WIRE_LAYOUT",
      field,
    );
  });

  test.each([
    ["planeCount", H.PLANE_COUNT],
    ["colCount", H.COL_COUNT],
  ] as const)("mismatched header field %s", (field, at) => {
    const bytes = patched((v) =>
      v.setUint16(at, v.getUint16(at, true) + 1, true),
    );
    expectSlabError(
      () => ClvSlab.fromWireBytes(bytes),
      "ERR_SLAB_WIRE_LAYOUT",
      field,
    );
  });

  test("append past capacity", () => {
    const slab = filledSlab(3, 3);
    expect(slab.length).toBe(3);
    expectSlabError(
      () => slab.appendRow(row(rng(1), 3)),
      "ERR_SLAB_CAPACITY_FULL",
      "length",
    );
    expect(slab.length).toBe(3);
    slab.clear();
    expect(slab.appendRow(row(rng(1), 0))).toBe(0);
  });

  test("errors carry name, code and field", () => {
    const err = new SlabWireError("ERR_SLAB_WIRE_MAGIC", "magic", "x");
    expect(err.name).toBe("SlabWireError");
    expect(err.message).toBe("ERR_SLAB_WIRE_MAGIC: x");
    expect(err).toBeInstanceOf(Error);
  });
});
