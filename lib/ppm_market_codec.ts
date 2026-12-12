/**
 * @file lib/ppm_market_codec.ts
 * @description Complete 9-codec wire-shape classifier and 32-bit binary key
 * decoder for Pandora / PPM (`eventCoefficients` and `getUpdates`).
 *
 * Follows Ganchrow's exact 2-step resolver verified against the 2026-12-11
 * live catalog (`2,820` markets) and client runtime:
 *
 * 1. Explicit `tp === -1` destroys/disables a market (`isDestroyed: true`).
 * 2. An explicit non-line-keyed `tp` override on `{5, 6, 7, 8}` resolves by
 *    that `tp` (preserving PR #824's strict `tp` rule).
 * 3. Otherwise, the 278 hardcoded base market definitions (`marketsService`)
 *    take precedence over `wagerType.tp` (fixing the 7 overrides `33, 66, 67,
 *    68, 97, 98, 321` and 8 uncataloged `figureLess` markets `1, 26, 27, 147,
 *    148, 150, 151, 236`).
 * 4. Remaining markets inherit their codec dynamically from `wagerType.tp`.
 *
 * Zero runtime/Bun/Node dependencies so both Bun tooling (`lib/ppm_bootstrap.ts`)
 * and Cloudflare Workers (`workers/ppm-live-ticks/src/spandora_wire.ts`) share
 * this module directly.
 */

import { PPM_LINE_KEYED_TP, type PpmWagerTypeRef } from "./ppm_market_shape.ts";

export type PpmMarketCodec =
  | "figureContest"
  | "figureLess"
  | "figureTotal"
  | "figureMultiWayContest"
  | "figureBinaryStore"
  | "figureGroupedContest"
  | "figureSpread"
  | "figureOneSidedBinaryStore"
  | "figureExactSpread"
  | "unknown";

export type PpmLineKeyedSubtype =
  | "total"
  | "team-total-1"
  | "team-total-2"
  | "spread"
  | "exact-total"
  | "exact-spread"
  | "race-to"
  | "next-event"
  | "other-total"
  | null;

export const PPM_MARKET_CATEGORY_NAMES = Object.freeze({
  1: "MAIN_LINES",
  2: "SCORE_PROPS",
  3: "GAME_PROPS",
  4: "PLAYER_PROPS",
  5: "OUTRIGHTS",
  6: "PARLAY_SPECIALS",
  7: "SGP",
} as const);

export type PpmMarketCategoryName =
  (typeof PPM_MARKET_CATEGORY_NAMES)[keyof typeof PPM_MARKET_CATEGORY_NAMES];

export const PPM_LINE_KEYED_CODECS: ReadonlySet<PpmMarketCodec> = new Set([
  "figureTotal",
  "figureSpread",
  "figureExactSpread",
]);

export const PPM_BINARY_PACKED_CODECS: ReadonlySet<PpmMarketCodec> = new Set([
  "figureBinaryStore",
  "figureOneSidedBinaryStore",
]);

const HARDCODED_CODEC_ENTRIES: ReadonlyArray<
  readonly [PpmMarketCodec, readonly number[]]
> = [
  [
    "figureBinaryStore",
    [
      21, 23, 24, 45, 53, 58, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85,
      86, 87, 88, 89, 90, 91, 92, 94, 170, 197, 198, 199, 200, 215, 216, 218,
      238, 239, 280, 281, 282, 283, 284, 285, 286, 287,
    ],
  ],
  [
    "figureContest",
    [
      17, 30, 31, 32, 43, 44, 47, 48, 49, 50, 54, 57, 61, 62, 63, 64, 65, 66,
      67, 68, 69, 70, 117, 118, 119, 125, 126, 127, 128, 129, 130, 131, 132,
      133, 134, 135, 144, 145, 155, 156, 157, 159, 160, 161, 162, 175, 176, 177,
      178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 194, 196, 202,
      203, 217, 219, 220, 237, 241, 242, 243, 244, 245, 246, 248, 249, 250, 251,
      252, 253, 254, 255, 256, 257, 258, 259, 260, 261, 262, 263, 264, 265, 266,
      267, 268, 269, 270, 271, 273, 274, 279, 723, 724,
    ],
  ],
  ["figureExactSpread", [11]],
  ["figureGroupedContest", [321, 329]],
  [
    "figureLess",
    [
      1, 2, 3, 4, 9, 14, 15, 22, 25, 26, 27, 33, 36, 37, 41, 42, 59, 95, 96,
      102, 105, 107, 113, 116, 122, 123, 124, 146, 147, 148, 150, 151, 153, 154,
      158, 163, 164, 171, 172, 201, 204, 205, 206, 207, 210, 211, 212, 213, 214,
      225, 226, 228, 232, 233, 234, 235, 236, 477,
    ],
  ],
  ["figureMultiWayContest", [99, 100, 165, 169, 272, 275, 276, 277, 278]],
  ["figureOneSidedBinaryStore", [16, 60]],
  ["figureSpread", [6, 71, 103, 108, 111, 209]],
  [
    "figureTotal",
    [
      5, 7, 8, 10, 12, 13, 18, 20, 28, 29, 34, 35, 38, 39, 40, 46, 51, 52, 55,
      56, 72, 73, 93, 97, 98, 101, 104, 106, 109, 110, 112, 114, 115, 121, 149,
      152, 166, 167, 168, 173, 174, 195, 208, 221, 222, 223, 224, 227, 229, 230,
      231, 240, 247,
    ],
  ],
];

function buildHardcodedCodecMap(): ReadonlyMap<number, PpmMarketCodec> {
  const map = new Map<number, PpmMarketCodec>();
  for (const [codec, ids] of HARDCODED_CODEC_ENTRIES) {
    for (const id of ids) {
      map.set(id, codec);
    }
  }
  return map;
}

/** All 278 hardcoded base market codecs verified in Ganchrow's `marketsService`. */
export const PPM_HARDCODED_MARKET_CODECS: ReadonlyMap<number, PpmMarketCodec> =
  buildHardcodedCodecMap();

const SIMPLE_TOTAL_ROOTS = new Set([
  5, 38, 40, 46, 72, 93, 97, 98, 101, 104, 112, 121, 152, 166, 195, 208, 221,
  222, 223, 224, 227, 229, 230, 231, 240, 247,
]);
const TEAM_TOTAL_1_ROOTS = new Set([7, 109, 114, 167, 173]);
const TEAM_TOTAL_2_ROOTS = new Set([8, 110, 115, 168, 174]);
const SPREAD_ROOTS = new Set([6, 71, 103, 108, 111, 209]);
const EXACT_TOTAL_ROOTS = new Set([10, 12, 13]);
const EXACT_SPREAD_ROOTS = new Set([11]);
const RACE_TO_ROOTS = new Set([18, 106, 149]);
const NEXT_EVENT_ROOTS = new Set([73]);

const PLAYER_PROP_BINARY_ROOTS = new Set([
  74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92,
  94, 170, 197, 198, 199, 200, 215, 216, 218, 280, 281, 282, 283, 284, 285, 286,
  287,
]);

const PLAYER_BAND_CONTEST_MARKETS = new Set([
  61, 2829, 2831, 2832, 2833, 2834, 2835, 2836, 2965, 2966, 2967,
]);

const PLAYER_COUNT_CONTEST_MARKETS = new Set([
  65, 709, 710, 711, 718, 1311, 1317, 2837, 2838, 2839, 2840, 2841, 2842, 2843,
  2844, 2845, 2846, 2847, 2851, 2852, 2853, 2854, 2856, 2962, 2970, 2971, 2972,
]);

const MAX_UINT32 = 0xffff_ffff;

export type PpmCodecResolutionSource =
  "hardcoded" | "tp" | "destroyed" | "unknown";

export interface PpmResolvedMarketCodec {
  readonly codec: PpmMarketCodec;
  readonly source: PpmCodecResolutionSource;
  readonly resolvedTp: number | null;
  readonly isDestroyed: boolean;
  readonly isLineKeyedCodec: boolean;
  readonly isStandardLineMarket: boolean;
  readonly lineSubtype: PpmLineKeyedSubtype;
  readonly isBinaryPacked: boolean;
}

function validNumericTp(
  wagerType: PpmWagerTypeRef | null | undefined,
): number | null {
  if (
    wagerType !== null &&
    wagerType !== undefined &&
    typeof wagerType.tp === "number" &&
    Number.isFinite(wagerType.tp)
  ) {
    return wagerType.tp;
  }
  return null;
}

function classifyLineSubtype(
  rootId: number,
  codec: PpmMarketCodec,
): PpmLineKeyedSubtype {
  if (!PPM_LINE_KEYED_CODECS.has(codec)) return null;
  if (SPREAD_ROOTS.has(rootId)) return "spread";
  if (TEAM_TOTAL_1_ROOTS.has(rootId)) return "team-total-1";
  if (TEAM_TOTAL_2_ROOTS.has(rootId)) return "team-total-2";
  if (SIMPLE_TOTAL_ROOTS.has(rootId)) return "total";
  if (EXACT_TOTAL_ROOTS.has(rootId)) return "exact-total";
  if (EXACT_SPREAD_ROOTS.has(rootId)) return "exact-spread";
  if (RACE_TO_ROOTS.has(rootId)) return "race-to";
  if (NEXT_EVENT_ROOTS.has(rootId)) return "next-event";
  return "other-total";
}

function isStandardSubtype(subtype: PpmLineKeyedSubtype): boolean {
  return (
    subtype === "total" ||
    subtype === "team-total-1" ||
    subtype === "team-total-2" ||
    subtype === "spread"
  );
}

/**
 * Resolves a Pandora market's wire codec (`figureTotal`, `figureSpread`,
 * `figureLess`, `figureContest`, `figureBinaryStore`, etc.) using Ganchrow's
 * 2-step lookup (`hardcoded` base types first, `tp` template fallback second),
 * while failing closed on malformed catalog entries (`tp` missing/non-numeric)
 * and honoring explicit `tp` overrides on `{5, 6, 7, 8}`.
 */
export function resolvePpmMarketCodec(
  marketId: number,
  wagerType?: PpmWagerTypeRef | null,
): PpmResolvedMarketCodec {
  const tp = validNumericTp(wagerType);
  if (tp === -1) {
    return {
      codec: "unknown",
      source: "destroyed",
      resolvedTp: -1,
      isDestroyed: true,
      isLineKeyedCodec: false,
      isStandardLineMarket: false,
      lineSubtype: null,
      isBinaryPacked: false,
    };
  }

  // Fail closed when a catalog entry exists with an explicit missing/malformed tp
  if (wagerType !== null && wagerType !== undefined && tp === null) {
    return {
      codec: "unknown",
      source: "unknown",
      resolvedTp: null,
      isDestroyed: false,
      isLineKeyedCodec: false,
      isStandardLineMarket: false,
      lineSubtype: null,
      isBinaryPacked: false,
    };
  }

  // Respect explicit tp overrides/reassignments on root IDs {5, 6, 7, 8}
  if (PPM_LINE_KEYED_TP.has(marketId) && tp !== null && tp !== marketId) {
    const overriddenCodec = PPM_HARDCODED_MARKET_CODECS.get(tp) ?? "unknown";
    const subtype = classifyLineSubtype(tp, overriddenCodec);
    return {
      codec: overriddenCodec,
      source: overriddenCodec === "unknown" ? "unknown" : "tp",
      resolvedTp: tp,
      isDestroyed: false,
      isLineKeyedCodec: PPM_LINE_KEYED_CODECS.has(overriddenCodec),
      isStandardLineMarket: isStandardSubtype(subtype),
      lineSubtype: subtype,
      isBinaryPacked: PPM_BINARY_PACKED_CODECS.has(overriddenCodec),
    };
  }

  const hardcodedCodec = PPM_HARDCODED_MARKET_CODECS.get(marketId);
  if (hardcodedCodec !== undefined) {
    const subtype = classifyLineSubtype(marketId, hardcodedCodec);
    return {
      codec: hardcodedCodec,
      source: "hardcoded",
      resolvedTp: null,
      isDestroyed: false,
      isLineKeyedCodec: PPM_LINE_KEYED_CODECS.has(hardcodedCodec),
      isStandardLineMarket: isStandardSubtype(subtype),
      lineSubtype: subtype,
      isBinaryPacked: PPM_BINARY_PACKED_CODECS.has(hardcodedCodec),
    };
  }

  if (tp !== null) {
    const inheritedCodec = PPM_HARDCODED_MARKET_CODECS.get(tp);
    if (inheritedCodec !== undefined) {
      const subtype = classifyLineSubtype(tp, inheritedCodec);
      return {
        codec: inheritedCodec,
        source: "tp",
        resolvedTp: tp,
        isDestroyed: false,
        isLineKeyedCodec: PPM_LINE_KEYED_CODECS.has(inheritedCodec),
        isStandardLineMarket: isStandardSubtype(subtype),
        lineSubtype: subtype,
        isBinaryPacked: PPM_BINARY_PACKED_CODECS.has(inheritedCodec),
      };
    }
  }

  return {
    codec: "unknown",
    source: "unknown",
    resolvedTp: tp,
    isDestroyed: false,
    isLineKeyedCodec: false,
    isStandardLineMarket: false,
    lineSubtype: null,
    isBinaryPacked: false,
  };
}

/** Matches Ganchrow's `playerPropFactor(marketId)` exception (+id == 87 -> 10, else 100). */
export function ppmPlayerPropScaleFactor(
  marketId: number,
  wagerType?: PpmWagerTypeRef | null,
): 10 | 100 {
  if (marketId === 87) return 10;
  const tp = validNumericTp(wagerType);
  return tp === 87 ? 10 : 100;
}

/**
 * Unpacks a Ganchrow 32-bit unsigned integer key `((hi * hiScale) << 16) + lo * loScale`
 * into `[hi, lo]`. Uses unsigned right shift for `hi` and rejects out-of-range inputs or
 * non-positive scales.
 */
export function unpackPpmBinaryKey(
  packedKey: number,
  hiScale = 1,
  loScale = 1,
): readonly [number, number] {
  if (
    !Number.isSafeInteger(packedKey) ||
    packedKey < 0 ||
    packedKey > MAX_UINT32
  ) {
    throw new RangeError(
      `ERR_PPM_BINARY_KEY_RANGE: packedKey must be an unsigned 32-bit integer (got ${String(packedKey)})`,
    );
  }
  if (!Number.isFinite(hiScale) || hiScale <= 0) {
    throw new RangeError(
      `ERR_PPM_BINARY_SCALE: hiScale must be finite and > 0 (got ${String(hiScale)})`,
    );
  }
  if (!Number.isFinite(loScale) || loScale <= 0) {
    throw new RangeError(
      `ERR_PPM_BINARY_SCALE: loScale must be finite and > 0 (got ${String(loScale)})`,
    );
  }
  const u = packedKey >>> 0;
  return [(u >>> 16) / hiScale, (u & 0xffff) / loScale];
}

export type PpmDecodedBinaryKey =
  | {
      readonly kind: "player-prop";
      readonly line: number;
      readonly playerId: number;
      readonly scale: 10 | 100;
    }
  | {
      readonly kind: "player-band";
      readonly lowerBound: number;
      readonly upperBound: number;
      readonly playerId: number;
    }
  | {
      readonly kind: "player-count";
      readonly count: number;
      readonly playerId: number;
    }
  | {
      readonly kind: "exact-score";
      readonly homeScore: number;
      readonly awayScore: number;
      readonly isDraw: boolean;
    }
  | {
      readonly kind: "winning-margin";
      readonly teamSide: 1 | 2;
      readonly minMargin: number;
      readonly maxMargin: number | null;
    }
  | {
      readonly kind: "tennis-point";
      readonly gameNumber: number;
      readonly pointNumber: number;
    }
  | {
      readonly kind: "runs-in-over";
      readonly overNumber: number;
      readonly runsLine: number;
    };

/**
 * Decodes 32-bit bit-packed `o`/`d`/`t`/`a` keys for player props (`tp 74`, `87`),
 * composite yardage bands (`tp 61` `"10162730.159"`), exact score (`16`), winning
 * margin (`60`), tennis point winner (`21`), cricket runs in over (`23`/`24`), and
 * packed contest counts (`65`/`709`). Returns `null` when a key is not packed for
 * the market's codec.
 */
export function decodePpmBinaryKey(
  marketId: number,
  rawKey: string,
  wagerType?: PpmWagerTypeRef | null,
): PpmDecodedBinaryKey | null {
  const trimmed = rawKey.trim();
  if (trimmed === "") return null;

  const resolved = resolvePpmMarketCodec(marketId, wagerType);
  const rootId = resolved.resolvedTp ?? marketId;

  if (trimmed.includes(".")) {
    const dot = trimmed.indexOf(".");
    const lhs = trimmed.slice(0, dot);
    const rhs = trimmed.slice(dot + 1);
    if (
      resolved.codec === "figureContest" &&
      (rootId === 61 || PLAYER_BAND_CONTEST_MARKETS.has(marketId)) &&
      /^\d+$/.test(lhs) &&
      /^\d+(?:\.\d+)?$/.test(rhs)
    ) {
      const packed = Number(lhs);
      const upperBound = Number(rhs);
      if (
        Number.isSafeInteger(packed) &&
        packed > 0 &&
        packed <= MAX_UINT32 &&
        Number.isFinite(upperBound) &&
        upperBound >= 0
      ) {
        const [lowerBound, playerId] = unpackPpmBinaryKey(packed, 1, 1);
        if (playerId > 0 && lowerBound <= upperBound) {
          return { kind: "player-band", lowerBound, upperBound, playerId };
        }
      }
    }
    return null;
  }

  if (!/^-?\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) return null;

  if (rootId === 16) {
    if (num < 0 || num > MAX_UINT32) return null;
    const [homeScore, awayScore] = unpackPpmBinaryKey(num, 1, 1);
    return {
      kind: "exact-score",
      homeScore,
      awayScore,
      isDraw: homeScore === awayScore,
    };
  }

  if (rootId === 60) {
    const abs = Math.abs(num);
    if (num === 0 || abs > MAX_UINT32) return null;
    const [minMargin, rawMax] = unpackPpmBinaryKey(abs, 1, 1);
    if (minMargin < 1) return null;
    return {
      kind: "winning-margin",
      teamSide: num < 0 ? 2 : 1,
      minMargin,
      maxMargin: rawMax === 0 ? null : rawMax,
    };
  }

  if (rootId === 21) {
    if (num < 0 || num > MAX_UINT32) return null;
    const [gameNumber, pointNumber] = unpackPpmBinaryKey(num, 1, 1);
    return { kind: "tennis-point", gameNumber, pointNumber };
  }

  if (rootId === 23 || rootId === 24) {
    if (num < 0 || num > MAX_UINT32) return null;
    const [overNumber, runsLine] = unpackPpmBinaryKey(num, 1, 100);
    return { kind: "runs-in-over", overNumber, runsLine };
  }

  if (
    resolved.codec === "figureBinaryStore" &&
    (PLAYER_PROP_BINARY_ROOTS.has(marketId) ||
      PLAYER_PROP_BINARY_ROOTS.has(rootId))
  ) {
    if (num <= 0 || num > MAX_UINT32 || (num & 0xffff) === 0) return null;
    const scale = ppmPlayerPropScaleFactor(marketId, wagerType);
    const [line, playerId] = unpackPpmBinaryKey(num, scale, 1);
    return { kind: "player-prop", line, playerId, scale };
  }

  if (
    (resolved.codec === "figureContest" ||
      resolved.codec === "figureGroupedContest") &&
    (PLAYER_COUNT_CONTEST_MARKETS.has(marketId) || rootId === 65) &&
    num >= 65_536 &&
    num <= MAX_UINT32 &&
    (num & 0xffff) > 0
  ) {
    const [count, playerId] = unpackPpmBinaryKey(num, 1, 1);
    return { kind: "player-count", count, playerId };
  }

  return null;
}
