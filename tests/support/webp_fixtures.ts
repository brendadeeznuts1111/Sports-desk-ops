/**
 * Deterministic WebP fixtures for `lib/webp_metadata.ts` tests.
 *
 * Real bitstreams come from `Bun.Image` (libwebp is statically linked, so output is byte-identical
 * across OSes) fed by a tiny synthesized PNG; extended-format variants are assembled from those real
 * chunks so every byte of every bitstream is encoder-produced.
 */

import { deflateSync } from "node:zlib";

const encoder = new TextEncoder();

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(encoder.encode(type), 4);
  out.set(data, 8);
  dv.setUint32(
    8 + data.length,
    Bun.hash.crc32(out.subarray(4, 8 + data.length)),
  );
  return out;
}

/** An RGB or RGBA 8-bit PNG with a fixed gradient (alpha alternates 255/64 by column). */
export function synthPng(
  width: number,
  height: number,
  alpha: boolean,
): Uint8Array {
  const channels = alpha ? 4 : 3;
  const stride = width * channels + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = y * stride + 1 + x * channels;
      raw[o] = (x * 37) & 255;
      raw[o + 1] = (y * 53) & 255;
      raw[o + 2] = ((x + y) * 11) & 255;
      if (alpha) raw[o + 3] = x % 2 === 1 ? 64 : 255;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = alpha ? 6 : 2;
  return concat([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array()),
  ]);
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export async function encodeWebp(
  png: Uint8Array,
  options: { quality?: number; lossless?: boolean },
): Promise<Uint8Array> {
  return new Uint8Array(await new Bun.Image(png).webp(options).bytes());
}

/** A RIFF chunk with the pad byte (value `pad`) after odd payloads. */
export function riffChunk(
  fourcc: string,
  payload: Uint8Array,
  pad = 0,
): Uint8Array {
  if (fourcc.length !== 4) throw new Error(`bad fourcc ${fourcc}`);
  const odd = payload.length & 1;
  const out = new Uint8Array(8 + payload.length + odd);
  out.set(encoder.encode(fourcc), 0);
  new DataView(out.buffer).setUint32(4, payload.length, true);
  out.set(payload, 8);
  if (odd === 1) out[8 + payload.length] = pad;
  return out;
}

/** Wrap chunk bytes in a `RIFF....WEBP` header with the exact size. */
export function riffWebp(chunks: readonly Uint8Array[]): Uint8Array {
  const body = concat(chunks);
  const out = new Uint8Array(12 + body.length);
  out.set(encoder.encode("RIFF"), 0);
  new DataView(out.buffer).setUint32(4, 4 + body.length, true);
  out.set(encoder.encode("WEBP"), 8);
  out.set(body, 12);
  return out;
}

export interface ExtractedChunk {
  readonly fourcc: string;
  readonly payload: Uint8Array;
}

/** Split a well-formed WebP into its top-level chunks (test helper; no validation). */
export function extractChunks(webp: Uint8Array): ExtractedChunk[] {
  const dv = new DataView(webp.buffer, webp.byteOffset, webp.byteLength);
  const out: ExtractedChunk[] = [];
  let offset = 12;
  while (offset + 8 <= webp.length) {
    const fourcc = String.fromCharCode(...webp.subarray(offset, offset + 4));
    const size = dv.getUint32(offset + 4, true);
    out.push({ fourcc, payload: webp.slice(offset + 8, offset + 8 + size) });
    offset += 8 + size + (size & 1);
  }
  return out;
}

/** A 10-byte VP8X payload. */
export function vp8xPayload(
  flags: {
    icc?: boolean;
    alpha?: boolean;
    exif?: boolean;
    xmp?: boolean;
    animation?: boolean;
  },
  width: number,
  height: number,
): Uint8Array {
  const p = new Uint8Array(10);
  p[0] =
    (flags.icc ? 0x20 : 0) |
    (flags.alpha ? 0x10 : 0) |
    (flags.exif ? 0x08 : 0) |
    (flags.xmp ? 0x04 : 0) |
    (flags.animation ? 0x02 : 0);
  const w = width - 1;
  const h = height - 1;
  p.set(
    [
      w & 255,
      (w >> 8) & 255,
      (w >> 16) & 255,
      h & 255,
      (h >> 8) & 255,
      (h >> 16) & 255,
    ],
    4,
  );
  return p;
}

export function u24le(value: number): number[] {
  return [value & 255, (value >> 8) & 255, (value >> 16) & 255];
}

/** Minimal TIFF-header EXIF payload (`II*\0` + zero-entry IFD) and an XMP packet. */
export const EXIF_PAYLOAD: Uint8Array = Uint8Array.of(
  0x49,
  0x49,
  0x2a,
  0x00,
  0x08,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
);
export const XMP_PAYLOAD: Uint8Array = encoder.encode(
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta>',
);
