/**
 * @file src/lib/board_delta.ts
 * @description Row-level delta between two indexed board snapshots, written into fixed-capacity
 * SoA columns.
 *
 * Rows are matched by key `(eventId32, marketKey15)`; within a key the i-th row of the previous
 * snapshot pairs with the i-th row of the next one (CSR ranges keep document order). A paired row
 * whose line went known -> unknown is `BECAME_UNKNOWN`, unknown -> known `BECAME_KNOWN`, and a
 * changed known line `LINE_CHANGED`; extra rows under a key are `ADDED` / `REMOVED`, as are all
 * rows of a key present on one side only. Rows without an event id are not indexed and produce no
 * delta. The output holds `2 * maxRows` entries, enough for every row of both sides; nothing is
 * allocated per row or per key.
 */

import { DodGateFailureError } from "../../lib/bridge_and_channel_router.ts";
import { BOARD_KEY_ABSENT, probeBoardKey } from "./board_probe_table.ts";
import type { BoardSnapshot } from "./board_snapshot.ts";
import { isXmlOddsLineUnknown } from "./xml_feed_spine_hydrator.ts";

export const BOARD_DELTA_ADDED = 1;
export const BOARD_DELTA_REMOVED = 2;
export const BOARD_DELTA_LINE_CHANGED = 3;
export const BOARD_DELTA_BECAME_UNKNOWN = 4;
export const BOARD_DELTA_BECAME_KNOWN = 5;

/** Row index in a delta column for a side that has no row (ADDED has no prev, REMOVED no next). */
export const BOARD_DELTA_NO_ROW = -1;

export interface BoardDeltaColumnStore {
  readonly capacity: number;
  count: number;
  readonly kindCol: Uint8Array;
  readonly eventId32Col: Uint32Array;
  readonly marketKey15Col: Uint16Array;
  readonly prevRowCol: Int32Array;
  readonly nextRowCol: Int32Array;
  /** Previous line hundredths (0 when absent or unknown). */
  readonly prevLineHundredthsCol: Int32Array;
  /** Next line hundredths (0 when absent or unknown). */
  readonly nextLineHundredthsCol: Int32Array;
}

/** Delta columns for snapshots of up to `maxRows` rows each (`2 * maxRows` entries). */
export function createBoardDeltaColumnStore(
  maxRows: number,
): BoardDeltaColumnStore {
  if (!Number.isInteger(maxRows) || maxRows < 0) {
    throw new DodGateFailureError({
      gate: 1,
      section: "SEC_BOARD_DELTA_CAPACITY",
      expected: "non-negative integer maxRows",
      actual: String(maxRows),
    });
  }
  const capacity = 2 * maxRows;
  return {
    capacity,
    count: 0,
    kindCol: new Uint8Array(capacity),
    eventId32Col: new Uint32Array(capacity),
    marketKey15Col: new Uint16Array(capacity),
    prevRowCol: new Int32Array(capacity),
    nextRowCol: new Int32Array(capacity),
    prevLineHundredthsCol: new Int32Array(capacity),
    nextLineHundredthsCol: new Int32Array(capacity),
  };
}

function lineOf(snapshot: BoardSnapshot, row: number): number {
  return isXmlOddsLineUnknown(snapshot.store, row)
    ? 0
    : snapshot.store.lineHundredthsI32Col[row]!;
}

function pushDelta(
  out: BoardDeltaColumnStore,
  kind: number,
  eventId32: number,
  marketKey15: number,
  prev: BoardSnapshot,
  prevRow: number,
  next: BoardSnapshot,
  nextRow: number,
): void {
  const slot = out.count++;
  out.kindCol[slot] = kind;
  out.eventId32Col[slot] = eventId32;
  out.marketKey15Col[slot] = marketKey15;
  out.prevRowCol[slot] = prevRow;
  out.nextRowCol[slot] = nextRow;
  out.prevLineHundredthsCol[slot] =
    prevRow === BOARD_DELTA_NO_ROW ? 0 : lineOf(prev, prevRow);
  out.nextLineHundredthsCol[slot] =
    nextRow === BOARD_DELTA_NO_ROW ? 0 : lineOf(next, nextRow);
}

function assertIndexed(snapshot: BoardSnapshot, side: string): void {
  if (snapshot.index.sourceRowCount !== snapshot.store.count) {
    throw new DodGateFailureError({
      gate: 1,
      section: `SEC_BOARD_DELTA_STALE_INDEX:${side}`,
      expected: snapshot.store.count,
      actual: snapshot.index.sourceRowCount,
    });
  }
}

/** Write the delta from `prev` to `next` into `out` (reset first); returns the entry count. */
export function diffBoardSnapshots(
  prev: BoardSnapshot,
  next: BoardSnapshot,
  out: BoardDeltaColumnStore,
): number {
  assertIndexed(prev, "prev");
  assertIndexed(next, "next");
  const needed = prev.index.indexedRowCount + next.index.indexedRowCount;
  if (needed > out.capacity) {
    throw new DodGateFailureError({
      gate: 1,
      section: "SEC_BOARD_DELTA_OVERFLOW",
      expected: `capacity >= ${needed}`,
      actual: out.capacity,
    });
  }
  out.count = 0;
  const prevIndex = prev.index;
  const nextIndex = next.index;

  for (let nextKey = 0; nextKey < nextIndex.keyCount; nextKey++) {
    const event = nextIndex.keyEvent32[nextKey]!;
    const market = nextIndex.keyMarket15[nextKey]!;
    const nextStart = nextIndex.keyRowStart[nextKey]!;
    const nextCount = nextIndex.keyRowCount[nextKey]!;
    const prevKey = probeBoardKey(prevIndex, event, market);
    const prevStart =
      prevKey === BOARD_KEY_ABSENT ? 0 : prevIndex.keyRowStart[prevKey]!;
    const prevCount =
      prevKey === BOARD_KEY_ABSENT ? 0 : prevIndex.keyRowCount[prevKey]!;
    const paired = Math.min(prevCount, nextCount);
    for (let offset = 0; offset < paired; offset++) {
      const prevRow = prevIndex.keyRows[prevStart + offset]!;
      const nextRow = nextIndex.keyRows[nextStart + offset]!;
      const prevUnknown = isXmlOddsLineUnknown(prev.store, prevRow);
      const nextUnknown = isXmlOddsLineUnknown(next.store, nextRow);
      let kind = 0;
      if (!prevUnknown && nextUnknown) kind = BOARD_DELTA_BECAME_UNKNOWN;
      else if (prevUnknown && !nextUnknown) kind = BOARD_DELTA_BECAME_KNOWN;
      else if (
        !prevUnknown &&
        prev.store.lineHundredthsI32Col[prevRow] !==
          next.store.lineHundredthsI32Col[nextRow]
      ) {
        kind = BOARD_DELTA_LINE_CHANGED;
      }
      if (kind !== 0) {
        pushDelta(out, kind, event, market, prev, prevRow, next, nextRow);
      }
    }
    for (let offset = paired; offset < nextCount; offset++) {
      pushDelta(
        out,
        BOARD_DELTA_ADDED,
        event,
        market,
        prev,
        BOARD_DELTA_NO_ROW,
        next,
        nextIndex.keyRows[nextStart + offset]!,
      );
    }
    for (let offset = paired; offset < prevCount; offset++) {
      pushDelta(
        out,
        BOARD_DELTA_REMOVED,
        event,
        market,
        prev,
        prevIndex.keyRows[prevStart + offset]!,
        next,
        BOARD_DELTA_NO_ROW,
      );
    }
  }

  for (let prevKey = 0; prevKey < prevIndex.keyCount; prevKey++) {
    const event = prevIndex.keyEvent32[prevKey]!;
    const market = prevIndex.keyMarket15[prevKey]!;
    if (probeBoardKey(nextIndex, event, market) !== BOARD_KEY_ABSENT) continue;
    const prevStart = prevIndex.keyRowStart[prevKey]!;
    const prevCount = prevIndex.keyRowCount[prevKey]!;
    for (let offset = 0; offset < prevCount; offset++) {
      pushDelta(
        out,
        BOARD_DELTA_REMOVED,
        event,
        market,
        prev,
        prevIndex.keyRows[prevStart + offset]!,
        next,
        BOARD_DELTA_NO_ROW,
      );
    }
  }
  return out.count;
}
