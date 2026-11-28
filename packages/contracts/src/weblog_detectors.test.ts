import { describe, expect, test } from "bun:test";

import {
  ACTIVE_ALERT_MASK,
  ALL_SIGNALS_MASK,
  BOT_RING_IP_CLASS,
  BotRingReasonBit,
  CLV_JOIN_TIER_MASK,
  CONTEXT_MASK,
  INTEGRITY_MASK,
  NON_SUBNET_ACTIVE_MASK,
  OBSERVABLE_FULL,
  OBSERVABLE_WAGER_JOIN,
  OBSERVABLE_WEBLOG_ONLY,
  SIGNAL_META,
  SUBNET_SENSITIVE_MASK,
  SUPPRESSION_MASK,
  TRADING_MASK,
  TRIAGE_EVAL_U32_STRIDE,
  TRIAGE_FLAG_ALERTABLE,
  TRIAGE_FLAG_CONTEXT_AMPLIFIED,
  TRIAGE_FLAG_SUPPRESSED_CARRIER,
  TRIAGE_FLAG_SUPPRESSED_NEG_CTRL,
  TRIAGE_LANE_CODE,
  WAGER_JOIN_TIER_MASK,
  WEBLOG_DETECTOR_THRESHOLDS,
  WEBLOG_ONLY_TIER_MASK,
  assertUniqueSmiSignalBits,
  classifyBotRingAccountMask,
  classifyExecutionSniper,
  classifyIp,
  computeAccountCadenceCv,
  detectCumulativeRotationBeards,
  detectSplitVolumeBeards,
  detectSynchronousBurstRing,
  evaluateTriageMask,
  evaluateTriageMaskInto,
  isLineShopper,
  isSharedCarrierOrRelayIpClass,
  isSlowSniperByClv,
  signalBit,
} from "./weblog_detectors.ts";

describe("weblog_detectors SSOT contract", () => {
  test("isLineShopper requires 0 wagers and >= 120s session duration", () => {
    expect(isLineShopper(0, 120_000)).toBe(true);
    expect(isLineShopper(0, 119_999)).toBe(false);
    expect(isLineShopper(1, 300_000)).toBe(false);
  });

  test("classifyExecutionSniper distinguishes TIER_1_STRICT, TIER_2_BURST, NONE, and protected controls", () => {
    // TIER_1_STRICT: >= 3 latencies with median <= 5,000 ms
    expect(classifyExecutionSniper([2_000, 4_000, 5_000], [], null)).toBe(
      "TIER_1_STRICT",
    );
    expect(classifyExecutionSniper([2_000, 6_000, 7_000], [], null)).toBe(
      "NONE",
    );
    expect(classifyExecutionSniper([1_000, 2_000], [], null)).toBe("NONE");

    // TIER_2_BURST: firstBetDelayMs in [0, 15_000) or consecutive gap <= 15_000
    expect(classifyExecutionSniper([], [100_000], 14_999)).toBe("TIER_2_BURST");
    expect(classifyExecutionSniper([], [100_000], 15_000)).toBe("NONE");
    expect(classifyExecutionSniper([], [100_000], -500)).toBe("NONE");
    expect(classifyExecutionSniper([], [100_000, 115_000], 60_000)).toBe(
      "TIER_2_BURST",
    );
    expect(classifyExecutionSniper([], [100_000, 115_001], 60_000)).toBe(
      "NONE",
    );

    // Protected negative controls always return NONE
    expect(
      classifyExecutionSniper([1_000, 1_000, 1_000], [1_000, 2_000], 500, true),
    ).toBe("NONE");
  });

  test("computeAccountCadenceCv & classifyBotRingAccountMask preserve per-account CV + known-prefix bits", () => {
    // Robotic constant 10s cadence -> CV = 0
    expect(computeAccountCadenceCv([0, 10_000, 20_000, 30_000])).toBe(0);
    // Too few bets (< 4) -> null
    expect(computeAccountCadenceCv([0, 10_000, 20_000])).toBeNull();
    // Human-jittered cadence -> CV > 0.25
    const jitterCv = computeAccountCadenceCv([0, 5_000, 45_000, 52_000]);
    expect(jitterCv).not.toBeNull();
    expect(jitterCv!).toBeGreaterThan(
      WEBLOG_DETECTOR_THRESHOLDS.BOT_RING_MAX_CADENCE_CV,
    );

    expect(classifyBotRingAccountMask(true, 1, [])).toBe(
      BotRingReasonBit.KNOWN_PREFIX,
    );
    expect(
      classifyBotRingAccountMask(false, 3, [0, 10_000, 20_000, 30_000]),
    ).toBe(BotRingReasonBit.CADENCE_CV);
    expect(
      classifyBotRingAccountMask(true, 3, [0, 10_000, 20_000, 30_000]),
    ).toBe(BotRingReasonBit.KNOWN_PREFIX | BotRingReasonBit.CADENCE_CV);
    expect(
      classifyBotRingAccountMask(false, 2, [0, 10_000, 20_000, 30_000]),
    ).toBe(BotRingReasonBit.NONE);
    expect(
      classifyBotRingAccountMask(false, 3, [0, 5_000, 45_000, 52_000]),
    ).toBe(BotRingReasonBit.NONE);
  });

  test("detectSplitVolumeBeards catches >= 3 accounts with >= $10,000 in 90s sliding window", () => {
    const base = 1_700_000_000_000;
    const hit = detectSplitVolumeBeards([
      { customerId: "C3", timestampMs: base + 80_000, stakeCents: 400_000 },
      { customerId: "C1", timestampMs: base, stakeCents: 350_000 },
      { customerId: "C2", timestampMs: base + 40_000, stakeCents: 250_000 },
    ]);
    expect(hit).toEqual(["C1", "C2", "C3"]);

    // Outside 90s window -> empty
    const spreadOut = detectSplitVolumeBeards([
      { customerId: "C1", timestampMs: base, stakeCents: 400_000 },
      { customerId: "C2", timestampMs: base + 50_000, stakeCents: 400_000 },
      { customerId: "C3", timestampMs: base + 95_000, stakeCents: 400_000 },
    ]);
    expect(spreadOut).toEqual([]);

    // Below $10,000 (999_999 cents) -> empty
    const underCap = detectSplitVolumeBeards([
      { customerId: "C1", timestampMs: base, stakeCents: 333_333 },
      { customerId: "C2", timestampMs: base + 10_000, stakeCents: 333_333 },
      { customerId: "C3", timestampMs: base + 20_000, stakeCents: 333_333 },
    ]);
    expect(underCap).toEqual([]);
  });

  test("CIDR classifier & carrier-NAT/relay guard match canonical ranges", () => {
    expect(classifyIp("100.64.1.2")).toBe("CGNAT");
    expect(classifyIp("172.56.1.2")).toBe("T_MOBILE");
    expect(classifyIp("174.192.1.2")).toBe("VERIZON_192");
    expect(classifyIp("146.75.146.74")).toBe("ICLOUD_RELAY");
    expect(classifyIp("140.248.42.0/24")).toBe(BOT_RING_IP_CLASS);
    expect(classifyIp("8.8.8.8")).toBe("OTHER");
    expect(classifyIp("2607:fb90::1")).toBe("IPV6_CARRIER:T_MOBILE");
    expect(classifyIp("2001:db8::1")).toBe("IPV6_OTHER_64");

    expect(isSharedCarrierOrRelayIpClass("CGNAT")).toBe(true);
    expect(isSharedCarrierOrRelayIpClass("ICLOUD_RELAY")).toBe(true);
    expect(isSharedCarrierOrRelayIpClass("IPV6_CARRIER:T_MOBILE")).toBe(true);
    expect(isSharedCarrierOrRelayIpClass(BOT_RING_IP_CLASS)).toBe(false);
    expect(isSharedCarrierOrRelayIpClass("OTHER")).toBe(false);
  });

  test("evasion detectors close jittered rings, paced cumulative beards, and slow CLV snipers", () => {
    const base = 1_700_000_000_000;
    // Jittered ring firing synchronously on same rotation within 2s across 3 accounts
    expect(
      detectSynchronousBurstRing([
        { customerId: "BOT_1", timestampMs: base, stakeCents: 80_000 },
        { customerId: "BOT_2", timestampMs: base + 1_200, stakeCents: 80_000 },
        { customerId: "BOT_3", timestampMs: base + 2_500, stakeCents: 80_000 },
      ]),
    ).toEqual(["BOT_1", "BOT_2", "BOT_3"]);
    expect(
      detectSynchronousBurstRing([
        { customerId: "BOT_1", timestampMs: base, stakeCents: 80_000 },
        { customerId: "BOT_2", timestampMs: base + 5_000, stakeCents: 80_000 },
        { customerId: "BOT_3", timestampMs: base + 10_000, stakeCents: 80_000 },
      ]),
    ).toEqual([]);

    // Paced beard splitting $30k across 3 accounts spaced 5 minutes apart (evades 90s sliding window)
    const pacedEvents = [
      { customerId: "B1", timestampMs: base, stakeCents: 1_000_000 },
      { customerId: "B2", timestampMs: base + 300_000, stakeCents: 800_000 },
      { customerId: "B3", timestampMs: base + 600_000, stakeCents: 700_000 },
    ];
    expect(detectSplitVolumeBeards(pacedEvents)).toEqual([]);
    expect(detectCumulativeRotationBeards(pacedEvents)).toEqual([
      "B1",
      "B2",
      "B3",
    ]);

    // Slow sniper beating close by +200 bps avg across 3 bets
    expect(isSlowSniperByClv([180, 220, 150])).toBe(true);
    expect(isSlowSniperByClv([100, 120, 140])).toBe(false);
    expect(isSlowSniperByClv([300, 300, 300], true)).toBe(false);
  });

  test("worker bundle safety: zero node:* or bun:* imports in weblog_detectors.ts", async () => {
    const source = await Bun.file(
      new URL("./weblog_detectors.ts", import.meta.url),
    ).text();
    const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(source);
    expect(imports).toEqual([]);
  });

  test("threshold values stay monotonic and positive", () => {
    expect(
      WEBLOG_DETECTOR_THRESHOLDS.SNIPER_STRICT_MAX_LATENCY_MS,
    ).toBeLessThan(WEBLOG_DETECTOR_THRESHOLDS.SNIPER_BURST_MAX_MS);
    expect(WEBLOG_DETECTOR_THRESHOLDS.SYNC_BURST_WINDOW_MS).toBeLessThan(
      WEBLOG_DETECTOR_THRESHOLDS.BEARD_WINDOW_MS,
    );
    expect(WEBLOG_DETECTOR_THRESHOLDS.BEARD_MIN_COMBINED_CENTS).toBeLessThan(
      WEBLOG_DETECTOR_THRESHOLDS.CUMULATIVE_BEARD_MIN_CENTS,
    );
    expect(
      WEBLOG_DETECTOR_THRESHOLDS.GATE_WL_01_MAX_MALFORMED_RATE,
    ).toBeGreaterThan(0);
    expect(
      WEBLOG_DETECTOR_THRESHOLDS.GATE_WL_01_MAX_MALFORMED_RATE,
    ).toBeLessThanOrEqual(0.05);
  });

  test("4-lane BitSet32 masks partition all 19 signals inside signed 30-bit SMI range", () => {
    expect(Object.keys(SIGNAL_META)).toHaveLength(19);
    expect(INTEGRITY_MASK).toBe(0x0000_0fff);
    expect(TRADING_MASK).toBe(0x0000_7000);
    expect(CONTEXT_MASK).toBe(0x0001_8000);
    expect(SUPPRESSION_MASK).toBe(0x0006_0000);
    expect(ACTIVE_ALERT_MASK).toBe(0x0000_7fff);
    expect(SUBNET_SENSITIVE_MASK).toBe(0x0000_0824);
    expect(NON_SUBNET_ACTIVE_MASK).toBe(0x0000_77db);
    expect(ALL_SIGNALS_MASK).toBe(0x0007_ffff);
    expect(
      INTEGRITY_MASK | TRADING_MASK | CONTEXT_MASK | SUPPRESSION_MASK,
    ).toBe(ALL_SIGNALS_MASK);
    expect(OBSERVABLE_WEBLOG_ONLY).toBe(WEBLOG_ONLY_TIER_MASK);
    expect(OBSERVABLE_WAGER_JOIN).toBe(
      WEBLOG_ONLY_TIER_MASK | WAGER_JOIN_TIER_MASK,
    );
    expect(OBSERVABLE_FULL).toBe(ALL_SIGNALS_MASK);
    expect(() =>
      assertUniqueSmiSignalBits({ A: { bit: 2 }, B: { bit: 2 } }),
    ).toThrow(RangeError);
    expect(() => assertUniqueSmiSignalBits({ BAD: { bit: 30 } })).toThrow(
      RangeError,
    );
  });

  test("CGNAT + SHARED_SUBNET_SKIN_CLUSTER + SLOW_SNIPER_CLV downgrades cleanly to TRADING_RISK", () => {
    const mask =
      signalBit("SHARED_CARRIER_OR_RELAY_IP_CLASSES") |
      signalBit("SHARED_SUBNET_SKIN_CLUSTER") |
      signalBit("SLOW_SNIPER_CLV") |
      signalBit("PROXY_OR_DATACENTER_EXIT");

    const res = evaluateTriageMask(mask, OBSERVABLE_FULL);
    expect(res.alertable).toBe(true);
    expect(res.primaryLane).toBe("TRADING_RISK");
    expect(res.effectiveAlertMask).toBe(signalBit("SLOW_SNIPER_CLV"));
    expect(res.effectiveMask).toBe(
      signalBit("SLOW_SNIPER_CLV") | signalBit("PROXY_OR_DATACENTER_EXIT"),
    );
    expect(res.contextAmplified).toBe(true);
    expect(res.contextMask).toBe(signalBit("PROXY_OR_DATACENTER_EXIT"));
    expect(res.suppressedBits).toBe(signalBit("SHARED_SUBNET_SKIN_CLUSTER"));
    expect(res.suppressedByCarrier).toBe(true);
    expect(res.suppressedByNegativeControl).toBe(false);
    expect(res.unobservableMask).toBe(0);
  });

  test("carrier confounder preserves non-subnet integrity, zeroes subnet-only + context, and NEGATIVE_CONTROLS suppresses all", () => {
    const surviving = evaluateTriageMask(
      signalBit("SHARED_CARRIER_OR_RELAY_IP_CLASSES") |
        signalBit("BOT_CADENCE_CV") |
        signalBit("SYNC_BURST_RING"),
      OBSERVABLE_WAGER_JOIN,
    );
    expect(surviving.alertable).toBe(true);
    expect(surviving.primaryLane).toBe("INTEGRITY_COMPLIANCE");
    expect(surviving.effectiveAlertMask).toBe(signalBit("SYNC_BURST_RING"));
    expect(surviving.effectiveMask).toBe(signalBit("SYNC_BURST_RING"));
    expect(surviving.suppressedBits).toBe(signalBit("BOT_CADENCE_CV"));
    expect(surviving.unobservableMask).toBe(CLV_JOIN_TIER_MASK);

    const suppressedOnly = evaluateTriageMask(
      signalBit("SHARED_CARRIER_OR_RELAY_IP_CLASSES") |
        signalBit("SHARED_SUBNET_SKIN_CLUSTER") |
        signalBit("PROXY_OR_DATACENTER_EXIT"),
      OBSERVABLE_WEBLOG_ONLY,
    );
    expect(suppressedOnly.alertable).toBe(false);
    expect(suppressedOnly.primaryLane).toBe("NONE");
    expect(suppressedOnly.effectiveMask).toBe(0);
    expect(suppressedOnly.effectiveAlertMask).toBe(0);
    expect(suppressedOnly.contextMask).toBe(0);
    expect(suppressedOnly.contextAmplified).toBe(false);
    expect(suppressedOnly.unobservableMask).toBe(
      WAGER_JOIN_TIER_MASK | CLV_JOIN_TIER_MASK,
    );

    const neg = evaluateTriageMask(
      signalBit("NEGATIVE_CONTROLS") |
        signalBit("SPLIT_VOLUME_BEARD_90S") |
        signalBit("SLOW_SNIPER_CLV"),
    );
    expect(neg.alertable).toBe(false);
    expect(neg.primaryLane).toBe("NONE");
    expect(neg.effectiveMask).toBe(0);
    expect(neg.effectiveAlertMask).toBe(0);
    expect(neg.suppressedByNegativeControl).toBe(true);
    expect(neg.suppressedBits).toBe(
      signalBit("SPLIT_VOLUME_BEARD_90S") | signalBit("SLOW_SNIPER_CLV"),
    );
  });

  test("enforces rawMask subset of observableMask, SMI bounds, and SoA evaluateTriageMaskInto parity", () => {
    expect(() =>
      evaluateTriageMask(signalBit("SYNC_BURST_RING"), OBSERVABLE_WEBLOG_ONLY),
    ).toThrow(RangeError);
    expect(() =>
      evaluateTriageMask(signalBit("SLOW_SNIPER_CLV"), OBSERVABLE_WAGER_JOIN),
    ).toThrow(RangeError);
    expect(() => evaluateTriageMask(-1)).toThrow(RangeError);
    expect(() => evaluateTriageMask(ALL_SIGNALS_MASK + 1)).toThrow(RangeError);

    const out = new Uint32Array(TRIAGE_EVAL_U32_STRIDE);
    const mask =
      signalBit("SHARED_CARRIER_OR_RELAY_IP_CLASSES") |
      signalBit("SNIPER_TWIN_PAIR") |
      signalBit("SLOW_SNIPER_CLV") |
      signalBit("RAPID_IP_OR_DEVICE_SWITCH");
    const obj = evaluateTriageMask(mask, OBSERVABLE_FULL);
    evaluateTriageMaskInto(mask, OBSERVABLE_FULL, out, 0);

    const packed = out[0]!;
    expect((packed & TRIAGE_FLAG_ALERTABLE) !== 0).toBe(obj.alertable);
    expect((packed & TRIAGE_FLAG_CONTEXT_AMPLIFIED) !== 0).toBe(
      obj.contextAmplified,
    );
    expect((packed & TRIAGE_FLAG_SUPPRESSED_CARRIER) !== 0).toBe(
      obj.suppressedByCarrier,
    );
    expect((packed & TRIAGE_FLAG_SUPPRESSED_NEG_CTRL) !== 0).toBe(
      obj.suppressedByNegativeControl,
    );
    expect(packed >>> 8).toBe(TRIAGE_LANE_CODE.TRADING_RISK);
    expect(out[1]).toBe(obj.effectiveMask);
    expect(out[2]).toBe(obj.effectiveAlertMask);
    expect(out[3]).toBe(obj.suppressedBits);
    expect(out[4]).toBe(obj.unobservableMask);
  });
});
