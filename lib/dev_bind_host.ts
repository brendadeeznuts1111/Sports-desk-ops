/**
 * @file lib/dev_bind_host.ts
 * @description Bind hostname for local developer servers (record proxy, dashboard preview, agent
 * graph view, theme preview). `Bun.serve` without a `hostname` listens on every interface, which
 * put a LAN-reachable listener (an SSRF into local services for the record proxy) behind a banner
 * that said loopback. These servers bind loopback unless the operator sets `BIND_HOST`
 * (for example `BIND_HOST=0.0.0.0` to preview from a phone).
 */
import { LoopbackAddress } from "./loopback.ts";

export const BIND_HOST_ENV = "BIND_HOST";

export function devBindHostname(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  const override = env[BIND_HOST_ENV]?.trim();
  return override !== undefined && override !== ""
    ? override
    : LoopbackAddress.IPV4;
}
