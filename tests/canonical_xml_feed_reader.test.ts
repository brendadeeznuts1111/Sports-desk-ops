import { describe, expect, test } from "bun:test";
import { readXmlOddsSoaFromR2 } from "../services/sportsdesk_webview_server.ts";
import { serializeSoAToCanonicalXml } from "../packages/sportsdesk-ops/src/bin/xml-ingest.ts";
import { CanonicalXmlFeedReader } from "../src/lib/canonical_xml_feed_reader.ts";
import { packSubSportComboKey15 } from "../src/lib/portal_taxonomy_normalizer.ts";
import {
  createXmlOddsFeedColumnStore,
  isXmlOddsLineUnknown,
} from "../src/lib/xml_feed_spine_hydrator.ts";

const PUBLIC_BASE = "https://r2.test";

function chunkResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { etag: '"chunk"' },
  });
}

function fetchArchive(xml: string, manifest: Record<string, unknown>) {
  const chunkKey = String(manifest["chunk_key"]);
  return async (url: string): Promise<Response> => {
    if (url === `${PUBLIC_BASE}/manifests/xml-ingest/latest`) {
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { etag: '"manifest"' },
      });
    }
    if (url === `${PUBLIC_BASE}/${chunkKey}`) return chunkResponse(xml);
    return new Response("missing", { status: 404 });
  };
}

describe("canonical xml feed reader", () => {
  test("matches parseXmlOddsSoaChunk on a serialized known, unknown, and missing-id frame", async () => {
    const source = createXmlOddsFeedColumnStore(3);
    source.count = 3;
    source.eventId32Col[0] = 42;
    source.eventId32Col[1] = 0;
    source.eventId32Col[2] = 43;
    source.packedComboKey15Col[0] = packSubSportComboKey15(1, 2, 3, 1);
    source.packedComboKey15Col[1] = packSubSportComboKey15(4, 0, 0, 2);
    source.packedComboKey15Col[2] = packSubSportComboKey15(3, 1, 1, 0);
    source.lineHundredthsI32Col[0] = 350;
    source.lineHundredthsI32Col[1] = 0;
    source.lineHundredthsI32Col[2] = 0;
    source.malformedLineCount = 1;
    const flags = source.lineUnknownFlags!;
    flags[0] = 1 << 2;
    const xmlBytes = serializeSoAToCanonicalXml(
      source,
      "wm-parity",
      1_700_000_000_000,
    );
    const xml = new TextDecoder().decode(xmlBytes);
    const manifest = {
      chunk_key: "chunks/parity.bin",
      r2_published_at_epoch_ms: 1_700_000_000_000,
      data_window_max_epoch_ms: 1_700_000_000_000,
      row_count: 3,
      line_unknown_count: 1,
      watermark_cursor: "wm-parity",
    };
    const outcome = await readXmlOddsSoaFromR2({
      publicBase: PUBLIC_BASE,
      fetchImpl: fetchArchive(xml, manifest),
    });
    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    const store = createXmlOddsFeedColumnStore(3);
    const frame = CanonicalXmlFeedReader.readInto(xmlBytes, store);
    expect(frame.rowCount).toBe(outcome.payload.rowCount);
    expect(frame.lineUnknownCount).toBe(outcome.payload.lineUnknownCount);
    expect(frame.watermarkCursor).toBe(outcome.payload.watermarkCursor);
    expect(frame.dataWindowMaxEpochMs).toBe(1_700_000_000_000);
    expect([...store.eventId32Col.subarray(0, store.count)]).toEqual([
      ...outcome.payload.eventId32,
    ]);
    expect([...store.packedComboKey15Col.subarray(0, store.count)]).toEqual([
      ...outcome.payload.comboKey15,
    ]);
    expect([...store.lineHundredthsI32Col.subarray(0, store.count)]).toEqual([
      ...outcome.payload.lineHundredths,
    ]);
    expect(store.count).toBe(3);
    expect(isXmlOddsLineUnknown(store, 2)).toBe(true);
    expect(isXmlOddsLineUnknown(store, 0)).toBe(false);
    const words = [];
    for (let index = 0; index < store.lineUnknownFlags!.length; index += 1) {
      words.push(store.lineUnknownFlags![index]!);
    }
    expect(words).toEqual([...outcome.payload.lineUnknownFlags]);
  });

  test("rejects a row-count mismatch with the webview parser's reason", async () => {
    const xml =
      '<sportsdeskXmlFeed watermarkCursor="wm" rowCount="2"><event id="1" subSportCode6="1" wagerTypeCode3="0" periodCode4="0" marketKindCode2="0" lineHundredths="10"/></sportsdeskXmlFeed>';
    const manifest = {
      chunk_key: "chunks/bad.bin",
      r2_published_at_epoch_ms: 1_700_000_000_000,
      row_count: 2,
      watermark_cursor: "wm",
    };
    const outcome = await readXmlOddsSoaFromR2({
      publicBase: PUBLIC_BASE,
      fetchImpl: fetchArchive(xml, manifest),
    });
    expect(outcome.available).toBe(false);
    if (outcome.available) return;
    const store = createXmlOddsFeedColumnStore(2);
    expect(() => CanonicalXmlFeedReader.readInto(xml, store)).toThrow(
      outcome.reason,
    );
    expect(store.count).toBe(0);
  });

  test("refuses a store that cannot hold the frame", () => {
    const xml =
      '<sportsdeskXmlFeed watermarkCursor="wm" rowCount="1" lineUnknownCount="0"><event id="1" subSportCode6="1" wagerTypeCode3="0" periodCode4="0" marketKindCode2="0" lineHundredths="10"/></sportsdeskXmlFeed>';
    const store = createXmlOddsFeedColumnStore(0);
    expect(() => CanonicalXmlFeedReader.readInto(xml, store)).toThrow(
      "ERR_DOD_CSR_CONSERVATION_BREACH",
    );
    expect(store.count).toBe(0);
  });
});
