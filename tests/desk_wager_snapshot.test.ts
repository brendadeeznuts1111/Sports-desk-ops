import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDeskToolDefinitions } from "../dsh-plugin/index.js";
import type { DeskToolDefinition } from "../scripts/mcp_desk_server.ts";
import {
  buildLiveWagerReport,
  toLiveWagers,
} from "../scripts/gslive_wagers_by_state.ts";

const window = {
  fromEpochSec: 100,
  toEpochSec: 200,
  dateFilterBy: "logTime",
  capturedAt: new Date(Date.now() - 120 * 60_000).toISOString(),
} as const;
const snapshot = buildLiveWagerReport(
  toLiveWagers([
    { state: "win", ticket: "42", result: 1 },
    { state: "lose", ticket: "42", result: -1 },
  ]),
  window,
);

async function readSnapshot(
  value: unknown,
  args: Record<string, unknown> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "desk-wagers-"));
  try {
    const wagersArtifact = join(directory, "snapshot.json");
    writeFileSync(wagersArtifact, JSON.stringify(value));
    const tools = loadDeskToolDefinitions({
      repoPath: join(import.meta.dir, ".."),
      wagersArtifact,
      staleAfterMinutes: 60,
    }) as DeskToolDefinition[];
    const tool = tools.find((entry) => entry.name === "sportsdesk_wagers");
    if (!tool) throw new Error("Missing sportsdesk_wagers tool");
    return await tool.execute(args);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("desk v2 wager snapshot", () => {
  test("a fresh file can contain an old capture with overlapping tickets", async () => {
    expect(
      await readSnapshot(snapshot, { report: "states", state: "win" }),
    ).toMatchObject({
      available: true,
      statesReturned: 1,
      totals: { legs: 2, wagers: 1 },
      source: { stale: false, captureAgeMinutes: 120, captureStale: true },
    });
  });

  test("unavailable capture clocks remain unknown, including a future timestamp", async () => {
    for (const source of [
      { kind: "offline-csv", mtime: window.capturedAt },
      { kind: "live-ajax.php", capturedAt: "invalid" },
      {
        kind: "live-ajax.php",
        capturedAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    ])
      expect(await readSnapshot({ ...snapshot, source })).toMatchObject({
        available: true,
        source: { captureAgeMinutes: null, captureStale: null },
      });
  });

  test("contradictory histograms are rejected before filtering", async () => {
    const [first, second] = snapshot.states;
    for (const invalid of [
      { states: [] },
      { states: [first, first] },
      { states: [first, { ...second, legs: -1 }] },
      { states: [first, { ...second, wagers: 2 }] },
      { totals: { ...snapshot.totals, wagers: 3 } },
      { identity: { ...snapshot.identity, distinctWagers: 2 } },
    ])
      expect(
        await readSnapshot({ ...snapshot, ...invalid }, { state: "win" }),
      ).toMatchObject({
        available: false,
        reason: "artifact_malformed",
      });
  });

  test("a true empty table and missing ticket identities remain supported", async () => {
    for (const rows of [[], [{ state: "pending" }]]) {
      const table = buildLiveWagerReport(toLiveWagers(rows), window);
      expect(await readSnapshot(table)).toMatchObject({
        available: true,
        totals: { legs: rows.length, wagers: null },
      });
    }
  });
});
