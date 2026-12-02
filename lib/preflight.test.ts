import { describe, expect, test } from "bun:test";

import {
  prefetchDns,
  readDnsCacheStats,
  warmCaptureNetwork,
} from "./preflight.ts";

describe("preflight dns warm", () => {
  test("prefetchDns and warmCaptureNetwork report what they warmed", () => {
    expect(prefetchDns("fantasy402.com", 443)).toBe(true);
    const warmed = warmCaptureNetwork("https://www.fantasy402.com");
    expect(warmed.host).toBe("www.fantasy402.com");
    expect(warmed.port).toBe(443);
    expect(warmed.dnsPrefetched).toBe(true);
    expect(typeof warmed.preconnected).toBe("boolean");
  });

  test("readDnsCacheStats returns object or undefined", () => {
    prefetchDns("example.com", 443);
    const stats = readDnsCacheStats();
    if (stats !== undefined) {
      expect(typeof stats).toBe("object");
    }
  });

  test("prefetchDns skips ports Bun.dns.prefetch would reject", () => {
    // Bun.dns.prefetch throws RangeError for these (measured on 1.4.4); the
    // wrapper skips them and reports false rather than claiming a prefetch.
    for (const port of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      443.5,
      0,
      -1,
      65536,
    ]) {
      expect(prefetchDns("localhost", port)).toBe(false);
    }
    expect(prefetchDns("localhost", 65535)).toBe(true);
    expect(prefetchDns("   ", 70000)).toBe(false);
  });
});
