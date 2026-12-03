/**
 * Real-time Wager Telemetry Anomaly Detection Engine.
 *
 * Monitors ticket velocity and flags potential sharp-action drift using a Z-score calculation on
 * the 5-minute rolling wager volume against the trailing 60-minute baseline distribution. Pure,
 * deterministic, zero-dependency TypeScript safe for both Node 22 strip-only execution and browser
 * bundles. Advisory-only (`autoExecute: false`).
 *
 * @file Packages/contracts/src/wager_anomaly.ts
 */

import { type WagerChannel, wagerChannelOf } from "./wager_channels.ts";
import type { WagerTier } from "./wager_tokens.ts";

export const ANOMALY_WINDOW_MINUTES = 60;
export const ANOMALY_ROLLING_MINUTES = 5;
export const ANOMALY_ELEVATED_Z_SCORE = 1.5;
export const ANOMALY_WARNING_Z_SCORE = 2.0;
export const ANOMALY_ALERT_Z_SCORE = 2.5;
export const ANOMALY_VELOCITY_SURGE_RATIO = 1.75;
export const ANOMALY_SHARP_SHARE_THRESHOLD_PCT = 35;
export const ANOMALY_POSITIVE_CLV_CENTS = 1.5;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const SHARP_DRIFT_STATUSES = [
  "NOMINAL",
  "ELEVATED",
  "DRIFT_WARNING",
  "SHARP_DRIFT_ALERT",
] as const;

export type SharpDriftStatus = (typeof SHARP_DRIFT_STATUSES)[number];

export interface WagerAnomalyInputRow {
  readonly ticketId?: string | undefined;
  readonly timestamp?: string | null | undefined;
  readonly customerId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly ticketWriter?: string | undefined;
  readonly writer?: WagerChannel | undefined;
  readonly sport?: string | undefined;
  readonly event?: string | undefined;
  readonly selection?: string | undefined;
  readonly riskUsd?: number | undefined;
  readonly volumeUsd?: number | undefined;
  readonly clvCents?: number | null | undefined;
  readonly alertTier?: WagerTier | string | undefined;
  readonly vip?: boolean | undefined;
}

export interface WagerAnomalyOptions {
  /** Anchor epoch ms for the live trailing window. Defaults to `Date.now()`. */
  readonly anchorMs?: number | undefined;
  /** Total trailing lookback window in minutes (default 60). */
  readonly windowMinutes?: number | undefined;
  /** Rolling aggregation window for volume & velocity Z-scores in minutes (default 5). */
  readonly rollingWindowMinutes?: number | undefined;
  /** Z-score threshold for ELEVATED state (default 1.5). */
  readonly elevatedZScore?: number | undefined;
  /** Z-score threshold for DRIFT_WARNING / volume anomaly markers (default 2.0). */
  readonly warningZScore?: number | undefined;
  /** Z-score threshold for SHARP_DRIFT_ALERT escalation (default 2.5). */
  readonly alertZScore?: number | undefined;
  /** Ticket velocity multiple vs baseline required to flag a velocity surge (default 1.75). */
  readonly velocitySurgeRatio?: number | undefined;
  /** Sharp/steam handle percentage inside the active 5m window confirming sharp drift (default 35). */
  readonly sharpShareThresholdPct?: number | undefined;
}

export interface Rolling5mAnomalyPoint {
  readonly bucketMs: number;
  readonly label: string;
  readonly relativeLabel: string;
  readonly minuteVolumeUsd: number;
  readonly minuteTickets: number;
  /** Rolling 5-minute wager volume ending at this minute bucket (USD). */
  readonly rolling5mVolumeUsd: number;
  /** Rolling 5-minute ticket count ending at this minute bucket. */
  readonly rolling5mTickets: number;
  /** Rolling 5-minute ticket velocity (tickets/minute). */
  readonly rolling5mVelocityTpm: number;
  /** Rolling 5-minute sharp/steam/positive-CLV wager volume (USD). */
  readonly rolling5mSharpVolumeUsd: number;
  /** Percentage of rolling 5-minute volume attributable to sharp action (0–100). */
  readonly rolling5mSharpSharePct: number;
  /** Z-score of `rolling5mVolumeUsd` relative to the trailing 5-minute baseline. */
  readonly zScore5m: number;
  /** Z-score of `rolling5mVelocityTpm` relative to the trailing 5-minute velocity baseline. */
  readonly velocityZScore: number;
  /** True when `zScore5m >= warningZScore` (default +2.0σ). */
  readonly isVolumeAnomaly: boolean;
  /** True when volume anomaly coincides with sharp-action or velocity surge confirmation. */
  readonly isSharpDrift: boolean;
}

export interface SharpDriftHotspot {
  readonly event: string;
  readonly sport: string;
  readonly channel: WagerChannel;
  readonly ticketCount: number;
  readonly sharpTicketCount: number;
  readonly volumeUsd: number;
  readonly sharpVolumeUsd: number;
  readonly volumeSharePct: number;
  readonly avgClvCents: number | null;
  readonly dominantTier: string;
}

export interface WagerAnomalyTelemetry {
  readonly status: SharpDriftStatus;
  /** True when elevated/anomalous 5m rolling volume is confirmed as sharp-action drift. */
  readonly isSharpActionDrift: boolean;
  /** Individual trigger booleans for transparent diagnostics and UI telemetry. */
  readonly volumeZScoreBreached: boolean;
  readonly velocitySurgeDetected: boolean;
  readonly sharpConcentrationDetected: boolean;
  readonly windowMode: "live" | "capture";
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly windowMinutes: number;
  readonly rollingWindowMinutes: number;
  /** Active (most recent) 5-minute rolling wager volume in USD. */
  readonly current5mVolumeUsd: number;
  /** Immediately preceding 5-minute rolling wager volume in USD. */
  readonly previous5mVolumeUsd: number;
  /** Baseline mean 5-minute rolling wager volume (USD). */
  readonly baselineMean5mVolumeUsd: number;
  /** Baseline standard deviation of 5-minute rolling wager volume (USD). */
  readonly baselineStdDev5mVolumeUsd: number;
  /** Baseline source: trailing excludes active 5m surge; full_fallback handles flat prior windows. */
  readonly baselineSource: "trailing" | "full_fallback" | "zero_variance";
  /** Z-score of the active 5-minute rolling wager volume. */
  readonly currentZScore5m: number;
  /** Maximum 5-minute rolling volume Z-score observed across the 60-minute window. */
  readonly peakZScore5m: number;
  readonly peakZScoreLabel: string | null;
  /** Active thresholds used for this evaluation. */
  readonly elevatedZThreshold: number;
  readonly warningZThreshold: number;
  readonly alertZThreshold: number;
  /** Active 5-minute ticket count and velocity metrics (tickets/min). */
  readonly current5mTicketCount: number;
  readonly currentVelocityTpm: number;
  readonly previous5mVelocityTpm: number;
  readonly velocityDeltaTpm: number;
  readonly baselineVelocityTpm: number;
  readonly velocityStdDevTpm: number;
  readonly velocityRatio: number;
  readonly velocityZScore: number;
  /** Sharp-action concentration metrics inside the active 5-minute window. */
  readonly active5mSharpVolumeUsd: number;
  readonly active5mSharpTicketCount: number;
  readonly sharpHandleSharePct: number;
  readonly sharpTicketSharePct: number;
  readonly active5mAvgClvCents: number | null;
  readonly active5mUniqueCustomers: number;
  readonly active5mSharpCustomers: number;
  /** Counts of flagged 1-minute buckets across the 60-minute window. */
  readonly anomalyBucketCount: number;
  readonly sharpDriftBucketCount: number;
  readonly includedTickets: number;
  readonly excludedSentinelTickets: number;
  readonly unparsedTimestampTickets: number;
  /** Top events/markets contributing to active 5-minute volume & sharp drift. */
  readonly hotspots: readonly SharpDriftHotspot[];
  /** Human-readable evidence lines describing triggered anomaly conditions. */
  readonly reasons: readonly string[];
  /** Advisory operator guidance; never auto-executes clamps or line moves. */
  readonly operatorDirective: string;
  readonly autoExecute: false;
  /** Full 60-minute rolling 5-minute anomaly series for charting and auditing. */
  readonly points: readonly Rolling5mAnomalyPoint[];
}

const SHARP_TIERS = new Set([
  "CRITICAL",
  "ORIGINATOR_HIGH_RISK",
  "STEAM",
  "STEAM_MOVE",
  "LATENCY",
  "LATENCY_ARB",
]);

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function isSentinelRow(row: WagerAnomalyInputRow): boolean {
  const channel = row.writer ?? wagerChannelOf(row.ticketWriter);
  return channel === "alert" || channel === "blocked";
}

function volumeUsdOf(row: WagerAnomalyInputRow): number {
  if (isSentinelRow(row)) return 0;
  if (
    typeof row.volumeUsd === "number" &&
    Number.isFinite(row.volumeUsd) &&
    row.volumeUsd > 0
  ) {
    return row.volumeUsd;
  }
  if (
    typeof row.riskUsd === "number" &&
    Number.isFinite(row.riskUsd) &&
    row.riskUsd > 0
  ) {
    return row.riskUsd;
  }
  return 0;
}

/**
 * Returns true when a wager carries sharp-action signals: CRITICAL/STEAM/LATENCY tier or positive
 * closing-line value (`clvCents >= 1.5`).
 */
export function isSharpActionWager(row: WagerAnomalyInputRow): boolean {
  if (isSentinelRow(row)) return false;
  const tier =
    typeof row.alertTier === "string" ? row.alertTier.trim().toUpperCase() : "";
  if (SHARP_TIERS.has(tier)) return true;
  if (
    typeof row.clvCents === "number" &&
    Number.isFinite(row.clvCents) &&
    row.clvCents >= ANOMALY_POSITIVE_CLV_CENTS
  ) {
    return true;
  }
  return false;
}

function parseDeskClockSeconds(value: string): number | null {
  const match =
    /^(?:\d{4}-\d{2}-\d{2}[T ])?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i.exec(
      value.trim(),
    );
  if (match === null) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? "0");
  const meridiem = match[4]?.toUpperCase();
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem === "PM" ? 12 : 0);
  } else if (hour > 23) {
    return null;
  }
  if (minute > 59 || second > 59) return null;
  return hour * 3600 + minute * 60 + second;
}

/**
 * Parses ISO 8601, SQL (`YYYY-MM-DD HH:MM:SS(.mmm)`), and desk wall-clock (`7:45:03 PM ET`,
 * `14:32:01`) timestamps into epoch ms.
 */
export function parseAnomalyWagerTimestampMs(
  raw: string | undefined | null,
  anchorMs: number,
): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const normalized = trimmed.includes("T")
      ? trimmed
      : trimmed.replace(" ", "T");
    const parsed = Date.parse(normalized);
    if (!Number.isNaN(parsed)) return parsed;
  }

  const secOfDay = parseDeskClockSeconds(trimmed);
  if (secOfDay !== null) {
    const anchorDate = new Date(anchorMs);
    const midnightLocal = new Date(
      anchorDate.getFullYear(),
      anchorDate.getMonth(),
      anchorDate.getDate(),
      0,
      0,
      0,
      0,
    ).getTime();
    let candidate = midnightLocal + secOfDay * 1000;
    if (candidate - anchorMs > 12 * 3_600_000) {
      candidate -= DAY_MS;
    } else if (anchorMs - candidate > 12 * 3_600_000) {
      candidate += DAY_MS;
    }
    return candidate;
  }

  const generic = Date.parse(trimmed);
  return Number.isNaN(generic) ? null : generic;
}

function formatMinuteClock(epochMs: number): string {
  const d = new Date(epochMs);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatCompactUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd === 0) return "$0";
  const abs = Math.abs(usd);
  const sign = usd < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(2)}k`;
  return `${sign}$${Math.round(abs).toLocaleString("en-US")}`;
}

interface MeanStdResult {
  readonly mean: number;
  readonly stdDev: number;
}

function computeMeanStd(
  values: Float64Array,
  startIdx: number,
  endIdxInclusive: number,
): MeanStdResult {
  const count = endIdxInclusive - startIdx + 1;
  if (count <= 0) return { mean: 0, stdDev: 0 };
  let sum = 0;
  for (let i = startIdx; i <= endIdxInclusive; i += 1) {
    sum += values[i] ?? 0;
  }
  const mean = sum / count;
  let varianceSum = 0;
  for (let i = startIdx; i <= endIdxInclusive; i += 1) {
    const diff = (values[i] ?? 0) - mean;
    varianceSum += diff * diff;
  }
  return { mean, stdDev: Math.sqrt(varianceSum / count) };
}

interface ParsedAnomalyRow {
  readonly tsMs: number;
  readonly volumeUsd: number;
  readonly isSharp: boolean;
  readonly clvCents: number | null;
  readonly customerId: string;
  readonly event: string;
  readonly sport: string;
  readonly channel: WagerChannel;
  readonly alertTier: string;
}

interface HotspotAccumulator {
  readonly event: string;
  readonly sport: string;
  readonly channel: WagerChannel;
  ticketCount: number;
  sharpTicketCount: number;
  volumeUsd: number;
  sharpVolumeUsd: number;
  clvSum: number;
  clvCount: number;
  criticalCount: number;
  steamCount: number;
  latencyCount: number;
}

/**
 * Evaluates real-time wager ticket velocity and 5-minute rolling wager volume Z-score anomaly
 * detection to flag potential sharp-action drift across the trailing 60-minute window.
 */
export function detectWagerVelocityAnomaly(
  wagers: readonly WagerAnomalyInputRow[],
  options: WagerAnomalyOptions = {},
): WagerAnomalyTelemetry {
  const windowMinutes = Math.max(
    10,
    Math.min(180, Math.round(options.windowMinutes ?? ANOMALY_WINDOW_MINUTES)),
  );
  const rollingWindowMinutes = Math.max(
    2,
    Math.min(
      Math.floor(windowMinutes / 2),
      Math.round(options.rollingWindowMinutes ?? ANOMALY_ROLLING_MINUTES),
    ),
  );
  const warningZThreshold =
    typeof options.warningZScore === "number" &&
    Number.isFinite(options.warningZScore) &&
    options.warningZScore > 0
      ? round2(options.warningZScore)
      : ANOMALY_WARNING_Z_SCORE;
  const elevatedZThreshold =
    typeof options.elevatedZScore === "number" &&
    Number.isFinite(options.elevatedZScore) &&
    options.elevatedZScore > 0
      ? round2(Math.min(options.elevatedZScore, warningZThreshold))
      : round2(Math.min(ANOMALY_ELEVATED_Z_SCORE, warningZThreshold * 0.75));
  const alertZThreshold =
    typeof options.alertZScore === "number" &&
    Number.isFinite(options.alertZScore) &&
    options.alertZScore > 0
      ? round2(Math.max(options.alertZScore, warningZThreshold))
      : round2(Math.max(ANOMALY_ALERT_Z_SCORE, warningZThreshold + 0.5));
  const velocitySurgeRatio =
    typeof options.velocitySurgeRatio === "number" &&
    Number.isFinite(options.velocitySurgeRatio) &&
    options.velocitySurgeRatio > 1
      ? options.velocitySurgeRatio
      : ANOMALY_VELOCITY_SURGE_RATIO;
  const sharpShareThresholdPct =
    typeof options.sharpShareThresholdPct === "number" &&
    Number.isFinite(options.sharpShareThresholdPct) &&
    options.sharpShareThresholdPct > 0
      ? options.sharpShareThresholdPct
      : ANOMALY_SHARP_SHARE_THRESHOLD_PCT;

  const nowMs = options.anchorMs ?? Date.now();
  const windowDurationMs = windowMinutes * MINUTE_MS;

  let excludedSentinelTickets = 0;
  let unparsedTimestampTickets = 0;
  const parsedRows: ParsedAnomalyRow[] = [];
  let maxParsedTs = -Infinity;

  for (const w of wagers) {
    if (isSentinelRow(w)) {
      excludedSentinelTickets += 1;
      continue;
    }
    const tsMs = parseAnomalyWagerTimestampMs(w.timestamp, nowMs);
    if (tsMs === null) {
      unparsedTimestampTickets += 1;
      continue;
    }
    const vol = volumeUsdOf(w);
    const channel = w.writer ?? wagerChannelOf(w.ticketWriter);
    const clv =
      typeof w.clvCents === "number" && Number.isFinite(w.clvCents)
        ? w.clvCents
        : null;
    const tier =
      typeof w.alertTier === "string"
        ? w.alertTier.trim().toUpperCase()
        : "RECREATIONAL";
    parsedRows.push({
      tsMs,
      volumeUsd: vol,
      isSharp: isSharpActionWager(w),
      clvCents: clv,
      customerId: (w.customerId ?? "UNKNOWN").trim() || "UNKNOWN",
      event: (w.event ?? "Unknown Event").trim() || "Unknown Event",
      sport: (w.sport ?? "OTHER").trim().toUpperCase() || "OTHER",
      channel,
      alertTier: tier,
    });
    if (tsMs > maxParsedTs) {
      maxParsedTs = tsMs;
    }
  }

  const hasRecentLiveWager =
    parsedRows.length > 0 &&
    maxParsedTs >= nowMs - windowDurationMs &&
    maxParsedTs <= nowMs + 5 * MINUTE_MS;

  const windowMode: "live" | "capture" =
    parsedRows.length === 0 || hasRecentLiveWager ? "live" : "capture";

  const effectiveAnchorMs = windowMode === "live" ? nowMs : maxParsedTs;
  const windowEndMs = Math.floor(effectiveAnchorMs / MINUTE_MS) * MINUTE_MS;
  const windowStartMs = windowEndMs - (windowMinutes - 1) * MINUTE_MS;

  const minuteVolume = new Float64Array(windowMinutes);
  const minuteSharpVolume = new Float64Array(windowMinutes);
  const minuteTickets = new Uint32Array(windowMinutes);
  const minuteSharpTickets = new Uint32Array(windowMinutes);

  const activeStartIdx = windowMinutes - rollingWindowMinutes;
  const activeCustomers = new Set<string>();
  const activeSharpCustomers = new Set<string>();
  let activeClvSum = 0;
  let activeClvCount = 0;
  const hotspotMap = new Map<string, HotspotAccumulator>();

  let includedTickets = 0;

  for (const row of parsedRows) {
    const rowMinuteMs = Math.floor(row.tsMs / MINUTE_MS) * MINUTE_MS;
    const idx = Math.floor((rowMinuteMs - windowStartMs) / MINUTE_MS);
    if (idx < 0 || idx >= windowMinutes) continue;

    minuteVolume[idx] = (minuteVolume[idx] ?? 0) + row.volumeUsd;
    minuteTickets[idx] = (minuteTickets[idx] ?? 0) + 1;
    if (row.isSharp) {
      minuteSharpVolume[idx] = (minuteSharpVolume[idx] ?? 0) + row.volumeUsd;
      minuteSharpTickets[idx] = (minuteSharpTickets[idx] ?? 0) + 1;
    }
    includedTickets += 1;

    if (idx >= activeStartIdx) {
      activeCustomers.add(row.customerId);
      if (row.isSharp) {
        activeSharpCustomers.add(row.customerId);
      }
      if (row.clvCents !== null) {
        activeClvSum += row.clvCents;
        activeClvCount += 1;
      }
      const hotspotKey = `${row.sport}::${row.event}`;
      let acc = hotspotMap.get(hotspotKey);
      if (!acc) {
        acc = {
          event: row.event,
          sport: row.sport,
          channel: row.channel,
          ticketCount: 0,
          sharpTicketCount: 0,
          volumeUsd: 0,
          sharpVolumeUsd: 0,
          clvSum: 0,
          clvCount: 0,
          criticalCount: 0,
          steamCount: 0,
          latencyCount: 0,
        };
        hotspotMap.set(hotspotKey, acc);
      }
      acc.ticketCount += 1;
      acc.volumeUsd += row.volumeUsd;
      if (row.isSharp) {
        acc.sharpTicketCount += 1;
        acc.sharpVolumeUsd += row.volumeUsd;
      }
      if (row.clvCents !== null) {
        acc.clvSum += row.clvCents;
        acc.clvCount += 1;
      }
      if (
        row.alertTier === "CRITICAL" ||
        row.alertTier === "ORIGINATOR_HIGH_RISK"
      ) {
        acc.criticalCount += 1;
      } else if (row.alertTier === "STEAM" || row.alertTier === "STEAM_MOVE") {
        acc.steamCount += 1;
      } else if (
        row.alertTier === "LATENCY" ||
        row.alertTier === "LATENCY_ARB"
      ) {
        acc.latencyCount += 1;
      }
    }
  }

  // Build 5-minute rolling sums & ticket velocity for every minute bucket in the 60m window
  const rollingVol = new Float64Array(windowMinutes);
  const rollingSharpVol = new Float64Array(windowMinutes);
  const rollingTix = new Uint32Array(windowMinutes);
  const rollingSharpTix = new Uint32Array(windowMinutes);
  const rollingVelTpm = new Float64Array(windowMinutes);

  let winVol = 0;
  let winSharpVol = 0;
  let winTix = 0;
  let winSharpTix = 0;

  for (let i = 0; i < windowMinutes; i += 1) {
    winVol += minuteVolume[i] ?? 0;
    winSharpVol += minuteSharpVolume[i] ?? 0;
    winTix += minuteTickets[i] ?? 0;
    winSharpTix += minuteSharpTickets[i] ?? 0;

    if (i >= rollingWindowMinutes) {
      const drop = i - rollingWindowMinutes;
      winVol -= minuteVolume[drop] ?? 0;
      winSharpVol -= minuteSharpVolume[drop] ?? 0;
      winTix -= minuteTickets[drop] ?? 0;
      winSharpTix -= minuteSharpTickets[drop] ?? 0;
    }

    const span = Math.min(i + 1, rollingWindowMinutes);
    rollingVol[i] = round2(Math.max(0, winVol));
    rollingSharpVol[i] = round2(Math.max(0, winSharpVol));
    rollingTix[i] = winTix;
    rollingSharpTix[i] = winSharpTix;
    rollingVelTpm[i] = winTix / span;
  }

  // Trailing baseline excludes the active 5-minute window so an active surge cannot mask itself.
  const firstCompleteIdx = rollingWindowMinutes - 1;
  const trailingEndIdx = windowMinutes - 1 - rollingWindowMinutes;
  const hasTrailingBaseline = trailingEndIdx >= firstCompleteIdx;

  const trailingVolStats = hasTrailingBaseline
    ? computeMeanStd(rollingVol, firstCompleteIdx, trailingEndIdx)
    : computeMeanStd(rollingVol, firstCompleteIdx, windowMinutes - 1);
  const fullVolStats = computeMeanStd(
    rollingVol,
    firstCompleteIdx,
    windowMinutes - 1,
  );

  let baselineMean5mRaw = trailingVolStats.mean;
  let baselineStdDev5mRaw = trailingVolStats.stdDev;
  let baselineSource: "trailing" | "full_fallback" | "zero_variance" =
    "trailing";

  if (baselineStdDev5mRaw === 0) {
    if (fullVolStats.stdDev > 0) {
      // Prior 55m baseline was completely flat (e.g. steady constant flow or quiet period) and
      // the active 5m window broke out; fall back to full complete-window stats so Z-score is finite.
      baselineMean5mRaw = fullVolStats.mean;
      baselineStdDev5mRaw = fullVolStats.stdDev;
      baselineSource = "full_fallback";
    } else {
      baselineSource = "zero_variance";
    }
  }

  const trailingVelStats = hasTrailingBaseline
    ? computeMeanStd(rollingVelTpm, firstCompleteIdx, trailingEndIdx)
    : computeMeanStd(rollingVelTpm, firstCompleteIdx, windowMinutes - 1);
  const fullVelStats = computeMeanStd(
    rollingVelTpm,
    firstCompleteIdx,
    windowMinutes - 1,
  );

  const baselineVelMeanRaw =
    trailingVelStats.stdDev > 0 || fullVelStats.stdDev === 0
      ? trailingVelStats.mean
      : fullVelStats.mean;
  const baselineVelStdRaw =
    trailingVelStats.stdDev > 0 ? trailingVelStats.stdDev : fullVelStats.stdDev;

  const points: Rolling5mAnomalyPoint[] = [];
  let peakZScore5m = 0;
  let peakZScoreLabel: string | null = null;
  let anomalyBucketCount = 0;
  let sharpDriftBucketCount = 0;

  for (let i = 0; i < windowMinutes; i += 1) {
    const bucketMs = windowStartMs + i * MINUTE_MS;
    const label = formatMinuteClock(bucketMs);
    const minsAgo = windowMinutes - 1 - i;
    const relativeLabel = minsAgo === 0 ? "Now" : `-${minsAgo}m`;

    const rVol = rollingVol[i] ?? 0;
    const rSharpVol = rollingSharpVol[i] ?? 0;
    const rTix = rollingTix[i] ?? 0;
    const rSharpTix = rollingSharpTix[i] ?? 0;
    const rVel = rollingVelTpm[i] ?? 0;
    const rSharpShare = rVol > 0 ? round1((rSharpVol / rVol) * 100) : 0;

    // Partial warm-up buckets (0..3) carry raw rolling values but do not trigger false anomalies
    const isCompleteWindow = i >= firstCompleteIdx;
    const zVol =
      isCompleteWindow && baselineStdDev5mRaw > 0
        ? round2((rVol - baselineMean5mRaw) / baselineStdDev5mRaw)
        : 0;
    const zVel =
      isCompleteWindow && baselineVelStdRaw > 0
        ? round2((rVel - baselineVelMeanRaw) / baselineVelStdRaw)
        : 0;

    const isVolumeAnomaly = isCompleteWindow && zVol >= warningZThreshold;
    const bucketVelRatio =
      trailingVelStats.mean > 0
        ? rVel / trailingVelStats.mean
        : rVel > 0
          ? rVel
          : 0;
    const isSharpDrift =
      isVolumeAnomaly &&
      (rSharpShare >= sharpShareThresholdPct ||
        rSharpTix >= 2 ||
        (zVol >= alertZThreshold && bucketVelRatio >= velocitySurgeRatio));

    if (isVolumeAnomaly) anomalyBucketCount += 1;
    if (isSharpDrift) sharpDriftBucketCount += 1;
    if (isCompleteWindow && zVol > peakZScore5m) {
      peakZScore5m = zVol;
      peakZScoreLabel = label;
    }

    points.push({
      bucketMs,
      label,
      relativeLabel,
      minuteVolumeUsd: round2(minuteVolume[i] ?? 0),
      minuteTickets: minuteTickets[i] ?? 0,
      rolling5mVolumeUsd: rVol,
      rolling5mTickets: rTix,
      rolling5mVelocityTpm: round2(rVel),
      rolling5mSharpVolumeUsd: rSharpVol,
      rolling5mSharpSharePct: rSharpShare,
      zScore5m: zVol,
      velocityZScore: zVel,
      isVolumeAnomaly,
      isSharpDrift,
    });
  }

  const lastIdx = windowMinutes - 1;
  const prevWindowIdx = Math.max(0, lastIdx - rollingWindowMinutes);
  const latestPoint = points[lastIdx];

  const current5mVolumeUsd = rollingVol[lastIdx] ?? 0;
  const previous5mVolumeUsd = rollingVol[prevWindowIdx] ?? 0;
  const current5mTicketCount = rollingTix[lastIdx] ?? 0;
  const active5mSharpVolumeUsd = rollingSharpVol[lastIdx] ?? 0;
  const active5mSharpTicketCount = rollingSharpTix[lastIdx] ?? 0;

  const currentVelocityTpm = round2(rollingVelTpm[lastIdx] ?? 0);
  const previous5mVelocityTpm = round2(rollingVelTpm[prevWindowIdx] ?? 0);
  const velocityDeltaTpm = round2(currentVelocityTpm - previous5mVelocityTpm);
  const baselineVelocityTpm = round2(trailingVelStats.mean);
  const velocityRatio =
    trailingVelStats.mean > 0
      ? round2((rollingVelTpm[lastIdx] ?? 0) / trailingVelStats.mean)
      : currentVelocityTpm > 0
        ? round2(currentVelocityTpm)
        : 0;

  const currentZScore5m = latestPoint?.zScore5m ?? 0;
  const velocityZScore = latestPoint?.velocityZScore ?? 0;

  const sharpHandleSharePct =
    current5mVolumeUsd > 0
      ? round1((active5mSharpVolumeUsd / current5mVolumeUsd) * 100)
      : 0;
  const sharpTicketSharePct =
    current5mTicketCount > 0
      ? round1((active5mSharpTicketCount / current5mTicketCount) * 100)
      : 0;
  const active5mAvgClvCents =
    activeClvCount > 0 ? round2(activeClvSum / activeClvCount) : null;

  // Rank top 3 active 5-minute hotspot events
  const hotspots: SharpDriftHotspot[] = Array.from(hotspotMap.values())
    .sort((a, b) => {
      if (b.sharpVolumeUsd !== a.sharpVolumeUsd)
        return b.sharpVolumeUsd - a.sharpVolumeUsd;
      if (b.volumeUsd !== a.volumeUsd) return b.volumeUsd - a.volumeUsd;
      return b.ticketCount - a.ticketCount;
    })
    .slice(0, 3)
    .map((acc) => {
      const dominantTier =
        acc.criticalCount > 0
          ? "CRITICAL"
          : acc.steamCount > 0
            ? "STEAM"
            : acc.latencyCount > 0
              ? "LATENCY"
              : "RECREATIONAL";
      return {
        event: acc.event,
        sport: acc.sport,
        channel: acc.channel,
        ticketCount: acc.ticketCount,
        sharpTicketCount: acc.sharpTicketCount,
        volumeUsd: round2(acc.volumeUsd),
        sharpVolumeUsd: round2(acc.sharpVolumeUsd),
        volumeSharePct:
          current5mVolumeUsd > 0
            ? round1((acc.volumeUsd / current5mVolumeUsd) * 100)
            : 0,
        avgClvCents:
          acc.clvCount > 0 ? round2(acc.clvSum / acc.clvCount) : null,
        dominantTier,
      };
    });

  // Classify sharp-action drift status
  const volumeZScoreBreached = currentZScore5m >= warningZThreshold;
  const velocitySurgeDetected =
    current5mTicketCount >= 2 &&
    ((trailingVelStats.mean > 0 && velocityRatio >= velocitySurgeRatio) ||
      velocityZScore >= warningZThreshold);
  const sharpConcentrationDetected =
    active5mSharpTicketCount >= 1 &&
    sharpHandleSharePct >= sharpShareThresholdPct;

  let status: SharpDriftStatus = "NOMINAL";
  if (
    (currentZScore5m >= alertZThreshold &&
      (sharpConcentrationDetected ||
        velocitySurgeDetected ||
        active5mSharpTicketCount >= 2)) ||
    (volumeZScoreBreached &&
      sharpConcentrationDetected &&
      velocitySurgeDetected)
  ) {
    status = "SHARP_DRIFT_ALERT";
  } else if (
    volumeZScoreBreached ||
    (currentZScore5m >= elevatedZThreshold &&
      sharpConcentrationDetected &&
      velocitySurgeDetected)
  ) {
    status = "DRIFT_WARNING";
  } else if (
    currentZScore5m >= elevatedZThreshold ||
    (velocityZScore >= warningZThreshold && current5mTicketCount >= 3) ||
    (sharpConcentrationDetected &&
      active5mSharpTicketCount >= 2 &&
      currentZScore5m >= 1.0)
  ) {
    status = "ELEVATED";
  }

  const isSharpActionDrift =
    status === "SHARP_DRIFT_ALERT" ||
    (status === "DRIFT_WARNING" &&
      (sharpConcentrationDetected || velocitySurgeDetected));

  const reasons: string[] = [];
  if (currentZScore5m >= elevatedZThreshold) {
    reasons.push(
      `5m rolling volume ${formatCompactUsd(current5mVolumeUsd)} (+${currentZScore5m.toFixed(2)}σ vs ${formatCompactUsd(baselineMean5mRaw)} baseline)`,
    );
  }
  if (velocitySurgeDetected) {
    const ratioDetail =
      trailingVelStats.mean > 0
        ? `${velocityRatio.toFixed(2)}× baseline`
        : `+${velocityZScore.toFixed(2)}σ velocity`;
    reasons.push(
      `Ticket velocity ${currentVelocityTpm.toFixed(2)} tix/min (${ratioDetail})`,
    );
  }
  if (sharpConcentrationDetected) {
    const clvNote =
      active5mAvgClvCents !== null
        ? `, avg CLV ${active5mAvgClvCents >= 0 ? "+" : ""}${active5mAvgClvCents.toFixed(1)}¢`
        : "";
    reasons.push(
      `Sharp/steam handle ${sharpHandleSharePct.toFixed(1)}% (${active5mSharpTicketCount}/${current5mTicketCount} tix across ${activeSharpCustomers.size} sharp acct${activeSharpCustomers.size === 1 ? "" : "s"}${clvNote})`,
    );
  }

  const topHotspot = hotspots[0];
  const operatorDirective =
    status === "SHARP_DRIFT_ALERT"
      ? topHotspot
        ? `Sharp-action drift on ${topHotspot.sport} ${topHotspot.event} — review line shading & steam delay (autoExecute: false)`
        : "Sharp-action drift detected — review live limits, line shading & steam delay (autoExecute: false)"
      : status === "DRIFT_WARNING"
        ? topHotspot
          ? `5m rolling volume >${warningZThreshold.toFixed(1)}σ led by ${topHotspot.event} — inspect ticket concentration (autoExecute: false)`
          : `5m rolling volume >${warningZThreshold.toFixed(1)}σ — inspect recent ticket tape (autoExecute: false)`
        : status === "ELEVATED"
          ? "Elevated 5m ticket velocity / volume variance — watch for sharp follow-through (autoExecute: false)"
          : "Nominal 5m ticket velocity and rolling handle — standard surveillance (autoExecute: false)";

  return {
    status,
    isSharpActionDrift,
    volumeZScoreBreached,
    velocitySurgeDetected,
    sharpConcentrationDetected,
    windowMode,
    windowStartMs,
    windowEndMs,
    windowMinutes,
    rollingWindowMinutes,
    current5mVolumeUsd: round2(current5mVolumeUsd),
    previous5mVolumeUsd: round2(previous5mVolumeUsd),
    baselineMean5mVolumeUsd: round2(baselineMean5mRaw),
    baselineStdDev5mVolumeUsd: round2(baselineStdDev5mRaw),
    baselineSource,
    currentZScore5m,
    peakZScore5m,
    peakZScoreLabel,
    elevatedZThreshold,
    warningZThreshold,
    alertZThreshold,
    current5mTicketCount,
    currentVelocityTpm,
    previous5mVelocityTpm,
    velocityDeltaTpm,
    baselineVelocityTpm,
    velocityStdDevTpm: round2(baselineVelStdRaw),
    velocityRatio,
    velocityZScore,
    active5mSharpVolumeUsd: round2(active5mSharpVolumeUsd),
    active5mSharpTicketCount,
    sharpHandleSharePct,
    sharpTicketSharePct,
    active5mAvgClvCents,
    active5mUniqueCustomers: activeCustomers.size,
    active5mSharpCustomers: activeSharpCustomers.size,
    anomalyBucketCount,
    sharpDriftBucketCount,
    includedTickets,
    excludedSentinelTickets,
    unparsedTimestampTickets,
    hotspots,
    reasons,
    operatorDirective,
    autoExecute: false,
    points,
  };
}
