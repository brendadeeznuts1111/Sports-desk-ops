#!/usr/bin/env bun
/**
 * Publish the full customer roster + full wager stream into BookLedgerDO
 * (bookdeskops-mcp SQLite DO) via its authenticated upsert endpoint.
 *
 * Sources (this Mac, matching existing ingest streams):
 *  - Roster: Scratch/agent-feed/roster.projected.json (58,017 players;
 *    `login` is never read into a payload row) with customer-roster.json
 *    as fallback. Agent hierarchy: R2 agent-tree/latest.json when R2
 *    credentials resolve, else the local data/agent-tree.json mirror.
 *  - Enrichment: the customer-patterns snapshot builder (live captures +
 *    harvested profiles + screened book rows) for scores/CLV/styles/
 *    ring/subnets/top-* per customer.
 *  - Wagers: the full f402-bets.jsonl stream (the source the 300/250-row
 *    R2 JSON caps slice from) plus the pending capture
 *    (data/live-bets.json games). Deduped by wager id, live precedence.
 *
 * Every publish archives both raw graded captures in private R2 before
 * the first ledger POST. Dry runs and prune-only never write the archive.
 * Ledger payloads are allowlist-built; amounts are wire cents in
 * the stream and converted to USD here; IPs travel only as clamped
 * subnets (patterns) — wager rows carry no login/agent-login fields.
 *
 * Usage:
 *   bun scripts/publish_book_ledger.ts [--dry-run] [--window-days=7]
 *   bun scripts/publish_book_ledger.ts --wagers-only --window-days=1   (incremental tick)
 *   Add --refresh-grading to fetch the agent reports and publish their own ticket table.
 *   bun scripts/publish_book_ledger.ts --full --window-days=7          (roster + backfill)
 * Wagers are windowed to the most recent N days of the stream (default 7;
 * 1 with --wagers-only); the full stream is 1.3M+ wagers since October.
 * Pending capture rows are always included. --wagers-only skips customer
 * upserts and pattern snapshots. With --refresh-grading it reads the roster
 * for agent attribution and publishes independent graded ticket updates.
 * Token: env LEDGER_WRITE_TOKEN, else Bun.secrets
 * bookdeskops-mcp/LEDGER_WRITE_TOKEN. Never printed.
 */

import { resolve } from "node:path";

import {
  ledgerCustomerId,
  ledgerWagerId,
  type LedgerCustomerId,
  type LedgerWagerId,
} from "../lib/ledger_ids.ts";
import { isRecord } from "../lib/shared_primitives.ts";
import {
  readGradedPair,
  archiveGradedPair,
  type GradedPair,
} from "../lib/graded_archive.ts";
import { normalizeGradingReport } from "../lib/ledger_grading.ts";
import {
  buildGradingReceipt,
  readVerifiedReports,
  refreshLedgerReports,
  retainLedgerReports,
  verifyGradingReceipt,
  type GradingReceipt,
} from "../lib/ledger_report.ts";
import { parseBetMarket } from "../lib/bet_market_parse.ts";
import { SPORT_CATEGORIES } from "../lib/sport_taxonomy.ts";
import { resolveF402BetsJsonlPath } from "../lib/f402_bets_corpus_path.ts";
import { normalizeCanonicalPeriod } from "../lib/leg_taxonomy.ts";
import { splitWireLegs } from "../lib/wager_composition.ts";
import { R2S3Client } from "../lib/r2_s3_client.ts";
import {
  buildCustomerPatternsSnapshot,
  clampIpSubnet,
  loadCustomerPatternSources,
  resolveMasterAgentId,
  resolveLedgerToken,
  type CustomerPatternsSnapshot,
  type GraphTreeNodes,
} from "./publish_customer_patterns.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const LEDGER_URL =
  process.env["BOOK_LEDGER_URL"]?.trim() ||
  "https://mcp.bookdeskops.com/_internal/ledger/upsert";
const BATCH_SIZE = 2000;

export interface LedgerCustomerRow {
  readonly customerId: LedgerCustomerId;
  readonly agentId: string | null;
  readonly masterAgentId: string | null;
  readonly venues: readonly string[];
  readonly styles: readonly string[];
  readonly sharpAxisScore: number | null;
  readonly volumeAxisScore: number | null;
  readonly clvBps: number | null;
  readonly betCount: number | null;
  readonly handleUsd: number | null;
  readonly netUsd: number | null;
  readonly holdPct: number | null;
  readonly liveSharePct: number | null;
  readonly topSports: readonly string[];
  readonly topSubSports: readonly string[];
  readonly topMarkets: readonly string[];
  readonly ringClusterId: string | null;
  readonly delaySec: number | null;
  readonly lastBetAt: string | null;
}

export interface LedgerWagerRow {
  readonly wagerId: LedgerWagerId;
  readonly customerId: string | null;
  readonly agentId: string | null;
  readonly source: "live" | "pending";
  readonly sport: string | null;
  readonly subSport: string | null;
  readonly market: string | null;
  readonly description: string | null;
  readonly stakeUsd: number | null;
  readonly toWinUsd: number | null;
  readonly placedAt: string | null;
  readonly writer: string | null;
  readonly rotation: string | null;
  /** Canonical period token (GAME/1H/2H/1Q..4Q/1P..3P/F5/S1../OT/MULTI) or null. */
  readonly period: string | null;
  /** Signed line (spread) / total value; null for moneyline & multi-leg. */
  readonly line: number | null;
  /** American odds price (explicit, EV, or implied); null when unknowable. */
  readonly price: number | null;
  readonly wagerType: string | null;
  readonly legCount: number | null;
  readonly isLive: number | null;
  readonly rotNum: number | null;
  /** Normalized selection identity for copy-pair detection (lowercased tail). */
  readonly selectionKey: string | null;
  /** Fine market breakdown beyond the wire type letter and raw segment. */
  readonly marketType: string | null;
  readonly subjectKind: string | null;
  readonly statLabel: string | null;
  readonly sideKind: string | null;
  /** Competition label from the structured sport prefix ("Top Soccer"); null when absent. */
  readonly leagueLabel: string | null;
  /** Matchup/pick names ("Slovan Bratislava vs Shakhtar Donetsk (Ukr)"); null when unknown. */
  readonly eventLabel: string | null;
  readonly venue: string | null;
  /** Graded outcome when a verified grading source joins by wager id. */
  readonly status: string;
  readonly netUsd: number | null;
  readonly gradedAt: string | null;
}

export interface LedgerCustomerSubnet {
  readonly customerId: LedgerCustomerId;
  readonly subnet: string;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

function normalizePlacedAt(value: string | null): string | null {
  if (value === null) return null;
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)
    ? `${value.slice(0, 10)}T${value.slice(11)}`
    : value;
}

export function sportOfWagerDescription(desc: string | null): string | null {
  if (desc === null) return null;
  const m = desc.match(
    /(Basketball|Football|Hockey|Soccer|Baseball|Tennis|MMA|Boxing|Golf)/i,
  );
  return m ? m[1]![0]!.toUpperCase() + m[1]!.slice(1).toLowerCase() : null;
}

/**
 * Normalize a parser period label to the ledger's uppercase canonical
 * tokens. Empty/indeterminate (incl. live/in-play without a known period
 * and tennis sets, which have no token in this vocabulary) → null.
 * Hockey periods and baseball F5 are handled before the shared
 * `normalizeCanonicalPeriod` (which defaults unknown labels to "game").
 */
export function normalizeWagerPeriod(
  label: string | null | undefined,
): string | null {
  if (label == null || label.trim() === "") return null;
  const s = label.trim().toLowerCase();
  const setMatch =
    s.match(/set\s*(\d)/) ?? s.match(/(\d)(?:st|nd|rd|th)?\s*set/);
  if (setMatch) return `S${setMatch[1]}`;
  const qtrMatch = s.match(/(\d)(?:st|nd|rd|th)?\s*qtr/);
  if (qtrMatch) return `${qtrMatch[1]}Q`;
  if (/\bf5\b|first 5|1st 5|5th inning/.test(s)) return "F5";
  if (/1st period|period 1/.test(s)) return "1P";
  if (/2nd period|period 2/.test(s)) return "2P";
  if (/3rd period|period 3/.test(s)) return "3P";
  if (/overtime|\bot\b/.test(s)) return "OT";
  const canonical = normalizeCanonicalPeriod(label);
  if (canonical === "live") return null;
  return canonical.toUpperCase();
}

/**
 * Extract {period, line, price} from a ticket description via the shared
 * entity-aware market parser. Multi-leg tickets (parlay type, >1 wire
 * leg, or >1 rotation token) return all-null: a single line/price would
 * misrepresent a combo ticket.
 */
export function parseTicketFields(
  descriptionRaw: string | null,
  wagerType: string | null,
  hints: {
    readonly period?: string | null;
    readonly writer?: string | null;
  } = {},
): {
  readonly period: string | null;
  readonly line: number | null;
  readonly price: number | null;
  readonly legCount: number | null;
  readonly isLive: number | null;
  readonly rotNum: number | null;
} {
  const legs = descriptionRaw === null ? [] : splitWireLegs(descriptionRaw);
  // Strip HTML entities first: "&#189;" would otherwise count as rotation #189.
  const rotations =
    descriptionRaw === null
      ? []
      : (descriptionRaw.replace(/&#x?[0-9a-f]+;/gi, " ").match(/#\d+/g) ?? []);
  const legCount =
    descriptionRaw === null || descriptionRaw.trim() === ""
      ? null
      : Math.max(legs.length, rotations.length, 1);
  const writerIsLive =
    (hints.writer ?? "").trim().toUpperCase() === "GSLIVE" ? 1 : 0;
  if (descriptionRaw === null || descriptionRaw.trim() === "") {
    return {
      period: null,
      line: null,
      price: null,
      legCount,
      isLive: null,
      rotNum: null,
    };
  }
  const isParlayType = (wagerType ?? "").trim().toUpperCase() === "P";
  if (isParlayType || legs.length !== 1 || rotations.length > 1) {
    return {
      period: "MULTI",
      line: null,
      price: null,
      legCount,
      isLive: writerIsLive,
      rotNum: null,
    };
  }
  const firstRotation = rotations[0] ? Number(rotations[0].slice(1)) : null;
  let parsed: ReturnType<typeof parseBetMarket>;
  try {
    parsed = parseBetMarket(
      legs[0] ?? descriptionRaw,
      hints.period ? { period: hints.period } : {},
    );
  } catch {
    // ignore: keep the wager with null line and price when market text cannot be parsed.
    return {
      period:
        normalizeWagerPeriod(hints.period ?? null) ??
        (writerIsLive === 1 ? null : "GAME"),
      line: null,
      price: null,
      legCount,
      isLive: writerIsLive,
      rotNum: firstRotation,
    };
  }
  const explicitPeriod =
    normalizeWagerPeriod(
      parsed.periodLabel !== "" ? parsed.periodLabel : null,
    ) ?? normalizeWagerPeriod(hints.period ?? null);
  // Single-leg bets with no period token are full-game unless the ticket
  // is live-in-play (GSLIVE writer or parser-flagged), where the period
  // is genuinely unknown.
  const period =
    explicitPeriod ?? (parsed.isLive || writerIsLive === 1 ? null : "GAME");
  let price =
    parsed.americanOdds === null ? null : Math.round(parsed.americanOdds);
  if (price === null && /\bEVEN\b|\bEV\b/i.test(legs[0] ?? descriptionRaw)) {
    price = 100;
  }
  return {
    period,
    line: parsed.marketType === "moneyline" ? null : parsed.line,
    price,
    legCount,
    isLive: writerIsLive === 1 || parsed.isLive ? 1 : 0,
    rotNum: parsed.rotationNumber ?? firstRotation,
  };
}

/**
 * Exact implied American odds from stake/to-win when no explicit price
 * token exists (including multi-leg tickets, whose price would otherwise
 * be null). Bounded to sane odds; null when stake/to-win are not both
 * positive or the implied price is out of range.
 */
export function impliedAmericanOdds(
  stakeUsd: number | null,
  toWinUsd: number | null,
): number | null {
  if (stakeUsd === null || toWinUsd === null) return null;
  if (!(stakeUsd > 0) || !(toWinUsd > 0)) return null;
  const implied =
    toWinUsd >= stakeUsd
      ? Math.round((toWinUsd / stakeUsd) * 100)
      : -Math.round((stakeUsd / toWinUsd) * 100);
  return implied >= -100000 && implied <= 100000 ? implied : null;
}

function cleanDescription(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/&#x0D;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
  return cleaned === "" ? null : cleaned;
}

/**
 * Normalized selection identity shared by copy-detection: structured rows
 * key on the trailing market/selection segments, compact rows on the text
 * after the rotation token. Lowercased, entity-stripped, whitespace-folded.
 */
export function selectionKeyFromDescription(
  desc: string | null,
): string | null {
  if (desc === null) return null;
  const clean = desc
    .replace(/&#x0D;/gi, " ")
    .replace(/&#189;/gi, "½")
    .replace(/&#x?[0-9a-f]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (clean === "") return null;
  const parts = clean
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (parts.length >= 3) return parts.slice(2).join("/");
  const m = clean.match(/#\d+\s+(.+)$/);
  return (m ? m[1]! : clean).slice(0, 240);
}

export interface WagerMarketBreakdown {
  /** moneyline|spread|total|team_total|player_prop|prop|multi, or null when unclassified. */
  readonly marketType: string | null;
  /** player|team|event, or null when unclassified/multi. */
  readonly subjectKind: string | null;
  /** Normalized stat phrase ("tackles", "throw-ins", "points"); null for game totals/spreads/ML. */
  readonly statLabel: string | null;
  /** over|under|pick, or null when unclassified/multi. */
  readonly sideKind: string | null;
  /** Parser event label: "Team A vs Team B" matchup, or pick team on compact rows. */
  readonly eventLabel: string | null;
}

const EMPTY_BREAKDOWN: WagerMarketBreakdown = {
  marketType: null,
  subjectKind: null,
  statLabel: null,
  sideKind: null,
  eventLabel: null,
};

function subjectKindForMarketType(marketType: string): string | null {
  switch (marketType) {
    case "player_prop":
      return "player";
    case "team_total":
    case "spread":
    case "moneyline":
      return "team";
    case "total":
    case "prop":
      return "event";
    default:
      return null;
  }
}

/**
 * Break a wager past the wire type letter (S/M/L/P) and the raw market
 * segment into marketType × subjectKind × statLabel × sideKind.
 *
 * The shared parser mislabels structured GSBUILDER stat props: a team stat
 * total ("Slovan Bratislava total tackles / Over 16.5") reads as a plain
 * "total", and a player stat prop ("Total Points / Collin Sexton Over 13.5")
 * reads as "team_total". For structured rows this classifier re-derives the
 * subject from the market/selection segments: a market segment prefixed by
 * one of the event teams is a team total, a named non-team subject on an
 * O/U stat market is a player prop, and a bare stat market is an event
 * total. Unclassified rows stay all-null (never guessed).
 */
export function classifyWagerMarket(
  descriptionRaw: string | null,
  wagerTypeRaw: string | null,
  legCount: number | null = null,
): WagerMarketBreakdown {
  if (descriptionRaw === null || descriptionRaw.trim() === "") {
    return EMPTY_BREAKDOWN;
  }
  if (
    (wagerTypeRaw ?? "").trim().toUpperCase() === "P" ||
    (legCount !== null && legCount > 1)
  ) {
    return { ...EMPTY_BREAKDOWN, marketType: "multi" };
  }
  let parsed: ReturnType<typeof parseBetMarket>;
  try {
    parsed = parseBetMarket(descriptionRaw);
  } catch {
    // ignore: an unparseable market retains an explicitly empty breakdown, never inferred pricing.
    return EMPTY_BREAKDOWN;
  }
  if (parsed.marketType === "other") return EMPTY_BREAKDOWN;

  const sideKind =
    parsed.side === "over" || parsed.side === "under"
      ? parsed.side
      : parsed.side !== null
        ? "pick"
        : null;

  const clean = cleanDescription(descriptionRaw) ?? "";
  // Structured segments are joined with " / "; a bare "/" also appears inside
  // team names ("Bodo/Glimt"), so split on the spaced separator only.
  const segments = clean
    .split(" / ")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const structured = segments.length >= 3;

  let statLabel: string | null = null;
  if (structured) {
    const marketSeg = segments[2]!;
    const selectionSeg = segments.slice(3).join(" / ");
    const marketLower = marketSeg.toLowerCase();
    const genericMarket =
      /spread|handicap|winner|money\s*line|run\s*line|puck\s*line/.test(
        marketLower,
      );
    const teamPrefix = (parsed.teams ?? []).find((t) =>
      marketLower.startsWith(`${t.toLowerCase()} `),
    );
    let statRaw = marketSeg;
    if (teamPrefix !== undefined) {
      statRaw = marketSeg.slice(teamPrefix.length).trim();
    }
    statRaw = statRaw
      .replace(/^total(?:\s+|$)/i, "")
      .replace(/^player(?:\s+|$)/i, "")
      .replace(/\s+/g, " ")
      .trim();
    const teamWord = /^team\s+/i.test(statRaw);
    if (teamWord) statRaw = statRaw.replace(/^team\s+/i, "");
    statRaw = statRaw.replace(/\s+/g, " ").trim().toLowerCase();
    statLabel =
      statRaw === "" || statRaw === "total" || genericMarket ? null : statRaw;

    const selSubject = selectionSeg
      .replace(/^(?:over|under)\s+.*$/i, "")
      .replace(/\s+(?:over|under)\s+.*$/i, "")
      .replace(/[-+]\d+(?:\.\d+)?\s*$/, "")
      .trim();
    const selIsNonTeamSubject =
      selSubject !== "" &&
      !(parsed.teams ?? []).some(
        (t) => t.toLowerCase() === selSubject.toLowerCase(),
      ) &&
      /(?:over|under)\s+[-+]?[\d.]/i.test(selectionSeg);

    let marketType = parsed.marketType;
    let subjectKind = subjectKindForMarketType(parsed.marketType);
    if (/\bplayer\b/i.test(marketSeg) || parsed.playerName !== null) {
      marketType = "player_prop";
      subjectKind = "player";
    } else if (
      (teamPrefix !== undefined || teamWord) &&
      (sideKind === "over" || sideKind === "under")
    ) {
      marketType = "team_total";
      subjectKind = "team";
    } else if (selIsNonTeamSubject && statLabel !== null && !genericMarket) {
      marketType = "player_prop";
      subjectKind = "player";
    } else if (
      statLabel !== null &&
      (sideKind === "over" || sideKind === "under")
    ) {
      marketType = "total";
      subjectKind = "event";
    }
    if (marketType === "spread" || marketType === "moneyline") {
      statLabel = null;
    }
    return {
      marketType,
      subjectKind,
      statLabel,
      sideKind,
      eventLabel: parsed.eventLabel !== "" ? parsed.eventLabel : null,
    };
  }

  // Compact rows: only player props carry a stat, as "Player/Stat O|U <line>".
  // Anchored on the parser's player name so game-total slash picks
  // ("Bulls/Magic O 108") and spread slashes never leak in as fake stats.
  if (parsed.marketType === "player_prop" && parsed.playerName !== null) {
    const idx = clean
      .toLowerCase()
      .indexOf(`${parsed.playerName.toLowerCase()}/`);
    if (idx >= 0) {
      const rest = clean.slice(idx + parsed.playerName.length + 1);
      const m = rest.match(/^([^/]*?)\s+(?:O|U|Over|Under)\b/i);
      if (m) {
        const s = m[1]!
          .replace(/^total(?:\s+|$)/i, "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        statLabel = s === "" || s === "total" ? null : s;
      }
    }
  }
  return {
    marketType: parsed.marketType,
    subjectKind: subjectKindForMarketType(parsed.marketType),
    statLabel,
    sideKind,
    eventLabel: parsed.eventLabel !== "" ? parsed.eventLabel : null,
  };
}

/**
 * Competition label carried by structured descriptions: the sport prefix
 * before " - " in the "A vs B" head segment ("Top Soccer", "Football",
 * "C:FOOTBALL" -> "Football"). This is the finest league-like label the
 * wager stream carries — there are no league ids/names in wager rows (true
 * leagueIds exist only in ppm prematch payloads, in a different identity
 * space). "Top Soccer" is a virtual grouping over Soccer competitions, kept
 * verbatim because it is the book's own label. Compact rows and anything
 * that does not validate as a short alphabetic prefix stay null.
 */
export function leagueLabelFromDescription(
  descriptionRaw: string | null,
): string | null {
  if (descriptionRaw === null || descriptionRaw.trim() === "") return null;
  const clean = cleanDescription(descriptionRaw) ?? "";
  const firstSeg = clean.split(" / ")[0] ?? "";
  if (!/\s+vs\.?\s+/i.test(firstSeg)) return null;
  const dash = firstSeg.indexOf(" - ");
  if (dash <= 0) return null;
  let head = firstSeg.slice(0, dash).trim();
  head = head
    .replace(/^[A-Z]\.(?:[A-Z]?\d+)?\s+/i, "")
    .replace(/^[A-Z]:/i, "")
    .replace(/^G\d+\s+/i, "")
    .trim();
  if (head === "" || head.length > 40) return null;
  if (/[#\d()+]/.test(head)) return null;
  if (!/^[\p{L}][\p{L} '\-.]*$/u.test(head)) return null;
  const lower = head.toLowerCase();
  const exact = SPORT_CATEGORIES.find((c) => c.toLowerCase() === lower);
  if (exact !== undefined) return exact;
  const words = head.split(/\s+/).filter((w) => w !== "");
  if (words.length > 4) return null;
  return head;
}

/** Map one raw f402-bets.jsonl / LIST row. Login fields are never copied. */
export function mapStreamWager(
  row: Record<string, unknown>,
): LedgerWagerRow | null {
  const wagerIdRaw = row["WagerNumber"] ?? row["wagerNumber"];
  const wagerId =
    typeof wagerIdRaw === "number" || typeof wagerIdRaw === "string"
      ? String(wagerIdRaw).trim()
      : "";
  if (wagerId === "") return null;
  const description = cleanDescription(row["ShortDesc"] ?? row["shortDesc"]);
  const ticketFields = parseTicketFields(
    str(row["ShortDesc"] ?? row["shortDesc"]),
    str(row["WagerType"] ?? row["wagerType"]),
    { writer: str(row["TicketWriter"] ?? row["ticketWriter"]) },
  );
  const breakdown = classifyWagerMarket(
    str(row["ShortDesc"] ?? row["shortDesc"]),
    str(row["WagerType"] ?? row["wagerType"]),
    ticketFields.legCount,
  );
  const segments = (description ?? "")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const marketSegment = segments.length >= 3 ? segments[2]! : null;
  const cents = (v: unknown): number | null => {
    const n = num(v);
    return n === null ? null : Math.round(n) / 100;
  };
  const stakeUsd = cents(row["AmountWagered"] ?? row["amountWagered"]);
  const toWinUsd = cents(row["ToWinAmount"] ?? row["toWinAmount"]);
  return {
    wagerId: ledgerWagerId(wagerId),
    customerId: str(row["CustomerID"] ?? row["customerId"]),
    agentId: str(row["AgentID"] ?? row["agentId"]),
    source: "live",
    sport: sportOfWagerDescription(description),
    subSport:
      segments.length >= 2 &&
      segments[0] !== description &&
      segments[1]!.length <= 40
        ? segments[1]!
        : null,
    market:
      marketSegment !== null && marketSegment.length <= 40
        ? marketSegment
        : str(row["WagerType"] ?? row["wagerType"]),
    description,
    stakeUsd,
    toWinUsd,
    placedAt: normalizePlacedAt(
      str(row["InsertDateTime"] ?? row["insertedAt"]),
    ),
    writer: str(row["TicketWriter"] ?? row["ticketWriter"]),
    rotation: description?.match(/#\d+/)?.[0] ?? null,
    period: ticketFields.period,
    line: ticketFields.line,
    price: ticketFields.price ?? impliedAmericanOdds(stakeUsd, toWinUsd),
    wagerType: str(row["WagerType"] ?? row["wagerType"]),
    legCount: ticketFields.legCount,
    isLive: ticketFields.isLive,
    rotNum: ticketFields.rotNum,
    selectionKey: selectionKeyFromDescription(
      str(row["ShortDesc"] ?? row["shortDesc"]),
    ),
    marketType: breakdown.marketType,
    subjectKind: breakdown.subjectKind,
    statLabel: breakdown.statLabel,
    sideKind: breakdown.sideKind,
    leagueLabel: leagueLabelFromDescription(
      str(row["ShortDesc"] ?? row["shortDesc"]),
    ),
    eventLabel: breakdown.eventLabel,
    venue: "FANTASY_402",
    status: "PENDING",
    netUsd: null,
    gradedAt: null,
  };
}

/** Map one pending-capture game row (data/live-bets.json shape). */
export function mapPendingWagerRow(
  row: Record<string, unknown>,
): LedgerWagerRow | null {
  const wagerIdRaw =
    row["wagerNumber"] ?? row["ticketNumber"] ?? row["WagerNumber"];
  const wagerId =
    typeof wagerIdRaw === "number" || typeof wagerIdRaw === "string"
      ? String(wagerIdRaw).trim()
      : "";
  if (wagerId === "") return null;
  const cents = (v: unknown): number | null => {
    const n = num(v);
    return n === null ? null : Math.round(n) / 100;
  };
  const usd = (v: unknown): number | null => num(v);
  const ticketFields = parseTicketFields(
    str(row["description"] ?? row["ShortDesc"]),
    str(row["wagerType"] ?? row["WagerType"]),
    {
      period: str(row["period"]),
      writer: str(row["writer"] ?? row["TicketWriter"]),
    },
  );
  const breakdown = classifyWagerMarket(
    str(row["description"] ?? row["ShortDesc"]),
    str(row["wagerType"] ?? row["WagerType"]),
    ticketFields.legCount,
  );
  const stakeUsd =
    usd(row["riskUsd"]) ?? cents(row["wagered"] ?? row["AmountWagered"]);
  const toWinUsd =
    usd(row["toWinUsd"]) ?? cents(row["toWin"] ?? row["ToWinAmount"]);
  return {
    wagerId: ledgerWagerId(wagerId),
    customerId: str(
      row["customerID"] ?? row["customerId"] ?? row["CustomerID"],
    ),
    agentId: str(row["AgentID"] ?? row["agentId"]),
    source: "pending",
    sport: str(row["sport"]),
    subSport: str(row["subSport"]),
    market: str(row["wagerType"] ?? row["market"]),
    description: cleanDescription(row["description"] ?? row["ShortDesc"]),
    stakeUsd,
    toWinUsd,
    placedAt: normalizePlacedAt(str(row["acceptedAt"] ?? row["placed_at"])),
    writer: str(row["writer"] ?? row["TicketWriter"]),
    rotation: str(row["rotation"]),
    period: ticketFields.period,
    line: ticketFields.line,
    price: ticketFields.price ?? impliedAmericanOdds(stakeUsd, toWinUsd),
    wagerType: str(row["wagerType"] ?? row["WagerType"] ?? row["market"]),
    legCount: ticketFields.legCount,
    isLive: ticketFields.isLive,
    rotNum: ticketFields.rotNum,
    selectionKey: selectionKeyFromDescription(
      str(row["description"] ?? row["ShortDesc"]),
    ),
    marketType: breakdown.marketType,
    subjectKind: breakdown.subjectKind,
    statLabel: breakdown.statLabel,
    sideKind: breakdown.sideKind,
    leagueLabel: leagueLabelFromDescription(
      str(row["description"] ?? row["ShortDesc"]),
    ),
    eventLabel: breakdown.eventLabel,
    venue: "FANTASY_402",
    status: "PENDING",
    netUsd: null,
    gradedAt: null,
  };
}

export interface GradedOutcome {
  readonly status: string;
  readonly netUsd: number | null;
}

/**
 * Aggregate Report/getGrading-shaped rows (graded-scheduled.json) by
 * TicketNumber. Amounts are wire cents; net = won - lost. The source
 * carries no graded timestamp, so gradedAt stays null downstream —
 * AcceptedDateTime is placement time, never relabeled.
 */
export function parseGradedOutcomes(
  rows: readonly unknown[],
): Map<string, GradedOutcome> {
  const agg = new Map<
    string,
    { won: number; lost: number; statuses: Set<string> }
  >();
  for (const raw of rows) {
    if (raw === null || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const ticket = str(rec["TicketNumber"] ?? rec["ticketNumber"]);
    if (ticket === null) continue;
    const entry = agg.get(ticket) ?? {
      won: 0,
      lost: 0,
      statuses: new Set<string>(),
    };
    // Amounts are wire cents; graded-today carries them as float strings.
    const amount = (v: unknown): number => {
      const n = typeof v === "string" ? Number(v) : num(v);
      return n !== null && Number.isFinite(n) ? n : 0;
    };
    entry.won += amount(rec["AmountWon"]);
    entry.lost += amount(rec["AmountLost"]);
    const st = (str(rec["WagerStatus"]) ?? "").toUpperCase();
    if (st !== "") entry.statuses.add(st);
    agg.set(ticket, entry);
  }
  const out = new Map<string, GradedOutcome>();
  for (const [ticket, e] of agg) {
    const hasWin = e.statuses.has("W");
    const hasLoss = e.statuses.has("L");
    const status =
      hasWin && hasLoss
        ? "MIXED"
        : hasWin
          ? "WON"
          : hasLoss
            ? "LOST"
            : e.statuses.has("X")
              ? "VOID"
              : e.statuses.has("P")
                ? "PUSH"
                : "PENDING";
    out.set(ticket, {
      status,
      netUsd: Math.round(e.won - e.lost) / 100,
    });
  }
  return out;
}

export interface LedgerGradedRow {
  readonly ticketNumber: string;
  readonly customerId: string | null;
  readonly agentId: string | null;
  readonly sport: string | null;
  readonly subSport: string | null;
  readonly market: string | null;
  readonly marketType: string | null;
  readonly subjectKind: string | null;
  readonly statLabel: string | null;
  readonly sideKind: string | null;
  readonly leagueLabel: string | null;
  readonly eventLabel: string | null;
  readonly period: string | null;
  readonly wagerType: string | null;
  readonly status: string;
  readonly stakeUsd: number | null;
  readonly netUsd: number | null;
  readonly acceptedAt: string | null;
}

function gradedAmount(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : num(v);
  return n !== null && Number.isFinite(n) ? n : 0;
}

/**
 * Merge graded-today + graded-scheduled rows by TicketNumber. Scheduled
 * (later capture) wins for amounts/status; today's Description survives
 * because scheduled rows carry none.
 */
export function mergeGradedRows(
  todayRows: readonly unknown[],
  scheduledRows: readonly unknown[],
): Array<Record<string, unknown>> {
  const byTicket = new Map<string, Record<string, unknown>>();
  for (const raw of todayRows) {
    if (raw === null || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const ticket = str(rec["TicketNumber"] ?? rec["ticketNumber"]);
    if (ticket !== null) byTicket.set(ticket, { ...rec });
  }
  for (const raw of scheduledRows) {
    if (raw === null || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const ticket = str(rec["TicketNumber"] ?? rec["ticketNumber"]);
    if (ticket === null) continue;
    const existing = byTicket.get(ticket) ?? {};
    byTicket.set(ticket, {
      ...existing,
      ...rec,
      Description:
        typeof rec["Description"] === "string" && rec["Description"] !== ""
          ? rec["Description"]
          : existing["Description"],
      WagerType:
        typeof rec["WagerType"] === "string" && rec["WagerType"] !== ""
          ? rec["WagerType"]
          : existing["WagerType"],
    });
  }
  return [...byTicket.values()];
}

/** Build BookLedgerDO graded_wagers rows from merged raw graded rows. */
export function buildGradedWagers(
  mergedRows: readonly Record<string, unknown>[],
  agentByCustomerId: Pick<ReadonlyMap<string, string | null>, "get">,
): LedgerGradedRow[] {
  const byTicket = new Map<string, Record<string, unknown>[]>();
  for (const rec of mergedRows) {
    const ticket = str(rec["TicketNumber"] ?? rec["ticketNumber"]);
    if (ticket === null) continue;
    const group = byTicket.get(ticket) ?? [];
    group.push(rec);
    byTicket.set(ticket, group);
  }
  const outcomes = parseGradedOutcomes(mergedRows);
  const rows: LedgerGradedRow[] = [];
  for (const [ticket, legs] of [...byTicket.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const first = legs[0]!;
    const customerId = str(first["CustomerID"] ?? first["customerId"]);
    if (customerId === null || customerId.toUpperCase().startsWith("SYNTH")) {
      continue;
    }
    const descRaw =
      legs
        .map((l) => str(l["Description"] ?? l["ShortDesc"]))
        .find((d) => d !== null) ?? null;
    const wagerType = str(first["WagerType"] ?? first["wagerType"]);
    const fields = parseTicketFields(descRaw ?? null, wagerType);
    let sport: string | null = sportOfWagerDescription(descRaw ?? null);
    let parsedSport: string | null = null;
    if (descRaw !== null) {
      try {
        const parsed = parseBetMarket(descRaw);
        parsedSport = parsed.sport === "" ? null : parsed.sport;
      } catch {
        parsedSport = null;
      }
    }
    if (parsedSport !== null) sport = parsedSport;
    const segments = cleanDescription(descRaw ?? null)
      ?.split("/")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    const breakdown = classifyWagerMarket(descRaw, wagerType, legs.length);
    const outcome = outcomes.get(ticket);
    const stakeCents = legs.reduce(
      (acc, l) => acc + gradedAmount(l["AmountWagered"]),
      0,
    );
    const acceptedCandidates = legs
      .map((l) =>
        normalizePlacedAt(str(l["AcceptedDateTime"] ?? l["acceptedAt"])),
      )
      .filter((d): d is string => d !== null)
      .sort();
    rows.push({
      ticketNumber: ticket,
      customerId,
      agentId: agentByCustomerId.get(customerId.toUpperCase()) ?? null,
      sport,
      subSport:
        segments !== undefined &&
        segments.length >= 2 &&
        segments[1]!.length <= 40
          ? segments[1]!
          : null,
      market: wagerType,
      marketType: breakdown.marketType,
      subjectKind: breakdown.subjectKind,
      statLabel: breakdown.statLabel,
      sideKind: breakdown.sideKind,
      leagueLabel: leagueLabelFromDescription(descRaw),
      eventLabel: breakdown.eventLabel,
      period: fields.period,
      wagerType,
      status: outcome?.status ?? "PENDING",
      stakeUsd: stakeCents > 0 ? Math.round(stakeCents) / 100 : null,
      netUsd: outcome?.netUsd ?? null,
      acceptedAt: acceptedCandidates[0] ?? null,
    });
  }
  return rows;
}

export async function loadGradedOutcomes(
  root: string = REPO_ROOT,
  opts: { readonly todayOnly?: boolean } = {},
): Promise<Map<string, GradedOutcome>> {
  if (opts.todayOnly) {
    const today = await readJsonIfExists(
      resolve(root, "Scratch/graded/graded-today.json"),
    );
    return parseGradedOutcomes(Array.isArray(today) ? today : []);
  }
  return pairOutcomes(await readGradedPair(root));
}

function pairOutcomes(pair: GradedPair) {
  const merged = parseGradedOutcomes(pair.today.rows);
  for (const [ticket, outcome] of parseGradedOutcomes(pair.scheduled.rows))
    merged.set(ticket, outcome);
  return merged;
}

function mergedRowsFor(pair: GradedPair) {
  return mergeGradedRows(pair.today.rows, pair.scheduled.rows);
}

export async function loadMergedGradedRows(root: string = REPO_ROOT) {
  return mergedRowsFor(await readGradedPair(root));
}

/** Apply graded outcomes by wager id; unmatched wagers stay PENDING/null. */
export function applyGradedOutcomes(
  wagers: readonly LedgerWagerRow[],
  outcomes: ReadonlyMap<string, GradedOutcome>,
): { readonly wagers: LedgerWagerRow[]; readonly matched: number } {
  let matched = 0;
  const mapped = wagers.map((w) => {
    const outcome = outcomes.get(w.wagerId);
    if (!outcome) return w;
    matched += 1;
    return { ...w, status: outcome.status, netUsd: outcome.netUsd };
  });
  return { wagers: mapped, matched };
}

/** Dedupe by wager id; live rows win over pending duplicates. */
export function dedupeLedgerWagers(
  streamRows: readonly LedgerWagerRow[],
  pendingRows: readonly LedgerWagerRow[],
): LedgerWagerRow[] {
  const byId = new Map<string, LedgerWagerRow>();
  for (const w of pendingRows) byId.set(w.wagerId, w);
  for (const w of streamRows) byId.set(w.wagerId, w);
  return [...byId.values()];
}

export interface RosterEntry {
  readonly customerId: LedgerCustomerId;
  readonly agentId: string | null;
}

/** Stable ordering keeps the last roster entry for duplicate customer IDs. */
export function indexRosterAgents(roster: readonly RosterEntry[]) {
  const keys = roster.map((entry) => entry.customerId.toUpperCase());
  const order = new Uint32Array(roster.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  order.sort((i, j) => {
    const a = keys[i]!;
    const b = keys[j]!;
    return a === b ? 0 : a < b ? -1 : 1;
  });
  return {
    get(customerId: string) {
      let low = 0;
      let high = order.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (keys[order[mid]!]! <= customerId) low = mid + 1;
        else high = mid;
      }
      const index = order[low - 1];
      return index !== undefined && keys[index] === customerId
        ? roster[index]!.agentId
        : undefined;
    },
  };
}

export function buildLedgerCustomers(opts: {
  readonly roster: readonly RosterEntry[];
  readonly snapshot: CustomerPatternsSnapshot;
  readonly treeNodes: GraphTreeNodes | null;
}): {
  readonly customers: LedgerCustomerRow[];
  readonly subnets: LedgerCustomerSubnet[];
} {
  const patternById = new Map(
    opts.snapshot.rows.map((r) => [r.customerId.toUpperCase(), r]),
  );
  const subnets: LedgerCustomerSubnet[] = [];
  const customers: LedgerCustomerRow[] = [];
  const seen = new Set<string>();

  for (const entry of opts.roster) {
    const id = entry.customerId;
    if (id === "" || id.toUpperCase().startsWith("SYNTH")) continue;
    const key = id.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const pattern = patternById.get(key);
    const agentId = entry.agentId ?? pattern?.agentId ?? null;
    const master = resolveMasterAgentId(
      opts.treeNodes,
      agentId,
      pattern?.masterAgentId ?? null,
    );
    customers.push({
      customerId: id,
      agentId,
      masterAgentId: master,
      venues: pattern?.venues ?? ["FANTASY_402"],
      styles: pattern?.styles ?? [],
      sharpAxisScore: pattern?.sharpAxisScore ?? null,
      volumeAxisScore: pattern?.volumeAxisScore ?? null,
      clvBps: pattern?.clvBps ?? null,
      betCount: pattern?.betCount ?? null,
      handleUsd: pattern?.handleUsd ?? null,
      netUsd: pattern?.netUsd ?? null,
      holdPct: pattern?.holdPct ?? null,
      liveSharePct: pattern?.liveSharePct ?? null,
      topSports: pattern?.topSports ?? [],
      topSubSports: pattern?.topSubSports ?? [],
      topMarkets: pattern?.topMarkets ?? [],
      ringClusterId: pattern?.ringClusterId ?? null,
      delaySec: pattern?.delaySec ?? null,
      lastBetAt: pattern?.lastBetAt ?? null,
    });
    for (const subnet of pattern?.ipSubnets ?? []) {
      const clamped = clampIpSubnet(subnet);
      if (clamped !== null) subnets.push({ customerId: id, subnet: clamped });
    }
  }

  // Pattern-only customers not in the roster projection still belong in
  // the ledger (they are real capture customers by construction).
  for (const row of opts.snapshot.rows) {
    const key = row.customerId.toUpperCase();
    if (seen.has(key) || key.startsWith("SYNTH")) continue;
    seen.add(key);
    const master = resolveMasterAgentId(
      opts.treeNodes,
      row.agentId,
      row.masterAgentId,
    );
    customers.push({
      customerId: row.customerId,
      agentId: row.agentId,
      masterAgentId: master,
      venues: row.venues,
      styles: row.styles,
      sharpAxisScore: row.sharpAxisScore,
      volumeAxisScore: row.volumeAxisScore,
      clvBps: row.clvBps,
      betCount: row.betCount,
      handleUsd: row.handleUsd,
      netUsd: row.netUsd,
      holdPct: row.holdPct,
      liveSharePct: row.liveSharePct,
      topSports: row.topSports,
      topSubSports: row.topSubSports,
      topMarkets: row.topMarkets,
      ringClusterId: row.ringClusterId,
      delaySec: row.delaySec,
      lastBetAt: row.lastBetAt,
    });
    for (const subnet of row.ipSubnets) {
      const clamped = clampIpSubnet(subnet);
      if (clamped !== null) {
        subnets.push({ customerId: row.customerId, subnet: clamped });
      }
    }
  }
  return { customers, subnets };
}

async function readJsonIfExists(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  return file.json();
}

function rosterEntries(
  records: readonly unknown[],
  agentField: "agent" | "agentId",
): RosterEntry[] {
  const entries: RosterEntry[] = [];
  for (const record of records) {
    if (!isRecord(record)) continue;
    const id = str(record["customerId"]);
    if (id !== null)
      entries.push({
        customerId: ledgerCustomerId(id),
        agentId: str(record[agentField]),
      });
  }
  return entries;
}

async function loadRoster(): Promise<RosterEntry[]> {
  const projected = await readJsonIfExists(
    resolve(REPO_ROOT, "Scratch/agent-feed/roster.projected.json"),
  );
  const players = (projected as { players?: unknown })?.players;
  if (Array.isArray(players) && players.length > 0) {
    return rosterEntries(players, "agent");
  }
  const roster = await readJsonIfExists(
    resolve(REPO_ROOT, "Scratch/agent-feed/customer-roster.json"),
  );
  const customers = (roster as { customers?: unknown })?.customers;
  if (Array.isArray(customers)) {
    return rosterEntries(customers, "agentId");
  }
  throw new Error(
    "[ROSTER_MISSING] no Scratch/agent-feed roster projection found; recapture the agent-feed roster first",
  );
}

async function loadTreeNodes(): Promise<GraphTreeNodes | null> {
  try {
    const client = await R2S3Client.fromEnvOrSecrets();
    if (
      client !== null &&
      (await client.headEtag("agent-tree/latest.json")) !== null
    ) {
      const doc = JSON.parse(
        await client.file("agent-tree/latest.json").text(),
      ) as { nodes?: GraphTreeNodes };
      return doc.nodes ?? (doc as GraphTreeNodes);
    }
  } catch {
    // ignore: the local tree mirror below is the fallback when R2 is unavailable.
  }
  const local = await readJsonIfExists(
    resolve(REPO_ROOT, "data/agent-tree.json"),
  );
  const doc = local as { nodes?: GraphTreeNodes } | null;
  return doc?.nodes ?? (doc as GraphTreeNodes | null);
}

const STREAM_TAIL_BYTES = 32 * 1024 * 1024;

function parseStreamText(text: string): {
  mapped: LedgerWagerRow[];
  maxMs: number;
  minMs: number;
} {
  const mapped: LedgerWagerRow[] = [];
  let maxMs = 0;
  let minMs = Number.POSITIVE_INFINITY;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      const wager = mapStreamWager(raw);
      if (wager === null) continue;
      mapped.push(wager);
      const ms = wager.placedAt ? Date.parse(wager.placedAt) : NaN;
      if (Number.isFinite(ms)) {
        if (ms > maxMs) maxMs = ms;
        if (ms < minMs) minMs = ms;
      }
    } catch {
      // ignore: a byte-range tail may start mid-record. Continue with the next independent row.
    }
  }
  return { mapped, maxMs, minMs };
}

async function loadStreamWagers(windowDays: number): Promise<LedgerWagerRow[]> {
  const path = resolveF402BetsJsonlPath();
  const file = Bun.file(path);
  // Incremental ticks only need the recent window: read the tail first and
  // fall back to a full read only when the tail does not cover the window.
  const tailText =
    file.size <= STREAM_TAIL_BYTES
      ? await file.text()
      : await file.slice(file.size - STREAM_TAIL_BYTES).text();
  let parsed = parseStreamText(tailText);
  const cutoffMs = parsed.maxMs - windowDays * 24 * 60 * 60 * 1000;
  if (file.size > STREAM_TAIL_BYTES && parsed.minMs > cutoffMs) {
    parsed = parseStreamText(await file.text());
  }
  const finalCutoffMs = parsed.maxMs - windowDays * 24 * 60 * 60 * 1000;
  const byId = new Map<string, LedgerWagerRow>();
  for (const wager of parsed.mapped) {
    const ms = wager.placedAt ? Date.parse(wager.placedAt) : NaN;
    if (Number.isFinite(ms) && ms < finalCutoffMs) continue;
    byId.set(wager.wagerId, wager);
  }
  return [...byId.values()];
}

async function loadPendingWagers(): Promise<LedgerWagerRow[]> {
  const raw = await readJsonIfExists(resolve(REPO_ROOT, "data/live-bets.json"));
  const doc = raw as { games?: unknown; rows?: unknown } | null;
  const games = Array.isArray(doc?.games)
    ? doc.games
    : Array.isArray(doc?.rows)
      ? doc.rows
      : [];
  const out: LedgerWagerRow[] = [];
  for (const g of games) {
    const mapped = mapPendingWagerRow(g as Record<string, unknown>);
    if (mapped !== null) out.push(mapped);
  }
  return out;
}

/** `--window-days=N` and `--window-days N` forms; default 7. NaN if invalid. */
export function parseLedgerWindowDays(
  args: readonly string[],
  fallback = 7,
): number {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith("--window-days=")) {
      return Number(arg.slice("--window-days=".length));
    }
    if (arg === "--window-days") {
      return Number(args[i + 1]);
    }
  }
  return fallback;
}

export async function buildLedgerPayload(
  opts: {
    readonly windowDays?: number;
    /** Incremental tick: skip roster/snapshot loads and customer upserts. */
    readonly wagersOnly?: boolean;
    /** Graded-table backfill only: skip stream loads. */
    readonly gradedOnly?: boolean;
    readonly captures?: GradedPair;
    /** Report ticket numbers have no proven correspondence with stream IDs. */
    readonly independentGrading?: boolean;
  } = {},
): Promise<{
  readonly customers: LedgerCustomerRow[];
  readonly subnets: LedgerCustomerSubnet[];
  readonly wagers: LedgerWagerRow[];
  readonly gradedWagers: LedgerGradedRow[];
  readonly streamCount: number;
  readonly pendingCount: number;
  readonly gradedMatched: number;
}> {
  const captures = opts.captures ?? (await readGradedPair(REPO_ROOT));
  if (opts.gradedOnly === true) {
    const mergedRows = mergedRowsFor(captures);
    const roster = await loadRoster();
    const agentById = indexRosterAgents(roster);
    return {
      customers: [],
      subnets: [],
      wagers: [],
      gradedWagers: buildGradedWagers(mergedRows, agentById),
      streamCount: 0,
      pendingCount: 0,
      gradedMatched: 0,
    };
  }
  if (opts.wagersOnly === true) {
    const [streamWagers, pendingWagers] = await Promise.all([
      loadStreamWagers(opts.windowDays ?? 1),
      loadPendingWagers(),
    ]);
    const deduped = dedupeLedgerWagers(streamWagers, pendingWagers);
    const { wagers, matched } = opts.independentGrading
      ? { wagers: deduped, matched: 0 }
      : applyGradedOutcomes(deduped, parseGradedOutcomes(captures.today.rows));
    return {
      // Stub rows so brand-new wager customers are searchable by id/agent
      // within one tick; enrichment arrives with the next full run.
      customers: buildStubCustomers(wagers),
      subnets: [],
      wagers,
      gradedWagers: [],
      streamCount: streamWagers.length,
      pendingCount: pendingWagers.length,
      gradedMatched: matched,
    };
  }
  const [roster, treeNodes, sources, streamWagers, pendingWagers] =
    await Promise.all([
      loadRoster(),
      loadTreeNodes(),
      loadCustomerPatternSources(),
      loadStreamWagers(opts.windowDays ?? 7),
      loadPendingWagers(),
    ]);
  const snapshot = buildCustomerPatternsSnapshot(sources, {
    windowDays: 30,
    generatedAt: new Date().toISOString(),
  });
  const { customers, subnets } = buildLedgerCustomers({
    roster,
    snapshot,
    treeNodes,
  });
  const deduped = dedupeLedgerWagers(streamWagers, pendingWagers);
  const { wagers, matched } = applyGradedOutcomes(
    deduped,
    pairOutcomes(captures),
  );
  const agentById = indexRosterAgents(roster);
  const gradedWagers = buildGradedWagers(mergedRowsFor(captures), agentById);
  return {
    customers,
    subnets,
    wagers,
    gradedWagers,
    streamCount: streamWagers.length,
    pendingCount: pendingWagers.length,
    gradedMatched: matched,
  };
}

/**
 * Minimal stub rows for wager-only ticks: a customer seen only in the
 * wager stream still becomes searchable by id/agent immediately (the DO
 * upsert COALESCEs enrichment fields, so stubs never erase pattern data).
 * All measured fields stay null — honest absence, not zeros.
 */
export function buildStubCustomers(
  wagers: readonly LedgerWagerRow[],
): LedgerCustomerRow[] {
  const byId = new Map<string, LedgerCustomerRow>();
  for (const w of wagers) {
    const rawId = w.customerId?.trim() ?? "";
    if (rawId === "" || rawId.toUpperCase().startsWith("SYNTH")) continue;
    const key = rawId.toUpperCase();
    const existing = byId.get(key);
    if (existing) continue;
    byId.set(key, {
      customerId: ledgerCustomerId(rawId),
      agentId: w.agentId,
      masterAgentId: null,
      venues: [],
      styles: [],
      sharpAxisScore: null,
      volumeAxisScore: null,
      clvBps: null,
      betCount: null,
      handleUsd: null,
      netUsd: null,
      holdPct: null,
      liveSharePct: null,
      topSports: [],
      topSubSports: [],
      topMarkets: [],
      ringClusterId: null,
      delaySec: null,
      lastBetAt: null,
    });
  }
  return [...byId.values()].sort((a, b) =>
    a.customerId.localeCompare(b.customerId),
  );
}

/**
 * POST one ledger batch and REQUIRE an explicit `{ok:true}` acknowledgement.
 * An HTTP 200 with an HTML body (e.g. a mis-scoped Cloudflare Access
 * sign-in page intercepting the path) is a failure, never a silent success.
 */
export async function postLedgerBatch(
  token: string,
  body: Record<string, unknown>,
  opts: {
    readonly endpoint?: string;
    readonly fetchImpl?: typeof fetch;
  } = {},
): Promise<
  { readonly ok: true; readonly stats?: unknown } & Record<string, unknown>
> {
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(opts.endpoint ?? LEDGER_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `ledger upsert failed HTTP ${res.status}: ${text.slice(0, 300)}`,
    );
  }
  let json: { ok?: unknown; stats?: unknown } | null = null;
  try {
    json = JSON.parse(text) as { ok?: unknown; stats?: unknown };
  } catch {
    json = null;
  }
  if (json === null || json.ok !== true) {
    throw new Error(
      `ledger upsert not acknowledged (HTTP ${res.status}, possible Access HTML intercept): ${text.slice(0, 300)}`,
    );
  }
  return json as { ok: true; stats?: unknown } & Record<string, unknown>;
}

const LEDGER_PRUNE_URL =
  process.env["BOOK_LEDGER_PRUNE_URL"]?.trim() ||
  LEDGER_URL.replace(/\/upsert$/, "/prune");

/** `--flag=N` and `--flag N` forms; NaN when invalid (caller validates). */
export function parseIntFlag(
  args: readonly string[],
  flag: string,
  fallback: number,
): number {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith(`${flag}=`)) return Number(arg.slice(flag.length + 1));
    if (arg === flag) return Number(args[i + 1]);
  }
  return fallback;
}

/** Both arrays are in buildGradedWagers ticket order. A lost checkpoint
 * replays the upserts, while a failed acknowledgement never moves it. */
export function changedGradedTickets(
  current: readonly LedgerGradedRow[],
  prior: readonly LedgerGradedRow[],
  priorEventLabelsPublished = true,
) {
  let index = 0;
  return current.filter((ticket) => {
    while (
      index < prior.length &&
      prior[index]!.ticketNumber.localeCompare(ticket.ticketNumber) < 0
    )
      index++;
    const before = prior[index];
    // Re-parsing old source files with today's parser invents a previous
    // label even when that field was never sent to the ledger.
    return (
      (!priorEventLabelsPublished && ticket.eventLabel !== null) ||
      !before ||
      before.ticketNumber !== ticket.ticketNumber ||
      JSON.stringify(before) !== JSON.stringify(ticket)
    );
  });
}

export async function publishGradedTickets(
  batchId: string,
  rows: readonly LedgerGradedRow[],
  receipt: GradingReceipt | undefined,
  post: (body: Record<string, unknown>) => Promise<Record<string, unknown>>,
) {
  const batches = Math.max(
    Math.ceil(rows.length / BATCH_SIZE),
    receipt ? 1 : 0,
  );
  for (let i = 0; i < batches; i++) {
    const final = i === batches - 1 && receipt !== undefined;
    const reply = await post({
      batchId,
      customers: [],
      subnets: [],
      wagers: [],
      gradedWagers: rows.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE),
      ...(final ? { gradingReceipt: receipt } : {}),
    });
    if (final) verifyGradingReceipt(receipt, batchId, reply.gradingReceipt);
  }
  return batches;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const wagersOnly = args.includes("--wagers-only");
  const full = args.includes("--full");
  const windowDays = parseLedgerWindowDays(args, wagersOnly ? 1 : 7);
  if (!Number.isInteger(windowDays) || windowDays <= 0) {
    console.error("error: --window-days must be a positive integer");
    process.exit(2);
  }
  const pruneOnly = args.includes("--prune-only");
  const gradedOnly = args.includes("--graded-only");
  const refreshGrading = args.includes("--refresh-grading");
  if (refreshGrading && (!wagersOnly || full || pruneOnly || gradedOnly)) {
    console.error(
      "error: --refresh-grading requires an incremental wagers-only tick",
    );
    process.exit(2);
  }
  if (gradedOnly && (wagersOnly || pruneOnly)) {
    console.error(
      "error: --graded-only cannot combine with --wagers-only/--prune-only",
    );
    process.exit(2);
  }
  const gradedRetentionDays = parseIntFlag(args, "--graded-retention-days", 90);
  if (
    !Number.isInteger(gradedRetentionDays) ||
    gradedRetentionDays < 30 ||
    gradedRetentionDays > 720
  ) {
    console.error("error: --graded-retention-days out of range (30..720)");
    process.exit(2);
  }
  const wagerRetentionDays = parseIntFlag(args, "--wager-retention-days", 30);
  const stubRetentionDays = parseIntFlag(args, "--stub-retention-days", 90);
  if (
    !Number.isInteger(wagerRetentionDays) ||
    wagerRetentionDays < 7 ||
    wagerRetentionDays > 365 ||
    !Number.isInteger(stubRetentionDays) ||
    stubRetentionDays < 30 ||
    stubRetentionDays > 720
  ) {
    console.error(
      "error: retention out of range (wagers 7..365d, stubs 30..720d)",
    );
    process.exit(2);
  }
  try {
    if (pruneOnly) {
      if (dryRun) {
        console.log(
          JSON.stringify(
            {
              mode: "dry-run",
              pruneOnly: true,
              wagerRetentionDays,
              stubRetentionDays,
            },
            null,
            2,
          ),
        );
        return;
      }
      const pruneToken = await resolveLedgerToken();
      if (pruneToken === null) {
        throw new Error(
          "LEDGER_WRITE_TOKEN unresolved (env LEDGER_WRITE_TOKEN unset and Bun.secrets bookdeskops-mcp/LEDGER_WRITE_TOKEN unavailable)",
        );
      }
      const pruneResult = await postLedgerBatch(
        pruneToken,
        { wagerRetentionDays, stubRetentionDays, gradedRetentionDays },
        { endpoint: LEDGER_PRUNE_URL },
      );
      console.log(
        JSON.stringify(
          {
            mode: "prune-only",
            wagerRetentionDays,
            stubRetentionDays,
            gradedRetentionDays,
            wagersDeleted: pruneResult["wagersDeleted"] ?? null,
            stubCustomersDeleted: pruneResult["stubCustomersDeleted"] ?? null,
            gradedDeleted: pruneResult["gradedDeleted"] ?? null,
            stats: pruneResult["stats"] ?? null,
          },
          null,
          2,
        ),
      );
      return;
    }
    const live = refreshGrading
      ? await refreshLedgerReports().catch((error: unknown) => {
          const code =
            error instanceof Error &&
            /^ERR_LEDGER_GRADING_[A-Z0-9_]+$/.test(error.message)
              ? error.message
              : "ERR_LEDGER_GRADING_CAPTURE";
          if (dryRun) throw new Error(code);
          console.error(
            JSON.stringify({ event: "grading_refresh_failed", code }),
          );
          return null;
        })
      : null;
    const captures =
      live?.captures ??
      (refreshGrading
        ? await readVerifiedReports(REPO_ROOT)
        : await readGradedPair(REPO_ROOT));
    const payload = await buildLedgerPayload({
      captures,
      independentGrading: refreshGrading,
      windowDays,
      wagersOnly: wagersOnly && !full,
      gradedOnly,
    });
    let gradingReceipt: GradingReceipt | undefined;
    let gradedTickets = payload.gradedWagers;
    if (live) {
      const roster = await loadRoster();
      const agents = indexRosterAgents(roster);
      const current = buildGradedWagers(live.report.rows, agents);
      gradingReceipt = buildGradingReceipt(live, current.length);
      const previous = await readVerifiedReports(REPO_ROOT).catch(() => null);
      const prior = previous
        ? normalizeGradingReport(
            previous.today.rows.concat(previous.scheduled.rows),
          )
        : null;
      gradedTickets = prior
        ? changedGradedTickets(
            current,
            buildGradedWagers(prior.rows, agents),
            previous?.eventLabelsPublished === true,
          )
        : current;
    }
    const summary = {
      mode: dryRun ? "dry-run" : "publish",
      wagersOnly: wagersOnly && !full,
      gradedOnly,
      windowDays,
      gradedRows: gradedTickets.length,
      ...(refreshGrading
        ? { gradingReceipt: gradingReceipt ?? null, gradingDegraded: !live }
        : {}),
      customers: payload.customers.length,
      subnets: payload.subnets.length,
      wagers: payload.wagers.length,
      streamWagers: payload.streamCount,
      pendingWagers: payload.pendingCount,
      liveWagers: payload.wagers.filter((w) => w.source === "live").length,
      pendingWagersInLedger: payload.wagers.filter(
        (w) => w.source === "pending",
      ).length,
      gradedMatched: payload.gradedMatched,
      fillRates: {
        period:
          payload.wagers.length === 0
            ? 0
            : payload.wagers.filter((w) => w.period !== null).length /
              payload.wagers.length,
        line:
          payload.wagers.length === 0
            ? 0
            : payload.wagers.filter((w) => w.line !== null).length /
              payload.wagers.length,
        price:
          payload.wagers.length === 0
            ? 0
            : payload.wagers.filter((w) => w.price !== null).length /
              payload.wagers.length,
      },
    };
    if (dryRun) {
      console.log(
        JSON.stringify(
          {
            ...summary,
            archivePreview: [
              captures.today.descriptor,
              captures.scheduled.descriptor,
            ],
          },
          null,
          2,
        ),
      );
      return;
    }
    const token = await resolveLedgerToken();
    if (token === null) {
      throw new Error(
        "LEDGER_WRITE_TOKEN unresolved (env LEDGER_WRITE_TOKEN unset and Bun.secrets bookdeskops-mcp/LEDGER_WRITE_TOKEN unavailable)",
      );
    }
    const batchId = crypto.randomUUID();
    const archive = await archiveGradedPair(
      captures,
      batchId,
      gradedOnly ? "graded-only" : wagersOnly && !full ? "wagers-only" : "full",
    );
    console.error(
      JSON.stringify({
        event: "graded_archive_verified",
        batchId,
        key: archive.key,
        sha256: archive.sha256,
      }),
    );
    let customerBatches = 0;
    for (let i = 0; i < payload.customers.length; i += BATCH_SIZE) {
      const slice = payload.customers.slice(i, i + BATCH_SIZE);
      const ids = new Set(slice.map((c) => c.customerId.toUpperCase()));
      const sliceSubnets = payload.subnets.filter((s) =>
        ids.has(s.customerId.toUpperCase()),
      );
      await postLedgerBatch(token, {
        batchId,
        customers: slice,
        subnets: sliceSubnets,
        wagers: [],
      });
      customerBatches += 1;
    }
    let wagerBatches = 0;
    for (let i = 0; i < payload.wagers.length; i += BATCH_SIZE) {
      await postLedgerBatch(token, {
        batchId,
        customers: [],
        subnets: [],
        wagers: payload.wagers.slice(i, i + BATCH_SIZE),
      });
      wagerBatches += 1;
    }
    const gradedBatches = await publishGradedTickets(
      batchId,
      gradedTickets,
      gradingReceipt,
      (body) => postLedgerBatch(token, body),
    );
    if (live && gradingReceipt)
      await retainLedgerReports(REPO_ROOT, captures, {
        batchId,
        receipt: gradingReceipt,
      });
    if (refreshGrading && !live) process.exitCode = 1;
    // Retention pruning rides along on full runs only (the 15-minute
    // wagers-only tick never prunes). Fail-soft: upserts already landed.
    let prune: Record<string, unknown> | null = null;
    if (!gradedOnly && (!wagersOnly || full)) {
      try {
        const pruneResult = await postLedgerBatch(
          token,
          { wagerRetentionDays, stubRetentionDays, gradedRetentionDays },
          { endpoint: LEDGER_PRUNE_URL },
        );
        prune = {
          wagersDeleted: pruneResult["wagersDeleted"] ?? null,
          stubCustomersDeleted: pruneResult["stubCustomersDeleted"] ?? null,
          gradedDeleted: pruneResult["gradedDeleted"] ?? null,
        };
      } catch (err) {
        prune = {
          error: (err instanceof Error ? err.message : String(err)).slice(
            0,
            300,
          ),
        };
        console.error(
          JSON.stringify({
            event: "book_ledger_prune_warning",
            error: String(err instanceof Error ? err.message : err).slice(
              0,
              300,
            ),
          }),
        );
      }
    }
    console.log(
      JSON.stringify(
        {
          ...summary,
          batchId,
          archive,
          customerBatches,
          wagerBatches,
          gradedBatches,
          prune,
        },
        null,
        2,
      ),
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
