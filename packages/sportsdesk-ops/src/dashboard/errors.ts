/**
 * @file packages/sportsdesk-ops/src/dashboard/errors.ts
 * @description Fault codes owned by the dashboard index compiler. Kept here
 * rather than in the ops-hygiene fault registry, which is scoped to
 * `hygiene` / `dod` / `gslive`.
 */

export const ERR_INDEX_KIND_OUT_OF_RANGE = "ERR_INDEX_KIND_OUT_OF_RANGE";
export const ERR_SEARCH_INDEX_BUN_TYPES_PIN = "ERR_SEARCH_INDEX_BUN_TYPES_PIN";
export const ERR_SEARCH_INDEX_BUN_TYPES_MISMATCH =
  "ERR_SEARCH_INDEX_BUN_TYPES_MISMATCH";
export const ERR_SEARCH_INDEX_LINE_OUT_OF_RANGE =
  "ERR_SEARCH_INDEX_LINE_OUT_OF_RANGE";
export const ERR_SEARCH_INDEX_COLUMN_MISMATCH =
  "ERR_SEARCH_INDEX_COLUMN_MISMATCH";
export const ERR_SEARCH_INDEX_BLOB_URL_MISMATCH =
  "ERR_SEARCH_INDEX_BLOB_URL_MISMATCH";
