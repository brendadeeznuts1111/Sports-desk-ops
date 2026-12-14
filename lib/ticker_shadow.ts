/** Private, opt-in consumer of the Bridge 3a collector. No alert queue or network sinks. */
import { closeSync, lstatSync, mkdirSync, openSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { openSportsdeskSqlite } from "./sportsdesk_sqlite.ts";
import { demuxChannel, F402_BET_TICKER_KIND } from "./f402_bet_ticker_delta.ts";
import { readF402TickerJsonl } from "./f402_bet_ticker_jsonl.ts";
import { parseF402ServerTimestampMs } from "./f402_eastern_time.ts";
import type { F402TickerRow } from "./f402_ingest.ts";
import { isRecord, sha256Hex } from "./shared_primitives.ts";
import {
  classifySurveillanceTier,
  type AlertTier,
} from "./surveillance_policy.ts";
import {
  joinPendingToGSLiveTicker,
  liveIdentifier,
} from "./wager_integrity.ts";
import {
  parseAndValidateWagerConfig,
  DEFAULT_WAGER_TIERS_CONFIG_PATH,
  type WagerTiersConfig,
} from "./wager_config.ts";

export interface ShadowInputs {
  readonly ticker: string;
  readonly pendingReport: string;
  readonly book: string;
  readonly directory: string;
}

interface Cursor {
  source: string;
  fileIdentity: string;
  offset: number;
  watermark: number;
  revision: number;
}

interface Candidate {
  ticket: string;
  customer: string;
  risk: number;
  winnings: number;
  observed: string;
}

interface Reference {
  ticketNumber: string;
  customerId: F402TickerRow["customerId"];
  riskCents: number;
  toWinCents: number;
  conflict: number;
}

const maxBatchBytes = 512 * 1024;
const ledgerName = "ticker-shadow.sqlite";
const source = F402_BET_TICKER_KIND + "/GSLIVE";

function openLedger(directory: string, readonly: boolean) {
  if (!readonly) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0)
    throw new Error("ERR_SHADOW_PRIVATE_DIRECTORY");
  const path = join(directory, ledgerName);
  if (!readonly && !lstatSync(path, { throwIfNoEntry: false }))
    closeSync(openSync(path, "wx", 0o600));
  const file = lstatSync(path);
  if (!file.isFile() || (file.mode & 0o077) !== 0)
    throw new Error("ERR_SHADOW_PRIVATE_LEDGER");
  return openSportsdeskSqlite(path, { readonly, safeIntegers: false });
}

function initialize(db: Database) {
  db.exec(`
    PRAGMA busy_timeout = 2000;
    PRAGMA temp_store = MEMORY;
    CREATE TABLE IF NOT EXISTS latest_poll (
      id INTEGER PRIMARY KEY CHECK(id=1), observedAt TEXT NOT NULL, baseline INTEGER NOT NULL,
      waiting INTEGER NOT NULL, held INTEGER NOT NULL, excluded INTEGER NOT NULL,
      skipped INTEGER NOT NULL, recorded INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cursor (
      id INTEGER PRIMARY KEY CHECK (id=1), source TEXT NOT NULL, fileIdentity TEXT NOT NULL,
      offset INTEGER NOT NULL, watermark INTEGER NOT NULL, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS candidates (
      ticket TEXT PRIMARY KEY, customer TEXT NOT NULL, risk REAL NOT NULL,
      winnings REAL NOT NULL, observed TEXT NOT NULL, received INTEGER NOT NULL,
      conflict INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS incidents (
      deliveryId TEXT PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, customer TEXT NOT NULL,
      observed TEXT NOT NULL, tier TEXT NOT NULL, riskCents INTEGER NOT NULL,
      toWinCents INTEGER NOT NULL, score REAL NOT NULL, unit TEXT NOT NULL,
      capUsd REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS incidents_by_time ON incidents(observed DESC);
    CREATE TEMP TABLE pending (
      ticketNumber TEXT PRIMARY KEY, customerId TEXT, riskCents INTEGER, toWinCents INTEGER,
      conflict INTEGER NOT NULL
    );
    CREATE TEMP TABLE scores (customer TEXT PRIMARY KEY, score REAL);
  `);
}

function readCursor(db: Database) {
  return db.query<Cursor, []>("SELECT * FROM cursor WHERE id=1").get();
}

function cents(value: unknown): number | null {
  const n =
    typeof value === "string" && /^\d+$/.test(value.trim())
      ? Number(value)
      : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// Deleted legs can retain P on both status fields. A refund or a settled
// amount also contradicts P, including when another leg looks open.
function hasOpenAmounts(row: Record<string, unknown>) {
  return (
    !("DeleteDateTime" in row || "DeletedBy" in row) &&
    (row.AmountWon == null || cents(row.AmountWon) === 0) &&
    (row.AmountLost == null || cents(row.AmountLost) === 0) &&
    (row.AmountRefunded == null || cents(row.AmountRefunded) === 0) &&
    (row.netResultCents === undefined || row.netResultCents === 0)
  );
}

// The positions cron reconstructs its "live-bets" artifact from this same ticker.
// Accept only the raw single-key Report/Pending envelope, never a mixed report.
function indexEvidence(db: Database, report: unknown, book: unknown) {
  if (
    !isRecord(report) ||
    !Array.isArray(report.Pending) ||
    Object.keys(report).length !== 1
  )
    throw new Error("ERR_SHADOW_PENDING_REPORT");
  if (!Array.isArray(book)) throw new Error("ERR_SHADOW_SCORE_BOOK");
  const insert = db.query(`INSERT INTO pending VALUES (?,?,?,?,?)
    ON CONFLICT(ticketNumber) DO UPDATE SET conflict=1
    WHERE excluded.conflict OR excluded.customerId IS NOT customerId
      OR excluded.riskCents IS NOT riskCents OR excluded.toWinCents IS NOT toWinCents`);
  for (const row of report.Pending) {
    if (!isRecord(row)) throw new Error("ERR_SHADOW_PENDING_ROW");
    const ticket = liveIdentifier(row.TicketNumber);
    if (!ticket) throw new Error("ERR_SHADOW_PENDING_TICKET");
    const customer = liveIdentifier(
      row.customerID ?? row.CustomerID,
    )?.toUpperCase();
    const stake = cents(row.AmountWagered);
    const toWin = cents(row.ToWinAmount);
    const pending = (v: unknown) =>
      typeof v === "string" && /^(P|PENDING|OPEN)$/i.test(v.trim());
    const valid =
      customer &&
      stake &&
      toWin !== null &&
      pending(row.WagerStatus ?? row.Outcome) &&
      (row.Outcome == null || pending(row.Outcome)) &&
      (row.CustomerID == null ||
        liveIdentifier(row.CustomerID)?.toUpperCase() === customer) &&
      hasOpenAmounts(row);
    insert.run(ticket, customer ?? null, stake, toWin, valid ? 0 : 1);
  }
  const score = db.query(`INSERT INTO scores VALUES (?,?)
    ON CONFLICT(customer) DO UPDATE SET score=NULL WHERE score IS NOT excluded.score`);
  for (const row of book) {
    if (!isRecord(row)) throw new Error("ERR_SHADOW_BOOK_ROW");
    const customer = liveIdentifier(
      row.customer_id ?? row.customerId,
    )?.toUpperCase();
    if (!customer) continue;
    const raw = row.sharp_score;
    // The enriched book supplies a 0–100 score. Customer CLV in bps is not ticket CLV.
    score.run(
      customer,
      typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 100
        ? raw / 10
        : null,
    );
  }
}

/** Require the same exact scale on both axes. Never round cents or infer a feed-wide unit. */
function matchUnit(
  row: Pick<Candidate, "risk" | "winnings">,
  ref: Pick<Reference, "riskCents" | "toWinCents">,
) {
  if (row.risk === ref.riskCents && row.winnings === ref.toWinCents)
    return "cents";
  if (row.risk === ref.riskCents / 100 && row.winnings === ref.toWinCents / 100)
    return "dollars";
  return null;
}

function stageRows(db: Database, rows: readonly F402TickerRow[], now: number) {
  let excluded = 0,
    duplicates = 0,
    conflicts = 0;
  const find = db.query<
    { customer: string; riskCents: number; toWinCents: number },
    [string]
  >("SELECT customer, riskCents, toWinCents FROM incidents WHERE ticket=?");
  const stage =
    db.query(`INSERT INTO candidates(ticket, customer, risk, winnings, observed, received)
    VALUES (?,?,?,?,?,?) ON CONFLICT(ticket) DO UPDATE SET conflict=1
    WHERE excluded.customer != customer OR excluded.risk != risk OR excluded.winnings != winnings`);
  for (const row of rows) {
    const customer = liveIdentifier(row.customerId)?.toUpperCase();
    const ticket = liveIdentifier(row.wagerNumber);
    const time = parseF402ServerTimestampMs(row.insertedAt);
    const risk = row.amountWagered,
      winnings = row.toWinAmount;
    if (
      demuxChannel(row.ticketWriter) !== "GSLIVE" ||
      !customer ||
      customer === "UNKNOWN" ||
      customer.length > 128 ||
      !ticket ||
      !/^\d{1,16}$/.test(ticket) ||
      (row.ticketNumber && row.ticketNumber !== ticket) ||
      !Number.isFinite(time) ||
      risk === null ||
      risk <= 0 ||
      winnings === null ||
      winnings < 0
    ) {
      excluded++;
      continue;
    }
    const observed = new Date(time).toISOString();
    const recorded = find.get(ticket);
    if (recorded) {
      if (
        recorded.customer !== customer ||
        !matchUnit({ risk, winnings }, recorded)
      )
        conflicts++;
      else duplicates++;
      continue;
    }
    if (!stage.run(ticket, customer, risk, winnings, observed, now).changes)
      duplicates++;
  }
  return { excluded, duplicates, conflicts };
}

function reconcile(db: Database, cfg: WagerTiersConfig) {
  const stats = {
    recorded: 0,
    waiting: 0,
    held: 0,
    belowThreshold: 0,
    dollars: 0,
    cents: 0,
  };
  const pending = db.query<Reference, [string]>(
    "SELECT * FROM pending WHERE ticketNumber=?",
  );
  const scores = db.query<{ score: number | null }, [string]>(
    "SELECT score FROM scores WHERE customer=?",
  );
  const insert = db.query("INSERT INTO incidents VALUES (?,?,?,?,?,?,?,?,?,?)");
  const hold = db.query("UPDATE candidates SET conflict=1 WHERE ticket=?");
  const remove = db.query("DELETE FROM candidates WHERE ticket=?");
  // Snapshot only matching candidates before mutating the queue. Unmatched tickets
  // can wait for the next report without a full backlog allocation in JS.
  db.exec(`CREATE TEMP TABLE ready AS
    SELECT c.* FROM pending p JOIN candidates c ON c.ticket=p.ticketNumber WHERE c.conflict=0`);
  for (const row of db.query<Candidate, []>("SELECT * FROM ready").iterate()) {
    const ref = pending.get(row.ticket);
    if (!ref) throw new Error("ERR_SHADOW_PENDING_ROW");
    const unit = matchUnit(row, ref);
    if (ref.conflict || ref.customerId !== row.customer || !unit) {
      hold.run(row.ticket);
      continue;
    }
    joinPendingToGSLiveTicker(ref, {
      WagerNumber: row.ticket,
      customerId: row.customer,
    });
    const score = scores.get(row.customer)?.score;
    if (score == null) continue;
    const tier = classifySurveillanceTier(
      { riskUsd: ref.riskCents / 100, sharpScore: score },
      cfg,
    );
    if (cfg.tiers[tier].alertTelegram) {
      const id =
        "shadow-" +
        sha256Hex(JSON.stringify([source, row.customer, row.ticket]));
      insert.run(
        id,
        row.ticket,
        row.customer,
        row.observed,
        tier,
        ref.riskCents,
        ref.toWinCents,
        score,
        unit,
        cfg.tiers[tier].maxStakeUsd,
      );
      stats.recorded++;
      stats[unit]++;
    } else stats.belowThreshold++;
    remove.run(row.ticket);
  }
  const counts = db
    .query<{ held: number; waiting: number }, []>(
      "SELECT count(*) FILTER (WHERE conflict=1) held, count(*) FILTER (WHERE conflict=0) waiting FROM candidates",
    )
    .get()!;
  stats.waiting = counts.waiting;
  stats.held = counts.held;
  return stats;
}

async function evidenceFile(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (file.size > 64 * 1024 * 1024) throw new Error("ERR_SHADOW_EVIDENCE_SIZE");
  return file.json();
}

/** Cursor and unresolved tickets commit together. A failed poll can replay every byte. */
export async function pollTickerShadow(input: ShadowInputs) {
  if (!input.ticker.endsWith(".jsonl"))
    throw new Error("ERR_SHADOW_TICKER_FORMAT");
  const db = openLedger(input.directory, false);
  try {
    initialize(db);
    const prior = readCursor(db);
    const stream = sha256Hex(resolve(input.ticker));
    if (prior && prior.source !== stream)
      throw new Error("ERR_SHADOW_WRONG_STREAM");
    const identity = () => {
      const stat = statSync(input.ticker);
      if (!stat.isFile()) throw new Error("ERR_SHADOW_TICKER_FORMAT");
      return [stat.dev, stat.ino].join("/");
    };
    const fileIdentity = identity();
    const read = await readF402TickerJsonl(input.ticker, {
      ...(prior && prior.fileIdentity === fileIdentity
        ? {
            state: {
              offset: prior.offset,
              watermark: prior.watermark,
              initialized: true,
            },
          }
        : {}),
      windowBytes: maxBatchBytes,
      maxIncrementalBytes: maxBatchBytes,
    });
    const baseline = read.reset !== "none";
    if (
      !baseline &&
      read.bytesRead === maxBatchBytes &&
      read.state.offset === prior?.offset
    )
      throw new Error("ERR_SHADOW_OVERSIZED_LINE");
    const [report, book, cfg] = await Promise.all([
      evidenceFile(input.pendingReport),
      evidenceFile(input.book),
      Bun.file(DEFAULT_WAGER_TIERS_CONFIG_PATH)
        .text()
        .then((text) => parseAndValidateWagerConfig(Bun.TOML.parse(text))),
    ]);
    return db
      .transaction(() => {
        if (
          identity() !== fileIdentity ||
          readCursor(db)?.revision !== prior?.revision
        )
          throw new Error("ERR_SHADOW_CURSOR_CHANGED");
        indexEvidence(db, report, book);
        const now = Date.now();
        const expired = db.run("DELETE FROM candidates WHERE received < ?", [
          now - 86_400_000,
        ]).changes;
        const staged = stageRows(db, baseline ? [] : read.rows, now);
        const stats = reconcile(db, cfg);
        db.run("INSERT OR REPLACE INTO latest_poll VALUES (1,?,?,?,?,?,?,?)", [
          new Date(now).toISOString(),
          Number(baseline),
          stats.waiting,
          stats.held,
          staged.excluded,
          read.skippedLines,
          stats.recorded,
        ]);
        db.run("INSERT OR REPLACE INTO cursor VALUES (1,?,?,?,?,?)", [
          stream,
          fileIdentity,
          read.state.offset,
          read.state.watermark,
          (prior?.revision ?? 0) + 1,
        ]);
        return {
          mode: "shadow",
          baseline,
          skipped: read.skippedLines,
          expired,
          ...staged,
          ...stats,
        };
      })
      .immediate();
  } finally {
    db.close();
  }
}

export function readShadowStatus(directory: string) {
  const db = openLedger(directory, true);
  try {
    const last = db
      .query<
        {
          observedAt: string;
          baseline: number;
          waiting: number;
          held: number;
          excluded: number;
          skipped: number;
          recorded: number;
        },
        []
      >(
        "SELECT observedAt,baseline,waiting,held,excluded,skipped,recorded FROM latest_poll WHERE id=1",
      )
      .get();
    if (!last) throw new Error("ERR_SHADOW_NO_POLL");
    return { ...last, baseline: Boolean(last.baseline) };
  } finally {
    db.close();
  }
}

/** Both operator projections read the same qualified tickets, never the raw tape. */
function readShadowRows(directory: string) {
  const db = openLedger(directory, true);
  try {
    return db
      .query<
        {
          deliveryId: `shadow-${string}`;
          ticket: string;
          customer: string;
          observed: string;
          tier: AlertTier;
          riskCents: number;
          toWinCents: number;
          capUsd: number;
          unit: "cents" | "dollars";
        },
        []
      >(
        "SELECT deliveryId,ticket,customer,observed,tier,riskCents,toWinCents,capUsd,unit FROM incidents ORDER BY observed DESC,deliveryId LIMIT 500",
      )
      .all();
  } finally {
    db.close();
  }
}

export function listShadowIncidents(directory: string) {
  return readShadowRows(directory).map((row) => ({
    deliveryId: row.deliveryId,
    wagerId: row.ticket,
    status: "shadow" as const,
    verification: { tickerUnit: row.unit, capUsd: row.capUsd },
    tier: row.tier,
    createdAt: row.observed,
    updatedAt: row.observed,
    payload: {
      customerId: row.customer,
      amountUsd: row.riskCents / 100,
      toWinUsd: row.toWinCents / 100,
    },
  }));
}

export function shadowWagersPayload(directory: string) {
  const rows = readShadowRows(directory);
  const wagers = rows.map((row) => ({
    ticketId: row.ticket,
    customerId: row.customer,
    timestamp: row.observed,
    ticketWriter: "GSLIVE",
    riskUsd: row.riskCents / 100,
    toWinUsd: row.toWinCents / 100,
    clvCents: null,
    alertTier: row.tier,
    alertBadge: "Shadow · " + row.tier,
    operatorDirective: "Shadow review only · no send",
    autoExecute: false,
    maxRecommendedStake: row.capUsd,
    // Keep missing context explicit so hydration cannot substitute demo values.
    agentId: "—",
    masterAgent: "—",
    sport: "",
    betType: "—",
    event: "—",
    selection: "—",
    lineDisplay: "—",
    oddsAmerican: "—",
  }));
  return {
    wagers,
    timestamp: new Date().toISOString(),
    autoExecute: false,
    totalRiskUsd: rows.reduce((sum, row) => sum + row.riskCents, 0) / 100,
    totalToWinUsd: rows.reduce((sum, row) => sum + row.toWinCents, 0) / 100,
    criticalSteamCount: rows.filter(
      (row) => row.tier === "CRITICAL" || row.tier === "STEAM",
    ).length,
    provenance: {
      kind: "capture",
      label: "Ticker shadow · qualifying tickets only",
      sourcePath: null,
      observedAt: rows[0]?.observed ?? null,
    },
  };
}
