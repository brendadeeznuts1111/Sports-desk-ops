/**
 * @file lib/effect_bun_dns.ts
 * @description Standalone Effect v4 `Dns` and direct-`Bun.dns` `Resolver`
 * wiring on `@effect/platform-bun` `BunDns`.
 *
 * Provides:
 * - Swappable direct-`Bun.dns` `Resolver` service (`ResolverTag`) with typed
 *   `PreflightError` and three layers: `OfflineResolver` (fail-closed default,
 *   zero outgoing DNS/network hits), `LiveResolver` (explicit opt-in wrapping
 *   `Bun.dns.lookup`), and `TestResolver` (hermetic mock layer).
 * - Fail-closed `offlinePlatformLayer` / `defaultPlatformLayer` (zero DNS
 *   egress by default) and explicit opt-in `livePlatformLayer`
 *   (`BunServices.layer` + `BunDns.layer` + `LiveResolver`).
 * - `BunDns.layer`, `BunDns.layerConfig`, typed `lookup` / `resolve` /
 *   `reverse` wrappers over the Effect `Dns` service, and test-double layers.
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
 *   this module does not wrap them. `lib/preflight.ts` routes its lookups
 *   through `ResolverTag` / `makePlatformLayer` and defaults to offline.
 */

import * as BunDns from "@effect/platform-bun/BunDns";
import * as BunServices from "@effect/platform-bun/BunServices";
import type * as Arr from "effect/Array";
import type * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Dns } from "effect/net";
import type { Host, NetAddress } from "effect/net";

/** Options accepted by {@link EffectBunDns.layerConfig}. */
export type EffectBunDnsOptions = BunDns.Options;

/** Config input accepted by {@link EffectBunDns.layerConfig}. */
export type EffectBunDnsConfig = Config.Wrap<BunDns.Options>;

/** Family options accepted by `Bun.dns.lookup`. */
export type BunDnsLookupFamily = 4 | 6 | 0 | "IPv4" | "IPv6" | "any";

/** Backend options accepted by `Bun.dns.lookup`. */
export type BunDnsLookupBackend = "libc" | "c-ares" | "system" | "getaddrinfo";

/** Options passed through to direct `Bun.dns.lookup`. */
export interface ResolverLookupOptions {
  readonly family?: BunDnsLookupFamily | undefined;
  readonly backend?: BunDnsLookupBackend | undefined;
}

/** Record shape returned by `Bun.dns.lookup`. */
export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
  readonly ttl: number;
}

/**
 * Typed failure returned by {@link Resolver} lookups (including fail-closed
 * {@link OfflineResolver} rejections).
 */
export class PreflightError extends Data.TaggedError("PreflightError")<{
  readonly reason: string;
  readonly host?: string;
}> {}

/** Direct-`Bun.dns` resolver service contract. */
export interface Resolver {
  readonly lookup: (
    host: string,
    options?: ResolverLookupOptions,
  ) => Effect.Effect<ReadonlyArray<ResolvedAddress>, PreflightError>;
}

/** Effect v4 `Context.Service` tag for the direct-`Bun.dns` {@link Resolver}. */
export class ResolverTag extends Context.Service<ResolverTag, Resolver>()(
  "Resolver",
) {}

/**
 * Explicit default `Resolver` layer: fail-closed with zero outgoing DNS or
 * network hits to any domain.
 */
export const OfflineResolver: Layer.Layer<ResolverTag> = Layer.succeed(
  ResolverTag,
  {
    lookup: (host) =>
      Effect.fail(
        new PreflightError({
          reason: "offline_egress_disabled",
          host,
        }),
      ),
  },
);

/**
 * Explicit opt-in `Resolver` layer wrapping `Bun.dns.lookup` directly with
 * family and backend options. Used by `lib/preflight.ts` only on explicit
 * `{ mode: "live" }` opt-in.
 */
export const LiveResolver: Layer.Layer<ResolverTag> = Layer.succeed(
  ResolverTag,
  {
    lookup: (host, options) =>
      Effect.tryPromise({
        try: () => {
          // Default to the `system` backend so this matches `BunDns.layer`.
          const bunOptions: {
            family?: BunDnsLookupFamily;
            backend: BunDnsLookupBackend;
          } = { backend: options?.backend ?? "system" };
          if (options?.family !== undefined) {
            bunOptions.family = options.family;
          }
          return Bun.dns.lookup(host, bunOptions);
        },
        catch: (cause) =>
          new PreflightError({
            reason: cause instanceof Error ? cause.message : String(cause),
            host,
          }),
      }),
  },
);

/**
 * Module-private allowlist of layers created by {@link TestResolver}. A
 * `WeakSet` keyed on object identity cannot be forged from outside this
 * module, so wrapping (`Layer.merge(LiveResolver, Layer.empty)`), aliasing
 * (`livePlatformLayer`), or a custom layer never counts as a test resolver.
 */
const testResolverLayers = new WeakSet<object>();

/**
 * Hermetic test-double `Resolver` layer with zero global monkey-patching.
 * The returned layer is registered in the test-resolver allowlist.
 */
export function TestResolver(impl: Resolver): Layer.Layer<ResolverTag> {
  const layer = Layer.succeed(ResolverTag, impl);
  testResolverLayers.add(layer);
  return layer;
}

/** Services provided by {@link EffectBunDns.offlinePlatformLayer} and {@link EffectBunDns.livePlatformLayer}. */
export type EffectBunPlatformServices =
  BunServices.BunServices | Dns.Dns | ResolverTag;

/** Platform layer mode selector for {@link EffectBunDns.makePlatformLayer}. */
export type PlatformLayerMode = "offline" | "live";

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
 * Static accessors for the Effect v4 Bun `Dns` and direct `Resolver`
 * integration.
 */
export class EffectBunDns {
  /** Bun `Dns` layer using the system resolver configuration (explicit opt-in). */
  static readonly layer: Layer.Layer<Dns.Dns> = BunDns.layer;

  /**
   * Fail-closed `Dns` layer for zero-egress / offline mode. Refuses every
   * `lookup`, `resolve`, and `reverse` call with `DnsError(Refused)` without
   * making any outgoing network or DNS request.
   */
  static readonly offlineDnsLayer: Layer.Layer<Dns.Dns> = Layer.succeed(
    Dns.Dns,
    Dns.make({
      lookup: (host) =>
        Effect.fail(
          new Dns.DnsError({
            reason: "Refused",
            method: "lookup",
            hostname: String(host),
          }),
        ),
      resolve: (name) =>
        Effect.fail(
          new Dns.DnsError({
            reason: "Refused",
            method: "resolve",
            hostname: String(name),
          }),
        ),
      reverse: (address) =>
        Effect.fail(
          new Dns.DnsError({
            reason: "Refused",
            method: "reverse",
            hostname: String(address),
          }),
        ),
    }),
  );

  /** Fail-closed default direct `Resolver` layer (alias of {@link OfflineResolver}). */
  static readonly offlineResolver: Layer.Layer<ResolverTag> = OfflineResolver;

  /** Explicit opt-in direct `Bun.dns.lookup` `Resolver` layer (alias of {@link LiveResolver}). */
  static readonly liveResolver: Layer.Layer<ResolverTag> = LiveResolver;

  /** Hermetic test-double `Resolver` layer (alias of {@link TestResolver}). */
  static testResolver(impl: Resolver): Layer.Layer<ResolverTag> {
    return TestResolver(impl);
  }

  /**
   * True only for a layer object returned directly by {@link TestResolver}
   * or {@link EffectBunDns.testResolver}. Any other layer — `LiveResolver`,
   * `Layer.merge(LiveResolver, Layer.empty)`, `livePlatformLayer`, or a
   * custom layer — returns false.
   */
  static isTestResolverLayer(layer: unknown): boolean {
    return (
      typeof layer === "object" &&
      layer !== null &&
      testResolverLayers.has(layer)
    );
  }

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
   * Fail-closed default platform layer: `BunServices.layer` merged with
   * `offlineDnsLayer` and `OfflineResolver` (zero outgoing DNS egress).
   */
  static readonly offlinePlatformLayer: Layer.Layer<EffectBunPlatformServices> =
    Layer.mergeAll(
      BunServices.layer,
      EffectBunDns.offlineDnsLayer,
      OfflineResolver,
    );

  /**
   * Default platform layer export — fail-closed/offline for DNS until live
   * egress is explicitly opted into via {@link EffectBunDns.livePlatformLayer}.
   */
  static readonly defaultPlatformLayer: Layer.Layer<EffectBunPlatformServices> =
    EffectBunDns.offlinePlatformLayer;

  /**
   * Explicit opt-in live platform layer: `BunServices.layer` (child process,
   * filesystem, path, stdio, terminal) merged with `BunDns.layer` and
   * `LiveResolver`.
   */
  static readonly livePlatformLayer: Layer.Layer<EffectBunPlatformServices> =
    Layer.mergeAll(BunServices.layer, BunDns.layer, LiveResolver);

  /**
   * Merges extra layers onto the platform base so later Bun platform services
   * (`BunHttpServer`, `BunHttpClient`, `BunWorker`, `BunRedis`, ...) can plug
   * in without rebuilding the base. Defaults to fail-closed `offline` mode;
   * pass `{ mode: "live" }` to opt into live DNS egress.
   */
  static makePlatformLayer<ROut, E = never, RIn = never>(
    extra: Layer.Layer<ROut, E, RIn>,
    options?: { readonly mode?: PlatformLayerMode | undefined },
  ): Layer.Layer<EffectBunPlatformServices | ROut, E, RIn> {
    if (options?.mode === "live") {
      return Layer.merge(EffectBunDns.livePlatformLayer, extra);
    }
    // Offline (default): `Layer.merge` combines contexts with
    // `Context.mergeAll`, where later layers overwrite earlier ones on a
    // service collision (effect@4.2.2). Placing `offlinePlatformLayer` on the
    // right means `offlineDnsLayer` + `OfflineResolver` win over `extra`, so
    // passing `EffectBunDns.layer` or `LiveResolver` cannot re-enable DNS
    // egress. Non-DNS services from `extra` stay available.
    return Layer.merge(extra, EffectBunDns.offlinePlatformLayer);
  }

  /** Looks up `host` through the active direct {@link ResolverTag} layer. */
  static resolveDirect(
    host: string,
    options?: ResolverLookupOptions,
  ): Effect.Effect<
    ReadonlyArray<ResolvedAddress>,
    PreflightError,
    ResolverTag
  > {
    return ResolverTag.use((resolver) => resolver.lookup(host, options));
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
