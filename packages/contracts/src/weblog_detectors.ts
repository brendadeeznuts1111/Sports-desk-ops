/**
 * Zero-dependency WebLog behavioral integrity detector & IP/CIDR classifier SSOT shared across
 * `sportsdesk-ops` (`lib/f402_weblog.ts`), `sportsdesk-ops-surveillance-dashboard`
 * (`packages/contracts`), and `sportsdesk-cloudflare-ops` (`src/desk_reports.ts`).
 *
 * Pure TypeScript only — zero `node:*`, `bun:*`, or DOM globals so it runs safely in Bun servers,
 * Cloudflare Workers, and standalone plugins.
 */

export const BOT_RING_IP_CLASS = "BOT_RING_140_248" as const;

export const WEBLOG_DETECTOR_THRESHOLDS = Object.freeze({
  SNIPER_STRICT_MAX_LATENCY_MS: 5_000,
  SNIPER_STRICT_MIN_BETS: 3,
  SNIPER_BURST_MAX_MS: 15_000,
  SNIPER_TWIN_MIN_ACCOUNTS: 2,
  SNIPER_TWIN_WINDOW_MS: 60_000,
  CROSS_OFFICE_MIN_ACCOUNTS: 2,
  LINE_SHOPPER_MIN_DURATION_MS: 120_000,
  BOT_RING_MIN_ACCOUNTS: 3,
  BOT_RING_MIN_BETS: 4,
  BOT_RING_MAX_CADENCE_CV: 0.25,
  BEARD_WINDOW_MS: 90_000,
  BEARD_MIN_ACCOUNTS: 3,
  BEARD_MIN_COMBINED_CENTS: 1_000_000,
  SYNC_BURST_WINDOW_MS: 3_000,
  SYNC_BURST_MIN_ACCOUNTS: 3,
  CUMULATIVE_BEARD_MIN_ACCOUNTS: 3,
  CUMULATIVE_BEARD_MIN_CENTS: 2_500_000,
  SLOW_SNIPER_MIN_BETS: 3,
  SLOW_SNIPER_MIN_AVG_CLV_BPS: 150,
  GATE_WL_01_MAX_MALFORMED_RATE: 0.01,
});

export const BotRingReasonBit = {
  NONE: 0,
  KNOWN_PREFIX: 1 << 0, // e.g. BOT_RING_140_248 (140.248.0.0/16)
  CADENCE_CV: 1 << 1, // shared non-carrier subnet >= 3 accounts AND per-account >= 4 bets with CV <= 0.25
} as const;

export type BotRingReasonMask = number;
export type SniperTier = "NONE" | "TIER_2_BURST" | "TIER_1_STRICT";

/** Customer login in the shared weblog contract; the alias keeps the package string-based. */
export type WeblogCustomerId = string;

export interface RotationBetEvent {
  readonly customerId: WeblogCustomerId;
  readonly timestampMs: number;
  readonly stakeCents: number;
}

/** Parse dotted IPv4 string into an unsigned 32-bit integer, or `null` if invalid. */
export function ipToUint32(ip: string): number | null {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (
    ((nums[0]! << 24) | (nums[1]! << 16) | (nums[2]! << 8) | nums[3]!) >>> 0
  );
}

/** Parse an IPv6 address into its upper 64-bit network prefix as a `bigint`, or `null` if invalid. */
export function ipv6To64(ip: string): bigint | null {
  const text = ip.trim().replace(/^\[|\]$/g, "");
  if (!text.includes(":")) return null;
  const [head, tail] = text.split("::");
  const left = head === undefined || head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const fill = 8 - left.length - right.length;
  if (fill < 0) return null;
  const parts = [...left, ...Array<string>(fill).fill("0"), ...right];
  if (parts.length !== 8) return null;
  let value = 0n;
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i];
    if (part === undefined || !/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    value = (value << 16n) | BigInt(parseInt(part, 16));
  }
  return value;
}

const IPV6_CARRIERS: ReadonlyArray<{
  readonly name: string;
  readonly value: bigint;
  readonly bits: number;
}> = [
  { name: "IPV6_CARRIER:T_MOBILE", value: ipv6To64("2607:fb90::")!, bits: 28 },
  { name: "IPV6_CARRIER:T_MOBILE", value: ipv6To64("2607:fc20::")!, bits: 32 },
  { name: "IPV6_CARRIER:VERIZON", value: ipv6To64("2600:1000::")!, bits: 24 },
  { name: "IPV6_CARRIER:ATT", value: ipv6To64("2600:380::")!, bits: 24 },
  { name: "IPV6_CARRIER:ICLOUD", value: ipv6To64("2606:54c0::")!, bits: 32 },
  { name: "IPV6_CARRIER:ICLOUD", value: ipv6To64("2a09:bac0::")!, bits: 29 },
];

const IPV4_CIDRS: ReadonlyArray<{
  readonly name: string;
  readonly net: number;
  readonly mask: number;
}> = [
  {
    name: "CGNAT",
    net: ipToUint32("100.64.0.0")!,
    mask: ipToUint32("255.192.0.0")!,
  },
  {
    name: "T_MOBILE",
    net: ipToUint32("172.56.0.0")!,
    mask: ipToUint32("255.252.0.0")!,
  },
  {
    name: "VERIZON_192",
    net: ipToUint32("174.192.0.0")!,
    mask: ipToUint32("255.240.0.0")!,
  },
  {
    name: "VERIZON_208",
    net: ipToUint32("174.208.0.0")!,
    mask: ipToUint32("255.240.0.0")!,
  },
  {
    name: "ICLOUD_RELAY",
    net: ipToUint32("146.75.0.0")!,
    mask: ipToUint32("255.255.0.0")!,
  },
  {
    name: BOT_RING_IP_CLASS,
    net: ipToUint32("140.248.0.0")!,
    mask: ipToUint32("255.255.0.0")!,
  },
];

export const SHARED_CARRIER_OR_RELAY_IP_CLASSES: ReadonlySet<string> = new Set([
  "CGNAT",
  "T_MOBILE",
  "VERIZON_192",
  "VERIZON_208",
  "ICLOUD_RELAY",
]);

/**
 * Returns true when `ipClass` represents a shared carrier NAT or privacy relay (high subnet
 * collision noise).
 */
export function isSharedCarrierOrRelayIpClass(ipClass: string): boolean {
  const normalized = ipClass.trim().toUpperCase();
  return (
    SHARED_CARRIER_OR_RELAY_IP_CLASSES.has(normalized) ||
    normalized.startsWith("IPV6_CARRIER:")
  );
}

/** Classify an IPv6 address into carrier class + hex `/64` prefix. */
export function classifyIpv6(ip: string): {
  readonly className: string;
  readonly prefix64: string | null;
} {
  const value = ipv6To64(ip);
  if (value === null) return { className: "UNKNOWN", prefix64: null };
  for (const carrier of IPV6_CARRIERS) {
    if (
      value >> BigInt(64 - carrier.bits) ===
      carrier.value >> BigInt(64 - carrier.bits)
    ) {
      return { className: carrier.name, prefix64: value.toString(16) };
    }
  }
  return { className: "IPV6_OTHER_64", prefix64: value.toString(16) };
}

/** Classify an IPv4 or IPv6 address (or CIDR base) using the canonical unsigned CIDR table. */
export function classifyIp(ip: string): string {
  const trimmed = ip.trim();
  if (trimmed === "") return "UNKNOWN";
  const host = trimmed.includes("/") ? (trimmed.split("/")[0] ?? "") : trimmed;
  const value = ipToUint32(host);
  if (value === null) return classifyIpv6(host).className;
  for (const cidr of IPV4_CIDRS) {
    if ((value & cidr.mask) >>> 0 === cidr.net) return cidr.name;
  }
  return "OTHER";
}

/** Pure float-isolated per-account cadence CV (`stddev / mean`). */
export function computeAccountCadenceCv(
  accountSortedBetTimestampsMs: readonly number[],
): number | null {
  const n = accountSortedBetTimestampsMs.length;
  if (n < WEBLOG_DETECTOR_THRESHOLDS.BOT_RING_MIN_BETS) return null;

  const gaps = n - 1;
  let sum = 0;
  for (let i = 1; i < n; i++) {
    sum +=
      accountSortedBetTimestampsMs[i]! - accountSortedBetTimestampsMs[i - 1]!;
  }
  const mean = sum / gaps;
  if (mean <= 0) return null;

  let sqDiff = 0;
  for (let i = 1; i < n; i++) {
    const diff =
      accountSortedBetTimestampsMs[i]! -
      accountSortedBetTimestampsMs[i - 1]! -
      mean;
    sqDiff += diff * diff;
  }
  return Math.sqrt(sqDiff / gaps) / mean;
}

/** Zero-wager session lasting >= 120,000 ms. */
export function isLineShopper(wagerCount: number, durationMs: number): boolean {
  return (
    wagerCount === 0 &&
    durationMs >= WEBLOG_DETECTOR_THRESHOLDS.LINE_SHOPPER_MIN_DURATION_MS
  );
}

/**
 * Unified execution-sniper classifier:
 *
 * - `TIER_1_STRICT`: >= 3 bet latencies with median <= 5,000 ms
 * - `TIER_2_BURST`: first bet in [0, 15,000) ms from session start OR any consecutive gap <= 15,000
 *   ms
 */
export function classifyExecutionSniper(
  latenciesMs: readonly number[],
  sortedBetTimestampsMs: readonly number[],
  firstBetDelayMs: number | null,
  isProtected = false,
): SniperTier {
  if (isProtected) return "NONE";

  if (latenciesMs.length >= WEBLOG_DETECTOR_THRESHOLDS.SNIPER_STRICT_MIN_BETS) {
    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const mid = sorted.length >>> 1;
    const median =
      sorted.length % 2 === 1
        ? sorted[mid]!
        : Math.trunc((sorted[mid - 1]! + sorted[mid]!) / 2);
    if (median <= WEBLOG_DETECTOR_THRESHOLDS.SNIPER_STRICT_MAX_LATENCY_MS) {
      return "TIER_1_STRICT";
    }
  }

  if (
    firstBetDelayMs !== null &&
    firstBetDelayMs >= 0 &&
    firstBetDelayMs < WEBLOG_DETECTOR_THRESHOLDS.SNIPER_BURST_MAX_MS
  ) {
    return "TIER_2_BURST";
  }

  for (let i = 1; i < sortedBetTimestampsMs.length; i++) {
    if (
      sortedBetTimestampsMs[i]! - sortedBetTimestampsMs[i - 1]! <=
      WEBLOG_DETECTOR_THRESHOLDS.SNIPER_BURST_MAX_MS
    ) {
      return "TIER_2_BURST";
    }
  }

  return "NONE";
}

/**
 * Per-account bot-ring classifier preserving per-account cadence CV semantics
 * (`custBetTimes.get(cid)`) on a shared subnet (`>= 3` accounts).
 */
export function classifyBotRingAccountMask(
  hasKnownBotPrefix: boolean,
  sharedSubnetAccounts: number,
  accountSortedBetTimestampsMs: readonly number[],
): BotRingReasonMask {
  let mask: BotRingReasonMask = BotRingReasonBit.NONE;

  if (hasKnownBotPrefix) {
    mask |= BotRingReasonBit.KNOWN_PREFIX;
  }

  if (
    sharedSubnetAccounts >= WEBLOG_DETECTOR_THRESHOLDS.BOT_RING_MIN_ACCOUNTS
  ) {
    const cv = computeAccountCadenceCv(accountSortedBetTimestampsMs);
    if (
      cv !== null &&
      cv <= WEBLOG_DETECTOR_THRESHOLDS.BOT_RING_MAX_CADENCE_CV
    ) {
      mask |= BotRingReasonBit.CADENCE_CV;
    }
  }

  return mask;
}

/**
 * Sliding-window split-volume beard detector (integer cents). Returns sorted distinct `customerId`s
 * participating in any 90s window with >= 3 distinct accounts and >= $10,000.00 (1_000_000 cents)
 * combined stake.
 */
export function detectSplitVolumeBeards(
  rotationEvents: readonly RotationBetEvent[],
): string[] {
  if (rotationEvents.length < WEBLOG_DETECTOR_THRESHOLDS.BEARD_MIN_ACCOUNTS) {
    return [];
  }

  const sorted = [...rotationEvents].sort(
    (a, b) => a.timestampMs - b.timestampMs,
  );
  const flagged = new Set<string>();
  const windowCounts = new Map<string, number>();

  let left = 0;
  let windowCents = 0;

  for (let right = 0; right < sorted.length; right++) {
    const ev = sorted[right]!;
    windowCents += ev.stakeCents;
    windowCounts.set(ev.customerId, (windowCounts.get(ev.customerId) ?? 0) + 1);

    while (
      ev.timestampMs - sorted[left]!.timestampMs >
      WEBLOG_DETECTOR_THRESHOLDS.BEARD_WINDOW_MS
    ) {
      const drop = sorted[left]!;
      windowCents -= drop.stakeCents;
      const next = (windowCounts.get(drop.customerId) ?? 1) - 1;
      if (next <= 0) windowCounts.delete(drop.customerId);
      else windowCounts.set(drop.customerId, next);
      left++;
    }

    if (
      windowCounts.size >= WEBLOG_DETECTOR_THRESHOLDS.BEARD_MIN_ACCOUNTS &&
      windowCents >= WEBLOG_DETECTOR_THRESHOLDS.BEARD_MIN_COMBINED_CENTS
    ) {
      for (const cid of windowCounts.keys()) flagged.add(cid);
    }
  }

  return Array.from(flagged).sort();
}

/**
 * Evasion detector 1 — Synchronous burst ring (closes human-jittered CV > 0.25 blind spot): flags
 * sorted distinct accounts firing together on the same rotation within `<= 3,000 ms` across `>= 3`
 * distinct accounts.
 */
export function detectSynchronousBurstRing(
  rotationEvents: readonly RotationBetEvent[],
): string[] {
  if (
    rotationEvents.length < WEBLOG_DETECTOR_THRESHOLDS.SYNC_BURST_MIN_ACCOUNTS
  ) {
    return [];
  }

  const sorted = [...rotationEvents].sort(
    (a, b) => a.timestampMs - b.timestampMs,
  );
  const flagged = new Set<string>();
  const windowCounts = new Map<string, number>();

  let left = 0;
  for (let right = 0; right < sorted.length; right++) {
    const ev = sorted[right]!;
    windowCounts.set(ev.customerId, (windowCounts.get(ev.customerId) ?? 0) + 1);

    while (
      ev.timestampMs - sorted[left]!.timestampMs >
      WEBLOG_DETECTOR_THRESHOLDS.SYNC_BURST_WINDOW_MS
    ) {
      const drop = sorted[left]!;
      const next = (windowCounts.get(drop.customerId) ?? 1) - 1;
      if (next <= 0) windowCounts.delete(drop.customerId);
      else windowCounts.set(drop.customerId, next);
      left++;
    }

    if (
      windowCounts.size >= WEBLOG_DETECTOR_THRESHOLDS.SYNC_BURST_MIN_ACCOUNTS
    ) {
      for (const cid of windowCounts.keys()) flagged.add(cid);
    }
  }

  return Array.from(flagged).sort();
}

/**
 * Evasion detector 2 — Event-lifetime cumulative beard splitting (closes paced <$10k/90s blind
 * spot): flags sorted distinct accounts when `>= 3` distinct accounts accumulate `>= $25,000.00`
 * (`2_500_000` cents) across the full rotation lifetime.
 */
export function detectCumulativeRotationBeards(
  rotationEvents: readonly RotationBetEvent[],
): string[] {
  if (
    rotationEvents.length <
    WEBLOG_DETECTOR_THRESHOLDS.CUMULATIVE_BEARD_MIN_ACCOUNTS
  ) {
    return [];
  }

  const accounts = new Set<string>();
  let totalCents = 0;
  for (const ev of rotationEvents) {
    accounts.add(ev.customerId);
    totalCents += ev.stakeCents;
  }

  if (
    accounts.size >= WEBLOG_DETECTOR_THRESHOLDS.CUMULATIVE_BEARD_MIN_ACCOUNTS &&
    totalCents >= WEBLOG_DETECTOR_THRESHOLDS.CUMULATIVE_BEARD_MIN_CENTS
  ) {
    return Array.from(accounts).sort();
  }
  return [];
}

/**
 * Evasion detector 3 — Slow-sniper CLV correlation (closes >5s latency / >15s gap blind spot):
 * flags accounts with `>= 3` bets whose mean CLV in basis points is `>= +150 bps` (+1.5%).
 */
export function isSlowSniperByClv(
  clvBpsList: readonly number[],
  isProtected = false,
): boolean {
  if (
    isProtected ||
    clvBpsList.length < WEBLOG_DETECTOR_THRESHOLDS.SLOW_SNIPER_MIN_BETS
  ) {
    return false;
  }
  let sum = 0;
  for (const bps of clvBpsList) sum += bps;
  return (
    sum / clvBpsList.length >=
    WEBLOG_DETECTOR_THRESHOLDS.SLOW_SNIPER_MIN_AVG_CLV_BPS
  );
}

// ── 4-Lane BitSet32 Triage Signal Registry (bits 0..18, pure JS / Worker-safe) ─

export type TriageLane =
  | "INTEGRITY_COMPLIANCE"
  | "TRADING_RISK"
  | "CONTEXT_MODIFIER"
  | "CONFOUNDER_GATE";

export type PatternFamily =
  | "TEMPORAL"
  | "PHASE_SYNC"
  | "STRUCTURING"
  | "ADVERSE_SELECTION"
  | "SUBSTRATE"
  | "CONFOUNDER";

export type InputTier = "WEBLOG_ONLY" | "WAGER_JOIN" | "CLV_JOIN";

export interface SignalMeta {
  readonly bit: number;
  readonly lane: TriageLane;
  readonly family: PatternFamily;
  readonly inputTier: InputTier;
  /**
   * True when shared carrier NAT or privacy relays invalidate this signal's grouping precondition.
   * Note: `BOT_CADENCE_CV` (`BotRingReasonBit.CADENCE_CV`) requires BOTH `sharedSubnetAccounts >=
   * 3` (subnet-grouped) AND per-account `CV <= 0.25`, so carrier NAT inflates its subnet
   * precondition; solo timing detectors (`SNIPER_*`, `POST_BLOCK_RETRY_LOOP`) remain
   * `subnetSensitive: false`.
   */
  readonly subnetSensitive: boolean;
}

export const SIGNAL_META = Object.freeze({
  // Integrity (bits 0..11)
  SNIPER_STRICT_LATENCY: Object.freeze({
    bit: 0,
    lane: "INTEGRITY_COMPLIANCE",
    family: "TEMPORAL",
    inputTier: "WAGER_JOIN",
    subnetSensitive: false,
  }),
  SNIPER_BURST_CADENCE: Object.freeze({
    bit: 1,
    lane: "INTEGRITY_COMPLIANCE",
    family: "TEMPORAL",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
  BOT_CADENCE_CV: Object.freeze({
    bit: 2,
    lane: "INTEGRITY_COMPLIANCE",
    family: "TEMPORAL",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: true,
  }),
  POST_BLOCK_RETRY_LOOP: Object.freeze({
    bit: 3,
    lane: "INTEGRITY_COMPLIANCE",
    family: "TEMPORAL",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
  SYNC_BURST_RING: Object.freeze({
    bit: 4,
    lane: "INTEGRITY_COMPLIANCE",
    family: "PHASE_SYNC",
    inputTier: "WAGER_JOIN",
    subnetSensitive: false,
  }),
  SNIPER_TWIN_PAIR: Object.freeze({
    bit: 5,
    lane: "INTEGRITY_COMPLIANCE",
    family: "PHASE_SYNC",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: true,
  }),
  BOT_BLOCK_LOCK_CONTENTION: Object.freeze({
    bit: 6,
    lane: "INTEGRITY_COMPLIANCE",
    family: "PHASE_SYNC",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
  BEHAVIORAL_COSINE_CLONE: Object.freeze({
    bit: 7,
    lane: "INTEGRITY_COMPLIANCE",
    family: "PHASE_SYNC",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
  SPLIT_VOLUME_BEARD_90S: Object.freeze({
    bit: 8,
    lane: "INTEGRITY_COMPLIANCE",
    family: "STRUCTURING",
    inputTier: "WAGER_JOIN",
    subnetSensitive: false,
  }),
  CUMULATIVE_ROTATION_BEARD: Object.freeze({
    bit: 9,
    lane: "INTEGRITY_COMPLIANCE",
    family: "STRUCTURING",
    inputTier: "WAGER_JOIN",
    subnetSensitive: false,
  }),
  KNOWN_BOT_PREFIX_140_248: Object.freeze({
    bit: 10,
    lane: "INTEGRITY_COMPLIANCE",
    family: "SUBSTRATE",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
  SHARED_SUBNET_SKIN_CLUSTER: Object.freeze({
    bit: 11,
    lane: "INTEGRITY_COMPLIANCE",
    family: "SUBSTRATE",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: true,
  }),
  // Trading (bits 12..14)
  SLOW_SNIPER_CLV: Object.freeze({
    bit: 12,
    lane: "TRADING_RISK",
    family: "ADVERSE_SELECTION",
    inputTier: "CLV_JOIN",
    subnetSensitive: false,
  }),
  LINE_SHOPPER_ZERO_FILL: Object.freeze({
    bit: 13,
    lane: "TRADING_RISK",
    family: "ADVERSE_SELECTION",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
  LIMIT_BOUNDARY_PROBE: Object.freeze({
    bit: 14,
    lane: "TRADING_RISK",
    family: "STRUCTURING",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
  // Context (bits 15..16) — modifier only, never standalone
  PROXY_OR_DATACENTER_EXIT: Object.freeze({
    bit: 15,
    lane: "CONTEXT_MODIFIER",
    family: "SUBSTRATE",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
  RAPID_IP_OR_DEVICE_SWITCH: Object.freeze({
    bit: 16,
    lane: "CONTEXT_MODIFIER",
    family: "SUBSTRATE",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
  // Suppression / Confounders (bits 17..18) — non-alerting
  SHARED_CARRIER_OR_RELAY_IP_CLASSES: Object.freeze({
    bit: 17,
    lane: "CONFOUNDER_GATE",
    family: "CONFOUNDER",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
  NEGATIVE_CONTROLS: Object.freeze({
    bit: 18,
    lane: "CONFOUNDER_GATE",
    family: "CONFOUNDER",
    inputTier: "WEBLOG_ONLY",
    subnetSensitive: false,
  }),
} as const satisfies Record<string, SignalMeta>);

export type SignalCode = keyof typeof SIGNAL_META;

/**
 * Validate that every signal bit is an integer in `[0, 29]` (signed 30-bit SMI) with zero
 * collisions.
 */
export function assertUniqueSmiSignalBits(
  registry: Readonly<Record<string, { readonly bit: number }>>,
): number {
  let seen = 0;
  for (const [code, meta] of Object.entries(registry)) {
    if (!Number.isInteger(meta.bit) || meta.bit < 0 || meta.bit > 29) {
      throw new RangeError(
        `Signal ${code} bit out of SMI range [0..29]: ${meta.bit}`,
      );
    }
    const bit = 1 << meta.bit;
    if ((seen & bit) !== 0) {
      throw new RangeError(`Duplicate signal bit ${meta.bit} on ${code}`);
    }
    seen |= bit;
  }
  return seen;
}

export function signalBit(code: SignalCode): number {
  return 1 << SIGNAL_META[code].bit;
}

function maskWhere(pred: (meta: SignalMeta) => boolean): number {
  let out = 0;
  for (const meta of Object.values(SIGNAL_META)) {
    if (pred(meta)) out |= 1 << meta.bit;
  }
  return out;
}

// Fail-fast module-init check for unique SMI bits (explicit `: number` for `isolatedDeclarations`)
export const ALL_SIGNALS_MASK: number = assertUniqueSmiSignalBits(SIGNAL_META); // 0x0007_ffff
export const INTEGRITY_MASK: number = maskWhere(
  (m) => m.lane === "INTEGRITY_COMPLIANCE",
); // 0x0000_0fff
export const TRADING_MASK: number = maskWhere((m) => m.lane === "TRADING_RISK"); // 0x0000_7000
export const CONTEXT_MASK: number = maskWhere(
  (m) => m.lane === "CONTEXT_MODIFIER",
); // 0x0001_8000
export const SUPPRESSION_MASK: number = maskWhere(
  (m) => m.lane === "CONFOUNDER_GATE",
); // 0x0006_0000
export const ACTIVE_ALERT_MASK: number = INTEGRITY_MASK | TRADING_MASK; // 0x0000_7fff
export const SUBNET_SENSITIVE_MASK: number = maskWhere(
  (m) => m.subnetSensitive,
); // 0x0000_0824
export const NON_SUBNET_ACTIVE_MASK: number =
  ACTIVE_ALERT_MASK & ~SUBNET_SENSITIVE_MASK; // 0x0000_77db

// Disjoint per-tier bitmasks
export const WEBLOG_ONLY_TIER_MASK: number = maskWhere(
  (m) => m.inputTier === "WEBLOG_ONLY",
);
export const WAGER_JOIN_TIER_MASK: number = maskWhere(
  (m) => m.inputTier === "WAGER_JOIN",
);
export const CLV_JOIN_TIER_MASK: number = maskWhere(
  (m) => m.inputTier === "CLV_JOIN",
);

// Cumulative observability presets (prevents passing disjoint tier masks as `observableMask`)
export const OBSERVABLE_WEBLOG_ONLY: number = WEBLOG_ONLY_TIER_MASK;
export const OBSERVABLE_WAGER_JOIN: number =
  WEBLOG_ONLY_TIER_MASK | WAGER_JOIN_TIER_MASK;
export const OBSERVABLE_FULL: number = ALL_SIGNALS_MASK;

const CARRIER_BIT: number = signalBit("SHARED_CARRIER_OR_RELAY_IP_CLASSES");
const NEGATIVE_CONTROL_BIT: number = signalBit("NEGATIVE_CONTROLS");

export const TRIAGE_LANE_CODE = Object.freeze({
  NONE: 0,
  INTEGRITY_COMPLIANCE: 1,
  TRADING_RISK: 2,
} as const);

export const TRIAGE_FLAG_ALERTABLE: number = 1 << 0;
export const TRIAGE_FLAG_CONTEXT_AMPLIFIED: number = 1 << 1;
export const TRIAGE_FLAG_SUPPRESSED_CARRIER: number = 1 << 2;
export const TRIAGE_FLAG_SUPPRESSED_NEG_CTRL: number = 1 << 3;

/**
 * Stride (`5` Uint32 slots) written by `evaluateTriageMaskInto`:
 *
 * - `[offset + 0]`: `flags | (primaryLaneCode << 8)`
 * - `[offset + 1]`: `effectiveMask` (`0` when `!alertable`)
 * - `[offset + 2]`: `effectiveAlertMask` (`0` when `!alertable`)
 * - `[offset + 3]`: `suppressedBits`
 * - `[offset + 4]`: `unobservableMask`
 */
export const TRIAGE_EVAL_U32_STRIDE: number = 5;

export interface TriageEval {
  readonly alertable: boolean;
  readonly primaryLane: "INTEGRITY_COMPLIANCE" | "TRADING_RISK" | "NONE";
  readonly contextAmplified: boolean;
  /** Surviving alertable bits + context modifiers (`0` whenever `alertable === false`). */
  readonly effectiveMask: number;
  /** Surviving alertable bits only (`alertable === (effectiveAlertMask !== 0)` strictly). */
  readonly effectiveAlertMask: number;
  /** Surviving `CONTEXT_MODIFIER` bits (`0` whenever `alertable === false`). */
  readonly contextMask: number;
  readonly suppressedBits: number;
  readonly suppressedByCarrier: boolean;
  readonly suppressedByNegativeControl: boolean;
  readonly unobservableMask: number;
}

function assertValidTriageInputs(
  rawMask: number,
  observableMask: number,
): void {
  if (!Number.isInteger(rawMask) || rawMask < 0 || rawMask > ALL_SIGNALS_MASK) {
    throw new RangeError(`Invalid triage signal mask: ${rawMask}`);
  }
  if (
    !Number.isInteger(observableMask) ||
    observableMask < 0 ||
    observableMask > ALL_SIGNALS_MASK
  ) {
    throw new RangeError(`Invalid observable signal mask: ${observableMask}`);
  }
  if ((rawMask & ~observableMask) !== 0) {
    throw new RangeError(
      `Signal mask 0x${rawMask.toString(16)} sets bits outside observableMask 0x${observableMask.toString(16)}`,
    );
  }
}

/**
 * Evaluate a 19-bit `BitSet32` triage signal mask against an `observableMask` preset in O(1).
 *
 * - Fails closed (`RangeError`) on out-of-range masks or signals outside `observableMask`.
 * - `SHARED_CARRIER_OR_RELAY_IP_CLASSES` strips only `SUBNET_SENSITIVE_MASK`.
 * - `NEGATIVE_CONTROLS` suppresses all remaining `ACTIVE_ALERT_MASK` bits while preserving
 *   `suppressedBits`.
 * - `alertable === (effectiveAlertMask !== 0) === (effectiveMask !== 0)` holds strictly.
 */
export function evaluateTriageMask(
  rawMask: number,
  observableMask: number = OBSERVABLE_FULL,
): TriageEval {
  assertValidTriageInputs(rawMask, observableMask);

  const hasCarrier = (rawMask & CARRIER_BIT) !== 0;
  const hasNegativeControl = (rawMask & NEGATIVE_CONTROL_BIT) !== 0;

  const carrierSuppressedBits = hasCarrier
    ? rawMask & SUBNET_SENSITIVE_MASK
    : 0;
  const afterCarrier = rawMask & ~carrierSuppressedBits;
  const negSuppressedBits = hasNegativeControl
    ? afterCarrier & ACTIVE_ALERT_MASK
    : 0;

  const effectiveAlertMask =
    afterCarrier & ~negSuppressedBits & ACTIVE_ALERT_MASK;
  const hasIntegrity = (effectiveAlertMask & INTEGRITY_MASK) !== 0;
  const hasTrading = (effectiveAlertMask & TRADING_MASK) !== 0;
  const alertable = hasIntegrity || hasTrading;
  const contextMask = alertable ? rawMask & CONTEXT_MASK : 0;

  return {
    alertable,
    primaryLane: hasIntegrity
      ? "INTEGRITY_COMPLIANCE"
      : hasTrading
        ? "TRADING_RISK"
        : "NONE",
    contextAmplified: contextMask !== 0,
    effectiveMask: alertable ? effectiveAlertMask | contextMask : 0,
    effectiveAlertMask,
    contextMask,
    suppressedBits: carrierSuppressedBits | negSuppressedBits,
    suppressedByCarrier: carrierSuppressedBits !== 0,
    suppressedByNegativeControl: negSuppressedBits !== 0,
    unobservableMask: ACTIVE_ALERT_MASK & ~observableMask,
  };
}

/**
 * Zero-allocation SoA variant of `evaluateTriageMask` for tight account-scan loops. Writes
 * `TRIAGE_EVAL_U32_STRIDE` (`5`) `Uint32` words starting at `offset`.
 */
export function evaluateTriageMaskInto(
  rawMask: number,
  observableMask: number,
  outU32: Uint32Array,
  offset = 0,
): void {
  assertValidTriageInputs(rawMask, observableMask);
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset + TRIAGE_EVAL_U32_STRIDE > outU32.length
  ) {
    throw new RangeError(
      `Invalid outU32 offset ${offset} for stride ${TRIAGE_EVAL_U32_STRIDE} (length=${outU32.length})`,
    );
  }

  const hasCarrier = (rawMask & CARRIER_BIT) !== 0;
  const hasNegativeControl = (rawMask & NEGATIVE_CONTROL_BIT) !== 0;

  const carrierSuppressedBits = hasCarrier
    ? rawMask & SUBNET_SENSITIVE_MASK
    : 0;
  const afterCarrier = rawMask & ~carrierSuppressedBits;
  const negSuppressedBits = hasNegativeControl
    ? afterCarrier & ACTIVE_ALERT_MASK
    : 0;

  const effectiveAlertMask =
    afterCarrier & ~negSuppressedBits & ACTIVE_ALERT_MASK;
  const hasIntegrity = (effectiveAlertMask & INTEGRITY_MASK) !== 0;
  const hasTrading = (effectiveAlertMask & TRADING_MASK) !== 0;
  const alertable = hasIntegrity || hasTrading;
  const contextMask = alertable ? rawMask & CONTEXT_MASK : 0;

  let flags = 0;
  if (alertable) flags |= TRIAGE_FLAG_ALERTABLE;
  if (contextMask !== 0) flags |= TRIAGE_FLAG_CONTEXT_AMPLIFIED;
  if (carrierSuppressedBits !== 0) flags |= TRIAGE_FLAG_SUPPRESSED_CARRIER;
  if (negSuppressedBits !== 0) flags |= TRIAGE_FLAG_SUPPRESSED_NEG_CTRL;

  const laneCode = hasIntegrity
    ? TRIAGE_LANE_CODE.INTEGRITY_COMPLIANCE
    : hasTrading
      ? TRIAGE_LANE_CODE.TRADING_RISK
      : TRIAGE_LANE_CODE.NONE;

  outU32[offset] = (flags | (laneCode << 8)) >>> 0;
  outU32[offset + 1] = (alertable ? effectiveAlertMask | contextMask : 0) >>> 0;
  outU32[offset + 2] = effectiveAlertMask >>> 0;
  outU32[offset + 3] = (carrierSuppressedBits | negSuppressedBits) >>> 0;
  outU32[offset + 4] = (ACTIVE_ALERT_MASK & ~observableMask) >>> 0;
}
