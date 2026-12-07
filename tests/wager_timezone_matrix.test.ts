/**
 * @file wager_timezone_matrix.test.ts
 * @description Zone-matrix characterization tests for `lib/fantasy402_manager_wire.ts`
 * (`queryIpTrackerWebLog` default query dates) and `packages/contracts/src/wager_anomaly.ts`
 * (`parseAnomalyWagerTimestampMs` and `formatMinuteClock` via `detectWagerVelocityAnomaly`).
 *
 * Runs both real modules in child Bun processes under `TZ=UTC`, `TZ=America/Chicago`, and
 * `TZ=America/New_York` across the anchor timestamps enumerated in #677. The invariance
 * assertions are marked `test.failing` until B decides ET vs CT for each site and approves the
 * explicit-zone fix. No source files are modified here. (Refs #677)
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const RUNNER_ZONES = ["UTC", "America/Chicago", "America/New_York"] as const;
type RunnerZone = (typeof RUNNER_ZONES)[number];

const ANCHORS = [
  "2026-12-07T03:30:00Z", // CT 9:30 PM, ET 10:30 PM
  "2026-12-07T04:59:59Z", // CT 10:59:59 PM, ET 11:59:59 PM
  "2026-12-07T05:00:00Z", // ET midnight boundary (ET 12/07, CT 12/06 11:00 PM)
  "2026-03-08T07:30:00Z", // Spring DST day
  "2026-11-01T06:30:00Z", // Fall DST day
] as const;

interface ZoneSample {
  readonly anchorIso: string;
  readonly modeAStart: string;
  readonly modeCStart: string;
  readonly parsedDeskClockMs: number | null;
  readonly minuteLabel: string;
}

const REPO_ROOT = resolve(import.meta.dir, "..");
const WIRE_MODULE_PATH = resolve(REPO_ROOT, "lib/fantasy402_manager_wire.ts");
const ANOMALY_MODULE_PATH = resolve(
  REPO_ROOT,
  "packages/contracts/src/wager_anomaly.ts",
);

const PROBE_SCRIPT = `
import { setSystemTime } from "bun:test";
import { queryIpTrackerWebLog } from ${JSON.stringify(WIRE_MODULE_PATH)};
import {
  detectWagerVelocityAnomaly,
  parseAnomalyWagerTimestampMs,
} from ${JSON.stringify(ANOMALY_MODULE_PATH)};

const anchors = JSON.parse(process.env.MATRIX_ANCHORS_JSON ?? "[]");
let lastStart = "";

globalThis.fetch = async (_input, init) => {
  const params = new URLSearchParams(String(init?.body ?? ""));
  lastStart = params.get("start") ?? "";
  return new Response(JSON.stringify({ LIST: [] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};

const out = [];
for (const anchorIso of anchors) {
  const anchorMs = Date.parse(anchorIso);
  setSystemTime(new Date(anchorMs));

  await queryIpTrackerWebLog({
    mode: "A",
    agentId: "TEST_AGENT",
    customerId: "TEST_CUST",
    portalBaseUrl: "https://portal.invalid",
  });
  const modeAStart = lastStart;

  await queryIpTrackerWebLog({
    mode: "C",
    agentId: "TEST_AGENT",
    customerId: "TEST_CUST",
    portalBaseUrl: "https://portal.invalid",
  });
  const modeCStart = lastStart;

  const parsedDeskClockMs = parseAnomalyWagerTimestampMs(
    "7:45:03 PM ET",
    anchorMs,
  );
  const telemetry = detectWagerVelocityAnomaly([], {
    anchorMs,
    windowMinutes: 10,
  });
  const minuteLabel = telemetry.points.at(-1)?.label ?? "";

  out.push({
    anchorIso,
    modeAStart,
    modeCStart,
    parsedDeskClockMs,
    minuteLabel,
  });
}
setSystemTime();
console.log(JSON.stringify(out));
`;

function collectMatrix(): Readonly<Record<RunnerZone, readonly ZoneSample[]>> {
  const result = {} as Record<RunnerZone, readonly ZoneSample[]>;
  for (const tz of RUNNER_ZONES) {
    const proc = Bun.spawnSync([process.execPath, "-e", PROBE_SCRIPT], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        TZ: tz,
        MATRIX_ANCHORS_JSON: JSON.stringify(ANCHORS),
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    if (proc.exitCode !== 0) {
      const stderr = new TextDecoder().decode(proc.stderr);
      throw new Error(
        `zone matrix probe failed for TZ=${tz} (exit=${proc.exitCode}): ${stderr}`,
      );
    }
    const stdout = new TextDecoder().decode(proc.stdout).trim();
    result[tz] = JSON.parse(stdout) as ZoneSample[];
  }
  return result;
}

function mdyToYmd(mdy: string): string {
  const [mm, dd, yyyy] = mdy.split("/");
  return `${yyyy}-${mm}-${dd}`;
}

describe("wager timezone matrix across UTC, America/Chicago, America/New_York (Refs #677)", () => {
  const matrix = collectMatrix();

  test("probe collects all 5 anchor samples for every runner time zone", () => {
    for (const tz of RUNNER_ZONES) {
      expect(matrix[tz]).toHaveLength(ANCHORS.length);
      for (const sample of matrix[tz]) {
        expect(sample.modeAStart).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
        expect(sample.modeCStart).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(typeof sample.parsedDeskClockMs).toBe("number");
        expect(sample.minuteLabel).toMatch(/^\d{2}:\d{2}$/);
      }
    }
  });

  // Expected-fail until B picks ET vs CT for manager_wire default dates (#677):
  // today Mode A uses machine-local getMonth/getDate/getFullYear while Mode C uses UTC toISOString.
  test.failing(
    "manager_wire default Mode A and Mode C dates agree and are invariant across runner TZ (pending ET vs CT decision, Refs #677)",
    () => {
      for (let i = 0; i < ANCHORS.length; i += 1) {
        const utc = matrix.UTC[i];
        const chi = matrix["America/Chicago"][i];
        const ny = matrix["America/New_York"][i];
        expect(utc).toBeDefined();
        expect(chi).toBeDefined();
        expect(ny).toBeDefined();
        if (!utc || !chi || !ny) continue;

        expect(chi.modeAStart).toBe(ny.modeAStart);
        expect(utc.modeAStart).toBe(ny.modeAStart);
        expect(mdyToYmd(utc.modeAStart)).toBe(utc.modeCStart);
        expect(mdyToYmd(chi.modeAStart)).toBe(chi.modeCStart);
        expect(mdyToYmd(ny.modeAStart)).toBe(ny.modeCStart);
      }
    },
  );

  // Expected-fail until B picks ET vs CT and anchors parseAnomalyWagerTimestampMs explicitly (#677):
  // today bare desk-clock stamps anchor to machine-local midnight, shifting by +1h in CT and -5h in UTC.
  test.failing(
    "wager_anomaly parseAnomalyWagerTimestampMs is invariant across runner TZ (pending ET vs CT decision, Refs #677)",
    () => {
      for (let i = 0; i < ANCHORS.length; i += 1) {
        const utc = matrix.UTC[i];
        const chi = matrix["America/Chicago"][i];
        const ny = matrix["America/New_York"][i];
        expect(utc).toBeDefined();
        expect(chi).toBeDefined();
        expect(ny).toBeDefined();
        if (!utc || !chi || !ny) continue;

        expect(chi.parsedDeskClockMs).toBe(ny.parsedDeskClockMs);
        expect(utc.parsedDeskClockMs).toBe(ny.parsedDeskClockMs);
      }
    },
  );

  // Expected-fail until B picks ET vs CT for formatMinuteClock chart labels (#677):
  // today formatMinuteClock uses machine-local Date#getHours/getMinutes.
  test.failing(
    "wager_anomaly formatMinuteClock chart labels are invariant across runner TZ (pending ET vs CT decision, Refs #677)",
    () => {
      for (let i = 0; i < ANCHORS.length; i += 1) {
        const utc = matrix.UTC[i];
        const chi = matrix["America/Chicago"][i];
        const ny = matrix["America/New_York"][i];
        expect(utc).toBeDefined();
        expect(chi).toBeDefined();
        expect(ny).toBeDefined();
        if (!utc || !chi || !ny) continue;

        expect(chi.minuteLabel).toBe(ny.minuteLabel);
        expect(utc.minuteLabel).toBe(ny.minuteLabel);
      }
    },
  );
});
