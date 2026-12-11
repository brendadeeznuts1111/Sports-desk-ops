/**
 * @file lib/trace_id.ts
 * @description Mint and parse the run-scoped `TraceId` (a UUIDv7) that ties an ingest run to
 * the R2 objects it archives.
 *
 * The brand, its guard and its validating constructor live in `design/domain-branded-types.ts`
 * and are re-exported here unchanged. Every value below is built through `traceId()`, so this
 * module never casts to the brand (`bun/no-cast-to-brand`).
 */

import {
  isTraceId,
  traceId,
  type TraceId,
} from "../design/domain-branded-types.ts";

export { isTraceId, traceId, type TraceId };

/** Request header carrying a caller-supplied trace id. */
export const TRACE_ID_HEADER = "x-trace-id";

/** A fresh trace id: a time-ordered UUIDv7, lower-case canonical form. */
export function mintTraceId(): TraceId {
  return traceId(Bun.randomUUIDv7());
}

/** True when `value` is a trace id whose UUID version nibble is 7. */
export function isTraceIdV7(value: unknown): value is TraceId {
  return isTraceId(value) && value.charAt(14) === "7";
}

/**
 * The trace id named by `header` (default `x-trace-id`) on `source`. `null` when the header is
 * absent or blank; a present value that is not exactly one canonical UUID throws `TypeError`, so a
 * malformed caller id fails closed instead of being replaced by a fresh one.
 */
export function traceIdFromHeader(
  source: Headers | Request | string | null | undefined,
  header: string = TRACE_ID_HEADER,
): TraceId | null {
  const raw =
    source === null || source === undefined
      ? null
      : typeof source === "string"
        ? source
        : source instanceof Request
          ? source.headers.get(header)
          : source.get(header);
  if (raw === null || raw.trim() === "") return null;
  return traceId(raw);
}
