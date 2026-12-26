import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import * as Effect from "effect/Effect";

import { TestResolver } from "../lib/effect_bun_dns.ts";
import {
  prefetchDns,
  resolveHost,
  warmCaptureNetwork,
} from "../lib/preflight.ts";

const restores: Array<() => void> = [];

afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

function spyPrefetch(): { readonly mock: { readonly calls: unknown[][] } } {
  const spy = spyOn(Bun.dns, "prefetch");
  restores.push(() => spy.mockRestore());
  return spy;
}

function spyPreconnect(): { readonly mock: { readonly calls: unknown[][] } } {
  const spy = spyOn(fetch, "preconnect");
  restores.push(() => spy.mockRestore());
  return spy;
}

describe("capture network warm-up", () => {
  test("warmCaptureNetwork returns the parsed host/port and prefetches", () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("ok"),
    });
    try {
      const port = server.port;
      if (port === undefined) throw new Error("server has no port");
      const prefetch = spyPrefetch();
      const preconnect = spyPreconnect();
      // Default is fail-closed offline: same host/port, no prefetch.
      const warm = warmCaptureNetwork(server.url.href);
      expect(warm).toEqual({ host: "127.0.0.1", port });
      expect(() => prefetchDns("127.0.0.1", port)).not.toThrow();
      expect(prefetch.mock.calls.length).toBe(0);
      expect(preconnect.mock.calls.length).toBe(0);

      // Explicit live opt-in restores the prefetch + preconnect warm-up.
      const liveWarm = warmCaptureNetwork(server.url.href, { mode: "live" });
      expect(liveWarm).toEqual({ host: "127.0.0.1", port });
      prefetchDns("127.0.0.1", port, { mode: "live" });
      expect(prefetch.mock.calls.length).toBe(2);
      expect(preconnect.mock.calls.length).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("injected TestResolver resolves without prefetch or preconnect", async () => {
    const prefetch = spyPrefetch();
    const preconnect = spyPreconnect();
    const resolver = TestResolver({
      lookup: () =>
        Effect.succeed([{ address: "127.0.0.1", family: 4, ttl: 0 }]),
    });
    const warm = warmCaptureNetwork("http://desk.test:8080", { resolver });
    expect(warm).toEqual({ host: "desk.test", port: 8080 });
    const answers = await resolveHost(warm.host, { resolver });
    expect(answers).toEqual([{ address: "127.0.0.1", family: 4, ttl: 0 }]);
    expect(prefetch.mock.calls.length).toBe(0);
    expect(preconnect.mock.calls.length).toBe(0);
  });

  test("capture TLS paths never disable certificate verification", async () => {
    for (const path of [
      "lib/preflight.ts",
      "scripts/capture/session.ts",
      "lib/f402_replay_transport.ts",
      "services/sportsdesk_telegram_bot.ts",
    ]) {
      const text = await Bun.file(join(import.meta.dir, "..", path)).text();
      expect(text, path).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
      expect(text, path).not.toMatch(/rejectUnauthorized:\s*false/);
    }
  });
});
