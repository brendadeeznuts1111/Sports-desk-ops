/**
 * @file f402_replay_proxy.ts
 * @description Replay proxy server for `F402_REPLAY_PROXY_URL` transport clients.
 *
 * Forwards manager-API requests from a host whose egress IP the portal edge
 * currently rejects (direct 403 on `/cloud/api/*` — verified 2026-12-13
 * across Bun FetchSession and in-page Chrome fetch; page loads and login
 * still pass). Run this on the alternate-egress host (VPS) and point the
 * daemon at it over an SSH tunnel:
 *
 *   # on the proxy host (token env 0600, never committed):
 *   F402_REPLAY_PROXY_TOKEN=… bun scripts/f402_replay_proxy.ts
 *   # on the daemon host:
 *   ssh -L 8795:127.0.0.1:8795 <proxy-host>
 *   F402_REPLAY_PROXY_URL=http://127.0.0.1:8795  (daemon env file)
 *
 * The proxy token rides in `x-replay-proxy-token` alongside the upstream
 * session cookie/bearer the transport already sends; it is stripped before
 * forwarding and never reaches the portal. Upstreams are allowlisted to
 * the Fantasy402 HTTPS hosts, methods to GET/POST, redirects are passed
 * through manual (never followed into credential stripping).
 */

import { timingSafeEqual } from "node:crypto";

export const REPLAY_PROXY_TOKEN_HEADER = "x-replay-proxy-token";
export const REPLAY_PROXY_UPSTREAM_HEADER = "x-f402-upstream";
export const REPLAY_PROXY_DEFAULT_PORT = 8795;
export const REPLAY_PROXY_ALLOWED_HOSTS: readonly string[] = [
  "www.fantasy402.com",
  "fantasy402.com",
];

/** Minimal fetch face (Bun 1.4.5's `typeof fetch` also requires `preconnect`). */
export type ReplayFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface ReplayProxyDeps {
  readonly token: string;
  readonly fetchImpl?: ReplayFetch;
  readonly allowedHosts?: readonly string[];
}

function tokenMatches(candidate: string | null, expected: string): boolean {
  if (candidate === null) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseAllowedUpstream(
  raw: string | null,
  allowedHosts: readonly string[] = REPLAY_PROXY_ALLOWED_HOSTS,
): URL | null {
  if (raw === null || raw === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // ignore: a malformed upstream header is rejected by returning null (400 below)
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (!allowedHosts.includes(url.hostname.toLowerCase())) return null;
  return url;
}

const STRIPPED_REQUEST_HEADERS: readonly string[] = [
  "host",
  "content-length",
  REPLAY_PROXY_TOKEN_HEADER,
  REPLAY_PROXY_UPSTREAM_HEADER,
];

export async function handleReplayProxyRequest(
  req: Request,
  deps: ReplayProxyDeps,
): Promise<Response> {
  if (!tokenMatches(req.headers.get(REPLAY_PROXY_TOKEN_HEADER), deps.token)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  if (req.method !== "GET" && req.method !== "POST") {
    return Response.json({ error: "method not allowed" }, { status: 405 });
  }
  const upstream = parseAllowedUpstream(
    req.headers.get(REPLAY_PROXY_UPSTREAM_HEADER),
    deps.allowedHosts,
  );
  if (upstream === null) {
    return Response.json({ error: "upstream not allowed" }, { status: 400 });
  }

  const headers = new Headers();
  for (const [name, value] of req.headers) {
    if (!STRIPPED_REQUEST_HEADERS.includes(name.toLowerCase())) {
      headers.set(name, value);
    }
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const init: RequestInit = {
    method: req.method,
    headers,
    redirect: "manual",
  };
  if (req.method !== "GET") {
    init.body = new Uint8Array(await req.arrayBuffer());
  }
  const upstreamResponse = await fetchImpl(upstream, init);
  const responseHeaders = new Headers();
  for (const [name, value] of upstreamResponse.headers) {
    const lower = name.toLowerCase();
    // The body below is the already-decompressed bytes; forwarding the
    // upstream content-encoding would make clients decompress twice.
    if (
      lower !== "content-length" &&
      lower !== "transfer-encoding" &&
      lower !== "content-encoding"
    ) {
      responseHeaders.set(name, value);
    }
  }
  return new Response(await upstreamResponse.arrayBuffer(), {
    status: upstreamResponse.status,
    headers: responseHeaders,
  });
}

export function replayProxyConfigFromEnv(env: NodeJS.ProcessEnv): {
  readonly token: string;
  readonly hostname: string;
  readonly port: number;
} {
  const token = (env.F402_REPLAY_PROXY_TOKEN ?? "").trim();
  if (token.length < 16) {
    throw new Error(
      "f402_replay_proxy: F402_REPLAY_PROXY_TOKEN must be set (min 16 chars) in the proxy host env",
    );
  }
  const rawPort = Number(
    env.F402_REPLAY_PROXY_PORT ?? REPLAY_PROXY_DEFAULT_PORT,
  );
  if (!Number.isSafeInteger(rawPort) || rawPort < 1 || rawPort > 65_535) {
    throw new Error(
      "f402_replay_proxy: F402_REPLAY_PROXY_PORT must be 1..65535",
    );
  }
  return {
    token,
    hostname: (env.F402_REPLAY_PROXY_HOST ?? "127.0.0.1").trim() || "127.0.0.1",
    port: rawPort,
  };
}

if (import.meta.main) {
  const config = replayProxyConfigFromEnv(Bun.env);
  Bun.serve({
    hostname: config.hostname,
    port: config.port,
    maxRequestBodySize: 1 << 20,
    fetch: (req) => handleReplayProxyRequest(req, { token: config.token }),
  });
  console.log(
    `[f402-replay-proxy] listening on ${config.hostname}:${config.port} (token-auth, allowlist=${REPLAY_PROXY_ALLOWED_HOSTS.join(",")})`,
  );
}
