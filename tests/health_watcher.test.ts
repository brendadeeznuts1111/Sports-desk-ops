import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  findStaleCaptureArtifacts,
  formatHealthWatcherMessage,
  runHealthWatcherTick,
  snapshotFromHealthPayload,
  type HealthWatcherState,
  type StaleCaptureArtifact,
} from "../lib/health_watcher.ts";
import type { DeskEnhancedHealthPayload } from "../lib/desk_enhanced_health.ts";

const healthyPayload = (): DeskEnhancedHealthPayload => ({
  status: "healthy",
  operationalStatus: "ok",
  dataStatus: "stale",
  httpStatus: 200,
  timestamp: "2026-11-09T00:00:00.000Z",
  port: 4020,
  hostname: "localhost",
  url: "http://localhost:4020/",
  uptimeSeconds: 1,
  runtime: "Bun",
  ingress: {},
  nodeEnv: "test",
  version: { gitSha: null, buildTime: null, nodeEnv: "test" },
  checks: {
    daemon: "ok",
    auth: {
      f402: {
        status: "ok",
        source: "session-file",
        expiresInSeconds: 100,
        mintCapable: false,
        remediation: null,
      },
      gslive: {
        status: "ok",
        source: "keychain",
        probeStatus: 200,
        mintCapable: false,
        automintBlocked: null,
        remediation: null,
        user: null,
        partner: null,
      },
    },
    pipelines: {
      r2Fresh: 1,
      r2Total: 1,
      r2StaleKeys: [],
      r2UnreadableKeys: [],
      dataStaleKeys: ["f402-weblog"],
      checks: {
        ticker: "ok",
        gslive: "ok",
        weblog: "stale-data",
        wagers: "missing",
      },
    },
  },
  sources: {
    auth: {
      f402: {
        status: "ok",
        source: "session-file",
        expiresInSeconds: 100,
        mintCapable: false,
        remediation: null,
      },
      gslive: {
        status: "ok",
        source: "keychain",
        probeStatus: 200,
        mintCapable: false,
        automintBlocked: null,
        remediation: null,
        user: null,
        partner: null,
      },
    },
  },
  degradedReasons: [
    {
      kind: "data",
      message: "R2 sink 'f402-weblog' has stale data (>24h)",
      severity: "warn",
    },
  ],
});

describe("health watcher", () => {
  test("formatMessage ignores data-only reasons on degraded", () => {
    const snapshot = snapshotFromHealthPayload({
      ...healthyPayload(),
      operationalStatus: "degraded",
      status: "degraded",
      degradedReasons: [
        ...healthyPayload().degradedReasons,
        {
          kind: "auth",
          message: "GSLive session expired",
          action: "set GSID manually",
          severity: "warn",
        },
      ],
    });
    const html = formatHealthWatcherMessage(snapshot, "ok");
    expect(html).toContain("System degraded");
    expect(html).toContain("GSLive session expired");
    expect(html).not.toContain("f402-weblog");
  });

  test("does not alert when operational status is unchanged", async () => {
    let saved: HealthWatcherState | null = null;
    const result = await runHealthWatcherTick({
      dryRun: true,
      loadState: async () => ({
        schemaVersion: 1,
        lastOperationalStatus: "ok",
        updatedAt: "2026-11-09T00:00:00.000Z",
      }),
      saveState: async (state) => {
        saved = state;
      },
      fetchSnapshot: async () => snapshotFromHealthPayload(healthyPayload()),
      findStaleArtifacts: async () => [],
    });
    expect(result.transitioned).toBe(false);
    expect(result.alerted).toBe(false);
    expect(saved).toBeNull();
  });

  test("alerts on transition to degraded and records state", async () => {
    let saved: HealthWatcherState | undefined;
    const sends: string[] = [];
    const result = await runHealthWatcherTick({
      loadState: async () => ({
        schemaVersion: 1,
        lastOperationalStatus: "ok",
        updatedAt: "2026-11-09T00:00:00.000Z",
      }),
      saveState: async (state) => {
        saved = state;
      },
      fetchSnapshot: async () =>
        snapshotFromHealthPayload({
          ...healthyPayload(),
          operationalStatus: "degraded",
          status: "degraded",
          degradedReasons: [
            {
              kind: "publish",
              message: "ticker stale",
              action: "run bridge3a",
              severity: "warn",
            },
          ],
        }),
      findStaleArtifacts: async () => [],
      sendHtml: async (_chatId, html) => {
        sends.push(html);
        return { ok: true };
      },
    });
    expect(result.transitioned).toBe(true);
    expect(result.alerted).toBe(true);
    expect(saved?.lastOperationalStatus).toBe("degraded");
    expect(sends[0]).toContain("ticker stale");
  });
});

describe("capture freshness", () => {
  const now = new Date("2026-11-28T18:00:00.000Z");
  const tempDir = (): string => mkdtempSync(join(tmpdir(), "health-stale-"));

  test("flags only the artifact beyond twice its freshness window", async () => {
    const dir = tempDir();
    try {
      const path = join(dir, "capture-health.json");
      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: "2026-11-28T18:00:00.000Z",
          transport: "session-file",
          sources: {
            Pending: { finishedAt: "2026-11-27T16:00:00.000Z" },
            getBetTicker: { finishedAt: "2026-11-28T17:50:00.000Z" },
          },
        }),
      );
      const stale = await findStaleCaptureArtifacts({ healthPath: path, now });
      expect(stale).toEqual([
        { name: "live-bets", ageMinutes: 1560, limitMinutes: 240 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing health file reports every API artifact stale", async () => {
    const dir = tempDir();
    try {
      const stale = await findStaleCaptureArtifacts({
        healthPath: join(dir, "missing.json"),
        now,
      });
      expect(stale.map((artifact) => artifact.name)).toEqual([
        "live-bets",
        "live-wagers",
      ]);
      expect(stale.every((artifact) => artifact.ageMinutes === null)).toBe(
        true,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("formats stale artifacts as a degraded page", () => {
    const stale: StaleCaptureArtifact[] = [
      { name: "live-bets", ageMinutes: 1560, limitMinutes: 240 },
    ];
    const html = formatHealthWatcherMessage(
      {
        operationalStatus: "degraded",
        degradedReasons: [],
        staleArtifacts: stale,
      },
      "ok",
    );
    expect(html).toContain("System degraded");
    expect(html).toContain("Stale capture artifacts");
    expect(html).toContain("live-bets: 1560 min old (limit 240 min)");
  });

  test("pages a healthy service with stale capture artifacts", async () => {
    const sends: string[] = [];
    const result = await runHealthWatcherTick({
      loadState: async () => ({
        schemaVersion: 1,
        lastOperationalStatus: "ok",
        updatedAt: "2026-11-09T00:00:00.000Z",
      }),
      saveState: async () => {},
      fetchSnapshot: async () => snapshotFromHealthPayload(healthyPayload()),
      findStaleArtifacts: async () => [
        { name: "live-bets", ageMinutes: 1560, limitMinutes: 240 },
      ],
      sendHtml: async (_chatId, html) => {
        sends.push(html);
        return { ok: true };
      },
    });
    expect(result.current).toBe("degraded");
    expect(result.transitioned).toBe(true);
    expect(result.alerted).toBe(true);
    expect(sends[0]).toContain("Stale capture artifacts");
    expect(sends[0]).toContain("live-bets");
  });
});
