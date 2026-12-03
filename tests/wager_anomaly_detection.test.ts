import { describe, expect, test } from "bun:test";

import {
  ANOMALY_ROLLING_MINUTES,
  ANOMALY_WINDOW_MINUTES,
  detectWagerVelocityAnomaly,
  isSharpActionWager,
  type WagerAnomalyInputRow,
} from "../packages/contracts/src/index.ts";

const BASE_START_MS = Date.parse("2026-11-24T18:00:15.000Z");
const ANCHOR_MS = Date.parse("2026-11-24T18:59:30.000Z");

function minuteIso(minuteOffset: number, extraSeconds = 0): string {
  return new Date(
    BASE_START_MS + minuteOffset * 60_000 + extraSeconds * 1000,
  ).toISOString();
}

function makeRow(
  overrides: Partial<WagerAnomalyInputRow> = {},
): WagerAnomalyInputRow {
  return {
    ticketId: "W-TEST-1",
    timestamp: minuteIso(0),
    customerId: "CUST-REC-1",
    agentId: "AG-01",
    ticketWriter: "INTERNET",
    writer: "internet",
    sport: "NBA",
    event: "LAL @ BOS",
    selection: "LAL +4.5 (-110)",
    riskUsd: 200,
    clvCents: 0.2,
    alertTier: "RECREATIONAL",
    ...overrides,
  };
}

describe("wager_anomaly: sharp classification & edge cases", () => {
  test("isSharpActionWager detects CRITICAL, STEAM, LATENCY tiers and positive CLV >= 1.5¢ while excluding sentinels", () => {
    expect(
      isSharpActionWager(makeRow({ alertTier: "CRITICAL", clvCents: null })),
    ).toBe(true);
    expect(
      isSharpActionWager(makeRow({ alertTier: "STEAM", clvCents: null })),
    ).toBe(true);
    expect(
      isSharpActionWager(makeRow({ alertTier: "LATENCY_ARB", clvCents: null })),
    ).toBe(true);
    expect(
      isSharpActionWager(makeRow({ alertTier: "RECREATIONAL", clvCents: 2.1 })),
    ).toBe(true);
    expect(
      isSharpActionWager(makeRow({ alertTier: "RECREATIONAL", clvCents: 0.4 })),
    ).toBe(false);
    expect(
      isSharpActionWager(
        makeRow({
          alertTier: "CRITICAL",
          ticketWriter: "ALERT",
          writer: "alert",
        }),
      ),
    ).toBe(false);
    expect(
      isSharpActionWager(
        makeRow({
          alertTier: "STEAM",
          ticketWriter: "BLOCKED",
          writer: "blocked",
        }),
      ),
    ).toBe(false);
  });

  test("returns zeroed NOMINAL telemetry with autoExecute: false on empty or sentinel-only feeds", () => {
    const empty = detectWagerVelocityAnomaly([], { anchorMs: ANCHOR_MS });
    expect(empty.status).toBe("NOMINAL");
    expect(empty.isSharpActionDrift).toBe(false);
    expect(empty.autoExecute).toBe(false);
    expect(empty.points).toHaveLength(ANOMALY_WINDOW_MINUTES);
    expect(empty.rollingWindowMinutes).toBe(ANOMALY_ROLLING_MINUTES);
    expect(empty.current5mVolumeUsd).toBe(0);
    expect(empty.currentZScore5m).toBe(0);
    expect(empty.currentVelocityTpm).toBe(0);
    expect(empty.baselineSource).toBe("zero_variance");
    expect(empty.hotspots).toHaveLength(0);

    const sentinelsOnly = detectWagerVelocityAnomaly(
      [
        makeRow({
          ticketId: "S-1",
          timestamp: minuteIso(59),
          ticketWriter: "ALERT",
          writer: "alert",
          riskUsd: 15_000,
          alertTier: "CRITICAL",
        }),
        makeRow({
          ticketId: "S-2",
          timestamp: minuteIso(58),
          ticketWriter: "BLOCKED",
          writer: "blocked",
          riskUsd: 25_000,
          alertTier: "STEAM",
        }),
      ],
      { anchorMs: ANCHOR_MS },
    );
    expect(sentinelsOnly.status).toBe("NOMINAL");
    expect(sentinelsOnly.includedTickets).toBe(0);
    expect(sentinelsOnly.excludedSentinelTickets).toBe(2);
    expect(sentinelsOnly.current5mVolumeUsd).toBe(0);
  });

  test("uniform steady volume across 60 minutes yields zero variance, zero Z-score, and NOMINAL status", () => {
    const uniform: WagerAnomalyInputRow[] = Array.from({ length: 60 }, (_, m) =>
      makeRow({
        ticketId: `U-${m}`,
        timestamp: minuteIso(m),
        riskUsd: 250,
      }),
    );

    const result = detectWagerVelocityAnomaly(uniform, { anchorMs: ANCHOR_MS });
    expect(result.status).toBe("NOMINAL");
    expect(result.isSharpActionDrift).toBe(false);
    expect(result.baselineSource).toBe("zero_variance");
    expect(result.current5mVolumeUsd).toBe(1250);
    expect(result.baselineMean5mVolumeUsd).toBe(1250);
    expect(result.baselineStdDev5mVolumeUsd).toBe(0);
    expect(result.currentZScore5m).toBe(0);
    expect(result.currentVelocityTpm).toBe(1);
    expect(result.baselineVelocityTpm).toBe(1);
    expect(result.velocityRatio).toBe(1);
    expect(result.anomalyBucketCount).toBe(0);
    expect(
      result.points.every(
        (pt) => Number.isFinite(pt.zScore5m) && pt.zScore5m === 0,
      ),
    ).toBe(true);
  });
});

describe("wager_anomaly: 5-minute rolling Z-score, ticket velocity & sharp-action drift", () => {
  test("flags SHARP_DRIFT_ALERT when 5m rolling volume Z-score, ticket velocity, and sharp share surge together", () => {
    const rows: WagerAnomalyInputRow[] = [];

    // Trailing 55 minutes: realistic recreational baseline (~$180-$260/min, 1 ticket/min)
    for (let m = 0; m < 55; m += 1) {
      const stake = 180 + (m % 5) * 20; // 180, 200, 220, 240, 260 -> slight natural baseline variance
      rows.push(
        makeRow({
          ticketId: `BASE-${m}`,
          timestamp: minuteIso(m),
          customerId: `REC-${m % 8}`,
          event: "MIA @ NYK",
          riskUsd: stake,
          clvCents: -0.3,
          alertTier: "RECREATIONAL",
        }),
      );
    }

    // Active 5-minute window (minutes 55..59): 15 tickets (3.0 tix/min = 3.0x baseline)
    // Heavy sharp/steam concentration on LAL @ BOS
    let idx = 0;
    for (let m = 55; m < 60; m += 1) {
      for (let k = 0; k < 3; k += 1) {
        idx += 1;
        rows.push(
          makeRow({
            ticketId: `SHARP-${idx}`,
            timestamp: minuteIso(m, k * 12),
            customerId: `ORIGINATOR-${k + 1}`,
            sport: "NBA",
            event: "LAL @ BOS",
            ticketWriter: "GSLIVE",
            writer: "gslive",
            riskUsd: 900,
            clvCents: 3.2,
            alertTier: k === 0 ? "CRITICAL" : "STEAM",
          }),
        );
      }
    }

    const result = detectWagerVelocityAnomaly(rows, { anchorMs: ANCHOR_MS });

    expect(result.windowMode).toBe("live");
    expect(result.status).toBe("SHARP_DRIFT_ALERT");
    expect(result.isSharpActionDrift).toBe(true);
    expect(result.volumeZScoreBreached).toBe(true);
    expect(result.velocitySurgeDetected).toBe(true);
    expect(result.sharpConcentrationDetected).toBe(true);
    expect(result.autoExecute).toBe(false);

    // Exact 5m rolling volume: 15 * $900 = $13,500 vs trailing baseline mean ~$1,100
    expect(result.current5mVolumeUsd).toBe(13_500);
    expect(result.currentZScore5m).toBeGreaterThan(2.5);
    expect(result.current5mTicketCount).toBe(15);
    expect(result.currentVelocityTpm).toBe(3);
    expect(result.baselineVelocityTpm).toBe(1);
    expect(result.velocityRatio).toBe(3);
    expect(result.velocityDeltaTpm).toBe(2);

    // Sharp concentration & hotspot attribution
    expect(result.sharpHandleSharePct).toBe(100);
    expect(result.active5mSharpCustomers).toBe(3);
    expect(result.active5mAvgClvCents).toBe(3.2);
    expect(result.hotspots[0]?.event).toBe("LAL @ BOS");
    expect(result.hotspots[0]?.volumeSharePct).toBe(100);
    expect(result.hotspots[0]?.dominantTier).toBe("CRITICAL");
    expect(result.reasons.length).toBeGreaterThanOrEqual(3);
    expect(result.operatorDirective).toContain("LAL @ BOS");
    expect(result.operatorDirective).toContain("autoExecute: false");
  });

  test("distinguishes recreational single-whale DRIFT_WARNING from confirmed sharp-action drift", () => {
    const rows: WagerAnomalyInputRow[] = [];

    // Trailing 55 minutes: steady baseline with minor variance ($150-$250/min, 1 ticket/min)
    for (let m = 0; m < 55; m += 1) {
      rows.push(
        makeRow({
          ticketId: `B-${m}`,
          timestamp: minuteIso(m),
          riskUsd: m % 2 === 0 ? 150 : 250,
          clvCents: -0.5,
          alertTier: "RECREATIONAL",
        }),
      );
    }

    // Active 5m window: same 1 ticket/min pace, one recreational whale wager ($4,500)
    for (let m = 55; m < 59; m += 1) {
      rows.push(
        makeRow({
          ticketId: `R-${m}`,
          timestamp: minuteIso(m),
          riskUsd: 200,
          clvCents: -0.4,
          alertTier: "RECREATIONAL",
        }),
      );
    }
    rows.push(
      makeRow({
        ticketId: "WHALE-1",
        timestamp: minuteIso(59),
        customerId: "WHALE-REC-99",
        event: "DAL @ PHI",
        riskUsd: 4_500,
        clvCents: -1.2,
        alertTier: "RECREATIONAL",
      }),
    );

    const result = detectWagerVelocityAnomaly(rows, { anchorMs: ANCHOR_MS });

    expect(result.volumeZScoreBreached).toBe(true);
    expect(result.velocitySurgeDetected).toBe(false);
    expect(result.sharpConcentrationDetected).toBe(false);
    expect(result.status).toBe("DRIFT_WARNING");
    expect(result.isSharpActionDrift).toBe(false);
    expect(result.current5mVolumeUsd).toBe(5_300);
    expect(result.currentZScore5m).toBeGreaterThan(2);
  });

  test("handles flat trailing baseline breakout via full_fallback without NaN or Infinity", () => {
    const rows: WagerAnomalyInputRow[] = [];
    for (let m = 0; m < 55; m += 1) {
      rows.push(
        makeRow({
          ticketId: `FLAT-${m}`,
          timestamp: minuteIso(m),
          riskUsd: 100,
        }),
      );
    }
    rows.push(
      makeRow({
        ticketId: "BREAKOUT-1",
        timestamp: minuteIso(59),
        riskUsd: 4_000,
        alertTier: "STEAM",
        clvCents: 2.5,
      }),
    );

    const result = detectWagerVelocityAnomaly(rows, { anchorMs: ANCHOR_MS });
    expect(result.baselineSource).toBe("full_fallback");
    expect(Number.isFinite(result.currentZScore5m)).toBe(true);
    expect(result.currentZScore5m).toBeGreaterThan(2);
    expect(result.status).toBe("SHARP_DRIFT_ALERT");
  });

  test("respects custom warningZScore sensitivity and anchors capture snapshots cleanly", () => {
    const rows: WagerAnomalyInputRow[] = [];
    const histStartMs = Date.parse("2026-11-01T16:00:10.000Z");

    for (let m = 0; m < 55; m += 1) {
      rows.push(
        makeRow({
          ticketId: `H-${m}`,
          timestamp: new Date(histStartMs + m * 60_000).toISOString(),
          riskUsd: 100 + (m % 4) * 50, // 100, 150, 200, 250
        }),
      );
    }
    // Moderate bump in active 5m window (180..260 -> ~220/min = $1,100 vs ~$875 baseline)
    for (let m = 55; m < 60; m += 1) {
      rows.push(
        makeRow({
          ticketId: `H-ACT-${m}`,
          timestamp: new Date(histStartMs + m * 60_000).toISOString(),
          riskUsd: 215,
        }),
      );
    }

    const strict = detectWagerVelocityAnomaly(rows, {
      anchorMs: ANCHOR_MS,
      warningZScore: 1.5,
    });
    const relaxed = detectWagerVelocityAnomaly(rows, {
      anchorMs: ANCHOR_MS,
      warningZScore: 2.5,
    });

    expect(strict.windowMode).toBe("capture");
    expect(strict.warningZThreshold).toBe(1.5);
    expect(relaxed.warningZThreshold).toBe(2.5);
    expect(strict.currentZScore5m).toBe(relaxed.currentZScore5m);
  });
});
