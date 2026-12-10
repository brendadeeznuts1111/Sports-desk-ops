import { describe, expect, test } from "bun:test";
import {
  errorMessage,
  escapeMarkdownTableCell,
  escapeRegExp,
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
