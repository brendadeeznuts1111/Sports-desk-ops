import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";

import {
  LiveResolver,
  PreflightError,
  TestResolver,
} from "./effect_bun_dns.ts";
import {
  PreflightResolver,
  prefetchDns,
  preflight,
  readDnsCacheStats,
  resolveHost,
  warmCaptureNetwork,
} from "./preflight.ts";

interface DnsSpies {
  readonly lookup: { readonly mock: { readonly calls: unknown[][] } };
  readonly prefetch: { readonly mock: { readonly calls: unknown[][] } };
  readonly preconnect: { readonly mock: { readonly calls: unknown[][] } };
  readonly restore: () => void;
}

/** Counts real DNS egress calls without changing their behavior. */
function spyDnsCalls(): DnsSpies {
  const lookup = spyOn(Bun.dns, "lookup");
  const prefetch = spyOn(Bun.dns, "prefetch");
  const preconnect = spyOn(fetch, "preconnect");
  return {
    lookup,
    prefetch,
    preconnect,
    restore: () => {
      lookup.mockRestore();
      prefetch.mockRestore();
      preconnect.mockRestore();
    },
  };
}

let activeSpies: DnsSpies | undefined;

afterEach(() => {
  activeSpies?.restore();
  activeSpies = undefined;
});

function startSpies(): DnsSpies {
  activeSpies = spyDnsCalls();
  return activeSpies;
}

function egressCounts(spies: DnsSpies): Record<string, number> {
  return {
    lookup: spies.lookup.mock.calls.length,
    prefetch: spies.prefetch.mock.calls.length,
    preconnect: spies.preconnect.mock.calls.length,
  };
}

const hermetic = TestResolver({
  lookup: (host) =>
    host === "missing.test"
      ? Effect.fail(new PreflightError({ reason: "not_found", host }))
      : Effect.succeed([{ address: "192.0.2.10", family: 4, ttl: 30 }]),
});

describe("preflight dns warm", () => {
  test("prefetchDns and warmCaptureNetwork do not throw for fantasy402", () => {
    expect(() => prefetchDns("fantasy402.com", 443)).not.toThrow();
    const warmed = warmCaptureNetwork("https://www.fantasy402.com");
    expect(warmed.host).toBe("www.fantasy402.com");
    expect(warmed.port).toBe(443);
  });

  test("readDnsCacheStats returns object or undefined", () => {
    prefetchDns("example.com", 443);
    const stats = readDnsCacheStats();
    if (stats !== undefined) {
      expect(typeof stats).toBe("object");
    }
  });
});

describe("preflight offline default", () => {
  test("default prefetch, warm, lookup, and preflight make zero DNS/network calls", async () => {
    const spies = startSpies();
    prefetchDns("fantasy402.com", 443);
    prefetchDns("fantasy402.com", 443, { mode: "offline" });
    const warmed = warmCaptureNetwork("https://www.fantasy402.com");
    expect(warmed).toEqual({ host: "www.fantasy402.com", port: 443 });

    await expect(resolveHost("fantasy402.com")).rejects.toBeInstanceOf(
      PreflightError,
    );

    const result = await preflight("fantasy402.com");
    expect(result.ok).toBe(false);
    expect(result.dns).toEqual([]);
    expect(result.tls).toBeNull();
    expect(result.dnsPrefetched).toBe(false);
    expect(result.error).toContain("offline_egress_disabled");

    expect(egressCounts(spies)).toEqual({
      lookup: 0,
      prefetch: 0,
      preconnect: 0,
    });
  });

  test("injecting LiveResolver without mode live stays offline", async () => {
    const spies = startSpies();
    expect(PreflightResolver.route({ resolver: LiveResolver })).toBe("offline");
    const result = await preflight("localhost", { resolver: LiveResolver });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("offline_egress_disabled");
    expect(spies.lookup.mock.calls.length).toBe(0);
  });
});

describe("preflight resolver injection", () => {
  test("hermetic TestResolver answers resolveHost and preflight without egress", async () => {
    const spies = startSpies();
    expect(PreflightResolver.route({ resolver: hermetic })).toBe("injected");
    const answers = await resolveHost("desk.test", { resolver: hermetic });
    expect(answers).toEqual([{ address: "192.0.2.10", family: 4, ttl: 30 }]);

    const result = await preflight("desk.test", { resolver: hermetic });
    expect(result.ok).toBe(true);
    expect(result.dns).toEqual([{ address: "192.0.2.10", family: 4, ttl: 30 }]);
    expect(result.tls).toBeNull();
    expect(result.dnsPrefetched).toBe(false);

    const failed = await preflight("missing.test", { resolver: hermetic });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("not_found");

    expect(egressCounts(spies)).toEqual({
      lookup: 0,
      prefetch: 0,
      preconnect: 0,
    });
  });
});

describe("preflight live opt-in", () => {
  test("mode live routes to LiveResolver and resolves localhost", async () => {
    expect(PreflightResolver.route({ mode: "live" })).toBe("live");
    const spies = startSpies();
    prefetchDns("localhost", 443, { mode: "live" });
    expect(spies.prefetch.mock.calls.length).toBe(1);
    const answers = await resolveHost("localhost", { mode: "live" });
    expect(answers.length).toBeGreaterThan(0);
    expect(spies.lookup.mock.calls.length).toBe(1);
  });
});
