import { describe, expect, test } from "bun:test";
import {
  isTraceId,
  isTraceIdV7,
  mintTraceId,
  TRACE_ID_HEADER,
  traceId,
  traceIdFromHeader,
} from "../lib/trace_id.ts";
import {
  isTraceId as designIsTraceId,
  traceId as designTraceId,
} from "../design/domain-branded-types.ts";

const SAMPLE = "0190a6e4-3c5b-7d2e-9f10-123456789abc";

describe("trace id brand reuse", () => {
  test("lib/trace_id re-exports the design brand helpers rather than redefining them", () => {
    expect(traceId).toBe(designTraceId);
    expect(isTraceId).toBe(designIsTraceId);
  });
});

describe("mintTraceId", () => {
  test("mints distinct, canonical, version-7 ids", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const id = mintTraceId();
      expect(isTraceId(id)).toBe(true);
      expect(isTraceIdV7(id)).toBe(true);
      ids.add(id);
    }
    expect(ids.size).toBe(100);
  });

  test("isTraceIdV7 rejects other UUID versions and non-ids", () => {
    expect(isTraceIdV7("0190a6e4-3c5b-4d2e-9f10-123456789abc")).toBe(false);
    expect(isTraceIdV7("nope")).toBe(false);
    expect(isTraceIdV7(SAMPLE)).toBe(true);
  });
});

describe("traceIdFromHeader", () => {
  test("reads the x-trace-id header from Headers, Request, or a raw value", () => {
    expect(TRACE_ID_HEADER).toBe("x-trace-id");
    expect(traceIdFromHeader(new Headers({ "X-Trace-Id": SAMPLE }))).toBe(
      traceId(SAMPLE),
    );
    expect(
      traceIdFromHeader(
        new Request("http://localhost/", { headers: { "x-trace-id": SAMPLE } }),
      ),
    ).toBe(traceId(SAMPLE));
    expect(traceIdFromHeader(` ${SAMPLE.toUpperCase()} `)).toBe(
      traceId(SAMPLE),
    );
  });

  test("returns null when the header is absent or blank", () => {
    expect(traceIdFromHeader(new Headers())).toBeNull();
    expect(traceIdFromHeader(new Headers({ "x-trace-id": "  " }))).toBeNull();
    expect(traceIdFromHeader(null)).toBeNull();
    expect(traceIdFromHeader(undefined)).toBeNull();
    expect(traceIdFromHeader("")).toBeNull();
  });

  test("a malformed or repeated header fails closed instead of minting a new id", () => {
    expect(() =>
      traceIdFromHeader(new Headers({ "x-trace-id": "not-a-uuid" })),
    ).toThrow(TypeError);
    const repeated = new Headers();
    repeated.append("x-trace-id", SAMPLE);
    repeated.append("x-trace-id", SAMPLE);
    expect(() => traceIdFromHeader(repeated)).toThrow(TypeError);
  });

  test("honours a custom header name", () => {
    const headers = new Headers({ traceparent: SAMPLE });
    expect(traceIdFromHeader(headers, "traceparent")).toBe(traceId(SAMPLE));
    expect(traceIdFromHeader(headers)).toBeNull();
  });
});
