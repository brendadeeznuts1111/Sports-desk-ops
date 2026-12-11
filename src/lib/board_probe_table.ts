/**
 * @file src/lib/board_probe_table.ts
 * @description Tier-0 board key index over an `XmlOddsFeedColumnStore`: an open-addressed
 * probe table from `(eventId32, marketKey15)` to a key, plus a CSR range of that key's rows.
 *
 * Contract (pinned by tests/board_probe_table.test.ts and tests/tally_allocation_invariant.test.ts):
 * - `slotWords32` is a power-of-two `Uint32Array` with stride 2: `[eventId32, keyIndex + 1]`, where
 *   a second word of 0 marks an empty slot. `S = nextPow2(max(1024, 2 * maxRows))`, so at most
 *   `maxRows` keys keep the load at or below 0.5. The table never grows.
 * - Keys hash with `BoardKeyTable.hash` from `lib/board_match_core.ts` (one mix for every
 *   Tier-0 table) over `eventId32` and the 15-bit market key; the market key itself is checked
 *   against `keyMarket15[keyIndex]`.
 * - Rows sharing a key (alternate lines) form one CSR range: `keyRows[keyRowStart[k] ..
 *   keyRowStart[k] + keyRowCount[k])`, in document order.
 * - A row whose event id is 0 (absent or unparseable `@id`) is not indexed; it is counted in
 *   `missingEventIdCount`.
 * - `probeBoardKey` and the rebuild loops allocate nothing. Allocation happens only in
 *   `createBoardProbeIndex`; a store larger than `maxRows` throws `DodGateFailureError`.
 *
 * `eventId32` parameters accept a raw column read or an `EventId` (its uint32 runtime value).
 */

import { BoardKeyTable } from "../../lib/board_match_core.ts";
import { DodGateFailureError } from "../../lib/bridge_and_channel_router.ts";
import type { XmlOddsFeedColumnStore } from "./xml_feed_spine_hydrator.ts";

/** Returned by `probeBoardKey` when the key is absent. */
export const BOARD_KEY_ABSENT = -1;

/** Marks a row that was not indexed (event id 0) in `rowKeyIndex`. */
export const BOARD_ROW_UNINDEXED = 0xffff_ffff;

const MIN_SLOTS = 1024;
const MAX_ROWS = 1 << 28;

export interface BoardProbeIndex {
  readonly maxRows: number;
  /** `slots - 1`. */
  readonly slotMask: number;
  /** Stride-2 slot words: `[eventId32, keyIndex + 1]`; `0` in the second word = empty. */
  readonly slotWords32: Uint32Array;
  /** Event id of key `k`. */
  readonly keyEvent32: Uint32Array;
  /** 15-bit market key of key `k`. */
  readonly keyMarket15: Uint16Array;
  /** CSR: first position of key `k` in `keyRows`. */
  readonly keyRowStart: Uint32Array;
  /** CSR: rows under key `k` (1 + its alternate lines). */
  readonly keyRowCount: Uint32Array;
  /** CSR: row indexes grouped by key, document order within a key. */
  readonly keyRows: Uint32Array;
  /** Rebuild scratch: next free position per key during the scatter pass. */
  readonly keyCursor: Uint32Array;
  /** Key of each row, `BOARD_ROW_UNINDEXED` when the row has no event id. */
  readonly rowKeyIndex: Uint32Array;
  /** Distinct keys. */
  keyCount: number;
  /** Rows beyond the first under their key (alternate lines). */
  duplicateKeyCount: number;
  /** Rows not indexed because their event id is 0. */
  missingEventIdCount: number;
  /** Rows in `keyRows` (indexed rows). */
  indexedRowCount: number;
  /** `store.count` at the last rebuild; a diff refuses an index built for another count. */
  sourceRowCount: number;
}

function nextPowerOfTwo(value: number): number {
  let power = 1;
  while (power < value) power *= 2;
  return power;
}

/** An index sized for stores of up to `maxRows` rows. Allocates every column once. */
export function createBoardProbeIndex(maxRows: number): BoardProbeIndex {
  if (!Number.isInteger(maxRows) || maxRows < 0 || maxRows > MAX_ROWS) {
    throw new DodGateFailureError({
      gate: 1,
      section: "SEC_BOARD_PROBE_CAPACITY",
      expected: `integer maxRows in 0..${MAX_ROWS}`,
      actual: String(maxRows),
    });
  }
  const slots = nextPowerOfTwo(Math.max(MIN_SLOTS, 2 * maxRows));
  return {
    maxRows,
    slotMask: slots - 1,
    slotWords32: new Uint32Array(slots * 2),
    keyEvent32: new Uint32Array(maxRows),
    keyMarket15: new Uint16Array(maxRows),
    keyRowStart: new Uint32Array(maxRows),
    keyRowCount: new Uint32Array(maxRows),
    keyRows: new Uint32Array(maxRows),
    keyCursor: new Uint32Array(maxRows),
    rowKeyIndex: new Uint32Array(maxRows),
    keyCount: 0,
    duplicateKeyCount: 0,
    missingEventIdCount: 0,
    indexedRowCount: 0,
    sourceRowCount: 0,
  };
}

/** Key index of `(eventId32, marketKey15)`, or `BOARD_KEY_ABSENT`. Allocation-free. */
export function probeBoardKey(
  index: BoardProbeIndex,
  eventId32: number,
  marketKey15: number,
): number {
  const event = eventId32 >>> 0;
  const market = marketKey15 & 0x7fff;
  const slotWords32 = index.slotWords32;
  const slotMask = index.slotMask;
  let slot = BoardKeyTable.hash(event, market) & slotMask;
  for (let probes = 0; probes <= slotMask; probes++) {
    const keyPlusOne = slotWords32[slot * 2 + 1]!;
    if (keyPlusOne === 0) return BOARD_KEY_ABSENT;
    if (
      slotWords32[slot * 2] === event &&
      index.keyMarket15[keyPlusOne - 1] === market
    ) {
      return keyPlusOne - 1;
    }
    slot = (slot + 1) & slotMask;
  }
  return BOARD_KEY_ABSENT;
}

/**
 * Rebuild `index` from `store` in two passes: count rows per key (probe-or-insert), then scatter
 * row indexes into their CSR ranges. Throws `DodGateFailureError` when the store holds more rows
 * than the index was sized for; the index is never grown.
 */
export function rebuildBoardProbeIndex(
  index: BoardProbeIndex,
  store: XmlOddsFeedColumnStore,
): void {
  const rowCount = store.count;
  if (rowCount > index.maxRows) {
    throw new DodGateFailureError({
      gate: 1,
      section: "SEC_BOARD_PROBE_OVERFLOW",
      expected: `store.count <= ${index.maxRows}`,
      actual: rowCount,
    });
  }
  const slotWords32 = index.slotWords32;
  const slotMask = index.slotMask;
  const eventCol = store.eventId32Col;
  const marketCol = store.packedComboKey15Col;
  slotWords32.fill(0);
  let keyCount = 0;
  let duplicateKeyCount = 0;
  let missingEventIdCount = 0;

  for (let row = 0; row < rowCount; row++) {
    const event = eventCol[row]! >>> 0;
    if (event === 0) {
      index.rowKeyIndex[row] = BOARD_ROW_UNINDEXED;
      missingEventIdCount++;
      continue;
    }
    const market = marketCol[row]! & 0x7fff;
    let slot = BoardKeyTable.hash(event, market) & slotMask;
    for (;;) {
      const keyPlusOne = slotWords32[slot * 2 + 1]!;
      if (keyPlusOne === 0) {
        slotWords32[slot * 2] = event;
        slotWords32[slot * 2 + 1] = keyCount + 1;
        index.keyEvent32[keyCount] = event;
        index.keyMarket15[keyCount] = market;
        index.keyRowCount[keyCount] = 1;
        index.rowKeyIndex[row] = keyCount;
        keyCount++;
        break;
      }
      if (
        slotWords32[slot * 2] === event &&
        index.keyMarket15[keyPlusOne - 1] === market
      ) {
        const key = keyPlusOne - 1;
        index.keyRowCount[key] = index.keyRowCount[key]! + 1;
        index.rowKeyIndex[row] = key;
        duplicateKeyCount++;
        break;
      }
      slot = (slot + 1) & slotMask;
    }
  }

  let position = 0;
  for (let key = 0; key < keyCount; key++) {
    index.keyRowStart[key] = position;
    index.keyCursor[key] = position;
    position += index.keyRowCount[key]!;
  }
  for (let row = 0; row < rowCount; row++) {
    const key = index.rowKeyIndex[row]!;
    if (key === BOARD_ROW_UNINDEXED) continue;
    const cursor = index.keyCursor[key]!;
    index.keyRows[cursor] = row;
    index.keyCursor[key] = cursor + 1;
  }

  index.keyCount = keyCount;
  index.duplicateKeyCount = duplicateKeyCount;
  index.missingEventIdCount = missingEventIdCount;
  index.indexedRowCount = position;
  index.sourceRowCount = rowCount;
}
