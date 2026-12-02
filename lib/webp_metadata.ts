/**
 * @file lib/webp_metadata.ts
 * @description Strict, fail-closed WebP container + bitstream header parser (no pixel decode).
 *
 * Pure TypeScript over `Uint8Array` / `DataView`, hashed with `Bun.CryptoHasher("sha256")`;
 * zero npm dependencies. Follows the WebP container spec (RFC 9649):
 *
 * - RIFF header: `"RIFF"`, a little-endian uint32 size that must equal `byteLength - 8` exactly
 *   (truncated files and trailing bytes both reject), then the `"WEBP"` FourCC.
 * - Chunks are walked strictly: 8-byte header, printable-ASCII FourCC, payload, and a single `0x00`
 *   pad byte after an odd-sized payload. The walk must land exactly on the end of the file.
 * - Simple lossy (`VP8 `) and simple lossless (`VP8L`) files hold exactly one chunk.
 * - Extended files start with a 10-byte `VP8X` chunk; its ICC / alpha / EXIF / XMP / animation
 *   flags must agree with the chunks present, singletons may not repeat, `ICCP` must follow `VP8X`
 *   directly, and a still image's bitstream size must equal the canvas.
 * - `VP8 `: key frame, version 0-3, `show_frame` set, first partition inside the chunk, start code
 *   `9d 01 2a`, non-zero 14-bit width/height. `VP8L`: signature `0x2f`, 14-bit `width - 1` /
 *   `height - 1`, alpha hint bit, version 0. `ANMF` frames are parsed the same way and must fit the
 *   canvas.
 *
 * Reserved bits that the spec says writers must zero are rejected rather than ignored: every encoder
 * this repo talks to (libwebp via Chrome and `Bun.Image`) writes zeros, so a set bit means the bytes
 * did not come from where the caller thinks they did.
 *
 * Offsets, chunk sizes, edges and counts are `int32` (`import type { int32 } from "bun"`). A RIFF
 * size is a `uint32`, so a declared length is compared as a plain double and narrowed with
 * `Int32.checked` only after it is known to fit the buffer; `| 0` on the raw value would wrap
 * `0xffffffff` to `-1` and walk past the bounds check. Inputs above `WEBP_MAX_INT32_BYTES` are
 * rejected so every offset into the buffer, and every `offset + 8..23` diagnostic, is an `int32`.
 * Pixel counts stay doubles (`Int32.product`): a 2^24 x 2^24 canvas needs 48 bits.
 */
import type { int32 } from "bun";
import { Int32 } from "./int32.ts";

export type WebpErrorCode =
  | "ERR_WEBP_EMPTY"
  | "ERR_WEBP_TOO_LARGE"
  | "ERR_WEBP_NOT_RIFF"
  | "ERR_WEBP_NOT_WEBP"
  | "ERR_WEBP_RIFF_SIZE_MISMATCH"
  | "ERR_WEBP_CHUNK_TRUNCATED"
  | "ERR_WEBP_CHUNK_MALFORMED"
  | "ERR_WEBP_CHUNK_PADDING"
  | "ERR_WEBP_DUPLICATE_CHUNK"
  | "ERR_WEBP_LAYOUT"
  | "ERR_WEBP_VP8X_INVALID"
  | "ERR_WEBP_FLAG_MISMATCH"
  | "ERR_WEBP_VP8_INVALID"
  | "ERR_WEBP_VP8_START_CODE"
  | "ERR_WEBP_VP8L_INVALID"
  | "ERR_WEBP_ALPH_INVALID"
  | "ERR_WEBP_ANIM_INVALID"
  | "ERR_WEBP_ANMF_INVALID"
  | "ERR_WEBP_CANVAS_MISMATCH"
  | "ERR_WEBP_DIMENSION_LIMIT"
  | "ERR_WEBP_DIMENSION_MISMATCH"
  | "ERR_WEBP_BYTE_LIMIT"
  | "ERR_WEBP_ASSERTION";

export class WebpMetadataError extends Error {
  readonly code: WebpErrorCode;
  /** Byte offset of the offending structure, when there is one. */
  readonly offset: number | null;

  constructor(
    code: WebpErrorCode,
    message: string,
    offset: number | null = null,
  ) {
    super(`${code}: ${message}`);
    this.name = "WebpMetadataError";
    this.code = code;
    this.offset = offset;
  }
}

export function isWebpMetadataError(
  error: unknown,
): error is WebpMetadataError {
  return error instanceof WebpMetadataError;
}

/** Bitstream width/height are 14-bit fields: 1..16383. */
export const WEBP_MAX_BITSTREAM_EDGE = 16_383;
/** VP8X canvas width/height are 24-bit `value - 1` fields: 1..2^24. */
export const WEBP_MAX_CANVAS_EDGE = 1 << 24;
/** Spec: canvas `width * height` must fit in an unsigned 32-bit integer. */
export const WEBP_MAX_CANVAS_PIXELS = 0xffff_ffff;
/** Default parse cap; screenshots are far smaller, and RIFF itself caps at 4 GiB. */
export const WEBP_DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/**
 * Hard ceiling on input size: every offset is an `int32`, with headroom for the header-relative
 * offsets (`+ 8` .. `+ 23`) reported in diagnostics. `maxBytes` can lower it, never raise it.
 */
export const WEBP_MAX_INT32_BYTES = Int32.MAX - 32;

export type WebpContainer = "simple-lossy" | "simple-lossless" | "extended";
export type WebpBitstream = "VP8" | "VP8L";

export interface WebpChunkRecord {
  /** FourCC as written, including the trailing space of `"VP8 "` / `"XMP "`. */
  readonly fourcc: string;
  /** Offset of the 8-byte chunk header. */
  readonly offset: int32;
  /** Payload size from the header (pad byte excluded). */
  readonly size: int32;
}

export interface WebpVp8xFlags {
  readonly icc: boolean;
  readonly alpha: boolean;
  readonly exif: boolean;
  readonly xmp: boolean;
  readonly animation: boolean;
}

export interface WebpAnimationInfo {
  /** 0 = loop forever. */
  readonly loopCount: int32;
  /** `[blue, green, red, alpha]`, as stored. */
  readonly backgroundColor: readonly [int32, int32, int32, int32];
  readonly frameCount: int32;
}

export interface WebpMetadata {
  readonly format: "webp";
  readonly container: WebpContainer;
  /** Canvas width (VP8X) or bitstream width (simple). */
  readonly width: int32;
  readonly height: int32;
  /** Still image's bitstream; `null` for an animation (frames may mix). */
  readonly bitstream: WebpBitstream | null;
  readonly lossless: boolean;
  readonly hasAlpha: boolean;
  readonly animated: boolean;
  readonly frameCount: int32;
  readonly byteLength: int32;
  readonly riffSize: int32;
  readonly sha256: string;
  readonly vp8x:
    | (WebpVp8xFlags & {
        readonly canvasWidth: int32;
        readonly canvasHeight: int32;
      })
    | null;
  /** Payload byte length of each metadata chunk, or `null` when absent. */
  readonly iccpBytes: int32 | null;
  readonly exifBytes: int32 | null;
  readonly xmpBytes: int32 | null;
  readonly alphBytes: int32 | null;
  readonly animation: WebpAnimationInfo | null;
  readonly chunks: readonly WebpChunkRecord[];
}

export interface ParseWebpOptions {
  /** Reject inputs larger than this before parsing (default 64 MiB). */
  readonly maxBytes?: number;
  /** Reject canvases wider/taller than this (default: format maximum). */
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  /** Reject canvases with more pixels than this (default 2^32 - 1). */
  readonly maxPixels?: number;
}

interface RawChunk {
  readonly fourcc: string;
  readonly offset: int32;
  readonly size: int32;
  readonly payload: Uint8Array;
}

interface Frame {
  readonly width: int32;
  readonly height: int32;
  readonly bitstream: WebpBitstream;
  readonly hasAlpha: boolean;
  readonly alphBytes: int32 | null;
}

function fail(
  code: WebpErrorCode,
  message: string,
  offset: number | null = null,
): never {
  throw new WebpMetadataError(code, message, offset);
}

function fourccAt(bytes: Uint8Array, offset: int32): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

/** Little-endian 24-bit field; at most 0xffffff, so always an `int32`. */
function u24(bytes: Uint8Array, offset: int32): int32 {
  return (
    bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | 0
  );
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function isPrintableFourcc(bytes: Uint8Array, offset: int32): boolean {
  for (let i = offset; i < offset + 4; i++) {
    const b = bytes[i]!;
    if (b < 0x20 || b > 0x7e) return false;
  }
  return true;
}

/** Walks `[start, end)` as a RIFF chunk list; the walk must land exactly on `end`. */
function walkChunks(bytes: Uint8Array, start: int32, end: int32): RawChunk[] {
  const dv = view(bytes);
  const chunks: RawChunk[] = [];
  let offset: int32 = start;
  while (offset < end) {
    if (end - offset < 8) {
      fail(
        "ERR_WEBP_CHUNK_TRUNCATED",
        `${end - offset} byte(s) left at ${offset}, need an 8-byte chunk header`,
        offset,
      );
    }
    if (!isPrintableFourcc(bytes, offset)) {
      fail(
        "ERR_WEBP_CHUNK_MALFORMED",
        `chunk FourCC at ${offset} is not printable ASCII`,
        offset,
      );
    }
    const fourcc = fourccAt(bytes, offset);
    // A uint32 straight off the wire: compare as a double, never `| 0` (0xffffffff would wrap to -1).
    const declared = dv.getUint32(offset + 4, true);
    const payloadStart = (offset + 8) | 0;
    const pad = declared & 1;
    if (declared + pad > end - payloadStart) {
      fail(
        "ERR_WEBP_CHUNK_TRUNCATED",
        `chunk ${JSON.stringify(fourcc)} at ${offset} declares ${declared} byte(s) (+${pad} pad) but only ${end - payloadStart} remain`,
        offset,
      );
    }
    // Fits the buffer, and the buffer is at most WEBP_MAX_INT32_BYTES, so this is an int32.
    const size = Int32.checked(declared, "chunk size");
    const payloadEnd = (payloadStart + size) | 0;
    const paddedEnd = (payloadEnd + pad) | 0;
    if (pad === 1 && bytes[payloadEnd] !== 0) {
      fail(
        "ERR_WEBP_CHUNK_PADDING",
        `chunk ${JSON.stringify(fourcc)} pad byte at ${payloadEnd} is not 0x00`,
        payloadEnd,
      );
    }
    chunks.push({
      fourcc,
      offset,
      size,
      payload: bytes.subarray(payloadStart, payloadEnd),
    });
    offset = paddedEnd;
  }
  return chunks;
}

function checkEdge(
  value: int32,
  max: number,
  what: string,
  offset: number,
): void {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    fail(
      "ERR_WEBP_DIMENSION_LIMIT",
      `${what} ${value} outside 1..${max}`,
      offset,
    );
  }
}

function parseVp8(chunk: RawChunk): { width: int32; height: int32 } {
  const p = chunk.payload;
  if (p.length < 10)
    fail(
      "ERR_WEBP_VP8_INVALID",
      `VP8 payload is ${p.length} byte(s), need >= 10`,
      chunk.offset,
    );
  const tag = p[0]! | (p[1]! << 8) | (p[2]! << 16);
  if ((tag & 1) !== 0)
    fail(
      "ERR_WEBP_VP8_INVALID",
      "VP8 frame is not a key frame",
      chunk.offset + 8,
    );
  const version = (tag >> 1) & 7;
  if (version > 3)
    fail(
      "ERR_WEBP_VP8_INVALID",
      `VP8 version ${version} > 3`,
      chunk.offset + 8,
    );
  if (((tag >> 4) & 1) !== 1)
    fail(
      "ERR_WEBP_VP8_INVALID",
      "VP8 show_frame bit is not set",
      chunk.offset + 8,
    );
  const firstPartition = tag >>> 5;
  if (firstPartition === 0 || firstPartition > p.length - 10) {
    fail(
      "ERR_WEBP_VP8_INVALID",
      `VP8 first partition size ${firstPartition} does not fit ${p.length - 10} byte(s)`,
      chunk.offset + 8,
    );
  }
  if (p[3] !== 0x9d || p[4] !== 0x01 || p[5] !== 0x2a) {
    fail(
      "ERR_WEBP_VP8_START_CODE",
      "VP8 start code is not 9d 01 2a",
      chunk.offset + 11,
    );
  }
  const dv = view(p);
  const width = dv.getUint16(6, true) & 0x3fff;
  const height = dv.getUint16(8, true) & 0x3fff;
  // The top 2 bits are upscaling hints for the decoder; they do not change the stored size.
  if (width === 0 || height === 0)
    fail(
      "ERR_WEBP_VP8_INVALID",
      `VP8 size ${width}x${height} has a zero edge`,
      chunk.offset + 14,
    );
  return { width, height };
}

function parseVp8l(chunk: RawChunk): {
  width: int32;
  height: int32;
  alphaHint: boolean;
} {
  const p = chunk.payload;
  if (p.length < 5)
    fail(
      "ERR_WEBP_VP8L_INVALID",
      `VP8L payload is ${p.length} byte(s), need >= 5`,
      chunk.offset,
    );
  if (p[0] !== 0x2f)
    fail(
      "ERR_WEBP_VP8L_INVALID",
      `VP8L signature is 0x${p[0]!.toString(16)}, expected 0x2f`,
      chunk.offset + 8,
    );
  const bits = view(p).getUint32(1, true);
  const version = bits >>> 29;
  if (version !== 0)
    fail(
      "ERR_WEBP_VP8L_INVALID",
      `VP8L version ${version} is not 0`,
      chunk.offset + 9,
    );
  return {
    width: ((bits & 0x3fff) + 1) | 0,
    height: (((bits >>> 14) & 0x3fff) + 1) | 0,
    alphaHint: ((bits >>> 28) & 1) === 1,
  };
}

function parseAlph(chunk: RawChunk): void {
  const p = chunk.payload;
  if (p.length < 1)
    fail("ERR_WEBP_ALPH_INVALID", "ALPH payload is empty", chunk.offset);
  const header = p[0]!;
  if ((header & 0xc0) !== 0)
    fail(
      "ERR_WEBP_ALPH_INVALID",
      "ALPH reserved bits are set",
      chunk.offset + 8,
    );
  if (((header >> 4) & 3) > 1)
    fail(
      "ERR_WEBP_ALPH_INVALID",
      "ALPH pre-processing method > 1",
      chunk.offset + 8,
    );
  if ((header & 3) > 1)
    fail(
      "ERR_WEBP_ALPH_INVALID",
      "ALPH compression method > 1",
      chunk.offset + 8,
    );
  // Uncompressed alpha (method 0) carries one byte per pixel; parseImageChunks checks that size.
}

/** Parses one image: optional `ALPH` then exactly one `VP8 ` / `VP8L`, plus unknown chunks after it. */
function parseImageChunks(chunks: readonly RawChunk[], context: string): Frame {
  let alph: RawChunk | null = null;
  let image: RawChunk | null = null;
  for (const chunk of chunks) {
    if (chunk.fourcc === "ALPH") {
      if (alph !== null)
        fail(
          "ERR_WEBP_DUPLICATE_CHUNK",
          `${context}: duplicate ALPH`,
          chunk.offset,
        );
      if (image !== null)
        fail(
          "ERR_WEBP_LAYOUT",
          `${context}: ALPH must precede the bitstream`,
          chunk.offset,
        );
      alph = chunk;
    } else if (chunk.fourcc === "VP8 " || chunk.fourcc === "VP8L") {
      if (image !== null)
        fail(
          "ERR_WEBP_DUPLICATE_CHUNK",
          `${context}: more than one bitstream chunk`,
          chunk.offset,
        );
      image = chunk;
    } else if (isKnownTopLevel(chunk.fourcc)) {
      fail(
        "ERR_WEBP_LAYOUT",
        `${context}: ${JSON.stringify(chunk.fourcc)} is not allowed here`,
        chunk.offset,
      );
    }
  }
  if (image === null)
    fail("ERR_WEBP_LAYOUT", `${context}: no VP8/VP8L bitstream chunk`);
  if (image.fourcc === "VP8L") {
    if (alph !== null)
      fail(
        "ERR_WEBP_LAYOUT",
        `${context}: ALPH cannot accompany a lossless VP8L bitstream`,
        alph.offset,
      );
    const { width, height, alphaHint } = parseVp8l(image);
    return {
      width,
      height,
      bitstream: "VP8L",
      hasAlpha: alphaHint,
      alphBytes: null,
    };
  }
  const { width, height } = parseVp8(image);
  if (alph !== null) {
    parseAlph(alph);
    if (
      (alph.payload[0]! & 3) === 0 &&
      alph.payload.length - 1 !== Int32.product(width, height)
    ) {
      fail(
        "ERR_WEBP_ALPH_INVALID",
        `${context}: uncompressed ALPH holds ${alph.payload.length - 1} byte(s), expected ${width * height}`,
        alph.offset,
      );
    }
  }
  return {
    width,
    height,
    bitstream: "VP8",
    hasAlpha: alph !== null,
    alphBytes: alph === null ? null : alph.size,
  };
}

const KNOWN_TOP_LEVEL = new Set([
  "VP8 ",
  "VP8L",
  "VP8X",
  "ALPH",
  "ANIM",
  "ANMF",
  "ICCP",
  "EXIF",
  "XMP ",
]);
function isKnownTopLevel(fourcc: string): boolean {
  return KNOWN_TOP_LEVEL.has(fourcc);
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function toBytes(input: Uint8Array | ArrayBuffer): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  fail("ERR_WEBP_EMPTY", "input must be a Uint8Array or ArrayBuffer");
}

/**
 * Parse and validate a complete WebP file. Throws `WebpMetadataError` on the first violation; never
 * returns partial metadata.
 */
export function parseWebpMetadata(
  input: Uint8Array | ArrayBuffer,
  options: ParseWebpOptions = {},
): WebpMetadata {
  const bytes = toBytes(input);
  const maxBytes = Math.min(
    options.maxBytes ?? WEBP_DEFAULT_MAX_BYTES,
    WEBP_MAX_INT32_BYTES,
  );
  if (bytes.byteLength === 0) fail("ERR_WEBP_EMPTY", "input is empty");
  if (bytes.byteLength > maxBytes)
    fail(
      "ERR_WEBP_TOO_LARGE",
      `input is ${bytes.byteLength} bytes, cap is ${maxBytes}`,
    );
  if (bytes.byteLength < 12 || fourccAt(bytes, 0) !== "RIFF") {
    const png =
      bytes.byteLength >= 4 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47;
    const jpeg =
      bytes.byteLength >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff;
    const hint = png ? " (bytes are PNG)" : jpeg ? " (bytes are JPEG)" : "";
    fail("ERR_WEBP_NOT_RIFF", `missing RIFF header${hint}`, 0);
  }
  const dv = view(bytes);
  const declaredRiffSize = dv.getUint32(4, true);
  if (declaredRiffSize !== bytes.byteLength - 8) {
    fail(
      "ERR_WEBP_RIFF_SIZE_MISMATCH",
      `RIFF size ${declaredRiffSize} != file size ${bytes.byteLength} - 8 (${declaredRiffSize > bytes.byteLength - 8 ? "truncated" : "trailing bytes"})`,
      4,
    );
  }
  const riffSize = Int32.checked(declaredRiffSize, "RIFF size");
  const byteLength = Int32.checked(bytes.byteLength, "byte length");
  if (fourccAt(bytes, 8) !== "WEBP")
    fail(
      "ERR_WEBP_NOT_WEBP",
      `RIFF form type is ${JSON.stringify(fourccAt(bytes, 8))}, expected "WEBP"`,
      8,
    );

  const chunks = walkChunks(bytes, 12, byteLength);
  if (chunks.length === 0)
    fail("ERR_WEBP_LAYOUT", "RIFF/WEBP container has no chunks", 12);
  const records: WebpChunkRecord[] = chunks.map(({ fourcc, offset, size }) => ({
    fourcc,
    offset,
    size,
  }));
  const first = chunks[0]!;
  const maxWidth = options.maxWidth;
  const maxHeight = options.maxHeight;
  const maxPixels = options.maxPixels ?? WEBP_MAX_CANVAS_PIXELS;

  const finish = (
    meta: Omit<
      WebpMetadata,
      "format" | "byteLength" | "riffSize" | "sha256" | "chunks"
    >,
  ): WebpMetadata => {
    if (maxWidth !== undefined && meta.width > maxWidth)
      fail("ERR_WEBP_DIMENSION_LIMIT", `width ${meta.width} > max ${maxWidth}`);
    if (maxHeight !== undefined && meta.height > maxHeight)
      fail(
        "ERR_WEBP_DIMENSION_LIMIT",
        `height ${meta.height} > max ${maxHeight}`,
      );
    if (Int32.product(meta.width, meta.height) > maxPixels) {
      fail(
        "ERR_WEBP_DIMENSION_LIMIT",
        `${meta.width}x${meta.height} exceeds ${maxPixels} pixels`,
      );
    }
    return Object.freeze({
      format: "webp",
      ...meta,
      byteLength,
      riffSize,
      sha256: sha256Hex(bytes),
      chunks: Object.freeze(records),
    });
  };

  if (first.fourcc === "VP8 " || first.fourcc === "VP8L") {
    if (chunks.length !== 1) {
      fail(
        "ERR_WEBP_LAYOUT",
        `simple ${first.fourcc.trim()} file has ${chunks.length} chunks; extra chunks need a VP8X header`,
        chunks[1]!.offset,
      );
    }
    const frame = parseImageChunks(chunks, "simple image");
    checkEdge(frame.width, WEBP_MAX_BITSTREAM_EDGE, "width", first.offset);
    checkEdge(frame.height, WEBP_MAX_BITSTREAM_EDGE, "height", first.offset);
    return finish({
      container: frame.bitstream === "VP8" ? "simple-lossy" : "simple-lossless",
      width: frame.width,
      height: frame.height,
      bitstream: frame.bitstream,
      lossless: frame.bitstream === "VP8L",
      hasAlpha: frame.hasAlpha,
      animated: false,
      frameCount: 1,
      vp8x: null,
      iccpBytes: null,
      exifBytes: null,
      xmpBytes: null,
      alphBytes: null,
      animation: null,
    });
  }

  if (first.fourcc !== "VP8X")
    fail(
      "ERR_WEBP_LAYOUT",
      `first chunk is ${JSON.stringify(first.fourcc)}, expected VP8/VP8L/VP8X`,
      first.offset,
    );
  return finish(parseExtended(chunks));
}

function parseExtended(
  chunks: readonly RawChunk[],
): Omit<
  WebpMetadata,
  "format" | "byteLength" | "riffSize" | "sha256" | "chunks"
> {
  const header = chunks[0]!;
  if (header.size !== 10)
    fail(
      "ERR_WEBP_VP8X_INVALID",
      `VP8X payload is ${header.size} bytes, expected 10`,
      header.offset,
    );
  const p = header.payload;
  const flagsByte = p[0]!;
  if ((flagsByte & 0xc1) !== 0 || p[1] !== 0 || p[2] !== 0 || p[3] !== 0) {
    fail(
      "ERR_WEBP_VP8X_INVALID",
      "VP8X reserved bits are set",
      header.offset + 8,
    );
  }
  const flags: WebpVp8xFlags = {
    icc: (flagsByte & 0x20) !== 0,
    alpha: (flagsByte & 0x10) !== 0,
    exif: (flagsByte & 0x08) !== 0,
    xmp: (flagsByte & 0x04) !== 0,
    animation: (flagsByte & 0x02) !== 0,
  };
  const canvasWidth = (u24(p, 4) + 1) | 0;
  const canvasHeight = (u24(p, 7) + 1) | 0;
  if (Int32.product(canvasWidth, canvasHeight) > WEBP_MAX_CANVAS_PIXELS) {
    fail(
      "ERR_WEBP_VP8X_INVALID",
      `canvas ${canvasWidth}x${canvasHeight} exceeds 2^32 - 1 pixels`,
      header.offset + 12,
    );
  }

  const singletons = new Map<string, RawChunk>();
  const anmf: RawChunk[] = [];
  const imageChunks: RawChunk[] = [];
  for (let i = 1; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    switch (chunk.fourcc) {
      case "VP8X":
        fail("ERR_WEBP_DUPLICATE_CHUNK", "duplicate VP8X", chunk.offset);
      case "ICCP":
      case "ANIM":
      case "EXIF":
      case "XMP ":
        if (chunk.fourcc === "ICCP" && i !== 1)
          fail(
            "ERR_WEBP_LAYOUT",
            "ICCP must directly follow VP8X",
            chunk.offset,
          );
        if (singletons.has(chunk.fourcc))
          fail(
            "ERR_WEBP_DUPLICATE_CHUNK",
            `duplicate ${chunk.fourcc.trim()}`,
            chunk.offset,
          );
        singletons.set(chunk.fourcc, chunk);
        break;
      case "ANMF":
        anmf.push(chunk);
        break;
      case "ALPH":
      case "VP8 ":
      case "VP8L":
        imageChunks.push(chunk);
        break;
      default:
        // Unknown chunks are allowed by the spec and recorded in `chunks`.
        break;
    }
  }
  const has = (fourcc: string): boolean => singletons.has(fourcc);
  const mismatch = (flag: string, set: boolean, present: boolean): void => {
    if (set !== present) {
      fail(
        "ERR_WEBP_FLAG_MISMATCH",
        `VP8X ${flag} flag is ${set ? "set" : "clear"} but the chunk is ${present ? "present" : "absent"}`,
        header.offset + 8,
      );
    }
  };
  mismatch("ICC", flags.icc, has("ICCP"));
  mismatch("EXIF", flags.exif, has("EXIF"));
  mismatch("XMP", flags.xmp, has("XMP "));
  mismatch("animation", flags.animation, has("ANIM"));
  const metaBytes = {
    iccpBytes: singletons.get("ICCP")?.size ?? null,
    exifBytes: singletons.get("EXIF")?.size ?? null,
    xmpBytes: singletons.get("XMP ")?.size ?? null,
  };

  if (flags.animation) {
    if (imageChunks.length > 0)
      fail(
        "ERR_WEBP_LAYOUT",
        "animated file has a top-level ALPH/VP8/VP8L chunk",
        imageChunks[0]!.offset,
      );
    if (anmf.length === 0)
      fail("ERR_WEBP_ANIM_INVALID", "animated file has no ANMF frames");
    const animChunk = singletons.get("ANIM")!;
    if (animChunk.size !== 6)
      fail(
        "ERR_WEBP_ANIM_INVALID",
        `ANIM payload is ${animChunk.size} bytes, expected 6`,
        animChunk.offset,
      );
    if (anmf.some((frame) => frame.offset < animChunk.offset))
      fail("ERR_WEBP_LAYOUT", "ANMF precedes ANIM", anmf[0]!.offset);
    let anyAlpha = false;
    for (const [index, frame] of anmf.entries()) {
      anyAlpha =
        parseAnmf(frame, index, canvasWidth, canvasHeight).hasAlpha || anyAlpha;
    }
    if (anyAlpha && !flags.alpha)
      fail(
        "ERR_WEBP_FLAG_MISMATCH",
        "a frame carries alpha but the VP8X alpha flag is clear",
        header.offset + 8,
      );
    const a = animChunk.payload;
    return {
      container: "extended",
      width: canvasWidth,
      height: canvasHeight,
      bitstream: null,
      lossless: false,
      hasAlpha: flags.alpha,
      animated: true,
      frameCount: anmf.length | 0,
      vp8x: { ...flags, canvasWidth, canvasHeight },
      ...metaBytes,
      alphBytes: null,
      animation: {
        loopCount: a[4]! | (a[5]! << 8) | 0,
        backgroundColor: [a[0]! | 0, a[1]! | 0, a[2]! | 0, a[3]! | 0],
        frameCount: anmf.length | 0,
      },
    };
  }

  if (anmf.length > 0)
    fail(
      "ERR_WEBP_LAYOUT",
      "ANMF frame in a still image (animation flag clear)",
      anmf[0]!.offset,
    );
  const frame = parseImageChunks(imageChunks, "still image");
  if (frame.width !== canvasWidth || frame.height !== canvasHeight) {
    fail(
      "ERR_WEBP_CANVAS_MISMATCH",
      `bitstream ${frame.width}x${frame.height} != VP8X canvas ${canvasWidth}x${canvasHeight}`,
      header.offset + 12,
    );
  }
  if (frame.bitstream === "VP8" && frame.hasAlpha !== flags.alpha) {
    fail(
      "ERR_WEBP_FLAG_MISMATCH",
      `VP8X alpha flag is ${flags.alpha ? "set" : "clear"} but ALPH is ${frame.hasAlpha ? "present" : "absent"}`,
      header.offset + 8,
    );
  }
  return {
    container: "extended",
    width: canvasWidth,
    height: canvasHeight,
    bitstream: frame.bitstream,
    lossless: frame.bitstream === "VP8L",
    hasAlpha: flags.alpha || frame.hasAlpha,
    animated: false,
    frameCount: 1,
    vp8x: { ...flags, canvasWidth, canvasHeight },
    ...metaBytes,
    alphBytes: frame.alphBytes,
    animation: null,
  };
}

function parseAnmf(
  chunk: RawChunk,
  index: int32,
  canvasWidth: int32,
  canvasHeight: int32,
): Frame {
  const p = chunk.payload;
  const context = `ANMF frame ${index}`;
  if (p.length < 16)
    fail(
      "ERR_WEBP_ANMF_INVALID",
      `${context} payload is ${p.length} bytes, need >= 16`,
      chunk.offset,
    );
  if ((p[15]! & 0xfc) !== 0)
    fail(
      "ERR_WEBP_ANMF_INVALID",
      `${context} reserved bits are set`,
      chunk.offset + 23,
    );
  const x = (u24(p, 0) * 2) | 0;
  const y = (u24(p, 3) * 2) | 0;
  const width = (u24(p, 6) + 1) | 0;
  const height = (u24(p, 9) + 1) | 0;
  if (x + width > canvasWidth || y + height > canvasHeight) {
    fail(
      "ERR_WEBP_ANMF_INVALID",
      `${context} ${width}x${height} at (${x},${y}) overflows canvas ${canvasWidth}x${canvasHeight}`,
      chunk.offset,
    );
  }
  const base = (chunk.offset + 8) | 0;
  // Re-walk the frame data against the parent buffer so offsets stay absolute.
  const parent = new Uint8Array(p.buffer, p.byteOffset - base, base + p.length);
  const sub = walkChunks(parent, (base + 16) | 0, (base + p.length) | 0);
  const frame = parseImageChunks(sub, context);
  if (frame.width !== width || frame.height !== height) {
    fail(
      "ERR_WEBP_ANMF_INVALID",
      `${context} bitstream ${frame.width}x${frame.height} != frame ${width}x${height}`,
      chunk.offset,
    );
  }
  return frame;
}

export interface WebpAssertion {
  /** Exact expected width/height. */
  readonly width?: number;
  readonly height?: number;
  readonly minBytes?: number;
  readonly maxBytes?: number;
  readonly sha256?: string;
  readonly lossless?: boolean;
  readonly hasAlpha?: boolean;
  /** Default false: an animation is rejected unless explicitly allowed. */
  readonly allowAnimation?: boolean;
  /** Reject files carrying EXIF / XMP metadata (screenshots should carry none). Default false. */
  readonly forbidExifXmp?: boolean;
}

/** Throw `WebpMetadataError` unless `meta` matches every stated expectation. */
export function assertWebpMetadata(
  meta: WebpMetadata,
  expected: WebpAssertion,
): WebpMetadata {
  if (expected.width !== undefined && meta.width !== expected.width) {
    fail(
      "ERR_WEBP_DIMENSION_MISMATCH",
      `width ${meta.width} != expected ${expected.width}`,
    );
  }
  if (expected.height !== undefined && meta.height !== expected.height) {
    fail(
      "ERR_WEBP_DIMENSION_MISMATCH",
      `height ${meta.height} != expected ${expected.height}`,
    );
  }
  if (expected.minBytes !== undefined && meta.byteLength < expected.minBytes) {
    fail(
      "ERR_WEBP_BYTE_LIMIT",
      `${meta.byteLength} bytes < min ${expected.minBytes}`,
    );
  }
  if (expected.maxBytes !== undefined && meta.byteLength > expected.maxBytes) {
    fail(
      "ERR_WEBP_BYTE_LIMIT",
      `${meta.byteLength} bytes > max ${expected.maxBytes}`,
    );
  }
  if (
    expected.sha256 !== undefined &&
    meta.sha256 !== expected.sha256.toLowerCase()
  ) {
    fail(
      "ERR_WEBP_ASSERTION",
      `sha256 ${meta.sha256} != expected ${expected.sha256}`,
    );
  }
  if (expected.lossless !== undefined && meta.lossless !== expected.lossless) {
    fail(
      "ERR_WEBP_ASSERTION",
      `lossless is ${meta.lossless}, expected ${expected.lossless}`,
    );
  }
  if (expected.hasAlpha !== undefined && meta.hasAlpha !== expected.hasAlpha) {
    fail(
      "ERR_WEBP_ASSERTION",
      `hasAlpha is ${meta.hasAlpha}, expected ${expected.hasAlpha}`,
    );
  }
  if (meta.animated && expected.allowAnimation !== true)
    fail("ERR_WEBP_ASSERTION", "animated WebP is not allowed");
  if (
    expected.forbidExifXmp === true &&
    (meta.exifBytes !== null || meta.xmpBytes !== null)
  ) {
    fail("ERR_WEBP_ASSERTION", "EXIF/XMP metadata is not allowed");
  }
  return meta;
}
