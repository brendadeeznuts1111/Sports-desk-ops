/**
 * @file r2_staleness.test.ts
 * @description Unit coverage for `lib/r2_staleness.ts`: every state transition in `evaluateProbe`,
 * the `formatAge` boundaries that are easy to get wrong (60s boundary, 60m boundary, 24h
 * boundary), the "all fresh → empty string" rule in `formatReport`, and the HTML escape for
 * Telegram's `parse_mode=HTML`.
 *
 * The library is pure (no fetch, no Date.now, no process state) so the tests are too — every
 * timestamp is passed in explicitly as `nowMs`.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  R2_SLA_DOC_CODES,
  R2_SLA_RUNBOOK_PATH,
  R2SlaDocError,
  checkR2SlaRunbook,
} from "../lib/derived_r2_sla_docs.ts";

import {
  ALERTER_EXIT,
  BRIDGE_STALENESS_TARGETS,
  buildReport,
  evaluateProbe,
  formatAge,
  formatDegradedForDays,
  formatDeliveryLine,
  formatReport,
  formatStaleKeySummaryLines,
  formatStepSummary,
  formatStepSummaryTable,
  parseLastModified,
  publicUrlFor,
  R2_PUBLIC_BASE,
  shouldNotify,
  type StalenessProbe,
  type StalenessTarget,
} from "../lib/r2_staleness.ts";
import { ReportingSchedulerService } from "../services/reporting_scheduler_service.ts";

const SAMPLE_TARGET: StalenessTarget = {
  key: "f402-bet-ticker/latest.json",
  slaMs: 60 * 60 * 1000,
  label: "bet ticker",
};
const NOW = Date.parse("2026-11-04T20:00:00.000Z");

describe("publicUrlFor", () => {
  test("builds the canonical pub.r2.dev URL", () => {
    expect(publicUrlFor(SAMPLE_TARGET)).toBe(
      `${R2_PUBLIC_BASE}/f402-bet-ticker/latest.json`,
    );
  });
});

describe("parseLastModified", () => {
  test("parses an RFC-7231 header", () => {
    const ms = parseLastModified("Wed, 04 Nov 2026 03:01:51 GMT");
    expect(ms).toBe(Date.parse("2026-11-04T03:01:51Z"));
  });
  test("null → null", () => {
    expect(parseLastModified(null)).toBeNull();
  });
  test("empty → null", () => {
    expect(parseLastModified("")).toBeNull();
  });
  test("garbage → null (never leak NaN)", () => {
    expect(parseLastModified("not a date")).toBeNull();
  });
});

describe("evaluateProbe", () => {
  test("200 + fresh Last-Modified → fresh with ageMs", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 200,
      lastModifiedMs: NOW - 10 * 60 * 1000,
    };
    const v = evaluateProbe(probe, NOW);
    expect(v.state).toBe("fresh");
    expect(v.ageMs).toBe(10 * 60 * 1000);
  });

  test("200 + Last-Modified older than SLA → stale", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 200,
      lastModifiedMs: NOW - 2 * 60 * 60 * 1000,
    };
    const v = evaluateProbe(probe, NOW);
    expect(v.state).toBe("stale");
    expect(v.ageMs).toBe(2 * 60 * 60 * 1000);
    expect(v.reason).toContain("2h old");
    expect(v.reason).toContain("SLA 1h");
  });

  test("200 + Last-Modified exactly at SLA boundary → fresh (< not ≤)", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 200,
      lastModifiedMs: NOW - SAMPLE_TARGET.slaMs,
    };
    expect(evaluateProbe(probe, NOW).state).toBe("fresh");
  });

  test("200 + Last-Modified one ms past SLA → stale", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 200,
      lastModifiedMs: NOW - SAMPLE_TARGET.slaMs - 1,
    };
    expect(evaluateProbe(probe, NOW).state).toBe("stale");
  });

  test("200 + null Last-Modified → error (don't silently classify as fresh)", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 200,
      lastModifiedMs: null,
    };
    const v = evaluateProbe(probe, NOW);
    expect(v.state).toBe("error");
    expect(v.reason).toMatch(/Last-Modified absent/);
  });

  test("404 → missing (distinct from stale)", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 404,
      lastModifiedMs: null,
    };
    const v = evaluateProbe(probe, NOW);
    expect(v.state).toBe("missing");
    expect(v.reason).toContain("404");
  });

  test("other non-200 → error", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 503,
      lastModifiedMs: null,
    };
    const v = evaluateProbe(probe, NOW);
    expect(v.state).toBe("error");
    expect(v.reason).toContain("HTTP 503");
  });

  test("401 → unreadable, not error: the probe was refused, the key may be fine", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 401,
      lastModifiedMs: null,
    };
    const v = evaluateProbe(probe, NOW);
    expect(v.state).toBe("unreadable");
    expect(v.reason).toContain("HTTP 401");
    expect(v.reason).toMatch(/refused the read/);
  });

  test("403 → unreadable", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 403,
      lastModifiedMs: null,
    };
    expect(evaluateProbe(probe, NOW).state).toBe("unreadable");
  });

  test("status 0 (fetch threw) → error with the message", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 0,
      lastModifiedMs: null,
      error: "DNS lookup failed",
    };
    const v = evaluateProbe(probe, NOW);
    expect(v.state).toBe("error");
    expect(v.reason).toContain("DNS lookup failed");
  });

  test("clock skew ≤ 5 min → fresh with age 0", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 200,
      lastModifiedMs: NOW + 60 * 1000, // 1 min in the future
    };
    const v = evaluateProbe(probe, NOW);
    expect(v.state).toBe("fresh");
    expect(v.ageMs).toBe(0);
  });

  test("clock skew > 5 min into the future → error", () => {
    const probe: StalenessProbe = {
      target: SAMPLE_TARGET,
      status: 200,
      lastModifiedMs: NOW + 10 * 60 * 1000,
    };
    expect(evaluateProbe(probe, NOW).state).toBe("error");
  });
});

describe("buildReport", () => {
  test("counts stale + missing + error as degraded; fresh as not", () => {
    const freshTarget: StalenessTarget = { ...SAMPLE_TARGET, key: "ok/x.json" };
    const staleTarget: StalenessTarget = {
      ...SAMPLE_TARGET,
      key: "stale/x.json",
    };
    const missingTarget: StalenessTarget = {
      ...SAMPLE_TARGET,
      key: "missing/x.json",
    };
    const errorTarget: StalenessTarget = {
      ...SAMPLE_TARGET,
      key: "error/x.json",
    };
    const probes: StalenessProbe[] = [
      { target: freshTarget, status: 200, lastModifiedMs: NOW - 60_000 },
      {
        target: staleTarget,
        status: 200,
        lastModifiedMs: NOW - 3 * 60 * 60 * 1000,
      },
      { target: missingTarget, status: 404, lastModifiedMs: null },
      { target: errorTarget, status: 500, lastModifiedMs: null },
    ];
    const report = buildReport(probes, NOW);
    expect(report.verdicts).toHaveLength(4);
    expect(report.degradedCount).toBe(3);
    expect(report.observedAtMs).toBe(NOW);
  });
});

describe("formatAge boundaries", () => {
  test("< 60s → seconds", () => {
    expect(formatAge(0)).toBe("0s");
    expect(formatAge(59_000)).toBe("59s");
  });
  test("60s → 1m", () => {
    expect(formatAge(60_000)).toBe("1m");
  });
  test("< 60m → minutes", () => {
    expect(formatAge(59 * 60_000)).toBe("59m");
  });
  test("exactly 1h → 1h", () => {
    expect(formatAge(60 * 60_000)).toBe("1h");
  });
  test("1h minutes → 2h13m", () => {
    expect(formatAge((2 * 60 + 13) * 60_000)).toBe("2h13m");
  });
  test("< 24h", () => {
    expect(formatAge(23 * 60 * 60_000)).toBe("23h");
  });
  test(">= 24h → days", () => {
    expect(formatAge(24 * 60 * 60_000)).toBe("1d");
    expect(formatAge((24 + 4) * 60 * 60_000)).toBe("1d4h");
  });
  test("negative / NaN / infinity → ?", () => {
    expect(formatAge(-1)).toBe("?");
    expect(formatAge(Number.NaN)).toBe("?");
    expect(formatAge(Number.POSITIVE_INFINITY)).toBe("?");
  });
});

describe("formatStepSummary", () => {
  const otherTarget: StalenessTarget = {
    key: "bridge/other.json",
    slaMs: 60 * 60 * 1000,
    label: "other",
  };
  const probes: StalenessProbe[] = [
    {
      // 1d 15h old against a 1h SLA: the shape seen in the 2026-11-14 run.
      target: SAMPLE_TARGET,
      status: 200,
      lastModifiedMs: NOW - 39 * 60 * 60 * 1000,
    },
    { target: otherTarget, status: 200, lastModifiedMs: NOW - 60_000 },
  ];
  const report = buildReport(probes, NOW);

  test("renders the degraded table with age, SLA and reason", () => {
    const summary = formatStepSummary(report);
    expect(summary).toContain("## R2 freshness — 1 of 2 key(s) degraded");
    expect(summary).toContain(
      "| `f402-bet-ticker/latest.json` | stale | 1d15h | 1h |",
    );
    expect(summary).toContain("| `bridge/other.json` | fresh | 1m | 1h |");
    // No delivery outcome was supplied: the Telegram line is absent.
    expect(summary).not.toContain("**Telegram:**");
    expect(summary.endsWith("\n")).toBe(true);
  });

  test("the table and the delivery line can be written separately", () => {
    // The runner writes the table before the POST, so a failed delivery cannot
    // erase the probe evidence; the outcome is appended as its own block.
    const table = formatStepSummaryTable(report);
    expect(table).toContain("## R2 freshness — 1 of 2 key(s) degraded");
    expect(table).not.toContain("**Telegram:**");
    expect(table.endsWith("\n")).toBe(true);

    const line = formatDeliveryLine({
      state: "failed",
      detail: "telegram HTTP 502",
    });
    expect(line).toBe("**Telegram:** failed — telegram HTTP 502\n");
  });

  test("names the Telegram delivery outcome and escapes table cells", () => {
    const failed = formatStepSummary(report, {
      state: "failed",
      detail: "telegram HTTP 502 Bad Gateway | retry later",
    });
    expect(failed).toContain("**Telegram:** failed");
    expect(failed).toContain("telegram HTTP 502 Bad Gateway \\| retry later");

    const sent = formatStepSummary(report, { state: "sent" });
    expect(sent).toContain("**Telegram:** sent");
    expect(sent).not.toContain("**Telegram:** sent —");
  });
});

describe("formatReport", () => {
  test("all fresh → empty string (runner must not post)", () => {
    const probes: StalenessProbe[] = BRIDGE_STALENESS_TARGETS.map((t) => ({
      target: t,
      status: 200,
      lastModifiedMs: NOW - 60_000,
    }));
    const report = buildReport(probes, NOW);
    expect(formatReport(report)).toBe("");
  });

  test("one stale → message names the stale key, lists fresh ones at bottom", () => {
    const probes: StalenessProbe[] = BRIDGE_STALENESS_TARGETS.map(
      (t, idx): StalenessProbe =>
        idx === 0
          ? {
              target: t,
              status: 200,
              lastModifiedMs: NOW - 10 * 60 * 60 * 1000,
            }
          : { target: t, status: 200, lastModifiedMs: NOW - 60_000 },
    );
    const report = buildReport(probes, NOW);
    const message = formatReport(report);
    expect(message).toContain("<b>R2 staleness alert</b>");
    expect(message).toContain("1 of 4 key(s) degraded");
    expect(message).toContain("f402-bet-ticker/latest.json");
    expect(message).toContain("STALE");
    expect(message).toContain("<i>Fresh:</i>");
    expect(message).toContain("gslive-tally/latest.json");
  });

  test("HTML metachars in the key are escaped", () => {
    const probe: StalenessProbe = {
      target: {
        key: "a<b>&c/latest.json",
        slaMs: 60_000,
        label: "x",
      },
      status: 200,
      lastModifiedMs: NOW - 10 * 60_000,
    };
    const message = formatReport(buildReport([probe], NOW));
    expect(message).toContain("a&lt;b&gt;&amp;c/latest.json");
    expect(message).not.toContain("<b>&c");
  });

  test("message stays under Telegram's 4096 char limit for the v1 set", () => {
    const probes: StalenessProbe[] = BRIDGE_STALENESS_TARGETS.map((t) => ({
      target: t,
      status: 404,
      lastModifiedMs: null,
    }));
    const message = formatReport(buildReport(probes, NOW));
    expect(message.length).toBeLessThan(4096);
  });
});

describe("BRIDGE_STALENESS_TARGETS registry", () => {
  test("every target has a non-empty key, positive SLA, non-empty label", () => {
    for (const t of BRIDGE_STALENESS_TARGETS) {
      expect(t.key.length).toBeGreaterThan(0);
      expect(t.slaMs).toBeGreaterThan(0);
      expect(t.label.length).toBeGreaterThan(0);
    }
  });
  test("keys are unique (no accidental duplicates)", () => {
    const keys = BRIDGE_STALENESS_TARGETS.map((t) => t.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
  test("v1 scope is exactly the four bridge keys", () => {
    expect(BRIDGE_STALENESS_TARGETS.map((t) => t.key)).toEqual([
      "f402-bet-ticker/latest.json",
      "gslive-tally/latest.json",
      "f402-weblog/latest.json",
      "wagers-by-state/latest.json",
    ]);
  });
});

describe("ALERTER_EXIT", () => {
  test("distinct exit codes for allFresh, alerterError, degraded", () => {
    const codes = new Set([
      ALERTER_EXIT.allFresh,
      ALERTER_EXIT.alerterError,
      ALERTER_EXIT.degraded,
    ]);
    expect(codes.size).toBe(3);
    expect(ALERTER_EXIT.allFresh).toBe(0);
  });
});

describe("shouldNotify", () => {
  const probesWith = (status: number, lastModifiedMs: number | null) =>
    BRIDGE_STALENESS_TARGETS.map((target) => ({
      target,
      status,
      lastModifiedMs,
    }));

  test("all fresh never posts", () => {
    const nowMs = Date.parse("2026-11-24T20:00:00Z");
    const report = buildReport(probesWith(200, nowMs - 60_000), nowMs);
    expect(shouldNotify(report, nowMs)).toBe(false);
  });

  test("unreadable-only posts inside the top-of-hour window", () => {
    const nowMs = Date.parse("2026-11-24T20:00:00Z");
    const report = buildReport(probesWith(401, null), nowMs);
    expect(shouldNotify(report, nowMs)).toBe(true);
  });

  test("unreadable-only is suppressed later in the hour", () => {
    const nowMs = Date.parse("2026-11-24T20:15:00Z");
    const report = buildReport(probesWith(401, null), nowMs);
    expect(shouldNotify(report, nowMs)).toBe(false);
  });

  test("a real staleness report still posts outside the window", () => {
    const nowMs = Date.parse("2026-11-24T20:45:00Z");
    const report = buildReport(
      BRIDGE_STALENESS_TARGETS.map((target) => ({
        target,
        status: 200,
        lastModifiedMs: nowMs - target.slaMs - 60_000,
      })),
      nowMs,
    );
    expect(shouldNotify(report, nowMs)).toBe(true);
  });

  test("force bypasses the window", () => {
    const nowMs = Date.parse("2026-11-24T20:45:00Z");
    const report = buildReport(probesWith(401, null), nowMs);
    expect(shouldNotify(report, nowMs, { force: true })).toBe(true);
  });
});

describe("R2 SLA runbook is derived from BRIDGE_STALENESS_TARGETS", () => {
  const root = join(import.meta.dir, "..");

  test("the committed runbook table matches the registry", () => {
    const text = readFileSync(join(root, R2_SLA_RUNBOOK_PATH), "utf8");
    expect(() => checkR2SlaRunbook(text)).not.toThrow();
  });

  test("a drifted SLA fails with E_R2_SLA_DOC_SLA_DRIFT", () => {
    const text = readFileSync(join(root, R2_SLA_RUNBOOK_PATH), "utf8");
    const drifted = text.replace("| 1h30m |", "| 15m   |");
    try {
      checkR2SlaRunbook(drifted);
      throw new Error("expected SLA drift");
    } catch (error) {
      expect(error).toBeInstanceOf(R2SlaDocError);
      expect((error as R2SlaDocError).code).toBe(R2_SLA_DOC_CODES.slaDrift);
      expect((error as R2SlaDocError).message).toContain(
        "E_R2_SLA_DOC_SLA_DRIFT",
      );
    }
  });
});

describe("stale key summary lines (Refs #673)", () => {
  test("formatDegradedForDays floors whole days cleanly", () => {
    expect(formatDegradedForDays(null)).toBe("degraded for 0 days");
    expect(formatDegradedForDays(23 * 60 * 60_000)).toBe("degraded for 0 days");
    expect(formatDegradedForDays(24 * 60 * 60_000)).toBe("degraded for 1 days");
    expect(formatDegradedForDays(3 * 86_400_000 + 7_200_000)).toBe(
      "degraded for 3 days",
    );
  });

  test("emits one summary line per stale key with degraded-for-N-days and recovery command", () => {
    const probes: StalenessProbe[] = BRIDGE_STALENESS_TARGETS.map((t, i) => ({
      target: t,
      status: 200,
      // Make two keys stale (3 days and 1 day old) and two fresh.
      lastModifiedMs:
        i === 0
          ? NOW - (3 * 86_400_000 + 3_600_000)
          : i === 2
            ? NOW - (86_400_000 + 1_800_000)
            : NOW - 5 * 60_000,
    }));
    const report = buildReport(probes, NOW);
    const lines = formatStaleKeySummaryLines(report);

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("f402-bet-ticker/latest.json");
    expect(lines[0]).toContain("degraded for 3 days");
    expect(lines[0]).toContain(
      BRIDGE_STALENESS_TARGETS[0]?.recoveryCommand ?? "",
    );

    expect(lines[1]).toContain("f402-weblog/latest.json");
    expect(lines[1]).toContain("degraded for 1 days");
    expect(lines[1]).toContain(
      BRIDGE_STALENESS_TARGETS[2]?.recoveryCommand ?? "",
    );

    const summary = formatStepSummaryTable(report);
    expect(summary).toContain("### Stale key summary");
    expect(summary).toContain("degraded for 3 days");
    expect(summary).toContain("degraded for 1 days");
  });
});

/** Parse the nominal cadence of a bridge cron expression in milliseconds. */
function cronCadenceMs(expr: string): number {
  const parts = expr.trim().split(/\s+/);
  const minute = parts[0] ?? "";
  const hour = parts[1] ?? "";
  const everyN = /^\*\/(\d+)$/.exec(minute);
  if (everyN && hour === "*") {
    return Number(everyN[1]) * 60_000;
  }
  if (/^\d+$/.test(minute) && hour === "*") {
    return 60 * 60_000;
  }
  throw new Error(`Unsupported bridge cron expression: ${expr}`);
}

const TARGET_TO_PRODUCER_SCHEDULE: Readonly<Record<string, string>> = {
  "f402-bet-ticker/latest.json": "sched_bridge_rollup_15m",
  "gslive-tally/latest.json": "sched_bridge_rollup_15m",
  "f402-weblog/latest.json": "sched_bridge_weblog_hourly",
  "wagers-by-state/latest.json": "sched_bridge_rollup_15m",
};

describe("R2 staleness SLA >= 2x producer cadence (Refs #673)", () => {
  function findSlaViolations(): readonly string[] {
    const scheduler = new ReportingSchedulerService();
    const schedules = new Map(scheduler.getSchedules().map((s) => [s.id, s]));
    const violations: string[] = [];
    for (const target of BRIDGE_STALENESS_TARGETS) {
      const scheduleId = TARGET_TO_PRODUCER_SCHEDULE[target.key];
      const schedule = scheduleId ? schedules.get(scheduleId) : undefined;
      if (!schedule) {
        violations.push(`${target.key}: missing producer schedule`);
        continue;
      }
      const cadenceMs = cronCadenceMs(schedule.scheduleTime);
      const ratio = target.slaMs / cadenceMs;
      if (target.slaMs < 2 * cadenceMs) {
        violations.push(
          `${target.key}: sla=${formatAge(target.slaMs)} < 2x cadence=${formatAge(cadenceMs)} (ratio=${ratio.toFixed(2)}x, schedule=${schedule.id} '${schedule.scheduleTime}')`,
        );
      }
    }
    return violations;
  }

  test("the 15m bridge rollup targets satisfy SLA >= 2x cadence", () => {
    const violations = findSlaViolations();
    expect(violations.some((v) => v.startsWith("f402-bet-ticker/"))).toBe(
      false,
    );
    expect(violations.some((v) => v.startsWith("gslive-tally/"))).toBe(false);
    expect(violations.some((v) => v.startsWith("wagers-by-state/"))).toBe(
      false,
    );
  });

  // Expected-fail: f402-weblog/latest.json has slaMs=90m vs hourly producer cadence=60m (1.50x < 2x).
  // Do not change schedules or SLAs here; tracked in #673.
  test.failing(
    "every BRIDGE_STALENESS_TARGETS SLA is at least 2x its producer cadence (violated by f402-weblog/latest.json: 1h30m vs 1h = 1.50x)",
    () => {
      expect(findSlaViolations()).toEqual([]);
    },
  );
});
