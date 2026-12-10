/**
 * Paper execution + the append-only execution ledger.
 *
 * Paper is the demonstrated path: a taker decision fills against the captured book walk, a maker
 * decision becomes a resting quote with a 90s expiry that only fills when a later book actually
 * crosses it. Nothing here sends an order; live placement belongs to `lib/kalshi_live_execution.ts`
 * and is called only by the run route behind its gate.
 *
 * The ledger is one JSONL file under `Scratch/execution/` (dir 0700, file 0600) and the only place
 * this feature writes. `root` is a seam so tests use a temp directory; the path resolver refuses to
 * escape it.
 */
// Atomic append with an explicit 0600 mode: openSync/writeSync are the primitives Bun.write lacks.
// ast-grep-ignore: node-fs-read-write-file
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  // ast-grep-ignore: node-fs-read-write-file -- sync ledger reader; Bun.file is async.
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  EXECUTION_TICK,
  roundTick,
  roundUsd,
  walkBook,
  type ExecutionDecision,
  type ExecutionPosition,
  type ExecutionVenue,
} from "./execution_decision.ts";
import type { PolymarketLevel } from "./polymarket_quote.ts";
import { deskDayYmd } from "./watchlist_autobet.ts";

export const EXECUTION_LEDGER_RELATIVE = "Scratch/execution/ledger.jsonl";
export const EXECUTION_LEDGER_DIR_RELATIVE = "Scratch/execution";
export const MAKER_QUOTE_TTL_MS = 90_000;
/** Rows and fills echoed back by the API; the risk guards read every row, never just the tail. */
export const LEDGER_TAIL_LIMIT = 200;

export interface PaperFill {
  readonly fillId: string;
  readonly intentId: string;
  readonly decisionId: string;
  readonly venue: ExecutionVenue;
  readonly tickerToken: string;
  readonly position: ExecutionPosition;
  readonly style: "taker";
  readonly status: "filled" | "partial" | "rejected";
  readonly price: number | null;
  readonly contracts: number;
  readonly sizeUsd: number;
  readonly slippageBps: number | null;
  readonly createdAtIso: string;
  readonly reason: string | null;
}

export interface PaperQuote {
  readonly quoteId: string;
  readonly intentId: string;
  readonly decisionId: string;
  readonly venue: ExecutionVenue;
  readonly tickerToken: string;
  readonly position: ExecutionPosition;
  readonly price: number;
  readonly contracts: number;
  readonly sizeUsd: number;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  readonly status: "open" | "filled" | "expired";
}

export interface ExecutionRiskSnapshot {
  readonly dailyPlannedUsd: number;
  readonly openIntents: number;
  readonly marketExposureUsd: Readonly<Record<string, number>>;
}

export interface ExecutionLedgerRow {
  readonly kind: "intent" | "mode_change";
  readonly intentId: string;
  readonly atIso: string;
  readonly mode: "paper";
  readonly decision: ExecutionDecision | null;
  readonly fill: PaperFill | null;
  readonly quote: PaperQuote | null;
  readonly riskSnapshot: ExecutionRiskSnapshot | null;
  readonly note?: string;
}

export interface ExecutionLedgerState {
  readonly rows: readonly ExecutionLedgerRow[];
  readonly fills: readonly PaperFill[];
  readonly openQuotes: readonly PaperQuote[];
  readonly modeChanges: readonly ExecutionLedgerRow[];
}

/** The ledger file path for a root; refuses a root-relative path that would escape it. */
export function resolveExecutionLedgerPath(root: string): string {
  const base = resolve(root);
  const path = resolve(base, EXECUTION_LEDGER_RELATIVE);
  if (!path.startsWith(`${base}/`) && path !== base) {
    throw new Error("execution ledger path escapes the checkout root");
  }
  return path;
}

function ensureLedger(path: string): void {
  const dir = resolve(path, "..");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(path)) {
    const descriptor = openSync(path, "a", 0o600);
    closeSync(descriptor);
  }
  try {
    chmodSync(dir, 0o700);
    const mode = statSync(path).mode & 0o777;
    if (mode !== 0o600) chmodSync(path, 0o600);
  } catch {
    // ignore: chmod 0700/0600 is best-effort on filesystems without POSIX modes
  }
}

/** Append one ledger row; creates the dir 0700 / file 0600 on first use. */
export function appendExecutionLedgerRow(
  root: string,
  row: ExecutionLedgerRow,
): void {
  const path = resolveExecutionLedgerPath(root);
  ensureLedger(path);
  const descriptor = openSync(path, "a", 0o600);
  try {
    writeSync(descriptor, `${JSON.stringify(row)}\n`);
  } finally {
    closeSync(descriptor);
  }
}

function parseLedgerRow(value: unknown): ExecutionLedgerRow | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record["kind"] !== "intent" && record["kind"] !== "mode_change")
    return null;
  if (typeof record["intentId"] !== "string") return null;
  if (typeof record["atIso"] !== "string") return null;
  return record as unknown as ExecutionLedgerRow;
}

/** The state of a ledger that does not exist yet (the only failed read that means "empty"). */
export function emptyExecutionLedgerState(): ExecutionLedgerState {
  return { rows: [], fills: [], openQuotes: [], modeChanges: [] };
}

/**
 * The ledger exists but could not be read (EACCES, EISDIR, EIO, ...). The risk guards are derived
 * from it, so callers must block rather than treat this as zero exposure.
 */
export class ExecutionLedgerUnreadableError extends Error {
  readonly code: string;
  /** Only the errno code: fs error messages and `.path` carry the absolute ledger path. */
  constructor(code: string) {
    super(`execution ledger unreadable (${code})`);
    this.name = "ExecutionLedgerUnreadableError";
    this.code = code;
  }
}

/**
 * Read the whole ledger. A missing file is an empty state; any other read error throws
 * `ExecutionLedgerUnreadableError` (fail closed). `rows`, `fills` and `modeChanges` cover every
 * row so the daily cap and exposure never undercount; `openQuotes` stays a recent-tail view
 * because a quote's `open` row is never rewritten (a later row records its fill/expiry), so older
 * rows would resurrect long-dead quotes.
 */
export function readExecutionLedger(root: string): ExecutionLedgerState {
  const path = resolveExecutionLedgerPath(root);
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code?: unknown }).code)
        : "unknown";
    if (code === "ENOENT") return emptyExecutionLedgerState();
    throw new ExecutionLedgerUnreadableError(code);
  }
  const rows: ExecutionLedgerRow[] = [];
  // Intentional hand-rolled JSONL loop; `Bun.JSONL.parse()` would drop every valid row after
  // the first malformed line. See `docs/bun-upstream-reference.md` "When NOT to migrate to Bun.JSONL".
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row = parseLedgerRow(JSON.parse(line) as unknown);
      if (row !== null) rows.push(row);
    } catch (err) {
      console.warn(
        "[execution_paper] skipping malformed paper execution ledger JSONL line:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return {
    rows,
    fills: rows.flatMap((row) =>
      row.fill !== null && row.fill.status !== "rejected" ? [row.fill] : [],
    ),
    openQuotes: rows
      .slice(-LEDGER_TAIL_LIMIT)
      .flatMap((row) =>
        row.quote !== null && row.quote.status === "open" ? [row.quote] : [],
      ),
    modeChanges: rows.filter((row) => row.kind === "mode_change"),
  };
}

export interface LedgerSummary {
  readonly dailyPlannedUsd: number;
  readonly openIntents: number;
  readonly marketExposureUsd: Readonly<Record<string, number>>;
  readonly recentIntents: readonly {
    readonly marketKey: string;
    readonly side: string;
    readonly atIso: string;
  }[];
  readonly fills: readonly PaperFill[];
  readonly openQuotes: readonly PaperQuote[];
  readonly ledgerTail: readonly ExecutionLedgerRow[];
  readonly mode: string | null;
}

/** A desk day (America/Chicago) is at most 25h long; older rows can never be "today". */
const DESK_DAY_MAX_AGE_MS = 48 * 3_600_000;

/** True when `iso` falls on the same America/Chicago desk day as `now` (the daily-cap window). */
function isDeskToday(iso: string, now: Date, today: string): boolean {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms < now.getTime() - DESK_DAY_MAX_AGE_MS) {
    return false;
  }
  return deskDayYmd(new Date(ms)) === today;
}

/** Aggregate the ledger into the API/risk view; expired quotes are reported, not written. */
export function summarizeExecutionLedger(
  state: ExecutionLedgerState,
  now: Date,
): LedgerSummary {
  const today = deskDayYmd(now);
  const plannedToday = state.fills.filter((fill) =>
    isDeskToday(fill.createdAtIso, now, today),
  );
  const dailyPlannedUsd = roundUsd(
    plannedToday.reduce((sum, fill) => sum + fill.sizeUsd, 0),
  );
  const exposure: Record<string, number> = {};
  const recentIntents: Array<{
    marketKey: string;
    side: string;
    atIso: string;
  }> = [];
  for (const row of state.rows) {
    if (row.kind !== "intent" || row.decision === null) continue;
    const decision = row.decision;
    if (!isDeskToday(row.atIso, now, today)) continue;
    const key = [
      decision.league,
      [...decision.teams].sort().join("_"),
      decision.marketKind,
      decision.line === null ? "noline" : String(decision.line),
    ].join("|");
    const existing = exposure[key] ?? 0;
    exposure[key] = roundUsd(
      existing + (row.fill?.sizeUsd ?? row.quote?.sizeUsd ?? 0),
    );
    recentIntents.push({
      marketKey: key,
      side: decision.position ?? "none",
      atIso: row.atIso,
    });
  }
  const openQuotes = state.openQuotes.map((quote) =>
    quote.status === "open" && Date.parse(quote.expiresAtIso) <= now.getTime()
      ? { ...quote, status: "expired" as const }
      : quote,
  );
  const lastMode = state.modeChanges.at(-1);
  return {
    dailyPlannedUsd,
    openIntents: state.openQuotes.length,
    marketExposureUsd: exposure,
    recentIntents,
    // Bounded like `ledgerTail`: the totals above already used every fill.
    fills: state.fills.slice(-LEDGER_TAIL_LIMIT),
    openQuotes,
    ledgerTail: state.rows.slice(-LEDGER_TAIL_LIMIT),
    mode:
      typeof lastMode?.note === "string" && lastMode.note !== ""
        ? lastMode.note
        : null,
  };
}

/* -------------------------------------------------------------------------- */
/* Paper fills                                                                */
/* -------------------------------------------------------------------------- */

export function paperIntentId(decision: ExecutionDecision, now: Date): string {
  return `paper:${now.getTime()}:${decision.signalId}`;
}

/**
 * Fill a taker decision from the ask levels the decision was built on.
 *
 * `requestedContracts` is what the size budget implied at the limit price; walking the same
 * captured levels again gives filled / partial / rejected honestly (a plan whose size no longer
 * finds depth is partial, not a fabricated full fill).
 */
export function fillTakerFromDecision(
  decision: ExecutionDecision,
  intentId: string,
  now: Date,
): PaperFill {
  const asks = decision.bookLevels;
  const walk = walkBook(asks, decision.sizeUsd);
  const bestPrice = asks[0]?.price ?? null;
  const requestedContracts =
    bestPrice === null || bestPrice <= 0
      ? decision.contracts
      : Math.max(1, Math.floor(decision.sizeUsd / bestPrice));
  const filledContracts = Math.floor(walk.contracts);
  const price = walk.avgPrice === null ? null : roundTick(walk.avgPrice);
  const base = {
    fillId: `fill:${now.getTime()}:${decision.signalId}`,
    intentId,
    decisionId: decision.id,
    venue: decision.venue ?? "kalshi",
    tickerToken: decision.tickerToken ?? "",
    position: decision.position ?? "yes",
    style: "taker" as const,
    createdAtIso: now.toISOString(),
  };
  if (price === null || filledContracts <= 0) {
    return {
      ...base,
      status: "rejected",
      price: null,
      contracts: 0,
      sizeUsd: 0,
      slippageBps: null,
      reason: "no_book_depth",
    };
  }
  const sizeUsd = roundUsd(filledContracts * price);
  return {
    ...base,
    status: filledContracts >= requestedContracts ? "filled" : "partial",
    price,
    contracts: filledContracts,
    sizeUsd,
    slippageBps: decision.slippageBps,
    reason:
      filledContracts >= requestedContracts
        ? null
        : `depth covered ${filledContracts}/${requestedContracts} contracts`,
  };
}

/** A resting maker quote; it never fills just because it was posted. */
export function makeMakerQuote(
  decision: ExecutionDecision,
  intentId: string,
  now: Date,
): PaperQuote | null {
  if (
    decision.style !== "maker" ||
    decision.limitPrice === null ||
    decision.contracts <= 0 ||
    decision.tickerToken === null
  ) {
    return null;
  }
  return {
    quoteId: `quote:${now.getTime()}:${decision.signalId}`,
    intentId,
    decisionId: decision.id,
    venue: decision.venue ?? "kalshi",
    tickerToken: decision.tickerToken,
    position: decision.position ?? "yes",
    price: roundTick(decision.limitPrice),
    contracts: decision.contracts,
    sizeUsd: decision.sizeUsd,
    createdAtIso: now.toISOString(),
    expiresAtIso: new Date(now.getTime() + MAKER_QUOTE_TTL_MS).toISOString(),
    status: "open",
  };
}

export interface QuoteBook {
  readonly asks: readonly PolymarketLevel[];
  readonly bids: readonly PolymarketLevel[];
}

export interface SweepResult {
  readonly fills: readonly PaperFill[];
  readonly quotes: readonly PaperQuote[];
}

/**
 * Sweep resting maker quotes against current books.
 *
 * A buy quote fills only when a book actually crosses it (best ask ≤ our price); otherwise it stays
 * open until its 90s expiry, then expires. This is the conservative rule the contract asks for.
 */
export function sweepMakerQuotes(
  quotes: readonly PaperQuote[],
  books: ReadonlyMap<string, QuoteBook>,
  now: Date,
): SweepResult {
  const fills: PaperFill[] = [];
  const updated: PaperQuote[] = [];
  for (const quote of quotes) {
    if (quote.status !== "open") {
      updated.push(quote);
      continue;
    }
    if (Date.parse(quote.expiresAtIso) <= now.getTime()) {
      updated.push({ ...quote, status: "expired" });
      continue;
    }
    const book = books.get(`${quote.venue}:${quote.tickerToken}`);
    if (book === undefined) {
      updated.push(quote);
      continue;
    }
    const bestAsk = [...book.asks].sort((a, b) => a.price - b.price)[0]?.price;
    const crossed =
      bestAsk !== undefined && bestAsk <= quote.price + EXECUTION_TICK / 2;
    if (!crossed) {
      updated.push(quote);
      continue;
    }
    updated.push({ ...quote, status: "filled" });
    fills.push({
      fillId: `fill:maker:${now.getTime()}:${quote.quoteId}`,
      intentId: quote.intentId,
      decisionId: quote.decisionId,
      venue: quote.venue,
      tickerToken: quote.tickerToken,
      position: quote.position,
      style: "taker",
      status: "filled",
      price: quote.price,
      contracts: quote.contracts,
      sizeUsd: quote.sizeUsd,
      slippageBps: 0,
      createdAtIso: now.toISOString(),
      reason: "maker_quote_crossed",
    });
  }
  return { fills, quotes: updated };
}
