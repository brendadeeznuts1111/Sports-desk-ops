import { describe, expect, test } from "bun:test";
import { probeBoardKey } from "../src/lib/board_probe_table.ts";
import {
  BoardSnapshotPair,
  createBoardSnapshot,
  reindexBoardSnapshot,
  resetXmlOddsFeedColumnStore,
} from "../src/lib/board_snapshot.ts";
import {
  createXmlOddsFeedColumnStore,
  hydrateXmlOddsFeedIntoSoA,
  isXmlOddsLineUnknown,
} from "../src/lib/xml_feed_spine_hydrator.ts";

const encoder = new TextEncoder();

function frame(xml: string): Uint8Array {
  return encoder.encode(`<feed>${xml}</feed>`);
}

describe("resetXmlOddsFeedColumnStore", () => {
  test("empties the store in place and keeps its buffers", () => {
    const store = createXmlOddsFeedColumnStore(4);
    hydrateXmlOddsFeedIntoSoA(
      frame('<event id="1" line="3.5"/><event id="2" line="-110"/>'),
      store,
      () => 0,
    );
    expect(store.count).toBe(2);
    expect(store.malformedLineCount).toBe(1);
    const columns = [
      store.eventId32Col,
      store.lineHundredthsI32Col,
      store.lineUnknownFlags,
    ];
    resetXmlOddsFeedColumnStore(store);
    expect(store.count).toBe(0);
    expect(store.malformedLineCount).toBe(0);
    expect(Array.from(store.eventId32Col)).toEqual([0, 0, 0, 0]);
    expect(Array.from(store.lineUnknownFlags!)).toEqual([0]);
    expect([
      store.eventId32Col,
      store.lineHundredthsI32Col,
      store.lineUnknownFlags,
    ]).toEqual(columns);
    expect(store.eventId32Col).toBe(columns[0] as Uint32Array);
    hydrateXmlOddsFeedIntoSoA(
      frame('<event id="9" line="1.5"/>'),
      store,
      () => 0,
    );
    expect(store.count).toBe(1);
    expect(isXmlOddsLineUnknown(store, 0)).toBe(false);
  });
});

describe("BoardSnapshotPair", () => {
  test("swap publishes back as front by reference, never by copy", () => {
    const pair = new BoardSnapshotPair(8);
    const originalFront = pair.front;
    const originalBack = pair.back;
    hydrateXmlOddsFeedIntoSoA(
      frame('<event id="5" line="2.5"/>'),
      pair.back.store,
      () => 0,
    );
    reindexBoardSnapshot(pair.back);
    const reader = pair.front;
    const published = pair.swap();
    expect(published).toBe(originalBack);
    expect(pair.front).toBe(originalBack);
    expect(pair.back).toBe(originalFront);
    expect(reader).toBe(originalFront);
    expect(reader.store.count).toBe(0);
    expect(
      probeBoardKey(
        pair.front.index,
        5,
        pair.front.store.packedComboKey15Col[0]!,
      ),
    ).toBe(0);
  });

  test("the generation word counts swaps atomically and can be shared", () => {
    const shared = new Uint32Array(new SharedArrayBuffer(4));
    const pair = new BoardSnapshotPair(2, shared);
    expect(pair.generation).toBe(0);
    pair.swap();
    pair.swap();
    pair.swap();
    expect(pair.generation).toBe(3);
    expect(Atomics.load(shared, 0)).toBe(3);
    expect(() => new BoardSnapshotPair(2, new Uint32Array(0))).toThrow();
  });

  test("a writer refills back while readers keep the published front", () => {
    const pair = new BoardSnapshotPair(4);
    hydrateXmlOddsFeedIntoSoA(
      frame('<event id="1" line="1.5"/>'),
      pair.back.store,
      () => 0,
    );
    reindexBoardSnapshot(pair.back);
    pair.swap();
    const reader = pair.front;
    resetXmlOddsFeedColumnStore(pair.back.store);
    hydrateXmlOddsFeedIntoSoA(
      frame('<event id="2" line="2.5"/>'),
      pair.back.store,
      () => 0,
    );
    reindexBoardSnapshot(pair.back);
    expect(reader.store.eventId32Col[0]).toBe(1);
    expect(reader.index.keyCount).toBe(1);
    pair.swap();
    expect(pair.front.store.eventId32Col[0]).toBe(2);
  });

  test("createBoardSnapshot sizes store and index together", () => {
    const snapshot = createBoardSnapshot(16);
    expect(snapshot.store.capacity).toBe(16);
    expect(snapshot.index.maxRows).toBe(16);
  });
});
