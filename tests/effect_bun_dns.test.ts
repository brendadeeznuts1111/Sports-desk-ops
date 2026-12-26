import { describe, expect, test } from "bun:test";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystemModule from "effect/FileSystem";
import { Dns, NetAddress } from "effect/net";
import * as Result from "effect/Result";

import { EffectBunDns } from "../lib/effect_bun_dns.ts";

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

function failingDouble(
  method: Dns.DnsError["method"],
  reason: Dns.DnsErrorReason,
): Effect.Effect<never, Dns.DnsError> {
  return Effect.fail(
    new Dns.DnsError({ reason, method, hostname: "localhost" }),
  );
}

describe("EffectBunDns layer composition", () => {
  test("livePlatformLayer provides BunServices and BunDns together", async () => {
    const program = Effect.gen(function* () {
      const fs = yield* FileSystemModule.FileSystem;
      const addresses = yield* EffectBunDns.lookup("localhost");
      return { exists: yield* fs.exists("package.json"), addresses };
    });
    const result = await Effect.runPromise(
      program.pipe(Effect.provide(EffectBunDns.livePlatformLayer)),
    );
    expect(result.exists).toBe(true);
    expect(result.addresses.length).toBeGreaterThan(0);
  });

  test("makePlatformLayer merges an extra layer onto the platform layer", async () => {
    const merged = EffectBunDns.makePlatformLayer(BunServices.layer);
    const addresses = await Effect.runPromise(
      EffectBunDns.lookup("localhost").pipe(Effect.provide(merged)),
    );
    expect(addresses.length).toBeGreaterThan(0);
  });

  test("layerConfig with empty options resolves localhost", async () => {
    const addresses = await Effect.runPromise(
      EffectBunDns.lookup("localhost").pipe(
        Effect.provide(EffectBunDns.layerConfig({})),
      ),
    );
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of formatted(addresses)) {
      expect(LOOPBACK.has(address)).toBe(true);
    }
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
