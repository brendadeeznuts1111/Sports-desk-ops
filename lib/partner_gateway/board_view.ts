/**
 * @file lib/partner_gateway/board_view.ts
 * @description Read-only view of one Tier-0 board snapshot.
 *
 * Bet-Path-Audit: lib/partner_gateway/ is a standalone read-only board check.
 * It is unwired from bet execution and must not be imported by bet-path modules.
 *
 * Alternate lines are the CSR range built by the Tier-0 probe table: ordinal 0 is
 * the first row in document order, then each extra row under the same
 * `(eventId32, marketKey15)`. The XML column store has no price, so
 * `priceCentsAt` is null.
 */

import {
  BOARD_KEY_ABSENT,
  probeBoardKey,
} from "../../src/lib/board_probe_table.ts";
import type { BoardSnapshot } from "../../src/lib/board_snapshot.ts";
import { isXmlOddsLineUnknown } from "../../src/lib/xml_feed_spine_hydrator.ts";

export interface BoardView {
  readonly generationU32: number;
  readonly dataWindowMaxEpochMs: number;
  probeKey(eventId32: number, marketKey15: number): number;
  rowCount(key: number): number;
  lineAt(key: number, ordinal: number): number;
  isLineUnknownAt(key: number, ordinal: number): boolean;
  /** Cents, or null when this board has no price column. */
  priceCentsAt(key: number, ordinal: number): number | null;
}

function rowAt(snapshot: BoardSnapshot, key: number, ordinal: number): number {
  const count = snapshot.index.keyRowCount[key] ?? 0;
  if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= count) {
    throw new Error(
      `ERR_GATEWAY_ALT_ORDINAL: ordinal ${ordinal} is outside 0..${count - 1}`,
    );
  }
  const start = snapshot.index.keyRowStart[key] ?? 0;
  return snapshot.index.keyRows[start + ordinal] ?? 0;
}

/** Adapt a published snapshot. `priceCentsAt` is null: the Tier-0 store has no price. */
export function boardViewFromSnapshot(
  snapshot: BoardSnapshot,
  generationU32: number,
  dataWindowMaxEpochMs: number,
): BoardView {
  return {
    generationU32,
    dataWindowMaxEpochMs,
    probeKey(eventId32, marketKey15) {
      return probeBoardKey(snapshot.index, eventId32, marketKey15);
    },
    rowCount(key) {
      if (key === BOARD_KEY_ABSENT || key < 0) return 0;
      return snapshot.index.keyRowCount[key] ?? 0;
    },
    lineAt(key, ordinal) {
      const row = rowAt(snapshot, key, ordinal);
      return snapshot.store.lineHundredthsI32Col[row] ?? 0;
    },
    isLineUnknownAt(key, ordinal) {
      return isXmlOddsLineUnknown(
        snapshot.store,
        rowAt(snapshot, key, ordinal),
      );
    },
    priceCentsAt() {
      return null;
    },
  };
}
