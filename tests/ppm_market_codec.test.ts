/**
 * @file tests/ppm_market_codec.test.ts
 * @description Offline validation of the complete 9-codec Ganchrow resolver
 * (`lib/ppm_market_codec.ts`) across all 2,820 union markets in the checked-in
 * 2026-12-11 census plus verified live 32-bit binary key encodings.
 */
import { describe, expect, test } from "bun:test";
import {
  decodePpmBinaryKey,
  PPM_BINARY_PACKED_CODECS,
  PPM_HARDCODED_MARKET_CODECS,
  PPM_LINE_KEYED_CODECS,
  PPM_MARKET_CATEGORY_NAMES,
  ppmPlayerPropScaleFactor,
  resolvePpmMarketCodec,
  unpackPpmBinaryKey,
  type PpmLineKeyedSubtype,
  type PpmMarketCodec,
} from "../lib/ppm_market_codec.ts";
import {
  PPM_LINE_KEYED_TP,
  parsePpmWagerTypeCatalog,
} from "../lib/ppm_market_shape.ts";

interface WireWagerTypeRaw {
  readonly tp?: number;
  readonly mcId?: number;
  readonly n?: string;
}

interface WagerTypesCensusFixture {
  readonly prematchWagerTypes: Readonly<Record<string, WireWagerTypeRaw>>;
  readonly liveWagerTypes: Readonly<Record<string, WireWagerTypeRaw>>;
}

const CENSUS_URL = new URL(
  "./fixtures/ppm/wager-types.census.2026-12-11.json.gz",
  import.meta.url,
);
const CENSUS_GZ = new Uint8Array(await Bun.file(CENSUS_URL).arrayBuffer());
const CENSUS = JSON.parse(
  new TextDecoder().decode(Bun.gunzipSync(CENSUS_GZ)),
) as WagerTypesCensusFixture;

const PREMATCH_CATALOG = parsePpmWagerTypeCatalog(CENSUS.prematchWagerTypes);
const LIVE_CATALOG = parsePpmWagerTypeCatalog(CENSUS.liveWagerTypes);

describe("ppm_market_codec (9-codec Ganchrow resolver + binary key unpackers)", () => {
  test("hardcoded base registry covers 278 unique market IDs and category constants", () => {
    expect(PPM_HARDCODED_MARKET_CODECS.size).toBe(278);
    expect([...PPM_LINE_KEYED_CODECS].sort()).toEqual([
      "figureExactSpread",
      "figureSpread",
      "figureTotal",
    ]);
    expect([...PPM_BINARY_PACKED_CODECS].sort()).toEqual([
      "figureBinaryStore",
      "figureOneSidedBinaryStore",
    ]);
    expect(PPM_MARKET_CATEGORY_NAMES[4]).toBe("PLAYER_PROPS");
    expect(PPM_MARKET_CATEGORY_NAMES[7]).toBe("SGP");
  });

  test("2,820-market union census resolves cleanly into exact 9-codec partition", () => {
    const unionKeys = new Set([
      ...Object.keys(CENSUS.prematchWagerTypes),
      ...Object.keys(CENSUS.liveWagerTypes),
    ]);
    expect(unionKeys.size).toBe(2820);

    const codecCounts: Record<PpmMarketCodec, number> = {
      figureContest: 0,
      figureLess: 0,
      figureTotal: 0,
      figureMultiWayContest: 0,
      figureBinaryStore: 0,
      figureGroupedContest: 0,
      figureSpread: 0,
      figureOneSidedBinaryStore: 0,
      figureExactSpread: 0,
      unknown: 0,
    };
    let lineKeyedCodecsTotal = 0;
    let standardLineTotal = 0;
    let tp5678LineTotal = 0;

    for (const key of unionKeys) {
      const id = Number(key);
      const wt = PREMATCH_CATALOG.get(id) ?? LIVE_CATALOG.get(id);
      const resolved = resolvePpmMarketCodec(id, wt);
      codecCounts[resolved.codec] += 1;
      if (resolved.isLineKeyedCodec) lineKeyedCodecsTotal += 1;
      if (resolved.isStandardLineMarket) standardLineTotal += 1;
      if (wt?.tp !== undefined && PPM_LINE_KEYED_TP.has(wt.tp)) {
        tp5678LineTotal += 1;
        expect(resolved.isLineKeyedCodec).toBe(true);
        expect(resolved.isStandardLineMarket).toBe(true);
      }
    }

    expect(codecCounts).toEqual({
      figureContest: 1607,
      figureLess: 362,
      figureTotal: 342,
      figureMultiWayContest: 237,
      figureBinaryStore: 156,
      figureGroupedContest: 73,
      figureSpread: 24,
      figureOneSidedBinaryStore: 3,
      figureExactSpread: 1,
      unknown: 15,
    });
    expect(tp5678LineTotal).toBe(310);
    // 310 (tp in {5,6,7,8}) + 57 residual = 367 total line-keyed codec markets
    expect(lineKeyedCodecsTotal).toBe(367);
    // 310 (tp in {5,6,7,8}) + 36 legacy O/U & spread markets = 346 standard line markets
    expect(standardLineTotal).toBe(346);
  });

  test("pins all 7 hardcoded overrides over wire tp, 8 uncataloged figureLess IDs, and destroyed tp=-1", () => {
    const overrideCases: ReadonlyArray<{
      readonly id: number;
      readonly tp: number;
      readonly expectedCodec: PpmMarketCodec;
      readonly expectedSubtype: PpmLineKeyedSubtype;
    }> = [
      { id: 33, tp: 30, expectedCodec: "figureLess", expectedSubtype: null },
      { id: 66, tp: 88, expectedCodec: "figureContest", expectedSubtype: null },
      { id: 67, tp: 89, expectedCodec: "figureContest", expectedSubtype: null },
      { id: 68, tp: 90, expectedCodec: "figureContest", expectedSubtype: null },
      { id: 97, tp: 3, expectedCodec: "figureTotal", expectedSubtype: "total" },
      { id: 98, tp: 3, expectedCodec: "figureTotal", expectedSubtype: "total" },
      {
        id: 321,
        tp: 194,
        expectedCodec: "figureGroupedContest",
        expectedSubtype: null,
      },
    ];
    for (const c of overrideCases) {
      const resolved = resolvePpmMarketCodec(c.id, { tp: c.tp });
      expect(resolved.codec).toBe(c.expectedCodec);
      expect(resolved.source).toBe("hardcoded");
      expect(resolved.lineSubtype).toBe(c.expectedSubtype);
    }

    for (const id of [1, 26, 27, 147, 148, 150, 151, 236]) {
      const resolved = resolvePpmMarketCodec(id, undefined);
      expect(resolved.codec).toBe("figureLess");
      expect(resolved.source).toBe("hardcoded");
      expect(resolved.isLineKeyedCodec).toBe(false);
    }

    const destroyed = resolvePpmMarketCodec(2425, { tp: -1 });
    expect(destroyed.isDestroyed).toBe(true);
    expect(destroyed.source).toBe("destroyed");
    expect(destroyed.codec).toBe("unknown");

    // Explicit non-line-keyed tp override on root ID 5 remains governed by tp
    const overridden5 = resolvePpmMarketCodec(5, { tp: 30 });
    expect(overridden5.codec).toBe("figureContest");
    expect(overridden5.isLineKeyedCodec).toBe(false);
    expect(overridden5.isStandardLineMarket).toBe(false);
  });

  test("decodes verified 32-bit binary packed keys across player props, bands, exact score, margin, and cricket", () => {
    expect(unpackPpmBinaryKey(3280411, 100, 1)).toEqual([0.5, 3611]);
    expect(ppmPlayerPropScaleFactor(87)).toBe(10);
    expect(ppmPlayerPropScaleFactor(633, { tp: 87 })).toBe(10);
    expect(ppmPlayerPropScaleFactor(88)).toBe(100);

    expect(decodePpmBinaryKey(488, "3280411", { tp: 74 })).toEqual({
      kind: "player-prop",
      line: 0.5,
      playerId: 3611,
      scale: 100,
    });
    expect(decodePpmBinaryKey(90, "36048991")).toEqual({
      kind: "player-prop",
      line: 5.5,
      playerId: 4191,
      scale: 100,
    });
    expect(decodePpmBinaryKey(422, "213000111", { tp: 74 })).toEqual({
      kind: "player-prop",
      line: 32.5,
      playerId: 8111,
      scale: 100,
    });
    expect(decodePpmBinaryKey(87, "45552216")).toEqual({
      kind: "player-prop",
      line: 69.5,
      playerId: 4696,
      scale: 10,
    });
    expect(decodePpmBinaryKey(633, "45552216", { tp: 87 })).toEqual({
      kind: "player-prop",
      line: 69.5,
      playerId: 4696,
      scale: 10,
    });

    // Player yardage bands (tp 61)
    expect(decodePpmBinaryKey(2965, "10162730.159", { tp: 61 })).toEqual({
      kind: "player-band",
      lowerBound: 155,
      upperBound: 159,
      playerId: 4650,
    });

    // Exact score (16)
    expect(decodePpmBinaryKey(16, "0")).toEqual({
      kind: "exact-score",
      homeScore: 0,
      awayScore: 0,
      isDraw: true,
    });
    expect(decodePpmBinaryKey(16, "1")).toEqual({
      kind: "exact-score",
      homeScore: 0,
      awayScore: 1,
      isDraw: false,
    });
    expect(decodePpmBinaryKey(16, "65536")).toEqual({
      kind: "exact-score",
      homeScore: 1,
      awayScore: 0,
      isDraw: false,
    });
    expect(decodePpmBinaryKey(16, "65537")).toEqual({
      kind: "exact-score",
      homeScore: 1,
      awayScore: 1,
      isDraw: true,
    });

    // Winning margin (60)
    expect(decodePpmBinaryKey(60, "65541")).toEqual({
      kind: "winning-margin",
      teamSide: 1,
      minMargin: 1,
      maxMargin: 5,
    });
    expect(decodePpmBinaryKey(60, "-720911")).toEqual({
      kind: "winning-margin",
      teamSide: 2,
      minMargin: 11,
      maxMargin: 15,
    });
    expect(decodePpmBinaryKey(60, "851968")).toEqual({
      kind: "winning-margin",
      teamSide: 1,
      minMargin: 13,
      maxMargin: null,
    });

    // Tennis point winner (21), cricket runs in over (23), packed exact count (709)
    expect(decodePpmBinaryKey(21, String((4 << 16) + 3))).toEqual({
      kind: "tennis-point",
      gameNumber: 4,
      pointNumber: 3,
    });
    expect(decodePpmBinaryKey(23, String((1 << 16) + 850))).toEqual({
      kind: "runs-in-over",
      overNumber: 1,
      runsLine: 8.5,
    });
    expect(decodePpmBinaryKey(709, "134814", { tp: 61 })).toEqual({
      kind: "player-count",
      count: 2,
      playerId: 3742,
    });
  });

  test("handles zero-line props/bands, rejects non-packed contest false positives, and enforces 32-bit bounds", () => {
    // Zero-line player props & zero-lower-bound yardage bands must decode cleanly
    expect(decodePpmBinaryKey(218, "4696")).toEqual({
      kind: "player-prop",
      line: 0,
      playerId: 4696,
      scale: 100,
    });
    expect(decodePpmBinaryKey(87, "4696")).toEqual({
      kind: "player-prop",
      line: 0,
      playerId: 4696,
      scale: 10,
    });
    expect(decodePpmBinaryKey(2965, "4650.9", { tp: 61 })).toEqual({
      kind: "player-band",
      lowerBound: 0,
      upperBound: 9,
      playerId: 4650,
    });

    // Outright / SGP / non-count contest markets must NOT decode team/selection IDs >= 65536 as player-count
    expect(decodePpmBinaryKey(30, "242113")).toBeNull();
    expect(decodePpmBinaryKey(525, "70000", { tp: 329 })).toBeNull();
    expect(decodePpmBinaryKey(61, "134814")).toBeNull();

    // > 0xFFFFFFFF keys and degenerate inputs must fail closed instead of wrapping mod 2^32
    expect(decodePpmBinaryKey(74, "4295032833")).toBeNull();
    expect(decodePpmBinaryKey(16, "4294967296")).toBeNull();
    expect(decodePpmBinaryKey(60, "-4295032833")).toBeNull();
    expect(decodePpmBinaryKey(60, "0")).toBeNull();
    expect(decodePpmBinaryKey(21, "4294967296")).toBeNull();
    expect(decodePpmBinaryKey(23, "4294967296")).toBeNull();
    expect(decodePpmBinaryKey(2965, "4295032833.159", { tp: 61 })).toBeNull();
    expect(decodePpmBinaryKey(709, "4295032833", { tp: 61 })).toBeNull();
    expect(decodePpmBinaryKey(74, "")).toBeNull();
    expect(decodePpmBinaryKey(74, "not-a-number")).toBeNull();

    // Direct unpackPpmBinaryKey boundary guards
    expect(() => unpackPpmBinaryKey(Number.NaN)).toThrow(RangeError);
    expect(() => unpackPpmBinaryKey(-1)).toThrow(RangeError);
    expect(() => unpackPpmBinaryKey(0x1_0000_0000)).toThrow(RangeError);
    expect(() => unpackPpmBinaryKey(65_537, 0, 1)).toThrow(RangeError);
    expect(() => unpackPpmBinaryKey(65_537, 1, -5)).toThrow(RangeError);

    // Explicit {5,6,7,8} reassignment honors tp, and explicit malformed catalog entry fails closed
    const reassigned = resolvePpmMarketCodec(5, { tp: 6 });
    expect(reassigned.codec).toBe("figureSpread");
    expect(reassigned.lineSubtype).toBe("spread");
    expect(reassigned.isStandardLineMarket).toBe(true);

    const malformed = resolvePpmMarketCodec(5, {});
    expect(malformed.codec).toBe("unknown");
    expect(malformed.source).toBe("unknown");
    expect(malformed.isStandardLineMarket).toBe(false);
  });
});
