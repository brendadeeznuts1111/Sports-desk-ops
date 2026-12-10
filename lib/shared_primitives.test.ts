import { describe, expect, test } from "bun:test";
import {
  errorMessage,
  escapeCsvCell,
  escapeMarkdownTableCell,
  escapeRegExp,
  escapeXmlText,
  isTimeoutOrAbortError,
  scalarTextOrNull,
  trimmedText,
  trimmedTextOrNull,
} from "./shared_primitives.ts";

describe("errorMessage", () => {
  test("uses the message of an Error, including subclasses", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage(new TypeError("bad type"))).toBe("bad type");
    expect(errorMessage(new Error(""))).toBe("");
  });

  test("stringifies anything that is not an Error", () => {
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(42)).toBe("42");
    expect(errorMessage(null)).toBe("null");
    expect(errorMessage(undefined)).toBe("undefined");
    expect(errorMessage({ message: "not an Error" })).toBe("[object Object]");
  });
});

describe("escapeRegExp", () => {
  test("escapes every metacharacter", () => {
    expect(escapeRegExp(".*+?^${}()|[]\\")).toBe(
      "\\.\\*\\+\\?\\^\\$\\{\\}\\(\\)\\|\\[\\]\\\\",
    );
  });

  test("leaves ordinary text and '-' or '/' alone", () => {
    expect(escapeRegExp("lib/a-b_c")).toBe("lib/a-b_c");
  });

  test("the escaped string matches itself literally", () => {
    const literal = "price (+1.5) [alt]?";
    expect(new RegExp(`^${escapeRegExp(literal)}$`).test(literal)).toBe(true);
    expect(new RegExp(escapeRegExp("a.c")).test("abc")).toBe(false);
  });
});

describe("escapeMarkdownTableCell", () => {
  test("escapes every pipe and joins CRLF and LF lines with one space", () => {
    expect(escapeMarkdownTableCell("a|b|c")).toBe("a\\|b\\|c");
    expect(escapeMarkdownTableCell("one\r\ntwo\nthree")).toBe("one two three");
  });

  test("leaves a lone carriage return and plain text alone", () => {
    expect(escapeMarkdownTableCell("a\rb")).toBe("a\rb");
    expect(escapeMarkdownTableCell("plain `code`")).toBe("plain `code`");
  });
});

describe("escapeCsvCell", () => {
  test("leaves a plain cell unquoted", () => {
    expect(escapeCsvCell("plain text")).toBe("plain text");
    expect(escapeCsvCell("")).toBe("");
  });

  test("quotes a cell holding a comma, quote, LF or CR, doubling inner quotes", () => {
    expect(escapeCsvCell("a,b")).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(escapeCsvCell("cr\rhere")).toBe('"cr\rhere"');
  });
});

describe("escapeXmlText", () => {
  test("leaves text without markup characters unchanged", () => {
    expect(escapeXmlText("plain text")).toBe("plain text");
    expect(escapeXmlText("")).toBe("");
  });

  test("escapes all five XML entities, ampersand first", () => {
    expect(escapeXmlText(`A & B <c> "d" 'e'`)).toBe(
      "A &amp; B &lt;c&gt; &quot;d&quot; &apos;e&apos;",
    );
    expect(escapeXmlText("&lt;")).toBe("&amp;lt;");
  });

  test("writes an apostrophe as &apos;, not a numeric reference", () => {
    expect(escapeXmlText("'")).toBe("&apos;");
    expect(escapeXmlText("'")).not.toContain("&#");
  });
});

describe("trimmedTextOrNull", () => {
  test("trims a non-blank string", () => {
    expect(trimmedTextOrNull("  abc ")).toBe("abc");
    expect(trimmedTextOrNull("x")).toBe("x");
  });

  test("returns null for blank strings and non-strings", () => {
    for (const value of [
      "",
      "   ",
      "\n\t",
      0,
      12,
      null,
      undefined,
      {},
      ["a"],
    ]) {
      expect(trimmedTextOrNull(value)).toBeNull();
    }
  });
});

describe("trimmedText", () => {
  test("trims strings and maps everything else to an empty string", () => {
    expect(trimmedText("  abc ")).toBe("abc");
    expect(trimmedText("   ")).toBe("");
    for (const value of [0, 12, null, undefined, {}, ["a"]]) {
      expect(trimmedText(value)).toBe("");
    }
  });
});

describe("scalarTextOrNull", () => {
  test("trims non-blank strings and stringifies finite numbers", () => {
    expect(scalarTextOrNull("  T-1 ")).toBe("T-1");
    expect(scalarTextOrNull(42)).toBe("42");
    expect(scalarTextOrNull(-0.5)).toBe("-0.5");
    expect(scalarTextOrNull(0)).toBe("0");
  });

  test("returns null for blank strings, non-finite numbers and other types", () => {
    for (const value of [
      "",
      "  ",
      Number.NaN,
      Infinity,
      null,
      undefined,
      true,
      {},
    ]) {
      expect(scalarTextOrNull(value)).toBeNull();
    }
  });
});

describe("isTimeoutOrAbortError", () => {
  test("matches TimeoutError and AbortError by name", () => {
    expect(isTimeoutOrAbortError(new DOMException("t", "TimeoutError"))).toBe(
      true,
    );
    expect(isTimeoutOrAbortError(new DOMException("a", "AbortError"))).toBe(
      true,
    );
    const named = new Error("x");
    named.name = "AbortError";
    expect(isTimeoutOrAbortError(named)).toBe(true);
  });

  test("rejects other errors and non-errors", () => {
    expect(isTimeoutOrAbortError(new TypeError("fetch failed"))).toBe(false);
    expect(isTimeoutOrAbortError({ name: "TimeoutError" })).toBe(false);
    expect(isTimeoutOrAbortError("TimeoutError")).toBe(false);
    expect(isTimeoutOrAbortError(null)).toBe(false);
  });
});
