/**
 * Bun-native port of the lean SoA evaluator from the zero-bloat proof.
 *
 * In-memory TypedArray columns first.
 * Drop-in for a Bun.sql or R2 stream: fill the columns once, then call
 * evaluateLeanSoa.
 *
 * Run: bun evaluate-lean-soa.ts
 * Or:  bun evaluate-lean-soa.ts --size 100000 --runs 5
 */

import { packHandle } from "./bit-packer.ts";

// --- Deterministic PRNG (Mulberry32) ---
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CHANNELS = ["INTERNET", "LIVEBETTINGCWS", "NON_SPORTS", "HOUSE"] as const;
const BRIDGES = ["FANTASY_402", "PARTNER_118", "KALSHI", "POLYMARKET"] as const;

export interface LeanResult {
  count: number;
  stake: number;
  clv: number;
  liveHits: number;
}

/**
 * Zero-alloc hot path (after columns are filled).
 * Contiguous TypedArrays, sorted-run dedup, pure integer math.
 */
export function evaluateLeanSoa(
  n: number,
  ticketCol: Int32Array,
  handleCol: Uint32Array,
  stakeCol: Int32Array,
  clvCol: Int32Array,
): LeanResult {
  let count = 0;
  let stake = 0;
  let clv = 0;
  let liveHits = 0;
  let prevTicket = -1;

  // One-time flag buffer (not per-row objects)
  const flagMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const ch = (handleCol[i]! >>> 26) & 0xf;
    let f = 0;
    if (ch === 1) f |= 1; // LIVEBETTINGCWS
    if (clvCol[i]! <= -150 && stakeCol[i]! >= 25000) f |= 2; // SHARP
    flagMask[i] = f;
  }

  const sharpIdx = new Int32Array(n);
  let sharpLen = 0;
  for (let i = 0; i < n; i++) {
    const t = ticketCol[i]!;
    if (t === prevTicket) continue;
    prevTicket = t;
    if ((flagMask[i]! & 2) !== 0) {
      sharpIdx[sharpLen++] = i;
    }
  }

  for (let k = 0; k < sharpLen; k++) {
    const idx = sharpIdx[k]!;
    count++;
    stake += stakeCol[idx]!;
    clv += clvCol[idx]!;
    if ((flagMask[idx]! & 1) !== 0) liveHits++;
  }

  return { count, stake, clv, liveHits };
}

/** Generate deterministic columns (same seed logic as the HTML proof). */
export function generateColumns(n: number, seed = 20261128) {
  const rng = mulberry32(seed + n);
  const ticketCol = new Int32Array(n);
  const handleCol = new Uint32Array(n);
  const stakeCol = new Int32Array(n);
  const clvCol = new Int32Array(n);

  let ticketSeq = 100000;
  for (let i = 0; i < n; i++) {
    if (i > 0 && rng() < 0.08) {
      ticketCol[i] = ticketCol[i - 1]!;
      // customer is packed inside the handle; keep the previous customer
      // by re-packing
      const prev = handleCol[i - 1]!;
      const prevCust = prev & 0xfffff;
      const br = (prev >>> 30) & 0x3;
      const ch = (prev >>> 26) & 0xf;
      handleCol[i] = packHandle(br, ch, 0, prevCust);
    } else {
      ticketSeq += 1 + ((rng() * 3) | 0);
      ticketCol[i] = ticketSeq;
      const cust = 1 + ((rng() * 8000) | 0);
      const ch = (rng() * CHANNELS.length) | 0;
      const br = (rng() * BRIDGES.length) | 0;
      handleCol[i] = packHandle(br, ch, 0, cust);
    }
    stakeCol[i] = (50 + ((rng() * 950) | 0)) * 100;
    clvCol[i] = ((rng() * 600) | 0) - 320;
  }

  return { ticketCol, handleCol, stakeCol, clvCol };
}

/** Minimal bloated reference for parity checking (not for performance). */
function evaluateBloatedRef(
  n: number,
  ticketCol: Int32Array,
  handleCol: Uint32Array,
  stakeCol: Int32Array,
  clvCol: Int32Array,
): LeanResult {
  const seen = new Set<string>();
  let count = 0;
  let stake = 0;
  let clv = 0;
  let liveHits = 0;
  for (let i = 0; i < n; i++) {
    const t = ticketCol[i]!;
    const key = String(t);
    if (seen.has(key)) continue;
    seen.add(key);
    const c = clvCol[i]!;
    const s = stakeCol[i]!;
    if (c <= -150 && s >= 25000) {
      count++;
      stake += s;
      clv += c;
      const ch = (handleCol[i]! >>> 26) & 0xf;
      if (ch === 1) liveHits++;
    }
  }
  return { count, stake, clv, liveHits };
}

/** Optional sketch: fill columns from a Bun.sql query. */
export async function fillFromBunSql(
  n: number,
  sql: typeof Bun.sql,
): Promise<{
  ticketCol: Int32Array;
  handleCol: Uint32Array;
  stakeCol: Int32Array;
  clvCol: Int32Array;
}> {
  // Example only — adjust table/columns to your schema.
  // const rows = await sql`SELECT ticket_id, bridge_idx, channel_idx,
  //   stake_cents, clv_bps, customer_id FROM wagers LIMIT ${n}`;
  // Then map into the four TypedArrays (one pass, no intermediate objects).
  void n;
  void sql;
  throw new Error("Implement fillFromBunSql against your actual schema");
}

// --- CLI entry ---
if (import.meta.main) {
  const args = process.argv.slice(2);
  let size = 50_000;
  let runs = 3;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === "--size" && value) size = parseInt(value, 10);
    if (flag === "--runs" && value) runs = parseInt(value, 10);
  }

  console.log(
    `Bun SoA lean evaluator — ${size.toLocaleString()} rows × ${runs} run(s)\n`,
  );

  const { ticketCol, handleCol, stakeCol, clvCol } = generateColumns(size);

  const times: number[] = [];
  let last: LeanResult | null = null;
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    last = evaluateLeanSoa(size, ticketCol, handleCol, stakeCol, clvCol);
    times.push(performance.now() - t0);
  }

  const avg = times.reduce((a, b) => a + b, 0) / runs;
  const throughput = Math.round(size / (avg / 1000));

  const ref = evaluateBloatedRef(size, ticketCol, handleCol, stakeCol, clvCol);
  const parity =
    last &&
    last.count === ref.count &&
    last.stake === ref.stake &&
    last.clv === ref.clv &&
    last.liveHits === ref.liveHits;

  console.log("Last result:", last);
  console.log("Reference:  ", ref);
  console.log("Parity:     ", parity ? "EXACT" : "MISMATCH");
  console.log(`Avg time: ${avg.toFixed(2)} ms`);
  console.log(`Throughput: ${throughput.toLocaleString()} rows/s`);
  console.log("\nColumns are ready for a real Bun.sql or R2 stream fill.");
}
