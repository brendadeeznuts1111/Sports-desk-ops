/**
 * @file src/mcp_linepros_stream.ts
 * @description Session-bound Streamable HTTP (`2025-03-26`) MCP server exposing a
 * zero-allocation Struct-of-Arrays (SoA) ring buffer over LinePros / Buckeye 2
 * bet-history TSV rows (`ppm.sportswidgets.pro`).
 *
 * Layers:
 *   1. Redacted session handle (`createRedactedLineProsSession`): stores cookie/JWT in a
 *      closure-backed WeakMap so `Object.keys`, `JSON.stringify`, and `Bun.inspect` never leak it.
 *   2. Fixed-capacity SoA `BetHistoryRing`: TypedArray columns + open-addressing `Int32Array`
 *      index deduping `(betGroup, betId)` so `calcTime` re-grades update existing slots in place
 *      with zero `Map`/`Set` allocations on the hot row path.
 *   3. Streamable HTTP transport (`POST`/`GET`/`DELETE /mcp`, `POST /ingest`, `GET /healthz`):
 *      `Mcp-Session-Id` per-client cursors, `resources/list`, `resources/subscribe`,
 *      `resources/unsubscribe`, `resources/read` (TSV & NDJSON), `tail_bet_history` tool
 *      (`structuredContent` + text), `Origin` DNS-rebinding guard, optional constant-time Bearer
 *      auth on `POST /ingest`, `413` body cap, `202` notifications, and SSE backpressure.
 *
 * Note: upstream ingestion enters via `onUpstreamBetRow(tsvLine, cols)` or the local
 * `POST /ingest` relay (browser extension / CDP / clipboard TSV). This module does not initiate
 * live network calls to `ppm.sportswidgets.pro` on import.
 */

import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createZstdDecompress, zstdDecompressSync } from "node:zlib";

export const LINEPROS_WIRE_VERSION = "1.0.0" as const;
export const LINEPROS_PROTOCOL_VERSION = "2025-03-26" as const;
export const LINEPROS_RING_SLOTS = 16_384 as const;
export const LINEPROS_QUEUE_CAPACITY = 256 as const;
export const LINEPROS_MAX_BODY_BYTES = 4_194_304 as const;
export const LINEPROS_MAX_WS_CONNECTIONS = 64 as const;

/**
 * `Bun.unsafe.memoryFootprint()` (bytes retained per JSC heap accounting) — small, observable
 * diagnostics for `/healthz` and the memoryPressure log line. Typed via types/bun_unsafe.d.ts
 * (bun-types 1.4.5 omits Bun.unsafe) and degrades to null rather than throwing.
 */
export function lineprosMemoryFootprintBytes(): number | null {
  try {
    return typeof Bun.unsafe?.memoryFootprint === "function"
      ? Bun.unsafe.memoryFootprint()
      : null;
  } catch {
    return null;
  }
}
const MAX_AGENT_BUCKETS = 512;
const MAX_PLAYER_BUCKETS = 4_096;
const MAX_IP_BUCKETS = 2_048;
const IPV4_MEMO_TABLE_SIZE = 4_096;
const IPV4_MEMO_MAX_ENTRIES = 2_048;
const MAX_UINT32 = 0xffff_ffff;
const MIN_INT32 = -2_147_483_648;
const MAX_INT32 = 2_147_483_647;
const MAX_POWER_OF_TWO_INPUT = 0x4000_0000;
const MAX_ENV_INT = 1_048_576;
let ipMaskHmacKey: Uint8Array = randomBytes(32);
export const LINEPROS_DEFAULT_SNAPSHOT_PATH =
  "scratch/linepros-snapshots/latest.jsonl.zst" as const;
export const LINEPROS_DEFAULT_SNAPSHOT_INTERVAL_MS = 60_000 as const;
export const LINEPROS_DEFAULT_SNAPSHOT_KEEP = 3 as const;
export const LINEPROS_DEFAULT_SNAPSHOT_LEVEL = 3 as const;
const SNAPSHOT_MAX_COMPRESSED_BYTES = 33_554_432;
const SNAPSHOT_MAX_DECOMPRESSED_BYTES = 67_108_864;
// 8 KiB cap. Current _meta is <1 KiB; headroom covers a future ML-DSA-65
// signature (3,309 B raw / ~4.4 KB base64) if signed manifests are ever adopted.
// Re-check if additional fields land.
const SNAPSHOT_MAX_HEADER_BYTES = 8_192;
const SNAPSHOT_FORMAT = 1 as const;
const SNAPSHOT_VERSION = 1 as const;

export class SnapshotCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotCorruptError";
  }
}

export interface SnapshotMeta {
  readonly format: 1;
  readonly version: 1;
  readonly rows: number;
  readonly uncompressedBytes: number;
  readonly crc32: string;
  readonly saltFingerprint: string;
  readonly writtenAt: string;
}

export interface LineProsSnapshotHealth {
  readonly path: string;
  readonly format: number;
  readonly version: number;
  readonly lastRows: number;
  readonly lastCompressedBytes: number;
  readonly lastUncompressedBytes: number;
  readonly lastRatio: number;
  readonly lastCrc32: string | null;
  readonly saltFingerprint: string;
  readonly saltMismatch: boolean;
  readonly lastWriteAt: string | null;
  readonly ageMs: number | null;
  readonly intervalMs: number;
  readonly tickMs: number | null;
  readonly tickInFlight: boolean;
  readonly errorCount: number;
  readonly lastError: string | null;
  readonly retained: number;
}

/** Configure the 32+ byte HMAC-SHA256 key used by `maskIpPrefixHash()` (call before ingest). */
export function setLineProsIpMaskKey(key: Uint8Array): void {
  if (key.byteLength < 32) {
    throw new Error("IP mask HMAC key must be at least 32 bytes");
  }
  ipMaskHmacKey = Uint8Array.from(key);
}

/** Compute fixed-width 8-char lowercase CRC-32 hex (`>>> 0` + `padStart(8, "0")`). */
function crc32Hex(data: string | Uint8Array): string {
  return (Bun.hash.crc32(data) >>> 0).toString(16).padStart(8, "0");
}

/** Return non-cryptographic fixed-width 16-char `xxHash64` hex fingerprint of the active IP-mask HMAC key. */
export function getLineProsIpMaskSaltFingerprint(): string {
  return Bun.hash.xxHash64(ipMaskHmacKey).toString(16).padStart(16, "0");
}
export const LINEPROS_SSE_RETRY_MS = 3_000 as const;
export const LINEPROS_SSE_HEARTBEAT_MS = 15_000 as const;

export const ERR_DOD_WIRE_VERSION = "ERR_DOD_WIRE_VERSION" as const;
export const ERR_OPS_QUEUE_FULL = "ERR_OPS_QUEUE_FULL" as const;

export const LINEPROS_STREAM_URI =
  "linepros://buckeye2/events/bet-history/live" as const;
export const LINEPROS_STREAM_NDJSON_URI =
  "linepros://buckeye2/events/bet-history/live.ndjson" as const;

/** Active view filter parameters aligned with `ppm.sportswidgets.pro` `bet-history`. */
export const LINEPROS_UPSTREAM_FILTER_QUERY =
  "minVolume=0&maxTimeUntilScore=0&dateFilterBy=logTime" as const;

export type LineProsSessionId = string & {
  readonly __brand: "LineProsSessionId";
};
export type McpSessionId = string & { readonly __brand: "McpSessionId" };
export type BetHistoryFormat = "tsv" | "ndjson";
export type BetStatusLabel =
  "pending" | "win" | "lose" | "cancel" | "push" | "half_win" | "half_lose";

export interface BetStatusCounts {
  readonly pending: number;
  readonly win: number;
  readonly lose: number;
  readonly cancel: number;
  readonly push: number;
  readonly half_win: number;
  readonly half_lose: number;
}

const BET_STATUS_VALUES: readonly BetStatusLabel[] = [
  "pending",
  "win",
  "lose",
  "cancel",
  "push",
  "half_win",
  "half_lose",
];

const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");
const ALLOWED_STREAM_URIS = new Set<string>([
  LINEPROS_STREAM_URI,
  LINEPROS_STREAM_NDJSON_URI,
]);

// ============================================================================
// 1. Redacted upstream session wrapper (zero secret property exposure)
// ============================================================================

const sessionSecretStore = new WeakMap<LineProsSessionHandle, string>();

export interface LineProsSessionHandle {
  readonly account: string;
  readonly source: string;
  readonly configured: true;
  readCookieHeader(): string;
  toJSON(): {
    readonly account: string;
    readonly source: string;
    readonly configured: true;
  };
  readonly [INSPECT_CUSTOM]: () => string;
}

/**
 * Wrap a LinePros cookie/JWT string so it is never enumerable, never JSON-serialized,
 * and never printed by `Bun.inspect`.
 */
export function createRedactedLineProsSession(
  cookieHeader: string,
  meta: { readonly account: string; readonly source: string },
): LineProsSessionHandle {
  const trimmed = cookieHeader.trim();
  if (trimmed === "") {
    throw new Error("LinePros session cookie/JWT must be non-empty");
  }
  const handle: LineProsSessionHandle = {
    account: meta.account,
    source: meta.source,
    configured: true,
    readCookieHeader(): string {
      return sessionSecretStore.get(handle) ?? "";
    },
    toJSON() {
      return {
        account: meta.account,
        source: meta.source,
        configured: true,
      };
    },
    [INSPECT_CUSTOM]() {
      return `LineProsSessionHandle(account=${meta.account}, source=${meta.source}, redacted)`;
    },
  };
  sessionSecretStore.set(handle, trimmed);
  return handle;
}

// ============================================================================
// 2. Zero-allocation SoA ring buffer with (betGroup, betId) dedupe
// ============================================================================

export function encodeBetStatus(raw: string): number {
  switch (
    raw
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_")
  ) {
    case "win":
      return 1;
    case "lose":
      return 2;
    case "cancel":
      return 3;
    case "push":
      return 4;
    case "half_win":
      return 5;
    case "half_lose":
      return 6;
    default:
      return 0;
  }
}

export function decodeBetStatus(code: number): BetStatusLabel {
  switch (code) {
    case 1:
      return "win";
    case 2:
      return "lose";
    case 3:
      return "cancel";
    case 4:
      return "push";
    case 5:
      return "half_win";
    case 6:
      return "half_lose";
    default:
      return "pending";
  }
}

function isFreePlayCell(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const trimmed = raw.trim().toLowerCase();
  if (
    trimmed === "" ||
    trimmed === "-" ||
    trimmed === "—" ||
    trimmed === "0" ||
    trimmed === "false" ||
    trimmed === "no" ||
    trimmed === "none"
  ) {
    return 0;
  }
  return 1;
}

function nextPowerOfTwo(n: number): number {
  if (!Number.isInteger(n) || n < 0 || n > MAX_POWER_OF_TWO_INPUT) {
    throw new Error(`nextPowerOfTwo input out of bounds: ${n}`);
  }
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function hashLabel(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function hashBetKey(group: number, id: number): number {
  let h =
    Math.imul(group ^ 0x9e3779b1, 0x85ebca6b) ^
    Math.imul(id ^ 0xc2b2ae35, 0x27d4eb2f);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return h >>> 0;
}

export interface TsvColumnMap {
  readonly betGroup: number;
  readonly betId: number;
  readonly ticketId: number;
  readonly status: number;
  readonly risk: number;
  readonly toWin: number;
  readonly result: number;
  readonly eventId: number;
  readonly agent: number;
  readonly player: number;
  readonly ip: number;
  readonly freeBet: number;
  readonly minCols: number;
}

/** Default fixed layout matching legacy 15-column LinePros TSV rows. */
export const DEFAULT_TSV_COLUMN_MAP: TsvColumnMap = {
  betGroup: 0,
  betId: 1,
  ticketId: 2,
  player: 3,
  agent: 4,
  status: 6,
  risk: 8,
  toWin: 9,
  result: 11,
  eventId: 14,
  ip: -1,
  freeBet: -1,
  minCols: 15,
};

const IPV6_HEXTET_RE = /^[0-9a-f]{1,4}$/;
const MASKED_IPV4_RE =
  /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){2}\.0\/24#[0-9a-f]{8}$/;
const MASKED_IPV6_RE =
  /^[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,2}::\/48#[0-9a-f]{8}$/;
const SCRUB_IPV6_RE =
  /\[([0-9a-fA-F:.]{2,45})\]|(?<![0-9a-fA-F:])([0-9a-fA-F:]{1,39}:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:]{2,39})(\/48#[0-9a-f]{8})?(?![0-9a-fA-F:])/g;
const SCRUB_IPV4_RE =
  /(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(\/24#[0-9a-f]{8})?(?![\d.])/g;

function hmacIpHash(canonical: string): string {
  return createHmac("sha256", ipMaskHmacKey)
    .update(canonical, "utf8")
    .digest("hex")
    .slice(0, 8);
}

function expandIpv6Groups(ip: string): string[] | null {
  const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  if (!bare.includes(":")) return null;
  const halves = bare.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right =
    halves.length === 2 && halves[1] !== "" ? halves[1]!.split(":") : [];
  if (
    !left.every((g) => IPV6_HEXTET_RE.test(g)) ||
    !right.every((g) => IPV6_HEXTET_RE.test(g))
  ) {
    return null;
  }
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<string>(missing).fill("0"), ...right];
}

function parseIpv4Octets(
  ip: string,
): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isIpv4EmbeddedIpv6(candidate: string): boolean {
  const bare =
    candidate.startsWith("[") && candidate.endsWith("]")
      ? candidate.slice(1, -1)
      : candidate;
  const lastColon = bare.lastIndexOf(":");
  if (lastColon === -1) return false;
  const tail = bare.slice(lastColon + 1);
  if (parseIpv4Octets(tail) === null) return false;
  const head =
    lastColon > 0 && bare[lastColon - 1] === ":"
      ? bare.slice(0, lastColon + 1)
      : bare.slice(0, lastColon);
  const halves = head.split("::");
  if (halves.length > 2) return false;
  if (halves.length === 1) {
    const groups = head.split(":");
    return groups.length === 6 && groups.every((g) => IPV6_HEXTET_RE.test(g));
  }
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right = halves[1] === "" ? [] : halves[1]!.split(":");
  if (
    !left.every((g) => IPV6_HEXTET_RE.test(g)) ||
    !right.every((g) => IPV6_HEXTET_RE.test(g))
  ) {
    return false;
  }
  return left.length + right.length <= 5;
}

/** Return true if `value` is already a canonical `/24#<8-hex>` or `/48#<8-hex>` mask. */
export function isMaskedIpPrefixHash(value: string): boolean {
  const trimmed = value.trim();
  if (MASKED_IPV4_RE.test(trimmed)) {
    const slash = trimmed.indexOf("/");
    return parseIpv4Octets(trimmed.slice(0, slash)) !== null;
  }
  return MASKED_IPV6_RE.test(trimmed);
}

/**
 * Mask a raw IP to `/24#<8-hex hmac-sha256>` (IPv4) or `/48#<8-hex hmac-sha256>` (IPv6)
 * using a process-local CSPRNG key. Valid pre-masked strings pass through unchanged so
 * relays can mask before egress.
 */
export function maskIpPrefixHash(rawIp: string | undefined): string | null {
  const ip = (rawIp ?? "").trim();
  if (ip === "") return null;
  if (isMaskedIpPrefixHash(ip)) return ip;
  const v4 = parseIpv4Octets(ip);
  if (v4 !== null) {
    const hash = hmacIpHash(`${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`);
    return `${v4[0]}.${v4[1]}.${v4[2]}.0/24#${hash}`;
  }
  const v6 = expandIpv6Groups(ip.toLowerCase());
  if (v6 !== null) {
    const canonical = v6.map((g) => g.replace(/^0+/, "") || "0").join(":");
    const prefix = v6
      .slice(0, 3)
      .map((g) => g.replace(/^0+/, "") || "0")
      .join(":");
    const hash = hmacIpHash(canonical);
    return `${prefix}::/48#${hash}`;
  }
  return null;
}

function scrubRawIpLiterals(input: string): string {
  if (!input.includes(".") && !input.includes(":")) return input;
  let out = input;
  if (out.includes("::") || out.indexOf(":") !== out.lastIndexOf(":")) {
    out = out.replace(
      SCRUB_IPV6_RE,
      (
        match,
        bracketed: string | undefined,
        bare: string | undefined,
        suffix: string | undefined,
      ) => {
        if (bracketed !== undefined) {
          const lower = bracketed.toLowerCase();
          if (expandIpv6Groups(lower) !== null) {
            return `[${maskIpPrefixHash(lower) ?? "[REDACTED_IP]"}]`;
          }
          if (isIpv4EmbeddedIpv6(lower)) return "[REDACTED_IP]";
          return match;
        }
        if (bare === undefined) return match;
        if (suffix !== undefined && isMaskedIpPrefixHash(bare + suffix)) {
          return match;
        }
        const lower = bare.toLowerCase();
        if (expandIpv6Groups(lower) !== null) {
          return (maskIpPrefixHash(lower) ?? "[REDACTED_IP]") + (suffix ?? "");
        }
        if (isIpv4EmbeddedIpv6(lower)) return "[REDACTED_IP]";
        return match;
      },
    );
  }
  if (out.includes(".")) {
    out = out.replace(
      SCRUB_IPV4_RE,
      (match, addr: string, suffix: string | undefined) => {
        if (suffix !== undefined && isMaskedIpPrefixHash(addr + suffix)) {
          return match;
        }
        if (parseIpv4Octets(addr) !== null) {
          return (maskIpPrefixHash(addr) ?? "[REDACTED_IP]") + (suffix ?? "");
        }
        return match;
      },
    );
  }
  return out;
}

export interface StructuredBetRow {
  readonly betGroup: number | string;
  readonly betId: number | string;
  readonly ticketId: number | string;
  readonly eventId: number | string;
  readonly status: string;
  readonly riskCents?: number;
  readonly risk?: number | string;
  readonly toWinCents?: number;
  readonly toWin?: number | string;
  readonly resultCents?: number;
  readonly result?: number | string;
  readonly groupResultCents?: number | null;
  readonly player?: string;
  readonly agent?: string;
  readonly freeBet?: string | boolean;
  readonly freePlay?: boolean;
  readonly ip?: string;
  readonly ipMasked?: string;
  readonly raw?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStructuredBetRowCandidate(
  value: unknown,
): value is StructuredBetRow {
  return isPlainObject(value) && "betGroup" in value && "betId" in value;
}

type CentsBounds = "uint32" | "int32";

function isValidCents(value: number, bounds: CentsBounds): boolean {
  if (!Number.isInteger(value)) return false;
  return bounds === "uint32"
    ? value >= 0 && value <= MAX_UINT32
    : value >= MIN_INT32 && value <= MAX_INT32;
}

function parseUintValue(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 0 && raw <= MAX_UINT32 ? raw : null;
  }
  if (typeof raw === "string") return parseUintCell(raw);
  return null;
}

function parseStructuredCents(
  centsRaw: unknown,
  moneyRaw: unknown,
  allowEmpty: boolean,
  bounds: CentsBounds = "int32",
): number | null {
  if (centsRaw !== undefined) {
    if (typeof centsRaw !== "number" || !isValidCents(centsRaw, bounds)) {
      return null;
    }
    return centsRaw === 0 ? 0 : centsRaw;
  }
  if (typeof moneyRaw === "number") {
    if (!Number.isFinite(moneyRaw)) return null;
    const cents = Math.round(moneyRaw * 100);
    if (!isValidCents(cents, bounds)) return null;
    return cents === 0 ? 0 : cents;
  }
  if (typeof moneyRaw === "string") {
    return parseMoneyCents(moneyRaw, allowEmpty, bounds);
  }
  return allowEmpty ? 0 : null;
}

function packIpv4(v4: readonly [number, number, number, number]): number {
  return ((v4[0] << 24) | (v4[1] << 16) | (v4[2] << 8) | v4[3]) >>> 0;
}

function normalizeHeaderCell(cell: string): string {
  return cell
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function findHeaderIndex(
  normalized: readonly string[],
  candidates: readonly string[],
): number {
  for (const candidate of candidates) {
    const idx = normalized.indexOf(candidate);
    if (idx !== -1) return idx;
  }
  return -1;
}

/**
 * Derive column indices from a TSV header row (works for 15-column, 22-column,
 * or reordered LinePros exports). Returns `null` if any required column is missing.
 */
export function resolveTsvColumnMap(
  headerCols: readonly string[],
): TsvColumnMap | null {
  const norm = headerCols.map(normalizeHeaderCell);
  const betGroup = findHeaderIndex(norm, ["betgroup", "betgroupid"]);
  const betId = findHeaderIndex(norm, ["betid", "id"]);
  const ticketId = findHeaderIndex(norm, [
    "ticket",
    "ticketid",
    "ticketno",
    "ticketnumber",
  ]);
  const status = findHeaderIndex(norm, ["status", "state", "betstate"]);
  const risk = findHeaderIndex(norm, [
    "bet",
    "risk",
    "wager",
    "stake",
    "betamount",
    "riskamount",
  ]);
  const toWin = findHeaderIndex(norm, ["towin", "towinamount", "potentialwin"]);
  const result = findHeaderIndex(norm, [
    "result",
    "resultamount",
    "profit",
    "pnl",
    "net",
  ]);
  const eventId = findHeaderIndex(norm, ["eventid"]);
  const agent = findHeaderIndex(norm, ["agent", "agentname"]);
  const player = findHeaderIndex(norm, [
    "player",
    "playername",
    "username",
    "login",
  ]);
  const ip = findHeaderIndex(norm, ["ip", "ipaddress", "clientip", "remoteip"]);
  const freeBet = findHeaderIndex(norm, [
    "freebet",
    "freeplay",
    "isfreebet",
    "bonusbet",
  ]);

  const required = [
    betGroup,
    betId,
    ticketId,
    status,
    risk,
    toWin,
    result,
    eventId,
  ];
  if (required.some((idx) => idx === -1)) return null;
  return {
    betGroup,
    betId,
    ticketId,
    status,
    risk,
    toWin,
    result,
    eventId,
    agent,
    player,
    ip,
    freeBet,
    minCols: Math.max(...required) + 1,
  };
}

function parseUintCell(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const cleaned = raw.trim().replaceAll(",", "");
  if (cleaned === "") return null;
  const num = Number(cleaned);
  if (!Number.isInteger(num) || num < 0 || num > MAX_UINT32) return null;
  return num;
}

/** Parse currency cells like `"110.00"`, `"$1,250.50"`, `"(45.00)"`, or optional empty `result`. */
export function parseMoneyCents(
  raw: string | undefined,
  allowEmpty = false,
  bounds: CentsBounds = "int32",
): number | null {
  if (raw === undefined) return allowEmpty ? 0 : null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "-" || trimmed === "—") {
    return allowEmpty ? 0 : null;
  }
  const parenNeg = trimmed.startsWith("(") && trimmed.endsWith(")");
  const inner = parenNeg ? trimmed.slice(1, -1) : trimmed;
  const cleaned = inner.replace(/[$,\s]/g, "");
  if (cleaned === "") return allowEmpty ? 0 : null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  const signed = parenNeg ? -Math.abs(num) : num;
  const cents = Math.round(signed * 100);
  if (!isValidCents(cents, bounds)) return null;
  return cents === 0 ? 0 : cents;
}

export interface RingSummaryOptions {
  readonly status?: BetStatusLabel | undefined;
  readonly eventId?: number | undefined;
  readonly agent?: string | undefined;
  readonly topK?: number | undefined;
}

export interface RingEventRollup {
  readonly eventId: number;
  readonly rows: number;
  readonly riskCents: number;
  readonly toWinCents: number;
  readonly resultCents: number;
}

export interface RingAgentRollup {
  readonly agent: string;
  readonly rows: number;
  readonly riskCents: number;
  readonly toWinCents: number;
  readonly resultCents: number;
}

export interface RingCompoundedTicketSummary {
  readonly coveredTickets: number;
  readonly missingTickets: number;
  readonly gradedToWinCents: number;
  readonly pendingToWinCents: number;
  readonly gradedResultCents: number;
  readonly gradedHouseProfitCents: number;
  readonly singleLegGradedHouseProfitCents: number;
  readonly multiLegGradedHouseProfitCents: number;
}

export interface RingTicketSummary {
  readonly total: number;
  readonly graded: number;
  readonly pending: number;
  readonly singleLegTicketCount: number;
  readonly multiLegTicketCount: number;
  readonly riskCents: number;
  readonly cashRiskCents: number;
  readonly freePlayRiskCents: number;
  readonly gradedRiskCents: number;
  readonly gradedCashRiskCents: number;
  readonly gradedFreePlayRiskCents: number;
  readonly pendingRiskCents: number;
  readonly pendingCashRiskCents: number;
  readonly pendingFreePlayRiskCents: number;
  readonly singleLegToWinCents: number;
  readonly singleLegResultCents: number;
  readonly singleLegGradedToWinCents: number;
  readonly singleLegGradedResultCents: number;
  readonly singleLegGradedHouseProfitCents: number;
  readonly singleLegPendingToWinCents: number;
  readonly compoundedMultiLegPayout: null;
  readonly compoundedTickets: RingCompoundedTicketSummary | null;
  readonly statusCounts: BetStatusCounts;
}

export interface RingSummary {
  readonly uniqueRows: number;
  readonly matchedRows: number;
  readonly writeSeq: number;
  readonly updates: number;
  readonly evictions: number;
  readonly riskCents: number;
  readonly cashRiskCents: number;
  readonly freePlayRiskCents: number;
  readonly toWinCents: number;
  readonly resultCents: number;
  readonly statusCounts: BetStatusCounts;
  readonly tickets: RingTicketSummary;
  readonly topEvents: readonly RingEventRollup[];
  readonly topAgents: readonly RingAgentRollup[];
}

export interface SyndicateCorrelationOptions {
  readonly minPlayers?: number | undefined;
  readonly minRows?: number | undefined;
  readonly eventId?: number | undefined;
  readonly topK?: number | undefined;
}

export interface SyndicateIpCluster {
  readonly ipMasked: string;
  readonly rows: number;
  readonly distinctPlayers: number;
  readonly distinctAgents: number;
  readonly distinctEvents: number;
  readonly riskCents: number;
  readonly toWinCents: number;
  readonly resultCents: number;
  readonly players: readonly string[];
  readonly agents: readonly string[];
  readonly eventIds: readonly number[];
}

export interface SyndicateCorrelationReport {
  readonly uniqueRows: number;
  readonly rowsWithMaskedIp: number;
  readonly flaggedClusters: number;
  readonly minPlayers: number;
  readonly minRows: number;
  readonly clusters: readonly SyndicateIpCluster[];
}

export type RingPushResult =
  | {
      readonly ok: true;
      readonly seq: number;
      readonly slot: number;
      readonly updated: boolean;
      readonly version: number;
    }
  | { readonly ok: false; readonly error: string };

export interface RingReadResult {
  readonly nextSeq: number;
  readonly count: number;
  readonly text: string;
}

export interface RingStats {
  readonly capacity: number;
  readonly uniqueRows: number;
  readonly writeSeq: number;
  readonly updates: number;
  readonly evictions: number;
}

export interface RingMemoryCost {
  readonly typedArrayBytes: number;
  readonly rawTsvBytes: number;
  readonly labelTableBytes: number;
  readonly totalBytes: number;
}

/**
 * Fixed-capacity Struct-of-Arrays store with zero `Map`/`Set` allocations on push/read.
 * Deduplicates by `(betGroup, betId)` via an open-addressing `Int32Array` table with
 * backward-shift deletion so `calcTime` re-grades update existing slots in place.
 */
export class BetHistoryRing {
  readonly capacity: number;
  readonly betGroup: Uint32Array;
  readonly betId: Uint32Array;
  readonly ticketId: Uint32Array;
  readonly eventId: Uint32Array;
  readonly riskCents: Uint32Array;
  readonly toWinCents: Int32Array;
  readonly resultCents: Int32Array;
  readonly groupResultCents: Int32Array;
  readonly hasGroupResult: Uint8Array;
  readonly status: Uint8Array;
  readonly freePlay: Uint8Array;
  readonly slotValid: Uint8Array;
  readonly slotVersion: Uint32Array;
  readonly slotSeq: Float64Array;
  readonly agentIds: Uint16Array;
  readonly playerIds: Uint16Array;
  readonly ipBucketIds: Uint16Array;
  readonly rawTsvLines: string[];

  private readonly table: Int32Array;
  private readonly tableMask: number;
  private readonly agentNames: string[] = [""];
  private readonly agentIndex = new Uint16Array(
    nextPowerOfTwo(MAX_AGENT_BUCKETS * 2),
  );
  private readonly playerNames: string[] = [""];
  private readonly playerIndex = new Uint16Array(
    nextPowerOfTwo(MAX_PLAYER_BUCKETS * 2),
  );
  private readonly ipLabels: string[] = [""];
  private readonly ipIndex = new Uint16Array(
    nextPowerOfTwo(MAX_IP_BUCKETS * 2),
  );
  private summaryArena: {
    readonly eventMask: number;
    readonly statusBuckets: Uint32Array;
    readonly ticketStatusBuckets: Uint32Array;
    readonly eventTable: Int32Array;
    readonly evPosUsed: Int32Array;
    readonly evIds: Uint32Array;
    readonly evRows: Uint32Array;
    readonly evRisk: Float64Array;
    readonly evToWin: Float64Array;
    readonly evResult: Float64Array;
    readonly bgTable: Int32Array;
    readonly bgPosUsed: Int32Array;
    readonly bgIds: Uint32Array;
    readonly bgStatusMask: Uint8Array;
    readonly bgLegCount: Uint32Array;
    readonly bgFreePlay: Uint8Array;
    readonly bgMatched: Uint8Array;
    readonly bgRisk: Float64Array;
    readonly bgToWin: Float64Array;
    readonly bgResult: Float64Array;
    readonly bgHasGroupResult: Uint8Array;
    readonly bgGroupResult: Float64Array;
    readonly bgGroupResultSeq: Float64Array;
    readonly agRows: Uint32Array;
    readonly agRisk: Float64Array;
    readonly agToWin: Float64Array;
    readonly agResult: Float64Array;
  } | null = null;
  private correlateArena: {
    readonly pairMask: number;
    readonly ipRows: Uint32Array;
    readonly ipRisk: Float64Array;
    readonly ipToWin: Float64Array;
    readonly ipResult: Float64Array;
    readonly ipDistinctPlayers: Uint32Array;
    readonly ipDistinctAgents: Uint32Array;
    readonly ipDistinctEvents: Uint32Array;
    readonly pTbl: Int32Array;
    readonly pPosUsed: Int32Array;
    readonly pIp: Uint32Array;
    readonly pVal: Uint32Array;
    readonly aTbl: Int32Array;
    readonly aPosUsed: Int32Array;
    readonly aIp: Uint32Array;
    readonly aVal: Uint32Array;
    readonly eTbl: Int32Array;
    readonly ePosUsed: Int32Array;
    readonly eIp: Uint32Array;
    readonly eVal: Uint32Array;
  } | null = null;
  private readonly ipv4MemoKey = new Uint32Array(IPV4_MEMO_TABLE_SIZE);
  private readonly ipv4MemoUsed = new Uint8Array(IPV4_MEMO_TABLE_SIZE);
  private readonly ipv4MemoBucket = new Uint16Array(IPV4_MEMO_TABLE_SIZE);
  readonly typedArrayBytes: number;
  private rawTsvBytes = 0;
  private labelTableBytes = 0;
  private ipv4MemoCount = 0;
  private nextSlot = 0;
  private uniqueRows = 0;
  private updateCount = 0;
  private evictionCount = 0;
  writeSeq = 0;

  constructor(capacity: number = LINEPROS_RING_SLOTS) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error("BetHistoryRing capacity must be a positive integer");
    }
    const tableSize = nextPowerOfTwo(capacity * 2);
    this.capacity = capacity;
    this.betGroup = new Uint32Array(capacity);
    this.betId = new Uint32Array(capacity);
    this.ticketId = new Uint32Array(capacity);
    this.eventId = new Uint32Array(capacity);
    this.riskCents = new Uint32Array(capacity);
    this.toWinCents = new Int32Array(capacity);
    this.resultCents = new Int32Array(capacity);
    this.groupResultCents = new Int32Array(capacity);
    this.hasGroupResult = new Uint8Array(capacity);
    this.status = new Uint8Array(capacity);
    this.freePlay = new Uint8Array(capacity);
    this.slotValid = new Uint8Array(capacity);
    this.slotVersion = new Uint32Array(capacity);
    this.slotSeq = new Float64Array(capacity);
    this.agentIds = new Uint16Array(capacity);
    this.playerIds = new Uint16Array(capacity);
    this.ipBucketIds = new Uint16Array(capacity);
    this.rawTsvLines = new Array<string>(capacity).fill("");

    this.table = new Int32Array(tableSize);
    this.table.fill(-1);
    this.tableMask = tableSize - 1;
    this.typedArrayBytes =
      this.betGroup.byteLength +
      this.betId.byteLength +
      this.ticketId.byteLength +
      this.eventId.byteLength +
      this.riskCents.byteLength +
      this.toWinCents.byteLength +
      this.resultCents.byteLength +
      this.groupResultCents.byteLength +
      this.hasGroupResult.byteLength +
      this.status.byteLength +
      this.freePlay.byteLength +
      this.slotValid.byteLength +
      this.slotVersion.byteLength +
      this.slotSeq.byteLength +
      this.agentIds.byteLength +
      this.playerIds.byteLength +
      this.ipBucketIds.byteLength +
      this.table.byteLength +
      this.ipv4MemoKey.byteLength +
      this.ipv4MemoUsed.byteLength +
      this.ipv4MemoBucket.byteLength +
      this.agentIndex.byteLength +
      this.playerIndex.byteLength +
      this.ipIndex.byteLength;
  }

  private findIndex(group: number, id: number): number {
    let pos = hashBetKey(group, id) & this.tableMask;
    while (true) {
      const slot = this.table[pos]!;
      if (slot === -1) return -1;
      if (this.betGroup[slot] === group && this.betId[slot] === id) {
        return pos;
      }
      pos = (pos + 1) & this.tableMask;
    }
  }

  private insertIndex(group: number, id: number, slot: number): void {
    let pos = hashBetKey(group, id) & this.tableMask;
    while (this.table[pos] !== -1) {
      pos = (pos + 1) & this.tableMask;
    }
    this.table[pos] = slot;
  }

  private deleteIndex(group: number, id: number): void {
    let pos = this.findIndex(group, id);
    if (pos === -1) return;
    this.table[pos] = -1;
    let cur = (pos + 1) & this.tableMask;
    while (this.table[cur] !== -1) {
      const slot = this.table[cur]!;
      const ideal =
        hashBetKey(this.betGroup[slot]!, this.betId[slot]!) & this.tableMask;
      if (((cur - ideal) & this.tableMask) >= ((cur - pos) & this.tableMask)) {
        this.table[pos] = slot;
        this.table[cur] = -1;
        pos = cur;
      }
      cur = (cur + 1) & this.tableMask;
    }
  }

  private findLabel(table: string[], index: Uint16Array, raw: string): number {
    const mask = index.length - 1;
    let pos = hashLabel(raw) & mask;
    while (true) {
      const id = index[pos]!;
      if (id === 0) return -1;
      if (table[id] === raw) return id;
      pos = (pos + 1) & mask;
    }
  }

  private internLabel(
    table: string[],
    index: Uint16Array,
    raw: string | undefined,
    maxBuckets: number,
  ): number {
    const trimmed = (raw ?? "").trim();
    if (trimmed === "") return 0;
    const mask = index.length - 1;
    let pos = hashLabel(trimmed) & mask;
    while (true) {
      const id = index[pos]!;
      if (id === 0) break;
      if (table[id] === trimmed) return id;
      pos = (pos + 1) & mask;
    }
    if (table.length < maxBuckets) {
      const newId = table.length;
      table.push(trimmed);
      index[pos] = newId;
      this.labelTableBytes += trimmed.length * 2;
      return newId;
    }
    if (table[maxBuckets] === undefined) {
      table[maxBuckets] = "OTHER";
      this.labelTableBytes += 10;
    }
    return maxBuckets;
  }

  private internAgent(raw: string | undefined): number {
    return this.internLabel(
      this.agentNames,
      this.agentIndex,
      raw,
      MAX_AGENT_BUCKETS,
    );
  }

  private resolveMaskedIpBucket(rawIp: string | undefined): {
    readonly bucketId: number;
    readonly masked: string | null;
  } {
    const trimmed = (rawIp ?? "").trim();
    if (trimmed === "") return { bucketId: 0, masked: null };
    if (isMaskedIpPrefixHash(trimmed)) {
      return {
        bucketId: this.internLabel(
          this.ipLabels,
          this.ipIndex,
          trimmed,
          MAX_IP_BUCKETS,
        ),
        masked: trimmed,
      };
    }
    const v4 = parseIpv4Octets(trimmed);
    if (v4 !== null) {
      const packed = packIpv4(v4);
      const mask = IPV4_MEMO_TABLE_SIZE - 1;
      let pos = hashBetKey(packed, 0) & mask;
      while (this.ipv4MemoUsed[pos] === 1) {
        if (this.ipv4MemoKey[pos] === packed) {
          const bucketId = this.ipv4MemoBucket[pos]!;
          return { bucketId, masked: this.ipLabels[bucketId] ?? null };
        }
        pos = (pos + 1) & mask;
      }
      const masked = maskIpPrefixHash(trimmed);
      if (masked === null) return { bucketId: 0, masked: null };
      const bucketId = this.internLabel(
        this.ipLabels,
        this.ipIndex,
        masked,
        MAX_IP_BUCKETS,
      );
      if (bucketId !== MAX_IP_BUCKETS) {
        if (this.ipv4MemoCount >= IPV4_MEMO_MAX_ENTRIES) {
          this.ipv4MemoUsed.fill(0);
          this.ipv4MemoCount = 0;
          pos = hashBetKey(packed, 0) & mask;
        }
        this.ipv4MemoUsed[pos] = 1;
        this.ipv4MemoKey[pos] = packed;
        this.ipv4MemoBucket[pos] = bucketId;
        this.ipv4MemoCount += 1;
      }
      return { bucketId, masked };
    }
    const masked = maskIpPrefixHash(trimmed);
    if (masked === null) return { bucketId: 0, masked: null };
    return {
      bucketId: this.internLabel(
        this.ipLabels,
        this.ipIndex,
        masked,
        MAX_IP_BUCKETS,
      ),
      masked,
    };
  }

  private commitRow(input: {
    readonly group: number;
    readonly id: number;
    readonly ticket: number;
    readonly event: number;
    readonly statusCode: number;
    readonly freePlayFlag: number;
    readonly riskCents: number;
    readonly toWinCents: number;
    readonly resultCents: number;
    readonly groupResultCents?: number | null;
    readonly agent: string | undefined;
    readonly player: string | undefined;
    readonly ipBucketId: number;
    readonly storedLine: string;
  }): RingPushResult {
    const existingPos = this.findIndex(input.group, input.id);
    let slot: number;
    let updated: boolean;

    if (existingPos !== -1) {
      slot = this.table[existingPos]!;
      updated = true;
      this.updateCount += 1;
      this.slotVersion[slot] = (this.slotVersion[slot]! + 1) >>> 0;
    } else {
      slot = this.nextSlot;
      this.nextSlot = (this.nextSlot + 1) % this.capacity;
      updated = false;
      if (this.slotValid[slot] === 1) {
        this.deleteIndex(this.betGroup[slot]!, this.betId[slot]!);
        this.evictionCount += 1;
      } else {
        this.slotValid[slot] = 1;
        this.uniqueRows += 1;
      }
      this.slotVersion[slot] = 1;
      this.betGroup[slot] = input.group;
      this.betId[slot] = input.id;
      this.insertIndex(input.group, input.id, slot);
    }

    this.writeSeq += 1;
    this.ticketId[slot] = input.ticket;
    this.status[slot] = input.statusCode;
    this.freePlay[slot] = input.freePlayFlag;
    this.riskCents[slot] = input.riskCents >>> 0;
    this.toWinCents[slot] = input.toWinCents | 0;
    this.resultCents[slot] = input.resultCents | 0;
    if (
      input.groupResultCents !== undefined &&
      input.groupResultCents !== null
    ) {
      this.hasGroupResult[slot] = 1;
      this.groupResultCents[slot] = input.groupResultCents | 0;
    } else {
      this.hasGroupResult[slot] = 0;
      this.groupResultCents[slot] = 0;
    }
    this.eventId[slot] = input.event;
    this.agentIds[slot] =
      input.agent !== undefined ? this.internAgent(input.agent) : 0;
    this.playerIds[slot] =
      input.player !== undefined
        ? this.internLabel(
            this.playerNames,
            this.playerIndex,
            input.player,
            MAX_PLAYER_BUCKETS,
          )
        : 0;
    this.ipBucketIds[slot] = input.ipBucketId;
    this.slotSeq[slot] = this.writeSeq;
    const prevLine = this.rawTsvLines[slot] ?? "";
    this.rawTsvBytes += (input.storedLine.length - prevLine.length) * 2;
    this.rawTsvLines[slot] = input.storedLine;

    return {
      ok: true,
      seq: this.writeSeq,
      slot,
      updated,
      version: this.slotVersion[slot]!,
    };
  }

  push(
    tsvLine: string,
    cols: readonly string[],
    columnMap: TsvColumnMap = DEFAULT_TSV_COLUMN_MAP,
  ): RingPushResult {
    if (cols.length < columnMap.minCols) {
      return {
        ok: false,
        error: `Expected at least ${columnMap.minCols} TSV columns, received ${cols.length}`,
      };
    }
    const group = parseUintCell(cols[columnMap.betGroup]);
    const id = parseUintCell(cols[columnMap.betId]);
    const ticket = parseUintCell(cols[columnMap.ticketId]);
    const riskCents = parseMoneyCents(cols[columnMap.risk], false, "uint32");
    const toWinCents = parseMoneyCents(cols[columnMap.toWin], false, "int32");
    const resultCents = parseMoneyCents(cols[columnMap.result], true, "int32");
    const event = parseUintCell(cols[columnMap.eventId]);
    if (
      group === null ||
      id === null ||
      ticket === null ||
      riskCents === null ||
      toWinCents === null ||
      resultCents === null ||
      event === null ||
      riskCents < 0
    ) {
      return {
        ok: false,
        error: "TSV row contains invalid or non-finite numeric field(s)",
      };
    }

    let ipBucketId = 0;
    let storedLine = tsvLine;
    if (columnMap.ip >= 0 && columnMap.ip < cols.length) {
      const rawCell = cols[columnMap.ip] ?? "";
      let sanitized: string[] | null = null;
      if (rawCell.trim() !== "") {
        const resolved = this.resolveMaskedIpBucket(rawCell);
        ipBucketId = resolved.bucketId;
        sanitized = cols.slice();
        sanitized[columnMap.ip] = resolved.masked ?? "[REDACTED_IP]";
      }
      for (let i = 0; i < cols.length; i += 1) {
        if (i === columnMap.ip) continue;
        const cell = cols[i] ?? "";
        const scrubbed = scrubRawIpLiterals(cell);
        if (scrubbed !== cell) {
          if (sanitized === null) sanitized = cols.slice();
          sanitized[i] = scrubbed;
        }
      }
      if (sanitized !== null) {
        storedLine = sanitized.join("\t");
      }
    } else {
      storedLine = scrubRawIpLiterals(tsvLine);
    }

    return this.commitRow({
      group,
      id,
      ticket,
      event,
      statusCode: encodeBetStatus(cols[columnMap.status] ?? ""),
      freePlayFlag:
        columnMap.freeBet >= 0 ? isFreePlayCell(cols[columnMap.freeBet]) : 0,
      riskCents,
      toWinCents,
      resultCents,
      agent: columnMap.agent >= 0 ? cols[columnMap.agent] : undefined,
      player: columnMap.player >= 0 ? cols[columnMap.player] : undefined,
      ipBucketId,
      storedLine,
    });
  }

  /**
   * Push a structured JSON delta row (exact decimal dollars or integer cents)
   * without DOM/TSV modal rounding. Raw IPs are masked and never stored.
   */
  pushStructured(row: StructuredBetRow): RingPushResult {
    const group = parseUintValue(row.betGroup);
    const id = parseUintValue(row.betId);
    const ticket = parseUintValue(row.ticketId);
    const event = parseUintValue(row.eventId);
    const riskCents = parseStructuredCents(
      row.riskCents,
      row.risk,
      false,
      "uint32",
    );
    const toWinCents = parseStructuredCents(
      row.toWinCents,
      row.toWin,
      false,
      "int32",
    );
    const resultCents = parseStructuredCents(
      row.resultCents,
      row.result,
      true,
      "int32",
    );
    let groupResultCents: number | null = null;
    if (row.groupResultCents !== undefined && row.groupResultCents !== null) {
      if (
        typeof row.groupResultCents !== "number" ||
        !isValidCents(row.groupResultCents, "int32")
      ) {
        return {
          ok: false,
          error: "Structured row contains invalid groupResultCents",
        };
      }
      groupResultCents = row.groupResultCents === 0 ? 0 : row.groupResultCents;
    }
    if (
      group === null ||
      id === null ||
      ticket === null ||
      event === null ||
      riskCents === null ||
      toWinCents === null ||
      resultCents === null ||
      riskCents < 0 ||
      typeof row.status !== "string"
    ) {
      return {
        ok: false,
        error: "Structured row contains invalid or missing required field(s)",
      };
    }

    const freePlayFlag =
      row.freePlay === true || row.freeBet === true
        ? 1
        : isFreePlayCell(
            typeof row.freeBet === "string" ? row.freeBet : undefined,
          );
    const ipCandidate =
      typeof row.ipMasked === "string" && row.ipMasked.trim() !== ""
        ? row.ipMasked
        : typeof row.ip === "string"
          ? row.ip
          : undefined;
    const resolvedIp = this.resolveMaskedIpBucket(ipCandidate);
    const ipDisplay =
      ipCandidate !== undefined && ipCandidate.trim() !== ""
        ? (resolvedIp.masked ?? "[REDACTED_IP]")
        : "";
    const statusCode = encodeBetStatus(row.status);
    const storedLine = [
      String(group),
      String(id),
      String(ticket),
      row.player ?? "",
      row.agent ?? "",
      decodeBetStatus(statusCode),
      (riskCents / 100).toFixed(2),
      (toWinCents / 100).toFixed(2),
      (resultCents / 100).toFixed(2),
      freePlayFlag === 1 ? "Free Play" : "-",
      String(event),
      ipDisplay,
    ].join("\t");

    return this.commitRow({
      group,
      id,
      ticket,
      event,
      statusCode,
      freePlayFlag,
      riskCents,
      toWinCents,
      resultCents,
      groupResultCents,
      agent: row.agent,
      player: row.player,
      ipBucketId: resolvedIp.bucketId,
      storedLine,
    });
  }

  /**
   * Zero-collection TypedArray correlation grouping active rows by masked IP prefix-hash
   * (`/24#hash` or `/48#hash`). Never stores or emits raw IPs.
   */
  correlateSyndicateActivity(
    options: SyndicateCorrelationOptions = {},
  ): SyndicateCorrelationReport {
    const minPlayers = Math.max(1, options.minPlayers ?? 2);
    const minRows = Math.max(1, options.minRows ?? 2);
    const filterEvent =
      options.eventId === undefined ? -1 : options.eventId >>> 0;
    const topK = Math.min(50, Math.max(1, options.topK ?? 10));

    const ipSlots = this.ipLabels.length;
    let arena = this.correlateArena;
    if (arena === null) {
      const ipCap = MAX_IP_BUCKETS + 1;
      const pairTableSize = nextPowerOfTwo(Math.max(32, this.capacity * 4));
      arena = {
        pairMask: pairTableSize - 1,
        ipRows: new Uint32Array(ipCap),
        ipRisk: new Float64Array(ipCap),
        ipToWin: new Float64Array(ipCap),
        ipResult: new Float64Array(ipCap),
        ipDistinctPlayers: new Uint32Array(ipCap),
        ipDistinctAgents: new Uint32Array(ipCap),
        ipDistinctEvents: new Uint32Array(ipCap),
        pTbl: new Int32Array(pairTableSize).fill(-1),
        pPosUsed: new Int32Array(this.capacity),
        pIp: new Uint32Array(this.capacity),
        pVal: new Uint32Array(this.capacity),
        aTbl: new Int32Array(pairTableSize).fill(-1),
        aPosUsed: new Int32Array(this.capacity),
        aIp: new Uint32Array(this.capacity),
        aVal: new Uint32Array(this.capacity),
        eTbl: new Int32Array(pairTableSize).fill(-1),
        ePosUsed: new Int32Array(this.capacity),
        eIp: new Uint32Array(this.capacity),
        eVal: new Uint32Array(this.capacity),
      };
      this.correlateArena = arena;
    }
    const {
      pairMask,
      ipRows,
      ipRisk,
      ipToWin,
      ipResult,
      ipDistinctPlayers,
      ipDistinctAgents,
      ipDistinctEvents,
      pTbl,
      pPosUsed,
      pIp,
      pVal,
      aTbl,
      aPosUsed,
      aIp,
      aVal,
      eTbl,
      ePosUsed,
      eIp,
      eVal,
    } = arena;
    const pairInsert = (
      tbl: Int32Array,
      posUsed: Int32Array,
      aArr: Uint32Array,
      bArr: Uint32Array,
      used: number,
      a: number,
      b: number,
    ): boolean => {
      let pos = hashBetKey(a, b) & pairMask;
      while (true) {
        const idx = tbl[pos]!;
        if (idx === -1) {
          tbl[pos] = used;
          posUsed[used] = pos;
          aArr[used] = a;
          bArr[used] = b;
          return true;
        }
        if (aArr[idx] === a && bArr[idx] === b) return false;
        pos = (pos + 1) & pairMask;
      }
    };

    let pUsed = 0;
    let aUsed = 0;
    let eUsed = 0;

    try {
      let rowsWithMaskedIp = 0;
      const scanLimit =
        this.evictionCount === 0 ? this.nextSlot : this.capacity;
      for (let s = 0; s < scanLimit; s += 1) {
        if (this.evictionCount !== 0 && this.slotValid[s] !== 1) continue;
        const ipId = this.ipBucketIds[s]!;
        if (ipId === 0 || ipId >= MAX_IP_BUCKETS || ipId >= ipSlots) continue;
        const ev = this.eventId[s]!;
        if (filterEvent !== -1 && ev !== filterEvent) continue;
        rowsWithMaskedIp += 1;
        const r = this.riskCents[s]!;
        const w = this.toWinCents[s]!;
        const res = this.resultCents[s]!;
        const pl = this.playerIds[s]!;
        const ag = this.agentIds[s]!;

        ipRows[ipId] = ipRows[ipId]! + 1;
        ipRisk[ipId] = ipRisk[ipId]! + r;
        ipToWin[ipId] = ipToWin[ipId]! + w;
        ipResult[ipId] = ipResult[ipId]! + res;

        if (pl > 0 && pairInsert(pTbl, pPosUsed, pIp, pVal, pUsed, ipId, pl)) {
          pUsed += 1;
          ipDistinctPlayers[ipId] = ipDistinctPlayers[ipId]! + 1;
        }
        if (ag > 0 && pairInsert(aTbl, aPosUsed, aIp, aVal, aUsed, ipId, ag)) {
          aUsed += 1;
          ipDistinctAgents[ipId] = ipDistinctAgents[ipId]! + 1;
        }
        if (pairInsert(eTbl, ePosUsed, eIp, eVal, eUsed, ipId, ev)) {
          eUsed += 1;
          ipDistinctEvents[ipId] = ipDistinctEvents[ipId]! + 1;
        }
      }

      const flaggedIds: number[] = [];
      const ipLimit = Math.min(ipSlots, MAX_IP_BUCKETS);
      for (let ipId = 1; ipId < ipLimit; ipId += 1) {
        if (
          ipRows[ipId]! >= minRows &&
          ipDistinctPlayers[ipId]! >= minPlayers
        ) {
          flaggedIds.push(ipId);
        }
      }
      flaggedIds.sort(
        (x, y) =>
          ipDistinctPlayers[y]! - ipDistinctPlayers[x]! ||
          ipRisk[y]! - ipRisk[x]!,
      );

      const clusters: SyndicateIpCluster[] = flaggedIds
        .slice(0, topK)
        .map((ipId) => {
          const players: string[] = [];
          for (let i = 0; i < pUsed; i += 1) {
            if (pIp[i] === ipId) {
              const name = this.playerNames[pVal[i]!];
              if (name !== undefined && name !== "") players.push(name);
            }
          }
          const agents: string[] = [];
          for (let i = 0; i < aUsed; i += 1) {
            if (aIp[i] === ipId) {
              const name = this.agentNames[aVal[i]!];
              if (name !== undefined && name !== "") agents.push(name);
            }
          }
          const eventIds: number[] = [];
          for (let i = 0; i < eUsed; i += 1) {
            if (eIp[i] === ipId) eventIds.push(eVal[i]!);
          }
          return {
            ipMasked: this.ipLabels[ipId]!,
            rows: ipRows[ipId]!,
            distinctPlayers: ipDistinctPlayers[ipId]!,
            distinctAgents: ipDistinctAgents[ipId]!,
            distinctEvents: ipDistinctEvents[ipId]!,
            riskCents: ipRisk[ipId]!,
            toWinCents: ipToWin[ipId]!,
            resultCents: ipResult[ipId]!,
            players,
            agents,
            eventIds,
          };
        });

      return {
        uniqueRows: this.uniqueRows,
        rowsWithMaskedIp,
        flaggedClusters: flaggedIds.length,
        minPlayers,
        minRows,
        clusters,
      };
    } finally {
      for (let i = 0; i < pUsed; i += 1) pTbl[pPosUsed[i]!] = -1;
      for (let i = 0; i < aUsed; i += 1) aTbl[aPosUsed[i]!] = -1;
      for (let i = 0; i < eUsed; i += 1) eTbl[ePosUsed[i]!] = -1;
      ipRows.fill(0, 0, ipSlots);
      ipRisk.fill(0, 0, ipSlots);
      ipToWin.fill(0, 0, ipSlots);
      ipResult.fill(0, 0, ipSlots);
      ipDistinctPlayers.fill(0, 0, ipSlots);
      ipDistinctAgents.fill(0, 0, ipSlots);
      ipDistinctEvents.fill(0, 0, ipSlots);
    }
  }

  /**
   * Zero-collection TypedArray rollup over active slots (no `Map`/`Set` allocations).
   */
  summarize(options: RingSummaryOptions = {}): RingSummary {
    const filterStatus =
      options.status === undefined ? -1 : encodeBetStatus(options.status);
    const filterEvent =
      options.eventId === undefined ? -1 : options.eventId >>> 0;
    let filterAgentId = -1;
    if (options.agent !== undefined && options.agent.trim() !== "") {
      const needle = options.agent.trim();
      filterAgentId = this.findLabel(this.agentNames, this.agentIndex, needle);
      if (filterAgentId === -1) {
        return {
          uniqueRows: this.uniqueRows,
          matchedRows: 0,
          writeSeq: this.writeSeq,
          updates: this.updateCount,
          evictions: this.evictionCount,
          riskCents: 0,
          cashRiskCents: 0,
          freePlayRiskCents: 0,
          toWinCents: 0,
          resultCents: 0,
          statusCounts: {
            pending: 0,
            win: 0,
            lose: 0,
            cancel: 0,
            push: 0,
            half_win: 0,
            half_lose: 0,
          },
          tickets: {
            total: 0,
            graded: 0,
            pending: 0,
            singleLegTicketCount: 0,
            multiLegTicketCount: 0,
            riskCents: 0,
            cashRiskCents: 0,
            freePlayRiskCents: 0,
            gradedRiskCents: 0,
            gradedCashRiskCents: 0,
            gradedFreePlayRiskCents: 0,
            pendingRiskCents: 0,
            pendingCashRiskCents: 0,
            pendingFreePlayRiskCents: 0,
            singleLegToWinCents: 0,
            singleLegResultCents: 0,
            singleLegGradedToWinCents: 0,
            singleLegGradedResultCents: 0,
            singleLegGradedHouseProfitCents: 0,
            singleLegPendingToWinCents: 0,
            compoundedMultiLegPayout: null,
            compoundedTickets: null,
            statusCounts: {
              pending: 0,
              win: 0,
              lose: 0,
              cancel: 0,
              push: 0,
              half_win: 0,
              half_lose: 0,
            },
          },
          topEvents: [],
          topAgents: [],
        };
      }
    }

    const topK = Math.min(50, Math.max(1, options.topK ?? 10));
    let arena = this.summaryArena;
    if (arena === null) {
      const eventTableSize = nextPowerOfTwo(Math.max(16, this.capacity * 2));
      const agCap = MAX_AGENT_BUCKETS + 1;
      arena = {
        eventMask: eventTableSize - 1,
        statusBuckets: new Uint32Array(7),
        ticketStatusBuckets: new Uint32Array(7),
        eventTable: new Int32Array(eventTableSize).fill(-1),
        evPosUsed: new Int32Array(this.capacity),
        evIds: new Uint32Array(this.capacity),
        evRows: new Uint32Array(this.capacity),
        evRisk: new Float64Array(this.capacity),
        evToWin: new Float64Array(this.capacity),
        evResult: new Float64Array(this.capacity),
        bgTable: new Int32Array(eventTableSize).fill(-1),
        bgPosUsed: new Int32Array(this.capacity),
        bgIds: new Uint32Array(this.capacity),
        bgStatusMask: new Uint8Array(this.capacity),
        bgLegCount: new Uint32Array(this.capacity),
        bgFreePlay: new Uint8Array(this.capacity),
        bgMatched: new Uint8Array(this.capacity),
        bgRisk: new Float64Array(this.capacity),
        bgToWin: new Float64Array(this.capacity),
        bgResult: new Float64Array(this.capacity),
        bgHasGroupResult: new Uint8Array(this.capacity),
        bgGroupResult: new Float64Array(this.capacity),
        bgGroupResultSeq: new Float64Array(this.capacity),
        agRows: new Uint32Array(agCap),
        agRisk: new Float64Array(agCap),
        agToWin: new Float64Array(agCap),
        agResult: new Float64Array(agCap),
      };
      this.summaryArena = arena;
    }
    const {
      eventMask,
      statusBuckets,
      ticketStatusBuckets,
      eventTable,
      evPosUsed,
      evIds,
      evRows,
      evRisk,
      evToWin,
      evResult,
      bgTable,
      bgPosUsed,
      bgIds,
      bgStatusMask,
      bgLegCount,
      bgFreePlay,
      bgMatched,
      bgRisk,
      bgToWin,
      bgResult,
      bgHasGroupResult,
      bgGroupResult,
      bgGroupResultSeq,
      agRows,
      agRisk,
      agToWin,
      agResult,
    } = arena;
    let evUsed = 0;
    let bgUsed = 0;
    const agentSlots = this.agentNames.length;

    let matchedRows = 0;
    let totalRisk = 0;
    let totalCashRisk = 0;
    let totalFreePlayRisk = 0;
    let totalToWin = 0;
    let totalResult = 0;
    let lastEvId = -1;
    let lastEvIdx = -1;

    try {
      const scanLimit =
        this.evictionCount === 0 ? this.nextSlot : this.capacity;
      for (let s = 0; s < scanLimit; s += 1) {
        if (this.evictionCount !== 0 && this.slotValid[s] !== 1) continue;
        const st = this.status[s]!;
        const ev = this.eventId[s]!;
        const ag = this.agentIds[s]!;
        const bg = this.betGroup[s]!;
        const fp = this.freePlay[s]!;
        const r = this.riskCents[s]!;
        const w = this.toWinCents[s]!;
        const res = this.resultCents[s]!;
        const hasGr = this.hasGroupResult[s]!;
        const gr = this.groupResultCents[s]!;
        const seq = this.slotSeq[s]!;
        const matchesFilter =
          (filterStatus === -1 || st === filterStatus) &&
          (filterEvent === -1 || ev === filterEvent) &&
          (filterAgentId === -1 || ag === filterAgentId);

        // Accumulate full-ring per-betGroup leg count and ticket status BEFORE filtering so
        // filtered views never misclassify a multi-leg parlay as single-leg or leak leg payouts.
        const stBit = st < 7 ? 1 << st : 0;
        let bgPos = hashBetKey(bg, 1) & eventMask;
        while (true) {
          const idx = bgTable[bgPos]!;
          if (idx === -1) {
            bgTable[bgPos] = bgUsed;
            bgPosUsed[bgUsed] = bgPos;
            bgIds[bgUsed] = bg;
            bgStatusMask[bgUsed] = stBit;
            bgLegCount[bgUsed] = 1;
            bgFreePlay[bgUsed] = fp;
            bgMatched[bgUsed] = matchesFilter ? 1 : 0;
            bgRisk[bgUsed] = r;
            bgToWin[bgUsed] = w;
            bgResult[bgUsed] = res;
            bgHasGroupResult[bgUsed] = hasGr;
            bgGroupResult[bgUsed] = hasGr === 1 ? gr : 0;
            bgGroupResultSeq[bgUsed] = hasGr === 1 ? seq : -1;
            bgUsed += 1;
            break;
          }
          if (bgIds[idx] === bg) {
            bgStatusMask[idx] = bgStatusMask[idx]! | stBit;
            bgLegCount[idx] = bgLegCount[idx]! + 1;
            bgFreePlay[idx] = bgFreePlay[idx]! | fp;
            if (hasGr === 1 && seq >= bgGroupResultSeq[idx]!) {
              bgHasGroupResult[idx] = 1;
              bgGroupResult[idx] = gr;
              bgGroupResultSeq[idx] = seq;
            }
            if (matchesFilter) bgMatched[idx] = 1;
            break;
          }
          bgPos = (bgPos + 1) & eventMask;
        }

        if (!matchesFilter) continue;

        matchedRows += 1;
        totalRisk += r;
        if (fp === 1) totalFreePlayRisk += r;
        else totalCashRisk += r;
        totalToWin += w;
        totalResult += res;
        if (st < 7) statusBuckets[st] = statusBuckets[st]! + 1;

        if (ev === lastEvId && lastEvIdx !== -1) {
          evRows[lastEvIdx] = evRows[lastEvIdx]! + 1;
          evRisk[lastEvIdx] = evRisk[lastEvIdx]! + r;
          evToWin[lastEvIdx] = evToWin[lastEvIdx]! + w;
          evResult[lastEvIdx] = evResult[lastEvIdx]! + res;
        } else {
          let pos = hashBetKey(ev, 0) & eventMask;
          while (true) {
            const idx = eventTable[pos]!;
            if (idx === -1) {
              eventTable[pos] = evUsed;
              evPosUsed[evUsed] = pos;
              evIds[evUsed] = ev;
              evRows[evUsed] = 1;
              evRisk[evUsed] = r;
              evToWin[evUsed] = w;
              evResult[evUsed] = res;
              lastEvId = ev;
              lastEvIdx = evUsed;
              evUsed += 1;
              break;
            }
            if (evIds[idx] === ev) {
              evRows[idx] = evRows[idx]! + 1;
              evRisk[idx] = evRisk[idx]! + r;
              evToWin[idx] = evToWin[idx]! + w;
              evResult[idx] = evResult[idx]! + res;
              lastEvId = ev;
              lastEvIdx = idx;
              break;
            }
            pos = (pos + 1) & eventMask;
          }
        }

        if (ag < agentSlots) {
          agRows[ag] = agRows[ag]! + 1;
          agRisk[ag] = agRisk[ag]! + r;
          agToWin[ag] = agToWin[ag]! + w;
          agResult[ag] = agResult[ag]! + res;
        }
      }

      let totalTickets = 0;
      let ticketRisk = 0;
      let ticketCashRisk = 0;
      let ticketFreePlayRisk = 0;
      let gradedRisk = 0;
      let gradedCashRisk = 0;
      let gradedFreePlayRisk = 0;
      let pendingRisk = 0;
      let pendingCashRisk = 0;
      let pendingFreePlayRisk = 0;
      let singleLegTickets = 0;
      let multiLegTickets = 0;
      let singleLegToWin = 0;
      let singleLegResult = 0;
      let singleLegGradedToWin = 0;
      let singleLegGradedResult = 0;
      let singleLegPendingToWin = 0;
      let gradedTickets = 0;
      let pendingTickets = 0;
      let compCovered = 0;
      let compMissing = 0;
      let compGradedToWin = 0;
      let compPendingToWin = 0;
      let compGradedResult = 0;
      let compSingleGradedResult = 0;
      let compMultiGradedResult = 0;

      for (let i = 0; i < bgUsed; i += 1) {
        if (bgMatched[i] !== 1) continue;
        totalTickets += 1;
        const flags = bgStatusMask[i]!;
        // Precedence: lose(4) > pending(1) > all-cancel(8) > half_lose(64) > half_win(32) > win(2) > push(16).
        const derived =
          (flags & 4) !== 0
            ? 2
            : (flags & 1) !== 0
              ? 0
              : flags === 8
                ? 3
                : (flags & 64) !== 0
                  ? 6
                  : (flags & 32) !== 0
                    ? 5
                    : (flags & 2) !== 0
                      ? 1
                      : (flags & 16) !== 0
                        ? 4
                        : 3;
        const r = bgRisk[i]!;
        const isFp = bgFreePlay[i] === 1;
        const isSingle = bgLegCount[i] === 1;
        ticketStatusBuckets[derived] = ticketStatusBuckets[derived]! + 1;
        ticketRisk += r;
        if (isFp) ticketFreePlayRisk += r;
        else ticketCashRisk += r;
        if (isSingle) {
          singleLegTickets += 1;
          singleLegToWin += bgToWin[i]!;
          singleLegResult += bgResult[i]!;
        } else {
          multiLegTickets += 1;
        }
        if (derived === 0) {
          pendingTickets += 1;
          pendingRisk += r;
          if (isFp) pendingFreePlayRisk += r;
          else pendingCashRisk += r;
          if (isSingle) singleLegPendingToWin += bgToWin[i]!;
          if (bgHasGroupResult[i] === 1) {
            compCovered += 1;
            compPendingToWin += bgToWin[i]!;
          } else {
            compMissing += 1;
          }
        } else {
          gradedTickets += 1;
          gradedRisk += r;
          if (isFp) gradedFreePlayRisk += r;
          else gradedCashRisk += r;
          if (isSingle) {
            singleLegGradedToWin += bgToWin[i]!;
            singleLegGradedResult += bgResult[i]!;
          }
          if (bgHasGroupResult[i] === 1) {
            const gr = bgGroupResult[i]!;
            compCovered += 1;
            compGradedToWin += bgToWin[i]!;
            compGradedResult += gr;
            if (isSingle) compSingleGradedResult += gr;
            else compMultiGradedResult += gr;
          } else {
            compMissing += 1;
          }
        }
      }

      const evOrder = new Array<number>(evUsed);
      for (let i = 0; i < evUsed; i += 1) evOrder[i] = i;
      evOrder.sort((a, b) => evRisk[b]! - evRisk[a]!);
      const topEvents: RingEventRollup[] = evOrder
        .slice(0, topK)
        .map((idx) => ({
          eventId: evIds[idx]!,
          rows: evRows[idx]!,
          riskCents: evRisk[idx]!,
          toWinCents: evToWin[idx]!,
          resultCents: evResult[idx]!,
        }));

      const agOrder: number[] = [];
      for (let i = 1; i < agentSlots; i += 1) {
        if (agRows[i]! > 0) agOrder.push(i);
      }
      agOrder.sort((a, b) => agRisk[b]! - agRisk[a]!);
      const topAgents: RingAgentRollup[] = agOrder
        .slice(0, topK)
        .map((idx) => ({
          agent: this.agentNames[idx]!,
          rows: agRows[idx]!,
          riskCents: agRisk[idx]!,
          toWinCents: agToWin[idx]!,
          resultCents: agResult[idx]!,
        }));

      return {
        uniqueRows: this.uniqueRows,
        matchedRows,
        writeSeq: this.writeSeq,
        updates: this.updateCount,
        evictions: this.evictionCount,
        riskCents: totalRisk,
        cashRiskCents: totalCashRisk,
        freePlayRiskCents: totalFreePlayRisk,
        toWinCents: totalToWin,
        resultCents: totalResult,
        statusCounts: {
          pending: statusBuckets[0]!,
          win: statusBuckets[1]!,
          lose: statusBuckets[2]!,
          cancel: statusBuckets[3]!,
          push: statusBuckets[4]!,
          half_win: statusBuckets[5]!,
          half_lose: statusBuckets[6]!,
        },
        tickets: {
          total: totalTickets,
          graded: gradedTickets,
          pending: pendingTickets,
          singleLegTicketCount: singleLegTickets,
          multiLegTicketCount: multiLegTickets,
          riskCents: ticketRisk,
          cashRiskCents: ticketCashRisk,
          freePlayRiskCents: ticketFreePlayRisk,
          gradedRiskCents: gradedRisk,
          gradedCashRiskCents: gradedCashRisk,
          gradedFreePlayRiskCents: gradedFreePlayRisk,
          pendingRiskCents: pendingRisk,
          pendingCashRiskCents: pendingCashRisk,
          pendingFreePlayRiskCents: pendingFreePlayRisk,
          singleLegToWinCents: singleLegToWin,
          singleLegResultCents: singleLegResult,
          singleLegGradedToWinCents: singleLegGradedToWin,
          singleLegGradedResultCents: singleLegGradedResult,
          singleLegGradedHouseProfitCents:
            singleLegGradedResult === 0 ? 0 : -singleLegGradedResult,
          singleLegPendingToWinCents: singleLegPendingToWin,
          compoundedMultiLegPayout: null,
          compoundedTickets:
            compCovered === 0
              ? null
              : {
                  coveredTickets: compCovered,
                  missingTickets: compMissing,
                  gradedToWinCents: compGradedToWin,
                  pendingToWinCents: compPendingToWin,
                  gradedResultCents: compGradedResult,
                  gradedHouseProfitCents:
                    compGradedResult === 0 ? 0 : -compGradedResult,
                  singleLegGradedHouseProfitCents:
                    compSingleGradedResult === 0 ? 0 : -compSingleGradedResult,
                  multiLegGradedHouseProfitCents:
                    compMultiGradedResult === 0 ? 0 : -compMultiGradedResult,
                },
          statusCounts: {
            pending: ticketStatusBuckets[0]!,
            win: ticketStatusBuckets[1]!,
            lose: ticketStatusBuckets[2]!,
            cancel: ticketStatusBuckets[3]!,
            push: ticketStatusBuckets[4]!,
            half_win: ticketStatusBuckets[5]!,
            half_lose: ticketStatusBuckets[6]!,
          },
        },
        topEvents,
        topAgents,
      };
    } finally {
      for (let i = 0; i < bgUsed; i += 1) bgTable[bgPosUsed[i]!] = -1;
      for (let i = 0; i < evUsed; i += 1) eventTable[evPosUsed[i]!] = -1;
      statusBuckets.fill(0);
      ticketStatusBuckets.fill(0);
      agRows.fill(0, 0, agentSlots);
      agRisk.fill(0, 0, agentSlots);
      agToWin.fill(0, 0, agentSlots);
      agResult.fill(0, 0, agentSlots);
    }
  }

  readSince(
    sinceSeq: number,
    format: BetHistoryFormat = "tsv",
    limit?: number,
  ): RingReadResult {
    const matchedSlots: number[] = [];
    for (let slot = 0; slot < this.capacity; slot += 1) {
      if (this.slotValid[slot] === 1 && this.slotSeq[slot]! > sinceSeq) {
        matchedSlots.push(slot);
      }
    }
    if (matchedSlots.length === 0) {
      return { nextSeq: this.writeSeq, count: 0, text: "" };
    }
    matchedSlots.sort((a, b) => this.slotSeq[a]! - this.slotSeq[b]!);
    const sliced =
      limit !== undefined && limit > 0 && matchedSlots.length > limit
        ? matchedSlots.slice(0, limit)
        : matchedSlots;
    const truncated = sliced.length < matchedSlots.length;
    const nextSeq = truncated
      ? this.slotSeq[sliced[sliced.length - 1]!]!
      : this.writeSeq;

    if (format === "ndjson") {
      const lines = new Array<string>(sliced.length);
      for (let i = 0; i < sliced.length; i += 1) {
        const s = sliced[i]!;
        lines[i] = JSON.stringify({
          seq: this.slotSeq[s],
          version: this.slotVersion[s],
          betGroup: this.betGroup[s],
          betId: this.betId[s],
          ticketId: this.ticketId[s],
          eventId: this.eventId[s],
          status: decodeBetStatus(this.status[s]!),
          freePlay: this.freePlay[s] === 1,
          riskCents: this.riskCents[s],
          toWinCents: this.toWinCents[s],
          resultCents: this.resultCents[s],
          ...(this.hasGroupResult[s] === 1
            ? { groupResultCents: this.groupResultCents[s] }
            : {}),
          raw: this.rawTsvLines[s],
        });
      }
      return { nextSeq, count: sliced.length, text: lines.join("\n") };
    }

    const lines = new Array<string>(sliced.length);
    for (let i = 0; i < sliced.length; i += 1) {
      lines[i] = this.rawTsvLines[sliced[i]!]!;
    }
    return { nextSeq, count: sliced.length, text: lines.join("\n") };
  }

  /** Export active rows in ascending sequence order with strictly masked IP labels only. */
  exportStructuredRows(): StructuredBetRow[] {
    const slots: number[] = [];
    for (let s = 0; s < this.capacity; s += 1) {
      if (this.slotValid[s] === 1) slots.push(s);
    }
    slots.sort((a, b) => this.slotSeq[a]! - this.slotSeq[b]!);
    const out: StructuredBetRow[] = new Array(slots.length);
    for (let i = 0; i < slots.length; i += 1) {
      const s = slots[i]!;
      const agentId = this.agentIds[s]!;
      const playerId = this.playerIds[s]!;
      const ipId = this.ipBucketIds[s]!;
      const agent = agentId > 0 ? this.agentNames[agentId] : undefined;
      const player = playerId > 0 ? this.playerNames[playerId] : undefined;
      const rawLabel =
        ipId > 0 && ipId < MAX_IP_BUCKETS ? this.ipLabels[ipId] : undefined;
      const ipMasked =
        rawLabel !== undefined && isMaskedIpPrefixHash(rawLabel)
          ? rawLabel
          : undefined;
      out[i] = {
        betGroup: this.betGroup[s]!,
        betId: this.betId[s]!,
        ticketId: this.ticketId[s]!,
        eventId: this.eventId[s]!,
        status: decodeBetStatus(this.status[s]!),
        freePlay: this.freePlay[s] === 1,
        riskCents: this.riskCents[s]!,
        toWinCents: this.toWinCents[s]!,
        resultCents: this.resultCents[s]!,
        ...(this.hasGroupResult[s] === 1
          ? { groupResultCents: this.groupResultCents[s]! }
          : {}),
        ...(agent !== undefined && agent !== "" ? { agent } : {}),
        ...(player !== undefined && player !== "" ? { player } : {}),
        ...(ipMasked !== undefined ? { ipMasked } : {}),
      };
    }
    return out;
  }

  stats(): RingStats {
    return {
      capacity: this.capacity,
      uniqueRows: this.uniqueRows,
      writeSeq: this.writeSeq,
      updates: this.updateCount,
      evictions: this.evictionCount,
    };
  }

  /** O(1) GC-style extra-memory estimate (mirrors bindgen `estimatedSize`). */
  estimatedSize(): number {
    return this.typedArrayBytes + this.rawTsvBytes + this.labelTableBytes;
  }

  /** O(1) memory breakdown across fixed TypedArrays, stored TSV lines, and interned labels. */
  memoryCost(): RingMemoryCost {
    return {
      typedArrayBytes: this.typedArrayBytes,
      rawTsvBytes: this.rawTsvBytes,
      labelTableBytes: this.labelTableBytes,
      totalBytes:
        this.typedArrayBytes + this.rawTsvBytes + this.labelTableBytes,
    };
  }
}

// ============================================================================
// 3. Session-bound MCP Streamable HTTP (`POST`/`GET`/`DELETE /mcp`) + SSE
// ============================================================================

interface ClientCursor {
  readonly sessionId: McpSessionId;
  lastSeq: number;
  subscribedUri: string | null;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  cleanupStream: (() => void) | null;
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: string | number | null;
  readonly method?: unknown;
  readonly params?: Record<string, unknown>;
}

export interface LineProsMcpStreamOptions {
  readonly capacity?: number;
  readonly maxSessions?: number;
  readonly maxBodyBytes?: number;
  readonly maxWsConnections?: number;
  readonly heartbeatMs?: number;
  readonly allowedOrigins?: { readonly has: (origin: string) => boolean };
  /**
   * Optional Origin allowlist specific to `POST /ingest` and `GET /ingest/ws`
   * (defaults to `allowedOrigins`; extend via `LINEPROS_INGEST_ORIGINS` only when opting in a relay origin).
   */
  readonly ingestAllowedOrigins?: { readonly has: (origin: string) => boolean };
  /** Optional Bearer token for `/ingest`, `/ingest/ws`, and auth-gated `/mcp` + `/healthz` (verified constant-time via SHA-256). */
  readonly ingestToken?: string | undefined;
  /** When true, `POST /ingest` and `GET /ingest/ws` fail closed with 401 if `ingestToken` is unset. */
  readonly requireIngestAuth?: boolean | undefined;
  /** When true (or on non-loopback hosts), `/mcp` and `/healthz` require Bearer auth and fail closed with 401. */
  readonly requireMcpAuth?: boolean | undefined;
  /** Bound listener hostname; prevents Host-header spoofing on `/debug/profile` when non-loopback. */
  readonly serverHostname?: string | undefined;
}

export interface IngestBatchResult {
  readonly ok: boolean;
  readonly accepted: number;
  readonly inserted: number;
  readonly updated: number;
  readonly rejected: number;
  readonly errors: readonly string[];
  readonly durationMs: number;
  readonly writeSeq: number;
  readonly ring: RingStats;
}

export interface IngestWsData {
  readonly authorized: true;
}

const MAX_INGEST_ERRORS = 20;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "localhost";
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyBearerToken(req: Request, expectedToken: string): boolean {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const presented = auth.slice(7).trim();
  if (presented === "") return false;
  return timingSafeEqual(sha256Digest(presented), sha256Digest(expectedToken));
}

function isTsvHeaderLine(cols: readonly string[]): boolean {
  const first = (cols[0] ?? "").trim().toLowerCase();
  return first === "bet group" || first === "betgroup";
}

export interface LineProsMcpStreamServer extends Disposable, AsyncDisposable {
  readonly ring: BetHistoryRing;
  handleRequest(req: Request): Promise<Response>;
  authorizeIngest(req: Request): Response | null;
  ingestWsPayload(payload: string): {
    readonly type: "ack" | "pong" | "error";
    readonly [key: string]: unknown;
  };
  onUpstreamBetRow(
    tsvLine: string,
    cols?: readonly string[],
    columnMap?: TsvColumnMap,
  ): RingPushResult;
  onUpstreamStructuredRow(row: StructuredBetRow): RingPushResult;
  readonly disposed: boolean;
  sessionCount(): number;
  closeAll(): void;
  setSnapshotMeta(
    meta: LineProsSnapshotHealth | (() => LineProsSnapshotHealth),
  ): void;
  dispose(): void;
  [Symbol.dispose](): void;
  [Symbol.asyncDispose](): Promise<void>;
}

function lazySessionId(): McpSessionId {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  ) as McpSessionId;
}

function jsonRpcError(
  status: number,
  code: number,
  message: string,
  id: string | number | null = null,
  headers?: Readonly<Record<string, string>>,
): Response {
  return Response.json(
    { jsonrpc: "2.0", id, error: { code, message } },
    { status, ...(headers === undefined ? {} : { headers }) },
  );
}

type LineProsToolName =
  "tail_bet_history" | "summarize_bet_history" | "correlate_syndicate_activity";

type ToolParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string };

interface LineProsToolCallResult {
  readonly isError: false;
  readonly structuredContent: unknown;
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
}

interface LineProsToolSpec {
  readonly name: LineProsToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
  readonly call: (
    ring: BetHistoryRing,
    cursor: ClientCursor,
    args: Record<string, unknown>,
  ) => ToolParseResult<LineProsToolCallResult>;
}

/** Validate `params.name` independently from tool lookup and argument validation. */
function parseToolName(
  params: Record<string, unknown> | undefined,
): ToolParseResult<string> {
  const raw = params?.["name"];
  if (typeof raw !== "string" || raw.trim() === "") {
    return {
      ok: false,
      message: 'Invalid params: tools/call requires a non-empty string "name"',
    };
  }
  return { ok: true, value: raw };
}

/** Validate `params.arguments` is omitted or a non-null plain object. */
function parseToolArgumentsObject(
  params: Record<string, unknown> | undefined,
): ToolParseResult<Record<string, unknown>> {
  const raw = params?.["arguments"];
  if (raw === undefined) return { ok: true, value: {} };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      message: 'Invalid params: tools/call "arguments" must be a JSON object',
    };
  }
  return { ok: true, value: raw as Record<string, unknown> };
}

function parseOptionalInt(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max?: number,
): ToolParseResult<number | undefined> {
  const raw = args[key];
  if (raw === undefined) return { ok: true, value: undefined };
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < min ||
    (max !== undefined && raw > max)
  ) {
    const range = max !== undefined ? `${min}..${max}` : `>= ${min}`;
    return {
      ok: false,
      message: `Invalid params: "${key}" must be an integer (${range})`,
    };
  }
  return { ok: true, value: raw };
}

function parseTailArgs(args: Record<string, unknown>): ToolParseResult<{
  readonly format: BetHistoryFormat;
  readonly limit: number | undefined;
  readonly peek: boolean;
}> {
  const rawFormat = args["format"];
  if (
    rawFormat !== undefined &&
    rawFormat !== "tsv" &&
    rawFormat !== "ndjson"
  ) {
    return {
      ok: false,
      message: 'Invalid params: "format" must be "tsv" or "ndjson"',
    };
  }
  const limit = parseOptionalInt(args, "limit", 1);
  if (!limit.ok) return limit;
  const rawPeek = args["peek"];
  if (rawPeek !== undefined && typeof rawPeek !== "boolean") {
    return {
      ok: false,
      message: 'Invalid params: "peek" must be a boolean',
    };
  }
  return {
    ok: true,
    value: {
      format: rawFormat ?? "tsv",
      limit: limit.value,
      peek: rawPeek ?? false,
    },
  };
}

function parseSummarizeArgs(args: Record<string, unknown>): ToolParseResult<{
  readonly status?: BetStatusLabel;
  readonly eventId?: number;
  readonly agent?: string;
  readonly topK?: number;
}> {
  const rawStatus = args["status"];
  if (
    rawStatus !== undefined &&
    (typeof rawStatus !== "string" ||
      !(BET_STATUS_VALUES as readonly string[]).includes(rawStatus))
  ) {
    return {
      ok: false,
      message: `Invalid params: "status" must be one of ${BET_STATUS_VALUES.join(", ")}`,
    };
  }
  const eventId = parseOptionalInt(args, "eventId", 0);
  if (!eventId.ok) return eventId;
  const rawAgent = args["agent"];
  if (
    rawAgent !== undefined &&
    (typeof rawAgent !== "string" || rawAgent.trim() === "")
  ) {
    return {
      ok: false,
      message: 'Invalid params: "agent" must be a non-empty string',
    };
  }
  const topK = parseOptionalInt(args, "topK", 1, 50);
  if (!topK.ok) return topK;
  return {
    ok: true,
    value: {
      ...(rawStatus === undefined
        ? {}
        : { status: rawStatus as BetStatusLabel }),
      ...(eventId.value === undefined ? {} : { eventId: eventId.value }),
      ...(rawAgent === undefined ? {} : { agent: rawAgent }),
      ...(topK.value === undefined ? {} : { topK: topK.value }),
    },
  };
}

function parseCorrelateArgs(args: Record<string, unknown>): ToolParseResult<{
  readonly minPlayers?: number;
  readonly minRows?: number;
  readonly eventId?: number;
  readonly topK?: number;
}> {
  const minPlayers = parseOptionalInt(args, "minPlayers", 1);
  if (!minPlayers.ok) return minPlayers;
  const minRows = parseOptionalInt(args, "minRows", 1);
  if (!minRows.ok) return minRows;
  const eventId = parseOptionalInt(args, "eventId", 0);
  if (!eventId.ok) return eventId;
  const topK = parseOptionalInt(args, "topK", 1, 50);
  if (!topK.ok) return topK;
  return {
    ok: true,
    value: {
      ...(minPlayers.value === undefined
        ? {}
        : { minPlayers: minPlayers.value }),
      ...(minRows.value === undefined ? {} : { minRows: minRows.value }),
      ...(eventId.value === undefined ? {} : { eventId: eventId.value }),
      ...(topK.value === undefined ? {} : { topK: topK.value }),
    },
  };
}

const LINEPROS_TOOL_REGISTRY: readonly LineProsToolSpec[] = [
  {
    name: "tail_bet_history",
    title: "Tail Buckeye 2 Bet History",
    description:
      "Read incremental bet-history deltas since this MCP session's last cursor (supports TSV or NDJSON).",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["tsv", "ndjson"] },
        limit: { type: "integer", minimum: 1 },
        peek: { type: "boolean" },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    call(ring, cursor, rawArgs) {
      const parsed = parseTailArgs(rawArgs);
      if (!parsed.ok) return parsed;
      const { format, limit, peek } = parsed.value;
      const { nextSeq, count, text } = ring.readSince(
        cursor.lastSeq,
        format,
        limit,
      );
      if (!peek) {
        cursor.lastSeq = nextSeq;
      }
      return {
        ok: true,
        value: {
          isError: false,
          structuredContent: {
            uri:
              format === "ndjson"
                ? LINEPROS_STREAM_NDJSON_URI
                : LINEPROS_STREAM_URI,
            format,
            count,
            nextSeq,
            updates: ring.stats().updates,
            text,
          },
          content: [{ type: "text", text }],
        },
      };
    },
  },
  {
    name: "summarize_bet_history",
    title: "Summarize Buckeye 2 Bet History",
    description:
      "Zero-collection TypedArray rollup over BetHistoryRing returning leg-grain and ticket-grain (betGroup-deduped) cash/free-play risk, single-leg To win/Result (null compounded multi-leg payout), half_win/half_lose status breakdown, and top Event Id / Agent exposures.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: [
            "pending",
            "win",
            "lose",
            "cancel",
            "push",
            "half_win",
            "half_lose",
          ],
        },
        eventId: { type: "integer", minimum: 0 },
        agent: { type: "string", minLength: 1 },
        topK: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    call(ring, _cursor, rawArgs) {
      const parsed = parseSummarizeArgs(rawArgs);
      if (!parsed.ok) return parsed;
      const summary = ring.summarize(parsed.value);
      return {
        ok: true,
        value: {
          isError: false,
          structuredContent: summary,
          content: [{ type: "text", text: JSON.stringify(summary) }],
        },
      };
    },
  },
  {
    name: "correlate_syndicate_activity",
    title: "Correlate Masked Shared-IP Activity",
    description:
      "Zero-collection TypedArray rollup over masked IP prefix-hash buckets (/24#hash or /48#hash) flagging shared IPs across distinct Player/Agent logins. Zero raw IP storage or output.",
    inputSchema: {
      type: "object",
      properties: {
        minPlayers: { type: "integer", minimum: 1 },
        minRows: { type: "integer", minimum: 1 },
        eventId: { type: "integer", minimum: 0 },
        topK: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    call(ring, _cursor, rawArgs) {
      const parsed = parseCorrelateArgs(rawArgs);
      if (!parsed.ok) return parsed;
      const report = ring.correlateSyndicateActivity(parsed.value);
      return {
        ok: true,
        value: {
          isError: false,
          structuredContent: report,
          content: [{ type: "text", text: JSON.stringify(report) }],
        },
      };
    },
  },
];

const LINEPROS_TOOL_BY_NAME: ReadonlyMap<string, LineProsToolSpec> = new Map(
  LINEPROS_TOOL_REGISTRY.map((spec) => [spec.name, spec]),
);

function resolveLineProsTool(name: string): LineProsToolSpec | undefined {
  return LINEPROS_TOOL_BY_NAME.get(name);
}

type BodyReadResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "too_large" };

async function readBodyWithLimit(
  req: Request,
  maxBodyBytes: number,
): Promise<BodyReadResult> {
  const declaredLenHeader = req.headers.get("content-length");
  if (declaredLenHeader !== null) {
    const declaredLen = Number(declaredLenHeader);
    if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
      await req.body?.cancel().catch(() => {});
      return { ok: false, reason: "too_large" };
    }
  }
  const body = req.body;
  if (body === null) {
    return { ok: true, text: "" };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBodyBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return { ok: true, text: "" };
  if (chunks.length === 1) {
    return { ok: true, text: new TextDecoder().decode(chunks[0]!) };
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(combined) };
}

function originAllowed(
  req: Request,
  allowedOrigins: { readonly has: (origin: string) => boolean } | undefined,
): boolean {
  if (allowedOrigins === undefined) return true;
  const origin = req.headers.get("origin");
  if (origin === null) return true;
  if (origin === "") return false;
  return allowedOrigins.has(origin);
}

function closeCursorStream(cursor: ClientCursor): void {
  const cleanup = cursor.cleanupStream;
  cursor.cleanupStream = null;
  cleanup?.();
  const ctrl = cursor.controller;
  cursor.controller = null;
  if (ctrl !== null) {
    try {
      ctrl.close();
    } catch {
      // already closed
    }
  }
}

export function createLineProsMcpStream(
  options: LineProsMcpStreamOptions = {},
): LineProsMcpStreamServer {
  const ring = new BetHistoryRing(options.capacity ?? LINEPROS_RING_SLOTS);
  const maxSessions = options.maxSessions ?? LINEPROS_QUEUE_CAPACITY;
  const maxBodyBytes = options.maxBodyBytes ?? LINEPROS_MAX_BODY_BYTES;
  const heartbeatMs = options.heartbeatMs ?? LINEPROS_SSE_HEARTBEAT_MS;
  const sessions = new Map<McpSessionId, ClientCursor>();
  const encoder = new TextEncoder();
  const pingBytes = encoder.encode(": ping\n\n");
  const ingestOrigins = options.ingestAllowedOrigins ?? options.allowedOrigins;
  let disposed = false;
  let profileInFlight = false;
  let heapInFlight = false;
  let snapshotMetaProvider: (() => LineProsSnapshotHealth) | null = null;

  function broadcastUpdate(
    result: Extract<RingPushResult, { ok: true }>,
  ): void {
    const notice = encoder.encode(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/resources/updated",
        params: {
          uri: LINEPROS_STREAM_URI,
          seq: result.seq,
          updated: result.updated,
        },
      })}\n\n`,
    );

    for (const cursor of sessions.values()) {
      const ctrl = cursor.controller;
      if (
        ctrl === null ||
        cursor.subscribedUri === null ||
        !ALLOWED_STREAM_URIS.has(cursor.subscribedUri)
      ) {
        continue;
      }
      if (ctrl.desiredSize !== null && ctrl.desiredSize <= 0) {
        // Backpressure guard: drop slow SSE notification; client catches up via lastSeq.
        continue;
      }
      try {
        ctrl.enqueue(notice);
      } catch {
        closeCursorStream(cursor);
      }
    }
  }

  function onUpstreamBetRow(
    tsvLine: string,
    cols: readonly string[] = tsvLine.split("\t"),
    columnMap: TsvColumnMap = DEFAULT_TSV_COLUMN_MAP,
  ): RingPushResult {
    if (disposed) return { ok: false, error: "STREAM_CLOSED" };
    const result = ring.push(tsvLine, cols, columnMap);
    if (!result.ok) return result;
    broadcastUpdate(result);
    return result;
  }

  function onUpstreamStructuredRow(row: StructuredBetRow): RingPushResult {
    if (disposed) return { ok: false, error: "STREAM_CLOSED" };
    const result = ring.pushStructured(row);
    if (!result.ok) return result;
    broadcastUpdate(result);
    return result;
  }

  function handleGetSse(req: Request): Response {
    const sid = req.headers.get("mcp-session-id") as McpSessionId | null;
    if (sid === null || sid === "") {
      return jsonRpcError(400, -32000, "Missing Mcp-Session-Id header");
    }
    const cursor = sessions.get(sid);
    if (cursor === undefined) {
      return jsonRpcError(404, -32001, "Unknown or expired Mcp-Session-Id");
    }
    closeCursorStream(cursor);

    let cleanup = (): void => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        cursor.controller = controller;
        controller.enqueue(
          encoder.encode(`retry: ${LINEPROS_SSE_RETRY_MS}\n\n`),
        );
        let stopped = false;
        const stop = (): void => {
          if (stopped) return;
          stopped = true;
          clearInterval(timer);
        };
        const onAbort = (): void => {
          cleanup();
          try {
            controller.close();
          } catch {
            // already closed
          }
        };
        cleanup = () => {
          req.signal.removeEventListener("abort", onAbort);
          stop();
          if (cursor.cleanupStream === cleanup) cursor.cleanupStream = null;
          if (cursor.controller === controller) cursor.controller = null;
        };
        cursor.cleanupStream = cleanup;
        const timer = setInterval(() => {
          if (stopped || cursor.controller !== controller) {
            cleanup();
            return;
          }
          try {
            if (controller.desiredSize === null || controller.desiredSize > 0) {
              controller.enqueue(pingBytes);
            }
          } catch {
            cleanup();
          }
        }, heartbeatMs);
        if (req.signal.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener("abort", onAbort, { once: true });
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "Mcp-Session-Id": sid,
      },
    });
  }

  function handleDelete(req: Request): Response {
    const sid = req.headers.get("mcp-session-id") as McpSessionId | null;
    if (sid === null || sid === "") {
      return jsonRpcError(400, -32000, "Missing Mcp-Session-Id header");
    }
    const cursor = sessions.get(sid);
    if (cursor === undefined) {
      return jsonRpcError(404, -32001, "Unknown or expired Mcp-Session-Id");
    }
    closeCursorStream(cursor);
    sessions.delete(sid);
    return new Response(null, { status: 204 });
  }

  async function handleJsonRpc(req: Request): Promise<Response> {
    const bodyRes = await readBodyWithLimit(req, maxBodyBytes);
    if (disposed) {
      return Response.json(
        { error: { code: "STREAM_CLOSED" } },
        { status: 503 },
      );
    }
    if (!bodyRes.ok) {
      return jsonRpcError(413, -32600, "Request body exceeds maxBodyBytes");
    }
    const raw = bodyRes.text;
    let body: JsonRpcRequest;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return jsonRpcError(400, -32600, "Invalid JSON-RPC request object");
      }
      body = parsed as JsonRpcRequest;
    } catch {
      return jsonRpcError(400, -32700, "Parse error: invalid JSON");
    }

    const method = typeof body.method === "string" ? body.method : "";
    const id =
      typeof body.id === "string" ||
      typeof body.id === "number" ||
      body.id === null
        ? body.id
        : null;
    const isNotification = !("id" in body);
    const sidHeader = req.headers.get("mcp-session-id") as McpSessionId | null;

    if (method === "initialize") {
      if (sessions.size >= maxSessions) {
        return jsonRpcError(
          503,
          -32002,
          `${ERR_OPS_QUEUE_FULL}: max concurrent MCP sessions (${maxSessions}) reached`,
          id,
        );
      }
      const sid = lazySessionId();
      sessions.set(sid, {
        sessionId: sid,
        lastSeq: Math.max(0, ring.writeSeq - 50),
        subscribedUri: null,
        controller: null,
        cleanupStream: null,
      });
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: LINEPROS_PROTOCOL_VERSION,
            capabilities: {
              resources: { subscribe: true, listChanged: false },
              tools: { listChanged: false },
            },
            serverInfo: {
              name: "linepros-bet-history-mcp",
              version: LINEPROS_WIRE_VERSION,
            },
          },
        },
        { headers: { "Mcp-Session-Id": sid } },
      );
    }

    if (sidHeader === null || sidHeader === "") {
      return jsonRpcError(400, -32000, "Missing Mcp-Session-Id header", id);
    }
    const cursor = sessions.get(sidHeader);
    if (cursor === undefined) {
      return jsonRpcError(404, -32001, "Unknown or expired Mcp-Session-Id", id);
    }

    if (isNotification || method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }

    if (method === "ping") {
      return Response.json({ jsonrpc: "2.0", id, result: {} });
    }

    if (method === "resources/list") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: LINEPROS_STREAM_URI,
              name: "Buckeye 2 Live Bet History (TSV)",
              description: `Stateful incremental TSV stream aligned with ${LINEPROS_UPSTREAM_FILTER_QUERY}`,
              mimeType: "text/tab-separated-values",
            },
            {
              uri: LINEPROS_STREAM_NDJSON_URI,
              name: "Buckeye 2 Live Bet History (NDJSON)",
              description: `Stateful incremental NDJSON stream aligned with ${LINEPROS_UPSTREAM_FILTER_QUERY}`,
              mimeType: "application/x-ndjson",
            },
          ],
        },
      });
    }

    if (method === "resources/subscribe") {
      const uri =
        typeof body.params?.["uri"] === "string"
          ? body.params["uri"]
          : LINEPROS_STREAM_URI;
      if (!ALLOWED_STREAM_URIS.has(uri)) {
        return jsonRpcError(400, -32602, `Unknown resource URI: ${uri}`, id);
      }
      cursor.subscribedUri = uri;
      return Response.json({ jsonrpc: "2.0", id, result: {} });
    }

    if (method === "resources/unsubscribe") {
      cursor.subscribedUri = null;
      return Response.json({ jsonrpc: "2.0", id, result: {} });
    }

    if (method === "resources/read") {
      const uri =
        typeof body.params?.["uri"] === "string"
          ? body.params["uri"]
          : LINEPROS_STREAM_URI;
      if (!ALLOWED_STREAM_URIS.has(uri)) {
        return jsonRpcError(404, -32002, `Unknown resource URI: ${uri}`, id);
      }
      const format: BetHistoryFormat =
        uri === LINEPROS_STREAM_NDJSON_URI ? "ndjson" : "tsv";
      const mimeType =
        format === "ndjson"
          ? "application/x-ndjson"
          : "text/tab-separated-values";
      const { nextSeq, text } = ring.readSince(cursor.lastSeq, format);
      cursor.lastSeq = nextSeq;
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri, mimeType, text }],
        },
      });
    }

    if (method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          tools: LINEPROS_TOOL_REGISTRY.map(
            ({ name, title, description, inputSchema, annotations }) => ({
              name,
              title,
              description,
              inputSchema,
              annotations,
            }),
          ),
        },
      });
    }

    if (method === "tools/call") {
      // 1. Validate tool name shape (-32602), separate from unknown-tool lookup (-32601) and call.
      const toolName = parseToolName(body.params);
      if (!toolName.ok) {
        return jsonRpcError(400, -32602, toolName.message, id);
      }
      // 2. Resolve registered tool by name.
      const spec = resolveLineProsTool(toolName.value);
      if (spec === undefined) {
        return jsonRpcError(404, -32601, `Unknown tool: ${toolName.value}`, id);
      }
      // 3. Validate arguments object and execute tool call strictly (-32602 on schema mismatch).
      const args = parseToolArgumentsObject(body.params);
      if (!args.ok) {
        return jsonRpcError(400, -32602, args.message, id);
      }
      const outcome = spec.call(ring, cursor, args.value);
      if (!outcome.ok) {
        return jsonRpcError(400, -32602, outcome.message, id);
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: outcome.value,
      });
    }

    return jsonRpcError(400, -32601, `Method not found: ${method}`, id);
  }

  function authorizeMcp(url: URL, req: Request): Response | null {
    const token = (options.ingestToken ?? "").trim();
    const mustAuth =
      options.requireMcpAuth === true || !isLoopbackHost(url.hostname);
    if (mustAuth && (token === "" || !verifyBearerToken(req, token))) {
      return Response.json(
        { error: { code: "UNAUTHORIZED" } },
        { status: 401 },
      );
    }
    return null;
  }

  function authorizeIngest(req: Request): Response | null {
    if (disposed) {
      return Response.json(
        { error: { code: "STREAM_CLOSED" } },
        { status: 503 },
      );
    }
    if (!originAllowed(req, ingestOrigins)) {
      return Response.json(
        { error: { code: "FORBIDDEN_ORIGIN" } },
        { status: 403 },
      );
    }
    const token = (options.ingestToken ?? "").trim();
    const url = new URL(req.url);
    const mustAuth =
      token !== "" ||
      options.requireIngestAuth === true ||
      !isLoopbackHost(url.hostname);
    if (mustAuth && (token === "" || !verifyBearerToken(req, token))) {
      return Response.json(
        { error: { code: "UNAUTHORIZED" } },
        { status: 401 },
      );
    }
    return null;
  }

  function runIngestItems(
    items: ReadonlyArray<
      | {
          readonly kind: "tsv";
          readonly line: string;
          readonly cols: readonly string[];
          readonly columnMap: TsvColumnMap;
        }
      | { readonly kind: "structured"; readonly row: StructuredBetRow }
    >,
  ): IngestBatchResult {
    const t0 = performance.now();
    let accepted = 0;
    let inserted = 0;
    let updated = 0;
    let rejected = 0;
    const errors: string[] = [];

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const res =
        item.kind === "structured"
          ? onUpstreamStructuredRow(item.row)
          : onUpstreamBetRow(item.line, item.cols, item.columnMap);
      if (res.ok) {
        accepted += 1;
        if (res.updated) updated += 1;
        else inserted += 1;
      } else {
        rejected += 1;
        if (errors.length < MAX_INGEST_ERRORS) {
          errors.push(`row ${i}: ${res.error}`);
        }
      }
    }

    return {
      ok: rejected === 0,
      accepted,
      inserted,
      updated,
      rejected,
      errors,
      durationMs: Number((performance.now() - t0).toFixed(3)),
      writeSeq: ring.writeSeq,
      ring: ring.stats(),
    };
  }

  function parseTsvText(raw: string): Array<{
    readonly kind: "tsv";
    readonly line: string;
    readonly cols: readonly string[];
    readonly columnMap: TsvColumnMap;
  }> {
    const out: Array<{
      readonly kind: "tsv";
      readonly line: string;
      readonly cols: readonly string[];
      readonly columnMap: TsvColumnMap;
    }> = [];
    let activeColumnMap: TsvColumnMap = DEFAULT_TSV_COLUMN_MAP;
    for (const rawLine of raw.split(/\r?\n/)) {
      if (rawLine.trim() === "") continue;
      const cols = rawLine.split("\t");
      if (isTsvHeaderLine(cols)) {
        const resolved = resolveTsvColumnMap(cols);
        if (resolved !== null) activeColumnMap = resolved;
        continue;
      }
      out.push({
        kind: "tsv",
        line: rawLine,
        cols,
        columnMap: activeColumnMap,
      });
    }
    return out;
  }

  function parseJsonIngestItems(parsed: unknown):
    | {
        readonly ok: true;
        readonly items: Array<
          | {
              readonly kind: "tsv";
              readonly line: string;
              readonly cols: readonly string[];
              readonly columnMap: TsvColumnMap;
            }
          | { readonly kind: "structured"; readonly row: StructuredBetRow }
        >;
      }
    | { readonly ok: false; readonly message: string } {
    const rawRows = Array.isArray(parsed)
      ? parsed
      : isPlainObject(parsed) && Array.isArray(parsed["rows"])
        ? parsed["rows"]
        : isPlainObject(parsed) && Array.isArray(parsed["items"])
          ? parsed["items"]
          : isStructuredBetRowCandidate(parsed)
            ? [parsed]
            : null;
    if (rawRows === null) {
      return {
        ok: false,
        message:
          "Expected JSON array, { rows: [...] }, { items: [...] }, or structured bet row object",
      };
    }

    const items: Array<
      | {
          readonly kind: "tsv";
          readonly line: string;
          readonly cols: readonly string[];
          readonly columnMap: TsvColumnMap;
        }
      | { readonly kind: "structured"; readonly row: StructuredBetRow }
    > = [];
    let activeColumnMap: TsvColumnMap = DEFAULT_TSV_COLUMN_MAP;
    for (let i = 0; i < rawRows.length; i += 1) {
      const item = rawRows[i];
      if (typeof item === "string") {
        if (item.trim() === "") continue;
        const cols = item.split("\t");
        if (isTsvHeaderLine(cols)) {
          const resolved = resolveTsvColumnMap(cols);
          if (resolved !== null) activeColumnMap = resolved;
          continue;
        }
        items.push({
          kind: "tsv",
          line: item,
          cols,
          columnMap: activeColumnMap,
        });
      } else if (
        Array.isArray(item) &&
        item.every((cell) => typeof cell === "string")
      ) {
        if (item.some((cell) => /[\t\r\n]/.test(cell))) {
          return {
            ok: false,
            message: `Row ${i} string[] cell contains forbidden tab or newline character`,
          };
        }
        if (isTsvHeaderLine(item)) {
          const resolved = resolveTsvColumnMap(item);
          if (resolved !== null) activeColumnMap = resolved;
          continue;
        }
        items.push({
          kind: "tsv",
          line: item.join("\t"),
          cols: item,
          columnMap: activeColumnMap,
        });
      } else if (isStructuredBetRowCandidate(item)) {
        items.push({ kind: "structured", row: item });
      } else {
        return {
          ok: false,
          message: `Row ${i} must be a TSV string, string[], or structured bet row object`,
        };
      }
    }
    return { ok: true, items };
  }

  function ingestWsPayload(payload: string): {
    readonly type: "ack" | "pong" | "error";
    readonly [key: string]: unknown;
  } {
    if (disposed) {
      return { type: "error", code: "STREAM_CLOSED" };
    }
    const trimmed = payload.trim();
    if (trimmed === "") {
      return {
        type: "ack",
        ...runIngestItems([]),
      };
    }
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch {
        return { type: "error", code: "INVALID_JSON" };
      }
      if (isPlainObject(parsed) && parsed["type"] === "ping") {
        return { type: "pong", writeSeq: ring.writeSeq };
      }
      const res = parseJsonIngestItems(parsed);
      if (!res.ok) {
        return { type: "error", code: "INVALID_PAYLOAD", message: res.message };
      }
      return { type: "ack", ...runIngestItems(res.items) };
    }
    return { type: "ack", ...runIngestItems(parseTsvText(payload)) };
  }

  async function handleIngest(req: Request): Promise<Response> {
    if (req.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "POST" },
      });
    }
    const denied = authorizeIngest(req);
    if (denied !== null) return denied;

    const bodyRes = await readBodyWithLimit(req, maxBodyBytes);
    if (disposed) {
      return Response.json(
        { error: { code: "STREAM_CLOSED" } },
        { status: 503 },
      );
    }
    if (!bodyRes.ok) {
      return Response.json(
        { error: { code: "PAYLOAD_TOO_LARGE" } },
        { status: 413 },
      );
    }
    const raw = bodyRes.text;

    const contentType = (req.headers.get("content-type") ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    let result: IngestBatchResult;

    if (
      contentType === "text/tab-separated-values" ||
      contentType === "text/plain"
    ) {
      result = runIngestItems(parseTsvText(raw));
    } else if (contentType === "application/json") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        return Response.json(
          { error: { code: "INVALID_JSON" } },
          { status: 400 },
        );
      }
      const parsedItems = parseJsonIngestItems(parsed);
      if (!parsedItems.ok) {
        return Response.json(
          {
            error: {
              code: "INVALID_PAYLOAD",
              message: parsedItems.message,
            },
          },
          { status: 400 },
        );
      }
      result = runIngestItems(parsedItems.items);
    } else {
      return Response.json(
        { error: { code: "UNSUPPORTED_MEDIA_TYPE" } },
        { status: 415 },
      );
    }

    const status =
      result.rejected === 0 ? 200 : result.accepted > 0 ? 207 : 422;
    return Response.json(result, { status });
  }

  function authorizeDebugRoute(url: URL, req: Request): Response | null {
    if (req.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "POST" },
      });
    }
    if (
      !isLoopbackHost(url.hostname) ||
      (options.serverHostname !== undefined &&
        !isLoopbackHost(options.serverHostname))
    ) {
      return Response.json(
        { error: { code: "DEBUG_PROFILE_LOOPBACK_ONLY" } },
        { status: 403 },
      );
    }
    if (!originAllowed(req, options.allowedOrigins)) {
      return Response.json(
        { error: { code: "FORBIDDEN_ORIGIN" } },
        { status: 403 },
      );
    }
    const token = (options.ingestToken ?? "").trim();
    if (token === "") {
      return Response.json(
        { error: { code: "DEBUG_PROFILE_REQUIRES_TOKEN" } },
        { status: 403 },
      );
    }
    if (!verifyBearerToken(req, token)) {
      return Response.json(
        { error: { code: "UNAUTHORIZED" } },
        { status: 401 },
      );
    }
    return null;
  }

  function handleDebugHeap(url: URL, req: Request): Response {
    const denied = authorizeDebugRoute(url, req);
    if (denied !== null) return denied;
    const format = (url.searchParams.get("format") ?? "v8")
      .trim()
      .toLowerCase();
    if (format !== "v8") {
      return Response.json(
        { error: { code: "UNSUPPORTED_HEAP_FORMAT" } },
        { status: 400 },
      );
    }
    if (heapInFlight) {
      return Response.json(
        { error: { code: "HEAP_IN_FLIGHT" } },
        { status: 409 },
      );
    }
    heapInFlight = true;
    try {
      const snapshotJson = Bun.generateHeapSnapshot("v8");
      return new Response(snapshotJson, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": 'attachment; filename="linepros.heapsnapshot"',
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      return Response.json(
        {
          error: {
            code: "HEAP_SNAPSHOT_FAILED",
            message: err instanceof Error ? err.message : String(err),
          },
        },
        { status: 500 },
      );
    } finally {
      heapInFlight = false;
    }
  }

  async function handleDebugProfile(url: URL, req: Request): Promise<Response> {
    const denied = authorizeDebugRoute(url, req);
    if (denied !== null) return denied;
    const msParam = url.searchParams.get("ms");
    let durationMs = 5_000;
    if (msParam !== null) {
      if (!/^\d+$/.test(msParam)) {
        return Response.json(
          { error: { code: "INVALID_DURATION_MS" } },
          { status: 400 },
        );
      }
      durationMs = Number(msParam);
      if (durationMs < 100 || durationMs > 30_000) {
        return Response.json(
          { error: { code: "INVALID_DURATION_MS" } },
          { status: 400 },
        );
      }
    }
    if (profileInFlight) {
      return Response.json(
        { error: { code: "PROFILE_IN_FLIGHT" } },
        { status: 409 },
      );
    }
    profileInFlight = true;
    const t0 = performance.now();
    try {
      const { Session } = await import("node:inspector");
      const session = new Session();
      let connected = false;
      const post = (method: string): Promise<Record<string, unknown>> =>
        new Promise((resolvePromise, rejectPromise) => {
          session.post(method, (err, result) => {
            if (err) rejectPromise(err);
            else resolvePromise((result ?? {}) as Record<string, unknown>);
          });
        });
      try {
        session.connect();
        connected = true;
        await post("Profiler.enable");
        await post("Profiler.start");
        await new Promise<void>((resolveWait) => {
          if (req.signal.aborted || disposed) {
            resolveWait();
            return;
          }
          const onAbort = (): void => {
            clearTimeout(timer);
            resolveWait();
          };
          const timer = setTimeout(() => {
            req.signal.removeEventListener("abort", onAbort);
            resolveWait();
          }, durationMs);
          req.signal.addEventListener("abort", onAbort, { once: true });
        });
        const stopped = await post("Profiler.stop");
        const profile = (stopped.profile ?? {}) as {
          readonly nodes?: readonly unknown[];
          readonly samples?: readonly unknown[];
        };
        return Response.json(
          {
            ok: true,
            durationMs: Number((performance.now() - t0).toFixed(2)),
            nodeCount: Array.isArray(profile.nodes) ? profile.nodes.length : 0,
            sampleCount: Array.isArray(profile.samples)
              ? profile.samples.length
              : 0,
            profile,
          },
          { headers: { "cache-control": "no-store" } },
        );
      } finally {
        if (connected) {
          try {
            session.disconnect();
          } catch {
            // already disconnected
          }
        }
      }
    } catch (err) {
      return Response.json(
        {
          error: {
            code: "PROFILE_FAILED",
            message: err instanceof Error ? err.message : String(err),
          },
        },
        { status: 500 },
      );
    } finally {
      profileInFlight = false;
    }
  }

  async function handleRequest(req: Request): Promise<Response> {
    if (disposed) {
      return Response.json(
        { error: { code: "STREAM_CLOSED" } },
        { status: 503 },
      );
    }
    const url = new URL(req.url);
    if (url.pathname === "/healthz" && req.method === "GET") {
      const denied = authorizeMcp(url, req);
      if (denied !== null) return denied;
      return Response.json({
        ok: true,
        server: "linepros-bet-history-mcp",
        version: LINEPROS_WIRE_VERSION,
        filterQuery: LINEPROS_UPSTREAM_FILTER_QUERY,
        ring: ring.stats(),
        memory: ring.memoryCost(),
        memoryFootprintBytes: lineprosMemoryFootprintBytes(),
        sessions: sessions.size,
        ...(snapshotMetaProvider === null
          ? {}
          : { snapshot: snapshotMetaProvider() }),
      });
    }
    if (url.pathname === "/ingest") {
      return await handleIngest(req);
    }
    if (url.pathname === "/debug/profile") {
      return await handleDebugProfile(url, req);
    }
    if (url.pathname === "/debug/heap") {
      return handleDebugHeap(url, req);
    }
    if (url.pathname === "/ingest/ws") {
      if (req.method !== "GET") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "GET" },
        });
      }
      const denied = authorizeIngest(req);
      if (denied !== null) return denied;
      return new Response("Upgrade Required", {
        status: 426,
        headers: { Upgrade: "websocket" },
      });
    }
    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }
    if (!originAllowed(req, options.allowedOrigins)) {
      return Response.json(
        { error: { code: "FORBIDDEN_ORIGIN" } },
        { status: 403 },
      );
    }
    const mcpDenied = authorizeMcp(url, req);
    if (mcpDenied !== null) return mcpDenied;
    if (req.method === "GET") return handleGetSse(req);
    if (req.method === "DELETE") return handleDelete(req);
    if (req.method === "POST") return await handleJsonRpc(req);
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, POST, DELETE" },
    });
  }

  function closeAll(): void {
    for (const cursor of sessions.values()) {
      closeCursorStream(cursor);
    }
    sessions.clear();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    closeAll();
  }

  return {
    ring,
    handleRequest,
    authorizeIngest,
    ingestWsPayload,
    onUpstreamBetRow,
    onUpstreamStructuredRow,
    get disposed() {
      return disposed;
    },
    sessionCount: () => sessions.size,
    closeAll,
    setSnapshotMeta(
      meta: LineProsSnapshotHealth | (() => LineProsSnapshotHealth),
    ) {
      snapshotMetaProvider = typeof meta === "function" ? meta : () => meta;
    },
    dispose,
    [Symbol.dispose]() {
      dispose();
    },
    async [Symbol.asyncDispose]() {
      dispose();
    },
  };
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_ENV_INT
    ? parsed
    : undefined;
}

function parseCsvOriginsEnv(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/** Start the loopback `Bun.serve` HTTP + `/ingest/ws` WebSocket listener with dynamic `Origin` validation. */
export function startLineProsMcpServer(
  options: LineProsMcpStreamOptions & {
    readonly port?: number;
    readonly hostname?: string;
  } = {},
) {
  const port = options.port ?? Number(Bun.env.LINEPROS_MCP_PORT ?? 8790);
  const hostname = options.hostname ?? "127.0.0.1";
  const capacity =
    options.capacity ??
    parsePositiveIntEnv(Bun.env.LINEPROS_RING_SLOTS) ??
    LINEPROS_RING_SLOTS;
  const maxBodyBytes = options.maxBodyBytes ?? LINEPROS_MAX_BODY_BYTES;
  const maxWsConnections =
    options.maxWsConnections ?? LINEPROS_MAX_WS_CONNECTIONS;
  const ingestToken =
    options.ingestToken ?? Bun.env.SPORTSDESK_ADMIN_TOKEN ?? undefined;
  const requireIngestAuth =
    options.requireIngestAuth ?? !isLoopbackHost(hostname);
  const requireMcpAuth = options.requireMcpAuth ?? !isLoopbackHost(hostname);
  const extraIngestOrigins = new Set(
    parseCsvOriginsEnv(Bun.env.LINEPROS_INGEST_ORIGINS),
  );
  let allowedOrigins: { readonly has: (origin: string) => boolean } =
    options.allowedOrigins ??
    new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const ingestAllowedOrigins: { readonly has: (origin: string) => boolean } =
    options.ingestAllowedOrigins ?? {
      has: (origin: string) =>
        allowedOrigins.has(origin) || extraIngestOrigins.has(origin),
    };
  const stream = createLineProsMcpStream({
    ...options,
    capacity,
    maxBodyBytes,
    maxWsConnections,
    ingestToken,
    requireIngestAuth,
    requireMcpAuth,
    serverHostname: hostname,
    allowedOrigins: {
      has: (origin: string) => allowedOrigins.has(origin),
    },
    ingestAllowedOrigins,
  });
  const decoder = new TextDecoder();
  const activeSockets = new Set<Bun.ServerWebSocket<IngestWsData>>();
  const websocket: Bun.WebSocketHandler<IngestWsData> = {
    perMessageDeflate: false,
    maxPayloadLength: maxBodyBytes,
    open(ws) {
      if (stream.disposed) {
        ws.close(1001, "STREAM_CLOSED");
        return;
      }
      if (activeSockets.size >= maxWsConnections) {
        ws.close(1013, ERR_OPS_QUEUE_FULL);
        return;
      }
      activeSockets.add(ws);
    },
    close(ws) {
      activeSockets.delete(ws);
    },
    message(ws, message) {
      const text =
        typeof message === "string" ? message : decoder.decode(message);
      const reply = stream.ingestWsPayload(text);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(reply));
      }
    },
  };
  const fetchHandler = (
    req: Request,
    bunServer: Bun.Server<IngestWsData>,
  ): Response | Promise<Response> | undefined => {
    const url = new URL(req.url);
    if (url.pathname === "/ingest/ws") {
      if (req.method !== "GET") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "GET" },
        });
      }
      const denied = stream.authorizeIngest(req);
      if (denied !== null) return denied;
      if (activeSockets.size >= maxWsConnections) {
        return Response.json(
          { error: { code: ERR_OPS_QUEUE_FULL } },
          { status: 503 },
        );
      }
      if (bunServer.upgrade(req, { data: { authorized: true } })) {
        return undefined;
      }
      return new Response("Upgrade Required", {
        status: 426,
        headers: { Upgrade: "websocket" },
      });
    }
    return stream.handleRequest(req);
  };
  const server = Bun.serve<IngestWsData>({
    port,
    hostname,
    idleTimeout: 255,
    fetch: fetchHandler,
    websocket,
  });
  if (options.allowedOrigins === undefined) {
    const boundPort = server.port ?? port;
    allowedOrigins = new Set([
      `http://127.0.0.1:${boundPort}`,
      `http://localhost:${boundPort}`,
    ]);
  }
  let stopPromise: Promise<void> | null = null;
  let closed = false;
  const close = (): Promise<void> => {
    if (stopPromise !== null) return stopPromise;
    closed = true;
    for (const ws of activeSockets) {
      try {
        ws.close(1001, "SERVER_CLOSED");
      } catch {
        // already closed
      }
    }
    activeSockets.clear();
    stream.dispose();
    stopPromise = Promise.resolve(server.stop(true));
    return stopPromise;
  };
  return {
    server,
    stream,
    websocket,
    fetchHandler,
    wsConnectionCount: () => activeSockets.size,
    get closed() {
      return closed;
    },
    close,
    [Symbol.dispose]() {
      void close();
    },
    async [Symbol.asyncDispose]() {
      await close();
    },
  };
}

export interface RingSnapshotResult {
  readonly path: string;
  readonly rows: number;
  readonly rawBytes: number;
  readonly compressedBytes: number;
  readonly retained: number;
  readonly meta: SnapshotMeta;
  readonly durationMs: number;
}

export interface RingRestoreResult {
  readonly path: string;
  readonly loaded: number;
  readonly rejected: number;
  readonly missing: boolean;
  readonly meta: SnapshotMeta | null;
  readonly saltMismatch: boolean;
  readonly durationMs: number;
}

/** Delete leftover `*.tmp.*` files in `dir` from a crashed snapshot writer. */
export async function cleanOrphanSnapshotTmp(dir: string): Promise<number> {
  const absDir = resolve(dir);
  let removed = 0;
  try {
    const glob = new Bun.Glob("*.tmp.*");
    for await (const name of glob.scan(absDir)) {
      try {
        await Bun.file(join(absDir, name)).delete();
        removed += 1;
      } catch {
        // ignore concurrent delete
      }
    }
  } catch {
    // directory may not exist yet on first boot
  }
  return removed;
}

function clampZstdLevel(level: number | undefined): number {
  const n = level ?? LINEPROS_DEFAULT_SNAPSHOT_LEVEL;
  if (!Number.isFinite(n)) return LINEPROS_DEFAULT_SNAPSHOT_LEVEL;
  return Math.max(1, Math.min(19, Math.trunc(n)));
}

function parseSnapshotMetaLine(line: string): SnapshotMeta {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new SnapshotCorruptError("invalid snapshot header JSON");
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed._meta)) {
    throw new SnapshotCorruptError("missing _meta envelope");
  }
  const m = parsed._meta;
  if (m.format !== SNAPSHOT_FORMAT || m.version !== SNAPSHOT_VERSION) {
    throw new SnapshotCorruptError("header format/version mismatch");
  }
  if (
    typeof m.rows !== "number" ||
    !Number.isInteger(m.rows) ||
    m.rows < 0 ||
    typeof m.uncompressedBytes !== "number" ||
    !Number.isInteger(m.uncompressedBytes) ||
    m.uncompressedBytes < 0 ||
    typeof m.crc32 !== "string" ||
    !/^[0-9a-f]+$/i.test(m.crc32) ||
    typeof m.saltFingerprint !== "string" ||
    !/^[0-9a-f]+$/i.test(m.saltFingerprint) ||
    typeof m.writtenAt !== "string"
  ) {
    throw new SnapshotCorruptError("invalid _meta fields");
  }
  return {
    format: 1,
    version: 1,
    rows: m.rows,
    uncompressedBytes: m.uncompressedBytes,
    crc32: m.crc32.toLowerCase().padStart(8, "0"),
    saltFingerprint: m.saltFingerprint.toLowerCase().padStart(16, "0"),
    writtenAt: m.writtenAt,
  };
}

/**
 * Stream only the first NDJSON line (`_meta`) through `node:zlib.createZstdDecompress()`
 * so a forged `uncompressedBytes` header fails fast without allocating the full output buffer.
 */
async function peekSnapshotMeta(
  compressed: Uint8Array,
): Promise<{ readonly meta: SnapshotMeta; readonly headerBytes: number }> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const gunzip = createZstdDecompress();
    const parts: Uint8Array[] = [];
    let collected = 0;
    let settled = false;

    const finishOk = (lineBytes: Uint8Array): void => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      try {
        const line = new TextDecoder().decode(lineBytes);
        resolvePromise({
          meta: parseSnapshotMetaLine(line),
          headerBytes: lineBytes.byteLength + 1,
        });
      } catch (err) {
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      rejectPromise(err);
    };

    gunzip.on("data", (chunk: Buffer) => {
      if (settled) return;
      const view = new Uint8Array(
        chunk.buffer,
        chunk.byteOffset,
        chunk.byteLength,
      );
      const nlIdx = view.indexOf(0x0a);
      if (nlIdx !== -1) {
        const sliceLen = nlIdx;
        if (collected + sliceLen > SNAPSHOT_MAX_HEADER_BYTES) {
          finishErr(new SnapshotCorruptError("snapshot header exceeds bound"));
          return;
        }
        if (sliceLen > 0) parts.push(view.subarray(0, sliceLen));
        collected += sliceLen;
        finishOk(
          parts.length === 0
            ? new Uint8Array(0)
            : parts.length === 1
              ? parts[0]!
              : Bun.concatArrayBuffers(parts, collected, true),
        );
        return;
      }
      collected += view.byteLength;
      if (collected > SNAPSHOT_MAX_HEADER_BYTES) {
        finishErr(new SnapshotCorruptError("snapshot header exceeds bound"));
        return;
      }
      parts.push(Uint8Array.from(view));
    });
    gunzip.on("end", () => {
      finishErr(new SnapshotCorruptError("snapshot truncated before newline"));
    });
    gunzip.on("error", (err) => {
      finishErr(
        new SnapshotCorruptError(
          `snapshot zstd header error: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    });
    gunzip.end(compressed);
  });
}

async function rotateAndPruneSnapshots(
  dir: string,
  latestPath: string,
  keep: number,
): Promise<number> {
  if (keep <= 0) return 0;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rotated = join(
    dir,
    `linepros-${stamp}-${Bun.randomUUIDv7().slice(-8)}.jsonl.zst`,
  );
  try {
    renameSync(latestPath, rotated);
  } catch {
    // first snapshot has no prior latest.jsonl.zst to rotate
  }
  const glob = new Bun.Glob("linepros-*.jsonl.zst");
  const files: string[] = [];
  for await (const name of glob.scan(dir)) {
    files.push(join(dir, name));
  }
  files.sort();
  const excess = Math.max(0, files.length - keep);
  for (let i = 0; i < excess; i += 1) {
    await Bun.file(files[i]!)
      .delete()
      .catch(() => {});
  }
  return files.length - excess;
}

function rotateAndPruneSnapshotsSync(
  dir: string,
  latestPath: string,
  keep: number,
): number {
  if (keep <= 0) return 0;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rotated = join(
    dir,
    `linepros-${stamp}-${Bun.randomUUIDv7().slice(-8)}.jsonl.zst`,
  );
  try {
    renameSync(latestPath, rotated);
  } catch {
    // first snapshot has no prior latest.jsonl.zst to rotate
  }
  const glob = new Bun.Glob("linepros-*.jsonl.zst");
  const files: string[] = [];
  for (const name of glob.scanSync(dir)) {
    files.push(join(dir, name));
  }
  files.sort();
  const excess = Math.max(0, files.length - keep);
  for (let i = 0; i < excess; i += 1) {
    try {
      unlinkSync(files[i]!);
    } catch {
      // ignore concurrent delete
    }
  }
  return files.length - excess;
}

function buildSnapshotPayload(ring: BetHistoryRing): {
  readonly rowCount: number;
  readonly rawBytes: number;
  readonly meta: SnapshotMeta;
  readonly body: Uint8Array<ArrayBuffer>;
} {
  const rows = ring.exportStructuredRows();
  const encoder = new TextEncoder();
  const ndjsonLines = new Array<string>(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    ndjsonLines[i] = JSON.stringify(rows[i]);
  }
  const rawNdjson = encoder.encode(
    rows.length === 0 ? "" : ndjsonLines.join("\n"),
  );
  const meta: SnapshotMeta = {
    format: 1,
    version: 1,
    rows: rows.length,
    uncompressedBytes: rawNdjson.byteLength,
    crc32: crc32Hex(rawNdjson),
    saltFingerprint: getLineProsIpMaskSaltFingerprint(),
    writtenAt: new Date().toISOString(),
  };
  const headerBytes = encoder.encode(`${JSON.stringify({ _meta: meta })}\n`);
  const body = Bun.concatArrayBuffers(
    [headerBytes, rawNdjson],
    headerBytes.byteLength + rawNdjson.byteLength,
    true,
  );
  return { rowCount: rows.length, rawBytes: rawNdjson.byteLength, meta, body };
}

function writeFileDurableSync(tmpPath: string, data: Uint8Array): void {
  const fd = openSync(tmpPath, "w", 0o600);
  try {
    let offset = 0;
    while (offset < data.byteLength) {
      offset += writeSync(fd, data, offset, data.byteLength - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmpPath, 0o600);
}

/**
 * Fully synchronous, zero-`await` atomic & durable snapshot save (`writeSync` + `fsyncSync` +
 * `renameSync` + `scanSync` rotation). Safe to call directly inside `memoryPressure("critical")`
 * and `SIGTERM` handlers before the OS terminates the process.
 */
export function saveRingSnapshotZstSync(
  ring: BetHistoryRing,
  filePath: string,
  opts?: {
    readonly level?: number;
    readonly keep?: number;
  },
): RingSnapshotResult {
  const t0 = performance.now();
  const absPath = resolve(filePath);
  const dir = dirname(absPath);
  const { rowCount, rawBytes, meta, body } = buildSnapshotPayload(ring);
  const level = clampZstdLevel(opts?.level);
  const compressed = Bun.zstdCompressSync(body, { level });
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${absPath}.tmp.${Bun.randomUUIDv7()}`;
  try {
    writeFileDurableSync(tmpPath, compressed);
    const keep = Math.max(0, Math.trunc(opts?.keep ?? 0));
    const retained = rotateAndPruneSnapshotsSync(dir, absPath, keep);
    renameSync(tmpPath, absPath);
    return {
      path: absPath,
      rows: rowCount,
      rawBytes,
      compressedBytes: compressed.byteLength,
      retained,
      meta,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Atomically and durably save active ring rows as owner-only (`0600`) zstd-compressed NDJSON
 * (masked IPs only) with `crc32`, `uncompressedBytes`, `saltFingerprint`, `flush()` + `fsyncSync`,
 * and optional `Bun.Glob` backup rotation. Uses async `Bun.zstdCompress` by default; pass
 * `sync: true` to execute synchronously via `saveRingSnapshotZstSync`.
 */
export async function saveRingSnapshotZst(
  ring: BetHistoryRing,
  filePath: string,
  opts?: {
    readonly level?: number;
    readonly keep?: number;
    readonly sync?: boolean;
  },
): Promise<RingSnapshotResult> {
  if (opts?.sync === true) {
    return saveRingSnapshotZstSync(ring, filePath, opts);
  }
  const t0 = performance.now();
  const absPath = resolve(filePath);
  const dir = dirname(absPath);
  const { rowCount, rawBytes, meta, body } = buildSnapshotPayload(ring);
  const level = clampZstdLevel(opts?.level);
  const compressed = await Bun.zstdCompress(body, { level });

  mkdirSync(dir, { recursive: true });
  const tmpPath = `${absPath}.tmp.${Bun.randomUUIDv7()}`;
  try {
    const writer = Bun.file(tmpPath).writer();
    writer.write(compressed);
    await writer.flush();
    await writer.end();
    chmodSync(tmpPath, 0o600);
    const fd = openSync(tmpPath, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const keep = Math.max(0, Math.trunc(opts?.keep ?? 0));
    const retained = await rotateAndPruneSnapshots(dir, absPath, keep);
    renameSync(tmpPath, absPath);
    return {
      path: absPath,
      rows: rowCount,
      rawBytes,
      compressedBytes: compressed.byteLength,
      retained,
      meta,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Restore active ring rows from a zstd-compressed NDJSON snapshot with header pre-check,
 * bounded `node:zlib.zstdDecompressSync(..., { maxOutputLength })`, `uncompressedBytes` check,
 * and `crc32` integrity verification. Surfaces `saltMismatch` without throwing.
 */
export async function restoreRingSnapshotZst(
  ring: BetHistoryRing,
  filePath: string,
  opts?: {
    readonly maxCompressedBytes?: number;
    readonly maxOutputBytes?: number;
  },
): Promise<RingRestoreResult> {
  const t0 = performance.now();
  const absPath = resolve(filePath);
  const file = Bun.file(absPath);
  if (!(await file.exists())) {
    return {
      path: absPath,
      loaded: 0,
      rejected: 0,
      missing: true,
      meta: null,
      saltMismatch: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }
  const maxCompressedBytes =
    opts?.maxCompressedBytes ?? SNAPSHOT_MAX_COMPRESSED_BYTES;
  const maxOutputBytes =
    opts?.maxOutputBytes ?? SNAPSHOT_MAX_DECOMPRESSED_BYTES;
  if (file.size > maxCompressedBytes) {
    throw new SnapshotCorruptError(
      `snapshot exceeds max compressed size (${file.size} > ${maxCompressedBytes})`,
    );
  }
  const compressed = new Uint8Array(await file.arrayBuffer());
  const pre = await peekSnapshotMeta(compressed);
  if (
    pre.meta.uncompressedBytes > maxOutputBytes ||
    pre.headerBytes + pre.meta.uncompressedBytes > maxOutputBytes
  ) {
    throw new SnapshotCorruptError("declared size exceeds bound");
  }
  const boundedLimit = Math.min(
    pre.headerBytes + pre.meta.uncompressedBytes + 4_096,
    maxOutputBytes,
  );
  let decompressed: Buffer;
  try {
    // Keep node:zlib — do not migrate to DecompressionStream("zstd").
    // DecompressionStream("zstd") has no maxOutputLength; the forged-size guard
    // depends on it. Verified on Bun 1.4.5+a7733435c: no equivalent bound exists.
    decompressed = zstdDecompressSync(compressed, {
      maxOutputLength: boundedLimit,
    });
  } catch (err) {
    throw new SnapshotCorruptError(
      `zstd decompress failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const view = new Uint8Array(
    decompressed.buffer,
    decompressed.byteOffset,
    decompressed.byteLength,
  );
  const nlIdx = view.indexOf(0x0a);
  if (nlIdx === -1) {
    throw new SnapshotCorruptError("missing snapshot header delimiter");
  }
  const meta = parseSnapshotMetaLine(
    new TextDecoder().decode(view.subarray(0, nlIdx)),
  );
  const rawNdjson = view.subarray(nlIdx + 1);
  if (rawNdjson.byteLength !== meta.uncompressedBytes) {
    throw new SnapshotCorruptError("size mismatch");
  }
  const actualCrc = crc32Hex(rawNdjson);
  if (actualCrc !== meta.crc32) {
    throw new SnapshotCorruptError(
      `crc mismatch: expected ${meta.crc32}, got ${actualCrc}`,
    );
  }
  const saltMismatch =
    meta.saltFingerprint !== getLineProsIpMaskSaltFingerprint();
  // Keep TextDecoder + split + per-line JSON.parse.
  // Verified on Bun 1.4.5+a7733435c: Bun.JSONL.parse() returns an Array and
  // silently stops at the first bad line; Bun.JSONL.parseChunk() reports errors
  // correctly but measured 2x slower (2.32 ms vs 1.16 ms on 4,157 live rows).
  const text = new TextDecoder().decode(rawNdjson);
  const lines = text === "" ? [] : text.split("\n");
  let loaded = 0;
  let rejected = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      rejected += 1;
      continue;
    }
    if (!isStructuredBetRowCandidate(parsed)) {
      rejected += 1;
      continue;
    }
    const res = ring.pushStructured(parsed);
    if (res.ok) loaded += 1;
    else rejected += 1;
  }
  return {
    path: absPath,
    loaded,
    rejected,
    missing: false,
    meta,
    saltMismatch,
    durationMs: Number((performance.now() - t0).toFixed(2)),
  };
}

/** Assert wire version match (surfaces `ERR_DOD_WIRE_VERSION` on mismatch). */
export function assertWireVersion(observed: string): void {
  if (observed !== LINEPROS_WIRE_VERSION) {
    throw new Error(
      `${ERR_DOD_WIRE_VERSION}: expected ${LINEPROS_WIRE_VERSION}, received ${observed}`,
    );
  }
}

const LINEPROS_HOT_KEY = Symbol.for("sportsdesk.lineprosMcp.httpServer");

if (import.meta.main) {
  const g = globalThis as Record<
    symbol,
    ReturnType<typeof startLineProsMcpServer> | undefined
  >;
  const existing = g[LINEPROS_HOT_KEY];
  if (existing !== undefined) {
    existing.server.reload({
      fetch: existing.fetchHandler,
      websocket: existing.websocket,
    });
    console.log(
      `linepros mcp reloaded on http://${existing.server.hostname}:${existing.server.port}/mcp (ingest: POST /ingest, ws: GET /ingest/ws, health: GET /healthz)`,
    );
  } else {
    const { resolvePpmIpMaskSalt } = await import("../lib/ppm_manager_auth.ts");
    const salt = await resolvePpmIpMaskSalt();
    setLineProsIpMaskKey(salt.key);

    const rawSnapPath = (
      Bun.env.LINEPROS_SNAPSHOT_PATH ?? LINEPROS_DEFAULT_SNAPSHOT_PATH
    ).trim();
    const snapshotDisabled =
      rawSnapPath === "" ||
      rawSnapPath.toLowerCase() === "off" ||
      rawSnapPath.toLowerCase() === "none";
    const snapshotPath = snapshotDisabled ? null : resolve(rawSnapPath);
    const intervalRaw = Number(
      Bun.env.LINEPROS_SNAPSHOT_INTERVAL_MS ??
        String(LINEPROS_DEFAULT_SNAPSHOT_INTERVAL_MS),
    );
    const snapshotIntervalMs =
      Number.isFinite(intervalRaw) && intervalRaw >= 5_000
        ? intervalRaw
        : LINEPROS_DEFAULT_SNAPSHOT_INTERVAL_MS;
    const keepRaw = Number(
      Bun.env.LINEPROS_SNAPSHOT_KEEP ?? String(LINEPROS_DEFAULT_SNAPSHOT_KEEP),
    );
    const snapshotKeep =
      Number.isFinite(keepRaw) && keepRaw >= 0
        ? Math.trunc(keepRaw)
        : LINEPROS_DEFAULT_SNAPSHOT_KEEP;
    const levelRaw = Number(
      Bun.env.LINEPROS_SNAPSHOT_LEVEL ??
        String(LINEPROS_DEFAULT_SNAPSHOT_LEVEL),
    );
    const snapshotLevel = clampZstdLevel(levelRaw);

    const started = startLineProsMcpServer({
      hostname: Bun.env.LINEPROS_MCP_HOST ?? "127.0.0.1",
    });
    g[LINEPROS_HOT_KEY] = started;

    let lastSavedWriteSeq = 0;
    let tickInFlight = false;
    let lastMeta: SnapshotMeta | null = null;
    let lastRows = 0;
    let lastCompressedBytes = 0;
    let lastWriteAt: string | null = null;
    let lastTickMs: number | null = null;
    let lastSaltMismatch = false;
    let errorCount = 0;
    let lastError: string | null = null;
    let retainedCount = 0;

    const buildSnapshotHealth = (): LineProsSnapshotHealth => ({
      path: snapshotPath ?? "",
      format: lastMeta?.format ?? 1,
      version: lastMeta?.version ?? 1,
      lastRows,
      lastCompressedBytes,
      lastUncompressedBytes: lastMeta?.uncompressedBytes ?? 0,
      lastRatio:
        lastMeta !== null && lastCompressedBytes > 0
          ? Number(
              (lastMeta.uncompressedBytes / lastCompressedBytes).toFixed(2),
            )
          : 0,
      lastCrc32: lastMeta?.crc32 ?? null,
      saltFingerprint: getLineProsIpMaskSaltFingerprint(),
      saltMismatch: lastSaltMismatch,
      lastWriteAt,
      ageMs:
        lastWriteAt !== null
          ? Math.max(0, Date.now() - Date.parse(lastWriteAt))
          : null,
      intervalMs: snapshotIntervalMs,
      tickMs: lastTickMs,
      tickInFlight,
      errorCount,
      lastError,
      retained: retainedCount,
    });

    const recordSaved = (
      res: RingSnapshotResult,
      sync: boolean,
      t0: number,
    ): void => {
      lastSavedWriteSeq = started.stream.ring.writeSeq;
      lastMeta = res.meta;
      lastRows = res.rows;
      lastCompressedBytes = res.compressedBytes;
      lastWriteAt = res.meta.writtenAt;
      lastTickMs = Number((performance.now() - t0).toFixed(2));
      lastSaltMismatch = false;
      retainedCount = res.retained;
      console.log(
        `[linepros-snapshot] saved rows=${res.rows} raw=${res.rawBytes}B zst=${res.compressedBytes}B crc=${res.meta.crc32} keep=${res.retained} sync=${sync} ms=${res.durationMs}`,
      );
    };

    const persistSnapshotSync = (): void => {
      if (snapshotPath === null || tickInFlight) return;
      if (started.stream.ring.writeSeq === lastSavedWriteSeq) return;
      tickInFlight = true;
      const t0 = performance.now();
      try {
        const res = saveRingSnapshotZstSync(started.stream.ring, snapshotPath, {
          level: snapshotLevel,
          keep: snapshotKeep,
        });
        recordSaved(res, true, t0);
      } catch (err) {
        errorCount += 1;
        lastError = err instanceof Error ? err.message : String(err);
        console.error(`[linepros-snapshot] save error: ${lastError}`);
      } finally {
        tickInFlight = false;
      }
    };

    const persistSnapshot = async (): Promise<void> => {
      if (snapshotPath === null || tickInFlight) return;
      if (started.stream.ring.writeSeq === lastSavedWriteSeq) return;
      tickInFlight = true;
      const t0 = performance.now();
      try {
        const res = await saveRingSnapshotZst(
          started.stream.ring,
          snapshotPath,
          { level: snapshotLevel, keep: snapshotKeep },
        );
        recordSaved(res, false, t0);
      } catch (err) {
        errorCount += 1;
        lastError = err instanceof Error ? err.message : String(err);
        console.error(`[linepros-snapshot] save error: ${lastError}`);
      } finally {
        tickInFlight = false;
      }
    };

    if (snapshotPath !== null) {
      started.stream.setSnapshotMeta(buildSnapshotHealth);
      const cleaned = await cleanOrphanSnapshotTmp(dirname(snapshotPath));
      if (cleaned > 0) {
        console.log(`[linepros-snapshot] cleaned orphan tmp files=${cleaned}`);
      }
      try {
        const restored = await restoreRingSnapshotZst(
          started.stream.ring,
          snapshotPath,
        );
        if (!restored.missing) {
          lastSavedWriteSeq = started.stream.ring.writeSeq;
          lastMeta = restored.meta;
          lastRows = restored.loaded;
          lastCompressedBytes = Bun.file(restored.path).size;
          lastWriteAt = restored.meta?.writtenAt ?? null;
          lastSaltMismatch = restored.saltMismatch;
          console.log(
            `[linepros-snapshot] restored loaded=${restored.loaded} rejected=${restored.rejected} saltMismatch=${restored.saltMismatch} crc=${restored.meta?.crc32 ?? "none"} ms=${restored.durationMs}`,
          );
        }
      } catch (err) {
        errorCount += 1;
        lastError = err instanceof Error ? err.message : String(err);
        console.error(`[linepros-snapshot] restore error: ${lastError}`);
      }
      const timer = setInterval(() => {
        void persistSnapshot();
      }, snapshotIntervalMs);
      timer.unref?.();
      const procEvents = process as NodeJS.EventEmitter;
      const onMemoryPressure = (level: unknown): void => {
        const critical = level === "critical";
        const footprintBefore = lineprosMemoryFootprintBytes();
        if (critical) {
          persistSnapshotSync();
        }
        Bun.gc(critical);
        console.warn(
          `[linepros-mcp] memoryPressure level=${String(level)} action=${critical ? "snapshot-sync+gc" : "gc"} footprint=${footprintBefore ?? "n/a"}->${lineprosMemoryFootprintBytes() ?? "n/a"}`,
        );
      };
      procEvents.on("memoryPressure", onMemoryPressure);
      const onShutdown = (): void => {
        clearInterval(timer);
        procEvents.off("memoryPressure", onMemoryPressure);
        persistSnapshotSync();
        void started.close().finally(() => process.exit(0));
      };
      process.once("SIGINT", onShutdown);
      process.once("SIGTERM", onShutdown);
    } else {
      const procEvents = process as NodeJS.EventEmitter;
      const onMemoryPressure = (level: unknown): void => {
        const critical = level === "critical";
        const footprintBefore = lineprosMemoryFootprintBytes();
        Bun.gc(critical);
        console.warn(
          `[linepros-mcp] memoryPressure level=${String(level)} action=gc footprint=${footprintBefore ?? "n/a"}->${lineprosMemoryFootprintBytes() ?? "n/a"}`,
        );
      };
      procEvents.on("memoryPressure", onMemoryPressure);
      const onShutdown = (): void => {
        procEvents.off("memoryPressure", onMemoryPressure);
        void started.close().finally(() => process.exit(0));
      };
      process.once("SIGINT", onShutdown);
      process.once("SIGTERM", onShutdown);
    }

    console.log(
      `linepros mcp on http://${started.server.hostname}:${started.server.port}/mcp (ingest: POST /ingest, ws: GET /ingest/ws, health: GET /healthz, ipMaskSalt=${salt.source}, snapshot=${snapshotPath ?? "off"})`,
    );
  }
}
