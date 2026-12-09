/**
 * Bun-native binary helpers for schema snapshots and JSON column payloads.
 */

import { sha256FromDigest, type Sha256Hex } from "./brand.ts";
import type { SqliteSchemaReport } from "./schema_report.ts";
import type { SqliteStorageKind } from "./sqlite_schema_registry.ts";
import { canonicalJsonString } from "./canonical_json.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** First byte of schema.manifest.bin — bump when layout or kind map breaks compat. */
const MANIFEST_VERSION = 1;
const SUPPORTED_MANIFEST_VERSION = MANIFEST_VERSION;

// Reserved manifest kind codes (byte per column after name):
//   1 = integer_pk   — never reuse; v1 manifests exist in the wild
//   2 = text
//   3 = text_iso_time
//   4 = text_sha256
//   5 = text_json
//   6 = text_enum
//   7 = real
//   8 = integer      — added after 1–7; do not assign 1 to non-PK integers
//   9 = (reserved)
//  10 = (reserved)

const KIND_CODES: Record<SqliteStorageKind, number> = {
  integer_pk: 1,
  integer: 8,
  text: 2,
  text_iso_time: 3,
  text_sha256: 4,
  text_json: 5,
  text_enum: 6,
  real: 7,
};

const CODE_TO_KIND: Record<number, SqliteStorageKind> = {
  1: "integer_pk",
  2: "text",
  3: "text_iso_time",
  4: "text_sha256",
  5: "text_json",
  6: "text_enum",
  7: "real",
  8: "integer",
};

export async function readDbHeaderBytes(path: string): Promise<Uint8Array> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`missing: ${path}`);
  return file.bytes();
}

export function isSqliteFileHeader(bytes: Uint8Array): boolean {
  const magic = textEncoder.encode("SQLite format 3\0");
  if (bytes.byteLength < magic.byteLength) return false;
  for (let i = 0; i < magic.byteLength; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

export function sha256Bytes(bytes: Uint8Array): Sha256Hex {
  return sha256FromDigest(Bun.CryptoHasher.hash("sha256", bytes, "hex"));
}

export function sha256CanonicalJson(value: unknown): Sha256Hex {
  const bytes = textEncoder.encode(canonicalJsonString(value));
  return sha256Bytes(bytes);
}

type JsonPackAlgo = "gzip" | "zstd";

export function packJson(
  value: unknown,
  algo: JsonPackAlgo = "gzip",
): Uint8Array {
  const raw = textEncoder.encode(JSON.stringify(value));
  return algo === "zstd" ? Bun.zstdCompressSync(raw) : Bun.gzipSync(raw);
}

export function unpackJson(
  bytes: Uint8Array,
  algo: JsonPackAlgo = "gzip",
): unknown {
  const buf = bytes as Uint8Array<ArrayBuffer>;
  const raw: Uint8Array =
    algo === "zstd" ? Bun.zstdDecompressSync(buf) : Bun.gunzipSync(buf);
  return JSON.parse(textDecoder.decode(raw));
}

export function encodeManifest(report: SqliteSchemaReport): Uint8Array {
  let size = 1 + 2;
  for (const t of report.summary) {
    size += 2 + textEncoder.encode(t.table).byteLength + 2;
    for (const c of report.columns.filter((col) => col.table === t.table)) {
      size += 2 + textEncoder.encode(c.column).byteLength + 1 + 1;
    }
  }

  const buf = new ArrayBuffer(size);
  const dv = new DataView(buf);
  let o = 0;
  dv.setUint8(o++, MANIFEST_VERSION);
  dv.setUint16(o, report.summary.length, true);
  o += 2;

  for (const t of report.summary) {
    const name = textEncoder.encode(t.table);
    dv.setUint16(o, name.byteLength, true);
    o += 2;
    new Uint8Array(buf, o, name.byteLength).set(name);
    o += name.byteLength;

    const cols = report.columns.filter((c) => c.table === t.table);
    dv.setUint16(o, cols.length, true);
    o += 2;

    for (const c of cols) {
      const col = textEncoder.encode(c.column);
      dv.setUint16(o, col.byteLength, true);
      o += 2;
      new Uint8Array(buf, o, col.byteLength).set(col);
      o += col.byteLength;
      const kindCode = KIND_CODES[c.kind];
      if (kindCode === undefined) {
        throw new Error(`encodeManifest: unknown kind ${c.kind}`);
      }
      dv.setUint8(o++, kindCode);
      dv.setUint8(o++, c.nullable === "YES" ? 1 : 0);
    }
  }

  return new Uint8Array(buf, 0, o);
}

type DecodedManifestColumn = {
  column: string;
  kind: SqliteStorageKind;
  nullable: boolean;
};

export type DecodedManifestTable = {
  table: string;
  columns: DecodedManifestColumn[];
};

export function decodeManifest(bytes: Uint8Array): DecodedManifestTable[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 0;
  const version = dv.getUint8(o++);
  if (version > SUPPORTED_MANIFEST_VERSION) {
    throw new Error(
      `manifest format v${version} unsupported; upgrade decoder (supported v${SUPPORTED_MANIFEST_VERSION})`,
    );
  }
  if (version < MANIFEST_VERSION) {
    throw new Error(`manifest format v${version} is obsolete`);
  }
  const tableCount = dv.getUint16(o, true);
  o += 2;
  const tables: DecodedManifestTable[] = [];

  for (let ti = 0; ti < tableCount; ti++) {
    const nameLen = dv.getUint16(o, true);
    o += 2;
    const nameBytes = new Uint8Array(
      bytes.buffer,
      bytes.byteOffset + o,
      nameLen,
    );
    o += nameLen;
    const table = textDecoder.decode(nameBytes);

    const colCount = dv.getUint16(o, true);
    o += 2;
    const columns: DecodedManifestColumn[] = [];
    for (let ci = 0; ci < colCount; ci++) {
      const colLen = dv.getUint16(o, true);
      o += 2;
      const colBytes = new Uint8Array(
        bytes.buffer,
        bytes.byteOffset + o,
        colLen,
      );
      o += colLen;
      const column = textDecoder.decode(colBytes);
      const kindCode = dv.getUint8(o++);
      const nullable = dv.getUint8(o++) === 1;
      const kind = CODE_TO_KIND[kindCode];
      if (kind === undefined) {
        throw new Error(
          `manifest v${version}: unknown kind code ${kindCode} on ${table}.${column}`,
        );
      }
      columns.push({
        column,
        kind,
        nullable,
      });
    }
    tables.push({ table, columns });
  }
  return tables;
}

/** Expected decode shape for a report (round-trip gate). */
function decodedManifestFromReport(
  report: SqliteSchemaReport,
): DecodedManifestTable[] {
  return report.summary.map((t) => ({
    table: t.table,
    columns: report.columns
      .filter((c) => c.table === t.table)
      .map((c) => ({
        column: c.column,
        kind: c.kind,
        nullable: c.nullable === "YES",
      })),
  }));
}

export function assertManifestRoundTrip(
  bytes: Uint8Array,
  report: SqliteSchemaReport,
): void {
  const decoded = decodeManifest(bytes);
  const expected = decodedManifestFromReport(report);
  if (!Bun.deepEquals(decoded, expected, true)) {
    throw new Error("manifest round-trip mismatch");
  }
}

export function mergeManifests(chunks: Uint8Array[]): Uint8Array {
  const merged = Bun.concatArrayBuffers(chunks);
  return new Uint8Array(merged);
}

type SchemaReportJsonWithBinary = ReturnType<SqliteSchemaReport["toJSON"]> & {
  manifestBase64: string;
  manifestHex: string;
  manifestByteLength: number;
};

export function reportToJsonWithBinary(
  report: SqliteSchemaReport,
): SchemaReportJsonWithBinary {
  const manifest = encodeManifest(report);
  return {
    ...report.toJSON(),
    manifestBase64: manifest.toBase64(),
    manifestHex: manifest.toHex(),
    manifestByteLength: manifest.byteLength,
  };
}
