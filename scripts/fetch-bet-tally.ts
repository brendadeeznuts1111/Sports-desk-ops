/** Per-state tally from the Manager Tools `ajax.php` endpoint (GSLive Partner 118).
 *
 *  Sends `state:""` (the SPA's "All" option) and tallies states client-side, because the
 *  endpoint's `state` field is a filter: sending `"rejected"` narrows the result to it.
 *
 *  Session handling follows `scripts/fetch-config.ts`: the `GSID` session GUID comes from the
 *  environment (the SSOT `.env`, mounted from `.1password/environments.toml`). It is never a
 *  literal in this file, never printed, and never accepted from a chat prompt — a cookie that
 *  appeared in plaintext is a credential incident: revoke it and re-provision.
 *
 *  Observed state vocabulary (`~/turbo-cap/.../.data/exports/bet-report.csv`, exported
 *  2026-10-24 20:54, bet times 2026-10-18..2026-10-24): `pending`, `win`, `lose`, `push`,
 *  `cashout`, `half win`, `half lose`, `cancel`, `cancel after confirmation`; the endpoint can
 *  also return numeric codes (see `GSLIVE_NUMERIC_STATE_MAP`). `rejected`/`settled`/`void` are
 *  NOT in that vocabulary, so a probe list built from them measures nothing.
 *
 *  Usage:
 *    GSID=... bun run bet:tally
 *    GSID=... bun run bet:tally --from 1793163600 --to 1793771999
 *    bun run bet:tally --dry-run                 # print the request body; no network, no secret
 *
 *  Writes `scratch/bet-tally.json` (gitignored) and prints a compact table.
 */

import { parseArgs } from "node:util";

import {
  isOpenGsliveBet,
  parseCentsStrict,
} from "../lib/gslive_tally_rollup.ts";
import { isRecord, scalarTextOrNull } from "../lib/shared_primitives.ts";
import {
  ERR_SD_RESULT_SIGN_MISMATCH,
  WagerIntegrityError,
  verifyWagerResult,
} from "../lib/wager_integrity.ts";
import { sessionFromGsliveProfile } from "../lib/gslive_session.ts";
import {
  requireManagerSession,
  resolveManagerSessionGate,
  sessionGateFromEnv,
  writeManagerSessionGate,
} from "../lib/manager_session.ts";

import { z } from "zod";
import { argv, env, write } from "bun";

import { assertManagerRequestAllowed } from "../lib/manager_tools_allowlist.ts";
import {
  BET_REPORT_DATE_FILTERS,
  DEFAULT_BET_REPORT_DATE_FILTER,
  type DateFilterBy,
  assertDateFilterBy,
  isDateFilterBy,
} from "../lib/plive_date_filter.ts";

export const AJAX_URL =
  "https://plive.sportswidgets.pro/manager-tools/ajax.php";

/**
 * Session endpoint the SPA uses for both flows: `POST {"checkSession":true}` returns
 * `ganchrowSessionId` (sent as the JS-readable `x-gs-session` header on `ajax.php`), and
 * `POST {"username","password"}` is the credential login. The credential flow is used by
 * `lib/gslive_auto_session.ts`; no credential or cookie value is logged.
 */
export const SIGNIN_URL =
  "https://plive.sportswidgets.pro/api/v3/manager-tools/signin/";

/** The SPA's "All" option. Empty string, not a missing key. */
export const ALL_STATES = "";

/** Observed GSLive wager states, from the retained export cited in the header. */
export const GSLIVE_STATES = [
  "pending",
  "win",
  "lose",
  "push",
  "cashout",
  "half win",
  "half lose",
  "cancel",
  "cancel after confirmation",
] as const;

/** Numeric state codes the endpoint may return instead of the labels above. */
export const GSLIVE_NUMERIC_STATE_MAP: Readonly<Record<number, string>> = {
  0: "pending",
  1: "win",
  2: "lose",
  3: "push",
  4: "cancel",
  5: "cancel after confirmation",
  6: "cashout",
  7: "half win",
  8: "half lose",
};

/**
 * `dateFilterBy` values the `getBetReport` body accepts (`calcTime` = grade time, `logTime` =
 * bet time). The contract lives in `lib/plive_date_filter.ts`; re-exported here so the script's
 * public surface is unchanged. `betTime` is rejected (SPA hash-route only, never a body value).
 */
export {
  BET_REPORT_DATE_FILTERS,
  type DateFilterBy,
  isDateFilterBy,
} from "../lib/plive_date_filter.ts";

const STATE_FIELD_CANDIDATES = [
  "state",
  "status",
  "betState",
  "betStatus",
  "State",
  "Status",
  "BetState",
  "BetStatus",
];

export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

export interface BetReportPayload {
  readonly action: "getBetReport";
  readonly partnerUserId: string;
  readonly agent: string;
  readonly eventId: string;
  readonly freeBetId: string;
  readonly state: string;
  readonly sId: string;
  readonly minVolume: string;
  readonly maxTimeUntilScore: string;
  readonly mId: string;
  readonly from: number;
  readonly fromTime: number;
  readonly to: number;
  readonly toTime: number;
  readonly betId: string;
  readonly betGroupId: string;
  readonly group: null;
  readonly dateFilterBy: DateFilterBy;
  readonly partnerIds: string;
  readonly period: null;
}

export interface BetTally {
  readonly field: string;
  readonly total: number;
  readonly counts: Readonly<Record<string, number>>;
  /** Number of distinct state labels seen, including "(missing)". */
  readonly distinct: number;
}

export interface BetTallyOptions {
  readonly fromEpochSec: number;
  readonly toEpochSec: number;
  /** Full `Cookie` header value. Callers build it from the environment; never a literal. */
  readonly cookieHeader: string;
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  /** Optional second gate some builds require alongside the cookie. */
  readonly sessionGate?: string;
  /** "auto" probes per-state only when the bulk tally looks defaulted or empty. */
  readonly probe?: "auto" | "always" | "never";
  readonly states?: readonly string[];
  readonly dateFilterBy?: DateFilterBy;
}

export interface BetTallyResult extends BetTally {
  /** When the request was made, so a tallied number carries its own age. */
  readonly capturedAt: string;
  readonly fromEpochSec: number;
  readonly toEpochSec: number;
  readonly dateFilterBy: DateFilterBy;
  /** Per-state row counts when probed, `null` when not probed. */
  readonly perState: Readonly<Record<string, number>> | null;
  /**
   * True when every per-state probe returned an identical payload: the server ignores the
   * `state` field, so neither the bulk count nor a sum of per-state counts is a per-state tally.
   */
  readonly filterIgnored: boolean;
  /** A probed state whose payload is identical to the bulk payload — the likely default. */
  readonly defaultState: string | null;
  readonly warnings: readonly string[];
}

/** Build the request body. `group:null` is required: grouping collapses rows, not bets. */
export function buildBetReportPayload(opts: {
  readonly fromEpochSec: number;
  readonly toEpochSec: number;
  readonly state?: string;
  readonly dateFilterBy?: DateFilterBy;
}): BetReportPayload {
  return {
    action: "getBetReport",
    partnerUserId: "",
    agent: "",
    eventId: "",
    freeBetId: "",
    state: opts.state ?? ALL_STATES,
    sId: "",
    minVolume: "0",
    maxTimeUntilScore: "0",
    mId: "",
    from: opts.fromEpochSec,
    fromTime: 0,
    to: opts.toEpochSec,
    toTime: 86399,
    betId: "",
    betGroupId: "",
    group: null,
    dateFilterBy: assertDateFilterBy(
      opts.dateFilterBy,
      "bet-report",
      DEFAULT_BET_REPORT_DATE_FILTER,
    ),
    partnerIds: "",
    period: null,
  };
}

/** Date basis used when the caller supplies none: bet (placement) time. */
export const DEFAULT_CLI_DATE_FILTER: DateFilterBy = "logTime";

/**
 * Normalise the `--date-filter-by` flag. Absent or empty input selects `logTime` (bet time);
 * any other value that is not `calcTime` or `logTime` throws, so an unproven token such as
 * `betTime` can never reach the request body.
 */
export function parseDateFilterBy(value: string | undefined): DateFilterBy {
  if (value === undefined || value === "") return DEFAULT_CLI_DATE_FILTER;
  if (isDateFilterBy(value)) return value;
  throw new Error(
    `bet-report: unknown --date-filter-by ${JSON.stringify(value)}; expected ${BET_REPORT_DATE_FILTERS.join(" | ")}`,
  );
}

/**
 * Session resolution moved to `lib/manager_session.ts` so the daemon can read it without
 * importing this CLI. These re-exports keep the script's public surface unchanged.
 */
export {
  cookieHeaderFromEnv,
  GSID_SECRET,
  GSID_SECRET_PRE_RENAME,
  GSID_SECRET_LEGACY,
  GANCHROW_SESSION_SECRET,
  resolveManagerSession,
  resolveManagerSessionGate,
  requireManagerSession,
  sessionGateFromEnv,
  writeManagerSessionGate,
} from "../lib/manager_session.ts";
export type {
  SecretReader,
  ManagerSessionSource,
  ActiveManagerSession,
  NoManagerSession,
  ManagerSession,
} from "../lib/manager_session.ts";

const envelopeSchema = z.union([
  z.array(z.unknown()),
  z.record(z.string(), z.unknown()),
]);

const ROW_COLLECTIONS = [
  "bets",
  "rows",
  "data",
  "items",
  "result",
  "list",
] as const;

/**
 * Extract bet rows from the endpoint's polymorphic envelope. Zero rows is a real observation;
 * a payload that is neither an array nor a row-bearing object throws, so an HTML login page or
 * an error envelope cannot degrade into "no bets".
 */
export function extractBetRows(payload: unknown): readonly unknown[] {
  const parsed = envelopeSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      `unexpected getBetReport payload: ${describeShape(payload)} (expected an array or object)`,
    );
  }
  if (Array.isArray(parsed.data)) return parsed.data;
  const errorCode = parsed.data.e;
  if (
    errorCode != null &&
    errorCode !== 0 &&
    errorCode !== "0" &&
    errorCode !== false
  ) {
    throw new Error("unexpected getBetReport error envelope");
  }

  for (const key of ROW_COLLECTIONS) {
    const value = parsed.data[key];
    if (Array.isArray(value)) return value;
  }
  // Live `getBetReport` wraps the rows one level down: `{ r: { bets: [...] }, e, d, from, to }`.
  const nested = parsed.data["r"];
  if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
    for (const key of ROW_COLLECTIONS) {
      const value = (nested as Record<string, unknown>)[key];
      if (Array.isArray(value)) return value;
    }
  }
  throw new Error(
    `unexpected getBetReport envelope: object without an array under ${ROW_COLLECTIONS.join("/")} or r.<collection> (keys: ${
      Object.keys(parsed.data).join(", ") || "(none)"
    })`,
  );
}

function describeShape(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

const rowSchema = z.record(z.string(), z.unknown());

/** Pick the field the rows actually carry, not just the first row's. */
export function selectStateField(rows: readonly unknown[]): string {
  const scores = new Uint32Array(STATE_FIELD_CANDIDATES.length);
  for (const row of rows) {
    const parsed = rowSchema.safeParse(row);
    if (!parsed.success) continue;
    for (const [index, field] of STATE_FIELD_CANDIDATES.entries()) {
      if (parsed.data[field] !== undefined)
        scores[index] = (scores[index] ?? 0) + 1;
    }
  }
  let best = "state";
  let bestScore = 0;
  for (const [index, field] of STATE_FIELD_CANDIDATES.entries()) {
    const score = scores[index] ?? 0;
    if (score > bestScore) {
      best = field;
      bestScore = score;
    }
  }
  return best;
}

/** Mixed exports may also carry a display label. The raw lifecycle takes precedence. */
export function rowStateField(
  row: Readonly<Record<string, unknown>>,
  preferred: string,
): string {
  if (String(row.partnerID) === "118" && row.state != null) return "state";
  if (row[preferred] != null) return preferred;
  return STATE_FIELD_CANDIDATES.find((key) => row[key] != null) ?? preferred;
}

function resultCents(value: unknown): number | null {
  if (value == null || (typeof value === "string" && !value.trim()))
    return null;
  try {
    const cents = Number(parseCentsStrict(value));
    if (Number.isSafeInteger(cents)) return cents;
  } catch {
    // The parser's diagnostic may contain the raw value.
    throw new WagerIntegrityError(
      ERR_SD_RESULT_SIGN_MISMATCH,
      "Invalid settlement amount",
    );
  }
  throw new WagerIntegrityError(
    ERR_SD_RESULT_SIGN_MISMATCH,
    "Settlement exceeds safe integer cents",
  );
}

const legOutcomes = new Map([
  ["1", "win"],
  ["0", "lose"],
  ["-1", "push"],
  ["-2", "cancel"],
]);

/** A repeated group or ticket rules out the legacy single-result fallback.
 * Sort indices by exact scalar identity, keeping wire order and opaque IDs intact. */
export function sharedPartner118Tickets(
  rows: readonly unknown[],
): (index: number) => boolean {
  const shared = new Uint32Array(Math.ceil(rows.length / 32));
  const order = new Uint32Array(rows.length);
  const keys = Array.from({ length: rows.length }, () => "");
  for (const field of ["betGroupId", "ticketNumber"]) {
    let count = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!isRecord(row) || String(row.partnerID) !== "118") continue;
      const key = scalarTextOrNull(row[field]);
      if (key === null) continue;
      keys[i] = key;
      order[count++] = i;
    }
    order
      .subarray(0, count)
      .sort((a, b) => (keys[a] === keys[b] ? 0 : keys[a]! < keys[b]! ? -1 : 1));
    for (let i = 1; i < count; i++) {
      const a = order[i - 1]!;
      const b = order[i]!;
      if (keys[a] !== keys[b]) continue;
      shared[a >>> 5] = (shared[a >>> 5] ?? 0) | (1 << (a & 31));
      shared[b >>> 5] = (shared[b >>> 5] ?? 0) | (1 << (b & 31));
    }
  }
  return (i) => ((shared[i >>> 5] ?? 0) & (1 << (i & 31))) !== 0;
}

/** Partner 118 carries lifecycle in state and the individual leg decision in isWin.
 * See docs/evidence/manager-betreport-field-contract.md. Never copy a parlay's
 * repeated ticket result onto its legs. */
export function resolvePartner118Leg(
  row: Readonly<Record<string, unknown>>,
  sharedTicket = false,
): {
  readonly state: string;
  readonly resultCents: number | null;
} {
  const unresolved = { state: "other", resultCents: null };
  const code = String(row.state).trim().toLowerCase();
  if (code === "1" || code === "pending" || code === "open") {
    const cents = resultCents(row.result) ?? 0;
    verifyWagerResult("pending", cents);
    if (!isOpenGsliveBet(row)) {
      verifyWagerResult("pending", resultCents(row.betGroupResult) ?? 0);
      return unresolved;
    }
    return { state: "pending", resultCents: cents };
  }
  if (code !== "2") return unresolved;
  // A filtered window may contain just one leg. sequenceNumber identifies
  // a leg (see reportLegKey), but cannot establish the size of its ticket.
  const legacySingle =
    row.type == null &&
    row.sequenceNumber == null &&
    (row.openParlay == null ||
      row.openParlay === false ||
      scalarTextOrNull(row.openParlay) === "0") &&
    (row.openSpots == null || scalarTextOrNull(row.openSpots) === "0");
  const straight =
    !sharedTicket && (legacySingle || scalarTextOrNull(row.type) === "0");
  const parent = straight ? resultCents(row.betGroupResult) : null;
  const cents = resultCents(row.result) ?? parent;
  if (cents === null) return unresolved;
  const flag = String(row.isWin ?? "").trim();
  let state = legOutcomes.get(flag);
  if (!flag && parent !== null) {
    state = parent > 0 ? "win" : parent < 0 ? "lose" : "push";
  }
  if (!state) return unresolved;
  verifyWagerResult(state, cents);
  if (parent !== null) verifyWagerResult(state, parent);
  return { state, resultCents: cents };
}

/** Map one state cell to a label. Numeric codes resolve through the observed map. */
export function stateLabel(
  row: unknown,
  preferred: string,
  sharedTicket = false,
): string {
  const parsed = rowSchema.safeParse(row);
  if (!parsed.success) return "(non-object row)";
  const field = rowStateField(parsed.data, preferred);
  const value = parsed.data[field];
  if (value === undefined || value === null) return "(missing)";
  // Partner 118's lifecycle code is a different field from the generic outcome enumeration.
  if (field === "state" && String(parsed.data.partnerID) === "118") {
    return resolvePartner118Leg(parsed.data, sharedTicket).state;
  }
  if (typeof value === "number") {
    return GSLIVE_NUMERIC_STATE_MAP[value] ?? `(code ${value})`;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? "(empty)" : trimmed;
  }
  return `(${typeof value})`;
}

export function tallyRows(rows: readonly unknown[]): BetTally {
  const field = selectStateField(rows);
  const shared = sharedPartner118Tickets(rows);
  const counts: Record<string, number> = {};
  for (const [index, row] of rows.entries()) {
    const label = stateLabel(row, field, shared(index));
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return {
    field,
    total: rows.length,
    counts,
    distinct: Object.keys(counts).length,
  };
}

/** Render an ASCII table. Guards the percentage division for an empty window. */
export function formatTally(tally: BetTally): string {
  const sorted = Object.entries(tally.counts).sort((a, b) => b[1] - a[1]);
  const width = Math.max(5, ...sorted.map(([label]) => label.length));
  const lines = [
    `field = ${tally.field}   total = ${tally.total}`,
    "",
    `${tally.field.padEnd(width)} ${"count".padStart(8)} ${"pct".padStart(7)}`,
    "-".repeat(width + 17),
  ];
  for (const [label, count] of sorted) {
    const pct =
      tally.total === 0
        ? "0.0%"
        : `${((count / tally.total) * 100).toFixed(1)}%`;
    lines.push(
      `${label.padEnd(width)} ${String(count).padStart(8)} ${pct.padStart(7)}`,
    );
  }
  return lines.join("\n");
}

/** Compare probe payloads by their tallied content, not by row count alone. */
function payloadSignature(rows: readonly unknown[]): string {
  const tally = tallyRows(rows);
  return JSON.stringify(
    Object.entries(tally.counts).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/**
 * GSLive labels JSON bodies as `text/html` on both `signin` and `ajax.php`; the body, not the
 * header, is the reliable signal. Detect a login page by its leading `<`, keep the status/content
 * type in the error, and never echo the request (the cookie is in it).
 */
async function readManagerJson(
  response: Response,
  label: string,
): Promise<unknown> {
  // An injected transport may already have followed a redirect. Never echo Location.
  if (
    response.redirected ||
    (response.status >= 300 && response.status < 400)
  ) {
    throw new Error(
      `${label} returned HTTP ${response.status} (redirect refused). Check whether the session expired`,
    );
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok) {
    throw new Error(
      `${label} returned HTTP ${response.status} (${contentType || "no content-type"})` +
        (label === "signin"
          ? "; an HTML response means the GSID session is expired"
          : "; an HTML login page means the session expired"),
    );
  }
  const text = await response.text();
  const trimmed = text.trimStart();
  if (trimmed === "" || trimmed.startsWith("<")) {
    throw new Error(
      `${label} returned HTTP ${response.status} (${contentType || "no content-type"}); ` +
        "an HTML login page means the session expired",
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `${label} returned HTTP ${response.status} (${contentType || "no content-type"}) ` +
        "with a non-JSON body",
    );
  }
}

async function postBetReport(opts: {
  // Generated or supplied verbatim; both are JSON-serialised unchanged.
  readonly payload: unknown;
  readonly cookieHeader: string;
  readonly sessionGate: string;
  readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs: number;
  /** Endpoint override for a local stand-in or proxy. Defaults to `AJAX_URL`. */
  readonly url?: string;
}): Promise<unknown> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    cookie: opts.cookieHeader,
    referer: "https://plive.sportswidgets.pro/manager-tools/",
    "user-agent": USER_AGENT,
  };
  if (opts.sessionGate !== "") headers["x-gs-session"] = opts.sessionGate;

  const url = opts.url ?? AJAX_URL;
  // Read-only allow-list before the request leaves the process: only action "getBetReport".
  assertManagerRequestAllowed({ method: "POST", url, body: opts.payload });
  const response = await opts.fetchImpl(url, {
    method: "POST",
    redirect: "manual",
    headers,
    body: JSON.stringify(opts.payload),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });

  return await readManagerJson(response, "getBetReport");
}

export interface FetchBetRowsOptions {
  readonly fromEpochSec: number;
  readonly toEpochSec: number;
  /** Defaults to the SPA's "All" option. */
  readonly state?: string;
  readonly cookieHeader: string;
  readonly sessionGate?: string;
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly dateFilterBy?: DateFilterBy;
  /** Endpoint override for a local stand-in or proxy. Defaults to `AJAX_URL`. */
  readonly url?: string;
}

const MIN_BET_REPORT_WINDOW_SEC = 15 * 60;

class IncompleteBetReportError extends Error {}

function isRetryableBetReportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const name = error.name;
  const msg = error.message.toLowerCase();
  if (
    error instanceof IncompleteBetReportError ||
    name === "TimeoutError" ||
    name === "AbortError"
  )
    return true;
  return (
    msg.includes("econnreset") ||
    msg.includes("timed out") ||
    msg.includes("timeout")
  );
}

async function fetchBetReportRowsOnce(
  opts: FetchBetRowsOptions | FetchBetRowsFromPayloadOptions,
  request: BetReportPayload | BetReportRequest,
): Promise<readonly unknown[]> {
  const payload = await postBetReport({
    payload: request,
    cookieHeader: opts.cookieHeader,
    sessionGate: opts.sessionGate ?? "",
    fetchImpl: opts.fetchImpl ?? fetch,
    timeoutMs: opts.timeoutMs ?? 15_000,
    ...(opts.url === undefined ? {} : { url: opts.url }),
  });
  const rows = extractBetRows(payload);
  const root = payload as Record<string, unknown>;
  for (const meta of [root, root.r as Record<string, unknown> | undefined]) {
    if (
      meta &&
      (meta.truncated === true ||
        meta.hasMore === true ||
        Number(meta.totalRows) > rows.length)
    ) {
      throw new IncompleteBetReportError("Truncated getBetReport window");
    }
  }
  return rows;
}

/** Partner reports can include the split second on both sides. A group ID
 * alone is never a row identity: different parlay legs must survive. */
function reportLegKey(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const r = value as Record<string, unknown>;
  const partner = r.partnerID ?? "118";
  if (r.id != null && r.id !== "") return `${partner}:id:${r.id}`;
  if (r.betGroupId != null && r.sequenceNumber != null)
    return `${partner}:leg:${r.ticketNumber ?? ""}:${r.betGroupId}:${r.sequenceNumber}`;
  return "";
}

function coalesceReportLegs(rows: readonly unknown[]): readonly unknown[] {
  const order = new Uint32Array(rows.length);
  const duplicate = new Uint8Array(rows.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  order.sort((a, b) => {
    const x = reportLegKey(rows[a]),
      y = reportLegKey(rows[b]);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  for (let i = 1; i < order.length; i++) {
    const prev = rows[order[i - 1]!],
      curr = rows[order[i]!];
    const key = reportLegKey(curr);
    if (key && key === reportLegKey(prev)) {
      if (JSON.stringify(curr) !== JSON.stringify(prev))
        throw new Error("Conflicting getBetReport row across window boundary");
      duplicate[order[i]!] = 1;
    }
  }
  return rows.filter((_, i) => !duplicate[i]);
}

/** Fetch both children sequentially. A failed leaf invalidates the whole read. */
async function readBetReportWindows(
  opts: FetchBetRowsOptions | FetchBetRowsFromPayloadOptions,
  request: BetReportPayload | BetReportRequest,
): Promise<readonly unknown[]> {
  let split = false;
  async function readWindow(
    fromEpochSec: number,
    toEpochSec: number,
  ): Promise<readonly unknown[]> {
    try {
      return await fetchBetReportRowsOnce(opts, {
        ...request,
        from: fromEpochSec,
        to: toEpochSec,
      });
    } catch (error) {
      const span = toEpochSec - fromEpochSec;
      if (
        !isRetryableBetReportError(error) ||
        span < 2 * MIN_BET_REPORT_WINDOW_SEC
      )
        throw error;
      split = true;
      const mid = fromEpochSec + Math.floor(span / 2);
      const lower = await readWindow(fromEpochSec, mid);
      const upper = await readWindow(mid, toEpochSec);
      return lower.concat(upper);
    }
  }
  const rows = await readWindow(request.from, request.to);
  return split ? coalesceReportLegs(rows) : rows;
}

export async function fetchBetReportRows(
  opts: FetchBetRowsOptions,
): Promise<readonly unknown[]> {
  return readBetReportWindows(opts, buildBetReportPayload(opts));
}

/**
 * Schema for a supplied manager request body: the same wire shape, parsed once at the boundary.
 * `passthrough` keeps any extra keys the operator's body carries so it is sent verbatim.
 */
export const betReportRequestSchema = z
  .object({
    action: z.literal("getBetReport"),
    state: z.string().optional(),
    from: z.number().int(),
    to: z.number().int(),
    fromTime: z.number().int().optional(),
    toTime: z.number().int().optional(),
    group: z.null().optional(),
    dateFilterBy: z.enum(BET_REPORT_DATE_FILTERS).optional(),
  })
  .passthrough();

export type BetReportRequest = z.infer<typeof betReportRequestSchema>;

export function parseBetReportRequest(payload: unknown): BetReportRequest {
  const parsed = betReportRequestSchema.safeParse(payload);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`invalid getBetReport payload: ${issues}`);
  }
  return parsed.data;
}

export interface FetchBetRowsFromPayloadOptions {
  readonly payload: unknown;
  readonly cookieHeader: string;
  readonly sessionGate?: string;
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  /** Endpoint override for a local stand-in or proxy. Defaults to `AJAX_URL`. */
  readonly url?: string;
}

/** Keep caller-provided filters intact when a retry splits the time bounds. */
export async function fetchBetReportRowsFromPayload(
  opts: FetchBetRowsFromPayloadOptions,
): Promise<readonly unknown[]> {
  return readBetReportWindows(opts, parseBetReportRequest(opts.payload));
}

const signinResponseSchema = z
  .object({
    ganchrowSessionId: z.string().min(1).optional(),
    adminUserName: z.string().optional(),
    agentName: z.string().optional(),
  })
  .passthrough();

export interface BootstrapSessionOptions {
  readonly cookieHeader: string;
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
}

/**
 * Exchange the provisioned GSID cookie for the app's `x-gs-session` value. The response body is
 * never printed: it names the operator and agent. Errors carry status/content-type only.
 */
export async function bootstrapGanchrowSession(
  opts: BootstrapSessionOptions,
): Promise<string> {
  // Session probe only; a credential body would be refused by the allow-list.
  const probeBody = { checkSession: true } as const;
  assertManagerRequestAllowed({
    method: "POST",
    url: SIGNIN_URL,
    body: probeBody,
  });
  const response = await (opts.fetchImpl ?? fetch)(SIGNIN_URL, {
    method: "POST",
    redirect: "manual",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      cookie: opts.cookieHeader,
      referer: "https://plive.sportswidgets.pro/manager-tools/",
      "user-agent": USER_AGENT,
    },
    body: JSON.stringify(probeBody),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
  });
  const parsed = signinResponseSchema.safeParse(
    await readManagerJson(response, "signin"),
  );
  if (!parsed.success) {
    throw new Error(
      "signin response did not match { ganchrowSessionId, adminUserName, agentName }",
    );
  }
  const sessionId = parsed.data.ganchrowSessionId?.trim() ?? "";
  if (sessionId === "") {
    throw new Error(
      "signin succeeded but carried no ganchrowSessionId; continuing without x-gs-session",
    );
  }
  return sessionId;
}

export async function runBetTally(
  opts: BetTallyOptions,
): Promise<BetTallyResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const probe = opts.probe ?? "auto";
  const states = opts.states ?? GSLIVE_STATES;
  const dateFilterBy = assertDateFilterBy(
    opts.dateFilterBy,
    "bet-report",
    DEFAULT_BET_REPORT_DATE_FILTER,
  );
  const sessionGate = opts.sessionGate ?? "";
  const warnings: string[] = [];
  const capturedAt = new Date().toISOString();

  const post = (state: string): Promise<readonly unknown[]> =>
    fetchBetReportRows({
      fromEpochSec: opts.fromEpochSec,
      toEpochSec: opts.toEpochSec,
      state,
      cookieHeader: opts.cookieHeader,
      sessionGate,
      fetchImpl,
      timeoutMs,
      dateFilterBy,
    });

  const bulkRows = await post(ALL_STATES);
  const tally = tallyRows(bulkRows);

  const shouldProbe =
    probe === "always" ||
    (probe === "auto" &&
      states.length > 0 &&
      (tally.total === 0 || tally.distinct <= 1));

  if (!shouldProbe) {
    return {
      ...tally,
      capturedAt,
      fromEpochSec: opts.fromEpochSec,
      toEpochSec: opts.toEpochSec,
      dateFilterBy,
      perState: null,
      filterIgnored: false,
      defaultState: null,
      warnings,
    };
  }

  const perState: Record<string, number> = {};
  const signatures = new Map<string, string>();
  for (const state of states) {
    const rows = await post(state);
    perState[state] = rows.length;
    signatures.set(state, payloadSignature(rows));
  }

  const nonEmpty = Object.values(perState).filter((count) => count > 0).length;
  const distinctSignatures = new Set(signatures.values());
  const filterIgnored = nonEmpty > 0 && distinctSignatures.size === 1;
  if (filterIgnored) {
    warnings.push(
      "every probed state returned an identical payload: the server is ignoring the `state` field, " +
        "so neither the bulk count nor a sum of per-state counts is a per-state tally",
    );
  }

  const bulkSignature = payloadSignature(bulkRows);
  const defaultState = filterIgnored
    ? (states.find((state) => signatures.get(state) === bulkSignature) ?? null)
    : null;
  if (defaultState !== null) {
    warnings.push(
      `the bulk payload matches state ${JSON.stringify(defaultState)}: \`state:""\` is being ` +
        "treated as that state's filter, not as All",
    );
  }

  return {
    ...tally,
    capturedAt,
    fromEpochSec: opts.fromEpochSec,
    toEpochSec: opts.toEpochSec,
    dateFilterBy,
    perState,
    filterIgnored,
    defaultState,
    warnings,
  };
}

async function main(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      from: { type: "string" },
      to: { type: "string" },
      out: { type: "string", default: "scratch/bet-tally.json" },
      "date-filter-by": { type: "string", default: "calcTime" },
      probe: { type: "string", default: "auto" },
      timeout: { type: "string", default: "15000" },
      "dry-run": { type: "boolean", default: false },
      "bootstrap-session": { type: "boolean", default: false },
      "webview-profile": { type: "string" },
    },
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const fromEpochSec =
    values.from === undefined ? nowSec - 604_800 : Number(values.from);
  const toEpochSec = values.to === undefined ? nowSec : Number(values.to);
  if (!Number.isFinite(fromEpochSec) || !Number.isFinite(toEpochSec)) {
    throw new Error("--from and --to must be epoch seconds");
  }
  if (fromEpochSec > toEpochSec) throw new Error("--from must be <= --to");

  const dateFilterBy = parseDateFilterBy(values["date-filter-by"]);
  const probe =
    values.probe === "always" || values.probe === "never"
      ? values.probe
      : "auto";

  if (values["dry-run"]) {
    console.error(
      JSON.stringify(
        buildBetReportPayload({ fromEpochSec, toEpochSec, dateFilterBy }),
        null,
        2,
      ),
    );
    return;
  }

  const webviewProfile =
    values["webview-profile"]?.trim() ??
    (env.GSLIVE_WEBVIEW_PROFILE ?? "").trim();
  const session =
    webviewProfile === ""
      ? await requireManagerSession(env)
      : await sessionFromGsliveProfile({ profileDir: webviewProfile });
  const cookieHeader = session.cookieHeader;
  let sessionGate =
    "sessionGate" in session && session.sessionGate !== ""
      ? session.sessionGate
      : await resolveManagerSessionGate(env);
  if (sessionGate === "") {
    sessionGate = sessionGateFromEnv(env);
  }
  if (values["bootstrap-session"] && sessionGate === "") {
    sessionGate = await bootstrapGanchrowSession({ cookieHeader });
    await writeManagerSessionGate(sessionGate);
  }

  const result = await runBetTally({
    fromEpochSec,
    toEpochSec,
    cookieHeader,
    sessionGate,
    probe,
    timeoutMs: Number(values.timeout) || 15_000,
  });

  console.log(formatTally(result));
  for (const warning of result.warnings) console.log(`\n!! ${warning}`);
  if (result.filterIgnored) {
    console.log("\nfilter ignored: the tally above is NOT a per-state count.");
    console.log("Likely default state:", result.defaultState ?? "(unknown)");
  }
  console.log(
    `\nwindow ${new Date(fromEpochSec * 1000).toISOString()} .. ${new Date(
      toEpochSec * 1000,
    ).toISOString()} (dateFilterBy=${dateFilterBy})`,
  );

  const out = values.out;
  if (out !== "-") {
    await write(out, JSON.stringify(result, null, 2));
    console.log(`wrote ${out}`);
  }
}

if (import.meta.main) {
  try {
    await main(argv.slice(2));
  } catch (error) {
    console.error(
      `bet-tally: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
