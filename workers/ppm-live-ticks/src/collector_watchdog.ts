import { shouldRecycleForVersion } from "./clocks.ts";
import type { PpmFeedFlavor } from "./spandora_wire.ts";

interface Collector {
  noteCronRun(): Promise<void>;
  resetIsolate(): Promise<void>;
  ensureRunning(
    flavor: PpmFeedFlavor,
  ): Promise<{ connected: boolean; subscribedEvents: number }>;
  analyzeIfStale(): Promise<{
    analyzed: boolean;
    error: string | null;
    stat1Rows: number | null;
  }>;
}

interface WatchdogBindings {
  PPM_TICKS_COLLECTOR: { getByName(name: string): Collector };
  CF_VERSION_METADATA?: { id: string };
  OPS_STATE?: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<void>;
  };
}

export function collectorNameForFlavor(flavor: PpmFeedFlavor): string {
  return flavor === "prematch" ? "partner-118-prematch" : "partner-118-live";
}

// Preserve the deployed live collector version stamp. A first observation only
// establishes the baseline. Failure of the optional store cannot stop collection.
async function refreshLiveIsolate(
  env: WatchdogBindings,
  stub: Collector,
): Promise<Collector> {
  const version = env.CF_VERSION_METADATA?.id;
  if (!version || !env.OPS_STATE) return stub;
  let current = stub;
  try {
    const prior = await env.OPS_STATE.get("ppm_code_version");
    if (shouldRecycleForVersion(prior, version)) {
      try {
        await stub.resetIsolate();
      } catch {
        // ignore: the existing reset RPC aborts its own isolate before returning.
      }
      current = env.PPM_TICKS_COLLECTOR.getByName(
        collectorNameForFlavor("live"),
      );
    }
    if (prior !== version) await env.OPS_STATE.put("ppm_code_version", version);
  } catch {
    console.warn("ppm-live-ticks: version stamp unavailable");
  }
  return current;
}

async function ensureCollector(env: WatchdogBindings, flavor: PpmFeedFlavor) {
  const initial = env.PPM_TICKS_COLLECTOR.getByName(
    collectorNameForFlavor(flavor),
  );
  const stub =
    flavor === "live" ? await refreshLiveIsolate(env, initial) : initial;
  try {
    await stub.noteCronRun();
  } catch {
    console.warn("ppm-live-ticks: cron stamp unavailable", flavor);
  }
  const [connection, maintenance] = await Promise.allSettled([
    stub.ensureRunning(flavor),
    stub.analyzeIfStale(),
  ]);
  if (maintenance.status === "rejected" || maintenance.value.error) {
    console.warn("ppm-live-ticks: ANALYZE unavailable", flavor);
  }
  if (connection.status === "rejected")
    throw new Error("ERR_PPM_COLLECTOR_START_" + flavor.toUpperCase());
  const { connected, subscribedEvents } = connection.value;
  console.log(
    JSON.stringify({
      service: "ppm-live-ticks",
      flavor,
      connected,
      subscribedEvents,
    }),
  );
}

/** Track both RPC chains independently so a failure cannot cancel the other feed. */
export function scheduleCollectors(
  env: WatchdogBindings,
  ctx: { waitUntil(task: Promise<void>): void },
) {
  ctx.waitUntil(ensureCollector(env, "live"));
  ctx.waitUntil(ensureCollector(env, "prematch"));
}
