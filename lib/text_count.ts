/**
 * @file lib/text_count.ts
 * @description Non-allocating counts for literal separators. `countLines` preserves
 * `String#split("\n").length` semantics, including the trailing-empty-segment case.
 */

/** Non-overlapping occurrences of a non-empty `needle`. */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

/** Line count equivalent to `text.split("\n").length`. */
export function countLines(text: string): number {
  return countOccurrences(text, "\n") + 1;
}
