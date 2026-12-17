/**
 * @file packages/contracts/src/wager_channels.ts
 * @description Ticket-writer vocabulary in three layers, shared by the ingest projection
 * (`lib/live_wagers.ts`) and the dashboard:
 *
 *  - **surface** — where the ticket was placed (`gslive`, `phone`, `cslevel2`, …);
 *  - **disposition** — whether its volume counts (`counted`, `alert_mirror`, `blocked`, …);
 *  - **family** — the 6-bucket desk pill (`gslive`, `gsbuilder`, `internet`, `alert`, `blocked`,
 *    `other`).
 *
 * The classification comes from `tokens.toml` via `ingestion_channels.ts`, so a channel is
 * described once in the SSOT and never re-derived here. Unknown writers are `unknown`/`counted`/
 * `other` — the classifier never guesses a surface.
 */

import {
  CHANNEL_TOKEN_MAP,
  SIGNAL_CHANNEL_CODES,
  WRITER_FAMILIES,
  type IngestionChannelSpec,
  type PlacementSurface,
  type SignalChannelCode,
  type TicketDisposition,
  type WriterFamily,
} from "./ingestion_channels.ts";

/** Every channel code the dashboard understands; mirrors the SSOT. */
export const WRITER_CHANNEL_CODES = SIGNAL_CHANNEL_CODES;

export type WriterChannelCode = SignalChannelCode;

/** Desk grouping: what the dashboard filters, counts and labels by. */
export const WRITER_GROUPS = WRITER_FAMILIES;

export type WriterGroup = WriterFamily;

export interface ClassifiedTicketWriter {
  /** Where the ticket was placed; `unknown` when the token is not in the SSOT. */
  readonly surface: PlacementSurface;
  /** Whether the row's volume participates in the book. */
  readonly disposition: TicketDisposition;
  /** Clerk login preserved from a `CLERK_<login>` writer token; otherwise `null`. */
  readonly clerkLogin: string | null;
  /** The 6-bucket desk pill. */
  readonly family: WriterGroup;
  /** Exact SSOT channel code; `null` for an unrecognised token. */
  readonly channel: WriterChannelCode | null;
}

const UNKNOWN_CLASSIFIED: ClassifiedTicketWriter = Object.freeze({
  surface: "unknown",
  disposition: "counted",
  clerkLogin: null,
  family: "other",
  channel: null,
});

function classifySpec(
  spec: IngestionChannelSpec,
  clerkLogin: string | null,
): ClassifiedTicketWriter {
  return Object.freeze({
    surface: spec.surface,
    disposition: spec.disposition,
    clerkLogin,
    family: spec.family,
    channel: spec.channel_code,
  });
}

/** Precomputed so repeated row classification returns a shared frozen object. */
const classifiedByToken = new Map<string, ClassifiedTicketWriter>();
for (const [token, spec] of CHANNEL_TOKEN_MAP) {
  classifiedByToken.set(token, classifySpec(spec, null));
}
const CLASSIFIED_BY_TOKEN: ReadonlyMap<string, ClassifiedTicketWriter> =
  classifiedByToken;

const CLERK_PREFIX = "CLERK_";

/**
 * Trim + uppercase a raw `TicketWriter` cell (the portal pads with spaces: `"GSBUILDER   "`).
 * HTML is not stripped here — the ingest boundary sanitises text before it reaches contracts.
 */
export function normalizeTicketWriterToken(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  return String(raw).trim().toUpperCase();
}

/** Classify one raw `TicketWriter` value. Unknown tokens never claim a surface. */
export function classifyTicketWriter(
  ticketWriter: unknown,
): ClassifiedTicketWriter {
  const token = normalizeTicketWriterToken(ticketWriter);
  if (token.length === 0) return UNKNOWN_CLASSIFIED;

  const known = CLASSIFIED_BY_TOKEN.get(token);
  if (known !== undefined) return known;

  if (token.startsWith(CLERK_PREFIX)) {
    const clerkLogin = token.slice(CLERK_PREFIX.length);
    const phoneSpec = CHANNEL_TOKEN_MAP.get("PHONE");
    if (clerkLogin.length > 0 && phoneSpec !== undefined) {
      return classifySpec(phoneSpec, clerkLogin);
    }
  }

  return UNKNOWN_CLASSIFIED;
}

/** `"GSBUILDER   "` → `"gsbuilder"`; unknown or missing writers → `"other"`. */
export function writerGroupOf(ticketWriter: unknown): WriterGroup {
  return classifyTicketWriter(ticketWriter).family;
}

/** Exact SSOT channel code, or `null` when the token is unknown. */
export function writerChannelOf(
  ticketWriter: unknown,
): WriterChannelCode | null {
  return classifyTicketWriter(ticketWriter).channel;
}

/** Total fold from channel code to desk family, derived from the SSOT. */
export const WRITER_GROUP_BY_CHANNEL: Readonly<
  Record<WriterChannelCode, WriterGroup>
> = Object.freeze(
  Object.fromEntries(
    SIGNAL_CHANNEL_CODES.map((code) => {
      const spec = CHANNEL_TOKEN_MAP.get(code.toUpperCase());
      if (spec === undefined) {
        throw new Error(`[contracts] missing ingestion channel ${code}`);
      }
      return [code, spec.family];
    }),
  ) as Record<WriterChannelCode, WriterGroup>,
);

/** Display labels; the desk writes GSLIVE in caps and "GS Builder" for the SGP skin. */
export const WRITER_GROUP_LABELS: Readonly<Record<WriterGroup, string>> = {
  gslive: "GSLIVE",
  gsbuilder: "GS Builder",
  internet: "Internet",
  alert: "ALERT",
  blocked: "BLOCKED",
  other: "Other",
};

const WRITER_GROUP_BY_KEY: ReadonlyMap<string, WriterGroup> = new Map(
  WRITER_GROUPS.map((group) => [group, group]),
);

/**
 * Display label for a group id, case-insensitively. Unknown values pass through unchanged, so
 * legacy hydration strings and the `"ALL"` pill still render.
 */
export function writerGroupLabel(value: string): string {
  const group = WRITER_GROUP_BY_KEY.get(value.trim().toLowerCase());
  return group === undefined ? value : WRITER_GROUP_LABELS[group];
}

/** Canonical-form check; `"GSLIVE"` is a label, not a group id. */
export function isWriterGroup(value: unknown): value is WriterGroup {
  return typeof value === "string" && WRITER_GROUP_BY_KEY.has(value);
}

/** Pill and deep-link vocabulary: every group plus the `"all"` sentinel. */
export const WRITER_GROUP_FILTERS = [...WRITER_GROUPS, "all"] as const;

export type WriterGroupFilter = (typeof WRITER_GROUP_FILTERS)[number];

/**
 * Case-insensitive filter parser for URL state and pill state. `"ALL"`, `""`, `null` and
 * unrecognised values all mean `"all"`; `"GSLIVE"` and `" gslive "` both mean `"gslive"`.
 */
export function parseWriterGroupFilter(value: unknown): WriterGroupFilter {
  const key = normalizeTicketWriterToken(value).toLowerCase();
  if (key === "" || key === "all") return "all";
  return WRITER_GROUP_BY_KEY.get(key) ?? "all";
}

/** Volume counts toward stake only for `counted` channels. */
export function isVolumeCountedChannel(
  classified: ClassifiedTicketWriter,
): boolean {
  return classified.disposition === "counted";
}

/** Partner 118 skins: GSLIVE (in-play) and GSBUILDER (SGP / parlay builder). */
export const PARTNER_118_SKINS = [
  "gslive",
  "gsbuilder",
] as const satisfies readonly WriterGroup[];

export type Partner118Skin = (typeof PARTNER_118_SKINS)[number];

const PARTNER_118_SKIN_SET: ReadonlySet<WriterGroup> = new Set(
  PARTNER_118_SKINS,
);

export function isPartner118Skin(group: WriterGroup): group is Partner118Skin {
  return PARTNER_118_SKIN_SET.has(group);
}

/** Surface-level check, for callers that already hold a classification. */
export function isPartner118Surface(
  classified: ClassifiedTicketWriter,
): boolean {
  return classified.surface === "gslive" || classified.surface === "gsbuilder";
}

/* -------------------------------------------------------------------------- */
/* Deprecated names — kept for existing importers; new code should use the     */
/* layer-specific names above.                                                */
/* -------------------------------------------------------------------------- */

/** @deprecated Use `WRITER_GROUPS`. */
export const WAGER_CHANNEL_FAMILIES = WRITER_GROUPS;

/** @deprecated Use `WriterGroup`. */
export type WagerChannel = WriterGroup;

/** @deprecated Use `writerGroupOf`. */
export const wagerChannelOf = writerGroupOf;

/** @deprecated Use `WRITER_GROUP_LABELS`. */
export const WAGER_CHANNEL_LABELS = WRITER_GROUP_LABELS;

/** @deprecated Use `PARTNER_118_SKINS`. */
export const PARTNER_118_CHANNELS = PARTNER_118_SKINS;

/** @deprecated Use `Partner118Skin`. */
export type Partner118Channel = Partner118Skin;

/** @deprecated Use `isPartner118Skin`. */
export const isPartner118Channel = isPartner118Skin;
