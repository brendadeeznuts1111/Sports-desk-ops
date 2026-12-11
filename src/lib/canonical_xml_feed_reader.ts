/**
 * @file src/lib/canonical_xml_feed_reader.ts
 * @description The single reader for an archived `sportsdeskXmlFeed` chunk.
 *
 * It writes one generation into an `XmlOddsFeedColumnStore`. The parse rules
 * temporarily mirror `parseXmlOddsSoaChunk` in `services/sportsdesk_webview_server.ts`
 * (that copy stays untouched). A parity test pins the two until the webview
 * reader is deleted. A malformed attribute is a reason, not a zeroed row.
 */

import { packSubSportComboKey15 } from "./portal_taxonomy_normalizer.ts";
import {
  createXmlOddsLineUnknownFlags,
  type XmlOddsFeedColumnStore,
} from "./xml_feed_spine_hydrator.ts";

export interface CanonicalXmlFeedFrame {
  readonly rowCount: number;
  readonly lineUnknownCount: number;
  readonly watermarkCursor: string;
  /** Null when the chunk root omits `@dataWindowMaxEpochMs` (older archives). */
  readonly dataWindowMaxEpochMs: number | null;
}

export class CanonicalXmlFeedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "CanonicalXmlFeedError";
    this.reason = reason;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An attribute read as an integer: canonical attributes are decimal strings. */
function xmlInteger(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Parse `xml` and write every event row into `store`, which must be empty and
 * large enough for `@rowCount`. Throws `CanonicalXmlFeedError` with the same
 * reason text as the webview parser, or `ERR_DOD_CSR_CONSERVATION_BREACH` when
 * the store cannot hold the frame. A rejected frame leaves `store` unchanged.
 */
export class CanonicalXmlFeedReader {
  static readInto(
    xml: string | Uint8Array,
    store: XmlOddsFeedColumnStore,
  ): CanonicalXmlFeedFrame {
    const xmlText =
      typeof xml === "string" ? xml : new TextDecoder().decode(xml);
    const frame = CanonicalXmlFeedReader.parse(xmlText);
    if (store.count !== 0) {
      throw new Error(
        "ERR_DOD_CSR_CONSERVATION_BREACH: column store is not empty",
      );
    }
    if (frame.rowCount > store.capacity) {
      throw new Error("ERR_DOD_CSR_CONSERVATION_BREACH");
    }
    const flags = store.lineUnknownFlags;
    const neededWords = Math.ceil(frame.rowCount / 32);
    if (flags === undefined || flags.length < neededWords) {
      throw new Error(
        "ERR_DOD_CSR_CONSERVATION_BREACH: lineUnknownFlags too small",
      );
    }
    flags.fill(0);
    for (let index = 0; index < frame.rowCount; index += 1) {
      store.eventId32Col[index] = frame.eventId32[index]!;
      store.packedComboKey15Col[index] = frame.comboKey15[index]!;
      store.lineHundredthsI32Col[index] = frame.lineHundredths[index]!;
      const word = frame.lineUnknownFlags[index >>> 5] ?? 0;
      if ((word & (1 << (index & 31))) !== 0) {
        flags[index >>> 5] = (flags[index >>> 5] ?? 0) | (1 << (index & 31));
      }
    }
    store.count = frame.rowCount;
    store.malformedLineCount = frame.lineUnknownCount;
    return {
      rowCount: frame.rowCount,
      lineUnknownCount: frame.lineUnknownCount,
      watermarkCursor: frame.watermarkCursor,
      dataWindowMaxEpochMs: frame.dataWindowMaxEpochMs,
    };
  }

  private static parse(xmlText: string): {
    readonly rowCount: number;
    readonly lineUnknownCount: number;
    readonly watermarkCursor: string;
    readonly dataWindowMaxEpochMs: number | null;
    readonly eventId32: number[];
    readonly comboKey15: number[];
    readonly lineHundredths: number[];
    readonly lineUnknownFlags: Uint32Array;
  } {
    let document: unknown;
    try {
      document = Bun.XML.parse(xmlText);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new CanonicalXmlFeedError(`R2 chunk is not valid XML: ${message}`);
    }
    const root = isRecord(document) ? document["sportsdeskXmlFeed"] : undefined;
    if (!isRecord(root)) {
      throw new CanonicalXmlFeedError(
        "R2 chunk has no <sportsdeskXmlFeed> root element",
      );
    }
    const watermarkRaw = root["@watermarkCursor"];
    const watermarkCursor =
      typeof watermarkRaw === "string" ? watermarkRaw.trim() : "";
    if (watermarkCursor === "") {
      throw new CanonicalXmlFeedError("R2 chunk root has no @watermarkCursor");
    }
    const rowCount = xmlInteger(root["@rowCount"]);
    if (rowCount === null || rowCount < 0) {
      throw new CanonicalXmlFeedError(
        "R2 chunk root has no non-negative integer @rowCount",
      );
    }
    const dataWindowRaw = root["@dataWindowMaxEpochMs"];
    let dataWindowMaxEpochMs: number | null = null;
    if (dataWindowRaw !== undefined) {
      const parsed = xmlInteger(dataWindowRaw);
      if (parsed === null || parsed <= 0) {
        throw new CanonicalXmlFeedError(
          "R2 chunk root @dataWindowMaxEpochMs is not a positive integer",
        );
      }
      dataWindowMaxEpochMs = parsed;
    }
    const rootLineUnknownRaw = root["@lineUnknownCount"];
    const rootLineUnknownCount =
      rootLineUnknownRaw === undefined ? null : xmlInteger(rootLineUnknownRaw);
    if (
      rootLineUnknownRaw !== undefined &&
      (rootLineUnknownCount === null || rootLineUnknownCount < 0)
    ) {
      throw new CanonicalXmlFeedError(
        "R2 chunk root @lineUnknownCount is not a non-negative integer",
      );
    }
    const rawEvents = root["event"];
    const events: unknown[] = Array.isArray(rawEvents)
      ? rawEvents
      : rawEvents === undefined
        ? []
        : [rawEvents];
    if (rowCount !== events.length) {
      throw new CanonicalXmlFeedError(
        `R2 chunk @rowCount ${rowCount} does not match ${events.length} <event> rows`,
      );
    }

    const eventId32: number[] = [];
    const comboKey15: number[] = [];
    const lineHundredths: number[] = [];
    const lineUnknownFlags = createXmlOddsLineUnknownFlags(events.length);
    let lineUnknownCount = 0;
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      if (!isRecord(event)) {
        throw new CanonicalXmlFeedError(
          `R2 chunk event ${index} is not an element`,
        );
      }
      const eventId = xmlInteger(event["@id"]);
      if (eventId === null || eventId < 0 || eventId > 0xffff_ffff) {
        throw new CanonicalXmlFeedError(
          `R2 chunk event ${index} @id is not a uint32`,
        );
      }
      const subSport6 = xmlInteger(event["@subSportCode6"]);
      const wagerType3 = xmlInteger(event["@wagerTypeCode3"]);
      const period4 = xmlInteger(event["@periodCode4"]);
      const marketKind2 = xmlInteger(event["@marketKindCode2"]);
      if (
        subSport6 === null ||
        wagerType3 === null ||
        period4 === null ||
        marketKind2 === null
      ) {
        throw new CanonicalXmlFeedError(
          `R2 chunk event ${index} has a malformed taxonomy code`,
        );
      }
      let packed: number;
      try {
        packed = packSubSportComboKey15(
          subSport6,
          wagerType3,
          period4,
          marketKind2,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new CanonicalXmlFeedError(
          `R2 chunk event ${index} taxonomy code out of range: ${message}`,
        );
      }
      const lineUnknownRaw = event["@lineUnknown"];
      const lineKnown = lineUnknownRaw === undefined;
      let line = 0;
      if (lineKnown) {
        const parsedLine = xmlInteger(event["@lineHundredths"]);
        if (parsedLine === null) {
          throw new CanonicalXmlFeedError(
            `R2 chunk event ${index} @lineHundredths is not an integer`,
          );
        }
        line = parsedLine;
      } else {
        if (lineUnknownRaw !== "1" && lineUnknownRaw !== 1) {
          throw new CanonicalXmlFeedError(
            `R2 chunk event ${index} @lineUnknown is not "1"`,
          );
        }
        if (event["@lineHundredths"] !== undefined) {
          throw new CanonicalXmlFeedError(
            `R2 chunk event ${index} has both @lineUnknown and @lineHundredths`,
          );
        }
        lineUnknownCount += 1;
        const wordIndex = index >>> 5;
        lineUnknownFlags[wordIndex] =
          (lineUnknownFlags[wordIndex] ?? 0) | (1 << (index & 31));
      }
      eventId32.push(eventId);
      comboKey15.push(packed);
      lineHundredths.push(line);
    }
    if (
      rootLineUnknownCount !== null &&
      rootLineUnknownCount !== lineUnknownCount
    ) {
      throw new CanonicalXmlFeedError(
        `R2 chunk @lineUnknownCount ${rootLineUnknownCount} does not match ${lineUnknownCount} unknown <event> rows`,
      );
    }
    if (rootLineUnknownCount === null && lineUnknownCount > 0) {
      throw new CanonicalXmlFeedError(
        `R2 chunk has ${lineUnknownCount} @lineUnknown rows but no root @lineUnknownCount`,
      );
    }
    return {
      rowCount,
      lineUnknownCount,
      watermarkCursor,
      dataWindowMaxEpochMs,
      eventId32,
      comboKey15,
      lineHundredths,
      lineUnknownFlags,
    };
  }
}
