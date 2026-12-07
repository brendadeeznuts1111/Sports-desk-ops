/**
 * @file lib/f402_readonly_pipeline.ts
 * @description One read-only typed path from a Fantasy402 bet-ticker read to enriched wagers:
 * `document-proxy` client -> wire-shape ticker rows -> agent id (`normalizeF402AgentId`) ->
 * America/New_York timestamps (`parseF402ServerTimestampMs`) -> VIP (`isF402VipFlag`) ->
 * figure-date join and fail-loud amounts (`enrichWagerRecord`).
 *
 * document-proxy serves the ticker (`GET /api/f402/bet-ticker`) but has no figure-date route, so
 * the settled `getWagersByFigureDate` payload is passed in (a probe capture or local file).
 *
 * Money units: document-proxy names ticker amounts `*Cents` but passes the wire integer through
 * unchanged (`betTickerIntegerCents` is an integer check, not a conversion). This module maps them
 * back to the wire `AmountWagered`/`ToWinAmount`/`VolumeAmount` numbers as-is and never scales them:
 * whether the ticker wire unit is dollars or cents is unresolved until a vault-filled live capture
 * pins it. Settlement money still comes only from the figure-date row (see `enrichWagerRecord`).
 */

import { z } from "zod";

import { firstF402AgentId, normalizeF402AgentId } from "./f402_agent_id.ts";
import type { F402DocumentProxyClient } from "./f402_document_proxy_client.ts";
import {
  f402ServerDateYmd,
  parseF402ServerTimestampMs,
} from "./f402_eastern_time.ts";
import {
  buildCompositeMatchKey,
  enrichWagerRecord,
  parseFigureDateWagersPayload,
  type EnrichedWager,
  type FigureDateWager,
  type LiveTickerWager,
} from "./f402_figure_date_enricher.ts";
import { isF402VipFlag } from "./f402_vip_flag.ts";

export const F402_PIPELINE_BET_TICKER_PATH = "/api/f402/bet-ticker";
/** document-proxy `MAX_BET_TICKER_LIMIT`; it answers 400 above this. */
export const F402_PIPELINE_BET_TICKER_MAX_LIMIT = 500;

/** A row the pipeline cannot carry forward without guessing. */
export class F402PipelineRowError extends Error {
  override readonly name = "F402PipelineRowError";
  readonly code = "ERR_F402_PIPELINE_ROW";
  constructor(
    readonly field: string,
    readonly rowIndex: number,
    detail: string,
  ) {
    super(`bet-ticker row ${rowIndex}: ${field} ${detail}`);
  }
}

const docProxyBetTickerItemSchema = z.looseObject({
  wagerNumber: z.number().nullable(),
  agentID: z.string(),
  agentLogin: z.string(),
  customerID: z.string(),
  login: z.string(),
  wagerType: z.string(),
  ticketWriter: z.string(),
  insertDateTime: z.string(),
  shortDesc: z.string(),
  vip: z.boolean(),
  amountWageredCents: z.number().nullable(),
  toWinAmountCents: z.number().nullable(),
  volumeAmountCents: z.number().nullable(),
  isAlertShadow: z.boolean(),
});

/** `GET /api/f402/bet-ticker` body (document-proxy `src/server.ts`); unknown keys pass through. */
export const f402DocumentProxyBetTickerSchema = z.looseObject({
  count: z.number(),
  rawCount: z.number(),
  truncated: z.boolean(),
  nextWagerNumber: z.number(),
  items: z.array(docProxyBetTickerItemSchema),
});

export type F402DocumentProxyBetTickerItem = z.infer<
  typeof docProxyBetTickerItemSchema
>;
export type F402DocumentProxyBetTicker = z.infer<
  typeof f402DocumentProxyBetTickerSchema
>;

function requiredWireInteger(
  value: number | null,
  field: string,
  rowIndex: number,
): number {
  if (value === null || !Number.isSafeInteger(value)) {
    throw new F402PipelineRowError(
      field,
      rowIndex,
      "is missing or not an integer",
    );
  }
  return value;
}

/**
 * document-proxy camelCase ticker item -> the wire-shape `LiveTickerWager` every enricher and
 * match key here reads. Amounts are copied unscaled (see the file note). A missing wager number
 * or stake/to-win throws; a missing volume stays absent rather than becoming 0.
 */
export function docProxyTickerItemToWire(
  item: F402DocumentProxyBetTickerItem,
  rowIndex: number,
): LiveTickerWager {
  const volume = item.volumeAmountCents;
  return {
    WagerNumber: requiredWireInteger(item.wagerNumber, "wagerNumber", rowIndex),
    AgentID: item.agentID,
    AgentLogin: item.agentLogin,
    CustomerID: item.customerID,
    Login: item.login,
    WagerType: item.wagerType,
    AmountWagered: requiredWireInteger(
      item.amountWageredCents,
      "amountWageredCents",
      rowIndex,
    ),
    ToWinAmount: requiredWireInteger(
      item.toWinAmountCents,
      "toWinAmountCents",
      rowIndex,
    ),
    ...(volume === null ? {} : { VolumeAmount: volume }),
    InsertDateTime: item.insertDateTime,
    TicketWriter: item.ticketWriter,
    ShortDesc: item.shortDesc,
    VIP: item.vip ? "1" : "0",
  };
}

/** `ALERT` mirror rows with zero volume duplicate a real ticket and are never joined. */
export function isTickerAlertMirror(row: LiveTickerWager): boolean {
  return row.TicketWriter === "ALERT" && row.VolumeAmount === 0;
}

/** Composite join key of a settled figure-date row (placed minute, stake, to-win, rotation). */
export function figureDateMatchKey(row: FigureDateWager): string {
  return buildCompositeMatchKey(
    String(row.CustomerID || ""),
    String(row.AcceptedDateTime || ""),
    Number(row.AmountWagered || 0),
    Number(row.ToWinAmount || 0),
    String(row.Description || ""),
  );
}

/** Composite join key of a live ticker row; pairs with `figureDateMatchKey`. */
export function liveTickerMatchKey(row: LiveTickerWager): string {
  return buildCompositeMatchKey(
    String(row.CustomerID || ""),
    String(row.InsertDateTime || ""),
    Number(row.AmountWagered || 0),
    Number(row.ToWinAmount || 0),
    String(row.ShortDesc || ""),
  );
}

/** Settled figure-date rows keyed by `figureDateMatchKey`; the last row wins on a duplicate key. */
export function indexFigureDateRows(
  rows: readonly FigureDateWager[],
): Map<string, FigureDateWager> {
  const index = new Map<string, FigureDateWager>();
  for (const row of rows) index.set(figureDateMatchKey(row), row);
  return index;
}

function looksLikeFigureDateRow(value: unknown): value is FigureDateWager {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "WagerNumber" in value
  );
}

/**
 * Text of a figure-date capture -> rows. A JSON envelope goes through
 * `parseFigureDateWagersPayload` (LIST.INFO, rows[], or an array); a lone row object is one
 * row; text that is not one JSON value is read as JSONL, skipping blank and unparseable lines.
 * A JSON value with no known envelope throws instead of yielding an empty index.
 */
export function parseFigureDateWagersText(text: string): FigureDateWager[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const rows: FigureDateWager[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      try {
        rows.push(JSON.parse(trimmed) as FigureDateWager);
      } catch (err) {
        console.warn(
          "[f402_readonly_pipeline] skipping torn or malformed figure-date JSONL line:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return rows;
  }
  return looksLikeFigureDateRow(parsed)
    ? [parsed]
    : parseFigureDateWagersPayload(parsed);
}

export interface F402PipelineWager {
  readonly enriched: EnrichedWager;
  /** `AgentLogin`, else `AgentID`, trimmed and uppercased; `null` when both are blank. */
  readonly agentId: string | null;
  readonly isVip: boolean;
  /** Ticker `InsertDateTime` as an instant (America/New_York wall clock); `NaN` when unparseable. */
  readonly insertedAtMs: number;
  /** `enriched.acceptedDateTime` as an instant; `NaN` when unparseable. */
  readonly acceptedAtMs: number;
  /** `enriched.gameDateTime` as an instant; `NaN` when unparseable. */
  readonly gameStartAtMs: number;
  /** Portal calendar date of acceptance (`YYYY-MM-DD`, America/New_York); `null` when unparseable. */
  readonly acceptedServerDateYmd: string | null;
}

export interface F402PipelineResult {
  readonly matched: readonly F402PipelineWager[];
  readonly unmatched: readonly LiveTickerWager[];
  /** ALERT mirrors and rows outside the requested agent. */
  readonly skipped: number;
}

export interface F402PipelineJoinOptions {
  /** Keep only rows whose normalized agent id equals this one (normalized the same way). */
  readonly agentId?: string | undefined;
}

/**
 * Pure join: ticker rows x settled figure-date rows -> enriched wagers. `enrichWagerRecord`
 * errors (`FigureDateAmountError` on a bad stake/to-win) propagate; nothing is defaulted.
 */
export function joinF402TickerWithFigureDate(
  tickerRows: readonly LiveTickerWager[],
  figureRows: readonly FigureDateWager[],
  options: F402PipelineJoinOptions = {},
): F402PipelineResult {
  const wantAgent =
    options.agentId === undefined
      ? null
      : normalizeF402AgentId(options.agentId);
  if (wantAgent === "") throw new RangeError("agentId filter is blank");
  const index = indexFigureDateRows(figureRows);
  const matched: F402PipelineWager[] = [];
  const unmatched: LiveTickerWager[] = [];
  let skipped = 0;
  for (const row of tickerRows) {
    const agentId = firstF402AgentId(row.AgentLogin, row.AgentID);
    if (
      isTickerAlertMirror(row) ||
      (wantAgent !== null && agentId !== wantAgent)
    ) {
      skipped++;
      continue;
    }
    const figure = index.get(liveTickerMatchKey(row));
    if (figure === undefined) {
      unmatched.push(row);
      continue;
    }
    const enriched = enrichWagerRecord(row, figure);
    const acceptedAtMs = parseF402ServerTimestampMs(enriched.acceptedDateTime);
    matched.push({
      enriched,
      agentId,
      isVip: isF402VipFlag(row.VIP),
      insertedAtMs: parseF402ServerTimestampMs(row.InsertDateTime),
      acceptedAtMs,
      gameStartAtMs: parseF402ServerTimestampMs(enriched.gameDateTime),
      acceptedServerDateYmd: Number.isFinite(acceptedAtMs)
        ? f402ServerDateYmd(acceptedAtMs)
        : null,
    });
  }
  return { matched, unmatched, skipped };
}

export interface F402BetTickerReadOptions {
  readonly wagerNumber?: number | undefined;
  readonly limit?: number | undefined;
  readonly includeAlerts?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface F402BetTickerWirePage {
  readonly rows: readonly LiveTickerWager[];
  readonly nextWagerNumber: number;
  readonly truncated: boolean;
}

function nonNegativeInteger(value: number, name: string, max: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${name} must be an integer in 0..${max}`);
  }
  return value;
}

/** One read-only `GET /api/f402/bet-ticker` page through document-proxy, as wire-shape rows. */
export async function fetchF402BetTickerWire(
  client: F402DocumentProxyClient,
  options: F402BetTickerReadOptions = {},
): Promise<F402BetTickerWirePage> {
  const query = new URLSearchParams();
  if (options.wagerNumber !== undefined) {
    query.set(
      "wagerNumber",
      String(
        nonNegativeInteger(
          options.wagerNumber,
          "wagerNumber",
          Number.MAX_SAFE_INTEGER,
        ),
      ),
    );
  }
  if (options.limit !== undefined) {
    const limit = nonNegativeInteger(
      options.limit,
      "limit",
      F402_PIPELINE_BET_TICKER_MAX_LIMIT,
    );
    if (limit === 0) throw new RangeError("limit must be at least 1");
    query.set("limit", String(limit));
  }
  if (options.includeAlerts === true) query.set("includeAlerts", "true");
  const qs = query.toString();
  const body = await client.fetchF402ReadOnly(
    qs === ""
      ? F402_PIPELINE_BET_TICKER_PATH
      : `${F402_PIPELINE_BET_TICKER_PATH}?${qs}`,
    {
      parse: (json) => f402DocumentProxyBetTickerSchema.parse(json),
      signal: options.signal,
    },
  );
  return {
    rows: body.items.map((item, i) => docProxyTickerItemToWire(item, i)),
    nextWagerNumber: body.nextWagerNumber,
    truncated: body.truncated,
  };
}

export interface F402ReadOnlyPipelineInput extends F402PipelineJoinOptions {
  readonly client: F402DocumentProxyClient;
  /** Raw `getWagersByFigureDate` payload (LIST.INFO, rows[], or an array). */
  readonly figurePayload: unknown;
  readonly ticker?: F402BetTickerReadOptions | undefined;
}

export interface F402ReadOnlyPipelineRun extends F402PipelineResult {
  readonly nextWagerNumber: number;
  readonly truncated: boolean;
}

/**
 * Full read-only run: figure payload is validated first (no request on a bad envelope), then one
 * bet-ticker page is read through document-proxy and joined. Client errors propagate unchanged.
 */
export async function runF402ReadOnlyPipeline(
  input: F402ReadOnlyPipelineInput,
): Promise<F402ReadOnlyPipelineRun> {
  const figureRows = parseFigureDateWagersPayload(input.figurePayload);
  const page = await fetchF402BetTickerWire(input.client, input.ticker);
  return {
    ...joinF402TickerWithFigureDate(page.rows, figureRows, {
      agentId: input.agentId,
    }),
    nextWagerNumber: page.nextWagerNumber,
    truncated: page.truncated,
  };
}
