import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DodGateFailureError } from "../lib/bridge_and_channel_router.ts";
import {
  decodeXmlOddsSoaSidecar,
  encodeXmlOddsSoaSidecar,
  readXmlOddsSoaSidecarFile,
  SOA_SIDECAR_HEADER_BYTES,
  writeXmlOddsSoaSidecarFile,
} from "../src/lib/board_soa_sidecar.ts";
import {
  createXmlOddsFeedColumnStore,
  hydrateXmlOddsFeedIntoSoA,
  isXmlOddsLineUnknown,
  type XmlOddsFeedColumnStore,
} from "../src/lib/xml_feed_spine_hydrator.ts";

const dir = mkdtempSync(join(tmpdir(), "board-soa-sidecar-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function hydrated(rows: number): XmlOddsFeedColumnStore {
  const lines = ["3.5", "-110", "-1.25", "", "48", "0.5"];
  const xml = Array.from({ length: rows }, (_, i) => {
    const line = lines[i % lines.length]!;
    return line === ""
      ? `<event id="${i + 1}" wagerType="${i % 5}"/>`
      : `<event id="${i + 1}" wagerType="${i % 5}" line="${line}"/>`;
  }).join("");
  const store = createXmlOddsFeedColumnStore(rows + 7);
  hydrateXmlOddsFeedIntoSoA(
    new TextEncoder().encode(`<feed>${xml}</feed>`),
    store,
    () => 3,
  );
  return store;
}

function expectSameRows(
  a: XmlOddsFeedColumnStore,
  b: XmlOddsFeedColumnStore,
): void {
  expect(b.count).toBe(a.count);
  expect(b.malformedLineCount).toBe(a.malformedLineCount);
  expect(Array.from(b.eventId32Col.subarray(0, b.count))).toEqual(
    Array.from(a.eventId32Col.subarray(0, a.count)),
  );
  expect(Array.from(b.packedComboKey15Col.subarray(0, b.count))).toEqual(
    Array.from(a.packedComboKey15Col.subarray(0, a.count)),
  );
  expect(Array.from(b.lineHundredthsI32Col.subarray(0, b.count))).toEqual(
    Array.from(a.lineHundredthsI32Col.subarray(0, a.count)),
  );
  for (let row = 0; row < a.count; row++) {
    expect(isXmlOddsLineUnknown(b, row)).toBe(isXmlOddsLineUnknown(a, row));
  }
}

describe("SoA sidecar round trip", () => {
  for (const rows of [0, 1, 31, 32, 33, 1000]) {
    test(`${rows} rows survive encode/decode bit for bit`, () => {
      const store = hydrated(rows);
      const bytes = encodeXmlOddsSoaSidecar(store);
      const decoded = decodeXmlOddsSoaSidecar(bytes);
      expectSameRows(store, decoded);
      expect(decoded.capacity).toBe(rows);
      expect(encodeXmlOddsSoaSidecar(decoded)).toEqual(bytes);
    });
  }

  test("decodes into a reused target, clearing what it held", () => {
    const target = hydrated(40);
    const small = hydrated(3);
    const decoded = decodeXmlOddsSoaSidecar(
      encodeXmlOddsSoaSidecar(small),
      target,
    );
    expect(decoded).toBe(target);
    expectSameRows(small, target);
    expect(target.eventId32Col[3]).toBe(0);
  });

  test("decodes from an unaligned view inside a larger buffer", () => {
    const bytes = encodeXmlOddsSoaSidecar(hydrated(9));
    const padded = new Uint8Array(bytes.length + 3);
    padded.set(bytes, 1);
    expectSameRows(
      hydrated(9),
      decodeXmlOddsSoaSidecar(padded.subarray(1, 1 + bytes.length)),
    );
  });

  test("file helpers write and read the same rows", async () => {
    const store = hydrated(65);
    const path = join(dir, "board.soa.bin");
    const written = await writeXmlOddsSoaSidecarFile(path, store);
    expect(written).toBe(encodeXmlOddsSoaSidecar(store).length);
    expectSameRows(store, await readXmlOddsSoaSidecarFile(path));
  });
});

describe("SoA sidecar fails closed", () => {
  const good = encodeXmlOddsSoaSidecar(hydrated(10));
  const mutate = (
    edit: (bytes: Uint8Array, view: DataView) => void,
  ): Uint8Array => {
    const copy = good.slice();
    edit(copy, new DataView(copy.buffer));
    return copy;
  };

  test.each([
    ["truncated header", good.subarray(0, 8)],
    ["truncated payload", good.subarray(0, good.length - 1)],
    ["bad magic", mutate((_, v) => v.setUint32(0, 0, true))],
    ["bad version", mutate((_, v) => v.setUint16(4, 2, true))],
    ["bad header size", mutate((_, v) => v.setUint16(6, 16, true))],
    ["bad row count", mutate((_, v) => v.setUint32(8, 11, true))],
    [
      "flipped payload byte",
      mutate((b) => {
        b[SOA_SIDECAR_HEADER_BYTES] = (b[SOA_SIDECAR_HEADER_BYTES] ?? 0) ^ 0xff;
      }),
    ],
    ["wrong unknown count", mutate((_, v) => v.setUint32(12, 9, true))],
  ] as const)("%s", (_name, bytes) => {
    expect(() => decodeXmlOddsSoaSidecar(bytes)).toThrow(DodGateFailureError);
  });

  test("a target too small for the rows is refused", () => {
    expect(() =>
      decodeXmlOddsSoaSidecar(good, createXmlOddsFeedColumnStore(4)),
    ).toThrow(DodGateFailureError);
  });

  test("a store whose count exceeds its capacity is refused at encode", () => {
    const store = hydrated(2);
    store.count = store.capacity + 1;
    expect(() => encodeXmlOddsSoaSidecar(store)).toThrow(DodGateFailureError);
  });
});
