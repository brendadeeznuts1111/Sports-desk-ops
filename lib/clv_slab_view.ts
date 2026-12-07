/**
 * @file lib/clv_slab_view.ts
 * @description Self-describing contiguous arena slab for CLV rows (`ClvSlab`).
 *
 * One `ArrayBuffer`, little-endian, every region 64-byte aligned:
 *
 * | Region      | Offset        | Size                               | View             |
 * | ----------- | ------------- | ---------------------------------- | ---------------- |
 * | header      | 0             | 64                                 | `DataView`       |
 * | rollups     | `offI64` = 64 | 64 (8 slots)                       | `BigInt64Array`  |
 * | bit-planes  | `offBits`     | 4 x `ceil(capacity / 32)` x 4      | `Uint32Array`    |
 * | row masks   | `offRowMasks` | `capacity` x 4                     | `Uint32Array`    |
 * | columns     | `offCols`     | 10 x `colStrideBytes`              | `Int32Array` x10 |
 *
 * The first 128 bytes (header + rollups) are a compact summary that
 * {@link ClvSlab.readHeaderAndRollups} can read from a prefix slice alone.
 *
 * Header (byte offset: field): 0 `u32` magic `"SDSB"` (0x53445342), 4 `u16`
 * major, 6 `u16` minor, 8 `u32` headerBytes, 12 `u32` reserved, 16 `i32`
 * capacity, 20 `i32` length, 24 `u32` offI64, 28 `u32` offBits, 32 `u32`
 * offRowMasks, 36 `u32` offCols, 40 `u32` colStrideBytes, 44 `u32` slabBytes,
 * 48 `u16` planeCount, 50 `u16` colCount, 52 `u32` planeWords, 56..63 reserved.
 *
 * {@link ClvSlab.fromWireBytes} recomputes the layout from `capacity` and
 * rejects any header that disagrees with it, so a peer cannot point a view
 * outside the buffer. Typed-array views use host byte order; the slab refuses
 * to attach on a big-endian host.
 */

import { CLV_PLANE_COUNT, type ClvPlaneIndex } from "./clv_bit_planes.ts";

export const CLV_SLAB_MAGIC = 0x53445342 as const;
export const CLV_SLAB_SCHEMA_MAJOR = 1 as const;
export const CLV_SLAB_SCHEMA_MINOR = 0 as const;
export const CLV_SLAB_HEADER_BYTES = 64 as const;
export const CLV_SLAB_ROLLUP_SLOTS = 8 as const;
/** Header plus rollups: the compact summary prefix. */
export const CLV_SLAB_PREFIX_BYTES = 128 as const;
export const CLV_SLAB_REGION_ALIGN = 64 as const;
export const CLV_SLAB_COLUMN_COUNT = 10 as const;
/** Largest representable slab: `slabBytes` is a `u32` header field. */
export const CLV_SLAB_MAX_BYTES = 0xffffffff as const;

/** Int32 SoA column indices. `COL_CLV_BPS` is derived by the kernel. */
export const COL_EVENT_ID = 0 as const;
export const COL_SELECTION_ID = 1 as const;
export const COL_STAKE_CENTS = 2 as const;
/** Implied probability at placement, parts per million. */
export const COL_TAKEN_PROB_PPM = 3 as const;
/** Implied probability at open, parts per million. */
export const COL_OPEN_PROB_PPM = 4 as const;
/** Implied probability at close, parts per million. */
export const COL_CLOSE_PROB_PPM = 5 as const;
/** Spread/total line at placement, x10 (−3.5 → −35). */
export const COL_LINE_TAKEN_X10 = 6 as const;
/** Spread/total line at close, x10. */
export const COL_LINE_CLOSE_X10 = 7 as const;
/** Placement time, seconds. */
export const COL_PLACED_TS_SEC = 8 as const;
/** Closing-line value, basis points of the taken probability (kernel output). */
export const COL_CLV_BPS = 9 as const;

export type ClvColumnIndex =
  | typeof COL_EVENT_ID
  | typeof COL_SELECTION_ID
  | typeof COL_STAKE_CENTS
  | typeof COL_TAKEN_PROB_PPM
  | typeof COL_OPEN_PROB_PPM
  | typeof COL_CLOSE_PROB_PPM
  | typeof COL_LINE_TAKEN_X10
  | typeof COL_LINE_CLOSE_X10
  | typeof COL_PLACED_TS_SEC
  | typeof COL_CLV_BPS;

/** BigInt64 rollup slot indices (written by the kernel). */
export const ROLLUP_ROWS = 0 as const;
export const ROLLUP_SUM_STAKE_CENTS = 1 as const;
export const ROLLUP_SUM_CLV_BPS = 2 as const;
export const ROLLUP_SUM_STAKE_X_CLV = 3 as const;
export const ROLLUP_SPIKE_COUNT = 4 as const;
export const ROLLUP_BEAT_CLOSE_COUNT = 5 as const;
export const ROLLUP_STEAM_ALIGN_COUNT = 6 as const;
export const ROLLUP_KEY_CROSS_COUNT = 7 as const;

/** Header byte offsets. */
export class ClvSlabHeader {
  static readonly MAGIC = 0 as const;
  static readonly MAJOR = 4 as const;
  static readonly MINOR = 6 as const;
  static readonly HEADER_BYTES = 8 as const;
  static readonly CAPACITY = 16 as const;
  static readonly LENGTH = 20 as const;
  static readonly OFF_I64 = 24 as const;
  static readonly OFF_BITS = 28 as const;
  static readonly OFF_ROW_MASKS = 32 as const;
  static readonly OFF_COLS = 36 as const;
  static readonly COL_STRIDE_BYTES = 40 as const;
  static readonly SLAB_BYTES = 44 as const;
  static readonly PLANE_COUNT = 48 as const;
  static readonly COL_COUNT = 50 as const;
  static readonly PLANE_WORDS = 52 as const;
}

export type SlabWireErrorCode =
  | "ERR_SLAB_WIRE_MAGIC"
  | "ERR_SLAB_WIRE_VERSION"
  | "ERR_SLAB_WIRE_TRUNCATED"
  | "ERR_SLAB_WIRE_LAYOUT"
  | "ERR_SLAB_CAPACITY_FULL";

/** Fail-closed slab fault. `field` names the header field or input that failed. */
export class SlabWireError extends Error {
  readonly code: SlabWireErrorCode;
  readonly field: string;
  constructor(code: SlabWireErrorCode, field: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "SlabWireError";
    this.code = code;
    this.field = field;
  }
}

/** Deterministic region layout for a given capacity. */
export interface ClvSlabLayout {
  readonly capacity: number;
  readonly planeWords: number;
  readonly offI64: number;
  readonly offBits: number;
  readonly offRowMasks: number;
  readonly offCols: number;
  readonly colStrideBytes: number;
  readonly slabBytes: number;
}

/** Summary read from the 128-byte prefix. */
export interface ClvSlabSummary {
  readonly major: number;
  readonly minor: number;
  readonly capacity: number;
  readonly length: number;
  readonly slabBytes: number;
  readonly rollups: BigInt64Array;
}

/** One row for {@link ClvSlab.appendRow}. `COL_CLV_BPS` starts at 0 until the kernel runs. */
export interface ClvRowInput {
  readonly eventId: number;
  readonly selectionId: number;
  readonly stakeCents: number;
  readonly takenProbPpm: number;
  readonly openProbPpm: number;
  readonly closeProbPpm: number;
  readonly lineTakenX10: number;
  readonly lineCloseX10: number;
  readonly placedTsSec: number;
  readonly attrMask: number;
}

const HOST_LITTLE_ENDIAN: boolean =
  new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export class ClvSlabLayoutCalculator {
  static align(n: number): number {
    return Math.ceil(n / CLV_SLAB_REGION_ALIGN) * CLV_SLAB_REGION_ALIGN;
  }

  /**
   * Compute the layout for `capacity` rows. Arithmetic runs in exact doubles
   * (all intermediates stay far below 2^53) and the result must fit the `u32`
   * `slabBytes` field, so overflow is detected rather than wrapped.
   */
  static compute(capacity: number): ClvSlabLayout {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_LAYOUT",
        "capacity",
        `capacity must be a positive integer, got ${capacity}`,
      );
    }
    if (capacity > 0x7fffffff) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_LAYOUT",
        "capacity",
        `capacity ${capacity} exceeds the i32 header field`,
      );
    }
    const align = ClvSlabLayoutCalculator.align;
    const planeWords = Math.ceil(capacity / 32);
    const offI64 = CLV_SLAB_HEADER_BYTES;
    const offBits = align(offI64 + CLV_SLAB_ROLLUP_SLOTS * 8);
    const offRowMasks = align(offBits + CLV_PLANE_COUNT * planeWords * 4);
    const offCols = align(offRowMasks + capacity * 4);
    const colStrideBytes = align(capacity * 4);
    const slabBytes = offCols + CLV_SLAB_COLUMN_COUNT * colStrideBytes;
    if (!Number.isSafeInteger(slabBytes) || slabBytes > CLV_SLAB_MAX_BYTES) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_LAYOUT",
        "slabBytes",
        `integer overflow: capacity ${capacity} needs ${slabBytes} bytes (max ${CLV_SLAB_MAX_BYTES})`,
      );
    }
    return {
      capacity,
      planeWords,
      offI64,
      offBits,
      offRowMasks,
      offCols,
      colStrideBytes,
      slabBytes,
    };
  }
}

export class ClvSlab {
  readonly buffer: ArrayBufferLike;
  readonly byteOffset: number;
  readonly layout: ClvSlabLayout;
  readonly header: DataView;
  readonly rollups: BigInt64Array;
  /** All planes back to back: plane `p` is words `[p * planeWords, (p + 1) * planeWords)`. */
  readonly planes: Uint32Array;
  readonly rowMasks: Uint32Array;
  readonly columns: readonly Int32Array[];

  private constructor(
    buffer: ArrayBufferLike,
    byteOffset: number,
    layout: ClvSlabLayout,
  ) {
    if (!HOST_LITTLE_ENDIAN) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_LAYOUT",
        "endianness",
        "ClvSlab requires a little-endian host",
      );
    }
    this.buffer = buffer;
    this.byteOffset = byteOffset;
    this.layout = layout;
    const cap = layout.capacity;
    this.header = new DataView(buffer, byteOffset, CLV_SLAB_HEADER_BYTES);
    this.rollups = new BigInt64Array(
      buffer,
      byteOffset + layout.offI64,
      CLV_SLAB_ROLLUP_SLOTS,
    );
    this.planes = new Uint32Array(
      buffer,
      byteOffset + layout.offBits,
      CLV_PLANE_COUNT * layout.planeWords,
    );
    this.rowMasks = new Uint32Array(
      buffer,
      byteOffset + layout.offRowMasks,
      cap,
    );
    const cols: Int32Array[] = [];
    for (let c = 0; c < CLV_SLAB_COLUMN_COUNT; c++) {
      cols.push(
        new Int32Array(
          buffer,
          byteOffset + layout.offCols + c * layout.colStrideBytes,
          cap,
        ),
      );
    }
    this.columns = cols;
  }

  /** Allocate an empty slab with a fresh header. */
  static create(capacity: number): ClvSlab {
    const layout = ClvSlabLayoutCalculator.compute(capacity);
    const slab = new ClvSlab(new ArrayBuffer(layout.slabBytes), 0, layout);
    ClvSlab.initHeader(slab.header, layout);
    return slab;
  }

  private static initHeader(h: DataView, l: ClvSlabLayout): void {
    const H = ClvSlabHeader;
    h.setUint32(H.MAGIC, CLV_SLAB_MAGIC, true);
    h.setUint16(H.MAJOR, CLV_SLAB_SCHEMA_MAJOR, true);
    h.setUint16(H.MINOR, CLV_SLAB_SCHEMA_MINOR, true);
    h.setUint32(H.HEADER_BYTES, CLV_SLAB_HEADER_BYTES, true);
    h.setInt32(H.CAPACITY, l.capacity, true);
    h.setInt32(H.LENGTH, 0, true);
    h.setUint32(H.OFF_I64, l.offI64, true);
    h.setUint32(H.OFF_BITS, l.offBits, true);
    h.setUint32(H.OFF_ROW_MASKS, l.offRowMasks, true);
    h.setUint32(H.OFF_COLS, l.offCols, true);
    h.setUint32(H.COL_STRIDE_BYTES, l.colStrideBytes, true);
    h.setUint32(H.SLAB_BYTES, l.slabBytes, true);
    h.setUint16(H.PLANE_COUNT, CLV_PLANE_COUNT, true);
    h.setUint16(H.COL_COUNT, CLV_SLAB_COLUMN_COUNT, true);
    h.setUint32(H.PLANE_WORDS, l.planeWords, true);
  }

  /** Magic and schema checks shared by the full attach and the prefix read. */
  private static checkPrefix(view: DataView, byteLength: number): void {
    if (byteLength < CLV_SLAB_PREFIX_BYTES) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_TRUNCATED",
        "header",
        `need at least ${CLV_SLAB_PREFIX_BYTES} bytes, got ${byteLength}`,
      );
    }
    const H = ClvSlabHeader;
    const magic = view.getUint32(H.MAGIC, true);
    if (magic !== CLV_SLAB_MAGIC) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_MAGIC",
        "magic",
        `expected 0x${CLV_SLAB_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
      );
    }
    const major = view.getUint16(H.MAJOR, true);
    const minor = view.getUint16(H.MINOR, true);
    if (major !== CLV_SLAB_SCHEMA_MAJOR || minor > CLV_SLAB_SCHEMA_MINOR) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_VERSION",
        "version",
        `unsupported schema ${major}.${minor} (supported ${CLV_SLAB_SCHEMA_MAJOR}.${CLV_SLAB_SCHEMA_MINOR})`,
      );
    }
    ClvSlab.expectField(
      view,
      "headerBytes",
      H.HEADER_BYTES,
      CLV_SLAB_HEADER_BYTES,
    );
    ClvSlab.expectField(view, "offI64", H.OFF_I64, CLV_SLAB_HEADER_BYTES);
  }

  private static expectField(
    view: DataView,
    field: string,
    at: number,
    expected: number,
  ): void {
    const actual = view.getUint32(at, true);
    if (actual !== expected) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_LAYOUT",
        field,
        `header ${field} is ${actual}, layout requires ${expected}`,
      );
    }
  }

  private static expectField16(
    view: DataView,
    field: string,
    at: number,
    expected: number,
  ): void {
    const actual = view.getUint16(at, true);
    if (actual !== expected) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_LAYOUT",
        field,
        `header ${field} is ${actual}, layout requires ${expected}`,
      );
    }
  }

  /**
   * Validate a header and return the layout it describes. Every offset is
   * recomputed from `capacity`; a header that disagrees is rejected.
   */
  static validateHeader(view: DataView, byteLength: number): ClvSlabLayout {
    ClvSlab.checkPrefix(view, byteLength);
    const H = ClvSlabHeader;
    ClvSlab.expectField16(view, "planeCount", H.PLANE_COUNT, CLV_PLANE_COUNT);
    ClvSlab.expectField16(view, "colCount", H.COL_COUNT, CLV_SLAB_COLUMN_COUNT);
    const capacity = view.getInt32(H.CAPACITY, true);
    if (capacity <= 0) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_LAYOUT",
        "capacity",
        `capacity must be > 0, got ${capacity}`,
      );
    }
    const layout = ClvSlabLayoutCalculator.compute(capacity);
    const length = view.getInt32(H.LENGTH, true);
    if (length < 0 || length > capacity) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_LAYOUT",
        "length",
        `length ${length} outside [0, capacity ${capacity}]`,
      );
    }
    ClvSlab.expectField(view, "offBits", H.OFF_BITS, layout.offBits);
    ClvSlab.expectField(
      view,
      "offRowMasks",
      H.OFF_ROW_MASKS,
      layout.offRowMasks,
    );
    ClvSlab.expectField(view, "offCols", H.OFF_COLS, layout.offCols);
    ClvSlab.expectField(
      view,
      "colStrideBytes",
      H.COL_STRIDE_BYTES,
      layout.colStrideBytes,
    );
    ClvSlab.expectField(view, "slabBytes", H.SLAB_BYTES, layout.slabBytes);
    ClvSlab.expectField(view, "planeWords", H.PLANE_WORDS, layout.planeWords);
    if (byteLength < layout.slabBytes) {
      throw new SlabWireError(
        "ERR_SLAB_WIRE_TRUNCATED",
        "slabBytes",
        `header declares ${layout.slabBytes} bytes, buffer has ${byteLength}`,
      );
    }
    return layout;
  }

  /**
   * Attach to wire bytes (a `Bun.mmap` mapping, a WebSocket frame, a
   * decompressed buffer). Zero-copy when `bytes.byteOffset` is 8-byte aligned;
   * otherwise the slab region is copied once into a fresh aligned buffer.
   * Trailing bytes past `slabBytes` are ignored.
   */
  static fromWireBytes(bytes: Uint8Array): ClvSlab {
    const view = new DataView(
      bytes.buffer,
      bytes.byteOffset,
      Math.min(bytes.byteLength, CLV_SLAB_PREFIX_BYTES),
    );
    const layout = ClvSlab.validateHeader(view, bytes.byteLength);
    if ((bytes.byteOffset & 7) === 0) {
      return new ClvSlab(bytes.buffer, bytes.byteOffset, layout);
    }
    const copy = new Uint8Array(layout.slabBytes);
    copy.set(bytes.subarray(0, layout.slabBytes));
    return new ClvSlab(copy.buffer, 0, layout);
  }

  /**
   * Read header and rollups from the 128-byte prefix alone (no body needed,
   * no typed-array alignment needed). Fills `rollupsOut` in place so repeated
   * telemetry reads can reuse one array.
   */
  static readHeaderAndRollups(
    bytes: Uint8Array,
    rollupsOut: BigInt64Array = new BigInt64Array(CLV_SLAB_ROLLUP_SLOTS),
  ): ClvSlabSummary {
    if (rollupsOut.length < CLV_SLAB_ROLLUP_SLOTS) {
      throw new RangeError(
        `rollupsOut needs ${CLV_SLAB_ROLLUP_SLOTS} slots, got ${rollupsOut.length}`,
      );
    }
    const view = new DataView(
      bytes.buffer,
      bytes.byteOffset,
      Math.min(bytes.byteLength, CLV_SLAB_PREFIX_BYTES),
    );
    ClvSlab.checkPrefix(view, bytes.byteLength);
    const H = ClvSlabHeader;
    for (let i = 0; i < CLV_SLAB_ROLLUP_SLOTS; i++) {
      rollupsOut[i] = view.getBigInt64(CLV_SLAB_HEADER_BYTES + i * 8, true);
    }
    return {
      major: view.getUint16(H.MAJOR, true),
      minor: view.getUint16(H.MINOR, true),
      capacity: view.getInt32(H.CAPACITY, true),
      length: view.getInt32(H.LENGTH, true),
      slabBytes: view.getUint32(H.SLAB_BYTES, true),
      rollups: rollupsOut,
    };
  }

  get capacity(): number {
    return this.layout.capacity;
  }

  /** Live row count; stored in the header so it travels with the bytes. */
  get length(): number {
    return this.header.getInt32(ClvSlabHeader.LENGTH, true);
  }

  /** Zero-copy view of the whole slab, ready for `Bun.write` / a socket / compression. */
  toWireBytes(): Uint8Array {
    return new Uint8Array(this.buffer, this.byteOffset, this.layout.slabBytes);
  }

  /** The 128-byte header + rollup prefix as a zero-copy view. */
  prefixBytes(): Uint8Array {
    return new Uint8Array(this.buffer, this.byteOffset, CLV_SLAB_PREFIX_BYTES);
  }

  column(index: ClvColumnIndex): Int32Array {
    return this.columns[index]!;
  }

  /** Zero-copy view of one plane. */
  plane(index: ClvPlaneIndex): Uint32Array {
    const w = this.layout.planeWords;
    return this.planes.subarray(index * w, (index + 1) * w);
  }

  /** Append one row; throws `ERR_SLAB_CAPACITY_FULL` when `length >= capacity`. */
  appendRow(row: ClvRowInput): number {
    const i = this.length;
    if (i >= this.layout.capacity) {
      throw new SlabWireError(
        "ERR_SLAB_CAPACITY_FULL",
        "length",
        `slab is full at capacity ${this.layout.capacity}`,
      );
    }
    const c = this.columns;
    c[COL_EVENT_ID]![i] = row.eventId | 0;
    c[COL_SELECTION_ID]![i] = row.selectionId | 0;
    c[COL_STAKE_CENTS]![i] = row.stakeCents | 0;
    c[COL_TAKEN_PROB_PPM]![i] = row.takenProbPpm | 0;
    c[COL_OPEN_PROB_PPM]![i] = row.openProbPpm | 0;
    c[COL_CLOSE_PROB_PPM]![i] = row.closeProbPpm | 0;
    c[COL_LINE_TAKEN_X10]![i] = row.lineTakenX10 | 0;
    c[COL_LINE_CLOSE_X10]![i] = row.lineCloseX10 | 0;
    c[COL_PLACED_TS_SEC]![i] = row.placedTsSec | 0;
    c[COL_CLV_BPS]![i] = 0;
    this.rowMasks[i] = row.attrMask >>> 0;
    this.header.setInt32(ClvSlabHeader.LENGTH, i + 1, true);
    return i;
  }

  /** Reset to empty without reallocating; zeroes rollups and planes. */
  clear(): void {
    this.header.setInt32(ClvSlabHeader.LENGTH, 0, true);
    this.rollups.fill(0n);
    this.planes.fill(0);
  }
}
