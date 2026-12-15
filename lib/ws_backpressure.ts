/**
 * @file ws_backpressure.ts
 * @description One backpressure policy for the `Bun.serve` websocket servers (live-bets gateway,
 * webview bridge hub).
 *
 * Measured on Bun 1.4.4 with a client that never reads: `ws.send` returns `-1` once the buffer is
 * building up, then `0` (message dropped, connection left open) past `backpressureLimit`. The same
 * holds for `server.publish`, and `closeOnBackpressureLimit` defaults to `false`, so a lagging
 * subscriber silently misses frames and the page desyncs without any signal. A closed socket is
 * recoverable (the client reconnects and resubscribes); a silent gap is not.
 */
import type { ServerWebSocketSendStatus } from "bun";
import { WsSendStatus } from "./ws_send_status.ts";
import { stripDisplayAnsi } from "./terminal_format.ts";

/** Per-connection buffer cap. Frames are small JSON, so 1 MiB is many seconds of a stalled reader. */
export const WS_BACKPRESSURE_LIMIT_BYTES = 1024 * 1024;

/** RFC 6455 "unexpected condition"; the close reason clients can log and reconnect on. */
export const WS_CLOSE_BACKPRESSURE = 1011;

/**
 * `Bun.serve` websocket options that close a connection at the cap instead of dropping its
 * `server.publish` frames. Spread into the `websocket` handler object.
 */
export const WS_BACKPRESSURE_OPTIONS = {
  backpressureLimit: WS_BACKPRESSURE_LIMIT_BYTES,
  closeOnBackpressureLimit: true,
} as const;

/** The slice of `ServerWebSocket` the writer needs. */
export type WsFrameSocket = {
  send: (frame: string) => ServerWebSocketSendStatus;
  close: (code?: number, reason?: string) => void;
};

/**
 * Send one frame and close the socket when it was not delivered cleanly.
 *
 * `send` returns bytes sent (`> 0`), `-1` for backpressure and `0` for a dropped message; `0` is
 * also the result of an empty payload, which is a delivery, so it is excluded. Returns whether the
 * frame went out without backpressure.
 */
export function sendFrameOrClose(
  socket: WsFrameSocket,
  frame: string,
): boolean {
  const status: ServerWebSocketSendStatus = socket.send(frame);
  if (WsSendStatus.isClean(status, frame === "")) return true;
  socket.close(WS_CLOSE_BACKPRESSURE, "backpressure");
  return false;
}

function stripControlChars(input: string): string {
  const noAnsi = stripDisplayAnsi(input);
  let out = "";
  for (let i = 0; i < noAnsi.length; i += 1) {
    const code = noAnsi.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += " ";
    } else {
      out += noAnsi[i];
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

const MAX_WS_ERROR_CODE_LEN = 64;
const MAX_WS_ERROR_TEXT_LEN = 256;

function truncateWsText(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input;
  if (maxLen <= 1) return "…".slice(0, Math.max(0, maxLen));
  let cut = maxLen - 1;
  // Avoid splitting a UTF-16 surrogate pair across the truncation boundary.
  const prev = input.charCodeAt(cut - 1);
  const next = input.charCodeAt(cut);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    cut -= 1;
  }
  return `${input.slice(0, cut)}…`;
}

const SECRET_PARAM_NAME_RE =
  /^(?:ticket|token|access_token|refresh_token|api[_-]?key|sig|signature|x-amz-[a-z-]+)$/i;
const SECRET_KV_RE =
  /\b(ticket|token|access_token|refresh_token|api[_-]?key|sig|signature|x-amz-[a-z-]+)=(?!<redacted>(?=[\s&'",;)>]|$))([^\s&'",;)>]+)/gi;
const SECRET_HEADER_RE =
  /\b(x-api-key|x-auth-token)\s*:\s*(?!<redacted>(?=[\s'",;)>]|$))([^\s'",;)>]+)/gi;
const COOKIE_HEADER_RE =
  /\b(set-cookie|cookie)\s*:\s*(?!<redacted>(?=[\s'",;)>]|$))(?:(?:[^\s'",;)>]+=[^\s'",;)>]*|httponly|secure|partitioned);\s*)*[^\s'",;)>]+/gi;
const AUTH_HEADER_SCHEME_RE =
  /\b((?:proxy-)?authorization)\s*:\s*(?!<redacted>(?=[\s'",;)>]|$))(?:token\s+[^\s'",;)>]+|digest\s+(?:[a-z0-9_-]+=(?:"[^"]*"|[^\s'",;)>]+)(?:,\s*)?)+)/gi;
/** Canonical live-bets / bridge relay channel slug contract shared by gateway and URL classifier. */
export const WS_RELAY_CHANNEL_PATTERN = /^[a-z0-9-]{1,32}$/;

function hasUnsafeWsUrlChars(input: string): boolean {
  if (input.length === 0 || input !== input.trim() || input.includes("\\")) {
    return true;
  }
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

const REMOTE_WS_PROTOCOL_PATTERN = new URLPattern({ protocol: "ws{s}?" });
const RELAY_WS_ENDPOINT_PATTERN = new URLPattern({
  protocol: "ws{s}?",
  pathname: "/ws/:channel",
});
const API_LIVE_BETS_ENDPOINT_PATTERN = new URLPattern({
  protocol: "ws{s}?",
  pathname: "/api/live-bets",
});
const PPM_SOCKETIO_ENDPOINT_PATTERN = new URLPattern({
  protocol: "ws{s}?",
  pathname: "/socket.io/",
});

function redactUrlSecrets(text: string): string {
  const scrubbedUrls = text.replace(
    /((?:wss?(?:\+unix)?|https?)):\/\/[^\s'")<>]+/gi,
    (candidate: string) => {
      const parsed = URL.parse(candidate);
      if (parsed !== null) {
        parsed.username = "";
        parsed.password = "";
        parsed.search = "";
        parsed.hash = "";
        const beforeQuery = candidate.split(/[?#]/, 1)[0] ?? candidate;
        return parsed
          .toString()
          .replace(/\/$/, (slash) => (beforeQuery.endsWith("/") ? slash : ""));
      }
      const schemeEnd = candidate.indexOf("://") + 3;
      const scheme = candidate.slice(0, schemeEnd);
      const rest = candidate.slice(schemeEnd).split(/[?#]/, 1)[0] ?? "";
      const at = rest.lastIndexOf("@");
      return `${scheme}${at >= 0 ? rest.slice(at + 1) : rest}`;
    },
  );
  return scrubbedUrls
    .replace(
      /\b(bearer|basic)\s+(?!<redacted>(?=[\s'",;)>]|$))[^\s'",;)>]+/gi,
      "$1 <redacted>",
    )
    .replace(AUTH_HEADER_SCHEME_RE, "$1: <redacted>")
    .replace(SECRET_HEADER_RE, "$1: <redacted>")
    .replace(COOKIE_HEADER_RE, "$1: <redacted>")
    .replace(SECRET_KV_RE, "$1=<redacted>");
}

/**
 * Strips userinfo, fragments, and secret-bearing query params from a WebSocket URL
 * while keeping benign params (e.g. Socket.IO `?EIO=4&transport=websocket`).
 */
export function sanitizeWsUrl(rawUrl: string): string {
  const parsed = URL.parse(rawUrl);
  if (parsed === null) {
    return sanitizeWsText(rawUrl);
  }
  parsed.username = "";
  parsed.password = "";
  parsed.hash = "";
  const toDelete: string[] = [];
  for (const key of parsed.searchParams.keys()) {
    if (SECRET_PARAM_NAME_RE.test(key)) {
      toDelete.push(key);
    }
  }
  for (const key of toDelete) {
    parsed.searchParams.delete(key);
  }
  return parsed.toString();
}

export function sanitizeWsText(
  input: string,
  maxLen = MAX_WS_ERROR_TEXT_LEN,
): string {
  // Strip ANSI/control chars before URL redaction so escape sequences cannot break scheme matching.
  return truncateWsText(redactUrlSecrets(stripControlChars(input)), maxLen);
}

/** Parsed, redacted fields extracted from a WebSocket `error` event. */
export interface ParsedWsOpenError {
  readonly code: string | undefined;
  readonly message: string;
}

/** Shape a WebSocket error listener sees (a DOM `Event`, or the mock event a feed passes). */
export interface WsErrorEventLike {
  readonly message?: unknown;
  readonly error?: unknown;
}

/** Extracts sanitized, length-capped `code` and `message` from a WebSocket error event. */
export function parseWsOpenError(
  event: Event | WsErrorEventLike,
): ParsedWsOpenError {
  const errEvent = event as WsErrorEventLike;
  const errObj = errEvent.error as { readonly code?: unknown } | undefined;
  const rawCode =
    typeof errObj?.code === "string" && errObj.code.length > 0
      ? sanitizeWsText(errObj.code, MAX_WS_ERROR_CODE_LEN)
      : "";
  const rawMessage =
    typeof errEvent.message === "string" ? errEvent.message : "";
  return {
    code: rawCode.length > 0 ? rawCode : undefined,
    message: sanitizeWsText(rawMessage),
  };
}

/** Rejects control/whitespace/backslash smuggling, `ws+unix:` / `wss+unix:`, and non-WebSocket schemes. */
export function assertRemoteBridgeWsUrl(rawUrl: string): URL {
  if (hasUnsafeWsUrlChars(rawUrl)) {
    throw new Error(
      "bridge ws url must not contain control chars, backslashes, or edge whitespace",
    );
  }
  const parsed = URL.parse(rawUrl);
  if (parsed === null) {
    throw new Error("bridge ws url is invalid");
  }
  if (!REMOTE_WS_PROTOCOL_PATTERN.test(parsed.href)) {
    throw new Error(
      `bridge ws url must use ws: or wss: (got ${parsed.protocol})`,
    );
  }
  if (parsed.hostname.length === 0) {
    throw new Error("bridge ws url is missing a hostname");
  }
  return parsed;
}

/** Discriminated classification of a validated remote WebSocket URL via `URLPattern`. */
export type BridgeWsEndpoint =
  | {
      readonly kind: "relay_ws";
      readonly channel: string;
      readonly url: URL;
      readonly sanitizedUrl: string;
    }
  | {
      readonly kind: "api_live_bets";
      readonly url: URL;
      readonly sanitizedUrl: string;
    }
  | {
      readonly kind: "ppm_socketio";
      readonly url: URL;
      readonly sanitizedUrl: string;
    }
  | {
      readonly kind: "custom";
      readonly url: URL;
      readonly sanitizedUrl: string;
    };

/** Classifies a remote `ws:`/`wss:` URL using `URL.parse()` and `URLPattern`, or returns `null`. */
export function matchBridgeWsEndpoint(rawUrl: string): BridgeWsEndpoint | null {
  let url: URL;
  try {
    url = assertRemoteBridgeWsUrl(rawUrl);
  } catch {
    // ignore: a non-matching or invalid bridge URL classifies as null for the caller to reject
    return null;
  }
  const sanitizedUrl = sanitizeWsUrl(url.href);
  const relayMatch = RELAY_WS_ENDPOINT_PATTERN.exec(url.href);
  const channel = relayMatch?.pathname.groups.channel;
  if (typeof channel === "string" && WS_RELAY_CHANNEL_PATTERN.test(channel)) {
    return { kind: "relay_ws", channel, url, sanitizedUrl };
  }
  if (API_LIVE_BETS_ENDPOINT_PATTERN.test(url.href)) {
    return { kind: "api_live_bets", url, sanitizedUrl };
  }
  if (PPM_SOCKETIO_ENDPOINT_PATTERN.test(url.href)) {
    return { kind: "ppm_socketio", url, sanitizedUrl };
  }
  return { kind: "custom", url, sanitizedUrl };
}

/** Formats a WebSocket error event using `event.error?.code` and sanitized `event.message`. */
export function formatBridgeWsOpenError(event: Event): string {
  const { code, message } = parseWsOpenError(event);
  if (code !== undefined && message.length > 0) {
    return `bridge ws open failed (${code}): ${message}`;
  }
  if (code !== undefined) {
    return `bridge ws open failed (${code})`;
  }
  if (message.length > 0) {
    return `bridge ws open failed: ${message}`;
  }
  return "bridge ws open failed";
}

/** Formats a WebSocket close event with code, cleanliness, and sanitized reason. */
export function formatBridgeWsCloseError(event: CloseEvent): string {
  const reason = sanitizeWsText(event.reason);
  const detail = `code=${event.code}, wasClean=${event.wasClean}`;
  return reason.length > 0
    ? `bridge ws closed (${detail}): ${reason}`
    : `bridge ws closed (${detail})`;
}
