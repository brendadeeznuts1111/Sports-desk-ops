/**
 * @file lib/customer_source_rows.ts
 * @description Customer rows synthesized from live artifacts, for ids the book does not carry.
 *
 * Two fallbacks: a harvested 24h live profile (`reports/harvested-live-profiles.json`) and the
 * open wager capture (`data/live-wagers.json`). Only fields the artifact actually measured are
 * mapped. An absent aggregate stays absent — never 0 — and `provenance` names the artifact, so a
 * consumer can label "not measured" instead of rendering it as a real zero.
 */

import type {
  CustomerRow,
  PositionRow,
  TicketRow,
} from "./customer_profile.ts";
import { ticketWriterDisposition } from "./live_writer_policy.ts";
import { positionIdentity } from "./position_identity.ts";
import { isF402VipFlag } from "./f402_vip_flag.ts";
import {
  ERR_SD_JOIN_CUSTOMER_CONFLICT,
  WagerIntegrityError,
  joinPendingToGSLiveTicker,
  liveIdentifier,
} from "./wager_integrity.ts";
import { extractRotationFromText } from "./rotation_normalizer.ts";
import { usdFromWireCents } from "./wire_money.ts";
import { asRecord as asRow } from "./json_fetch.ts";
import { finiteNumberOrNull as finite } from "./number_math.ts";
import { trimmedTextOrNull as text } from "./shared_primitives.ts";

type JsonRow = Record<string, unknown>;

const rowsOf = (value: unknown): readonly JsonRow[] =>
  Array.isArray(value)
    ? value.filter((row): row is JsonRow => asRow(row) !== null)
    : [];

/**
 * Rows of a live-wagers capture. The capture writes `{ LIST: [...] }`; a bare array and the older
 * `{ wagers: [...] }` shape are still accepted so a stale artifact does not read as "no rows".
 */
export function liveWagerRows(raw: unknown): readonly JsonRow[] {
  const direct = rowsOf(raw);
  if (direct.length > 0) return direct;
  const doc = asRow(raw);
  if (!doc) return [];
  for (const key of ["LIST", "wagers"]) {
    const rows = rowsOf(doc[key]);
    if (rows.length > 0) return rows;
  }
  return [];
}

const liveAliases = {
  owner: ["CustomerID", "customerID", "customerId"],
  writer: ["TicketWriter", "ticketWriter"],
  ticker: ["WagerNumber", "wagerNumber"],
  pending: ["ticketNumber", "ticket_number", "TicketNumber"],
} as const;

/** Use the same evidence for joining and projecting. Ticket IDs are opaque. */
function readLiveAlias(
  row: JsonRow,
  field: keyof typeof liveAliases,
): string | null {
  let found: string | null = null;
  for (const key of liveAliases[field]) {
    const value =
      field === "writer" ? text(row[key]) : liveIdentifier(row[key]);
    if (value === null) continue;
    if (found === null) {
      found = value;
      continue;
    }
    const matches =
      field === "owner" || field === "writer"
        ? found.toUpperCase() === value.toUpperCase()
        : found === value;
    if (!matches) {
      throw new WagerIntegrityError(
        ERR_SD_JOIN_CUSTOMER_CONFLICT,
        `Conflicting ${field} aliases`,
      );
    }
  }
  return found;
}

function liveWagerWriter(row: JsonRow): string | null {
  return readLiveAlias(row, "writer");
}

/** A login can group an unmatched row, but cannot verify a shared ticket's owner. */
export function liveWagerCustomerId(row: JsonRow): string | null {
  const id = readLiveAlias(row, "owner") ?? text(row.Login) ?? text(row.login);
  return id?.toUpperCase() ?? null;
}

/** The wire sometimes serializes integer cents as text with a zero fractional part. */
function wireCents(value: unknown): number | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[+-]?\d+(?:\.0+)?$/.test(trimmed)) return null;
    value = Number(trimmed);
  }
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : null;
}

/** Count all observed book rows, using the same writer and owner as the positions. */
export function liveChannelEvidence(raw: unknown) {
  const writerExclusions = { alert: 0, blocked: 0 };
  const channelEvidence = new Map<
    string,
    Record<string, { n: number; riskUsd: number }>
  >();
  for (const row of liveWagerRows(raw)) {
    const writer = liveWagerWriter(row) ?? "unknown";
    const disposition = ticketWriterDisposition(writer);
    if (disposition !== "book") {
      writerExclusions[disposition]++;
      continue;
    }
    const customerId = liveWagerCustomerId(row);
    if (customerId === null) continue;
    const cents = wireCents(row.AmountWagered) ?? wireCents(row.amountWagered);
    const byWriter = channelEvidence.get(customerId) ?? Object.create(null);
    const bucket = byWriter[writer] ?? { n: 0, riskUsd: 0 };
    bucket.n++;
    if (cents !== null && cents > 0) bucket.riskUsd += usdFromWireCents(cents);
    byWriter[writer] = bucket;
    channelEvidence.set(customerId, byWriter);
  }
  return { channelEvidence, writerExclusions };
}

/** A sample wager from a harvested profile: stake and net are measured, the win amount is not. */
function harvestedTicket(value: unknown): TicketRow | null {
  const wager = asRow(value);
  if (!wager) return null;
  const net = finite(wager.netUsd);
  const risk = finite(wager.stakeUsd);
  const league = text(wager.sport);
  const market = text(wager.market);
  const selection = text(wager.line);
  const placedAt = text(wager.time);
  // net > 0 settled a win, net < 0 a loss; net === 0 is a push and stays unlabelled rather than
  // being counted as a settled non-win.
  const result =
    net === null ? null : net > 0 ? "WIN" : net < 0 ? "LOSS" : null;
  return {
    ...(league === null ? {} : { league }),
    ...(market === null ? {} : { market }),
    ...(selection === null ? {} : { selection }),
    ...(risk === null ? {} : { risk_usd: risk }),
    ...(net === null ? {} : { net_usd: net }),
    ...(result === null ? {} : { result }),
    ...(placedAt === null ? {} : { placed_at: placedAt }),
  };
}

/** An open ticket from the live wagers capture; it is unsettled by definition, so it carries no result. */
function liveTicket(row: JsonRow): TicketRow {
  const risk = wireCents(row.AmountWagered) ?? wireCents(row.amountWagered);
  const toWin = wireCents(row.ToWinAmount) ?? wireCents(row.toWinAmount);
  const ticket = readLiveAlias(row, "ticker");
  const rawNumber = finite(row.WagerNumber) ?? finite(row.wagerNumber);
  const number =
    rawNumber !== null && String(rawNumber) === ticket ? rawNumber : ticket;
  const writer = liveWagerWriter(row);
  const placedAt = text(row.InsertDateTime) ?? text(row.insertedAt);
  const selection = text(row.ShortDesc) ?? text(row.shortDesc);
  return {
    ...(number === null ? {} : { wager_number: number }),
    ...(risk === null ? {} : { risk_usd: usdFromWireCents(risk) }),
    ...(toWin === null ? {} : { win_usd: usdFromWireCents(toWin) }),
    ...(selection === null ? {} : { selection }),
    ...(writer === null ? {} : { channel: writer }),
    ...(placedAt === null ? {} : { placed_at: placedAt }),
  };
}

function sportOfDescription(description: string | null): string | null {
  if (description === null) return null;
  if (/basketball/i.test(description)) return "Basketball";
  if (/hockey/i.test(description)) return "Hockey";
  if (/soccer/i.test(description)) return "Soccer";
  if (/football/i.test(description)) return "Football";
  return null;
}

/** One harvested open position. The harvester stores USD already; do not divide again. */
function harvestedPosition(value: unknown): PositionRow | null {
  const position = asRow(value);
  if (!position) return null;
  const ticket = text(position.ticketNumber);
  const number = text(position.wagerNumber);
  const sport = text(position.sport);
  const market = text(position.wagerType);
  const selection = text(position.description);
  const risk = finite(position.riskUsd);
  const toWin = finite(position.toWinUsd);
  const placedAt = text(position.placedAtIso);
  const writer = text(position.writer);
  const source = text(position.source);
  return {
    ...(ticket === null ? {} : { ticket_number: ticket }),
    ...(number === null ? {} : { wager_number: number }),
    ...(sport === null ? {} : { sport }),
    ...(market === null ? {} : { market }),
    ...(selection === null ? {} : { selection }),
    ...(risk === null ? {} : { risk_usd: risk }),
    ...(toWin === null ? {} : { to_win_usd: toWin }),
    ...(placedAt === null ? {} : { placed_at: placedAt }),
    ...(writer === null ? {} : { writer }),
    status: "open",
    ...(source === null ? {} : { source }),
  };
}

/** One open position from a live-wagers capture row. `AmountWagered`/`ToWinAmount` are wire cents. */
function livePosition(row: JsonRow): PositionRow | null {
  const writer = liveWagerWriter(row);
  if (ticketWriterDisposition(writer) !== "book") {
    return null;
  }
  const risk = wireCents(row.AmountWagered) ?? wireCents(row.amountWagered);
  const toWin = wireCents(row.ToWinAmount) ?? wireCents(row.toWinAmount);
  const number = readLiveAlias(row, "ticker");
  const placedAt = text(row.InsertDateTime) ?? text(row.insertedAt);
  const selection = text(row.ShortDesc) ?? text(row.shortDesc);
  const sport = sportOfDescription(selection);
  const market = text(row.WagerType) ?? text(row.wagerType);
  const vip = isF402VipFlag(row.VIP) || isF402VipFlag(row.vip);
  const rotation =
    selection === null
      ? null
      : (extractRotationFromText(selection)?.canonicalRotationKey ?? null);
  const legs =
    selection === null
      ? null
      : Math.max(1, (selection.match(/#\d+/g) ?? []).length);
  return {
    ...(number === null ? {} : { wager_number: number }),
    ...(sport === null ? {} : { sport }),
    ...(market === null ? {} : { market }),
    ...(selection === null ? {} : { selection }),
    ...(risk === null ? {} : { risk_usd: usdFromWireCents(risk) }),
    ...(toWin === null ? {} : { to_win_usd: usdFromWireCents(toWin) }),
    ...(writer === null ? {} : { writer }),
    ...(vip ? { vip } : {}),
    ...(rotation === null ? {} : { rotation }),
    ...(legs === null ? {} : { legs }),
    ...(placedAt === null ? {} : { placed_at: placedAt }),
    status: "open",
    source: "live-wagers",
  };
}

/**
 * Map one harvested profile. `ltvUsd` is the DOD6 lifetime net, `dodClvBps` is null when CLV was
 * never measured, and the harvester publishes no lifetime volume — that field is left absent
 * rather than guessed from net.
 */
export function customerRowFromHarvestedProfile(
  value: unknown,
): CustomerRow | null {
  const profile = asRow(value);
  if (!profile) return null;
  const id = text(profile.id) ?? text(profile.canonicalId);
  if (id === null) return null;

  const agent = text(profile.agentId);
  const masterAgent = text(profile.masterAgent);
  const net = finite(profile.ltvUsd);
  const hold = finite(profile.holdPct);
  const clv = finite(profile.dodClvBps);
  const sharp = finite(profile.dodSharpScore);
  const sampleRows = rowsOf(profile.sampleWagers);
  const positionRows = rowsOf(profile.positions);
  const tickets: TicketRow[] = [];
  for (const sample of sampleRows) {
    const ticket = harvestedTicket(sample);
    if (ticket !== null) tickets.push(ticket);
  }
  const positions: PositionRow[] = [];
  for (const value of positionRows) {
    const position = harvestedPosition(value);
    if (position !== null) positions.push(position);
  }

  return {
    customer_id: id.toUpperCase(),
    provenance: "harvested-live-profiles",
    status: "Active",
    ...(agent === null ? {} : { agent_id: agent }),
    ...(masterAgent === null ? {} : { master_agent: masterAgent }),
    ...(net === null ? {} : { lifetime_net_usd: net }),
    ...(hold === null ? {} : { hold_pct: hold }),
    ...(clv === null ? {} : { clv_bps: clv }),
    ...(sharp === null ? {} : { sharp_score: sharp }),
    recent_tickets: tickets,
    ...(positions.length === 0 ? {} : { open_positions: positions }),
  };
}

/**
 * Map the open wagers captured for one customer. The capture is a pending-ticket snapshot, so it
 * says nothing about lifetime volume or net: those fields are left absent.
 */
export function customerRowFromLiveWagers(
  customerId: string,
  rows: readonly JsonRow[],
): CustomerRow | null {
  const id = customerId.trim().toUpperCase();
  if (id === "") return null;
  const mine: JsonRow[] = [];
  for (const row of rows) {
    if (
      liveWagerCustomerId(row) === id &&
      ticketWriterDisposition(liveWagerWriter(row)) === "book"
    ) {
      mine.push(row);
    }
  }
  if (mine.length === 0) return null;

  let agent: string | null = null;
  const tickets: TicketRow[] = [];
  for (const row of mine) {
    agent ??= text(row.AgentID) ?? text(row.agentId) ?? text(row.AgentLogin);
    if (tickets.length < 10) tickets.push(liveTicket(row));
  }
  const positions = mine
    .map(livePosition)
    .filter((position): position is PositionRow => position !== null);

  return {
    customer_id: id,
    provenance: "live-wagers",
    status: "Active",
    ...(agent === null ? {} : { agent_id: agent }),
    recent_tickets: tickets,
    ...(positions.length === 0 ? {} : { open_positions: positions }),
  };
}

/**
 * Rows of the pending-ticket capture (`data/live-bets.json`). The capture writes `games`; a bare
 * array and `{ rows }` are accepted so a stale artifact does not read as "no pending wagers".
 */
export function liveBetsRows(raw: unknown): readonly JsonRow[] {
  const direct = rowsOf(raw);
  if (direct.length > 0) return direct;
  const doc = asRow(raw);
  if (!doc) return [];
  for (const key of ["games", "rows"]) {
    const rows = rowsOf(doc[key]);
    if (rows.length > 0) return rows;
  }
  return [];
}

/** Wire amounts are cents. The legacy riskUsd and toWinUsd fields already contain dollars. */
function liveBetPosition(row: JsonRow): PositionRow {
  const risk = wireCents(row.wagered) ?? wireCents(row.AmountWagered);
  const toWin =
    wireCents(row.toWin) ??
    wireCents(row.toWinAmount) ??
    wireCents(row.ToWinAmount);
  const riskUsd = risk === null ? finite(row.riskUsd) : usdFromWireCents(risk);
  const toWinUsd =
    toWin === null ? finite(row.toWinUsd) : usdFromWireCents(toWin);
  const ticket = readLiveAlias(row, "pending");
  const number = text(row.wagerNumber) ?? text(row.wager_number);
  const sport = text(row.sport);
  const market = text(row.wagerType) ?? text(row.subSport);
  const selection = text(row.description) ?? text(row.chosenTeam);
  const placedAt = text(row.acceptedAt);
  const picks = finite(row.picks);
  return {
    ...(ticket === null ? {} : { ticket_number: ticket }),
    ...(number === null ? {} : { wager_number: number }),
    ...(sport === null ? {} : { sport }),
    ...(market === null ? {} : { market }),
    ...(selection === null ? {} : { selection }),
    ...(riskUsd === null ? {} : { risk_usd: riskUsd }),
    ...(toWinUsd === null ? {} : { to_win_usd: toWinUsd }),
    ...(picks === null ? {} : { legs: Math.max(1, picks) }),
    ...(placedAt === null ? {} : { placed_at: placedAt }),
    status: "open",
    source: "live-bets",
  };
}

/** Map the pending capture for one customer. The capture is a pending snapshot, so no lifetime. */
export function customerRowFromLiveBets(
  customerId: string,
  rows: readonly JsonRow[],
): CustomerRow | null {
  const id = customerId.trim().toUpperCase();
  if (id === "") return null;
  const mine = rows.filter((row) => liveWagerCustomerId(row) === id);
  if (mine.length === 0) return null;
  let agent: string | null = null;
  const tickets: TicketRow[] = [];
  for (const row of mine) {
    const agentObj = asRow(row.agent);
    agent ??=
      text(agentObj?.id) ??
      text(agentObj?.key) ??
      text(row.agent) ??
      text(row.AgentID);
    if (tickets.length < 10) {
      const position = liveBetPosition(row);
      tickets.push({
        ...(position.wager_number === undefined
          ? {}
          : { wager_number: position.wager_number }),
        ...(position.sport === undefined ? {} : { league: position.sport }),
        ...(position.market === undefined ? {} : { market: position.market }),
        ...(position.selection === undefined
          ? {}
          : { selection: position.selection }),
        ...(position.risk_usd === undefined
          ? {}
          : { risk_usd: position.risk_usd }),
        ...(position.to_win_usd === undefined
          ? {}
          : { win_usd: position.to_win_usd }),
        ...(position.placed_at === undefined
          ? {}
          : { placed_at: position.placed_at }),
      });
    }
  }
  return {
    customer_id: id,
    provenance: "live-bets",
    status: "Active",
    ...(agent === null ? {} : { agent_id: agent }),
    recent_tickets: tickets,
    open_positions: mine.map(liveBetPosition),
  };
}

/**
 * Combine positions for one customer. The first row owns its identity and measured values
 * (including zero). A second snapshot can supply missing terms without adding the stake again.
 * The raw union keeps unkeyed rows until the profile builder counts and refuses them.
 */
export function mergeCustomerPositions(
  existing: readonly PositionRow[],
  incoming: readonly PositionRow[],
  refusals?: { nullTicket: number; nullWager: number },
): PositionRow[] {
  const positions = [...existing];
  const byKey = new Map<string, number>();
  for (const [index, position] of positions.entries()) {
    const { key } = positionIdentity(position);
    if (key !== null) byKey.set(key, index);
  }
  for (const position of incoming) {
    const { key, refusal } = positionIdentity(position);
    if (key === null) {
      if (!refusals) positions.push(position);
      else if (refusal === "null_ticket") refusals.nullTicket++;
      else refusals.nullWager++;
      continue;
    }
    const index = byKey.get(key);
    if (index === undefined) {
      byKey.set(key, positions.length);
      positions.push(position);
      continue;
    }
    // Pending wager_number is an item number, never a ticker identifier.
    const {
      wager_number: _wager,
      ticket_number: _ticket,
      source: _source,
      ...terms
    } = position;
    positions[index] = { ...terms, ...positions[index] };
  }
  return positions;
}

/**
 * Every customer that appears in either live capture, with their open positions unioned across
 * the two snapshots. This is the book-independent customer set: a ranked harvest is not required
 * for a wager to reach a profile.
 */
export function customerRowsFromLiveCaptures(
  wagersRaw: unknown,
  betsRaw: unknown,
): CustomerRow[] {
  const byId = new Map<string, CustomerRow>();
  const wagerRows = liveWagerRows(wagersRaw);
  // Check shared tickets before grouping by customer. Otherwise conflicting
  // owners land in separate groups and the disagreement is invisible.
  const tickerOwners = new Map<string, string | null>();
  const wagerIds = new Set<string>();
  for (const row of wagerRows) {
    const id = liveWagerCustomerId(row);
    if (liveWagerWriter(row)?.toUpperCase() === "GSLIVE") {
      const ticket = readLiveAlias(row, "ticker");
      if (ticket !== null) {
        const owner = readLiveAlias(row, "owner");
        tickerOwners.set(ticket, tickerOwners.has(ticket) ? null : owner);
      }
    }
    if (id !== null) wagerIds.add(id);
  }
  for (const id of wagerIds) {
    const row = customerRowFromLiveWagers(id, wagerRows);
    if (row !== null) byId.set(id, row);
  }

  const betRows = liveBetsRows(betsRaw);
  const betIds = new Set<string>();
  for (const row of betRows) {
    const id = liveWagerCustomerId(row);
    const ticket = readLiveAlias(row, "pending");
    if (ticket !== null && tickerOwners.has(ticket)) {
      const owner = tickerOwners.get(ticket);
      const customerId = readLiveAlias(row, "owner");
      if (!owner || !customerId) {
        throw new WagerIntegrityError(
          ERR_SD_JOIN_CUSTOMER_CONFLICT,
          "Missing or ambiguous GSLIVE owner",
        );
      }
      joinPendingToGSLiveTicker(
        { ticketNumber: ticket, customerId },
        { WagerNumber: ticket, customerId: owner },
      );
    }
    if (id !== null) betIds.add(id);
  }
  for (const id of betIds) {
    const pending = customerRowFromLiveBets(id, betRows);
    if (pending === null) continue;
    const existing = byId.get(id);
    if (existing === undefined) {
      byId.set(id, pending);
      continue;
    }
    const positions = mergeCustomerPositions(
      existing.open_positions ?? [],
      pending.open_positions ?? [],
    );
    const recentTickets =
      (pending.recent_tickets?.length ?? 0) > 0
        ? pending.recent_tickets
        : existing.recent_tickets;
    byId.set(id, {
      ...existing,
      ...(existing.agent_id === undefined && pending.agent_id !== undefined
        ? { agent_id: pending.agent_id }
        : {}),
      ...(recentTickets === undefined ? {} : { recent_tickets: recentTickets }),
      ...(positions.length === 0 ? {} : { open_positions: positions }),
    });
  }
  return [...byId.values()].sort((a, b) =>
    a.customer_id.localeCompare(b.customer_id),
  );
}

/**
 * Maps one `docs/backtest-4wk-cfb-nba.json` `customerLeaderboard` entry to a `CustomerRow`.
 * Notice `baselineDeskNetUsd` and `baselineHoldPct` follow desk-perspective sign conventions.
 */
export function customerRowFromBacktestEntry(
  id: string,
  entry: Record<string, unknown>,
  sourcePath: string = "docs/backtest-4wk-cfb-nba.json",
): CustomerRow | null {
  const rec = asRow(entry);
  if (!rec) return null;
  const entryIdRaw =
    text(rec.customerId) ?? text(rec.customer_id) ?? text(rec.id);
  if (entryIdRaw === null) return null;
  const entryId = entryIdRaw.toUpperCase();
  const targetId = id.trim().toUpperCase();
  const strip = (s: string) => s.replace(/_\d+$/, "");
  if (entryId !== targetId && strip(entryId) !== strip(targetId)) {
    return null;
  }

  const totalWagers =
    finite(rec.totalParlayTickets) ??
    finite(rec.totalWagers) ??
    finite(rec.tickets);
  const volume =
    finite(rec.totalParlayHandleUsd) ??
    finite(rec.totalRiskUsd) ??
    finite(rec.riskUsd) ??
    finite(rec.volumeUsd);
  const net =
    finite(rec.baselineDeskNetUsd) ?? finite(rec.netUsd) ?? finite(rec.pnlUsd);
  const hold = finite(rec.baselineHoldPct) ?? finite(rec.holdPct);
  const clv = finite(rec.avgClvBps) ?? finite(rec.clvBps);
  const sharp = finite(rec.sharpScore) ?? finite(rec.score);
  const explicitAvgBet =
    finite(rec.averageBetUsd) ??
    finite(rec.avgStakeUsd) ??
    finite(rec.avgRiskUsd);
  const avgBet =
    explicitAvgBet ??
    (volume !== null && totalWagers !== null && totalWagers > 0
      ? Math.round((volume / totalWagers) * 100) / 100
      : null);
  const agent = text(rec.agentId);
  const masterAgent = text(rec.masterAgent);
  const contextType =
    text(rec.contextType) ?? text(rec.archetype) ?? text(rec.tier);
  const lastActiveAt = text(rec.lastActiveAt);

  return {
    customer_id: entryId,
    provenance: "backtest-leaderboard",
    status: "Active",
    ...(agent === null ? {} : { agent_id: agent }),
    ...(masterAgent === null ? {} : { master_agent: masterAgent }),
    ...(contextType === null ? {} : { context_type: contextType }),
    ...(totalWagers === null ? {} : { total_wagers: totalWagers }),
    ...(volume === null ? {} : { lifetime_volume_usd: volume }),
    ...(net === null ? {} : { lifetime_net_usd: net }),
    ...(hold === null ? {} : { hold_pct: hold }),
    ...(clv === null ? {} : { clv_bps: clv }),
    ...(sharp === null ? {} : { sharp_score: sharp }),
    ...(avgBet === null ? {} : { average_bet_usd: avgBet }),
    ...(lastActiveAt === null ? {} : { last_active_at: lastActiveAt }),
    recent_tickets: [],
    backtest_source_path: sourcePath,
  } as CustomerRow;
}
