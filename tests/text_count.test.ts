import { describe, expect, test } from "bun:test";
import { countLines, countOccurrences } from "../lib/text_count.ts";

describe("text_count", () => {
  test("countLines preserves split('\\n').length semantics", () => {
    expect(countLines("")).toBe(1);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\n")).toBe(2);
    expect(countLines("\n")).toBe(2);
    expect(countLines("a\nb\nc")).toBe(3);
  });

  test("countOccurrences counts non-overlapping separators", () => {
    expect(countOccurrences("", ":")).toBe(0);
    expect(countOccurrences("a:b:c", ":")).toBe(2);
    expect(countOccurrences("aaaa", "aa")).toBe(2);
    expect(countOccurrences("abc", "")).toBe(0);
  });
});
