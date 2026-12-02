/**
 * @file lib/canonical_json.ts
 * @description Sorted-key JSON (shared by schema binary + match evaluation pins, `--define` maps,
 * `--version --json`, and `compileBuild()` reports): object keys in ASCII (UTF-16 code unit,
 * `LC_ALL=C`) order at every depth, arrays kept in their given order. The same input always gives
 * the same bytes regardless of object-insertion or filesystem order.
 */

/** ASCII / code-unit comparator (`LC_ALL=C` order); locale-independent, unlike `localeCompare`. */
export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Own enumerable keys of `record`, sorted with {@link compareAscii} (a new array). */
export function sortedKeys(record: object): string[] {
  return Object.keys(record).sort(compareAscii);
}

function sortingReplacer(_key: string, v: unknown): unknown {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
  const obj = v as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const k of sortedKeys(obj)) sorted[k] = obj[k];
  return sorted;
}

/** `JSON.stringify` with object keys sorted at every depth (`space` as in `JSON.stringify`). */
export function canonicalJsonStringify(
  value: unknown,
  space?: number | string,
): string {
  return JSON.stringify(value, sortingReplacer, space);
}

/** Sorted-key JSON string (shared by schema binary + match evaluation pins). */
export function canonicalJsonString(value: unknown): string {
  return canonicalJsonStringify(value);
}

/**
 * A JSON-shaped copy of `value` with object keys in ASCII order at every depth (what
 * {@link canonicalJsonStringify} would serialize), for callers that need the object itself.
 */
export function sortObjectKeys<T>(value: T): T {
  const json = canonicalJsonStringify(value);
  return (json === undefined ? value : JSON.parse(json)) as T;
}
