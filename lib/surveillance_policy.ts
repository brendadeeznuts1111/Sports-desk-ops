/** Shared classification only. No audit, transport, or configuration I/O. */
import type { WagerTiersConfig } from "./wager_config.ts";

export type AlertTier = "CRITICAL" | "STEAM" | "LATENCY" | "RECREATIONAL";

export function classifySurveillanceTier(
  wager: {
    readonly riskUsd: number;
    readonly clvCents?: number | undefined;
    readonly sharpScore?: number | undefined;
  },
  cfg: WagerTiersConfig,
): AlertTier {
  const { clvCents, sharpScore, riskUsd } = wager;
  if (
    !Number.isFinite(riskUsd) ||
    riskUsd < 0 ||
    (clvCents !== undefined && !Number.isFinite(clvCents)) ||
    (sharpScore !== undefined && !Number.isFinite(sharpScore))
  ) {
    throw new Error("ERR_SURVEILLANCE_MEASUREMENT_INVALID");
  }
  // A stake alone cannot establish a signal. Preserve a genuine zero CLV.
  if (sharpScore === undefined && clvCents === undefined) return "RECREATIONAL";
  const score =
    sharpScore ??
    (clvCents !== undefined && clvCents >= 10
      ? 9
      : clvCents !== undefined && clvCents >= 7
        ? 7.5
        : 3);

  const isHighRiskStake =
    riskUsd >= cfg.surveillance.highRiskThresholdUsd &&
    ((clvCents !== undefined && clvCents > 0) || score >= 7);
  if (score >= cfg.tiers.CRITICAL.minScore || isHighRiskStake)
    return "CRITICAL";
  if (
    score >= cfg.tiers.STEAM.minScore ||
    (clvCents !== undefined &&
      clvCents >= cfg.surveillance.clvAlertThresholdCents)
  )
    return "STEAM";
  if (score >= cfg.tiers.LATENCY.minScore) return "LATENCY";
  return "RECREATIONAL";
}
