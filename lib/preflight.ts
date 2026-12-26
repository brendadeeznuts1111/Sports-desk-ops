/**
 * @file lib/preflight.ts
 * @description Name resolution and TLS reachability check before a capture run.
 *
 * Without it, a DNS failure surfaces as a WebView `navigate` error or a `fetch` rejection, which
 * reads like a portal problem. This distinguishes "the name does not resolve" from "the handshake
 * failed" from "the page did not load".
 *
 * Egress: DNS lookups go through the `ResolverTag` service from `lib/effect_bun_dns.ts` via
 * `EffectBunDns.makePlatformLayer`. The default is fail-closed offline mode
 * (`OfflineResolver`): zero `Bun.dns.lookup`, `Bun.dns.prefetch`, `fetch.preconnect`, or TLS
 * hits, and the result fails with `offline_egress_disabled`. Pass `{ mode: "live" }` to opt into
 * real DNS + TLS, or inject a hermetic `resolver` layer (e.g. `TestResolver`) for tests.
 */

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  EffectBunDns,
  PreflightError,
  ResolverTag,
  type PlatformLayerMode,
} from "./effect_bun_dns.ts";
import { type TlsProvenance, probeTls } from "./tls_provenance.ts";

export interface DnsAnswer {
  readonly address: string;
  readonly family: number;
  readonly ttl: number;
}

export interface PreflightResult {
  readonly host: string;
  readonly port: number;
  readonly dns: readonly DnsAnswer[];
  readonly tls: TlsProvenance | null;
  readonly ok: boolean;
  readonly error: string | null;
  readonly dnsPrefetched?: boolean;
  readonly dnsCacheStats?: Record<string, number>;
}

/** Resolver selection shared by the preflight entry points. */
export interface PreflightResolverOptions {
  /**
   * `"live"` explicitly opts into real DNS egress (`Bun.dns.lookup`,
   * `Bun.dns.prefetch`, `fetch.preconnect`, TLS probe). Omitted or
   * `"offline"` stays fail-closed.
   */
  readonly mode?: PlatformLayerMode | undefined;
  /**
   * Hermetic `Resolver` layer created by `TestResolver(impl)` (checked by
   * `EffectBunDns.isTestResolverLayer`). It answers lookups without network
   * access and never enables prefetch, preconnect, or the TLS probe. Any
   * other layer — `LiveResolver`, `Layer.merge(LiveResolver, Layer.empty)`,
   * `EffectBunDns.livePlatformLayer`, or a custom layer — is ignored unless
   * `mode: "live"` is also passed.
   */
  readonly resolver?: Layer.Layer<ResolverTag> | undefined;
}

/** Where a lookup is answered from. */
type ResolverRoute = "offline" | "live" | "injected";

/** Static helpers that pick and run the `ResolverTag` layer for preflight. */
export class PreflightResolver {
  /** Classifies which resolver answers, without building the layer. */
  static route(options: PreflightResolverOptions): ResolverRoute {
    const live = options.mode === "live";
    const injected = options.resolver;
    if (injected !== undefined && EffectBunDns.isTestResolverLayer(injected)) {
      // Only layers minted by TestResolver(...) are hermetic by construction.
      return "injected";
    }
    // Untagged layers (LiveResolver, wrapped live layers, livePlatformLayer,
    // arbitrary custom layers) never bypass the offline default.
    return live ? "live" : "offline";
  }

  /**
   * Builds the `ResolverTag` layer. Offline (default) goes through
   * `makePlatformLayer`, whose offline lock wins over any extra layer.
   */
  static layer(options: PreflightResolverOptions): Layer.Layer<ResolverTag> {
    const route = PreflightResolver.route(options);
    if (route === "injected" && options.resolver !== undefined) {
      // Injected hermetic resolver wins over the offline default; prefetch,
      // preconnect, and TLS stay disabled because the route is not "live".
      return Layer.merge(EffectBunDns.offlinePlatformLayer, options.resolver);
    }
    return EffectBunDns.makePlatformLayer(Layer.empty, {
      mode: route === "live" ? "live" : "offline",
    });
  }

  /** Resolves `host` through the selected `ResolverTag` layer. */
  static async lookup(
    host: string,
    options: PreflightResolverOptions,
  ): Promise<DnsAnswer[]> {
    const answers = await Effect.runPromise(
      EffectBunDns.resolveDirect(host).pipe(
        Effect.provide(PreflightResolver.layer(options)),
      ),
    );
    return answers.map((answer) => ({
      address: String(answer.address),
      family: Number(answer.family),
      ttl: Number(answer.ttl),
    }));
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof PreflightError) {
    return error.reason === "offline_egress_disabled"
      ? `offline_egress_disabled (pass { mode: "live" } to opt into DNS egress)`
      : error.reason;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Pre-warm Bun's DNS cache before WebView navigate / fetch (see bun.com/docs/runtime/networking/dns).
 * No-op unless `options.mode === "live"`.
 */
export function prefetchDns(
  host: string,
  port = 443,
  options: PreflightResolverOptions = {},
): void {
  if (options.mode !== "live") return;
  const trimmed = host.trim();
  if (trimmed === "") return;
  if (!Number.isFinite(port) || port <= 0) return;
  Bun.dns.prefetch(trimmed, port);
}

export function readDnsCacheStats(): Record<string, number> | undefined {
  try {
    const stats = Bun.dns.getCacheStats?.();
    if (typeof stats !== "object" || stats === null) return undefined;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(stats as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/**
 * DNS prefetch + optional fetch.preconnect for HTTPS capture bases.
 * Both are skipped unless `options.mode === "live"`; the parsed host/port
 * are always returned.
 */
export function warmCaptureNetwork(
  baseUrl: string,
  options: PreflightResolverOptions = {},
): {
  host: string;
  port: number;
} {
  const parsed = new URL(baseUrl);
  const port =
    parsed.port !== ""
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : 80;
  if (options.mode === "live") {
    prefetchDns(parsed.hostname, port, options);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      try {
        fetch.preconnect(parsed.origin);
      } catch {
        // preconnect is best-effort
      }
    }
  }
  return { host: parsed.hostname, port };
}

/**
 * Resolves `host` through `ResolverTag`. Defaults to fail-closed offline
 * (rejects with `PreflightError` reason `offline_egress_disabled`).
 */
export async function resolveHost(
  host: string,
  options: PreflightResolverOptions = {},
): Promise<DnsAnswer[]> {
  return PreflightResolver.lookup(host, options);
}

export async function preflight(
  host: string,
  options: {
    port?: number;
    timeoutMs?: number;
    skipDnsPrefetch?: boolean;
    mode?: PlatformLayerMode | undefined;
    resolver?: Layer.Layer<ResolverTag> | undefined;
  } = {},
): Promise<PreflightResult> {
  const port = options.port ?? 443;
  const route = PreflightResolver.route(options);
  const live = route === "live";
  const prefetch = live && !options.skipDnsPrefetch;
  if (prefetch) prefetchDns(host, port, options);
  const dnsCacheStats = live ? readDnsCacheStats() : undefined;
  let dns: DnsAnswer[] = [];
  try {
    dns = await resolveHost(host, options);
  } catch (error) {
    return {
      host,
      port,
      dns: [],
      tls: null,
      ok: false,
      error: `DNS lookup failed for ${host}: ${errorMessage(error)}`,
      dnsPrefetched: prefetch,
      ...(dnsCacheStats ? { dnsCacheStats } : {}),
    };
  }

  if (!live) {
    // Injected hermetic resolver answered; the TLS probe is a network hit and
    // stays disabled outside explicit live mode.
    return {
      host,
      port,
      dns,
      tls: null,
      ok: true,
      error: null,
      dnsPrefetched: false,
    };
  }

  try {
    const tls = await probeTls({
      host,
      port,
      timeoutMs: options.timeoutMs ?? 10_000,
    });
    return {
      host,
      port,
      dns,
      tls,
      ok: true,
      error: null,
      dnsPrefetched: prefetch,
      ...(dnsCacheStats ? { dnsCacheStats } : {}),
    };
  } catch (error) {
    return {
      host,
      port,
      dns,
      tls: null,
      ok: false,
      error: `TLS handshake failed for ${host}:${port}: ${errorMessage(error)}`,
      dnsPrefetched: prefetch,
      ...(dnsCacheStats ? { dnsCacheStats } : {}),
    };
  }
}

export function formatPreflight(result: PreflightResult): string {
  if (!result.ok) return `preflight: ${result.error ?? "failed"}`;
  const tls = result.tls;
  const addresses = result.dns.map((answer) => answer.address).join(", ");
  return [
    `preflight: ${result.host}:${result.port} resolves (${result.dns.length} address(es): ${addresses})`,
    tls === null
      ? "  tls: not probed"
      : `  tls: ${tls.tlsVersion} ${tls.cipher.name} · authorized=${tls.authorized} · ${tls.connectMs} ms`,
  ].join("\n");
}
