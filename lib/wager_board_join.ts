/**
 * @file lib/wager_board_join.ts
 * @description Resolve live-wager legs to board event ids by team pair, and report how much of a
 * wager list the board can actually key.
 *
 * Why team names and not the description code: the leading `P.G<digits>` / `M.G<digits>` code on
 * a ticket is not a game id. Measured 2026-12-11 on the 300-row `live-wagers/latest.json`: 13 of
 * 68 distinct games appeared under more than one code, and the codes rise with `WagerNumber`, so
 * they identify the ticket's selection group. Joining on them would invent a key.
 *
 * Statuses, one per leg:
 * - `matched`: exactly one fixture carries this unordered team pair.
 * - `ambiguous`: several fixtures carry it (a series, a rematch, a period row). No start-time
 *   tie-break is attempted: `InsertDateTime` is portal wall clock with no stated zone.
 * - `unmatched`: the pair is on no fixture (finished, not yet posted, or named differently).
 * - `compact`: the portal's compact grammar (`#540 Warriors -2 -110`) carries a rotation number
 *   and one team, not a pair; a fixture list without rotation numbers cannot key it.
 * - `no_team_pair`: a segmented leg whose game text is not `A vs B`.
 *
 * Read-only and pure: callers pass parsed wagers and fixtures; nothing here fetches.
 */

import type { LiveWager, LiveWagerLeg } from "./live_wagers.ts";
import { normalizeTeamName } from "./scoreboard.ts";

export type WagerLegJoinStatus =
  "matched" | "ambiguous" | "unmatched" | "compact" | "no_team_pair";

export const WAGER_LEG_JOIN_STATUSES: readonly WagerLegJoinStatus[] = [
  "matched",
  "ambiguous",
  "unmatched",
  "compact",
  "no_team_pair",
];

/** The fixture fields the join reads; `PpmFixture` satisfies it structurally. */
export interface BoardFixtureRef {
  readonly eventId: number;
  readonly home: { readonly name: string };
  readonly away: { readonly name: string };
  readonly sportName?: string | null;
}

export interface FixtureTeamPairEntry {
  readonly eventId: number;
  readonly sportName: string | null;
}

export interface FixtureTeamPairIndex {
  readonly fixtureCount: number;
  /** Unordered normalized pair key → every event id carrying it. */
  readonly eventIdsByPair: ReadonlyMap<string, readonly number[]>;
  /** Unordered normalized pair key → event metadata used for sport disambiguation. */
  readonly fixturesByPair?: ReadonlyMap<
    string,
    readonly FixtureTeamPairEntry[]
  >;
}

export interface WagerLegJoin {
  readonly status: WagerLegJoinStatus;
  /** Set only when `status` is `matched`. */
  readonly eventId: number | null;
  readonly candidateCount: number;
}

export interface JoinTally {
  legs: number;
  matched: number;
}

export interface WagerBoardJoinReport {
  readonly wagers: number;
  readonly wagersWithoutLegs: number;
  readonly legs: number;
  readonly fixtures: number;
  readonly byStatus: Readonly<Record<WagerLegJoinStatus, number>>;
  /** Legs with an `A vs B` game: the population a team-pair join can key at all. */
  readonly pairableLegs: number;
  /** `matched / pairableLegs`, or `null` when nothing was pairable. */
  readonly pairableMatchRate: number | null;
  /** `matched / legs`, or `null` with no legs. */
  readonly overallMatchRate: number | null;
  /** Distinct event ids with at least one board line; `null` when no line set was supplied. */
  readonly lineEvents: number | null;
  /** Matched legs whose event has a board line; `null` when no line set was supplied. */
  readonly matchedWithLine: number | null;
  readonly byWriter: Readonly<Record<string, JoinTally>>;
  readonly bySport: Readonly<Record<string, JoinTally>>;
  /** Distinct `sport | game` texts, sorted, capped at `sampleLimit`. Never customer fields. */
  readonly unmatchedGames: readonly string[];
  readonly ambiguousGames: readonly string[];
}

export interface WagerBoardJoinOptions {
  /** Event ids that currently have a line on the board. */
  readonly lineEventIds?: ReadonlySet<number>;
  /** Cap on the distinct game samples per list (default 25). */
  readonly sampleLimit?: number;
}

const TEAM_PAIR = /^(.+?)\s+vs\.?\s+(.+)$/i;
const COMBINING_MARKS = /\p{M}+/gu;
const DEFAULT_SAMPLE_LIMIT = 25;

export class WagerBoardJoin {
  /** Diacritics folded (`Müller` → `muller`), then the scoreboard's team-name normalization. */
  static normalizeTeam(raw: string): string {
    return normalizeTeamName(
      raw.normalize("NFKD").replace(COMBINING_MARKS, ""),
    );
  }

  /** Order-insensitive: a wager may print the away side first. `""` when either side is blank. */
  static pairKey(teamA: string, teamB: string): string {
    const a = WagerBoardJoin.normalizeTeam(teamA);
    const b = WagerBoardJoin.normalizeTeam(teamB);
    if (a === "" || b === "") return "";
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  static splitTeamPair(game: string): readonly [string, string] | null {
    const match = TEAM_PAIR.exec(game.trim());
    if (match === null) return null;
    return [match[1]!, match[2]!];
  }

  static normalizeSport(name: string | null | undefined): string {
    if (name === null || name === undefined) return "";
    const normalized = name.trim().toLowerCase().replace(/\s+/g, " ");
    if (normalized === "american football") return "football";
    if (normalized === "ice hockey") return "hockey";
    return normalized;
  }

  static indexFixtures(
    fixtures: readonly BoardFixtureRef[],
  ): FixtureTeamPairIndex {
    const eventIdsByPair = new Map<string, number[]>();
    const fixturesByPair = new Map<string, FixtureTeamPairEntry[]>();
    for (const fixture of fixtures) {
      const key = WagerBoardJoin.pairKey(fixture.home.name, fixture.away.name);
      if (key === "") continue;
      const cleanSport =
        typeof fixture.sportName === "string" && fixture.sportName.trim() !== ""
          ? fixture.sportName.trim()
          : null;
      const ids = eventIdsByPair.get(key);
      if (ids === undefined) {
        eventIdsByPair.set(key, [fixture.eventId]);
        fixturesByPair.set(key, [
          { eventId: fixture.eventId, sportName: cleanSport },
        ]);
      } else if (!ids.includes(fixture.eventId)) {
        ids.push(fixture.eventId);
        fixturesByPair
          .get(key)
          ?.push({ eventId: fixture.eventId, sportName: cleanSport });
      }
    }
    return { fixtureCount: fixtures.length, eventIdsByPair, fixturesByPair };
  }

  static resolveLeg(
    leg: LiveWagerLeg,
    index: FixtureTeamPairIndex,
  ): WagerLegJoin {
    if (leg.compact) {
      return { status: "compact", eventId: null, candidateCount: 0 };
    }
    const pair = WagerBoardJoin.splitTeamPair(leg.game);
    const key = pair === null ? "" : WagerBoardJoin.pairKey(pair[0], pair[1]);
    if (key === "") {
      return { status: "no_team_pair", eventId: null, candidateCount: 0 };
    }
    const ids = index.eventIdsByPair.get(key) ?? [];
    if (ids.length === 0) {
      return { status: "unmatched", eventId: null, candidateCount: 0 };
    }
    if (ids.length > 1) {
      const legSport = WagerBoardJoin.normalizeSport(leg.sport);
      const entries = index.fixturesByPair?.get(key);
      if (legSport !== "" && entries !== undefined) {
        const narrowedIds: number[] = [];
        for (const entry of entries) {
          if (
            WagerBoardJoin.normalizeSport(entry.sportName) === legSport &&
            !narrowedIds.includes(entry.eventId)
          ) {
            narrowedIds.push(entry.eventId);
          }
        }
        if (narrowedIds.length === 1) {
          return {
            status: "matched",
            eventId: narrowedIds[0]!,
            candidateCount: 1,
          };
        }
      }
      return {
        status: "ambiguous",
        eventId: null,
        candidateCount: ids.length,
      };
    }
    return { status: "matched", eventId: ids[0]!, candidateCount: 1 };
  }

  static probe(
    wagers: readonly LiveWager[],
    fixtures: readonly BoardFixtureRef[],
    options: WagerBoardJoinOptions = {},
  ): WagerBoardJoinReport {
    const index = WagerBoardJoin.indexFixtures(fixtures);
    const lineEventIds = options.lineEventIds;
    const sampleLimit = options.sampleLimit ?? DEFAULT_SAMPLE_LIMIT;
    const byStatus: Record<WagerLegJoinStatus, number> = {
      matched: 0,
      ambiguous: 0,
      unmatched: 0,
      compact: 0,
      no_team_pair: 0,
    };
    const byWriter: Record<string, JoinTally> = {};
    const bySport: Record<string, JoinTally> = {};
    const unmatched = new Set<string>();
    const ambiguous = new Set<string>();
    let legs = 0;
    let wagersWithoutLegs = 0;
    let matchedWithLine = 0;

    for (const wager of wagers) {
      if (wager.legs.length === 0) {
        wagersWithoutLegs++;
        continue;
      }
      const writer = (byWriter[wager.writer] ??= { legs: 0, matched: 0 });
      for (const leg of wager.legs) {
        legs++;
        const sport = (bySport[leg.sport || "unknown"] ??= {
          legs: 0,
          matched: 0,
        });
        writer.legs++;
        sport.legs++;
        const join = WagerBoardJoin.resolveLeg(leg, index);
        byStatus[join.status]++;
        if (join.status === "matched") {
          writer.matched++;
          sport.matched++;
          if (lineEventIds?.has(join.eventId!) === true) matchedWithLine++;
        } else if (join.status === "unmatched") {
          unmatched.add(`${leg.sport} | ${leg.game}`);
        } else if (join.status === "ambiguous") {
          ambiguous.add(`${leg.sport} | ${leg.game}`);
        }
      }
    }

    const pairableLegs =
      byStatus.matched + byStatus.ambiguous + byStatus.unmatched;
    return {
      wagers: wagers.length,
      wagersWithoutLegs,
      legs,
      fixtures: index.fixtureCount,
      byStatus,
      pairableLegs,
      pairableMatchRate: WagerBoardJoin.rate(byStatus.matched, pairableLegs),
      overallMatchRate: WagerBoardJoin.rate(byStatus.matched, legs),
      lineEvents: lineEventIds === undefined ? null : lineEventIds.size,
      matchedWithLine: lineEventIds === undefined ? null : matchedWithLine,
      byWriter,
      bySport,
      unmatchedGames: [...unmatched].sort().slice(0, sampleLimit),
      ambiguousGames: [...ambiguous].sort().slice(0, sampleLimit),
    };
  }

  private static rate(numerator: number, denominator: number): number | null {
    if (denominator === 0) return null;
    return Number((numerator / denominator).toFixed(4));
  }
}
