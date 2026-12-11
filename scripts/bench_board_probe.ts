#!/usr/bin/env bun
/**
 * Benchmarks the Tier-0 board core: probe-index rebuild, probe hits and misses, snapshot diff and
 * SoA sidecar encode/decode, over a synthetic board with alternate lines.
 *
 *   bun run bench:board-probe [rows]       (default 65536)
 *
 * Prints one JSON object; probe timings are per probe, the rest per full pass (p50 of the runs).
 */

import {
  createBoardDeltaColumnStore,
  diffBoardSnapshots,
} from "../src/lib/board_delta.ts";
import {
  BOARD_KEY_ABSENT,
  probeBoardKey,
} from "../src/lib/board_probe_table.ts";
import {
  BoardSnapshotPair,
  reindexBoardSnapshot,
} from "../src/lib/board_snapshot.ts";
import {
  decodeXmlOddsSoaSidecar,
  encodeXmlOddsSoaSidecar,
} from "../src/lib/board_soa_sidecar.ts";
import type { XmlOddsFeedColumnStore } from "../src/lib/xml_feed_spine_hydrator.ts";

const rows = Number(Bun.argv[2] ?? 65_536);
if (!Number.isInteger(rows) || rows <= 0) {
  console.error("usage: bun run bench:board-probe [rows]");
  process.exit(2);
}
const RUNS = 21;
const PROBE_ROUNDS = 40;

/** Event `row >> 2` with market `row & 3`, plus every third row repeating its key (an alt line). */
function fill(store: XmlOddsFeedColumnStore, shift: number): void {
  for (let row = 0; row < rows; row++) {
    const base = row % 3 === 2 ? row - 1 : row;
    store.eventId32Col[row] = 1 + (base >>> 2);
    store.packedComboKey15Col[row] = base & 3;
    store.lineHundredthsI32Col[row] = ((row * 37 + shift) % 2001) - 1000;
  }
  store.count = rows;
}

function p50(samples: number[]): number {
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
}

function timeMs(fn: () => void): number {
  const start = Bun.nanoseconds();
  fn();
  return (Bun.nanoseconds() - start) / 1e6;
}

const pair = new BoardSnapshotPair(rows);
fill(pair.back.store, 0);
reindexBoardSnapshot(pair.back);
pair.swap();
fill(pair.back.store, 5);
reindexBoardSnapshot(pair.back);

const rebuild: number[] = [];
for (let run = 0; run < RUNS; run++) {
  rebuild.push(timeMs(() => reindexBoardSnapshot(pair.back)));
}

const index = pair.front.index;
const events = pair.front.store.eventId32Col;
const markets = pair.front.store.packedComboKey15Col;
let hits = 0;
let misses = 0;
const hitNs: number[] = [];
const missNs: number[] = [];
for (let round = 0; round < PROBE_ROUNDS; round++) {
  let start = Bun.nanoseconds();
  for (let row = 0; row < rows; row++) {
    if (probeBoardKey(index, events[row]!, markets[row]!) !== BOARD_KEY_ABSENT)
      hits++;
  }
  hitNs.push((Bun.nanoseconds() - start) / rows);
  start = Bun.nanoseconds();
  for (let row = 0; row < rows; row++) {
    if (
      probeBoardKey(index, events[row]! + 0x4000_0000, markets[row]!) ===
      BOARD_KEY_ABSENT
    ) {
      misses++;
    }
  }
  missNs.push((Bun.nanoseconds() - start) / rows);
}

const delta = createBoardDeltaColumnStore(rows);
let deltaEntries = 0;
const diff: number[] = [];
for (let run = 0; run < RUNS; run++) {
  diff.push(
    timeMs(
      () => (deltaEntries = diffBoardSnapshots(pair.front, pair.back, delta)),
    ),
  );
}

const sidecar = encodeXmlOddsSoaSidecar(pair.front.store);
const encode: number[] = [];
const decode: number[] = [];
const target = pair.back.store;
for (let run = 0; run < RUNS; run++) {
  encode.push(timeMs(() => encodeXmlOddsSoaSidecar(pair.front.store)));
  decode.push(timeMs(() => decodeXmlOddsSoaSidecar(sidecar, target)));
}

const megabytes = sidecar.byteLength / (1024 * 1024);
console.log(
  JSON.stringify(
    {
      bun: Bun.version,
      rows,
      keys: index.keyCount,
      alternate_line_rows: index.duplicateKeyCount,
      slots: index.slotMask + 1,
      load_factor: Number((index.keyCount / (index.slotMask + 1)).toFixed(3)),
      rebuild_ms_p50: Number(p50(rebuild).toFixed(3)),
      probe_hit_ns_p50: Number(p50(hitNs).toFixed(2)),
      probe_miss_ns_p50: Number(p50(missNs).toFixed(2)),
      probes_checked: { hits, misses, expected_each: rows * PROBE_ROUNDS },
      diff_ms_p50: Number(p50(diff).toFixed(3)),
      diff_entries: deltaEntries,
      sidecar_bytes: sidecar.byteLength,
      sidecar_encode_ms_p50: Number(p50(encode).toFixed(3)),
      sidecar_decode_ms_p50: Number(p50(decode).toFixed(3)),
      sidecar_decode_mb_per_s: Number(
        (megabytes / (p50(decode) / 1000)).toFixed(1),
      ),
    },
    null,
    2,
  ),
);
