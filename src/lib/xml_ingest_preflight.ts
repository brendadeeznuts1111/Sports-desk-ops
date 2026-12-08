/**
 * @file src/lib/xml_ingest_preflight.ts
 * @description Class A HTML-on-200 and XML entity-bomb guards before DodSpine / R2 CAS promotion.
 * No local `.json` / `.jsonl` / `.sqlite` artifacts — in-memory bytes only.
 */

const HTML_HEAD_PROBE_BYTES = 64;

/** Reject expired-session HTML login pages masquerading as XML API bodies. */
export function assertXmlIngestBytesNotHtmlOn200(rawBytes: Uint8Array): void {
  const headProbe = new TextDecoder()
    .decode(
      rawBytes.subarray(0, Math.min(rawBytes.length, HTML_HEAD_PROBE_BYTES)),
    )
    .trimStart();
  if (/^<!doctype\s+html|^<html/i.test(headProbe)) {
    throw new Error("ERR_GSLIVE_SESSION_EXPIRED");
  }
}

/**
 * Entity-shaped parse failures (Bun 1.4.4 measured):
 * `Entity expansion exceeds the amplification limit` (exponential expansion),
 * `Entity '<name>' refers to itself` (recursive entity), and undeclared-entity
 * references. Those are `SyntaxError`s.
 *
 * A pathologically deep tree is a `RangeError` (`Maximum call stack size
 * exceeded` on 1.4.5). That message also matches `call stack`, so a
 * `RangeError` is classified before this pattern.
 */
const ENTITY_BOMB_SYNTAX = /entity|amplification limit|call stack|too deeply/i;

function classifiedXmlParseError(err: unknown): Error {
  if (err instanceof RangeError) {
    return new Error(`ERR_XML_LIMIT: ${err.message}`, { cause: err });
  }
  const message = err instanceof Error ? err.message : String(err);
  if (ENTITY_BOMB_SYNTAX.test(message)) {
    return new Error(`ERR_XML_ENTITY_BOMB: ${message}`, { cause: err });
  }
  if (err instanceof SyntaxError) {
    return new Error(`ERR_XML_PARSE_FAILED: ${message}`, { cause: err });
  }
  if (err instanceof Error) return err;
  return new Error(message);
}

/**
 * Parse XML after the HTML-login guard.
 * `compact: false` keeps document order as a root `Bun.XML.Node` tree.
 * Omitting `options`, passing `{}`, or passing `{ compact: true }` returns the
 * compact `Bun.XML.Document` (`@attr`, `#text`, every value a string).
 */
export function parseXmlBytes(
  rawBytes: Uint8Array,
  options?: { readonly compact?: true },
): Bun.XML.Document;
export function parseXmlBytes(
  rawBytes: Uint8Array,
  options: { readonly compact: false },
): Bun.XML.Node;
export function parseXmlBytes(
  rawBytes: Uint8Array,
  options?: { readonly compact?: boolean },
): Bun.XML.Document | Bun.XML.Node {
  assertXmlIngestBytesNotHtmlOn200(rawBytes);
  try {
    if (options?.compact === false) {
      return Bun.XML.parse(rawBytes, { compact: false });
    }
    return Bun.XML.parse(rawBytes);
  } catch (err) {
    throw classifiedXmlParseError(err);
  }
}

/**
 * Parse XML after preflight into a compact `Bun.XML.Document`. Entity-bomb
 * failures map to `ERR_XML_ENTITY_BOMB`; other syntax failures map to
 * `ERR_XML_PARSE_FAILED`; deep-nesting `RangeError`s map to `ERR_XML_LIMIT`.
 */
export function parseXmlCompactDocument(
  rawBytes: Uint8Array,
): Bun.XML.Document {
  return parseXmlBytes(rawBytes);
}

/** Parse XML after preflight into an ordered `Bun.XML.Node` document tree. */
export function parseXmlNodeTree(rawBytes: Uint8Array): Bun.XML.Node {
  return parseXmlBytes(rawBytes, { compact: false });
}
