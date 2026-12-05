import { describe, expect, test } from "bun:test";
import fc from "fast-check";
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

function referenceLines(text: string): number {
  let count = 1;
  for (
    let at = text.indexOf("\n");
    at !== -1;
    at = text.indexOf("\n", at + 1)
  ) {
    count += 1;
  }
  return count;
}

function referenceOccurrences(text: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  for (
    let at = text.indexOf(needle);
    at !== -1;
    at = text.indexOf(needle, at + needle.length)
  ) {
    count += 1;
  }
  return count;
}

test("countLines agrees with a manual newline loop", () => {
  fc.assert(
    fc.property(
      fc.string(),
      (text) => countLines(text) === referenceLines(text),
    ),
    { numRuns: 200, seed: 0xc0de },
  );
});

test("countOccurrences agrees with a manual non-overlapping loop", () => {
  fc.assert(
    fc.property(
      fc.string(),
      fc.constantFrom("\n", ",", ":", "aa", "é"),
      (text, needle) =>
        countOccurrences(text, needle) === referenceOccurrences(text, needle),
    ),
    { numRuns: 200, seed: 0xc0df },
  );
});
