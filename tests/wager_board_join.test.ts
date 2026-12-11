import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWagerList, type LiveWagerLeg } from "../lib/live_wagers.ts";
import { parsePpmAllEvents } from "../lib/ppm_live_feed.ts";
import {
  WAGER_LEG_JOIN_STATUSES,
  WagerBoardJoin,
  type BoardFixtureRef,
} from "../lib/wager_board_join.ts";
import { parseLineEventIds } from "../scripts/board_join_probe.ts";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "board_join_probe.ts");
const WAGER_SAMPLE = join(
  ROOT,
  "tests",
  "fixtures",
  "live-wagers-list-sample.json",
);

function team(name: string, id: number): unknown[] {
  return [name, "", "", id, "", "", ""];
}

/** `/live/allEvents` shape: sport → league → fixture → betting event → [home, away, start, …]. */
const ALL_EVENTS = {
  s: {
    "3": {
      "10": {
        "500": {
          "9001": [
            team("Los Angeles Rams", 1),
            team("Los Angeles Chargers", 2),
            1_796_000_000,
            null,
            null,
          ],
          "9002": [
            team("Miami Dolphins", 3),
            team("New England Patriots", 4),
            1_796_000_000,
            null,
            null,
          ],
        },
        "501": {
          "9003": [
            team("Kansas City Chiefs", 5),
            team("Denver Broncos", 6),
            1_796_000_000,
            null,
            null,
          ],
          "9004": [
            team("Kansas City Chiefs", 5),
            team("Denver Broncos", 6),
            1_796_090_000,
            null,
            null,
          ],
        },
      },
    },
  },
};

function fixture(eventId: number, home: string, away: string): BoardFixtureRef {
  return { eventId, home: { name: home }, away: { name: away } };
}

function leg(game: string, compact = false): LiveWagerLeg {
  return {
    sport: "Football",
    game,
    period: "Game",
    market: "Winner (2 way)",
    pick: "",
    raw: game,
    compact,
    live: false,
    gameNumber: null,
  };
}

describe("WagerBoardJoin keys", () => {
  test("team pair keys ignore order, case, punctuation and diacritics", () => {
    expect(WagerBoardJoin.pairKey("Los Angeles Rams", "L.A. Chargers")).toBe(
      WagerBoardJoin.pairKey("l a  chargers", "LOS ANGELES RAMS"),
    );
    expect(WagerBoardJoin.normalizeTeam("Bayern München")).toBe(
      "bayern munchen",
    );
    expect(WagerBoardJoin.pairKey("Rams", "  ")).toBe("");
  });

  test("splitTeamPair reads `A vs B` and `A vs. B` only", () => {
    expect(WagerBoardJoin.splitTeamPair("Rams vs Chargers")).toEqual([
      "Rams",
      "Chargers",
    ]);
    expect(WagerBoardJoin.splitTeamPair("Rams vs. Chargers")).toEqual([
      "Rams",
      "Chargers",
    ]);
    expect(WagerBoardJoin.splitTeamPair("Rams")).toBeNull();
  });

  test("indexFixtures counts a repeated event id once per pair", () => {
    const index = WagerBoardJoin.indexFixtures([
      fixture(1, "A", "B"),
      fixture(1, "B", "A"),
      fixture(2, "A", "B"),
    ]);
    expect(index.fixtureCount).toBe(3);
    expect(index.eventIdsByPair.get(WagerBoardJoin.pairKey("A", "B"))).toEqual([
      1, 2,
    ]);
  });
});

describe("WagerBoardJoin.resolveLeg", () => {
  const index = WagerBoardJoin.indexFixtures([
    fixture(10, "Rams", "Chargers"),
    fixture(20, "Chiefs", "Broncos"),
    fixture(21, "Broncos", "Chiefs"),
  ]);

  test("one fixture is a match, regardless of side order", () => {
    expect(WagerBoardJoin.resolveLeg(leg("Chargers vs Rams"), index)).toEqual({
      status: "matched",
      eventId: 10,
      candidateCount: 1,
    });
  });

  test("several fixtures are ambiguous and never pick one", () => {
    expect(WagerBoardJoin.resolveLeg(leg("Chiefs vs Broncos"), index)).toEqual({
      status: "ambiguous",
      eventId: null,
      candidateCount: 2,
    });
  });

  test("unknown pairs, compact legs and pairless text get their own status", () => {
    expect(WagerBoardJoin.resolveLeg(leg("Jets vs Bills"), index).status).toBe(
      "unmatched",
    );
    expect(
      WagerBoardJoin.resolveLeg(leg("#540 Warriors -2 -110", true), index)
        .status,
    ).toBe("compact");
    expect(WagerBoardJoin.resolveLeg(leg("Futures"), index).status).toBe(
      "no_team_pair",
    );
  });
});

describe("WagerBoardJoin.probe on the committed live-wager sample", () => {
  const wagers = readWagerList(JSON.parse(readFileSync(WAGER_SAMPLE, "utf8")));
  const snapshot = parsePpmAllEvents(ALL_EVENTS);

  test("statuses partition every leg and the rates follow from the counts", () => {
    const report = WagerBoardJoin.probe(wagers, snapshot.fixtures, {
      lineEventIds: new Set([9001, 777]),
    });
    const statusTotal = WAGER_LEG_JOIN_STATUSES.reduce(
      (sum, status) => sum + report.byStatus[status],
      0,
    );
    expect(statusTotal).toBe(report.legs);
    expect(report.wagers).toBe(wagers.length);
    expect(report.fixtures).toBe(4);
    expect(report.pairableLegs).toBe(
      report.byStatus.matched +
        report.byStatus.ambiguous +
        report.byStatus.unmatched,
    );
    // Rams/Chargers twice and Dolphins/Patriots twice; Broncos/Chiefs has two fixtures.
    expect(report.byStatus.matched).toBe(4);
    expect(report.byStatus.ambiguous).toBe(2);
    expect(report.byStatus.compact).toBe(2);
    expect(report.pairableMatchRate).toBe(
      Number((4 / report.pairableLegs).toFixed(4)),
    );
    expect(report.lineEvents).toBe(2);
    expect(report.matchedWithLine).toBe(2);
    expect(report.ambiguousGames).toEqual([
      "Football | Denver Broncos vs Kansas City Chiefs",
    ]);
    const writerLegs = Object.values(report.byWriter).reduce(
      (sum, t) => sum + t.legs,
      0,
    );
    expect(writerLegs).toBe(report.legs);
  });

  test("without a line set the line fields are null, not zero", () => {
    const report = WagerBoardJoin.probe(wagers, snapshot.fixtures);
    expect(report.lineEvents).toBeNull();
    expect(report.matchedWithLine).toBeNull();
  });

  test("game samples are capped and carry no customer fields", () => {
    const report = WagerBoardJoin.probe(wagers, [], { sampleLimit: 1 });
    expect(report.byStatus.matched).toBe(0);
    expect(report.unmatchedGames).toHaveLength(1);
    const text = JSON.stringify(report);
    for (const row of wagers) {
      expect(text).not.toContain(row.login);
      expect(text).not.toContain(String(row.wagerNumber));
    }
  });

  test("an empty list reports null rates", () => {
    const report = WagerBoardJoin.probe([], snapshot.fixtures);
    expect(report.legs).toBe(0);
    expect(report.pairableMatchRate).toBeNull();
    expect(report.overallMatchRate).toBeNull();
  });
});

describe("parseLineEventIds", () => {
  test("reads a JSON array or NDJSON rows with event_id", () => {
    expect([...parseLineEventIds("[1, 2, 2]")]).toEqual([1, 2]);
    expect([
      ...parseLineEventIds('{"event_id":5}\n\n{"event_id":6,"odds_a":1.9}\n'),
    ]).toEqual([5, 6]);
  });

  test("fails closed on a row without an integer event_id", () => {
    expect(() => parseLineEventIds('{"event_id":5}\n{"id":"x"}')).toThrow(
      "NDJSON line 2 has no integer event_id",
    );
    expect(() => parseLineEventIds('[1, "2"]')).toThrow("is not an integer");
  });
});

describe("board:join-probe CLI", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-join-probe-"));
  const fixturesPath = join(dir, "all-events.json");
  const linesPath = join(dir, "lines.ndjson");
  writeFileSync(fixturesPath, JSON.stringify(ALL_EVENTS));
  writeFileSync(linesPath, '{"event_id":9002}\n');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function run(args: readonly string[]) {
    return spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      timeout: 30_000,
    });
  }

  test("prints one JSON report", () => {
    const result = run([
      "--wagers",
      WAGER_SAMPLE,
      "--fixtures",
      fixturesPath,
      "--line-events",
      linesPath,
    ]);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as {
      byStatus: { matched: number };
      matchedWithLine: number;
      inputs: { unresolvedFixtures: number };
    };
    expect(report.byStatus.matched).toBe(4);
    expect(report.matchedWithLine).toBe(2);
    expect(report.inputs.unresolvedFixtures).toBe(0);
  });

  test("missing flags are usage errors and a missing file exits 1", () => {
    const noFixtures = run(["--wagers", WAGER_SAMPLE]);
    expect(noFixtures.status).toBe(2);
    expect(noFixtures.stderr).toContain("usage: bun run board:join-probe");
    const missing = run([
      "--wagers",
      join(dir, "nope.json"),
      "--fixtures",
      fixturesPath,
    ]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("does not exist");
  });
});
