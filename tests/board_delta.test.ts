import { describe, expect, test } from "bun:test";
import { DodGateFailureError } from "../lib/bridge_and_channel_router.ts";
import {
  BOARD_DELTA_ADDED,
  BOARD_DELTA_BECAME_KNOWN,
  BOARD_DELTA_BECAME_UNKNOWN,
  BOARD_DELTA_LINE_CHANGED,
  BOARD_DELTA_NO_ROW,
  BOARD_DELTA_REMOVED,
  createBoardDeltaColumnStore,
  diffBoardSnapshots,
  type BoardDeltaColumnStore,
} from "../src/lib/board_delta.ts";
import {
  createBoardSnapshot,
  reindexBoardSnapshot,
  type BoardSnapshot,
} from "../src/lib/board_snapshot.ts";
import { hydrateXmlOddsFeedIntoSoA } from "../src/lib/xml_feed_spine_hydrator.ts";

const encoder = new TextEncoder();

/** A snapshot hydrated from `<event id wagerType line>` rows; wagerType distinguishes markets. */
function snapshotOf(
  maxRows: number,
  rows: ReadonlyArray<readonly [string, number, string]>,
) {
  const snapshot = createBoardSnapshot(maxRows);
  const xml = rows
    .map(([id, wagerType, line]) =>
      line === ""
        ? `<event id="${id}" wagerType="${wagerType}"/>`
        : `<event id="${id}" wagerType="${wagerType}" line="${line}"/>`,
    )
    .join("");
  hydrateXmlOddsFeedIntoSoA(
    encoder.encode(`<feed>${xml}</feed>`),
    snapshot.store,
    () => 0,
  );
  reindexBoardSnapshot(snapshot);
  return snapshot;
}

function entries(out: BoardDeltaColumnStore) {
  return Array.from({ length: out.count }, (_, i) => ({
    kind: out.kindCol[i],
    event: out.eventId32Col[i],
    prevRow: out.prevRowCol[i],
    nextRow: out.nextRowCol[i],
    prevLine: out.prevLineHundredthsCol[i],
    nextLine: out.nextLineHundredthsCol[i],
  }));
}

describe("diffBoardSnapshots", () => {
  test("identical boards produce no delta", () => {
    const rows = [
      ["1", 1, "3.5"],
      ["2", 1, "-1.5"],
    ] as const;
    const out = createBoardDeltaColumnStore(4);
    expect(
      diffBoardSnapshots(snapshotOf(4, rows), snapshotOf(4, rows), out),
    ).toBe(0);
  });

  test("reports line changes and unknown/known transitions on paired rows", () => {
    const prev = snapshotOf(4, [
      ["1", 1, "3.5"],
      ["2", 1, "4.5"],
      ["3", 1, "-110"],
      ["4", 1, "1.5"],
    ]);
    const next = snapshotOf(4, [
      ["1", 1, "4"],
      ["2", 1, "N/A"],
      ["3", 1, "2.5"],
      ["4", 1, "1.5"],
    ]);
    const out = createBoardDeltaColumnStore(4);
    expect(diffBoardSnapshots(prev, next, out)).toBe(3);
    expect(entries(out)).toEqual([
      {
        kind: BOARD_DELTA_LINE_CHANGED,
        event: 1,
        prevRow: 0,
        nextRow: 0,
        prevLine: 350,
        nextLine: 400,
      },
      {
        kind: BOARD_DELTA_BECAME_UNKNOWN,
        event: 2,
        prevRow: 1,
        nextRow: 1,
        prevLine: 450,
        nextLine: 0,
      },
      {
        kind: BOARD_DELTA_BECAME_KNOWN,
        event: 3,
        prevRow: 2,
        nextRow: 2,
        prevLine: 0,
        nextLine: 250,
      },
    ]);
  });

  test("alternate lines pair in document order; extras are ADDED or REMOVED", () => {
    const prev = snapshotOf(6, [
      ["7", 2, "-3.5"],
      ["7", 2, "-4.5"],
      ["7", 2, "-5.5"],
    ]);
    const next = snapshotOf(6, [
      ["7", 2, "-3.5"],
      ["7", 2, "-4"],
    ]);
    const out = createBoardDeltaColumnStore(6);
    diffBoardSnapshots(prev, next, out);
    expect(entries(out)).toEqual([
      {
        kind: BOARD_DELTA_LINE_CHANGED,
        event: 7,
        prevRow: 1,
        nextRow: 1,
        prevLine: -450,
        nextLine: -400,
      },
      {
        kind: BOARD_DELTA_REMOVED,
        event: 7,
        prevRow: 2,
        nextRow: BOARD_DELTA_NO_ROW,
        prevLine: -550,
        nextLine: 0,
      },
    ]);
    diffBoardSnapshots(next, prev, out);
    expect(entries(out).map((e) => [e.kind, e.nextRow])).toEqual([
      [BOARD_DELTA_LINE_CHANGED, 1],
      [BOARD_DELTA_ADDED, 2],
    ]);
  });

  test("keys present on one side only are wholly ADDED or REMOVED", () => {
    const prev = snapshotOf(4, [
      ["1", 1, "1.5"],
      ["2", 1, "2.5"],
    ]);
    const next = snapshotOf(4, [
      ["2", 1, "2.5"],
      ["3", 1, "3.5"],
      ["3", 1, "4.5"],
    ]);
    const out = createBoardDeltaColumnStore(4);
    diffBoardSnapshots(prev, next, out);
    expect(
      entries(out).map((e) => [e.kind, e.event, e.prevRow, e.nextRow]),
    ).toEqual([
      [BOARD_DELTA_ADDED, 3, BOARD_DELTA_NO_ROW, 1],
      [BOARD_DELTA_ADDED, 3, BOARD_DELTA_NO_ROW, 2],
      [BOARD_DELTA_REMOVED, 1, 0, BOARD_DELTA_NO_ROW],
    ]);
  });

  test("the same event under another market is a different key", () => {
    const prev = snapshotOf(2, [["9", 1, "1.5"]]);
    const next = snapshotOf(2, [["9", 2, "1.5"]]);
    const out = createBoardDeltaColumnStore(2);
    diffBoardSnapshots(prev, next, out);
    expect(entries(out).map((e) => e.kind)).toEqual([
      BOARD_DELTA_ADDED,
      BOARD_DELTA_REMOVED,
    ]);
  });

  test("a full turnover fits the 2 * maxRows capacity", () => {
    const prev = snapshotOf(3, [
      ["1", 1, "1"],
      ["2", 1, "1"],
      ["3", 1, "1"],
    ]);
    const next = snapshotOf(3, [
      ["4", 1, "1"],
      ["5", 1, "1"],
      ["6", 1, "1"],
    ]);
    const out = createBoardDeltaColumnStore(3);
    expect(out.capacity).toBe(6);
    expect(diffBoardSnapshots(prev, next, out)).toBe(6);
  });

  test("rows without an event id produce no delta", () => {
    const prev = snapshotOf(2, [["", 1, "1.5"]]);
    const next = snapshotOf(2, [["", 1, "2.5"]]);
    const out = createBoardDeltaColumnStore(2);
    expect(diffBoardSnapshots(prev, next, out)).toBe(0);
    expect(prev.index.missingEventIdCount).toBe(1);
  });

  test("fails closed on a stale index or an undersized output", () => {
    const prev = snapshotOf(2, [["1", 1, "1.5"]]);
    const next: BoardSnapshot = snapshotOf(2, [["1", 1, "1.5"]]);
    next.store.count = 2;
    expect(() =>
      diffBoardSnapshots(prev, next, createBoardDeltaColumnStore(2)),
    ).toThrow(DodGateFailureError);
    const big = snapshotOf(4, [
      ["1", 1, "1"],
      ["2", 1, "1"],
      ["3", 1, "1"],
    ]);
    expect(() =>
      diffBoardSnapshots(big, prev, createBoardDeltaColumnStore(1)),
    ).toThrow(DodGateFailureError);
  });
});
