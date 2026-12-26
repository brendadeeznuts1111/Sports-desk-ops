import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystemModule from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Dns, NetAddress } from "effect/net";
import * as Result from "effect/Result";

import {
  EffectBunDns,
  LiveResolver,
  OfflineResolver,
  PreflightError,
  ResolverTag,
  TestResolver,
} from "../lib/effect_bun_dns.ts";

const LOOPBACK = new Set(["127.0.0.1", "::1"]);

function formatted(
  addresses: ReadonlyArray<NetAddress.IpAddress>,
): ReadonlyArray<string> {
  return addresses.map(NetAddress.formatIp);
}

function dnsErrorOf<A, E>(exit: Exit.Exit<A, E>): Dns.DnsError {
  if (!Exit.isFailure(exit)) {
    throw new Error("effect_bun_dns test: expected a DnsError failure");
  }
  const found = Cause.findError(exit.cause);
  if (Result.isFailure(found)) {
    throw new Error("effect_bun_dns test: failure carried no DnsError");
  }
  const error = found.success;
  if (!(error instanceof Dns.DnsError)) {
    throw new Error("effect_bun_dns test: failure was not a DnsError");
  }
  return error;
}

function preflightErrorOf<A, E>(exit: Exit.Exit<A, E>): PreflightError {
  if (!Exit.isFailure(exit)) {
    throw new Error("effect_bun_dns test: expected a PreflightError failure");
  }
  const found = Cause.findError(exit.cause);
  if (Result.isFailure(found)) {
    throw new Error("effect_bun_dns test: failure carried no PreflightError");
  }
  const error = found.success;
  if (!(error instanceof PreflightError)) {
    throw new Error("effect_bun_dns test: failure was not a PreflightError");
  }
  return error;
}

function failingDouble(
  method: Dns.DnsError["method"],
  reason: Dns.DnsErrorReason,
): Effect.Effect<never, Dns.DnsError> {
  return Effect.fail(
    new Dns.DnsError({ reason, method, hostname: "localhost" }),
  );
}

class ExtraDeskTag extends Context.Service<
  ExtraDeskTag,
  { readonly label: string }
>()("ExtraDeskTag") {}

describe("EffectBunDns direct Resolver layers", () => {
  test("OfflineResolver blocks all domain lookups with typed PreflightError and zero network hits", async () => {
    for (const host of ["localhost", "example.com", "api.4casters.io"]) {
      const exit = await Effect.runPromiseExit(
        EffectBunDns.resolveDirect(host).pipe(Effect.provide(OfflineResolver)),
      );
      const error = preflightErrorOf(exit);
      expect(error._tag).toBe("PreflightError");
      expect(error.reason).toBe("offline_egress_disabled");
      expect(error.host).toBe(host);
    }
  });

  test("ResolverTag swaps cleanly between OfflineResolver, TestResolver, and LiveResolver", async () => {
    const program = Effect.gen(function* () {
      const resolver = yield* ResolverTag;
      return yield* resolver.lookup("localhost", {
        family: "IPv4",
        backend: "system",
      });
    });

    // 1. OfflineResolver (fail-closed default)
    const offlineExit = await Effect.runPromiseExit(
      program.pipe(Effect.provide(OfflineResolver)),
    );
    const offlineError = preflightErrorOf(offlineExit);
    expect(offlineError.reason).toBe("offline_egress_disabled");
    expect(offlineError.host).toBe("localhost");

    // 2. TestResolver (hermetic mock, zero global monkey-patching)
    const seen: Array<{ readonly host: string; readonly family: unknown }> = [];
    const mockLayer = TestResolver({
      lookup: (host, options) => {
        seen.push({ host, family: options?.family });
        return Effect.succeed([{ address: "127.0.0.1", family: 4, ttl: 0 }]);
      },
    });
    const mocked = await Effect.runPromise(
      program.pipe(Effect.provide(mockLayer)),
    );
    expect(mocked).toEqual([{ address: "127.0.0.1", family: 4, ttl: 0 }]);
    expect(seen).toEqual([{ host: "localhost", family: "IPv4" }]);

    // 3. LiveResolver (explicit opt-in wrapping Bun.dns.lookup)
    const live = await Effect.runPromise(
      program.pipe(Effect.provide(LiveResolver)),
    );
    expect(live.length).toBeGreaterThan(0);
    for (const entry of live) {
      expect(entry.family).toBe(4);
      expect(LOOPBACK.has(entry.address)).toBe(true);
    }
  });

  test("TestResolver propagates typed PreflightError failures", async () => {
    const failingLayer = EffectBunDns.testResolver({
      lookup: (host) =>
        Effect.fail(new PreflightError({ reason: "mock_refused", host })),
    });
    const exit = await Effect.runPromiseExit(
      EffectBunDns.resolveDirect("desk.local").pipe(
        Effect.provide(failingLayer),
      ),
    );
    const error = preflightErrorOf(exit);
    expect(error._tag).toBe("PreflightError");
    expect(error.reason).toBe("mock_refused");
    expect(error.host).toBe("desk.local");
  });
});

describe("EffectBunDns layer composition", () => {
  test("defaultPlatformLayer / offlinePlatformLayer provides BunServices while failing closed for DNS", async () => {
    const fsProgram = Effect.gen(function* () {
      const fs = yield* FileSystemModule.FileSystem;
      return yield* fs.exists("package.json");
    });
    const exists = await Effect.runPromise(
      fsProgram.pipe(Effect.provide(EffectBunDns.defaultPlatformLayer)),
    );
    expect(exists).toBe(true);

    const directExit = await Effect.runPromiseExit(
      EffectBunDns.resolveDirect("localhost").pipe(
        Effect.provide(EffectBunDns.defaultPlatformLayer),
      ),
    );
    expect(preflightErrorOf(directExit).reason).toBe("offline_egress_disabled");

    const dnsExit = await Effect.runPromiseExit(
      EffectBunDns.lookup("localhost").pipe(
        Effect.provide(EffectBunDns.offlinePlatformLayer),
      ),
    );
    expect(dnsErrorOf(dnsExit).reason).toBe("Refused");
  });

  test("livePlatformLayer provides BunServices, BunDns, and LiveResolver together", async () => {
    const program = Effect.gen(function* () {
      const fs = yield* FileSystemModule.FileSystem;
      const addresses = yield* EffectBunDns.lookup("localhost");
      const direct = yield* EffectBunDns.resolveDirect("localhost", {
        backend: "system",
      });
      return {
        exists: yield* fs.exists("package.json"),
        addresses,
        direct,
      };
    });
    const result = await Effect.runPromise(
      program.pipe(Effect.provide(EffectBunDns.livePlatformLayer)),
    );
    expect(result.exists).toBe(true);
    expect(result.addresses.length).toBeGreaterThan(0);
    expect(result.direct.length).toBeGreaterThan(0);
  });

  test("makePlatformLayer merges a distinct extra service (offline default and explicit live opt-in)", async () => {
    const extraLayer = Layer.succeed(ExtraDeskTag, { label: "extra-service" });

    // Default mode: offline / fail-closed for DNS, extra service available.
    const offlineMerged = EffectBunDns.makePlatformLayer(extraLayer);
    const offlineExtra = await Effect.runPromise(
      ExtraDeskTag.use((svc) => Effect.succeed(svc.label)).pipe(
        Effect.provide(offlineMerged),
      ),
    );
    expect(offlineExtra).toBe("extra-service");
    const blockedExit = await Effect.runPromiseExit(
      EffectBunDns.resolveDirect("localhost").pipe(
        Effect.provide(offlineMerged),
      ),
    );
    expect(preflightErrorOf(blockedExit).reason).toBe(
      "offline_egress_disabled",
    );

    // Explicit live mode: extra service + live DNS together.
    const liveMerged = EffectBunDns.makePlatformLayer(extraLayer, {
      mode: "live",
    });
    const liveResult = await Effect.runPromise(
      Effect.gen(function* () {
        const extra = yield* ExtraDeskTag;
        const addresses = yield* EffectBunDns.lookup("localhost");
        return { label: extra.label, count: addresses.length };
      }).pipe(Effect.provide(liveMerged)),
    );
    expect(liveResult.label).toBe("extra-service");
    expect(liveResult.count).toBeGreaterThan(0);
  });

  test("layerConfig reads options from a real ConfigProvider", async () => {
    const provider = ConfigProvider.fromUnknown({
      DNS_TIMEOUT: "2 seconds",
      DNS_TRIES: "2",
    });
    const configLayer = EffectBunDns.layerConfig({
      timeout: Config.Duration("DNS_TIMEOUT"),
      tries: Config.Int("DNS_TRIES"),
    }).pipe(Layer.provide(ConfigProvider.layer(provider)));

    const addresses = await Effect.runPromise(
      EffectBunDns.lookup("localhost").pipe(Effect.provide(configLayer)),
    );
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of formatted(addresses)) {
      expect(LOOPBACK.has(address)).toBe(true);
    }

    // Prove layerConfig actually reads from ConfigProvider by failing when a required key is absent.
    const emptyLayer = EffectBunDns.layerConfig({
      timeout: Config.Duration("DNS_TIMEOUT"),
      tries: Config.Int("DNS_TRIES"),
    }).pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
    );
    const missingExit = await Effect.runPromiseExit(
      EffectBunDns.lookup("localhost").pipe(Effect.provide(emptyLayer)),
    );
    expect(Exit.isFailure(missingExit)).toBe(true);
    if (!Exit.isFailure(missingExit)) {
      throw new Error("effect_bun_dns test: expected missing config to fail");
    }
    const missing = Cause.findError(missingExit.cause);
    if (Result.isFailure(missing)) {
      throw new Error("effect_bun_dns test: missing config carried no error");
    }
    expect((missing.success as { readonly _tag?: string })._tag).toBe(
      "ConfigError",
    );
    expect(missing.success).toBeInstanceOf(Config.ConfigError);
  });
});

describe("EffectBunDns offline platform lock", () => {
  /**
   * Counts calls to `Bun.dns.lookup` while `run` executes, restoring the
   * original afterwards. A zero count proves no outgoing DNS lookup happened.
   */
  async function countDnsLookups(run: () => Promise<void>): Promise<number> {
    const original = Bun.dns.lookup;
    let calls = 0;
    const spy = ((...args: Parameters<typeof original>) => {
      calls += 1;
      return original(...args);
    }) as typeof original;
    Bun.dns.lookup = spy;
    try {
      await run();
    } finally {
      Bun.dns.lookup = original;
    }
    return calls;
  }

  test("makePlatformLayer(EffectBunDns.layer) stays fail closed with zero DNS lookups", async () => {
    const layer = EffectBunDns.makePlatformLayer(EffectBunDns.layer);
    const calls = await countDnsLookups(async () => {
      for (const host of ["localhost", "example.com"]) {
        const exit = await Effect.runPromiseExit(
          EffectBunDns.lookup(host).pipe(Effect.provide(layer)),
        );
        const error = dnsErrorOf(exit);
        expect(error._tag).toBe("DnsError");
        expect(error.reason).toBe("Refused");
      }
      const resolveExit = await Effect.runPromiseExit(
        EffectBunDns.resolve("localhost", "A").pipe(Effect.provide(layer)),
      );
      expect(dnsErrorOf(resolveExit).reason).toBe("Refused");
    });
    expect(calls).toBe(0);
  });

  test("makePlatformLayer(LiveResolver) stays fail closed with zero DNS lookups", async () => {
    const layer = EffectBunDns.makePlatformLayer(LiveResolver);
    const calls = await countDnsLookups(async () => {
      for (const host of ["localhost", "example.com"]) {
        const exit = await Effect.runPromiseExit(
          EffectBunDns.resolveDirect(host).pipe(Effect.provide(layer)),
        );
        const error = preflightErrorOf(exit);
        expect(error._tag).toBe("PreflightError");
        expect(error.reason).toBe("offline_egress_disabled");
        expect(error.host).toBe(host);
      }
      // The Effect Dns service from the offline base is still fail closed.
      const dnsExit = await Effect.runPromiseExit(
        EffectBunDns.lookup("localhost").pipe(Effect.provide(layer)),
      );
      expect(dnsErrorOf(dnsExit).reason).toBe("Refused");
    });
    expect(calls).toBe(0);

    // Non-DNS services merged in from extra remain available.
    const withExtra = EffectBunDns.makePlatformLayer(
      Layer.merge(LiveResolver, Layer.succeed(ExtraDeskTag, { label: "kept" })),
    );
    const label = await Effect.runPromise(
      ExtraDeskTag.use((svc) => Effect.succeed(svc.label)).pipe(
        Effect.provide(withExtra),
      ),
    );
    expect(label).toBe("kept");
    const blocked = await Effect.runPromiseExit(
      EffectBunDns.resolveDirect("localhost").pipe(Effect.provide(withExtra)),
    );
    expect(preflightErrorOf(blocked).reason).toBe("offline_egress_disabled");
  });

  test("explicit live mode still lets extra supply live DNS", async () => {
    const layer = EffectBunDns.makePlatformLayer(EffectBunDns.layer, {
      mode: "live",
    });
    const addresses = await Effect.runPromise(
      EffectBunDns.lookup("localhost").pipe(Effect.provide(layer)),
    );
    expect(addresses.length).toBeGreaterThan(0);
  });

  test("LiveResolver defaults backend to system when omitted", async () => {
    const original = Bun.dns.lookup;
    const seen: Array<unknown> = [];
    const spy = ((host: string, options?: unknown) => {
      seen.push(options);
      return original(host, options as Parameters<typeof original>[1]);
    }) as typeof original;
    Bun.dns.lookup = spy;
    try {
      await Effect.runPromise(
        EffectBunDns.resolveDirect("localhost").pipe(
          Effect.provide(LiveResolver),
        ),
      );
      await Effect.runPromise(
        EffectBunDns.resolveDirect("localhost", { family: "IPv4" }).pipe(
          Effect.provide(LiveResolver),
        ),
      );
      await Effect.runPromise(
        EffectBunDns.resolveDirect("localhost", {
          backend: "c-ares",
        }).pipe(Effect.provide(LiveResolver)),
      );
    } finally {
      Bun.dns.lookup = original;
    }
    expect(seen[0]).toEqual({ backend: "system" });
    expect(seen[1]).toEqual({ backend: "system", family: "IPv4" });
    expect(seen[2]).toEqual({ backend: "c-ares" });
  });
});

describe("EffectBunDns real BunDns.layer", () => {
  test("lookup of localhost returns a non-empty tuple of loopback addresses", async () => {
    const addresses = await Effect.runPromise(
      EffectBunDns.lookup("localhost").pipe(Effect.provide(EffectBunDns.layer)),
    );
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses[0]).toBeDefined();
    for (const address of formatted(addresses)) {
      expect(LOOPBACK.has(address)).toBe(true);
    }
  });

  test("family-restricted lookup returns only that family", async () => {
    const v4 = await Effect.runPromise(
      EffectBunDns.lookup("localhost", { family: "IPv4" }).pipe(
        Effect.provide(EffectBunDns.layer),
      ),
    );
    expect(v4.length).toBeGreaterThan(0);
    for (const address of v4) expect(address._tag).toBe("Ipv4Address");

    const v6 = await Effect.runPromise(
      EffectBunDns.lookup("localhost", { family: "IPv6" }).pipe(
        Effect.provide(EffectBunDns.layer),
      ),
    );
    expect(v6.length).toBeGreaterThan(0);
    for (const address of v6) expect(address._tag).toBe("Ipv6Address");
  });

  test("TLSA resolve fails with Unsupported (Bun has no TLSA)", async () => {
    const exit = await Effect.runPromiseExit(
      EffectBunDns.resolve("localhost", "TLSA").pipe(
        Effect.provide(EffectBunDns.layer),
      ),
    );
    const error = dnsErrorOf(exit);
    expect(error._tag).toBe("DnsError");
    expect(error.reason).toBe("Unsupported");
    expect(error.method).toBe("resolve");
  });
});

describe("EffectBunDns test doubles", () => {
  const zone: Dns.StaticZone = {
    hosts: { localhost: ["127.0.0.1", "::1"] },
    records: {
      localhost: [
        Dns.makeRecordUnsafe("A", {
          address: Result.getOrThrow(NetAddress.ipv4FromString("127.0.0.1")),
        }),
      ],
    },
  };

  test("staticLayer answers lookup, resolve, and reverse from fixed hosts", async () => {
    const program = Effect.gen(function* () {
      return {
        lookup: yield* EffectBunDns.lookup("localhost"),
        resolve: yield* EffectBunDns.resolve("localhost", "A"),
        reverse: yield* EffectBunDns.reverse("127.0.0.1"),
      };
    });
    const result = await Effect.runPromise(
      program.pipe(Effect.provide(EffectBunDns.staticLayer(zone))),
    );
    expect(new Set(formatted(result.lookup))).toEqual(
      new Set(["127.0.0.1", "::1"]),
    );
    expect(result.resolve.length).toBeGreaterThan(0);
    expect(result.resolve[0]._tag).toBe("A");
    expect(NetAddress.formatIp(result.resolve[0].address)).toBe("127.0.0.1");
    expect(result.reverse.length).toBeGreaterThan(0);
    expect(result.reverse.map(String)).toContain("localhost");
  });

  test("staticLayer fails unknown names with NotFound", async () => {
    const exit = await Effect.runPromiseExit(
      EffectBunDns.lookup("missing.localhost").pipe(
        Effect.provide(EffectBunDns.staticLayer(zone)),
      ),
    );
    const error = dnsErrorOf(exit);
    expect(error.reason).toBe("NotFound");
    expect(error.method).toBe("lookup");
  });

  test("testDoubleLayer returns callback results for all three operations", async () => {
    const loopback = Result.getOrThrow(NetAddress.ipFromString("127.0.0.1"));
    const layer = EffectBunDns.testDoubleLayer({
      lookup: () => Effect.succeed([loopback]),
      resolve: (_name, type) =>
        Effect.succeed([
          Dns.makeRecordUnsafe("A", {
            address: Result.getOrThrow(NetAddress.ipv4FromString("127.0.0.1")),
          }),
        ]).pipe(
          Effect.filterOrFail(
            () => type === "A",
            () =>
              new Dns.DnsError({
                reason: "Unsupported",
                method: "resolve",
                hostname: "localhost",
              }),
          ),
        ),
      reverse: () => Effect.succeed(["localhost"]),
    });
    const program = Effect.gen(function* () {
      return {
        lookup: yield* EffectBunDns.lookup("localhost"),
        resolve: yield* EffectBunDns.resolve("localhost", "A"),
        reverse: yield* EffectBunDns.reverse("127.0.0.1"),
      };
    });
    const result = await Effect.runPromise(program.pipe(Effect.provide(layer)));
    expect(formatted(result.lookup)).toEqual(["127.0.0.1"]);
    expect(result.resolve.map((record) => record._tag)).toEqual(["A"]);
    expect(result.reverse.map(String)).toEqual(["localhost"]);
  });

  test("testDoubleLayer propagates DnsError from each operation", async () => {
    const layer = EffectBunDns.testDoubleLayer({
      lookup: () => failingDouble("lookup", "Timeout"),
      resolve: () => failingDouble("resolve", "Refused"),
      reverse: () => failingDouble("reverse", "ServerFailure"),
    });
    const lookup = dnsErrorOf(
      await Effect.runPromiseExit(
        EffectBunDns.lookup("localhost").pipe(Effect.provide(layer)),
      ),
    );
    expect(lookup.reason).toBe("Timeout");
    expect(lookup.method).toBe("lookup");

    const resolve = dnsErrorOf(
      await Effect.runPromiseExit(
        EffectBunDns.resolve("localhost", "A").pipe(Effect.provide(layer)),
      ),
    );
    expect(resolve.reason).toBe("Refused");
    expect(resolve.method).toBe("resolve");

    const reverse = dnsErrorOf(
      await Effect.runPromiseExit(
        EffectBunDns.reverse("127.0.0.1").pipe(Effect.provide(layer)),
      ),
    );
    expect(reverse.reason).toBe("ServerFailure");
    expect(reverse.method).toBe("reverse");
  });

  test("testDoubleLayer turns an empty lookup result into NotFound", async () => {
    const layer = EffectBunDns.testDoubleLayer({
      lookup: () => Effect.succeed([]),
    });
    const error = dnsErrorOf(
      await Effect.runPromiseExit(
        EffectBunDns.lookup("localhost").pipe(Effect.provide(layer)),
      ),
    );
    expect(error.reason).toBe("NotFound");
  });

  test("testDoubleLayer without resolve reports Unsupported", async () => {
    const loopback = Result.getOrThrow(NetAddress.ipFromString("127.0.0.1"));
    const layer = EffectBunDns.testDoubleLayer({
      lookup: () => Effect.succeed([loopback]),
    });
    const error = dnsErrorOf(
      await Effect.runPromiseExit(
        EffectBunDns.resolve("localhost", "A").pipe(Effect.provide(layer)),
      ),
    );
    expect(error.reason).toBe("Unsupported");
  });
});
