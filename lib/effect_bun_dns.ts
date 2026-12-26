/**
 * @file lib/effect_bun_dns.ts
 * @description Standalone Effect v4 `Dns` wiring on `@effect/platform-bun` `BunDns`.
 *
 * Provides the default system-resolver layer, a config-driven layer, a composed
 * platform layer (`BunServices.layer` + `BunDns.layer`) that later Bun platform
 * services can merge into, typed `lookup` / `resolve` / `reverse` wrappers over
 * the `Dns` service, and test-double layers.
 *
 * Resolver behavior (installed `@effect/platform-bun@4.2.2`):
 * - `lookup` uses `Bun.dns.lookup` with the `system` backend (`getaddrinfo`,
 *   so the hosts file is read).
 * - `resolve` and `reverse` use the `node:dns` resolver
 *   (`NodeDns.resolver`), without Node's UTF-8 correction.
 *
 * Bun gotchas:
 * - Multi-string TXT records are split: each character string arrives as its
 *   own TXT record and the chunks cannot be reassembled
 *   (https://github.com/oven-sh/bun/issues/44692).
 * - TLSA records are not supported; TLSA queries fail with `DnsError` reason
 *   `Unsupported`.
 * - `Bun.dns.prefetch` and `Bun.dns.getCacheStats` stay in `lib/preflight.ts`;
 *   this module does not wrap them.
 */

import * as BunDns from "@effect/platform-bun/BunDns";
import * as BunServices from "@effect/platform-bun/BunServices";
import type * as Arr from "effect/Array";
import type * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Dns } from "effect/net";
import type { Host, NetAddress } from "effect/net";

/** Options accepted by {@link EffectBunDns.layerConfig}. */
export type EffectBunDnsOptions = BunDns.Options;

/** Config input accepted by {@link EffectBunDns.layerConfig}. */
export type EffectBunDnsConfig = Config.Wrap<BunDns.Options>;

/** Services provided by {@link EffectBunDns.livePlatformLayer}. */
export type EffectBunPlatformServices = BunServices.BunServices | Dns.Dns;

/** Platform resolver callbacks accepted by {@link EffectBunDns.testDoubleLayer}. */
export interface DnsTestDouble {
  readonly lookup: (
    host: Host.DomainName,
    family: NetAddress.IpFamily | undefined,
  ) => Effect.Effect<ReadonlyArray<NetAddress.IpAddress>, Dns.DnsError>;
  readonly resolve?:
    | ((
        name: Host.DomainName,
        type: Dns.RecordType,
      ) => Effect.Effect<ReadonlyArray<Dns.DnsRecord>, Dns.DnsError>)
    | undefined;
  readonly reverse?:
    | ((
        address: NetAddress.IpAddress,
      ) => Effect.Effect<ReadonlyArray<string>, Dns.DnsError>)
    | undefined;
}

type LookupResult<F extends NetAddress.IpFamily> = Arr.NonEmptyReadonlyArray<
  NetAddress.FamilyAddress<F>
>;

/**
 * Static accessors for the Effect v4 Bun `Dns` integration.
 */
export class EffectBunDns {
  /** Bun `Dns` layer using the system resolver configuration. */
  static readonly layer: Layer.Layer<Dns.Dns> = BunDns.layer;

  /**
   * Bun `Dns` layer whose name servers, timeout, and tries are read from
   * configuration. These options apply to `resolve` and `reverse`.
   */
  static layerConfig(
    options: EffectBunDnsConfig,
  ): Layer.Layer<Dns.Dns, Config.ConfigError | NetAddress.NetAddressError> {
    return BunDns.layerConfig(options);
  }

  /**
   * `BunServices.layer` (child process, filesystem, path, stdio, terminal)
   * merged with `BunDns.layer`.
   */
  static readonly livePlatformLayer: Layer.Layer<EffectBunPlatformServices> =
    Layer.mergeAll(BunServices.layer, BunDns.layer);

  /**
   * {@link EffectBunDns.livePlatformLayer} merged with more layers, so later
   * Bun platform services (`BunHttpServer`, `BunHttpClient`, `BunWorker`,
   * `BunRedis`, ...) can plug in without rebuilding the base.
   */
  static makePlatformLayer<ROut, E = never, RIn = never>(
    extra: Layer.Layer<ROut, E, RIn>,
  ): Layer.Layer<EffectBunPlatformServices | ROut, E, RIn> {
    return Layer.merge(EffectBunDns.livePlatformLayer, extra);
  }

  /** Looks up addresses for `host`, restricted to one family. */
  static lookup<F extends NetAddress.IpFamily>(
    host: Host.DomainNameInput,
    options: { readonly family: F },
  ): Effect.Effect<LookupResult<F>, Dns.DnsError, Dns.Dns>;
  /** Looks up addresses for `host`. */
  static lookup(
    host: Host.DomainNameInput,
    options?: Dns.LookupOptions,
  ): Effect.Effect<
    Arr.NonEmptyReadonlyArray<NetAddress.IpAddress>,
    Dns.DnsError,
    Dns.Dns
  >;
  static lookup(
    host: Host.DomainNameInput,
    options?: Dns.LookupOptions,
  ): Effect.Effect<
    Arr.NonEmptyReadonlyArray<NetAddress.IpAddress>,
    Dns.DnsError,
    Dns.Dns
  > {
    return Dns.Dns.use((dns) =>
      options === undefined ? dns.lookup(host) : dns.lookup(host, options),
    );
  }

  /** Queries DNS records of one type for `name`. */
  static resolve<T extends Dns.RecordType>(
    name: Host.DomainNameInput,
    type: T,
  ): Effect.Effect<
    Arr.NonEmptyReadonlyArray<Dns.RecordFor<T>>,
    Dns.DnsError,
    Dns.Dns
  > {
    return Dns.Dns.use((dns) => dns.resolve(name, type));
  }

  /** Reverse-looks up the host names of `address`. */
  static reverse(
    address: NetAddress.IpAddressInput,
  ): Effect.Effect<
    Arr.NonEmptyReadonlyArray<Host.DomainName>,
    Dns.DnsError,
    Dns.Dns
  > {
    return Dns.Dns.use((dns) => dns.reverse(address));
  }

  /**
   * Test-double `Dns` layer answering from fixed hosts and records
   * (`Dns.layerStatic`). Unknown names fail with `NotFound`.
   */
  static staticLayer(
    zone: Dns.StaticZone,
  ): Layer.Layer<Dns.Dns, NetAddress.NetAddressError> {
    return Dns.layerStatic(zone);
  }

  /**
   * Test-double `Dns` layer built from resolver callbacks (`Dns.make`), so a
   * test can return specific `DnsError` failures. Name parsing, family
   * filtering, de-duplication, and empty-result `NotFound` still apply.
   */
  static testDoubleLayer(impl: DnsTestDouble): Layer.Layer<Dns.Dns> {
    return Layer.succeed(Dns.Dns, Dns.make(impl));
  }
}
