/**
 * @file src/lib/board_snapshot.ts
 * @description Double-buffered board snapshots: a column store plus its probe index, swapped by
 * reference so readers never see a half-written board.
 *
 * Writers reset and refill `back` (hydrate, then `rebuildBoardProbeIndex`), then call `swap()`.
 * `swap()` exchanges the two references in one synchronous step and bumps the pair's generation
 * word with `Atomics.add`, so a reader that captured `front` keeps a consistent store/index pair
 * and an observer of the generation word (it can live on a SharedArrayBuffer) sees each swap once.
 * Nothing here allocates after construction.
 */

import { DodGateFailureError } from "../../lib/bridge_and_channel_router.ts";
import {
  createBoardProbeIndex,
  rebuildBoardProbeIndex,
  type BoardProbeIndex,
} from "./board_probe_table.ts";
import {
  createXmlOddsFeedColumnStore,
  type XmlOddsFeedColumnStore,
} from "./xml_feed_spine_hydrator.ts";

export interface BoardSnapshot {
  readonly store: XmlOddsFeedColumnStore;
  readonly index: BoardProbeIndex;
}

/** One snapshot whose store and index both hold `maxRows` rows. */
export function createBoardSnapshot(maxRows: number): BoardSnapshot {
  return {
    store: createXmlOddsFeedColumnStore(maxRows),
    index: createBoardProbeIndex(maxRows),
  };
}

/**
 * Empty `store` in place for the next frame: count and line-unknown count to 0, the written
 * column prefix and every line-unknown word cleared. Capacity and buffers are kept.
 */
export function resetXmlOddsFeedColumnStore(
  store: XmlOddsFeedColumnStore,
): void {
  const written = Math.min(store.count, store.capacity);
  store.eventId32Col.fill(0, 0, written);
  store.packedComboKey15Col.fill(0, 0, written);
  store.lineHundredthsI32Col.fill(0, 0, written);
  store.lineUnknownFlags?.fill(0);
  store.count = 0;
  store.malformedLineCount = 0;
}

/** Rebuild `snapshot.index` from its own store (after the store was refilled). */
export function reindexBoardSnapshot(snapshot: BoardSnapshot): void {
  rebuildBoardProbeIndex(snapshot.index, snapshot.store);
}

export class BoardSnapshotPair {
  front: BoardSnapshot;
  back: BoardSnapshot;
  /** `generationWord[0]`: completed swaps, incremented with `Atomics.add`. */
  readonly generationWord: Uint32Array;

  constructor(
    maxRows: number,
    generationWord: Uint32Array = new Uint32Array(1),
  ) {
    if (generationWord.length < 1) {
      throw new DodGateFailureError({
        gate: 1,
        section: "SEC_BOARD_SNAPSHOT_GENERATION_WORD",
        expected: "Uint32Array of length >= 1",
        actual: generationWord.length,
      });
    }
    this.front = createBoardSnapshot(maxRows);
    this.back = createBoardSnapshot(maxRows);
    this.generationWord = generationWord;
  }

  /** Completed swaps. */
  get generation(): number {
    return Atomics.load(this.generationWord, 0);
  }

  /** Publish `back` as the new `front`; the old front becomes the next `back`. */
  swap(): BoardSnapshot {
    const published = this.back;
    this.back = this.front;
    this.front = published;
    Atomics.add(this.generationWord, 0, 1);
    return published;
  }
}
