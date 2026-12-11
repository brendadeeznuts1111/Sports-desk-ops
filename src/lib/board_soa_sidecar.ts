/**
 * @file src/lib/board_soa_sidecar.ts
 * @description Binary sidecar for a hydrated `XmlOddsFeedColumnStore`, so downstream views load
 * the SoA columns directly instead of re-parsing the canonical XML.
 *
 * Layout v1, little-endian (the canonical XML in R2 stays the audit record; this is a disposable
 * projection of it):
 *
 *   0  u32 magic "SDS1"        16 u32 lineUnknownFlags word count (ceil(rowCount / 32))
 *   4  u16 version (1)         20 u32 payload byte length
 *   6  u16 header bytes (32)   24 u32 CRC32 of the payload (Bun.hash.crc32)
 *   8  u32 rowCount            28 u32 reserved (0)
 *   12 u32 lineUnknownCount
 *   32 payload: eventId32 u32[rowCount] | lineHundredths i32[rowCount] |
 *      packedComboKey15 u16[rowCount] padded to 4 bytes | lineUnknownFlags u32[words]
 *
 * Decoding fails closed (`DodGateFailureError`) on a wrong magic, version, length, checksum, a
 * line-unknown count that disagrees with the bitset, or flag bits past the last row.
 */

import { DodGateFailureError } from "../../lib/bridge_and_channel_router.ts";
import { resetXmlOddsFeedColumnStore } from "./board_snapshot.ts";
import {
  createXmlOddsFeedColumnStore,
  type XmlOddsFeedColumnStore,
} from "./xml_feed_spine_hydrator.ts";

export const SOA_SIDECAR_MAGIC = 0x3153_4453;
export const SOA_SIDECAR_VERSION = 1;
export const SOA_SIDECAR_HEADER_BYTES = 32;

if (new Uint8Array(new Uint32Array([1]).buffer)[0] !== 1) {
  throw new DodGateFailureError({
    gate: 1,
    section: "SEC_SOA_SIDECAR_ENDIANNESS",
    expected: "little-endian host",
    actual: "big-endian host",
  });
}

function flagWordsFor(rowCount: number): number {
  return Math.ceil(rowCount / 32);
}

function payloadBytesFor(rowCount: number, flagWords: number): number {
  const comboBytes = Math.ceil((rowCount * 2) / 4) * 4;
  return rowCount * 4 + rowCount * 4 + comboBytes + flagWords * 4;
}

function bytesOf(column: ArrayBufferView, byteLength: number): Uint8Array {
  return new Uint8Array(column.buffer, column.byteOffset, byteLength);
}

function popcount32(word: number): number {
  let v = word - ((word >>> 1) & 0x5555_5555);
  v = (v & 0x3333_3333) + ((v >>> 2) & 0x3333_3333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f_0f0f, 0x0101_0101) >>> 24) & 0xff;
}

function fail(
  section: string,
  expected: string | number,
  actual: string | number,
): never {
  throw new DodGateFailureError({
    gate: 3,
    section: `SEC_SOA_SIDECAR_${section}`,
    expected,
    actual,
  });
}

/** Serialize the written rows of `store` (count, columns, line-unknown bitset). */
export function encodeXmlOddsSoaSidecar(
  store: XmlOddsFeedColumnStore,
): Uint8Array {
  const rowCount = store.count;
  if (
    !Number.isInteger(rowCount) ||
    rowCount < 0 ||
    rowCount > store.capacity
  ) {
    fail("ROW_COUNT", `0..${store.capacity}`, rowCount);
  }
  const flagWords = flagWordsFor(rowCount);
  const payloadBytes = payloadBytesFor(rowCount, flagWords);
  const out = new Uint8Array(SOA_SIDECAR_HEADER_BYTES + payloadBytes);
  let offset = SOA_SIDECAR_HEADER_BYTES;
  out.set(bytesOf(store.eventId32Col, rowCount * 4), offset);
  offset += rowCount * 4;
  out.set(bytesOf(store.lineHundredthsI32Col, rowCount * 4), offset);
  offset += rowCount * 4;
  out.set(bytesOf(store.packedComboKey15Col, rowCount * 2), offset);
  offset += Math.ceil((rowCount * 2) / 4) * 4;
  const flags = store.lineUnknownFlags;
  if (flags !== undefined) {
    const words = Math.min(flagWords, flags.length);
    out.set(bytesOf(flags, words * 4), offset);
    const lastBits = rowCount & 31;
    if (lastBits !== 0 && words === flagWords) {
      const tail = SOA_SIDECAR_HEADER_BYTES + payloadBytes - 4;
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      view.setUint32(
        tail,
        view.getUint32(tail, true) & ((1 << lastBits) - 1),
        true,
      );
    }
  }
  const payload = out.subarray(SOA_SIDECAR_HEADER_BYTES);
  const header = new DataView(
    out.buffer,
    out.byteOffset,
    SOA_SIDECAR_HEADER_BYTES,
  );
  header.setUint32(0, SOA_SIDECAR_MAGIC, true);
  header.setUint16(4, SOA_SIDECAR_VERSION, true);
  header.setUint16(6, SOA_SIDECAR_HEADER_BYTES, true);
  header.setUint32(8, rowCount, true);
  header.setUint32(12, store.malformedLineCount ?? 0, true);
  header.setUint32(16, flagWords, true);
  header.setUint32(20, payloadBytes, true);
  header.setUint32(24, Bun.hash.crc32(payload), true);
  header.setUint32(28, 0, true);
  return out;
}

/**
 * Load a sidecar into `target` (reset first) or, when omitted, into a new store sized to its row
 * count. Returns the store that now holds the rows.
 */
export function decodeXmlOddsSoaSidecar(
  bytes: Uint8Array,
  target?: XmlOddsFeedColumnStore,
): XmlOddsFeedColumnStore {
  if (bytes.byteLength < SOA_SIDECAR_HEADER_BYTES) {
    fail("TRUNCATED", `>= ${SOA_SIDECAR_HEADER_BYTES} bytes`, bytes.byteLength);
  }
  const header = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    SOA_SIDECAR_HEADER_BYTES,
  );
  const magic = header.getUint32(0, true);
  if (magic !== SOA_SIDECAR_MAGIC) fail("MAGIC", SOA_SIDECAR_MAGIC, magic);
  const version = header.getUint16(4, true);
  if (version !== SOA_SIDECAR_VERSION)
    fail("VERSION", SOA_SIDECAR_VERSION, version);
  const headerBytes = header.getUint16(6, true);
  if (headerBytes !== SOA_SIDECAR_HEADER_BYTES) {
    fail("HEADER_BYTES", SOA_SIDECAR_HEADER_BYTES, headerBytes);
  }
  const rowCount = header.getUint32(8, true);
  const lineUnknownCount = header.getUint32(12, true);
  const flagWords = header.getUint32(16, true);
  const payloadBytes = header.getUint32(20, true);
  if (flagWords !== flagWordsFor(rowCount)) {
    fail("FLAG_WORDS", flagWordsFor(rowCount), flagWords);
  }
  const expectedPayload = payloadBytesFor(rowCount, flagWords);
  if (payloadBytes !== expectedPayload)
    fail("PAYLOAD_BYTES", expectedPayload, payloadBytes);
  if (bytes.byteLength !== SOA_SIDECAR_HEADER_BYTES + payloadBytes) {
    fail("LENGTH", SOA_SIDECAR_HEADER_BYTES + payloadBytes, bytes.byteLength);
  }
  const payload = bytes.subarray(SOA_SIDECAR_HEADER_BYTES);
  const crc = Bun.hash.crc32(payload);
  if (crc !== header.getUint32(24, true))
    fail("CRC32", header.getUint32(24, true), crc);

  const store = target ?? createXmlOddsFeedColumnStore(rowCount);
  if (rowCount > store.capacity)
    fail("CAPACITY", `<= ${store.capacity} rows`, rowCount);
  const flags = store.lineUnknownFlags;
  if (flags !== undefined && flags.length < flagWords) {
    fail("TARGET_FLAGS", `>= ${flagWords} words`, flags.length);
  }
  resetXmlOddsFeedColumnStore(store);

  let offset = 0;
  bytesOf(store.eventId32Col, rowCount * 4).set(
    payload.subarray(offset, offset + rowCount * 4),
  );
  offset += rowCount * 4;
  bytesOf(store.lineHundredthsI32Col, rowCount * 4).set(
    payload.subarray(offset, offset + rowCount * 4),
  );
  offset += rowCount * 4;
  bytesOf(store.packedComboKey15Col, rowCount * 2).set(
    payload.subarray(offset, offset + rowCount * 2),
  );
  offset += Math.ceil((rowCount * 2) / 4) * 4;

  const flagView = new DataView(
    payload.buffer,
    payload.byteOffset + offset,
    flagWords * 4,
  );
  let unknown = 0;
  for (let word = 0; word < flagWords; word++) {
    let bits = flagView.getUint32(word * 4, true);
    if (word === flagWords - 1 && (rowCount & 31) !== 0) {
      const valid = (1 << (rowCount & 31)) - 1;
      if ((bits & ~valid) !== 0)
        fail("FLAG_TAIL", "no bits past rowCount", bits >>> 0);
      bits &= valid;
    }
    unknown += popcount32(bits);
    if (flags !== undefined) flags[word] = bits >>> 0;
  }
  if (unknown !== lineUnknownCount)
    fail("LINE_UNKNOWN_COUNT", lineUnknownCount, unknown);

  store.count = rowCount;
  store.malformedLineCount = lineUnknownCount;
  return store;
}

/** Write `store` as a sidecar file. */
export async function writeXmlOddsSoaSidecarFile(
  path: string,
  store: XmlOddsFeedColumnStore,
): Promise<number> {
  return Bun.write(path, encodeXmlOddsSoaSidecar(store));
}

/** Read a sidecar file into `target` or a new store. */
export async function readXmlOddsSoaSidecarFile(
  path: string,
  target?: XmlOddsFeedColumnStore,
): Promise<XmlOddsFeedColumnStore> {
  return decodeXmlOddsSoaSidecar(await Bun.file(path).bytes(), target);
}
