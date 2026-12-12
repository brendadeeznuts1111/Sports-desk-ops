#!/usr/bin/env bun
/** Dedicated read-only loopback listener; no full desk startup or background scheduler. */
import { SessionHealthService } from "../lib/session_health_service.ts";
import { LoopbackAddress } from "../lib/loopback.ts";
if (import.meta.main) {
  const service = new SessionHealthService();
  Bun.serve({
    hostname: LoopbackAddress.IPV4,
    port: 4020,
    fetch: (request) => service.fetch(request),
  });
  console.log("Session health listening on", LoopbackAddress.IPV4, 4020);
}
