import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readExecutionApprovals,
  resolveExecutionApprovalsPath,
} from "../lib/execution_approvals.ts";
import {
  readExecutionLedger,
  resolveExecutionLedgerPath,
} from "../lib/execution_paper.ts";
import { loadLiveAdapter } from "../lib/execution_planner.ts";
import { PortalRequestGuard } from "../lib/f402_portal_guard.ts";
import { parseTeamValueTelemetry } from "../lib/rbac_governance.ts";
import {
  readRebetLedger,
  resolveRebetLedgerPath,
} from "../lib/rebet_ledger.ts";
import { loadWatchlistSignalInputs } from "../lib/watchlist_signal_engine.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("bet-path catch behavior-pinning tests (Refs #676)", () => {
  test("1. lib/execution_approvals.ts readExecutionApprovals: silent on ENOENT, warns on EISDIR with identical empty state", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const missingRoot = makeTempDir("approvals-missing-");
      const missingRes = await readExecutionApprovals(missingRoot);
      expect(missingRes.rows).toEqual([]);
      expect(missingRes.latest.size).toBe(0);
      expect(warnSpy).not.toHaveBeenCalled();

      const eisdirRoot = makeTempDir("approvals-eisdir-");
      mkdirSync(resolveExecutionApprovalsPath(eisdirRoot), { recursive: true });
      const eisdirRes = await readExecutionApprovals(eisdirRoot);
      expect(eisdirRes.rows).toEqual([]);
      expect(eisdirRes.latest.size).toBe(0);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(
        "[execution_approvals]",
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("2. lib/execution_paper.ts readExecutionLedger: silent on ENOENT, warns on EISDIR with identical empty state", () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const missingRoot = makeTempDir("paper-missing-");
      const missingRes = readExecutionLedger(missingRoot);
      expect(missingRes).toEqual({
        rows: [],
        fills: [],
        openQuotes: [],
        modeChanges: [],
      });
      expect(warnSpy).not.toHaveBeenCalled();

      const eisdirRoot = makeTempDir("paper-eisdir-");
      mkdirSync(resolveExecutionLedgerPath(eisdirRoot), { recursive: true });
      const eisdirRes = readExecutionLedger(eisdirRoot);
      expect(eisdirRes).toEqual({
        rows: [],
        fills: [],
        openQuotes: [],
        modeChanges: [],
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(
        "[execution_paper]",
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("3. lib/execution_planner.ts loadLiveAdapter: silent on missing module, warns on throwing adapter and returns null", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const missingRes = await loadLiveAdapter(
        join(makeTempDir("planner-missing-"), "missing_adapter.ts"),
      );
      expect(missingRes).toBeNull();
      expect(warnSpy).not.toHaveBeenCalled();

      const brokenDir = makeTempDir("planner-broken-");
      const brokenPath = join(brokenDir, "broken_adapter.ts");
      writeFileSync(brokenPath, 'throw new Error("adapter init boom");\n');
      const brokenRes = await loadLiveAdapter(brokenPath);
      expect(brokenRes).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(
        "[execution_planner]",
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("4. lib/f402_portal_guard.ts readCooldown: silent when missing, warns on EISDIR and returns null", () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const missingDir = makeTempDir("guard-missing-");
      const missingGuard = new PortalRequestGuard({
        cooldownFile: join(missingDir, "cooldown.json"),
      });
      expect(missingGuard.readCooldown()).toBeNull();
      expect(warnSpy).not.toHaveBeenCalled();

      const eisdirPath = makeTempDir("guard-eisdir-");
      const eisdirGuard = new PortalRequestGuard({ cooldownFile: eisdirPath });
      expect(eisdirGuard.readCooldown()).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(
        "[f402_portal_guard]",
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("5. lib/rbac_governance.ts safeReadJson via parseTeamValueTelemetry: silent on ENOENT, warns on EISDIR with identical zeroed output", () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const missingRoot = makeTempDir("rbac-missing-");
      const missingRes = parseTeamValueTelemetry(missingRoot);
      expect(missingRes.backtest4Wk.totalCounterfactualSavingsUsd4Wk).toBe(0);
      expect(warnSpy).not.toHaveBeenCalled();

      const eisdirRoot = makeTempDir("rbac-eisdir-");
      mkdirSync(join(eisdirRoot, "docs/backtest-4wk-cfb-nba.json"), {
        recursive: true,
      });
      const eisdirRes = parseTeamValueTelemetry(eisdirRoot);
      expect(eisdirRes.backtest4Wk.totalCounterfactualSavingsUsd4Wk).toBe(0);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(
        "[rbac_governance]",
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("6. lib/rebet_ledger.ts readRebetLedger: silent on ENOENT, warns on EISDIR with identical empty state", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const missingRoot = makeTempDir("rebet-missing-");
      const missingRes = await readRebetLedger(missingRoot);
      expect(missingRes.rows).toEqual([]);
      expect(missingRes.dedupeKeys.size).toBe(0);
      expect(missingRes.opportunities.size).toBe(0);
      expect(warnSpy).not.toHaveBeenCalled();

      const eisdirRoot = makeTempDir("rebet-eisdir-");
      mkdirSync(resolveRebetLedgerPath(eisdirRoot), { recursive: true });
      const eisdirRes = await readRebetLedger(eisdirRoot);
      expect(eisdirRes.rows).toEqual([]);
      expect(eisdirRes.dedupeKeys.size).toBe(0);
      expect(eisdirRes.opportunities.size).toBe(0);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(
        "[rebet_ledger]",
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("7. lib/watchlist_signal_engine.ts readArtifact via loadWatchlistSignalInputs: silent on ENOENT, warns on EISDIR and returns null", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const missingRoot = makeTempDir("watchlist-missing-");
      const missingRes = await loadWatchlistSignalInputs(missingRoot);
      expect(missingRes).toEqual({
        feed: null,
        wagers: null,
        wagersAsOf: null,
        liveBets: null,
      });
      expect(warnSpy).not.toHaveBeenCalled();

      const eisdirRoot = makeTempDir("watchlist-eisdir-");
      mkdirSync(join(eisdirRoot, "docs/graph-live-feed.json"), {
        recursive: true,
      });
      const eisdirRes = await loadWatchlistSignalInputs(eisdirRoot);
      expect(eisdirRes.feed).toBeNull();
      expect(eisdirRes.wagers).toBeNull();
      expect(eisdirRes.liveBets).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(
        "[watchlist_signal_engine]",
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
