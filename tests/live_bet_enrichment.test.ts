import { describe, expect, test } from "bun:test";
import { buildLiveBetEnrichment } from "../lib/live_bet_enrichment.ts";

const now = Date.parse("2026-12-11T12:00:00Z");
const observedAt = new Date(now - 60_000).toISOString();
function inputs() {
  const team = {
    name: "Team",
    shortName: "T",
    score: 0,
    logo: null,
    logoUrl: null,
    rotationNumber: null,
  };
  const game = {
    ticketNumber: "1",
    wagerNumber: "2",
    ticketKey: "1-2",
    agent: { id: " child ", key: "OTHER-LOGIN", level: null, agentType: null },
    customerID: "SYNTHETIC",
    status: "PENDING",
    sport: "Basketball",
    subSport: "NBA",
    period: "FG",
    wagerType: "S",
    picks: 1,
    description: "Synthetic",
    chosenTeam: null,
    wagered: 12345,
    toWin: 23456,
    gameDateTime: null,
    acceptedAt: observedAt,
    team1: team,
    team2: team,
    sourceMarker: "retained",
  };
  const live = {
    schemaVersion: 1,
    dataSource: "capture:Report/Pending",
    operation: "/cloud/api/Report/Pending",
    capturedAt: observedAt,
    pendingCount: 1,
    games: [game],
    _meta: { live: true, complete: false, totalCount: 1000, returnedCount: 1 },
  };
  const index = {
    schemaVersion: 1,
    observedAt,
    agentCount: 2,
    agents: {
      ROOT: { i: "root", l: 1, t: "M", s: 1 },
      CHILD: { i: "child", l: 2, t: "A", s: 2 },
    },
  };
  const tree = {
    schemaVersion: 1,
    observedAt,
    agentCount: 2,
    collisions: 0,
    roots: ["ROOT"],
    nodes: {
      ROOT: { l: 1, p: null as string | null, t: "M" },
      CHILD: { l: 2, p: "ROOT" as string | null, t: "A" },
    },
  };
  return { live, index, tree };
}

describe("live bet enrichment", () => {
  test("preserves original rows and money while attaching an AgentID hierarchy", () => {
    const { live, index, tree } = inputs();
    const before = JSON.stringify({ live, index, tree });
    const result = buildLiveBetEnrichment(live, index, tree, now);
    expect(result.games[0]!.hierarchy).toEqual({
      matched: true,
      level: 2,
      parent: "ROOT",
      root: "ROOT",
    });
    const { hierarchy: _, ...original } = result.games[0]!;
    const { sourceMarker: omitted, ...expected } = live.games[0]!;
    expect(original).toEqual(expected);
    expect(JSON.stringify(result)).not.toContain(omitted);
    expect(JSON.stringify({ live, index, tree })).toBe(before);
    expect(result).toMatchObject({
      schemaVersion: 1,
      kind: "live-bets-enriched",
      rowCount: 1,
      matchedCount: 1,
      unmatchedCount: 0,
      totalOpen: 1000,
      complete: false,
      capturedAt: observedAt,
      directoryObservedAt: observedAt,
      generatedAt: new Date(now).toISOString(),
    });
  });
  test("marks unknown or blank identities unresolved without adding identity fields", () => {
    for (const id of ["unknown", ""]) {
      const { live, index, tree } = inputs();
      live.games[0]!.agent.id = id;
      const result = buildLiveBetEnrichment(live, index, tree, now);
      expect(result.unmatchedCount).toBe(1);
      expect(result.games[0]!.hierarchy).toEqual({
        matched: false,
        level: null,
        parent: null,
        root: null,
      });
      expect(result.games[0]!.agent).toEqual(live.games[0]!.agent);
    }
  });
  test("accepts a complete empty snapshot with consistent counts", () => {
    const { live, index, tree } = inputs();
    live.games = [];
    live.pendingCount = 0;
    live._meta = {
      live: true,
      complete: true,
      totalCount: 0,
      returnedCount: 0,
    };
    expect(buildLiveBetEnrichment(live, index, tree, now).rowCount).toBe(0);
  });
  test("rejects stale/future captures and inconsistent directory observation times", () => {
    for (const delta of [-300_001, 1]) {
      const { live, index, tree } = inputs();
      live.capturedAt = new Date(now + delta).toISOString();
      expect(() => buildLiveBetEnrichment(live, index, tree, now)).toThrow(
        "LIVE_TIMESTAMP",
      );
    }
    const { live, index, tree } = inputs();
    index.observedAt = new Date(now - 86_400_001).toISOString();
    tree.observedAt = index.observedAt;
    expect(() => buildLiveBetEnrichment(live, index, tree, now)).toThrow(
      "DIRECTORY_TIMESTAMP",
    );
    tree.observedAt = observedAt;
    expect(() => buildLiveBetEnrichment(live, index, tree, now)).toThrow(
      "DIRECTORY_TIMESTAMP",
    );
  });
  test("rejects contradictory coverage counts and non-live provenance", () => {
    const { live, index, tree } = inputs();
    for (const changed of [
      { ...live, pendingCount: 2 },
      { ...live, _meta: { ...live._meta, returnedCount: 2 } },
      { ...live, _meta: { ...live._meta, complete: true } },
      { ...live, _meta: { ...live._meta, totalCount: 0 } },
    ]) {
      expect(() => buildLiveBetEnrichment(changed, index, tree, now)).toThrow(
        "LIVE_COUNTS",
      );
    }
    expect(() =>
      buildLiveBetEnrichment(
        { ...live, _meta: { ...live._meta, live: false } },
        index,
        tree,
        now,
      ),
    ).toThrow("INVALID_INPUT");
    expect(() =>
      buildLiveBetEnrichment(
        { ...live, dataSource: "fixture:sample" },
        index,
        tree,
        now,
      ),
    ).toThrow("INVALID_INPUT");
  });
  test("rejects partial directories, mismatched identities, invalid parents and duplicate roots", () => {
    const { live, index, tree } = inputs();
    expect(() =>
      buildLiveBetEnrichment(live, { ...index, agentCount: 3 }, tree, now),
    ).toThrow("DIRECTORY_COUNTS");
    expect(() =>
      buildLiveBetEnrichment(
        live,
        {
          ...index,
          agents: {
            ...index.agents,
            CHILD: { ...index.agents.CHILD, i: "other" },
          },
        },
        tree,
        now,
      ),
    ).toThrow("DIRECTORY_JOIN");
    expect(() =>
      buildLiveBetEnrichment(
        live,
        index,
        { ...tree, roots: ["ROOT", "ROOT"] },
        now,
      ),
    ).toThrow("DUPLICATE_ROOT");
    tree.nodes.CHILD.p = "MISSING";
    expect(() => buildLiveBetEnrichment(live, index, tree, now)).toThrow(
      "PARENT",
    );
    tree.nodes.CHILD.p = "CHILD";
    expect(() => buildLiveBetEnrichment(live, index, tree, now)).toThrow(
      "PARENT",
    );
  });
  test("fails closed on malformed money and preexisting enrichment with sanitized errors", () => {
    const { live, index, tree } = inputs();
    expect(() =>
      buildLiveBetEnrichment(
        { ...live, games: [{ ...live.games[0], wagered: 1.5 }] },
        index,
        tree,
        now,
      ),
    ).toThrow("ERR_LIVE_BET_ENRICHMENT_INVALID_INPUT");
    expect(() =>
      buildLiveBetEnrichment(
        { ...live, games: [{ ...live.games[0], hierarchy: {} }] },
        index,
        tree,
        now,
      ),
    ).toThrow("INVALID_INPUT");
  });
});
