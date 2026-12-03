# BookDeskOps Data Dictionary & Architecture Standards Specification

**Document Version:** 1.1.0-IMPLEMENTED  
**Target Environment:** AI Studio Build / BookDeskOps Desk Operations Platform (`server.ts` Node.js v22 + Vite + SSE)  
**Effective Date:** 2026-10-14  
**Status:** Active Production Standard & Implemented Reference (`README.md`, `AGENTS.md`, `ROADMAP.md`)  
**Audience:** Desk Traders, Quant Risk Engineers, Data Pipeline Engineers, Backend & Frontend Developers  
**Reference Codebase Artifacts:**

- `src/types/dataDictionary.ts`
- `src/types/desk.ts`
- `src/types/catalog.ts`
- `src/types/signal.ts`
- `src/data/canonicalDictionaryData.ts`
- `src/data/opsWallData.ts`
- `src/utils/customerPerformanceAnalytics.ts` (Sharp Customer DB, Parlay Leg Parser & Unified ROT Hub)
- `src/components/PerformanceAnalyticsView.tsx` (`?screen=performance`)
- `lib/catalog.ts`
- `lib/data-layer.ts`
- `lib/telegram-bot-engine.ts` (`@BookDeskOpsMain_bot` Supergroup Routing, Watchlist & Auto-Sync)

---

## Executive Overview & Purpose

BookDeskOps is a sports betting desk operations platform handling sub-second market surveillance, multi-book sharp consensus reconciliation, latency-arbitrage detection, automated risk tier limits, and live slip lifecycle management.

Following the completion of the system entity audit, this document establishes the unified, normative standards across all seven classification axes, entity boundaries, naming conventions, resolution rules, and period/market taxonomies. It is the authoritative contract that governs:

1. **Type Definitions:** Downstream TypeScript models (`src/types/dataDictionary.ts`, `src/types/desk.ts`, `src/types/catalog.ts`).
2. **Data Pipeline:** Ingestion, parsing, normalization, and validation engines (`lib/data-layer.ts`, `lib/catalog.ts`, upstream feed decoders).
3. **Desk Screens & Views:** Operator queues, Screen 4C surveillance boards, position liquidity heatmaps, account profilers, and alert monitors.
4. **Storage & Caching:** R2 object storage keys, Redis pub/sub topics, and SQLite offline mirrors.

---

## Section 1 — The Seven Axes

Every wager, tick, market quote, and operational alert in BookDeskOps is projected onto seven fundamental classification axes. Understanding each axis—what question it answers, its enumeration rules, its naming conventions, its cardinality, and its storage domicile—is critical to eliminating ambiguity across the entire architecture.

```
+--------------------------------------------------------------------------------------------------+
|                                  THE SEVEN CLASSIFICATION AXES                                   |
+-------------+----------------------+--------------------+--------------------+-------------------+
| Axis        | Question Answered    | Cardinality        | Stored Domicile    | Code Convention   |
+-------------+----------------------+--------------------+--------------------+-------------------+
| 1. Sport    | Physical domain      | Extensible         | Event (parent)     | UPPERCASE snake   |
| 2. League   | Governing competition| Extensible         | Event (parent)     | UPPERCASE-DASH    |
| 3. Period   | Time slice / segment | Extensible/Per-Sprt| Market             | UPPERCASE short   |
| 4. Market   | Rule/condition       | Derived            | Market             | Composite code    |
| 5. Selection| Bet choice / outcome | Fixed per market   | Selection / Leg    | UPPERCASE side    |
| 6. Bet Type | Construction structure| Fixed             | Wager / Slip       | UPPERCASE slug    |
| 7. Timing   | Clock state relative | Derived/Lifecycle  | Event / Wager Leg  | lowercase-kebab   |
+-------------+----------------------+--------------------+--------------------+-------------------+
```

---

### 1. Sport

- **What it answers:** "What physical sport or competitive gaming discipline governs the rules, timing structure, scoring mechanics, and roster bounds of the contest?"
- **Enumeration:** Canonical list includes `FOOTBALL`, `BASKETBALL`, `BASEBALL`, `HOCKEY`, `SOCCER`, `TENNIS`, `FIGHTING` (covers MMA & Boxing), `ESPORTS`.
- **Code Convention:** Pure uppercase ASCII alphanumeric string with underscores (`^[A-Z0-9_]{3,16}$`).
- **Cardinality:** **Extensible**. Sports are added as the desk expands coverage (e.g., `GOLF`, `CRICKET`, `AUTO_RACING`). Addition of a sport requires registering a corresponding Period Schema in the registry.
- **Storage Domicile:** **Stored on the Event**. A sport is an immutable physical property of the event. Markets, wagers, and legs inherit `sport` by reference to their parent event.

---

### 2. League

- **What it answers:** "Under which specific sanctioning body, league, tournament, or competitive circuit is the event contested?"
- **Enumeration:** Root competitions include `NFL`, `NCAAF`, `NBA`, `WNBA`, `MLB`, `NHL`, `EPL`, `UCL`, `MLS`, `ATP`, `WTA`, `UFC`, `PFL`, `CS2`, `VALORANT`.
- **Code Convention:** Dash-delimited uppercase ASCII (`^[A-Z0-9]+(-[A-Z0-9]+)*$`).
- **Cardinality:** **Extensible**. New leagues are provisioned dynamically via the catalog registry (`data/catalog/master.json5`).
- **Storage Domicile:** **Stored on the Event**. (Note: In legacy UI shortcuts, derivative navigation routes such as `1H-NFL` exist as virtual catalog entries; at the canonical data layer, `1H-NFL` is a query filter for `league = 'NFL' AND period = '1H'`, not a distinct physical league).

---

### 3. Period

- **What it answers:** "What discrete time slice, inning, half, quarter, set, map, or duration of the match do the wagers on this market evaluate against?"
- **Enumeration:** Segment codes structured per sport: `FG` (Full Game / Match), `1H`, `2H`, `Q1`, `Q2`, `Q3`, `Q4`, `F5` (First 5 Innings), `INN_1`..`INN_9`, `P1`, `P2`, `P3`, `SET_1`..`SET_5`, `R1`..`R5`, `MAP_1`..`MAP_5`, `OT` (Overtime), `ET` (Extra Time).
- **Code Convention:** Short alphanumeric uppercase token, maximum 6 characters (`^[A-Z0-9_]{1,6}$`).
- **Cardinality:** **Extensible per Sport**. Fixed within any single sport's rulebook, extensible when new sport schemas are introduced.
- **Storage Domicile:** **Stored on the Market**. The event progresses through periods, but each individual betting market is explicitly bound to exactly one period.

---

### 4. Market

- **What it answers:** "What is the proposition, rule condition, or wagering event outcome being priced and booked?"
- **Enumeration:** Composite taxonomy spanning Core Categories (`MONEYLINE`, `SPREAD`, `TOTAL`), Derivative Categories (`TEAM_TOTAL`, `BOTH_TEAMS_SCORE`, `CORRECT_SCORE`), and Proposition Categories (`PLAYER_PROP`, `GAME_PROP`, `FUTURES`, `SPECIAL`).
- **Code Convention:** Structured delimiter-separated token conforming to:  
  `{PERIOD}_{CATEGORY}[_{SUBTYPE}][_{TARGET}]` (e.g., `FG_SPREAD`, `1H_TOTAL`, `FG_PLAYER_POINTS_OVER_UNDER`).
- **Cardinality:** **Derived**. Generated deterministically from the Cartesian combination of Period, Category, Player-ness flag, and specific stat/subtype.
- **Storage Domicile:** **Stored on the Market entity**. A market belongs to exactly one Event, has one Period, and defines two or more mutually exclusive Selections.

---

### 5. Selection

- **What it answers:** "What specific outcome or side within the market is the bettor backing?"
- **Enumeration:** Standard two-way and three-way outcome tokens: `AWAY`, `HOME`, `DRAW` (or `TIE`), `OVER`, `UNDER`, `YES`, `NO`, or dynamic entity keys (e.g., `PLAYER_{ID}` for individual player lists).
- **Code Convention:** Uppercase token (`AWAY`, `HOME`, `DRAW`, `OVER`, `UNDER`, `YES`, `NO`) accompanied by a line value (e.g., `+2.5`, `u50.5`, `0.0`).
- **Cardinality:** **Fixed per Market Type**. For example, standard spreads are strictly binary `{AWAY, HOME}`; standard 3-way soccer moneylines are strictly ternary `{HOME, AWAY, DRAW}`; standard totals are strictly binary `{OVER, UNDER}`.
- **Storage Domicile:** **Stored on the Selection** and referenced on the **Wager Leg**.

---

### 6. Bet Type (Structure)

- **What it answers:** "What is the combinatorial or dependency structure of the wager across one or multiple selections?"
- **Enumeration:** `STRAIGHT`, `PARLAY`, `TEASER`, `ROUND_ROBIN`, `IF_BET`, `REVERSE`, `PLEASER`.
- **Code Convention:** Uppercase keyword (`^[A-Z_]{4,16}$`).
- **Cardinality:** **Fixed**. Governed by the desk's wagering engine math and correlation rules.
- **Storage Domicile:** **Stored on the Slip / Wager**. Straight wagers consist of exactly one leg; parlays, teasers, and round-robins bind multiple legs together into a composite risk payload.

---

### 7. Timing

- **What it answers:** "At what operational lifecycle phase of the event and market was the tick broadcast or the wager received?"
- **Enumeration:** `pregame`, `pregame-late`, `live`, `halftime`, `post-event`.
- **Code Convention:** Lowercase kebab-case (`^[a-z]+(-[a-z]+)*$`).
- **Cardinality:** **Derived / State-Machine Driven**. Derived by comparing the wager/quote timestamp against scheduled event start time, official clock state, and settlement flags.
- **Storage Domicile:** **Stored on the Event** (current lifecycle state) and stamped immutably on the **Wager / Wager Leg** at the instant of receipt.

---

## Section 2 — Code Tables

### 2.1 Sports (`SportCode`)

| Code          | Human Label       | Description                             | Parent | Notes                                                                    |
| :------------ | :---------------- | :-------------------------------------- | :----- | :----------------------------------------------------------------------- |
| `FOOTBALL`    | Football          | American / Canadian gridiron football   | `None` | Default sport for NFL, NCAAF, CFL. Clock counts down.                    |
| `BASKETBALL`  | Basketball        | Hardcourt basketball                    | `None` | Default for NBA, WNBA, NCAA-B, EuroLeague. 4 quarters / 2 halves.        |
| `BASEBALL`    | Baseball          | Diamond / baseball                      | `None` | Default for MLB, KBO, NPB. Inning-based structure; no game clock.        |
| `HOCKEY`      | Hockey            | Ice hockey                              | `None` | Default for NHL, KHL, SHL. Three 20-minute periods plus OT/SO.           |
| `SOCCER`      | Soccer (Football) | Association football                    | `None` | Default for EPL, UCL, MLS, FIFA. Continuous clock (count up) + stoppage. |
| `TENNIS`      | Tennis            | Racket tennis                           | `None` | Default for ATP, WTA, Grand Slams. Sets, games, points structure.        |
| `FIGHTING`    | Fighting / Combat | Mixed martial arts and boxing           | `None` | Default for UFC, PFL, Bellator, Top Rank Boxing. Round-based.            |
| `ESPORTS`     | Esports           | Competitive video gaming                | `None` | Default for CS2, Valorant, League of Legends, Dota 2. Map-based.         |
| `GOLF`        | Golf              | Tournament stroke/match play            | `None` | Extensible path. Round 1-4, hole-by-hole, 3-ball, head-to-head.          |
| `AUTO_RACING` | Auto Racing       | Motorsport (Formula 1, NASCAR, IndyCar) | `None` | Extensible path. Race winner, podium, matchup, qualifying.               |

> **Extensible Path for Sports:**  
> When a new sport is onboarded, it must register:
>
> 1. An entry in `SPORT_CODES` following the `^[A-Z0-9_]{3,16}$` pattern.
> 2. An associated **Period Schema Definition** specifying valid periods, their parent roll-ups, and overtime rules.
> 3. Standard tie-break and push settlement semantics.

---

### 2.2 Leagues (`LeagueCode`)

| Code    | Human Label           | Description                             | Parent       | Notes                                                                       |
| :------ | :-------------------- | :-------------------------------------- | :----------- | :-------------------------------------------------------------------------- |
| `NFL`   | NFL                   | National Football League                | `FOOTBALL`   | Tier-1 US professional football. Primary rotation block 101–199.            |
| `NCAAF` | NCAA Football         | NCAA Division I FBS Football            | `FOOTBALL`   | Saturday volume driver. Rotations 101–399+. High line velocity.             |
| `NBA`   | NBA                   | National Basketball Association         | `BASKETBALL` | Tier-1 US professional basketball. Rotations 501–599. High liquidity.       |
| `WNBA`  | WNBA                  | Women's National Basketball Association | `BASKETBALL` | Summer season basketball. 10-minute quarters.                               |
| `MLB`   | MLB                   | Major League Baseball                   | `BASEBALL`   | Rotations 901–999. Inning-based; F5 markets are Tier-1 liquidity.           |
| `NHL`   | NHL                   | National Hockey League                  | `HOCKEY`     | Rotations 001–099 / 301–399. 60-minute regulation. Puck line +/- 1.5.       |
| `EPL`   | Premier League        | English Premier League                  | `SOCCER`     | Tier-1 global soccer. 3-way moneyline standard; high Asian handicap volume. |
| `UCL`   | UEFA Champions League | UEFA Champions League                   | `SOCCER`     | European continental tournament. Group and knockout leg stages.             |
| `MLS`   | Major League Soccer   | Major League Soccer (North America)     | `SOCCER`     | Summer/autumn soccer schedule.                                              |
| `ATP`   | ATP Tour              | Association of Tennis Professionals     | `TENNIS`     | Men's professional tennis circuit. Best of 3 / Best of 5.                   |
| `WTA`   | WTA Tour              | Women's Tennis Association              | `TENNIS`     | Women's professional tennis circuit. Best of 3 sets.                        |
| `UFC`   | UFC                   | Ultimate Fighting Championship          | `FIGHTING`   | Premier MMA promotion. 3-round or 5-round main events.                      |
| `CS2`   | Counter-Strike 2      | Valve Counter-Strike 2 Pro Circuit      | `ESPORTS`    | Tier-1 esports. Best of 3 maps; rounds per map.                             |

#### League Derivative Pattern

In traditional bookmaking displays and feed providers, derivative segments frequently appear prefixed or suffixed to the league token (e.g., `1H-NFL`, `2H-NFL`, `F5-MLB`, `1H-NBA`).

- **Canonical Mapping:** In the database and event domain, derivative tokens are decomposed into `League` + `Period`. For example:
  - Feed String: `1H-NFL` $\rightarrow$ `League: NFL`, `Period: 1H`
  - Feed String: `F5-MLB` $\rightarrow$ `League: MLB`, `Period: F5`
- **Catalog Projection:** In `src/types/catalog.ts`, the navigation hierarchy retains `parent` and `period` on virtual league items so client navigation tabs can quickly surface first-half-only feeds without querying all markets.

---

### 2.3 Periods (`PeriodCode`)

| Code             | Human Label      | Description                                                | Parent  | Notes                                                              |
| :--------------- | :--------------- | :--------------------------------------------------------- | :------ | :----------------------------------------------------------------- |
| `FG`             | Full Game        | Complete regulation contest plus overtime                  | `None`  | Standard default period across all sports.                         |
| `1H`             | 1st Half         | First half of regulation play                              | `FG`    | Covers Q1+Q2 in football/basketball; 1st half in soccer.           |
| `2H`             | 2nd Half         | Second half of regulation play (excl. OT unless specified) | `FG`    | Covers Q3+Q4 in football/basketball; 2nd half in soccer.           |
| `Q1`             | 1st Quarter      | First quarter                                              | `1H`    | Football and basketball.                                           |
| `Q2`             | 2nd Quarter      | Second quarter                                             | `1H`    | Football and basketball.                                           |
| `Q3`             | 3rd Quarter      | Third quarter                                              | `2H`    | Football and basketball.                                           |
| `Q4`             | 4th Quarter      | Fourth quarter                                             | `2H`    | Football and basketball.                                           |
| `OT`             | Overtime         | Extra session(s) required to break a regulation tie        | `FG`    | Football, basketball, hockey.                                      |
| `F5`             | First 5 Innings  | Innings 1 through 5 complete                               | `FG`    | Baseball standard derivative (starting pitcher evaluation).        |
| `F3`             | First 3 Innings  | Innings 1 through 3 complete                               | `F5`    | Baseball derivative.                                               |
| `F7`             | First 7 Innings  | Innings 1 through 7 complete                               | `FG`    | Doubleheader baseball or youth/international formats.              |
| `INN_1`..`INN_9` | Inning N         | Single specified baseball inning                           | `FG`    | Used for NRFI/YRFI ("No Run 1st Inning") or specific inning props. |
| `P1`             | 1st Period       | First 20 minutes of ice hockey                             | `FG`    | Hockey standard derivative.                                        |
| `P2`             | 2nd Period       | Second 20 minutes of ice hockey                            | `FG`    | Hockey standard derivative.                                        |
| `P3`             | 3rd Period       | Third 20 minutes of ice hockey                             | `FG`    | Hockey standard derivative.                                        |
| `SET_1`..`SET_5` | Set N            | Specified tennis set                                       | `FG`    | Tennis match set. Set 1 moneyline is a primary betting market.     |
| `TB`             | Tiebreak         | Specified set tiebreaker                                   | `SET_N` | Tennis set tiebreaker prop or game handicap.                       |
| `R1`..`R5`       | Round N          | Specified combat sports round                              | `FG`    | MMA / Boxing round props (e.g. "Will fight end in Round 2?").      |
| `MAP_1`..`MAP_5` | Map N            | Specified esports map                                      | `FG`    | Esports map winner, map total rounds, map handicap.                |
| `ET`             | Extra Time       | Full soccer extra time (two 15-minute periods)             | `FG`    | Tournament knockout soccer (post-90 minutes).                      |
| `PEN`            | Penalty Shootout | Penalty shootout outcome                                   | `FG`    | Post-extra-time tournament resolution.                             |

---

### 2.4 Markets (`MarketCategory` & Base Types)

| Code         | Human Label             | Description                                            | Parent  | Notes                                                                |
| :----------- | :---------------------- | :----------------------------------------------------- | :------ | :------------------------------------------------------------------- |
| `MONEYLINE`  | Moneyline               | Straight win outcome (no point handicap)               | `None`  | Two-way in US sports (push on tie); three-way in soccer.             |
| `SPREAD`     | Point Spread / Handicap | Point or run/goal handicap applied to final score      | `None`  | Primary US betting market. Handicaps can be integers or half-points. |
| `TOTAL`      | Over / Under Total      | Combined score of both participants relative to a line | `None`  | Primary line across all sports (Points, Runs, Goals, Games).         |
| `TEAM_TOTAL` | Team Total              | Score of a single named team relative to a line        | `TOTAL` | Subdivided into `AWAY` and `HOME` team totals.                       |
| `PROP`       | Proposition Bet         | Auxiliary event, player statistic, or game occurrence  | `None`  | Subdivided into `PLAYER_PROP` and `GAME_PROP`.                       |
| `FUTURES`    | Futures / Outright      | Long-term tournament winner or season total            | `None`  | Settles across weeks/months (e.g., "Super Bowl Champion").           |
| `SPECIAL`    | Desk Special / Exotic   | Custom novelty, cross-sport, or odds boost market      | `None`  | Non-standard settlement rules defined in market payload.             |

---

### 2.5 Selections (`SelectionSide`)

| Code     | Human Label       | Description                                           | Parent | Notes                                                           |
| :------- | :---------------- | :---------------------------------------------------- | :----- | :-------------------------------------------------------------- |
| `AWAY`   | Away / Visitor    | Visitor team or competitor 1 in rotation order        | `None` | Bound to odd rotation numbers in standard Las Vegas numbering.  |
| `HOME`   | Home              | Host team or competitor 2 in rotation order           | `None` | Bound to even rotation numbers in standard Las Vegas numbering. |
| `DRAW`   | Draw / Tie        | Tied contest after specified period without tiebreak  | `None` | Essential in 3-way soccer, boxing, and regular-season hockey.   |
| `OVER`   | Over              | Aggregate score strictly greater than the stated line | `None` | Paired with `UNDER` in all total markets.                       |
| `UNDER`  | Under             | Aggregate score strictly less than the stated line    | `None` | Paired with `OVER` in all total markets.                        |
| `YES`    | Yes               | Occurrence of the specified proposition event         | `None` | Paired with `NO` (e.g. "Will there be a Safety?").              |
| `NO`     | No                | Non-occurrence of the specified proposition event     | `None` | Paired with `YES`.                                              |
| `PLAYER` | Named Participant | Named player outcome in multi-runner prop             | `None` | Used in first/anytime touchdown or race markets.                |

---

### 2.6 Bet Types (`BetType`)

| Code          | Human Label              | Description                                             | Parent   | Notes                                                               |
| :------------ | :----------------------- | :------------------------------------------------------ | :------- | :------------------------------------------------------------------ |
| `STRAIGHT`    | Straight Wager           | Single wager on a single market selection               | `None`   | Simplest unit of risk. Covers 80%+ of desk tickets.                 |
| `PARLAY`      | Parlay / Accumulator     | Multi-leg wager requiring all selections to win         | `None`   | Odds multiply; any loss results in total ticket loss.               |
| `TEASER`      | Teaser                   | Multi-leg football or basketball parlay with line shift | `PARLAY` | Bettor receives 6, 6.5, or 7 points in exchange for reduced payout. |
| `ROUND_ROBIN` | Round Robin              | Systematic combination of all smaller sub-parlays       | `PARLAY` | E.g., 3-team round robin produces three 2-team parlays.             |
| `IF_BET`      | If-Bet                   | Sequential conditional wager (Action or Double Action)  | `None`   | Next leg is only activated if the preceding leg wins (or pushes).   |
| `REVERSE`     | Reverse Bet              | Two paired if-bets covering both execution sequences    | `IF_BET` | If A then B, combined with If B then A. Double the stake.           |
| `PLEASER`     | Pleaser / Reverse Teaser | Multi-leg wager shifting lines against the bettor       | `PARLAY` | Points subtracted from spreads in exchange for inflated odds.       |

---

### 2.7 Timings (`TimingStatus`)

| Code           | Human Label             | Description                                            | Parent    | Notes                                                         |
| :------------- | :---------------------- | :----------------------------------------------------- | :-------- | :------------------------------------------------------------ |
| `pregame`      | Pregame (Standard)      | Standard pre-match wagering window                     | `None`    | More than 60 seconds before official scheduled start time.    |
| `pregame-late` | Late Pregame Window     | Final countdown window prior to scheduled kickoff/tip  | `pregame` | Window within 60 seconds of start. High sharp steam velocity. |
| `live`         | Live In-Play            | Contest has begun; active in-game wagering             | `None`    | Real-time pricing with latency buffering and lock-outs.       |
| `halftime`     | Intermission / Halftime | Intermission between periods or halves                 | `live`    | Clock stopped; heavy derivative betting (2nd half markets).   |
| `post-event`   | Post-Event / Settling   | Event has concluded; waiting official settlement grade | `None`    | Market locked for pending ticket grading and payout release.  |

---

## Section 3 — Period Hierarchy

### 3.1 The Multi-Sport Problem

Periods are fundamentally heterogeneous across sporting domains:

- **Football:** 4 Quarters, 2 Halves, Overtime. (Quarter 1 + Quarter 2 = 1st Half; Overtime applies to Full Game, but by standard convention does not apply to 2nd Half unless explicitly booked).
- **Baseball:** 9 Innings, with popular derivative stops at First 3 Innings (`F3`), First 5 Innings (`F5`), and First 7 Innings (`F7`). Extra innings (`EXTR`) can extend indefinitely.
- **Hockey:** 3 Periods of 20 minutes, followed by sudden-death Overtime (`OT`) and Shootout (`SO`).
- **Soccer:** Two 45-minute halves plus stoppage time (`1H`, `2H`), with knockout fixtures introducing Extra Time (`ET`) and Penalty Shootouts (`PEN`).
- **Tennis:** Best of 3 or Best of 5 Sets (`SET_1`..`SET_5`), subdivided into Games and Tiebreaks (`TB`).
- **Fighting:** 3 or 5 Rounds (`R1`..`R5`) of 5 minutes each.
- **Esports:** Best of 1, 3, or 5 Maps (`MAP_1`..`MAP_5`), subdivided into rounds.

### 3.2 Evaluation of Structural Models

```
Option A: Pure Flat Enumeration
[ "FG", "1H", "2H", "Q1", "Q2", "Q3", "Q4", "F5", "P1", "P2", "P3", "SET_1", "R1", "MAP_1" ]
  Pros: Simplest database column; single VARCHAR/ENUM.
  Cons: Impossible to model roll-ups or parent dependencies. A system cannot infer that an
        event entering Halftime should freeze Q1 and Q2, leave 1H settled, and open 2H.

Option B: Arbitrary Hierarchical Tree (Recursive Parent Pointer)
{ id: "Q1", parent: "1H" } -> { id: "1H", parent: "FG" } -> { id: "FG", parent: null }
  Pros: Mathematically pure; models unlimited nesting depths.
  Cons: Requires recursive SQL CTE queries, deep JSON traversals on 10 Hz WebSocket ticks,
        and invites fragile per-sport edge cases.

Option C (Chosen): Two-Tier Composite Hierarchy with Per-Sport Registry
Every period has a canonical Root Scope ('FG' or 'MATCH'), an optional Segment Tier ('1H', '2H', 'F5'),
and a Unit Tier ('Q1'..'Q4', 'P1'..'P3', 'INN_1'..'INN_9', 'SET_1'..'SET_5', 'R1'..'R5').
```

### 3.3 The Proposed Canonical Structure

BookDeskOps adopts **Option C: A Two-Tier Composite Hierarchy with a Per-Sport Registry**.

Under this model:

1. **Canonical Period Code:** Every period code is a short, standardized token (`FG`, `1H`, `2H`, `Q1`, `F5`, `P1`, `SET_1`, `R1`).
2. **Registry-Defined Relationships:** The relationships are strictly declared in a static configuration table (`SPORT_PERIOD_REGISTRY`), defining:
   - `code`: The unique period token within the sport.
   - `parentCode`: The immediate parent period that encompasses it (or `null` for `FG`).
   - `childCodes`: Array of immediate child subdivisions.
   - `sequence`: Integer sequence order for chronological progression.
   - `includesOvertime`: Boolean indicating if overtime stats roll into this period.

#### Canonical Hierarchy Trees by Sport

```
FOOTBALL:
   FG (Full Game) [Overtime Included: Yes]
   ├── 1H (First Half) [OT: No]
   │   ├── Q1 (1st Quarter)
   │   └── Q2 (2nd Quarter)
   ├── 2H (Second Half) [OT: No - Regulation Only by default]
   │   ├── Q3 (3rd Quarter)
   │   └── Q4 (4th Quarter)
   └── OT (Overtime Session)

BASEBALL:
   FG (Full Game) [Extra Innings Included: Yes]
   ├── F5 (First 5 Innings) [Extra: No]
   │   ├── F3 (First 3 Innings)
   │   ├── INN_1, INN_2, INN_3
   │   └── INN_4, INN_5
   ├── F7 (First 7 Innings)
   ├── INN_6, INN_7, INN_8, INN_9
   └── EXTR (Extra Innings)

HOCKEY:
   FG (Full Game / 60 Min Regulation + OT/SO)
   ├── P1 (1st Period - 20 min)
   ├── P2 (2nd Period - 20 min)
   ├── P3 (3rd Period - 20 min)
   ├── OT (Overtime 3v3)
   └── SO (Shootout)

SOCCER:
   FG (Regular 90 Mins + Stoppage)
   ├── 1H (First 45 Mins + Stoppage)
   ├── 2H (Second 45 Mins + Stoppage)
   └── ET (Extra Time - 30 Mins) [Knockout ties only]
       ├── ET1 (First 15 Mins)
       ├── ET2 (Second 15 Mins)
       └── PEN (Penalty Shootout)

TENNIS:
   FG (Full Match)
   ├── SET_1 [TB: Optional]
   ├── SET_2 [TB: Optional]
   ├── SET_3 [TB: Optional]
   ├── SET_4 [TB: Optional]
   └── SET_5 [TB: Optional]

FIGHTING:
   FG (Full Fight / Scheduled Duration)
   ├── R1 (Round 1)
   ├── R2 (Round 2)
   ├── R3 (Round 3)
   ├── R4 (Round 4)
   └── R5 (Round 5)
```

### 3.4 Justification

1. **Zero Special-Casing in Query Engines:** Whether an analyst queries `WHERE period = '1H'` for football or `WHERE period = 'F5'` for baseball, the query syntax and indexing remain identical.
2. **Instant Roll-Up & Settlement:** When a game enters Halftime, the system instantly resolves all markets whose `period IN (SELECT code FROM periods WHERE parentCode = '1H')` without needing bespoke game-clock logic in application code.
3. **Optimized for 10 Hz Live Ticker:** Flat token lookups allow instantaneous serialization into Redis pub/sub payloads without recursive JSON graph traversal.

---

## Section 4 — Market Taxonomy

Betting markets are defined across three orthogonal sub-axes:

1. **Category:** The structural payoff rule (`MONEYLINE`, `SPREAD`, `TOTAL`, `PROP`, `FUTURES`, `SPECIAL`).
2. **Period:** The temporal duration from Section 3 (`FG`, `1H`, `2H`, `F5`, `Q1`, `P1`, etc.).
3. **Player-ness:** A boolean flag indicating whether the proposition evaluates a specific athlete (`true`) or team/game aggregate statistics (`false`).

### 4.1 Canonical Market Code Format

Every market in BookDeskOps possesses a deterministic Canonical Market Code adhering to the BNF grammar:

```
<CanonicalMarketCode> ::= <Period> "_" <MarketCore>
<MarketCore>          ::= <TeamOrGameMarket> | <PlayerMarket>

<TeamOrGameMarket>    ::= <Category> [ "_" <SubCategory> ]
<PlayerMarket>        ::= "PLAYER_" <StatType> "_" <PropType>

<Category>            ::= "ML" | "3W_ML" | "SPREAD" | "TOTAL" | "TEAM_TOTAL" | "BTTS" | "CORRECT_SCORE"
<SubCategory>         ::= "AWAY" | "HOME" | "ALT"
<StatType>            ::= "POINTS" | "REBOUNDS" | "ASSISTS" | "PASS_YDS" | "RUSH_YDS" | "REC_YDS" | 
                          "STRIKEOUTS" | "HITS" | "BASES" | "GOALS" | "SAVES" | "TDS"
<PropType>            ::= "OU" | "YESNO" | "ANYTIME" | "FIRST"
```

For individual instances of markets bound to a specific match, the database unique key is:

```
MKT-{EVENT_ID}-{CANONICAL_MARKET_CODE}
```

Example: `MKT-EVT-NFL-101_102-FG_SPREAD`

---

### 4.2 Twenty Canonical Market Code Examples

| #   | Market Description                  | Period  | Category        | Player-ness | Canonical Market Code       | Example Line / Selection                  |
| :-- | :---------------------------------- | :------ | :-------------- | :---------- | :-------------------------- | :---------------------------------------- |
| 1   | Full-Game Moneyline (Two-Way)       | `FG`    | Moneyline       | `false`     | `FG_ML`                     | `KC -145 / SF +125`                       |
| 2   | Full-Game Moneyline (Three-Way)     | `FG`    | Moneyline (3W)  | `false`     | `FG_3W_ML`                  | `Arsenal +110 / Draw +240 / Chelsea +260` |
| 3   | First-Half Point Spread             | `1H`    | Spread          | `false`     | `1H_SPREAD`                 | `KC -1.5 (-110) / SF +1.5 (-110)`         |
| 4   | Second-Half Total Points            | `2H`    | Total           | `false`     | `2H_TOTAL`                  | `o24.5 (-115) / u24.5 (-105)`             |
| 5   | First-Five-Innings Total Runs       | `F5`    | Total           | `false`     | `F5_TOTAL`                  | `o4.5 (-110) / u4.5 (-110)`               |
| 6   | Player Points Prop (Full Game)      | `FG`    | Prop            | `true`      | `FG_PLAYER_POINTS_OU`       | `L. James Over 26.5 / Under 26.5`         |
| 7   | Player Pitcher Strikeouts (First 5) | `F5`    | Prop            | `true`      | `F5_PLAYER_STRIKEOUTS_OU`   | `G. Cole Over 5.5 / Under 5.5`            |
| 8   | Alternate Point Spread (Ladder)     | `FG`    | Spread          | `false`     | `FG_SPREAD_ALT`             | `KC -6.5 (+195) / SF +6.5 (-230)`         |
| 9   | Live In-Play Point Spread           | `FG`    | Spread          | `false`     | `LIVE_FG_SPREAD`            | `KC +2.5 (-115) / SF -2.5 (-105)`         |
| 10  | First Quarter Moneyline             | `Q1`    | Moneyline       | `false`     | `Q1_ML`                     | `BOS -135 / DEN +115`                     |
| 11  | First Half Moneyline                | `1H`    | Moneyline       | `false`     | `1H_ML`                     | `DET -125 / MIN +105`                     |
| 12  | First Inning Run Line / Spread      | `INN_1` | Spread          | `false`     | `INN_1_SPREAD`              | `NYY -0.5 (+175) / LAD +0.5 (-210)`       |
| 13  | First Period Total Goals (Hockey)   | `P1`    | Total           | `false`     | `P1_TOTAL`                  | `o1.5 (+105) / u1.5 (-125)`               |
| 14  | Player Passing Yards (Full Game)    | `FG`    | Prop            | `true`      | `FG_PLAYER_PASS_YDS_OU`     | `P. Mahomes Over 274.5 / Under 274.5`     |
| 15  | Player Anytime Touchdown Scorer     | `FG`    | Prop            | `true`      | `FG_PLAYER_TDS_ANYTIME`     | `T. Kelce Yes (-110) / No (-120)`         |
| 16  | Player Rebounds + Assists           | `FG`    | Prop            | `true`      | `FG_PLAYER_REB_AST_OU`      | `N. Jokic Over 21.5 / Under 21.5`         |
| 17  | Both Teams To Score (Soccer)        | `FG`    | Prop/Derivative | `false`     | `FG_BTTS`                   | `Yes (-130) / No (+100)`                  |
| 18  | Away Team Total Points              | `FG`    | Team Total      | `false`     | `FG_TEAM_TOTAL_AWAY`        | `KC Team Total Over 24.5 / Under 24.5`    |
| 19  | Set 1 Winner (Tennis)               | `SET_1` | Moneyline       | `false`     | `SET_1_ML`                  | `C. Alcaraz -150 / J. Sinner +125`        |
| 20  | Round 1 Method of Victory (UFC)     | `R1`    | Prop            | `false`     | `R1_PROP_METHOD_OF_VICTORY` | `KO/TKO (+250) / Sub (+400) / Other`      |
| 21  | Map 1 Winner (Esports)              | `MAP_1` | Moneyline       | `false`     | `MAP_1_ML`                  | `Natus Vincere -140 / FaZe Clan +110`     |
| 22  | Alternate Total Runs (Baseball)     | `FG`    | Total           | `false`     | `FG_TOTAL_ALT`              | `o7.5 (-170) / u7.5 (+145)`               |

---

### 4.3 Parent-Child Market Relationships & Derivation

A **Parent Market** is an aggregate market whose outcome depends on the complete regulation contest (typically `FG_ML`, `FG_SPREAD`, `FG_TOTAL`). A **Child Market** is a derivative market bounded by a sub-period or sub-condition (e.g., `1H_SPREAD`, `Q1_TOTAL`, `FG_TEAM_TOTAL_HOME`).

#### Mathematical & Risk Coupling

1. **Consensus Synthetic Pricing:** When bookmakers quote `1H_SPREAD` and `2H_SPREAD`, quantitative risk desks apply synthetic copula models to cross-verify that the sum of the half distributions converges to the `FG_SPREAD`.
2. **Steam Propagation:** A sharp syndicate bet hitting `1H_SPREAD` triggers an automated warning on `FG_SPREAD` via the Desk Rule Engine (`DeskRulesConfig.confirmWindowSec`).
3. **Correlation Constraints:** Selections from parent and child markets of the same event cannot be combined in standard parlays without correlation pricing engines (Same Game Parlay models).

---

### 4.4 Modeling Alternate Lines: Distinct Markets vs. Same Market with Varying Lines

A critical architectural fork exists in modeling alternate spreads and totals:

```
Alternative A: Separate Market Record per Alternate Line
  Market 1: MKT-101-FG_SPREAD_2.5  (Line: 2.5, Odds: -110)
  Market 2: MKT-101-FG_SPREAD_3.0  (Line: 3.0, Odds: -135)
  Market 3: MKT-101-FG_SPREAD_3.5  (Line: 3.5, Odds: -165)

Alternative B (Chosen): Single Canonical Market with Quote Matrix / Ladder of Lines
  Market: MKT-101-FG_SPREAD
  Selections:
    - SEL-101-AWAY (Side: AWAY, CurrentConsensusLine: +2.5)
    - SEL-101-HOME (Side: HOME, CurrentConsensusLine: -2.5)
  Quote Matrix / Available Lines:
    - Line +2.0 (Pinnacle: -101, Circa: -105)
    - Line +2.5 [MAIN] (Pinnacle: -118, Circa: -115, Book: +102)
    - Line +3.0 (Pinnacle: -142, Circa: -135)
```

#### Architecture Standard: Option B (Single Canonical Market with Main Line Pointer)

- **The Rule:** An event has exactly **one** canonical `FG_SPREAD` market. The market entity maintains a pointer to the **Main Consensus Line** (`currentLinePoint = 2.5`), while secondary/alternate price points are represented as quotes on the line ladder.
- **Exceptions:** If a book quotes an extreme alternate line that is structurally frozen or separated into a distinct futures/teaser tier (e.g., a "Moneymaker Alternate Spread +14.5" in football), it is categorized under `FG_SPREAD_ALT`.
- **Rationale:** Modeling every quarter-point line as a separate market entity causes database table bloat (40+ market records per game), explodes WebSocket state updates by 15x, and breaks screen grids designed to show one primary row per game.

---

## Section 5 — The Mapping Problem

In sports betting desk surveillance, different books, feeds, and aggregators broadcast vastly conflicting identifiers for identical physical events, teams, and markets:

```
                    FEED INGESTION DISCREPANCIES
                    
      PINNACLE FEED                 CIRCA VEGAS               RETAIL FEED (DK)
  "Kansas City Chiefs"          "KC CHIEFS"               "Kansas City"
  Rot: 101                      Rot: 101                  Rot: 91402 (Proprietary)
  Market: "Handicap -2.5"       Market: "Spread -2.5"     Market: "Point Spread -2.5"
           \                          |                          /
            \                         |                         /
             +------------------------+------------------------+
                                      |
                                      v
                        CANONICAL RESOLUTION ENGINE
                        Event:   EVT-NFL-101_102
                        Away:    KC (Kansas City Chiefs)
                        Home:    SF (San Francisco 49ers)
                        Market:  FG_SPREAD
                        Line:    2.5
```

---

### 5.1 Market Name Aliases per Book

Feed providers use idiosyncratic market terminology. BookDeskOps maintains a deterministic alias resolution table:

| Feed Provider / Book | Ingested Market Name        | Canonical Market Code   | Normalization Transform                                               |
| :------------------- | :-------------------------- | :---------------------- | :-------------------------------------------------------------------- |
| `PINNACLE`           | `"Handicap"`                | `FG_SPREAD`             | Inspect period flag; if period is 0/FG $\rightarrow$ `FG_SPREAD`      |
| `PINNACLE`           | `"1st Half Handicap"`       | `1H_SPREAD`             | Period prefix detected $\rightarrow$ `1H_SPREAD`                      |
| `PINNACLE`           | `"Money Line - Match"`      | `FG_ML`                 | Strip match suffix $\rightarrow$ `FG_ML`                              |
| `CIRCA`              | `"Point Spread"`            | `FG_SPREAD`             | Standard spread                                                       |
| `CIRCA`              | `"Game Total"`              | `FG_TOTAL`              | Standard total                                                        |
| `BETFAIR`            | `"MATCH_ODDS"`              | `FG_ML` (or `FG_3W_ML`) | If soccer $\rightarrow$ `FG_3W_ML`; if US sport $\rightarrow$ `FG_ML` |
| `BETFAIR`            | `"ASIAN_HANDICAP"`          | `FG_SPREAD`             | Convert Asian 2-way handicap to standard spread                       |
| `DRAFTKINGS`         | `"Spread Betting"`          | `FG_SPREAD`             | Strip betting suffix $\rightarrow$ `FG_SPREAD`                        |
| `DRAFTKINGS`         | `"Over/Under Total Points"` | `FG_TOTAL`              | Map to total                                                          |
| `GENIUS_SPORTS`      | `"FT:1X2"`                  | `FG_3W_ML`              | 3-Way full time moneyline                                             |

---

### 5.2 Rotation Numbers per Book

- **The Vegas Consensus Standard:** In major North American sports, official rotation numbers (e.g., `101` for away, `102` for home) are assigned by consensus Vegas odds sheets. Sharp books (`PINNACLE`, `CIRCA`, `CRIS`) strictly adhere to consensus rotations for standard markets (`FG_SPREAD`, `FG_ML`, `FG_TOTAL`).
- **The Retail & Derivative Breakdown:**
  - First-half markets often receive an offset rotation (e.g., adding `1000` $\rightarrow$ `1101/1102`).
  - Retail books (DraftKings, FanDuel) frequently emit proprietary 5-to-7 digit rotation numbers (e.g., `910442`) or omit rotation numbers entirely, relying solely on proprietary event IDs.
- **Storage Standard:**
  - **Event Level:** Stored as `primaryRot` (the canonical Vegas consensus integer, e.g. `101`).
  - **Quote / Tick Level:** Ingested raw rotation is stored as `rot: string` or `rotNumber: number` on `OddsTickRecord` and `CanonicalQuote`.
  - **Mapping Strategy:** If a feed sends a tick with a known consensus rotation (`rot = 101`), the event is immediately resolved. If a retail book sends a proprietary rotation or UUID, resolution falls back to the `(sport, league, eventDate, teamFuzzyHash)` index.

---

### 5.3 Team Name Variants & Fuzzy Canonical Matching

Team names diverge widely across global feeds:

| Canonical Code | Canonical Full Name | Pinnacle              | Circa        | Betfair            | DraftKings            | Upstream XML Feed     |
| :------------- | :------------------ | :-------------------- | :----------- | :----------------- | :-------------------- | :-------------------- |
| `KC`           | Kansas City Chiefs  | `Kansas City Chiefs`  | `KC CHIEFS`  | `Kansas City`      | `KC Chiefs`           | `Kansas City Chiefs`  |
| `SF`           | San Francisco 49ers | `San Francisco 49ers` | `SF 49ERS`   | `San Francisco`    | `SF 49ers`            | `San Francisco 49ers` |
| `NYY`          | New York Yankees    | `NY Yankees`          | `NY YANKEES` | `New York Yankees` | `NY Yankees`          | `NY Yankees`          |
| `LAD`          | Los Angeles Dodgers | `LA Dodgers`          | `LA DODGERS` | `LA Dodgers`       | `Los Angeles Dodgers` | `LA Dodgers`          |
| `BOS`          | Boston Celtics      | `Boston Celtics`      | `BOSTON`     | `Boston`           | `BOS Celtics`         | `Boston Celtics`      |
| `DEN`          | Denver Nuggets      | `Denver Nuggets`      | `DENVER`     | `Denver`           | `DEN Nuggets`         | `Denver Nuggets`      |

#### Canonical Normalization Pipeline

1. **Pass 1: Direct Abbreviation Match.** Check against the 2–4 letter standard code table (`KC`, `SF`, `BOS`).
2. **Pass 2: Alias Exact Match.** Check against the pre-compiled `TEAM_ALIAS_MAP` in `data/config/sources.jsonc`.
3. **Pass 3: Cleaned Token Match.** Strip geographic prefixes ("City", "State"), punctuation, and lowercase whitespace (e.g., `n.y. yankees` $\rightarrow$ `ny yankees` $\rightarrow$ `NYY`).
4. **Pass 4: Fallback to Rotation Check.** If team name matching is inconclusive, verify if `rotHome` and `rotAway` correspond to an existing seeded game in that league on the current UTC date.

---

### 5.4 Unresolvable Names & The Quarantine Dead-Letter Workflow

When an upstream feed emits a name or market that fails all matching rules:

1. **No Silent Drops:** The data ingestion worker must **never** drop or ignore an unrecognized tick. Silent drops blind the desk to rogue exposure and synthetic steam.
2. **Quarantine Ingestion:** The record is assigned a synthetic ID and routed to `data/telemetry/quarantine-{YYYY-MM-DD}.jsonl`.
3. **Desk Alert Trigger:** A `Severity: Warning` alert is pushed to the Desk Operator screen (`ScreenId: 'alerts'`) with label:  
   `"UNRESOLVED_FEED_ENTITY: Book [DRAFTKINGS] emitted unrecognized market '1st Inn 3-Way Result' on Rot 908"`.
4. **Auto-Hold Rule:** If an incoming wager slip references an unresolved or quarantined market, `DeskRulesConfig.autoHoldOrphanCents` triggers an immediate security hold (`SlipStatus: 'Security Hold'`).

---

### 5.5 Maintenance & Review Governance

- **Ownership:** Owned jointly by the **Senior Risk Analyst** (operational accuracy) and the **Data Platform Lead** (pipeline schema updates).
- **Storage Location:** Authored in JSON5/JSONC under R2 config paths (`data/config/sources.jsonc` and `data/config/desk-rules.json5`).
- **Review Cadence:**
  - Daily review of the quarantine log at 04:00 UTC during the nightly catalog rebuild cron (`registerNightlyRebuildCron`).
  - Automated alias promotion: When a quarantined alias is manually resolved by an operator on the desk, the system registers the alias into the SQLite mirror and stages an update to `sources.jsonc`.

---

## Section 6 — Standard Formats

Every system entity, field, and identifier in BookDeskOps must conform to the following explicit format specifications:

```
+---------------------+------------------------------------------------+--------------------------------------+
| Entity / Field      | Format Specification                           | Real-World Examples                  |
+---------------------+------------------------------------------------+--------------------------------------+
| Book Code           | UPPERCASE ASCII, no spaces, 2-12 chars         | PINNACLE, CIRCA, 4CASTERS, F402, DK  |
| Book Short Tile     | UPPERCASE ASCII, 2-4 chars                     | PIN, CIR, 4C, F4, DK, FD, MGM, CZR  |
| League Code         | UPPERCASE ASCII, dash-delimited                | NFL, NCAAF, NBA, MLB, NHL, EPL, UCL  |
| Team Abbreviation   | UPPERCASE ASCII, 2-4 chars                     | KC, SF, BOS, DEN, NYY, LAD, VGK      |
| Rotation Number     | Positive integer (1 to 999999)                 | 101, 102, 501, 502, 907, 908         |
| Event ID            | EVT-{LEAGUE}-{ROT_AWAY}_{ROT_HOME}             | EVT-NFL-101_102, EVT-MLB-907_908     |
| Market ID           | MKT-{EVENT_ID}-{CANONICAL_MARKET_CODE}         | MKT-EVT-NFL-101_102-FG_SPREAD        |
| Selection ID        | SEL-{EVENT_ID}-{ROT}-{SIDE}                    | SEL-101-101-AWAY, SEL-101-102-HOME   |
| Bet Slip ID         | SLIP-{UUIDv7}                                  | SLIP-0199c800-0001-7000-8000-00000001|
| Wager ID            | WGR-{INTEGER_ID}                               | WGR-764505774, WGR-764505748         |
| Account ID          | ACC-{HANDLE_OR_NUMBER}                         | ACC-VANGUARD04, ACC-8821             |
| Trader / Operator ID| OP-{TWO_DIGIT_SEQ}                             | OP-01, OP-02, OP-05                  |
| Downline Agent ID   | AGT-{HANDLE}                                   | AGT-BILLY666, AGT-VEGAS_MAIN         |
| Timestamp           | ISO 8601 UTC with milliseconds                 | 2026-10-13T23:18:04.120Z             |
| Currency            | Integer cents (1 USD = 100 cents)              | 1850000 ($18,500.00), 25000 ($250.00)|
| Odds (Storage)      | Canonical Decimal Odds (number >= 1.01)        | 1.9091 (-110), 2.0200 (+102)         |
| Odds (Display)      | American integer or Decimal string             | -110, +102, 1.91, 2.02               |
| Percentages (Math)  | Basis Points (integer bps, 100 bps = 1.00%)    | 225 bps (2.25%), 482 bps (4.82%)     |
| Percentages (UI)    | Float 0.00 to 100.00%                          | 2.25%, 78.4%, 94.0%                  |
+---------------------+------------------------------------------------+--------------------------------------+
```

### Detailed Rules on Currency & Math

1. **Integer Cents Standard:** All monetary balances, stakes, liabilities, exposures, and volumetric measures are stored strictly as **integer cents** (`Cents = number`). Floating-point dollars (`18500.50`) are strictly banned from storage and database columns to prevent IEEE-754 precision drift across risk aggregation ledgers.
2. **Canonical Decimal Odds:** Odds are stored and calculated internally as **decimal odds** (`DecimalOdds = number`, $\ge 1.01$). American odds (`-110`, `+102`) are treated purely as presentation projections rendered at the UI perimeter.
3. **Internal Risk in Basis Points:** Edge limits, syndicate cuts, and fee rates are calculated in integer basis points (`1 bps = 0.01%`). For example, the `sharpCutEdgePct: 2.25` rule in `data/config/desk-rules.json5` translates internally to `225 bps`.

---

## Section 7 — Open Questions & Codebase Conflict Reconciliations

This section documents every structural ambiguity and active code conflict discovered during the codebase audit, provides the explicit architectural recommendation, and states the one-sentence rationale.

---

### 7.1 The Eight Architecture Decisions

#### 1. Are periods flat or hierarchical?

- **Recommendation:** **Hierarchical Two-Tier Tree with Per-Sport Schema Registry** (Section 3).
- **Rationale:** A two-tier hierarchy enables automated multi-period risk aggregation (e.g. Q1+Q2 rolling into 1H) and clean halftime settlement without introducing recursive database queries on the 10 Hz live tick path.

#### 2. Are alternate lines distinct markets or same market with varying lines?

- **Recommendation:** **Same canonical market with a dynamic quote ladder and a pointer to the main consensus line** (Section 4.4).
- **Rationale:** Modeling each alternate half-point as a distinct market multiplies database rows by 20x, destroys WebSocket cache efficiency, and fragments surveillance board views.

#### 3. Is draw a selection type or a value within moneyline?

- **Recommendation:** **A discrete selection type (`DRAW`) within a 3-way moneyline market category (`FG_3W_ML`).**
- **Rationale:** Treating `DRAW` as a standard selection side preserves uniform binary/ternary outcome structures across both US 2-way sports (push on tie) and international 3-way sports (loss on tie unless draw was backed).

#### 4. What is the exact boundary between pregame and pregame-late?

- **Recommendation:** **Exactly $T - 60\text{ seconds}$ prior to official scheduled start time, aligning directly with `lateWindowSec: 60` in `data/config/desk-rules.json5`.**
- **Rationale:** Aligning `pregame-late` directly with the active desk rule window ensures surveillance screens, steam velocity alerts, and security locks trigger deterministically against the identical threshold.

#### 5. How are teasers and round robins modeled — as bet types or as slip-level structures?

- **Recommendation:** **Modeled as slip-level combinatorial structures (`SlipStructure`) that wrap an array of canonical `WagerLeg` entities.**
- **Rationale:** Teasers and round robins do not alter the underlying event markets; they are multi-leg execution instructions governing handicap adjustments and parlay sub-combinations at the ticketing layer.

#### 6. Does the desk show derivative periods inline with full-game markets or grouped separately?

- **Recommendation:** **Inline by default with toggleable period tabs on Screen 4C and dedicated sub-views in navigation routes (e.g., `football/1H-NFL`).**
- **Rationale:** Operators managing live game risk need derivative half-lines visible immediately alongside full-game quotes during play, while specialized derivative traders require isolated sub-league views.

#### 7. Does the feed provide per-book rotations, or do we maintain the mapping?

- **Recommendation:** **We maintain the canonical mapping in the catalog engine, using Vegas consensus rotations as the anchor and mapping proprietary book feed IDs to that anchor.**
- **Rationale:** Retail books frequently change or omit rotation numbers in digital and prop feeds, making an internal canonical rotation registry essential for cross-book price comparison.

#### 8. Who owns the alias map — hand-authored, derived, or hybrid?

- **Recommendation:** **Hybrid: Config-authored in JSONC (`data/config/sources.jsonc`) with automated heuristic suggestions captured into quarantine logs and confirmed by desk traders.**
- **Rationale:** Fully automated aliasing risks mis-mapping live high-liability lines, while purely manual authoring cannot keep pace with dozens of weekly retail prop feed additions.

---

### 7.2 Explicit Codebase Conflict Flags

During the audit, the following concrete conflicts were identified across existing codebase files:

| #   | Conflict Item                      | Codebase Location A                                                                                                    | Codebase Location B                                                                                                         | Standard Resolution Adopted                                                                                                                                  |
| :-- | :--------------------------------- | :--------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Sport Enumeration Casing**       | `src/types/desk.ts`: `SportCategory = 'NFL' \| 'NBA' \| 'Soccer' \| 'MLB' \| 'Tennis' \| 'NHL'` (Mixes league & sport) | `src/types/catalog.ts`: `'football' \| 'basketball' \| 'baseball' \| 'hockey' \| 'soccer' \| 'mma' \| 'tennis'` (lowercase) | Adopt pure uppercase `SportCode` (`FOOTBALL`, `BASKETBALL`, `BASEBALL`, etc.) in `src/types/dataDictionary.ts`.                                              |
| 2   | **Monetary Field Units**           | `src/types/desk.ts`: `stakeUsd: number` (Decimal dollars)                                                              | `lib/data-layer.ts` & `limits.toml`: `centsVolume`, `maxSingleSlipCents`, `maxGameExposureCents` (Integer cents)            | Adopt strict integer `Cents = number` everywhere in memory and database. Decimal dollars allowed only for formatted string display.                          |
| 3   | **Odds Pricing Units**             | `src/types/desk.ts`: `bookDecimalOdds: number` (Decimal odds, e.g. 2.02)                                               | `src/data/opsWallData.ts`: `openOddsA: -110`, `currentOddsA: -115` (American odds)                                          | Internal calculations and canonical storage use `DecimalOdds = number` ($\ge 1.01$). American odds rendered at UI boundary.                                  |
| 4   | **Market Categorization Naming**   | `src/types/desk.ts`: `'Spread' \| 'Total' \| 'Moneyline' \| 'Player Prop' \| 'In-Play Spread'`                         | `src/data/opsWallData.ts`: `'SPREAD' \| 'TOTAL' \| 'ML'`                                                                    | Standardize on Canonical Market Codes from Section 4 (`FG_SPREAD`, `FG_TOTAL`, `FG_ML`, `FG_PLAYER_POINTS_OU`).                                              |
| 5   | **Book Identification Keys**       | `src/types/catalog.ts`: `BOOK_CODES = ['PINNACLE', 'CIRCA', '4CASTERS', ...]` (Uppercase)                              | `src/data/opsWallData.ts`: `id: 'pinnacle', 'circa', 'crisp', 'dk', 'fd', 'mgm', 'f402'` (Lowercase/slang)                  | Standardize on `CanonicalBookCode` (`PINNACLE`, `CIRCA`, `CRIS`, `DRAFTKINGS`, `F402`). Maintain `legacyId` in `CANONICAL_BOOKS` for backward compatibility. |
| 6   | **Derivative Leagues vs. Periods** | `src/types/catalog.ts`: `1H-NFL` and `2H-NFL` modeled as separate `League` objects with `parent: "NFL"`                | Standard sports modeling: League is `NFL`, Period is `1H`                                                                   | Reconcile: Keep `League` table with `parent` and `period` for UI navigation routing, but canonical event models use `league = 'NFL'` and `period = '1H'`.    |

---

## Section 8 — Worked Examples

To verify the standards in realistic operation, we take five real-world wagers directly from the seed records in `src/data/opsWallData.ts` (the operational seed tape referenced as `lib/opsWallData.ts`), resolve every classification axis, and show how cross-book feed ticks reconcile to the exact identical canonical entity.

---

### Example 1: NFL Spread Wager (Kansas City Chiefs +2.5)

#### 1. Raw Ingested Slip Data (from `INITIAL_F402_TAPE[0]` & `TRACKED_4C_LINES[0]`)

- **Raw Description:** `"NFL #101 KANSAS CITY CHIEFS +2.5 (+102)"`
- **Wager Number:** `764505774`
- **Submitted Timestamp:** `15:41:58` (UTC: `2026-10-13T19:41:58.000Z`)
- **Customer:** `VANGUARD04` (Agent: `BILLY666`, Segment: `SHARP`, Sharp Score: `0.92`)
- **Risk / To Win:** Risk `$18,500.00` to win `$18,870.00`
- **Odds:** `+102` (American) $\rightarrow$ `2.0200` (Decimal)
- **Pinnacle Market Quote at Arrival:** `-118` on KC +2.5 / `104` on SF -2.5

#### 2. Canonical Axis Resolution

```
Axis 1 (Sport):      FOOTBALL
Axis 2 (League):     NFL
Axis 3 (Period):     FG (Full Game)
Axis 4 (Market):     FG_SPREAD (Canonical ID: MKT-EVT-NFL-101_102-FG_SPREAD)
Axis 5 (Selection):  AWAY (Selection ID: SEL-EVT-NFL-101_102-101-AWAY, Line: +2.5)
Axis 6 (Bet Type):   STRAIGHT
Axis 7 (Timing):     live (Event status: 'LIVE Q3 08:42')
```

#### 3. Canonical Entity Representation

```json
{
  "wagerId": "WGR-764505774",
  "slipId": "SLIP-0199c800-0001-7000-8000-000000000101",
  "eventId": "EVT-NFL-101_102",
  "marketId": "MKT-EVT-NFL-101_102-FG_SPREAD",
  "selectionId": "SEL-EVT-NFL-101_102-101-AWAY",
  "sport": "FOOTBALL",
  "league": "NFL",
  "period": "FG",
  "marketCode": "FG_SPREAD",
  "selectionSide": "AWAY",
  "selectionLabel": "Kansas City Chiefs +2.5",
  "linePoint": 2.5,
  "canonicalDecimalOdds": 2.02,
  "stakeCents": 1850000,
  "toWinCents": 1887000,
  "betType": "STRAIGHT",
  "timingStatus": "live",
  "accountId": "ACC-VANGUARD04",
  "accountSegment": "SHARP",
  "bookCode": "F402",
  "rotationNumber": 101,
  "submittedAtIso": "2026-10-13T19:41:58.000Z",
  "consensusQuotes": {
    "PINNACLE": { "line": 2.5, "decimalOdds": 1.8475, "american": -118 },
    "CIRCA": { "line": 2.5, "decimalOdds": 1.8696, "american": -115 },
    "CRIS": { "line": 2.5, "decimalOdds": 1.8621, "american": -116 },
    "BETFAIR": { "line": 2.5, "decimalOdds": 1.8772, "american": -114 }
  },
  "flags": ["HIT", "CONFIRM", "SHAREDIP", "OFFMKT"]
}
```

#### 4. Cross-Book Resolution Walkthrough

When three competing books broadcast quotes on this exact market simultaneously:

1. **Pinnacle Feed Arrival:**  
   Payload: `{ "sport": "Football", "league": "NFL", "event": "KC Chiefs @ SF 49ers", "rot": "101", "market": "Handicap", "line": 2.5, "price": -118 }`
   - Resolution:
     - `sport` $\rightarrow$ `FOOTBALL`
     - `rot = 101` $\rightarrow$ Matches `EVT-NFL-101_102`
     - `market: "Handicap"` + period 0 $\rightarrow$ `FG_SPREAD`
     - `price: -118` $\rightarrow$ Decimal `1.8475`
2. **Circa Sports Feed Arrival:**  
   Payload: `{ "lg": "NFL", "away": "KANSAS CITY", "home": "SAN FRANCISCO", "rot": 101, "spread": "+2.5", "juice": -115 }`
   - Resolution:
     - `rot = 101` $\rightarrow$ Matches `EVT-NFL-101_102`
     - `spread` $\rightarrow$ `FG_SPREAD`
     - `price: -115` $\rightarrow$ Decimal `1.8696`
3. **DraftKings Retail Feed Arrival:**  
   Payload: `{ "competitionName": "NFL", "eventDescription": "Kansas City at San Francisco", "externalId": "dk_99812", "marketType": "Point Spread", "outcome": "Kansas City Chiefs +2.5", "oddsAmerican": -112 }`
   - Resolution:
     - No rotation number provided.
     - Parser extracts `competitionName: "NFL"` and matches `"Kansas City at San Francisco"` on today's schedule $\rightarrow$ Resolves to `EVT-NFL-101_102`.
     - `marketType: "Point Spread"` $\rightarrow$ `FG_SPREAD`.
     - `oddsAmerican: -112` $\rightarrow$ Decimal `1.8929`.

- **Conclusion:** All three distinct upstream formats normalize deterministically into `MKT-EVT-NFL-101_102-FG_SPREAD` on selection `AWAY`, allowing Screen 4C to calculate an instant cross-book edge delta against the house price of `+102` (`2.0200`).

---

### Example 2: NBA Game Total Wager (Boston Celtics vs. Denver Nuggets Under 224.5)

#### 1. Raw Ingested Slip Data (from `INITIAL_F402_TAPE[1]` & `TRACKED_4C_LINES[3]`)

- **Raw Description:** `"NBA #502 BOS/DEN UNDER 224.5 (-105)"`
- **Wager Number:** `764505748`
- **Submitted Timestamp:** `15:41:32` (UTC: `2026-10-13T19:41:32.000Z`)
- **Customer:** `LINDQVIST_Q` (Agent: `BILLY666`, Segment: `SHARP`, Sharp Score: `0.87`)
- **Risk / To Win:** Risk `$12,600.00` to win `$12,000.00`
- **Odds:** `-105` (American) $\rightarrow$ `1.9524` (Decimal)
- **Pinnacle Market Quote at Arrival:** `-116` on Under 224.5 / `+102` on Over 224.5

#### 2. Canonical Axis Resolution

- **Sport:** `BASKETBALL`
- **League:** `NBA`
- **Period:** `FG` (Full Game)
- **Market:** `FG_TOTAL` (Canonical ID: `MKT-EVT-NBA-501_502-FG_TOTAL`)
- **Selection:** `UNDER` (Selection ID: `SEL-EVT-NBA-501_502-TOTAL-UNDER`, Line: `224.5`)
- **Bet Type:** `STRAIGHT`
- **Timing:** `pregame` (Scheduled for `TODAY 20:30 CT`, > 60s to tip)

#### 3. Canonical Form Summary

```json
{
  "wagerId": "WGR-764505748",
  "eventId": "EVT-NBA-501_502",
  "marketId": "MKT-EVT-NBA-501_502-FG_TOTAL",
  "selectionId": "SEL-EVT-NBA-501_502-TOTAL-UNDER",
  "sport": "BASKETBALL",
  "league": "NBA",
  "period": "FG",
  "marketCode": "FG_TOTAL",
  "selectionSide": "UNDER",
  "linePoint": 224.5,
  "canonicalDecimalOdds": 1.9524,
  "stakeCents": 1260000,
  "toWinCents": 1200000,
  "betType": "STRAIGHT",
  "timingStatus": "pregame",
  "rotationNumber": 502,
  "consensusQuotes": {
    "PINNACLE": { "line": 224.5, "decimalOdds": 1.8621, "american": -116 },
    "CIRCA": { "line": 224.5, "decimalOdds": 1.8696, "american": -115 },
    "CRIS": { "line": 224.5, "decimalOdds": 1.8621, "american": -116 },
    "BETFAIR": { "line": 224.5, "decimalOdds": 1.8772, "american": -114 }
  },
  "flags": ["CONFIRM", "OFFMKT"]
}
```

---

### Example 3: MLB Moneyline Wager (New York Yankees at Los Angeles Dodgers)

#### 1. Raw Ingested Slip Data (from `INITIAL_F402_TAPE[2]` & `TRACKED_4C_LINES[2]`)

- **Raw Description:** `"MLB #907 NEW YORK YANKEES ML (+136)"`
- **Wager Number:** `764505688`
- **Submitted Timestamp:** `15:40:11`
- **Customer:** `APEX_PROP19` (Agent: `MARCO_EAST`, Segment: `WATCH`, Sharp Score: `0.79`)
- **Risk / To Win:** Risk `$15,000.00` to win `$20,400.00`
- **Odds:** `+136` (American) $\rightarrow$ `2.3600` (Decimal)
- **Pinnacle Market Quote at Arrival:** `-162` on Dodgers (Home) / `+148` on Yankees (Away)

#### 2. Canonical Axis Resolution

- **Sport:** `BASEBALL`
- **League:** `MLB`
- **Period:** `FG` (Full Game)
- **Market:** `FG_ML` (Canonical ID: `MKT-EVT-MLB-907_908-FG_ML`)
- **Selection:** `AWAY` (Selection ID: `SEL-EVT-MLB-907_908-907-AWAY`, Line: `0.0`)
- **Bet Type:** `STRAIGHT`
- **Timing:** `pregame-late` (Game start in 28 seconds; flagged as `LATE` Chase)

#### 3. Canonical Form Summary

```json
{
  "wagerId": "WGR-764505688",
  "eventId": "EVT-MLB-907_908",
  "marketId": "MKT-EVT-MLB-907_908-FG_ML",
  "selectionId": "SEL-EVT-MLB-907_908-907-AWAY",
  "sport": "BASEBALL",
  "league": "MLB",
  "period": "FG",
  "marketCode": "FG_ML",
  "selectionSide": "AWAY",
  "selectionLabel": "New York Yankees ML",
  "linePoint": 0.0,
  "canonicalDecimalOdds": 2.36,
  "stakeCents": 1500000,
  "toWinCents": 2040000,
  "betType": "STRAIGHT",
  "timingStatus": "pregame-late",
  "rotationNumber": 907,
  "consensusQuotes": {
    "PINNACLE": { "line": 0.0, "decimalOdds": 2.48, "american": 148 },
    "CIRCA": { "line": 0.0, "decimalOdds": 2.44, "american": 144 },
    "CRIS": { "line": 0.0, "decimalOdds": 2.46, "american": 146 }
  },
  "flags": ["LATE", "SHAREDIP", "OFFMKT"]
}
```

---

### Example 4: NHL Straight Moneyline Wager (Vegas Golden Knights ML)

#### 1. Raw Ingested Slip Data (from `INITIAL_F402_TAPE[3]`)

- **Raw Description:** `"NHL #36 VEGAS GOLDEN KNIGHTS ML (+108)"`
- **Wager Number:** `764505548`
- **Submitted Timestamp:** `15:36:40`
- **Customer:** `WESTCOAST_7` (Agent: `VEGAS_MAIN`, Segment: `SHARP`, Sharp Score: `0.84`)
- **Risk / To Win:** Risk `$9,500.00` to win `$10,260.00`
- **Odds:** `+108` (American) $\rightarrow$ `2.0800` (Decimal)

#### 2. Canonical Axis Resolution

- **Sport:** `HOCKEY`
- **League:** `NHL`
- **Period:** `FG` (Full Game / 60 Min + OT/SO)
- **Market:** `FG_ML` (Canonical ID: `MKT-EVT-NHL-35_36-FG_ML`)
- **Selection:** `HOME` (Selection ID: `SEL-EVT-NHL-35_36-36-HOME`, Line: `0.0`)
- **Bet Type:** `STRAIGHT`
- **Timing:** `pregame`

#### 3. Canonical Form Summary

```json
{
  "wagerId": "WGR-764505548",
  "eventId": "EVT-NHL-35_36",
  "marketId": "MKT-EVT-NHL-35_36-FG_ML",
  "selectionId": "SEL-EVT-NHL-35_36-36-HOME",
  "sport": "HOCKEY",
  "league": "NHL",
  "period": "FG",
  "marketCode": "FG_ML",
  "selectionSide": "HOME",
  "selectionLabel": "Vegas Golden Knights ML",
  "linePoint": 0.0,
  "canonicalDecimalOdds": 2.08,
  "stakeCents": 950000,
  "toWinCents": 1026000,
  "betType": "STRAIGHT",
  "timingStatus": "pregame",
  "rotationNumber": 36,
  "flags": ["HIT", "CONFIRM"]
}
```

---

### Example 5: Multi-Leg Cross-Sport Parlay Wager

#### 1. Raw Ingested Slip Data (from `INITIAL_F402_TAPE[4]`)

- **Raw Description:** `"3-TEAM PARLAY: SF -2.5 / LAD -140 / DEN OVER 224.5"`
- **Wager Number:** `764505206`
- **Submitted Timestamp:** `15:31:05`
- **Customer:** `MARCUS_VIP99` (Agent: `BILLY666`, Segment: `SQUARE`, Sharp Score: `0.18`)
- **Risk / To Win:** Risk `$25,000.00` to win `$148,500.00`
- **Odds:** Combined payout multiplier $\approx 6.9400$
- **Bet Type:** `PARLAY` (3 Legs across NFL, MLB, NBA)

#### 2. Canonical Axis Resolution (Slip & Leg Decomposition)

- **Axis 6 (Bet Type):** `PARLAY` (Stored on the Wager Slip).
- **Slip Structure:** 3 discrete `WagerLeg` entries, each resolving its own independent axes:
  - **Leg 1:**
    - Sport: `FOOTBALL` | League: `NFL` | Period: `FG`
    - Market: `FG_SPREAD` | Selection: `HOME` (SF -2.5) | Odds: `1.9091` (-110)
    - Event: `EVT-NFL-101_102`
  - **Leg 2:**
    - Sport: `BASEBALL` | League: `MLB` | Period: `FG`
    - Market: `FG_ML` | Selection: `HOME` (LAD ML) | Odds: `1.7143` (-140)
    - Event: `EVT-MLB-907_908`
  - **Leg 3:**
    - Sport: `BASKETBALL` | League: `NBA` | Period: `FG`
    - Market: `FG_TOTAL` | Selection: `OVER` (Over 224.5) | Odds: `1.9091` (-110)
    - Event: `EVT-NBA-501_502`

#### 3. Canonical Form Summary

```json
{
  "wagerId": "WGR-764505206",
  "slipId": "SLIP-0199c800-0005-7000-8000-000000000999",
  "betType": "PARLAY",
  "stakeCents": 2500000,
  "toWinCents": 14850000,
  "combinedDecimalOdds": 6.2424,
  "timingStatus": "pregame",
  "accountId": "ACC-MARCUS_VIP99",
  "accountSegment": "SQUARE",
  "sharpScore": 0.18,
  "legsCount": 3,
  "legs": [
    {
      "legIndex": 0,
      "eventId": "EVT-NFL-101_102",
      "marketId": "MKT-EVT-NFL-101_102-FG_SPREAD",
      "selectionId": "SEL-EVT-NFL-101_102-102-HOME",
      "sport": "FOOTBALL",
      "league": "NFL",
      "period": "FG",
      "marketType": "FG_SPREAD",
      "selectionLabel": "San Francisco 49ers -2.5",
      "linePoint": -2.5,
      "decimalOdds": 1.9091
    },
    {
      "legIndex": 1,
      "eventId": "EVT-MLB-907_908",
      "marketId": "MKT-EVT-MLB-907_908-FG_ML",
      "selectionId": "SEL-EVT-MLB-907_908-908-HOME",
      "sport": "BASEBALL",
      "league": "MLB",
      "period": "FG",
      "marketType": "FG_ML",
      "selectionLabel": "Los Angeles Dodgers ML",
      "linePoint": 0.0,
      "decimalOdds": 1.7143
    },
    {
      "legIndex": 2,
      "eventId": "EVT-NBA-501_502",
      "marketId": "MKT-EVT-NBA-501_502-FG_TOTAL",
      "selectionId": "SEL-EVT-NBA-501_502-TOTAL-OVER",
      "sport": "BASKETBALL",
      "league": "NBA",
      "period": "FG",
      "marketType": "FG_TOTAL",
      "selectionLabel": "BOS/DEN Over 224.5",
      "linePoint": 224.5,
      "decimalOdds": 1.9091
    }
  ],
  "flags": ["ORPHAN"]
}
```

---

## Conclusion & Next Steps

This Data Dictionary and Standards Document forms the stable foundation for BookDeskOps:

1. **Section 1–6** establish the immutable classification taxonomy, code standards, and format specifications.
2. **Section 7** documents all key architecture decisions with clear recommendations and single-sentence rationales, while surfacing every codebase naming and type discrepancy.
3. **Section 8** confirms end-to-end viability against real desk wagers and cross-book feed reconciliation workflows.

Following joint review of the open questions in Section 7, downstream tasks will proceed to codify these standards directly into pristine TypeScript types, data pipeline decoders, and Screen 4C surveillance views.
