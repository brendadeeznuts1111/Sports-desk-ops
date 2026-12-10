import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  assertWebpMetadata,
  parseWebpMetadata,
  WebpMetadataError,
  type WebpErrorCode,
} from "../lib/webp_metadata.ts";
import {
  concat,
  encodeWebp,
  EXIF_PAYLOAD,
  extractChunks,
  riffChunk,
  riffWebp,
  synthPng,
  u24le,
  vp8xPayload,
  XMP_PAYLOAD,
  type ExtractedChunk,
} from "./support/webp_fixtures.ts";

/**
 * Strict WebP parser coverage. Bitstreams are real libwebp output (`Bun.Image`), plus one committed
 * capture from a real Chrome-backed `Bun.WebView` on Bun 1.4.5 (`chrome_webview_64x48.webp`:
 * VP8X + ICCP + VP8). Every rejection asserts the exact `ERR_WEBP_*` code.
 */

const CHROME_FIXTURE = new Uint8Array(
  readFileSync(
    join(import.meta.dir, "fixtures/webp/chrome_webview_64x48.webp"),
  ),
);

let lossy: Uint8Array;
let lossless: Uint8Array;
let alphaLossy: Uint8Array;
let alphaLossless: Uint8Array;

beforeAll(async () => {
  lossy = await encodeWebp(synthPng(7, 5, false), { quality: 80 });
  lossless = await encodeWebp(synthPng(7, 5, false), { lossless: true });
  alphaLossy = await encodeWebp(synthPng(7, 5, true), { quality: 80 });
  alphaLossless = await encodeWebp(synthPng(7, 5, true), { lossless: true });
});

function code(run: () => unknown): WebpErrorCode {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WebpMetadataError);
    return (error as WebpMetadataError).code;
  }
  throw new Error("expected a WebpMetadataError");
}

function chunk(webp: Uint8Array, fourcc: string): ExtractedChunk {
  const found = extractChunks(webp).find((c) => c.fourcc === fourcc);
  if (found === undefined) throw new Error(`fixture has no ${fourcc}`);
  return found;
}

/** VP8X + ALPH + VP8 + EXIF + XMP, all bitstream bytes from the real alpha-lossy encode. */
function extendedFull(options: { icc?: boolean } = {}): Uint8Array {
  const alph = chunk(alphaLossy, "ALPH");
  const vp8 = chunk(alphaLossy, "VP8 ");
  const parts = [
    riffChunk(
      "VP8X",
      vp8xPayload(
        { alpha: true, exif: true, xmp: true, icc: options.icc === true },
        7,
        5,
      ),
    ),
  ];
  if (options.icc === true)
    parts.push(riffChunk("ICCP", chunk(CHROME_FIXTURE, "ICCP").payload));
  parts.push(
    riffChunk("ALPH", alph.payload),
    riffChunk("VP8 ", vp8.payload),
    riffChunk("EXIF", EXIF_PAYLOAD),
    riffChunk("XMP ", XMP_PAYLOAD),
  );
  return riffWebp(parts);
}

/** Two-frame animation built from the real lossy 7x5 VP8 bitstream on a 9x7 canvas. */
function animated(frameOverrides: { x?: number } = {}): Uint8Array {
  const vp8 = riffChunk("VP8 ", chunk(lossy, "VP8 ").payload);
  const frame = (x: number) =>
    riffChunk(
      "ANMF",
      concat([
        Uint8Array.of(
          ...u24le(x / 2),
          ...u24le(0),
          ...u24le(6),
          ...u24le(4),
          ...u24le(100),
          0,
        ),
        vp8,
      ]),
    );
  return riffWebp([
    riffChunk("VP8X", vp8xPayload({ animation: true }, 9, 7)),
    riffChunk("ANIM", Uint8Array.of(0, 0, 0, 0, 0, 0)),
    frame(0),
    frame(frameOverrides.x ?? 2),
  ]);
}

describe("parseWebpMetadata: valid files", () => {
  test("simple lossy VP8", () => {
    const meta = parseWebpMetadata(lossy);
    expect(meta).toMatchObject({
      container: "simple-lossy",
      bitstream: "VP8",
      width: 7,
      height: 5,
      lossless: false,
      hasAlpha: false,
      animated: false,
      frameCount: 1,
      vp8x: null,
    });
    expect(meta.byteLength).toBe(lossy.length);
    expect(meta.riffSize).toBe(lossy.length - 8);
    expect(meta.sha256).toBe(
      new Bun.CryptoHasher("sha256").update(lossy).digest("hex"),
    );
    expect(meta.chunks.map((c) => c.fourcc)).toEqual(["VP8 "]);
  });

  test("simple lossless VP8L (opaque and with the alpha hint)", () => {
    expect(parseWebpMetadata(lossless)).toMatchObject({
      container: "simple-lossless",
      bitstream: "VP8L",
      width: 7,
      height: 5,
      lossless: true,
      hasAlpha: false,
    });
    expect(parseWebpMetadata(alphaLossless)).toMatchObject({
      container: "simple-lossless",
      width: 7,
      height: 5,
      hasAlpha: true,
    });
  });

  test("encoder VP8X + ALPH + VP8", () => {
    const meta = parseWebpMetadata(alphaLossy);
    expect(meta).toMatchObject({
      container: "extended",
      bitstream: "VP8",
      width: 7,
      height: 5,
      hasAlpha: true,
      exifBytes: null,
      xmpBytes: null,
    });
    expect(meta.alphBytes).toBe(chunk(alphaLossy, "ALPH").payload.length);
    expect(meta.vp8x).toMatchObject({
      alpha: true,
      icc: false,
      canvasWidth: 7,
      canvasHeight: 5,
    });
  });

  test("VP8X + ICCP + ALPH + VP8 + EXIF + XMP reports every metadata chunk", () => {
    const meta = parseWebpMetadata(extendedFull({ icc: true }));
    expect(meta.vp8x).toEqual({
      icc: true,
      alpha: true,
      exif: true,
      xmp: true,
      animation: false,
      canvasWidth: 7,
      canvasHeight: 5,
    });
    expect(meta.iccpBytes).toBe(456);
    expect(meta.exifBytes).toBe(EXIF_PAYLOAD.length);
    expect(meta.xmpBytes).toBe(XMP_PAYLOAD.length);
    expect(meta.chunks.map((c) => c.fourcc)).toEqual([
      "VP8X",
      "ICCP",
      "ALPH",
      "VP8 ",
      "EXIF",
      "XMP ",
    ]);
  });

  test("real Chrome Bun.WebView capture (VP8X + ICCP + VP8, 64x48)", () => {
    const meta = parseWebpMetadata(CHROME_FIXTURE);
    expect(meta).toMatchObject({
      container: "extended",
      bitstream: "VP8",
      width: 64,
      height: 48,
      iccpBytes: 456,
      hasAlpha: false,
    });
    expect(meta.chunks.map((c) => c.fourcc)).toEqual(["VP8X", "ICCP", "VP8 "]);
    expect(meta.sha256).toBe(
      "c7f8f74a03131cb013ec6318baa6cf56128762a6ca4a827af7ace31690b08396",
    );
  });

  test("agrees with Bun.Image metadata on every fixture", async () => {
    for (const bytes of [
      lossy,
      lossless,
      alphaLossy,
      alphaLossless,
      CHROME_FIXTURE,
      extendedFull(),
    ]) {
      const ours = parseWebpMetadata(bytes);
      const bun = await new Bun.Image(bytes).metadata();
      expect([ours.width, ours.height]).toEqual([bun.width, bun.height]);
      expect(bun.format).toBe("webp");
    }
  });

  test("animation: frame count, loop count, frames inside the canvas", () => {
    const meta = parseWebpMetadata(animated());
    expect(meta).toMatchObject({
      animated: true,
      frameCount: 2,
      bitstream: null,
      width: 9,
      height: 7,
    });
    expect(meta.animation).toEqual({
      loopCount: 0,
      backgroundColor: [0, 0, 0, 0],
      frameCount: 2,
    });
  });

  test("unknown chunks are allowed in the extended format and recorded", () => {
    const bytes = riffWebp([
      riffChunk("VP8X", vp8xPayload({}, 7, 5)),
      riffChunk("VP8 ", chunk(lossy, "VP8 ").payload),
      riffChunk("ZZZZ", Uint8Array.of(1, 2, 3)),
    ]);
    expect(parseWebpMetadata(bytes).chunks.map((c) => c.fourcc)).toEqual([
      "VP8X",
      "VP8 ",
      "ZZZZ",
    ]);
  });

  test("accepts an ArrayBuffer and a non-zero-offset view", () => {
    expect(parseWebpMetadata(lossy.slice().buffer).width).toBe(7);
    const padded = concat([Uint8Array.of(9, 9, 9), lossy]);
    expect(parseWebpMetadata(padded.subarray(3)).width).toBe(7);
  });

  test("result is frozen", () => {
    const meta = parseWebpMetadata(lossy);
    expect(Object.isFrozen(meta)).toBe(true);
    expect(Object.isFrozen(meta.chunks)).toBe(true);
  });
});

describe("parseWebpMetadata: container rejections", () => {
  test("empty, oversized, PNG and JPEG disguised as WebP", async () => {
    expect(code(() => parseWebpMetadata(new Uint8Array()))).toBe(
      "ERR_WEBP_EMPTY",
    );
    expect(
      code(() => parseWebpMetadata(lossy, { maxBytes: lossy.length - 1 })),
    ).toBe("ERR_WEBP_TOO_LARGE");
    const png = synthPng(4, 4, false);
    expect(code(() => parseWebpMetadata(png))).toBe("ERR_WEBP_NOT_RIFF");
    expect(() => parseWebpMetadata(png)).toThrow(/bytes are PNG/);
    const jpeg = new Uint8Array(await new Bun.Image(png).jpeg().bytes());
    expect(() => parseWebpMetadata(jpeg)).toThrow(/bytes are JPEG/);
    expect(code(() => parseWebpMetadata(lossy.subarray(0, 11)))).toBe(
      "ERR_WEBP_NOT_RIFF",
    );
  });

  test("RIFF/WAVE is not WebP", () => {
    const wave = lossy.slice();
    wave.set(new TextEncoder().encode("WAVE"), 8);
    expect(code(() => parseWebpMetadata(wave))).toBe("ERR_WEBP_NOT_WEBP");
  });

  test("truncated file and trailing garbage both fail the exact RIFF size", () => {
    expect(
      code(() => parseWebpMetadata(lossy.subarray(0, lossy.length - 1))),
    ).toBe("ERR_WEBP_RIFF_SIZE_MISMATCH");
    expect(() =>
      parseWebpMetadata(lossy.subarray(0, lossy.length - 1)),
    ).toThrow(/truncated/);
    expect(
      code(() => parseWebpMetadata(concat([lossy, Uint8Array.of(0, 0)]))),
    ).toBe("ERR_WEBP_RIFF_SIZE_MISMATCH");
    expect(() => parseWebpMetadata(concat([lossy, Uint8Array.of(0)]))).toThrow(
      /trailing bytes/,
    );
  });

  test("chunk overrunning the RIFF body, and a short trailing header", () => {
    const overrun = lossy.slice();
    new DataView(overrun.buffer).setUint32(16, lossy.length, true);
    expect(code(() => parseWebpMetadata(overrun))).toBe(
      "ERR_WEBP_CHUNK_TRUNCATED",
    );
    // RIFF size consistent, but 4 stray bytes after the only chunk.
    const stray = riffWebp([
      riffChunk("VP8 ", chunk(lossy, "VP8 ").payload),
      Uint8Array.of(0x41, 0x42, 0x43, 0x44),
    ]);
    expect(code(() => parseWebpMetadata(stray))).toBe(
      "ERR_WEBP_CHUNK_TRUNCATED",
    );
  });

  test("non-printable FourCC, non-zero pad byte, empty container", () => {
    const bad = lossy.slice();
    bad[12] = 0x01;
    expect(code(() => parseWebpMetadata(bad))).toBe("ERR_WEBP_CHUNK_MALFORMED");
    const padded = riffWebp([
      riffChunk("VP8X", vp8xPayload({}, 7, 5)),
      riffChunk("VP8 ", chunk(lossy, "VP8 ").payload),
      riffChunk("ZZZZ", Uint8Array.of(1), 0xff),
    ]);
    expect(code(() => parseWebpMetadata(padded))).toBe(
      "ERR_WEBP_CHUNK_PADDING",
    );
    expect(code(() => parseWebpMetadata(riffWebp([])))).toBe("ERR_WEBP_LAYOUT");
  });

  test("simple file with an extra chunk, or an unknown first chunk", () => {
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([
            riffChunk("VP8 ", chunk(lossy, "VP8 ").payload),
            riffChunk("EXIF", EXIF_PAYLOAD),
          ]),
        ),
      ),
    ).toBe("ERR_WEBP_LAYOUT");
    expect(
      code(() =>
        parseWebpMetadata(riffWebp([riffChunk("ZZZZ", Uint8Array.of(1, 2))])),
      ),
    ).toBe("ERR_WEBP_LAYOUT");
  });
});

describe("parseWebpMetadata: bitstream rejections", () => {
  function withVp8Payload(edit: (payload: Uint8Array) => void): Uint8Array {
    const payload = chunk(lossy, "VP8 ").payload.slice();
    edit(payload);
    return riffWebp([riffChunk("VP8 ", payload)]);
  }

  test("bad VP8 start code", () => {
    expect(
      code(() => parseWebpMetadata(withVp8Payload((p) => (p[3] = 0x9c)))),
    ).toBe("ERR_WEBP_VP8_START_CODE");
  });

  test("VP8 interframe, hidden frame, bad version, zero size, short payload, oversized partition", () => {
    expect(
      code(() => parseWebpMetadata(withVp8Payload((p) => (p[0] = p[0]! | 1)))),
    ).toBe("ERR_WEBP_VP8_INVALID");
    expect(
      code(() =>
        parseWebpMetadata(withVp8Payload((p) => (p[0] = p[0]! & ~0x10))),
      ),
    ).toBe("ERR_WEBP_VP8_INVALID");
    expect(
      code(() =>
        parseWebpMetadata(
          withVp8Payload((p) => (p[0] = (p[0]! & ~0x0e) | 0x08)),
        ),
      ),
    ).toBe("ERR_WEBP_VP8_INVALID");
    expect(
      code(() =>
        parseWebpMetadata(
          withVp8Payload((p) => {
            p[6] = 0;
            p[7] = 0;
          }),
        ),
      ),
    ).toBe("ERR_WEBP_VP8_INVALID");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([
            riffChunk("VP8 ", chunk(lossy, "VP8 ").payload.subarray(0, 9)),
          ]),
        ),
      ),
    ).toBe("ERR_WEBP_VP8_INVALID");
    expect(
      code(() =>
        parseWebpMetadata(
          withVp8Payload((p) => {
            p[1] = 0xff;
            p[2] = 0xff;
          }),
        ),
      ),
    ).toBe("ERR_WEBP_VP8_INVALID");
  });

  test("VP8L bad signature, bad version, short payload", () => {
    const payload = chunk(lossless, "VP8L").payload;
    const sig = payload.slice();
    sig[0] = 0x2e;
    expect(
      code(() => parseWebpMetadata(riffWebp([riffChunk("VP8L", sig)]))),
    ).toBe("ERR_WEBP_VP8L_INVALID");
    const version = payload.slice();
    version[4] = version[4]! | 0x20;
    expect(
      code(() => parseWebpMetadata(riffWebp([riffChunk("VP8L", version)]))),
    ).toBe("ERR_WEBP_VP8L_INVALID");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([riffChunk("VP8L", payload.subarray(0, 4))]),
        ),
      ),
    ).toBe("ERR_WEBP_VP8L_INVALID");
  });

  test("ALPH: reserved bits, bad compression, after the bitstream, with VP8L, uncompressed size", () => {
    const vp8 = riffChunk("VP8 ", chunk(alphaLossy, "VP8 ").payload);
    const head = riffChunk("VP8X", vp8xPayload({ alpha: true }, 7, 5));
    const alph = chunk(alphaLossy, "ALPH").payload;
    const reserved = alph.slice();
    reserved[0] = reserved[0]! | 0x40;
    expect(
      code(() =>
        parseWebpMetadata(riffWebp([head, riffChunk("ALPH", reserved), vp8])),
      ),
    ).toBe("ERR_WEBP_ALPH_INVALID");
    const method = alph.slice();
    method[0] = (method[0]! & ~3) | 2;
    expect(
      code(() =>
        parseWebpMetadata(riffWebp([head, riffChunk("ALPH", method), vp8])),
      ),
    ).toBe("ERR_WEBP_ALPH_INVALID");
    expect(
      code(() =>
        parseWebpMetadata(riffWebp([head, vp8, riffChunk("ALPH", alph)])),
      ),
    ).toBe("ERR_WEBP_LAYOUT");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([
            head,
            riffChunk("ALPH", alph),
            riffChunk("VP8L", chunk(alphaLossless, "VP8L").payload),
          ]),
        ),
      ),
    ).toBe("ERR_WEBP_LAYOUT");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([head, riffChunk("ALPH", Uint8Array.of(0, 1, 2)), vp8]),
        ),
      ),
    ).toBe("ERR_WEBP_ALPH_INVALID");
    expect(
      parseWebpMetadata(
        riffWebp([
          head,
          riffChunk(
            "ALPH",
            concat([Uint8Array.of(0), new Uint8Array(35).fill(255)]),
          ),
          vp8,
        ]),
      ).alphBytes,
    ).toBe(36);
  });
});

describe("parseWebpMetadata: VP8X rejections", () => {
  const vp8 = () => riffChunk("VP8 ", chunk(lossy, "VP8 ").payload);

  test("VP8X size, reserved bits, canvas mismatch", () => {
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([riffChunk("VP8X", new Uint8Array(9)), vp8()]),
        ),
      ),
    ).toBe("ERR_WEBP_VP8X_INVALID");
    const reserved = vp8xPayload({}, 7, 5);
    reserved[0] = 0x01;
    expect(
      code(() =>
        parseWebpMetadata(riffWebp([riffChunk("VP8X", reserved), vp8()])),
      ),
    ).toBe("ERR_WEBP_VP8X_INVALID");
    const reservedBytes = vp8xPayload({}, 7, 5);
    reservedBytes[2] = 1;
    expect(
      code(() =>
        parseWebpMetadata(riffWebp([riffChunk("VP8X", reservedBytes), vp8()])),
      ),
    ).toBe("ERR_WEBP_VP8X_INVALID");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([riffChunk("VP8X", vp8xPayload({}, 8, 5)), vp8()]),
        ),
      ),
    ).toBe("ERR_WEBP_CANVAS_MISMATCH");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([
            riffChunk("VP8X", vp8xPayload({}, 1 << 24, 1 << 24)),
            vp8(),
          ]),
        ),
      ),
    ).toBe("ERR_WEBP_VP8X_INVALID");
  });

  test("flags must agree with the chunks present", () => {
    const head = (flags: Parameters<typeof vp8xPayload>[0]) =>
      riffChunk("VP8X", vp8xPayload(flags, 7, 5));
    expect(
      code(() => parseWebpMetadata(riffWebp([head({ exif: true }), vp8()]))),
    ).toBe("ERR_WEBP_FLAG_MISMATCH");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([head({}), vp8(), riffChunk("XMP ", XMP_PAYLOAD)]),
        ),
      ),
    ).toBe("ERR_WEBP_FLAG_MISMATCH");
    expect(
      code(() => parseWebpMetadata(riffWebp([head({ icc: true }), vp8()]))),
    ).toBe("ERR_WEBP_FLAG_MISMATCH");
    expect(
      code(() => parseWebpMetadata(riffWebp([head({ alpha: true }), vp8()]))),
    ).toBe("ERR_WEBP_FLAG_MISMATCH");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([
            head({}),
            riffChunk("ALPH", chunk(alphaLossy, "ALPH").payload),
            vp8(),
          ]),
        ),
      ),
    ).toBe("ERR_WEBP_FLAG_MISMATCH");
  });

  test("duplicates, misplaced ICCP, missing or doubled bitstream", () => {
    const head = riffChunk("VP8X", vp8xPayload({ exif: true }, 7, 5));
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([
            head,
            vp8(),
            riffChunk("EXIF", EXIF_PAYLOAD),
            riffChunk("EXIF", EXIF_PAYLOAD),
          ]),
        ),
      ),
    ).toBe("ERR_WEBP_DUPLICATE_CHUNK");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([
            riffChunk("VP8X", vp8xPayload({}, 7, 5)),
            riffChunk("VP8X", vp8xPayload({}, 7, 5)),
            vp8(),
          ]),
        ),
      ),
    ).toBe("ERR_WEBP_DUPLICATE_CHUNK");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([
            riffChunk("VP8X", vp8xPayload({ icc: true }, 7, 5)),
            vp8(),
            riffChunk("ICCP", Uint8Array.of(1, 2)),
          ]),
        ),
      ),
    ).toBe("ERR_WEBP_LAYOUT");
    expect(
      code(() =>
        parseWebpMetadata(riffWebp([riffChunk("VP8X", vp8xPayload({}, 7, 5))])),
      ),
    ).toBe("ERR_WEBP_LAYOUT");
    expect(
      code(() =>
        parseWebpMetadata(
          riffWebp([riffChunk("VP8X", vp8xPayload({}, 7, 5)), vp8(), vp8()]),
        ),
      ),
    ).toBe("ERR_WEBP_DUPLICATE_CHUNK");
  });

  test("animation structure", () => {
    expect(code(() => parseWebpMetadata(animated({ x: 4 })))).toBe(
      "ERR_WEBP_ANMF_INVALID",
    );
    const noFrames = riffWebp([
      riffChunk("VP8X", vp8xPayload({ animation: true }, 9, 7)),
      riffChunk("ANIM", new Uint8Array(6)),
    ]);
    expect(code(() => parseWebpMetadata(noFrames))).toBe(
      "ERR_WEBP_ANIM_INVALID",
    );
    const stillWithFrame = riffWebp([
      riffChunk("VP8X", vp8xPayload({}, 7, 5)),
      vp8(),
      riffChunk("ANMF", new Uint8Array(16)),
    ]);
    expect(code(() => parseWebpMetadata(stillWithFrame))).toBe(
      "ERR_WEBP_LAYOUT",
    );
    const animWithStill = riffWebp([
      riffChunk("VP8X", vp8xPayload({ animation: true }, 7, 5)),
      riffChunk("ANIM", new Uint8Array(6)),
      vp8(),
    ]);
    expect(code(() => parseWebpMetadata(animWithStill))).toBe(
      "ERR_WEBP_LAYOUT",
    );
  });
});

describe("parseWebpMetadata limits + assertWebpMetadata", () => {
  test("maxWidth / maxHeight / maxPixels", () => {
    expect(code(() => parseWebpMetadata(lossy, { maxWidth: 6 }))).toBe(
      "ERR_WEBP_DIMENSION_LIMIT",
    );
    expect(code(() => parseWebpMetadata(lossy, { maxHeight: 4 }))).toBe(
      "ERR_WEBP_DIMENSION_LIMIT",
    );
    expect(code(() => parseWebpMetadata(lossy, { maxPixels: 34 }))).toBe(
      "ERR_WEBP_DIMENSION_LIMIT",
    );
    expect(
      parseWebpMetadata(lossy, { maxWidth: 7, maxHeight: 5, maxPixels: 35 })
        .width,
    ).toBe(7);
  });

  test("exact dimensions, byte bounds, sha256, alpha, lossless, animation, EXIF/XMP", () => {
    const meta = parseWebpMetadata(CHROME_FIXTURE);
    expect(
      assertWebpMetadata(meta, {
        width: 64,
        height: 48,
        minBytes: 1,
        maxBytes: 1024,
        sha256: meta.sha256.toUpperCase(),
        lossless: false,
        hasAlpha: false,
        forbidExifXmp: true,
      }),
    ).toBe(meta);
    expect(code(() => assertWebpMetadata(meta, { width: 63 }))).toBe(
      "ERR_WEBP_DIMENSION_MISMATCH",
    );
    expect(code(() => assertWebpMetadata(meta, { height: 49 }))).toBe(
      "ERR_WEBP_DIMENSION_MISMATCH",
    );
    expect(
      code(() => assertWebpMetadata(meta, { minBytes: meta.byteLength + 1 })),
    ).toBe("ERR_WEBP_BYTE_LIMIT");
    expect(
      code(() => assertWebpMetadata(meta, { maxBytes: meta.byteLength - 1 })),
    ).toBe("ERR_WEBP_BYTE_LIMIT");
    expect(
      code(() => assertWebpMetadata(meta, { sha256: "0".repeat(64) })),
    ).toBe("ERR_WEBP_ASSERTION");
    expect(code(() => assertWebpMetadata(meta, { lossless: true }))).toBe(
      "ERR_WEBP_ASSERTION",
    );
    expect(code(() => assertWebpMetadata(meta, { hasAlpha: true }))).toBe(
      "ERR_WEBP_ASSERTION",
    );
    expect(
      code(() => assertWebpMetadata(parseWebpMetadata(animated()), {})),
    ).toBe("ERR_WEBP_ASSERTION");
    expect(
      assertWebpMetadata(parseWebpMetadata(animated()), {
        allowAnimation: true,
      }).frameCount,
    ).toBe(2);
    expect(
      code(() =>
        assertWebpMetadata(parseWebpMetadata(extendedFull()), {
          forbidExifXmp: true,
        }),
      ),
    ).toBe("ERR_WEBP_ASSERTION");
  });

  test("errors carry the offending offset", () => {
    try {
      parseWebpMetadata(concat([lossy, Uint8Array.of(0)]));
      throw new Error("unreachable");
    } catch (error) {
      expect((error as WebpMetadataError).offset).toBe(4);
      expect(
        (error as Error).message.startsWith("ERR_WEBP_RIFF_SIZE_MISMATCH: "),
      ).toBe(true);
    }
  });
});
