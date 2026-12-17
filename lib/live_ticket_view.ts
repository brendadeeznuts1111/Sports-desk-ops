/**
 * @file live_ticket_view.ts
 * @description PII-free projection of a `getBetTicker` wager for CLIs, JSON responses and
 * dashboards. The parser's `LiveWager` keeps the wire's field names and raw leg line; this view
 * is the stable public shape: ticket id as a string, channel as `source`/`product`, desk-zone
 * ISO time, and legs split into `eventName` / `period` / `market` / `selection` / `price`.
 *
 * Customer logins, customer ids and agent logins never cross this boundary. `writer` is always
 * `null`; `product` carries the channel that `TicketWriter` named.
 */

import {
  wagerTypeCodeMeta,
  writerChannelOf,
  writerGroupOf,
  type WriterChannelCode,
  type WriterGroup,
} from "@sportsdesk-ops/contracts";

import { periodCode, wagerTypeLabel } from "./bet_ticker_labels.ts";
import { portalWallClockIso } from "./gslive_manager_deeplink_sidecar.ts";
import { setTicketInternal } from "./ticket_internal.ts";
import {
  toLiveWager,
  type LiveWager,
  type LiveWagerLeg,
} from "./live_wagers.ts";

export interface NormalizedTicketLeg {
  /** 1-based position in the ticket. */
  readonly index: number;
  readonly sport: string;
  readonly eventName: string;
  /** Canonical period code (`Game`, `1H`, `2Q`, …) from the client `typePeriod` map. */
  readonly period: string;
  readonly market: string;
  /** The pick with the American price removed: `"Los Angeles Rams"`. */
  readonly selection: string;
  /** `"-140"`; `null` when the line carried no price. */
  readonly price: string | null;
  readonly live: boolean;
  readonly gameNumber: string | null;
}

export interface NormalizedTicket {
  /** Ticket ids are identifiers, not quantities; keep them as strings. */
  readonly wagerNumber: string;
  /** `GSLIVE`, `GSBUILDER`, `INTERNET`, `ALERT`, … from `TicketWriter`. */
  readonly product: string;
  readonly wagerType: string;
  readonly wagerTypeLabel: string;
  /** Canonical wire codename (`Spread`), separate from raw code and alias. */
  readonly wagerTypeCodename: string;
  /** Legacy/report alias (`Straight` for `S`); `—` when none is documented. */
  readonly wagerTypeAlias: string;
  /** Leg-level shortcode (`spread`, `money`, …). */
  readonly wagerTypeShortcode: string;
  readonly phase: "live" | "pregame";
  readonly live: boolean;
  readonly vip: boolean;
  /** Dollars, as printed by the portal. */
  readonly stake: number;
  readonly toWin: number;
  /** Volume override; `null` when the wire volume equals the stake. */
  readonly volume: number | null;
  /** Portal wall-clock converted from the desk zone (`America/Chicago`). */
  readonly insertedAt: string | null;
  /** `P.G319747616` — the game code line, safe to keep and useful for joins. */
  readonly descCode: string | null;
  /** Always `null`: agent/writer identity is not part of the public view. */
  readonly writer: null;
  readonly ticketWriter: string;
  readonly legs: readonly NormalizedTicketLeg[];
  /** Trimmed `TicketWriter` channel (`Internet`, `GSLIVE`, …). */
  readonly source: string;
  /** Exact SSOT channel code derived from TicketWriter; null when the token is unknown. */
  readonly channel: WriterChannelCode | null;
  /** Writer family (six-bucket desk pill) derived from TicketWriter. */
  readonly writerGroup: WriterGroup;
  readonly provenance: {
    readonly file: string | null;
    readonly capturedAt: string | null;
    /** Artifact `source` (capture operation), not the channel. */
    readonly source: string;
  };
}

export interface NormalizedTicketMeta {
  /** Artifact the row came from (`--file`), for provenance. */
  readonly file?: string | null;
  /** Artifact `source`; defaults to `unlabelled`. */
  readonly source?: string;
  /** Artifact `observedAt`; defaults to `null`. */
  readonly capturedAt?: string | null;
}

const AMERICAN_PRICE = /\s([+-]\d+)$/;

/** `"Los Angeles Rams -140"` → `{ selection: "Los Angeles Rams", price: "-140" }`. */
export function splitPickPrice(pick: string): {
  selection: string;
  price: string | null;
} {
  const trimmed = pick.trim();
  const match = AMERICAN_PRICE.exec(trimmed);
  if (match === null || match.index === 0) {
    return { selection: trimmed, price: null };
  }
  return {
    selection: trimmed.slice(0, match.index).trim(),
    price: match[1] ?? null,
  };
}

export function normalizeLeg(
  leg: LiveWagerLeg,
  index: number,
): NormalizedTicketLeg {
  const { selection, price } = splitPickPrice(leg.pick);
  return {
    index,
    sport: leg.sport,
    eventName: leg.game,
    period: periodCode(leg.period),
    market: leg.market,
    selection,
    price,
    live: leg.live,
    gameNumber: leg.gameNumber,
  };
}

function isLiveWager(
  value: LiveWager | Record<string, unknown>,
): value is LiveWager {
  const candidate = value as Partial<LiveWager>;
  return (
    typeof candidate.wagerNumber === "number" && Array.isArray(candidate.legs)
  );
}

/**
 * Accepts a raw `LIST` row or an already-parsed `LiveWager`.
 *
 *   normalizeTicket(fixture[0], { file: "tests/fixtures/live-wagers-list-sample.json" })
 */
export function normalizeTicket(
  input: LiveWager | Record<string, unknown>,
  meta: NormalizedTicketMeta = {},
): NormalizedTicket {
  const wager = isLiveWager(input) ? input : toLiveWager(input);
  const ticketWriter = wager.ticketWriter.trim();
  const wagerTypeMeta = wagerTypeCodeMeta(wager.wagerType);
  const view: NormalizedTicket = {
    wagerNumber: String(wager.wagerNumber),
    product: ticketWriter === "" ? "OTHER" : ticketWriter.toUpperCase(),
    wagerType: wager.wagerType,
    wagerTypeLabel: wagerTypeLabel(wager.wagerType),
    wagerTypeCodename: wagerTypeMeta.codename,
    wagerTypeAlias: wagerTypeMeta.alias,
    wagerTypeShortcode: wagerTypeMeta.shortcode,
    phase: wager.live ? "live" : "pregame",
    live: wager.live,
    vip: wager.vip,
    stake: wager.amountWagered,
    toWin: wager.toWinAmount,
    volume: wager.volumeDiffers ? wager.volumeAmount : null,
    insertedAt: portalWallClockIso(wager.insertedAt),
    descCode: wager.descCode,
    writer: null,
    ticketWriter,
    legs: wager.legs.map((leg, index) => normalizeLeg(leg, index + 1)),
    source: ticketWriter === "" ? "OTHER" : ticketWriter,
    channel: writerChannelOf(ticketWriter),
    writerGroup: writerGroupOf(ticketWriter),
    provenance: {
      file: meta.file ?? null,
      capturedAt: meta.capturedAt ?? null,
      source: meta.source ?? "unlabelled",
    },
  };
  setTicketInternal(view, {
    customer: wager.login || wager.customerId,
    agent: wager.agentLogin || wager.agentId,
  });
  return view;
}

/**
 * Wire fields `toSafeJson` keeps. Everything else (`CustomerID`, `Login`, `AgentID`,
 * `AgentLogin`, and any future identity column) is dropped by construction rather than by a
 * denylist, so a new column cannot leak by omission.
 */
const SAFE_ROW_FIELDS = [
  "WagerNumber",
  "WagerType",
  "AmountWagered",
  "ToWinAmount",
  "VolumeAmount",
  "InsertDateTime",
  "ShortDesc",
  "VIP",
  "WagerStatus",
] as const;

/** Public ticket fields shared by the JSON and HTML projections; identities are absent. */
const SAFE_TICKET_FIELDS = [
  "wagerNumber",
  "product",
  "source",
  "channel",
  "writerGroup",
  "wagerType",
  "wagerTypeLabel",
  "wagerTypeCodename",
  "wagerTypeAlias",
  "wagerTypeShortcode",
  "ticketStructure",
  "phase",
  "live",
  "vip",
  "stake",
  "toWin",
  "volume",
  "insertedAt",
  "descCode",
  "writer",
  "legs",
  "timeOnly",
  "amountSource",
  "provenance",
] as const;

/** Raw `LIST` row → the same row without customer, agent or login identifiers. */
export function toSafeJson(
  row: Record<string, unknown>,
): Record<string, unknown> {
  if (
    !Object.hasOwn(row, "WagerNumber") &&
    typeof row.wagerNumber === "string"
  ) {
    const safe: Record<string, unknown> = {};
    for (const key of SAFE_TICKET_FIELDS) {
      if (Object.hasOwn(row, key)) safe[key] = row[key];
    }
    return safe;
  }
  const safe: Record<string, unknown> = {};
  for (const key of SAFE_ROW_FIELDS) {
    if (Object.hasOwn(row, key)) safe[key] = row[key];
  }
  return safe;
}

export interface DupeTicketLeg {
  readonly sport?: string;
  readonly eventName?: string;
  readonly period?: string;
  readonly market?: string;
  readonly selection?: string;
  readonly price?: string | null;
}

/** The minimal ticket shape the duplicate detector reads; a normalized ticket fits. */
export interface DupeTicket {
  readonly wagerNumber: string;
  readonly wagerType: string;
  readonly source?: string;
  readonly descCode?: string | null;
  readonly legs: readonly DupeTicketLeg[];
}

export interface DupePair {
  /** Game/code line shared by the group; different games never pair. */
  readonly descCode: string | null;
  /** Order-independent leg signature shared by every ticket in the group. */
  readonly legSignature: string;
  /** Distinct ticket ids, sorted. */
  readonly wagerNumbers: readonly string[];
  /** `P`, `M`, … present in the group (the portal's P/M duplicate pairs are the common case). */
  readonly wagerTypes: readonly string[];
}

function legSignature(ticket: DupeTicket): string {
  return ticket.legs
    .map((leg) =>
      [
        leg.sport ?? "",
        leg.eventName ?? "",
        leg.period ?? "",
        leg.market ?? "",
        leg.selection ?? "",
        leg.price ?? "",
      ].join("\u0001"),
    )
    .sort()
    .join("\u0002");
}

/**
 * Groups tickets that carry the same game code and the same legs under different ticket ids.
 * A P ticket and an M ticket on the same selections are the usual pair; the caller can narrow
 * on `wagerTypes`. `ALERT` mirrors and `BLOCKED` sentinels are skipped: they repeat another
 * ticket's legs instead of creating one. Including `descCode` keeps two customers' identical
 * selection on different games from being flagged. Tickets with no legs are ignored, and a
 * repeated id never forms a group by itself.
 */
export function findDupePairs(
  tickets: readonly DupeTicket[],
): readonly DupePair[] {
  const groups = new Map<
    string,
    { descCode: string | null; legSignature: string; tickets: DupeTicket[] }
  >();
  for (const ticket of tickets) {
    if (ticket.legs.length === 0) continue;
    const source = (ticket.source ?? "").toUpperCase();
    if (source === "ALERT" || source === "BLOCKED") continue;
    // JSON `descCode` is `P.G319747616`; the HTML parser already stores digits only.
    const descCode =
      ticket.descCode?.match(/(\d{6,})/)?.[1] ?? ticket.descCode ?? null;
    const signature = legSignature(ticket);
    const groupKey = `${descCode ?? ""}\u0003${signature}`;
    const group = groups.get(groupKey);
    if (group === undefined) {
      groups.set(groupKey, {
        descCode,
        legSignature: signature,
        tickets: [ticket],
      });
    } else {
      group.tickets.push(ticket);
    }
  }
  const pairs: DupePair[] = [];
  for (const group of groups.values()) {
    const wagerNumbers = [
      ...new Set(group.tickets.map((t) => t.wagerNumber)),
    ].sort();
    if (wagerNumbers.length < 2) continue;
    pairs.push({
      descCode: group.descCode,
      legSignature: group.legSignature,
      wagerNumbers,
      wagerTypes: [...new Set(group.tickets.map((t) => t.wagerType))].sort(),
    });
  }
  return pairs;
}
