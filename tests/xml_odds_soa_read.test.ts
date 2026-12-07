/**
 * @file tests/xml_odds_soa_read.test.ts
 * @description Encoding-fidelity & own-attribute contract tests for `readXmlOddsSoaFromR2`
 * feeding raw `Uint8Array` bytes into `Bun.XML.parse(bytes)` (compact mode).
 */

import { describe, expect, test } from "bun:test";
import { readXmlOddsSoaFromR2 } from "../src/lib/xml_odds_soa_read.ts";

describe("readXmlOddsSoaFromR2 byte-fed Bun.XML.parse encoding fidelity", () => {
  test("preserves ISO-8859-1 0xE9 ('Café') via XML declaration instead of UTF-8 U+FFFD corruption", async () => {
    const chunkKey = `chunks/${"c".repeat(64)}.bin`;
    const watermark = "wm-Caf\u00e9-9";
    const manifestJson = JSON.stringify({
      domain: "[Ops & Governance]",
      sink_id: "xml-ingest",
      r2_bucket: "sportsdesk-ops-reports",
      generation_u32: 12,
      merkle_root_sha256: "c".repeat(64),
      watermark_cursor: watermark,
      data_window_max_epoch_ms: 1700000000000,
      r2_published_at_epoch_ms: 1700000000456,
      chunk_key: chunkKey,
      row_count: 1,
      line_unknown_count: 0,
      circuit_state: "CLOSED",
    });

    // Raw ISO-8859-1 bytes: 0xC3 is absent; 'é' is single byte 0xE9.
    const latin1ChunkBytes = new Uint8Array(
      Buffer.from(
        [
          '<?xml version="1.0" encoding="ISO-8859-1"?>',
          '<sportsdeskXmlFeed watermarkCursor="wm-Caf\xe9-9" rowCount="1" lineUnknownCount="0">',
          '<event id="77" subSportCode6="2" wagerTypeCode3="1" periodCode4="3" marketKindCode2="1" lineHundredths="-110"/>',
          "</sportsdeskXmlFeed>",
        ].join(""),
        "latin1",
      ),
    );

    // Pre-decoding with UTF-8 TextDecoder corrupts 0xE9 into U+FFFD ("wm-Caf-9").
    expect(new TextDecoder().decode(latin1ChunkBytes)).toContain("\uFFFD");

    const outcome = await readXmlOddsSoaFromR2({
      publicBase: "https://r2.example",
      fetchImpl: async (url) =>
        url.endsWith("/manifests/xml-ingest/latest")
          ? new Response(manifestJson, { status: 200 })
          : new Response(latin1ChunkBytes, {
              status: 200,
              headers: { "content-type": "application/xml" },
            }),
    });

    expect(outcome.available).toBe(true);
    if (outcome.available) {
      expect(outcome.payload.watermarkCursor).toBe("wm-Café-9");
      expect(outcome.payload.watermarkCursor).not.toContain("\uFFFD");
      expect(outcome.payload.rowCount).toBe(1);
      expect(outcome.payload.eventId32).toEqual([77]);
      expect(outcome.payload.lineHundredths).toEqual([-110]);
    }
  });

  test("decodes UTF-16LE BOM XML chunks losslessly from raw R2 bytes", async () => {
    const chunkKey = `chunks/${"d".repeat(64)}.bin`;
    const watermark = "wm-utf16-Café";
    const manifestJson = JSON.stringify({
      sink_id: "xml-ingest",
      watermark_cursor: watermark,
      r2_published_at_epoch_ms: 1700000000789,
      chunk_key: chunkKey,
      row_count: 1,
      line_unknown_count: 0,
    });

    const xmlText =
      `<?xml version="1.0" encoding="UTF-16"?>` +
      `<sportsdeskXmlFeed watermarkCursor="${watermark}" rowCount="1" lineUnknownCount="0">` +
      `<event id="88" subSportCode6="4" wagerTypeCode3="0" periodCode4="0" marketKindCode2="2" lineHundredths="250"/>` +
      `</sportsdeskXmlFeed>`;
    const bodyU16 = Buffer.from(xmlText, "utf16le");
    const utf16WithBom = new Uint8Array(2 + bodyU16.byteLength);
    utf16WithBom[0] = 0xff;
    utf16WithBom[1] = 0xfe;
    utf16WithBom.set(bodyU16, 2);

    const outcome = await readXmlOddsSoaFromR2({
      publicBase: "https://r2.example",
      fetchImpl: async (url) =>
        url.endsWith("/manifests/xml-ingest/latest")
          ? new Response(manifestJson, { status: 200 })
          : new Response(utf16WithBom, { status: 200 }),
    });

    expect(outcome.available).toBe(true);
    if (outcome.available) {
      expect(outcome.payload.watermarkCursor).toBe("wm-utf16-Café");
      expect(outcome.payload.eventId32).toEqual([88]);
      expect(outcome.payload.lineHundredths).toEqual([250]);
    }
  });
});
