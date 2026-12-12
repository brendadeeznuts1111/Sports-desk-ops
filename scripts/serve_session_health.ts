#!/usr/bin/env bun
/** Dedicated read-only loopback listener; no full desk startup or background scheduler. */
import { SessionHealthService } from "../lib/session_health_service.ts";
if (import.meta.main) {
  const service = new SessionHealthService();
  Bun.serve({
    hostname: "127.0.0.1",
    port: 4020,
    fetch: (request) => service.fetch(request),
  });
  console.log("Session health listening on 127.0.0.1:4020");
}
