/**
 * @file lib/board_match_core.ts
 * @description Pure Tier-0 board matching: grade, line-move and price-alert evaluation over
 * TypedArray column slices, keyed through an open-addressed probe table.
 *
 * Contract (pinned by tests/board_match_core.test.ts and tests/tally_allocation_invariant.test.ts):
 * - Keys are two unsigned 32-bit words: `(eventId32, marketId32)`, or the `[lo32, hi32]` halves
 *   of a 64-bit FNV-1a digest from `BoardKeyTable.fnv1a64Into`. Never strings.
 * - The table is power-of-two `Uint32Array` key storage with stride 2 (`keys[2s]`, `keys[2s+1]`)
 *   and an `Int32Array` row column (`-1` = empty slot). It is sized once, holds at most half its
 *   slots (50% max load) and never grows; an insert past that limit fails closed.
 * - Prices are integer cents and lines integer hundredths in `Int32Array` columns; flags are
 *   `Uint32Array` bitsets (bit `row & 31` of word `row >>> 5`), the layout of
 *   `XmlOddsFeedColumnStore.lineUnknownFlags`.
 * - Every per-row and per-probe function allocates nothing: no `Map`/`Set`, no object, array or
 *   string construction, no closures. Allocation happens only in `BoardKeyTable.create`.
 *
 * Nothing imports this module yet; it is wired into the board path in a later change.
 */

export type BoardMatchCoreErrorCode =
  | "ERR_BOARD_TABLE_CAPACITY"
  | "ERR_BOARD_TABLE_FULL"
  | "ERR_BOARD_DUPLICATE_KEY"
  | "ERR_BOARD_COLUMN_LENGTH";

export class BoardMatchCoreError extends Error {
  readonly code: BoardMatchCoreErrorCode;

  constructor(code: BoardMatchCoreErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "BoardMatchCoreError";
    this.code = code;
  }
}

/** Grade codes written by the grade evaluators. */
export const GRADE_UNKNOWN = 0;
export const GRADE_WIN = 1;
export const GRADE_LOSS = 2;
export const GRADE_PUSH = 3;

/** Row value of an empty probe slot. */
export const BOARD_EMPTY_ROW = -1;

/** Largest slot count the table allocates (2^30 slots, 8 GiB of keys): a sizing bug, not a board. */
const MAX_SLOTS = 1 << 30;

export interface BoardKeyTableColumns {
  /** `slots - 1`; `slots` is a power of two. */
  readonly mask: number;
  /** Stride-2 key words: slot `s` holds `keys[2s]` (k0) and `keys[2s+1]` (k1). */
  readonly keys: Uint32Array;
  /** Row index per slot, `BOARD_EMPTY_ROW` when the slot is free. */
  readonly rows: Int32Array;
  /** Occupied slots. */
  size: number;
  /** `slots >>> 1`: the 50% load ceiling. */
  readonly maxSize: number;
}

export class BoardKeyTable {
  /** A table that holds `maxEntries` keys at no more than 50% load. Allocates once. */
  static create(maxEntries: number): BoardKeyTableColumns {
    if (!Number.isInteger(maxEntries) || maxEntries < 0) {
      throw new BoardMatchCoreError(
        "ERR_BOARD_TABLE_CAPACITY",
        `maxEntries must be a non-negative integer, got ${maxEntries}`,
      );
    }
    let slots = 2;
    while (slots < maxEntries * 2) {
      slots *= 2;
      if (slots > MAX_SLOTS) {
        throw new BoardMatchCoreError(
          "ERR_BOARD_TABLE_CAPACITY",
          `maxEntries ${maxEntries} exceeds the ${MAX_SLOTS >>> 1}-entry ceiling`,
        );
      }
    }
    return {
      mask: slots - 1,
      keys: new Uint32Array(slots * 2),
      rows: new Int32Array(slots).fill(BOARD_EMPTY_ROW),
      size: 0,
      maxSize: slots >>> 1,
    };
  }

  /** 32-bit mix of the two key words (murmur3 finalizer); integer math only. */
  static hash(k0: number, k1: number): number {
    let h = Math.imul(k0 ^ Math.imul(k1, 0x9e3779b1), 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
  }

  /** Row stored under `(k0, k1)`, or `BOARD_EMPTY_ROW`. Linear probing; allocation-free. */
  static find(table: BoardKeyTableColumns, k0: number, k1: number): number {
    const a = k0 >>> 0;
    const b = k1 >>> 0;
    const mask = table.mask;
    const keys = table.keys;
    const rows = table.rows;
    let slot = BoardKeyTable.hash(a, b) & mask;
    for (let probes = 0; probes <= mask; probes++) {
      const row = rows[slot]!;
      if (row === BOARD_EMPTY_ROW) return BOARD_EMPTY_ROW;
      if (keys[slot * 2] === a && keys[slot * 2 + 1] === b) return row;
      slot = (slot + 1) & mask;
    }
    return BOARD_EMPTY_ROW;
  }

  /** Store `row` under `(k0, k1)`. Fails closed on a duplicate key or past 50% load. */
  static insert(
    table: BoardKeyTableColumns,
    k0: number,
    k1: number,
    row: number,
  ): void {
    if (!Number.isInteger(row) || row < 0 || row > 0x7fff_ffff) {
      throw new BoardMatchCoreError(
        "ERR_BOARD_TABLE_CAPACITY",
        `row must be a non-negative int32, got ${row}`,
      );
    }
    const a = k0 >>> 0;
    const b = k1 >>> 0;
    let slot = BoardKeyTable.hash(a, b) & table.mask;
    for (;;) {
      const existing = table.rows[slot]!;
      if (existing === BOARD_EMPTY_ROW) break;
      if (table.keys[slot * 2] === a && table.keys[slot * 2 + 1] === b) {
        throw new BoardMatchCoreError(
          "ERR_BOARD_DUPLICATE_KEY",
          `key (${a}, ${b}) already maps to row ${existing}`,
        );
      }
      slot = (slot + 1) & table.mask;
    }
    if (table.size >= table.maxSize) {
      throw new BoardMatchCoreError(
        "ERR_BOARD_TABLE_FULL",
        `table holds ${table.size} of ${table.maxSize} keys (50% load ceiling)`,
      );
    }
    table.keys[slot * 2] = a;
    table.keys[slot * 2 + 1] = b;
    table.rows[slot] = row;
    table.size++;
  }

  /** A table mapping `(k0Col[i], k1Col[i])` to row `i` for the first `count` rows. */
  static fromColumns(
    k0Col: Uint32Array,
    k1Col: Uint32Array,
    count: number,
  ): BoardKeyTableColumns {
    BoardMatchCore.requireLength("k0Col", k0Col.length, count);
    BoardMatchCore.requireLength("k1Col", k1Col.length, count);
    const table = BoardKeyTable.create(count);
    for (let row = 0; row < count; row++) {
      BoardKeyTable.insert(table, k0Col[row]!, k1Col[row]!, row);
    }
    return table;
  }

  /**
   * 64-bit FNV-1a of `bytes[start, end)` written as `[lo32, hi32]` into `out[outIndex]` and
   * `out[outIndex + 1]`, for string ids encoded once on the cold path. 16-bit limb arithmetic,
   * so no BigInt is created.
   */
  static fnv1a64Into(
    bytes: Uint8Array,
    start: number,
    end: number,
    out: Uint32Array,
    outIndex: number,
  ): void {
    // Offset basis 0xcbf29ce484222325 as four 16-bit limbs, least significant first.
    let h0 = 0x2325;
    let h1 = 0x8422;
    let h2 = 0x9ce4;
    let h3 = 0xcbf2;
    for (let i = start; i < end; i++) {
      h0 ^= bytes[i]!;
      // Multiply by the FNV prime 0x100000001b3 = 2^40 + 0x1b3, modulo 2^64.
      const t0 = h0 * 0x1b3;
      const t1 = h1 * 0x1b3;
      const t2 = h2 * 0x1b3;
      const t3 = h3 * 0x1b3;
      const n0 = t0 & 0xffff;
      let carry = t0 >>> 16;
      const n1 = (t1 + carry) & 0xffff;
      carry = (t1 + carry) >>> 16;
      const n2 = (t2 + carry + (h0 << 8)) & 0xffff;
      carry = (t2 + carry + (h0 << 8)) >>> 16;
      const n3 = (t3 + carry + (h1 << 8)) & 0xffff;
      h0 = n0;
      h1 = n1;
      h2 = n2;
      h3 = n3;
    }
    out[outIndex] = ((h1 << 16) | h0) >>> 0;
    out[outIndex + 1] = ((h3 << 16) | h2) >>> 0;
  }
}

export class BoardMatchCore {
  static requireLength(name: string, actual: number, needed: number): void {
    if (actual < needed) {
      throw new BoardMatchCoreError(
        "ERR_BOARD_COLUMN_LENGTH",
        `${name} has ${actual} rows, ${needed} needed`,
      );
    }
  }

  static isBitSet(flags: Uint32Array | undefined, row: number): boolean {
    if (flags === undefined) return false;
    return ((flags[row >>> 5] ?? 0) & (1 << (row & 31))) !== 0;
  }

  static setBit(flags: Uint32Array, row: number): void {
    const word = row >>> 5;
    flags[word] = (flags[word] ?? 0) | (1 << (row & 31));
  }

  /**
   * Totals: `sides[i]` is +1 for over and -1 for under. Over wins when the final total is above
   * the line, under when below, equal is a push. A row flagged in `lineUnknownFlags` or with a
   * side other than ±1 grades `GRADE_UNKNOWN`.
   */
  static gradeTotalsInto(
    lineHundredths: Int32Array,
    totalHundredths: Int32Array,
    sides: Int8Array,
    lineUnknownFlags: Uint32Array | undefined,
    out: Uint8Array,
    count: number,
  ): void {
    BoardMatchCore.requireLength(
      "lineHundredths",
      lineHundredths.length,
      count,
    );
    BoardMatchCore.requireLength(
      "totalHundredths",
      totalHundredths.length,
      count,
    );
    BoardMatchCore.requireLength("sides", sides.length, count);
    BoardMatchCore.requireLength("out", out.length, count);
    for (let row = 0; row < count; row++) {
      const side = sides[row]!;
      if (
        (side !== 1 && side !== -1) ||
        BoardMatchCore.isBitSet(lineUnknownFlags, row)
      ) {
        out[row] = GRADE_UNKNOWN;
        continue;
      }
      const diff = side * (totalHundredths[row]! - lineHundredths[row]!);
      out[row] = diff > 0 ? GRADE_WIN : diff < 0 ? GRADE_LOSS : GRADE_PUSH;
    }
  }

  /**
   * Spreads: `lineHundredths[i]` is the bettor's line (`-350` = -3.5) and `marginHundredths[i]`
   * the bettor's side final margin (own score minus opponent). The bet covers when
   * margin + line > 0, loses below 0, pushes at 0. A row flagged unknown grades `GRADE_UNKNOWN`.
   */
  static gradeSpreadsInto(
    lineHundredths: Int32Array,
    marginHundredths: Int32Array,
    lineUnknownFlags: Uint32Array | undefined,
    out: Uint8Array,
    count: number,
  ): void {
    BoardMatchCore.requireLength(
      "lineHundredths",
      lineHundredths.length,
      count,
    );
    BoardMatchCore.requireLength(
      "marginHundredths",
      marginHundredths.length,
      count,
    );
    BoardMatchCore.requireLength("out", out.length, count);
    for (let row = 0; row < count; row++) {
      if (BoardMatchCore.isBitSet(lineUnknownFlags, row)) {
        out[row] = GRADE_UNKNOWN;
        continue;
      }
      const covered = marginHundredths[row]! + lineHundredths[row]!;
      out[row] =
        covered > 0 ? GRADE_WIN : covered < 0 ? GRADE_LOSS : GRADE_PUSH;
    }
  }

  /**
   * Line moves between two board snapshots. For each current row, the previous row with the same
   * key is found through `previous`; `deltaOut[i]` is current minus previous line hundredths and
   * row `i` is set in `movedFlags` when |delta| >= `thresholdHundredths`. A row with no previous
   * key, or an unknown line on either side, gets delta 0 and no flag. Returns the moved count.
   */
  static lineMovesInto(
    previous: BoardKeyTableColumns,
    previousLineHundredths: Int32Array,
    previousLineUnknownFlags: Uint32Array | undefined,
    eventId32: Uint32Array,
    marketId32: Uint32Array,
    lineHundredths: Int32Array,
    lineUnknownFlags: Uint32Array | undefined,
    count: number,
    thresholdHundredths: number,
    deltaOut: Int32Array,
    movedFlags: Uint32Array,
  ): number {
    BoardMatchCore.requireLength("eventId32", eventId32.length, count);
    BoardMatchCore.requireLength("marketId32", marketId32.length, count);
    BoardMatchCore.requireLength(
      "lineHundredths",
      lineHundredths.length,
      count,
    );
    BoardMatchCore.requireLength("deltaOut", deltaOut.length, count);
    BoardMatchCore.requireLength(
      "movedFlags",
      movedFlags.length,
      (count + 31) >>> 5,
    );
    let moved = 0;
    for (let row = 0; row < count; row++) {
      deltaOut[row] = 0;
      if (BoardMatchCore.isBitSet(lineUnknownFlags, row)) continue;
      const prior = BoardKeyTable.find(
        previous,
        eventId32[row]!,
        marketId32[row]!,
      );
      if (prior === BOARD_EMPTY_ROW) continue;
      if (BoardMatchCore.isBitSet(previousLineUnknownFlags, prior)) continue;
      const delta = lineHundredths[row]! - previousLineHundredths[prior]!;
      deltaOut[row] = delta;
      if (delta >= thresholdHundredths || -delta >= thresholdHundredths) {
        BoardMatchCore.setBit(movedFlags, row);
        moved++;
      }
    }
    return moved;
  }

  /**
   * Price alerts. `alerts` maps a key to an alert row; `alertThresholdCents[a]` is that alert's
   * trigger and `alertDirection[a]` is +1 (fire at or above) or -1 (fire at or below). Row `i` is
   * set in `firedFlags` when its key has an alert whose condition its price meets. Returns the
   * fired count.
   */
  static priceAlertsInto(
    alerts: BoardKeyTableColumns,
    alertThresholdCents: Int32Array,
    alertDirection: Int8Array,
    eventId32: Uint32Array,
    marketId32: Uint32Array,
    priceCents: Int32Array,
    count: number,
    firedFlags: Uint32Array,
  ): number {
    BoardMatchCore.requireLength("eventId32", eventId32.length, count);
    BoardMatchCore.requireLength("marketId32", marketId32.length, count);
    BoardMatchCore.requireLength("priceCents", priceCents.length, count);
    BoardMatchCore.requireLength(
      "firedFlags",
      firedFlags.length,
      (count + 31) >>> 5,
    );
    let fired = 0;
    for (let row = 0; row < count; row++) {
      const alert = BoardKeyTable.find(
        alerts,
        eventId32[row]!,
        marketId32[row]!,
      );
      if (alert === BOARD_EMPTY_ROW) continue;
      const threshold = alertThresholdCents[alert]!;
      const direction = alertDirection[alert]!;
      const price = priceCents[row]!;
      if (
        (direction === 1 && price >= threshold) ||
        (direction === -1 && price <= threshold)
      ) {
        BoardMatchCore.setBit(firedFlags, row);
        fired++;
      }
    }
    return fired;
  }
}
