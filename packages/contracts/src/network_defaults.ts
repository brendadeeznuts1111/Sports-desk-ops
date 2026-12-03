/**
 * Shared network port, host, origin, and HTTP/payload boundary constants across server, API, UI,
 * and verification scripts. Eliminates scattered hardcoded ports and magic limits.
 *
 * @file Packages/contracts/src/network_defaults.ts
 */

export const TCP_PORT_MIN = 1 as const;
export const TCP_PORT_MAX = 65_535 as const;

export const DEFAULT_APP_PORT = 3000 as const;
export const DEFAULT_COMPANION_DAEMON_PORT = 4020 as const;
export const DEFAULT_LOCAL_SPA_PORT = 4022 as const;
export const DEFAULT_LOCAL_REGISTRY_PORT = 4873 as const;
export const DEFAULT_SERVE_LOCAL_PORT = 8787 as const;

export const LOOPBACK_IPV4 = "127.0.0.1" as const;
export const LOOPBACK_HOST = "localhost" as const;
export const DEFAULT_BIND_HOST = "0.0.0.0" as const;

export const DEFAULT_LOCALHOST_ORIGIN =
  `http://${LOOPBACK_HOST}:${DEFAULT_APP_PORT}` as const;
export const DEFAULT_LOOPBACK_ORIGIN =
  `http://${LOOPBACK_IPV4}:${DEFAULT_APP_PORT}` as const;
export const DEFAULT_COMPANION_DAEMON_ORIGIN =
  `http://${LOOPBACK_IPV4}:${DEFAULT_COMPANION_DAEMON_PORT}` as const;
export const DEFAULT_COMPANION_HEALTH_URL =
  `${DEFAULT_COMPANION_DAEMON_ORIGIN}/health` as const;
export const DEFAULT_SERVE_LOCAL_ORIGIN_URL =
  `http://${LOOPBACK_IPV4}:${DEFAULT_SERVE_LOCAL_PORT}` as const;
export const DEFAULT_LOCAL_REGISTRY_ORIGIN =
  `http://${LOOPBACK_IPV4}:${DEFAULT_LOCAL_REGISTRY_PORT}` as const;

export function isValidTcpPort(port: number): boolean {
  return Number.isInteger(port) && port >= TCP_PORT_MIN && port <= TCP_PORT_MAX;
}

export function resolvePortFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  fallback: number = DEFAULT_APP_PORT,
): number {
  const parsed = Number(env.PORT);
  if (isValidTcpPort(parsed)) {
    return parsed;
  }
  const defaultAppPort = Number(env.DEFAULT_APP_PORT);
  if (isValidTcpPort(defaultAppPort)) {
    return defaultAppPort;
  }
  return fallback;
}
