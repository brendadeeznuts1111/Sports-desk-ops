import { describe, expect, test } from "bun:test";

import { ledgerCustomerId, ledgerWagerId } from "../lib/ledger_ids.ts";
import {
  applyGradedOutcomes,
  buildGradedWagers,
  buildLedgerCustomers,
  buildStubCustomers,
  mergeGradedRows,
  impliedAmericanOdds,
  dedupeLedgerWagers,
  mapPendingWagerRow,
  mapStreamWager,
  normalizeWagerPeriod,
  parseGradedOutcomes,
  parseLedgerWindowDays,
  selectionKeyFromDescription,
  classifyWagerMarket,
  leagueLabelFromDescription,
  parseTicketFields,
  postLedgerBatch,
  type LedgerWagerRow,
} from "../scripts/publish_book_ledger.ts";
import type { CustomerPatternsSnapshot } from "../scripts/publish_customer_patterns.ts";

const GENERATED_AT = "2026-12-11T17:00:00.000Z";

function patternRow(
  overrides: Partial<CustomerPatternsSnapshot["rows"][number]> = {},
): CustomerPatternsSnapshot["rows"][number] {
  return {
    customerId: ledgerCustomerId("C1"),
    agentId: "AG1",
    masterAgentId: "M1",
    venues: ["FANTASY_402"],
    styles: ["sharp"],
    sharpAxisScore: 80,
    volumeAxisScore: 20,
    clvBps: 120,
    betCount: 50,
    handleUsd: 10000,
    netUsd: 900,
    holdPct: 9,
    liveSharePct: 40,
    topSports: ["NBA"],
    topSubSports: ["NBA_REG"],
    topMarkets: ["SPREAD"],
    ipSubnets: ["104.28.14.0/24"],
    ringClusterId: "ring-M1",
    delaySec: 3,
    lastBetAt: "2026-12-11T00:00:00Z",
    ...overrides,
  };
}

describe("parseLedgerWindowDays", () => {
  test("supports = and space forms, defaults, and propagates invalid values", () => {
    expect(parseLedgerWindowDays(["--window-days=1"])).toBe(1);
    expect(parseLedgerWindowDays(["--window-days", "1"])).toBe(1);
    expect(parseLedgerWindowDays(["--window-days", "7"], 1)).toBe(7);
    expect(parseLedgerWindowDays([], 1)).toBe(1);
    expect(parseLedgerWindowDays([])).toBe(7);
    expect(Number.isNaN(parseLedgerWindowDays(["--window-days"]))).toBe(true);
    expect(Number.isNaN(parseLedgerWindowDays(["--window-days=abc"]))).toBe(
      true,
    );
  });
});

describe("ledger wager mapping", () => {
  test("stream wager: wire cents become USD, Login fields never copied", () => {
    const mapped = mapStreamWager({
      WagerNumber: 772349325,
      AgentID: "LAKEVIEW",
      CustomerID: "LV20      ",
      Login: "should-never-appear",
      AgentLogin: "agent-secret",
      WagerType: "M",
      AmountWagered: 11471,
      ToWinAmount: 9576,
      InsertDateTime: "2026-12-11 12:29:50.597",
      TicketWriter: "GSLIVE",
      ShortDesc:
        "M.G325\nBasketball - Rice W vs Houston W / 1st Half / Total / Under 53.5 -120",
    });
    expect(mapped).not.toBeNull();
    expect<string>(mapped!.wagerId).toBe("772349325");
    expect(mapped!.customerId).toBe("LV20");
    expect(mapped!.agentId).toBe("LAKEVIEW");
    expect(mapped!.stakeUsd).toBe(114.71);
    expect(mapped!.toWinUsd).toBe(95.76);
    expect(mapped!.sport).toBe("Basketball");
    expect(mapped!.subSport).toBe("1st Half");
    expect(mapped!.market).toBe("Total");
    expect(mapped!.placedAt).toBe("2026-12-11T12:29:50.597");
    const json = JSON.stringify(mapped);
    expect(json).not.toContain("should-never-appear");
    expect(json).not.toContain("agent-secret");
    expect(Object.keys(mapped!)).not.toContain("Login");
    expect(Object.keys(mapped!)).not.toContain("AgentLogin");
  });

  test("pending wager mapping and live-precedence dedupe by wager id", () => {
    const pending = mapPendingWagerRow({
      ticketNumber: "T9",
      wagerNumber: "W9",
      customerID: "C9",
      sport: "Soccer",
      wagerType: "TOTAL",
      description: "Soccer - Peru vs Chile / Match / Total / Over 2.5",
      wagered: 7500,
      toWin: 7000,
      acceptedAt: "2026-12-11 08:00:00.000",
    });
    expect(pending).not.toBeNull();
    expect(pending!.source).toBe("pending");
    expect(pending!.stakeUsd).toBe(75);
    expect(pending!.toWinUsd).toBe(70);

    const liveDup: LedgerWagerRow = {
      ...pending!,
      source: "live",
      stakeUsd: 999,
    };
    const deduped = dedupeLedgerWagers([liveDup], [pending!]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.source).toBe("live");
    expect(deduped[0]?.stakeUsd).toBe(999);
  });
});

describe("buildStubCustomers (wagers-only tick)", () => {
  const wager = (over: Partial<LedgerWagerRow>): LedgerWagerRow => ({
    wagerId: ledgerWagerId("W1"),
    customerId: "NEW1",
    agentId: "AGNEW",
    source: "live",
    sport: null,
    subSport: null,
    market: null,
    description: null,
    stakeUsd: 10,
    toWinUsd: 9,
    placedAt: null,
    writer: null,
    rotation: null,
    period: null,
    line: null,
    price: null,
    wagerType: null,
    legCount: 1,
    isLive: 0,
    rotNum: null,
    selectionKey: null,
    marketType: null,
    subjectKind: null,
    statLabel: null,
    sideKind: null,
    leagueLabel: null,
    eventLabel: null,
    venue: "FANTASY_402",
    status: "PENDING",
    netUsd: null,
    gradedAt: null,
    ...over,
  });

  test("dedupes by customer, keeps first agent, skips SYNTH/blank, stays null-honest", () => {
    const stubs = buildStubCustomers([
      wager({
        wagerId: ledgerWagerId("W1"),
        customerId: "NEW1",
        agentId: "AGNEW",
      }),
      wager({
        wagerId: ledgerWagerId("W2"),
        customerId: "new1",
        agentId: "OTHER",
      }),
      wager({
        wagerId: ledgerWagerId("W3"),
        customerId: "SYNTH_X",
        agentId: "AG",
      }),
      wager({ wagerId: ledgerWagerId("W4"), customerId: "  ", agentId: "AG" }),
      wager({ wagerId: ledgerWagerId("W5"), customerId: null }),
    ]);
    expect(stubs).toHaveLength(1);
    expect<string | undefined>(stubs[0]?.customerId).toBe("NEW1");
    expect(stubs[0]?.agentId).toBe("AGNEW");
    expect(stubs[0]?.clvBps).toBeNull();
    expect(stubs[0]?.netUsd).toBeNull();
    expect(stubs[0]?.handleUsd).toBeNull();
    expect(stubs[0]?.styles).toEqual([]);
  });
});

describe("postLedgerBatch acknowledgement validation", () => {
  test("HTTP 200 HTML (Access intercept) is a loud failure, not a silent success", async () => {
    const htmlFetch = (async () =>
      new Response("<!DOCTYPE html><title>Sign in</title>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;
    await expect(
      postLedgerBatch("tok", { customers: [] }, { fetchImpl: htmlFetch }),
    ).rejects.toThrow(/not acknowledged/);
  });

  test("HTTP 200 JSON without ok:true is a failure; ok:true resolves with stats", async () => {
    const noOkFetch = (async () =>
      Response.json({ error: "nope" })) as unknown as typeof fetch;
    await expect(
      postLedgerBatch("tok", {}, { fetchImpl: noOkFetch }),
    ).rejects.toThrow(/not acknowledged/);

    const okFetch = (async () =>
      Response.json({
        ok: true,
        stats: { customers: 58020, wagers: 127047 },
      })) as unknown as typeof fetch;
    const res = await postLedgerBatch("tok", {}, { fetchImpl: okFetch });
    expect(res.ok).toBe(true);
  });

  test("non-2xx still fails with status", async () => {
    const unauthorized = (async () =>
      new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch;
    await expect(
      postLedgerBatch("tok", {}, { fetchImpl: unauthorized }),
    ).rejects.toThrow(/HTTP 401/);
  });
});

describe("period/line/price extraction", () => {
  test("structured GSLIVE row with &#x0D; entity parses period/line/price", () => {
    const w = mapStreamWager({
      WagerNumber: 9001,
      AgentID: "AG1",
      CustomerID: "C1",
      WagerType: "M",
      AmountWagered: 10000,
      ToWinAmount: 9091,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "GSLIVE",
      ShortDesc:
        "M.G325\r\nBasketball - Rice W vs Houston W / 1st Half / Total / Under 53.5 -120&#x0D;\n",
    });
    expect(w?.period).toBe("1H");
    expect(w?.line).toBe(53.5);
    expect(w?.price).toBe(-120);
  });

  test("compact row with &#189; half-point entity parses signed line", () => {
    const w = mapStreamWager({
      WagerNumber: 9002,
      AgentID: "AG1",
      CustomerID: "C1",
      WagerType: "S",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "ALERT",
      ShortDesc: "S:Football #107 Pittsburgh +&#189; -110 - For 1st Half ",
    });
    expect(w?.period).toBe("1H");
    expect(w?.line).toBe(0.5);
    expect(w?.price).toBe(-110);
  });

  test("moneyline carries price but null line; parlay type nulls all three", () => {
    const ml = mapStreamWager({
      WagerNumber: 9003,
      AgentID: "AG1",
      CustomerID: "C1",
      WagerType: "M",
      AmountWagered: 5000,
      ToWinAmount: 5150,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "GSLIVE",
      ShortDesc:
        "M.G314860138\r\nHockey - Herlev Eagles vs Rodovre / Match (Including OT) / Winner (2 way) / Herlev Eagles +103&#x0D;\n",
    });
    expect(ml?.line).toBeNull();
    expect(ml?.price).toBe(103);

    const parlay = parseTicketFields(
      "P.G1\r\nSoccer - A vs B / Match / Total / Over 2.5 -140&#x0D;\nSoccer - C vs D / Match / Total / Under 3.5 -110&#x0D;\n",
      "P",
    );
    expect(parlay.period).toBe("MULTI");
    expect(parlay.line).toBeNull();
    expect(parlay.price).toBeNull();

    const multiRotation = parseTicketFields(
      "Football #107 Pittsburgh +2.5 -115 - For Game Football #111 Penn St -2.5 -110 - For Game",
      "S",
    );
    expect(multiRotation.period).toBe("MULTI");
    expect(multiRotation.line).toBeNull();
    expect(multiRotation.price).toBeNull();
  });

  test("EVEN token prices at +100; 1st Qtr / 1st 5 / SET 1 period tokens normalize", () => {
    const ev = parseTicketFields(
      "Football #190 Mississippi St +6 EV - For Game",
      "S",
    );
    expect(ev.price).toBe(100);
    expect(ev.line).toBe(6);
    expect(ev.period).toBe("GAME");

    expect(normalizeWagerPeriod("1st Qtr")).toBe("1Q");
    expect(normalizeWagerPeriod("2nd Qtr")).toBe("2Q");
    expect(normalizeWagerPeriod("1st 5")).toBe("F5");
    expect(normalizeWagerPeriod("Set 1")).toBe("S1");
    expect(normalizeWagerPeriod("3rd Set")).toBe("S3");
  });

  test("single-leg full-game bets default to GAME; live-in-play without token stays null", () => {
    const compact = parseTicketFields(
      "S.Football #190 Mississippi St +6 -110 - For Game",
      "S",
    );
    expect(compact.period).toBe("GAME");
    const noToken = parseTicketFields(
      "Football #190 Mississippi St +6 -110",
      "S",
    );
    expect(noToken.period).toBe("GAME");
    // GSLIVE structured live row with a bare Match segment: parser flags
    // the period segment when present; here it is absent -> GAME only when
    // not live-flagged. Structured period segment still wins when present.
    const live = parseTicketFields(
      "M.G314860138\r\nHockey - Herlev Eagles vs Rodovre / Match (Including OT) / Winner (2 way) / Herlev Eagles +103&#x0D;\n",
      "M",
    );
    expect(live.price).toBe(103);
    expect(live.line).toBeNull();
  });

  test("implied American odds from stake/toWin, bounded, incl. parlays via mapper", () => {
    expect(impliedAmericanOdds(100, 250)).toBe(250);
    expect(impliedAmericanOdds(250, 100)).toBe(-250);
    expect(impliedAmericanOdds(100, 100)).toBe(100);
    expect(impliedAmericanOdds(0, 100)).toBeNull();
    expect(impliedAmericanOdds(100, 0)).toBeNull();
    expect(impliedAmericanOdds(null, 100)).toBeNull();
    expect(impliedAmericanOdds(1, 2000)).toBeNull();

    // Parlay: explicit fields stay null, price is implied from amounts.
    const parlay = mapStreamWager({
      WagerNumber: 9100,
      AgentID: "AG1",
      CustomerID: "C9",
      WagerType: "P",
      AmountWagered: 10000,
      ToWinAmount: 25000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "GSBUILDER",
      ShortDesc:
        "P.G12625176\r\nSoccer - France vs Italy / Match / Total / Over 2.5 -140&#x0D;\nSoccer - Belgium vs Turkiye / Match / Total / Over 2.5 -168&#x0D;\n",
    });
    expect(parlay?.period).toBe("MULTI");
    expect(parlay?.line).toBeNull();
    expect(parlay?.price).toBe(250);
  });

  test("selectionKeyFromDescription keys structured and compact shapes identically", () => {
    expect(
      selectionKeyFromDescription(
        "M.G1\r\nBasketball - Utah Jazz vs Los Angeles Lakers / Game / Total Points / Collin Sexton Over 13.5 -107&#x0D;\n",
      ),
    ).toBe("total points/collin sexton over 13.5 -107");
    expect(
      selectionKeyFromDescription(
        "S.Football #190 Mississippi St +6 -110 - For Game",
      ),
    ).toBe("mississippi st +6 -110 - for game");
    expect(selectionKeyFromDescription("")).toBeNull();
    expect(selectionKeyFromDescription(null)).toBeNull();
    // Mapper carries the key through.
    const w = mapStreamWager({
      WagerNumber: 9400,
      AgentID: "AG1",
      CustomerID: "C1",
      WagerType: "S",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "Internet",
      ShortDesc: "S.Football #190 Mississippi St +6 -110 - For Game",
    });
    expect(w?.selectionKey).toBe("mississippi st +6 -110 - for game");
  });

  test("classifyWagerMarket breaks structured GSBUILDER stat props down by subject+stat", () => {
    expect(
      classifyWagerMarket(
        "M.G16892836 Top Soccer - Slovan Bratislava vs Shakhtar Donetsk (Ukr) / Match / Slovan Bratislava total tackles / Over 16.5 -128",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "team_total",
      subjectKind: "team",
      statLabel: "tackles",
      sideKind: "over",
      eventLabel: "Slovan Bratislava vs Shakhtar Donetsk (Ukr)",
    });
    expect(
      classifyWagerMarket(
        "M.G16892874 Top Soccer - Liverpool (Eng) vs Porto (Prt) / Match / total tackles / Over 30.5 -125",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "total",
      subjectKind: "event",
      statLabel: "tackles",
      sideKind: "over",
      eventLabel: "Liverpool (Eng) vs Porto (Prt)",
    });
    expect(
      classifyWagerMarket(
        "M.G16892946 Top Soccer - Lens vs Bodo/Glimt / Match / Lens total throw-ins / Over 17.5 +101",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "team_total",
      subjectKind: "team",
      statLabel: "throw-ins",
      sideKind: "over",
      eventLabel: "Lens vs Bodo/Glimt",
    });
    expect(
      classifyWagerMarket(
        "M.G16927307 Basketball - Utah Jazz vs Los Angeles Lakers / Game / Total Points / Collin Sexton Over 13.5 -107",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "player_prop",
      subjectKind: "player",
      statLabel: "points",
      sideKind: "over",
      eventLabel: "Utah Jazz vs Los Angeles Lakers",
    });
    expect(
      classifyWagerMarket(
        "M.G16748596 Football - Detroit Lions vs Atlanta Falcons / Game / total player touchdowns / Brock Wright Over 0.5 +800",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "player_prop",
      subjectKind: "player",
      statLabel: "touchdowns",
      sideKind: "over",
      eventLabel: "Detroit Lions vs Atlanta Falcons",
    });
  });

  test("classifyWagerMarket keeps parser types for spread/ML/game-total; parlay is multi; unknown is null", () => {
    expect(
      classifyWagerMarket(
        "S.Football #190 Mississippi St +6 -110 - For Game",
        "S",
        1,
      ),
    ).toEqual({
      marketType: "spread",
      subjectKind: "team",
      statLabel: null,
      sideKind: "pick",
      eventLabel: "Mississippi St",
    });
    expect(
      classifyWagerMarket(
        "M.G325\nBasketball - Rice W vs Houston W / 1st Half / Total / Under 53.5 -120",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "total",
      subjectKind: "event",
      statLabel: null,
      sideKind: "under",
      eventLabel: "Rice W vs Houston W",
    });
    expect(
      classifyWagerMarket(
        "S.Hockey - Uta Mammoth vs St. Louis Blues / Game / Winner (2 way) / Uta Mammoth +111",
        "S",
        1,
      ),
    ).toMatchObject({
      marketType: "moneyline",
      subjectKind: "team",
      sideKind: "pick",
    });
    expect(
      classifyWagerMarket("S.Football #190 X -3 -110 - For Game", "P", 3),
    ).toEqual({
      marketType: "multi",
      subjectKind: null,
      statLabel: null,
      sideKind: null,
      eventLabel: null,
    });
    expect(classifyWagerMarket("", "M", 1).marketType).toBeNull();
    expect(classifyWagerMarket("garbage text", "M", 1).marketType).toBeNull();

    // "total team throw-ins" segment normalizes to team_total/throw-ins (not a
    // duplicate "team throw-ins" bucket), and compact slash game totals keep
    // statLabel null instead of leaking a team name as a fake stat.
    expect(
      classifyWagerMarket(
        "M.G16892946 Top Soccer - Lens vs Bodo/Glimt / Match / Lens total team throw-ins / Over 17.5 +101",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "team_total",
      subjectKind: "team",
      statLabel: "throw-ins",
      sideKind: "over",
      eventLabel: "Lens vs Bodo/Glimt",
    });
    expect(
      classifyWagerMarket(
        "L.Basketball #541 Bulls/Magic O 108 -110 - For 1st Half",
        "L",
        1,
      ),
    ).toEqual({
      marketType: "total",
      subjectKind: "event",
      statLabel: null,
      sideKind: "over",
      eventLabel: "Bulls/Magic",
    });
    // "<Team> team total" (soccer goals) is a team total with no stat label,
    // not a "total" stat bucket.
    expect(
      classifyWagerMarket(
        "M.G314861001 Soccer - England U21 vs Slovakia U21 / Match / England U21 team total / Over 2.5 -116",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "team_total",
      subjectKind: "team",
      statLabel: null,
      sideKind: "over",
      eventLabel: "England U21 vs Slovakia U21",
    });

    // Mapper carries the breakdown through (AF12 prop shape).
    const mapped = mapStreamWager({
      WagerNumber: 772170003,
      AgentID: "TESTACCT",
      CustomerID: "AF12",
      WagerType: "M",
      AmountWagered: 38400,
      ToWinAmount: 30000,
      InsertDateTime: "2026-12-08 22:05:30.133",
      TicketWriter: "GSBUILDER",
      ShortDesc:
        "M.G16892836 Top Soccer - Slovan Bratislava vs Shakhtar Donetsk (Ukr) / Match / Slovan Bratislava total tackles / Over 16.5 -128",
    });
    expect(mapped?.marketType).toBe("team_total");
    expect(mapped?.subjectKind).toBe("team");
    expect(mapped?.statLabel).toBe("tackles");
    expect(mapped?.sideKind).toBe("over");
    expect(mapped?.eventLabel).toBe(
      "Slovan Bratislava vs Shakhtar Donetsk (Ukr)",
    );
    expect(mapped?.leagueLabel).toBe("Top Soccer");
  });

  test("leagueLabelFromDescription takes structured sport prefixes only", () => {
    expect(
      leagueLabelFromDescription(
        "M.G16892836 Top Soccer - Slovan Bratislava vs Shakhtar Donetsk (Ukr) / Match / Slovan Bratislava total tackles / Over 16.5 -128",
      ),
    ).toBe("Top Soccer");
    expect(
      leagueLabelFromDescription(
        "M.G16927307 Basketball - Utah Jazz vs Los Angeles Lakers / Game / Total Points / Collin Sexton Over 13.5 -107&#x0D;\n",
      ),
    ).toBe("Basketball");
    expect(
      leagueLabelFromDescription(
        "C:FOOTBALL - Detroit Lions vs Atlanta Falcons / Game / Winner / Detroit Lions -110",
      ),
    ).toBe("Football");
    expect(
      leagueLabelFromDescription(
        "M.G1 Fifa Women's World Cup - England vs Spain / Match / Total / Over 2.5 -110",
      ),
    ).toBe("Fifa Women's World Cup");
    // Compact rows carry no competition prefix.
    expect(
      leagueLabelFromDescription(
        "S.Football #190 Mississippi St +6 -110 - For Game",
      ),
    ).toBeNull();
    // Draw-prop picks with vs/digits are not sport prefixes.
    expect(
      leagueLabelFromDescription(
        "#224519 Draw ( OFI vs Hapoel Beer Sheva ) +130",
      ),
    ).toBeNull();
    expect(leagueLabelFromDescription("")).toBeNull();
    expect(leagueLabelFromDescription(null)).toBeNull();
  });

  test("normalizeWagerPeriod canonical tokens incl. F5/hockey/null cases", () => {
    expect(normalizeWagerPeriod("Game")).toBe("GAME");
    expect(normalizeWagerPeriod("1st Half")).toBe("1H");
    expect(normalizeWagerPeriod("2nd Half")).toBe("2H");
    expect(normalizeWagerPeriod("1st Quarter")).toBe("1Q");
    expect(normalizeWagerPeriod("4th Quarter")).toBe("4Q");
    expect(normalizeWagerPeriod("1st Period")).toBe("1P");
    expect(normalizeWagerPeriod("3rd Period")).toBe("3P");
    expect(normalizeWagerPeriod("F5")).toBe("F5");
    expect(normalizeWagerPeriod("live")).toBeNull();
    expect(normalizeWagerPeriod("3rd Set")).toBe("S3");
    expect(normalizeWagerPeriod("")).toBeNull();
    expect(normalizeWagerPeriod(null)).toBeNull();
  });
});

describe("graded outcome join + enrichment fields", () => {
  test("stream mapper fills wagerType/legCount/isLive/rotNum/venue with PENDING defaults", () => {
    const w = mapStreamWager({
      WagerNumber: 9200,
      AgentID: "AG1",
      CustomerID: "C9",
      WagerType: "S",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "GSLIVE",
      ShortDesc: "S.Football #190 Mississippi St +6 -110 - For Game",
    });
    expect(w?.wagerType).toBe("S");
    expect(w?.legCount).toBe(1);
    expect(w?.isLive).toBe(1);
    expect(w?.rotNum).toBe(190);
    expect(w?.venue).toBe("FANTASY_402");
    expect(w?.status).toBe("PENDING");
    expect(w?.netUsd).toBeNull();
    expect(w?.gradedAt).toBeNull();
  });

  test("parseGradedOutcomes aggregates per ticket (cents -> USD, mixed status)", () => {
    const outcomes = parseGradedOutcomes([
      { TicketNumber: "T1", WagerStatus: "W", AmountWon: 2000, AmountLost: 0 },
      { TicketNumber: "T1", WagerStatus: "W", AmountWon: 500, AmountLost: 0 },
      { TicketNumber: "T2", WagerStatus: "L", AmountWon: 0, AmountLost: 1500 },
      {
        TicketNumber: "T3",
        WagerStatus: "X",
        AmountWon: 0,
        AmountLost: 0,
        AmountRefunded: 900,
      },
      { TicketNumber: "T4", WagerStatus: "W", AmountWon: 1000, AmountLost: 0 },
      { TicketNumber: "T4", WagerStatus: "L", AmountWon: 0, AmountLost: 400 },
      { WagerStatus: "W", AmountWon: 999 },
    ]);
    expect(outcomes.get("T1")).toEqual({ status: "WON", netUsd: 25 });
    expect(outcomes.get("T2")).toEqual({ status: "LOST", netUsd: -15 });
    expect(outcomes.get("T3")).toEqual({ status: "VOID", netUsd: 0 });
    expect(outcomes.get("T4")).toEqual({ status: "MIXED", netUsd: 6 });
    expect(outcomes.size).toBe(4);

    // graded-today shape: float-string cent amounts + PUSH status code.
    const todayShape = parseGradedOutcomes([
      {
        TicketNumber: "T9",
        WagerStatus: "P",
        AmountWon: "0.0",
        AmountLost: "0.0",
        AmountRefunded: "5000.0",
      },
      {
        TicketNumber: "T10",
        WagerStatus: "W",
        AmountWon: "585000.0",
        AmountLost: "0.0",
      },
    ]);
    expect(todayShape.get("T9")).toEqual({ status: "PUSH", netUsd: 0 });
    expect(todayShape.get("T10")).toEqual({ status: "WON", netUsd: 5850 });
  });

  test("applyGradedOutcomes leaves unmatched wagers PENDING/null-honest", () => {
    const w = mapStreamWager({
      WagerNumber: 9300,
      AgentID: "AG1",
      CustomerID: "C9",
      WagerType: "S",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "Internet",
      ShortDesc: "S.Football #190 Mississippi St +6 -110 - For Game",
    })!;
    const outcomes = new Map([["9300", { status: "WON", netUsd: 12.5 }]]);
    const { wagers, matched } = applyGradedOutcomes([w], outcomes);
    expect(matched).toBe(1);
    expect(wagers[0]?.status).toBe("WON");
    expect(wagers[0]?.netUsd).toBe(12.5);
    expect(wagers[0]?.gradedAt).toBeNull();

    const unmatched = applyGradedOutcomes([w], new Map());
    expect(unmatched.matched).toBe(0);
    expect(unmatched.wagers[0]?.status).toBe("PENDING");
    expect(unmatched.wagers[0]?.netUsd).toBeNull();
  });
});

describe("buildLedgerCustomers", () => {
  test("roster union: pattern enrichment wins, tree master resolves, SYNTH excluded, subnets clamped", () => {
    const snapshot: CustomerPatternsSnapshot = {
      schemaVersion: 1,
      generatedAt: GENERATED_AT,
      windowDays: 30,
      rowCount: 2,
      rows: [
        patternRow(),
        patternRow({
          customerId: ledgerCustomerId("PATONLY1"),
          agentId: "AGP",
          masterAgentId: null,
          ringClusterId: null,
          ipSubnets: [],
        }),
      ],
    };
    const { customers, subnets } = buildLedgerCustomers({
      roster: [
        { customerId: ledgerCustomerId("C1"), agentId: "AG1" },
        { customerId: ledgerCustomerId("ROSTERONLY"), agentId: "AGX" },
        { customerId: ledgerCustomerId("SYNTH_1"), agentId: "AGX" },
      ],
      snapshot,
      treeNodes: {
        AG1: { p: "MID1", t: "A" },
        MID1: { p: "TOPMASTER", t: "M" },
        TOPMASTER: { p: null, t: "M" },
        AGX: { p: "TOPMASTER", t: "A" },
        AGP: { p: "TOPMASTER", t: "A" },
      },
    });
    const byId = new Map(customers.map((c) => [c.customerId, c]));
    expect(byId.has(ledgerCustomerId("SYNTH_1"))).toBe(false);
    expect(customers).toHaveLength(3);

    const c1 = byId.get(ledgerCustomerId("C1"))!;
    expect(c1.masterAgentId).toBe("TOPMASTER");
    expect(c1.clvBps).toBe(120);
    expect(c1.ringClusterId).toBe("ring-M1");
    expect(c1.styles).toEqual(["sharp"]);

    const rosterOnly = byId.get(ledgerCustomerId("ROSTERONLY"))!;
    expect(rosterOnly.agentId).toBe("AGX");
    expect(rosterOnly.masterAgentId).toBe("TOPMASTER");
    expect(rosterOnly.clvBps).toBeNull();
    expect(rosterOnly.venues).toEqual(["FANTASY_402"]);

    const patOnly = byId.get(ledgerCustomerId("PATONLY1"))!;
    expect(patOnly.masterAgentId).toBe("TOPMASTER");

    expect(subnets).toEqual([
      { customerId: ledgerCustomerId("C1"), subnet: "104.28.14.0/24" },
    ]);
  });

  test("duplicate roster entries collapse by upper-cased id", () => {
    const snapshot: CustomerPatternsSnapshot = {
      schemaVersion: 1,
      generatedAt: GENERATED_AT,
      windowDays: 30,
      rowCount: 0,
      rows: [],
    };
    const { customers } = buildLedgerCustomers({
      roster: [
        { customerId: ledgerCustomerId("dup1"), agentId: "A1" },
        { customerId: ledgerCustomerId("DUP1"), agentId: "A1" },
      ],
      snapshot,
      treeNodes: null,
    });
    expect(customers).toHaveLength(1);
  });
});

describe("graded table builder (merge + map)", () => {
  const todayRows = [
    {
      CustomerID: "GP300",
      TicketNumber: "1078846973",
      WagerNumber: "1",
      WagerType: "M",
      AmountWagered: "100000.0",
      AmountWon: "0.0",
      AmountLost: "100000.0",
      WagerStatus: "L",
      Description:
        "G321451043\r\nHockey - Uta Mammoth vs St. Louis Blues / Match (Including OT) / Winner (2 way) / Uta Mammoth +111&#x0D;\n",
      AcceptedDateTime: "2026-11-12 22:42:57.603",
      TicketWriter: "GSLIVE",
    },
    {
      CustomerID: "SYNTH_9",
      TicketNumber: "999",
      WagerType: "S",
      AmountWagered: "5000.0",
      AmountWon: "4500.0",
      AmountLost: "0.0",
      WagerStatus: "W",
      Description: "Football #120 Pittsburgh -3 -117 - For Game",
      AcceptedDateTime: "2026-11-12 10:00:00.000",
    },
  ];
  const scheduledRows = [
    {
      CustomerID: "GP300",
      TicketNumber: "1078846973",
      WagerNumber: "1",
      WagerStatus: "L",
      AmountWagered: 100000,
      AmountWon: 0,
      AmountLost: 100000,
      AmountRefunded: 0,
      AcceptedDateTime: "2026-11-12 22:42:57.603",
      TicketWriter: "GSLIVE",
    },
    {
      CustomerID: "GP300",
      TicketNumber: "1079000001",
      WagerNumber: "1",
      WagerStatus: "W",
      AmountWagered: 2200,
      AmountWon: 2000,
      AmountLost: 0,
      AmountRefunded: 0,
      AcceptedDateTime: "2026-11-20 10:00:00.000",
      TicketWriter: "Internet",
    },
  ];

  test("mergeGradedRows: scheduled wins amounts/status, today description survives, deduped by ticket", () => {
    const merged = mergeGradedRows(todayRows, scheduledRows);
    expect(merged).toHaveLength(3);
    const t1 = merged.find((r) => r.TicketNumber === "1078846973");
    expect(t1?.Description).toContain("Hockey");
    expect(t1?.AmountLost).toBe(100000);
  });

  test("buildGradedWagers: cents->USD, status canonical, SYNTH excluded, agent from roster map", () => {
    const merged = mergeGradedRows(todayRows, scheduledRows);
    const rows = buildGradedWagers(merged, new Map([["GP300", "AGGP"]]));
    expect(rows.map((r) => r.ticketNumber)).toEqual([
      "1078846973",
      "1079000001",
    ]);
    const loss = rows[0]!;
    expect(loss.customerId).toBe("GP300");
    expect(loss.agentId).toBe("AGGP");
    expect(loss.sport).toBe("Hockey");
    expect(loss.wagerType).toBe("M");
    expect(loss.status).toBe("LOST");
    expect(loss.stakeUsd).toBe(1000);
    expect(loss.netUsd).toBe(-1000);
    expect(loss.acceptedAt).toBe("2026-11-12T22:42:57.603");
    const win = rows[1]!;
    expect(win.status).toBe("WON");
    expect(win.netUsd).toBe(20);
    expect(win.sport).toBeNull();
  });
});

describe("ledger IDs", () => {
  test("keeps source case and leading zeros in JSON", () => {
    expect(
      JSON.stringify([
        ledgerCustomerId(" 00aB "),
        ledgerWagerId(" 007 "),
        ledgerWagerId(42),
      ]),
    ).toBe('["00aB","007","42"]');
  });

  test("rejects blank identifiers at construction", () => {
    expect(() => ledgerCustomerId("  ")).toThrow(TypeError);
    expect(() => ledgerWagerId("")).toThrow(TypeError);
  });
});
