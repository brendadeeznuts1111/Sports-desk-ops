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

export function versionStampKeyForFlavor(flavor: PpmFeedFlavor): string {
  return flavor === "prematch"
    ? "ppm_code_version:prematch"
    : "ppm_code_version";
}

// Preserve per-flavor deployed collector version stamps so BOTH live and prematch
// pinned DO isolates recycle on Worker deployments without racing on a single key.
async function refreshCollectorIsolate(
  env: WatchdogBindings,
  flavor: PpmFeedFlavor,
  stub: Collector,
  liveVersionSnapshot: Promise<string | null> | null,
): Promise<Collector> {
  const version = env.CF_VERSION_METADATA?.id;
  if (!version || !env.OPS_STATE) return stub;
  let current = stub;
  const key = versionStampKeyForFlavor(flavor);
  try {
    const prior =
      flavor === "live" && liveVersionSnapshot !== null
        ? await liveVersionSnapshot
        : await env.OPS_STATE.get(key);
    let shouldRecycle = shouldRecycleForVersion(prior, version);
    if (
      !shouldRecycle &&
      flavor === "prematch" &&
      prior === null &&
      liveVersionSnapshot !== null
    ) {
      let livePrior: string | null = null;
      try {
        livePrior = await liveVersionSnapshot;
      } catch {
        livePrior = null;
      }
      if (livePrior !== null && livePrior !== "") {
        shouldRecycle = true;
      }
    }
    if (shouldRecycle) {
      try {
        await stub.resetIsolate();
      } catch {
        // ignore: the existing reset RPC aborts its own isolate before returning.
      }
      current = env.PPM_TICKS_COLLECTOR.getByName(
        collectorNameForFlavor(flavor),
      );
    }
    if (prior !== version) await env.OPS_STATE.put(key, version);
  } catch {
    console.warn("ppm-live-ticks: version stamp unavailable", flavor);
  }
  return current;
}

async function ensureCollector(
  env: WatchdogBindings,
  flavor: PpmFeedFlavor,
  liveVersionSnapshot: Promise<string | null> | null,
) {
  const initial = env.PPM_TICKS_COLLECTOR.getByName(
    collectorNameForFlavor(flavor),
  );
  const stub = await refreshCollectorIsolate(
    env,
    flavor,
    initial,
    liveVersionSnapshot,
  );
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
  const liveVersionSnapshot =
    env.CF_VERSION_METADATA?.id && env.OPS_STATE
      ? env.OPS_STATE.get(versionStampKeyForFlavor("live"))
      : null;
  if (liveVersionSnapshot !== null) {
    void liveVersionSnapshot.catch(() => {});
  }
  ctx.waitUntil(ensureCollector(env, "live", liveVersionSnapshot));
  ctx.waitUntil(ensureCollector(env, "prematch", liveVersionSnapshot));
}
