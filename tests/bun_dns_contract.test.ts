/**
 * @file tests/bun_dns_contract.test.ts
 * @description Unit-level contract for the `Bun.dns` surface used by capture preflight.
 * Uses localhost only; no external DNS traffic.
 */

import { describe, expect, test } from "bun:test";

describe("Bun.dns — unit contract", () => {
  test("lookup returns address records with family and ttl", async () => {
    const records = await Bun.dns.lookup("localhost");
    expect(Array.isArray(records)).toBe(true);
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      expect(typeof record.address).toBe("string");
      expect(record.address.length).toBeGreaterThan(0);
      expect([4, 6]).toContain(record.family);
      expect(typeof record.ttl).toBe("number");
    }
  });

  test("prefetch and getCacheStats are exposed without network work", () => {
    expect(() => Bun.dns.prefetch("localhost")).not.toThrow();
    const stats = Bun.dns.getCacheStats();
    expect(typeof stats).toBe("object");
    expect(stats).not.toBeNull();
    // Runtime-only: @types/bun omits node:dns.resolve though Bun exposes it.
    expect(typeof Reflect.get(Bun.dns, "resolve")).toBe("function");
  });
});
