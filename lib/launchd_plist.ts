/**
 * @file lib/launchd_plist.ts
 * @description launchd property-list XML → plain values, parsed with `Bun.XML.parse`.
 *
 * A plist `<dict>` is an ordered run of `<key>` / value siblings, which compact mode folds into
 * per-tag arrays and so loses the pairing; this reads the non-compact tree instead, where
 * children keep document order. Malformed XML or a document that is not a `<plist>` throws
 * {@link PlistXmlParseError} rather than reading as an empty dict.
 */

export type PlistValue =
  | string
  | number
  | boolean
  | Date
  | Uint8Array
  | readonly PlistValue[]
  | { readonly [key: string]: PlistValue };

export type PlistDict = { readonly [key: string]: PlistValue };

/** Malformed plist XML, or a well-formed document whose shape is not a property list. */
export class PlistXmlParseError extends Error {
  override readonly name = "PlistXmlParseError";
  readonly code = "ERR_PLIST_XML_MALFORMED" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(`ERR_PLIST_XML_MALFORMED: ${message}`, options);
  }
}

interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly (XmlElement | string)[];
}

function isElement(node: unknown): node is XmlElement {
  return (
    node !== null &&
    typeof node === "object" &&
    typeof (node as { name?: unknown }).name === "string" &&
    Array.isArray((node as { children?: unknown }).children)
  );
}

function elementsOf(node: XmlElement): XmlElement[] {
  return node.children.filter(isElement);
}

function textOf(node: XmlElement): string {
  return node.children.filter((c) => typeof c === "string").join("");
}

function decodeValue(node: XmlElement): PlistValue {
  switch (node.name) {
    case "string":
      return textOf(node);
    case "integer":
    case "real": {
      const raw = textOf(node).trim();
      const value = Number(raw);
      if (raw === "" || !Number.isFinite(value)) {
        throw new PlistXmlParseError(
          `<${node.name}> is not a number: "${raw}"`,
        );
      }
      if (node.name === "integer" && !Number.isInteger(value)) {
        throw new PlistXmlParseError(`<integer> is not an integer: "${raw}"`);
      }
      return value;
    }
    case "true":
      return true;
    case "false":
      return false;
    case "date": {
      const raw = textOf(node).trim();
      const date = new Date(raw);
      if (Number.isNaN(date.getTime())) {
        throw new PlistXmlParseError(`<date> is not ISO-8601: "${raw}"`);
      }
      return date;
    }
    case "data":
      return Uint8Array.fromBase64(textOf(node).replace(/\s+/g, ""));
    case "array":
      return elementsOf(node).map(decodeValue);
    case "dict":
      return decodeDict(node);
    default:
      throw new PlistXmlParseError(
        `unknown plist value element <${node.name}>`,
      );
  }
}

function decodeDict(node: XmlElement): PlistDict {
  const out: Record<string, PlistValue> = {};
  const entries = elementsOf(node);
  for (let i = 0; i < entries.length; i += 2) {
    const key = entries[i]!;
    const value = entries[i + 1];
    if (key.name !== "key") {
      throw new PlistXmlParseError(
        `<dict> expected <key> at entry ${i / 2}, found <${key.name}>`,
      );
    }
    if (value === undefined) {
      throw new PlistXmlParseError(`<key>${textOf(key)}</key> has no value`);
    }
    out[textOf(key)] = decodeValue(value);
  }
  return out;
}

/** Parse a property list whose top-level value is a `<dict>` (every launchd agent is one). */
export function parseLaunchdPlist(xml: string | Uint8Array): PlistDict {
  let doc: unknown;
  try {
    doc = Bun.XML.parse(xml, { compact: false });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new PlistXmlParseError(message, { cause: err });
  }
  if (!isElement(doc) || doc.name !== "plist") {
    throw new PlistXmlParseError(
      `expected a <plist> root element, found ${isElement(doc) ? `<${doc.name}>` : "none"}`,
    );
  }
  const [top, ...rest] = elementsOf(doc);
  if (top === undefined || top.name !== "dict" || rest.length > 0) {
    throw new PlistXmlParseError(
      "expected exactly one top-level <dict> inside <plist>",
    );
  }
  return decodeDict(top);
}
