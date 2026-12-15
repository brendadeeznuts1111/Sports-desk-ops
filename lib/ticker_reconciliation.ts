/** Read-only reconciliation. A group is a lookup key, never a replacement ticket. */
import type { Database } from "bun:sqlite";
import { demuxChannel } from "./f402_bet_ticker_delta.ts";
import { parseF402ServerTimestampMs } from "./f402_eastern_time.ts";
import { internalWagerBlob } from "./f402_pending_blob.ts";
import { LIVE_PENDING_DEFAULT_TICKER_CUSTOMER_CAP } from "./f402_live_pending.ts";
import { isOpenGsliveBet } from "./gslive_tally_rollup.ts";
import { hasOpenAmounts, pendingCents } from "./pending_evidence.ts";
import { isRecord } from "./shared_primitives.ts";
import { openSportsdeskSqlite } from "./sportsdesk_sqlite.ts";
import { liveIdentifier } from "./wager_integrity.ts";

type Rows = readonly unknown[];
export interface TickerProofReaders {
  readonly ticker: () => Promise<Rows>;
  readonly bets: (fromSec: number, toSec: number) => Promise<Rows>;
  readonly manager: (fromMs: number) => Promise<Rows>;
  readonly report: (customer: string) => Promise<Rows>;
}

const windowSeconds = 6 * 3600;
const maxReadMs = 60_000;

function digits(value: unknown) {
  const text = liveIdentifier(value);
  return text && /^\d{1,20}$/.test(text) ? text : null;
}

function owner(value: unknown) {
  const text = liveIdentifier(value)?.toUpperCase();
  return text && text !== "UNKNOWN" && /^[A-Z0-9_.-]{1,64}$/.test(text)
    ? text
    : null;
}

function agreesWithOwner(row: Record<string, unknown>, customer: string) {
  for (const key of ["customerID", "CustomerID", "customerId", "CustomerId"]) {
    const value = row[key];
    if (value == null || (typeof value === "string" && !value.trim())) continue;
    if (owner(value) !== customer) return false;
  }
  return true;
}

// A half-cent cannot establish parity. Do not round a provider price.
function usdCents(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parts = /^(\d{1,16})(?:\.(\d{1,2})0*)?$/.exec(String(value).trim());
  return parts
    ? pendingCents(parts[1] + (parts[2] ?? "").padEnd(2, "0"))
    : null;
}

async function indexFeeds(
  db: Database,
  ticker: Rows,
  bets: Rows,
  fromSec: number,
  toSec: number,
) {
  db.exec(`
    CREATE TABLE tape (g TEXT, wager TEXT, customer TEXT, stake INTEGER, win INTEGER, valid INTEGER, body BLOB);
    CREATE TABLE provider (g TEXT, ticket TEXT, customer TEXT, stake INTEGER, win INTEGER, valid INTEGER);
    CREATE TABLE pending (scope TEXT, ticket TEXT, customer TEXT, stake INTEGER, win INTEGER, valid INTEGER, leg TEXT, body BLOB);
    CREATE INDEX pending_ticket ON pending(ticket, scope);
  `);
  const tick = db.query("INSERT INTO tape VALUES(?,?,?,?,?,?,?)");
  for (const row of ticker) {
    if (!isRecord(row)) throw new Error("ERR_TICKER_ROW");
    if (demuxChannel(row.TicketWriter) !== "GSLIVE") continue;
    // Inspect the raw descriptor before control-character cleanup joins adjacent digits.
    const desc =
      typeof row.ShortDesc === "string" ? row.ShortDesc.trimStart() : "";
    const token = /^M\.G(\d+)(?=\s|$)/i.exec(desc);
    const group = digits(token?.[1]);
    const wager = digits(row.WagerNumber);
    const customer = owner(row.CustomerID);
    const time = parseF402ServerTimestampMs(row.InsertDateTime);
    const valid =
      group &&
      wager &&
      token &&
      customer &&
      agreesWithOwner(row, customer) &&
      !/M\.G\d/i.test(desc.slice(token[0].length)) &&
      (row.TicketNumber == null || digits(row.TicketNumber) === wager) &&
      time >= fromSec * 1000 &&
      time < (toSec + 1) * 1000;
    tick.run(
      group,
      wager,
      customer,
      pendingCents(row.AmountWagered),
      pendingCents(row.ToWinAmount),
      valid ? 1 : 0,
      valid ? await internalWagerBlob(row, "ticker") : null,
    );
  }
  const bet = db.query("INSERT INTO provider VALUES(?,?,?,?,?,?)");
  for (const row of bets) {
    if (!isRecord(row)) throw new Error("ERR_PROVIDER_ROW");
    const time = pendingCents(row.logTime);
    const valid =
      isOpenGsliveBet(row) &&
      String(row.partnerID) === "118" &&
      row.currency === "USD" &&
      /^(?:1|1\.0+)$/.test(String(row.exchangeRate)) &&
      time !== null &&
      time >= fromSec &&
      time <= toSec;
    bet.run(
      digits(row.betGroupId),
      digits(row.ticketNumber),
      owner(row.partnerUserID),
      usdCents(row.bet),
      usdCents(row.betGroupToWin),
      valid ? 1 : 0,
    );
  }
  // Identical repeated legs collapse. An extra owner, ticket, group, amount or
  // lifecycle state invalidates the association in either direction.
  db.exec(`
    CREATE TEMP TABLE linked AS
    WITH ticks AS (
      SELECT g,wager,customer,stake,win,valid,
        CASE WHEN count(body)=count(*) THEN min(body) END body,
        count(DISTINCT body)=1 AS consistent
      FROM tape GROUP BY g,wager,customer,stake,win,valid
    ), t AS (
      SELECT *, count(*) OVER (PARTITION BY g) AS groups_n, count(*) OVER (PARTITION BY wager) AS wagers_n
      FROM ticks
    ), b AS (
      SELECT *, count(*) OVER (PARTITION BY g) AS groups_n, count(*) OVER (PARTITION BY ticket) AS tickets_n
      FROM (SELECT DISTINCT * FROM provider)
    )
    SELECT t.wager,b.ticket,t.customer,t.stake,t.win,t.body,t.consistent,b.stake AS providerStake,b.win AS providerWin
    FROM t JOIN b USING(g,customer)
    WHERE t.valid AND b.valid AND b.ticket IS NOT NULL
      AND t.groups_n=1 AND t.wagers_n=1 AND b.groups_n=1 AND b.tickets_n=1;
    CREATE TEMP TABLE pairs AS SELECT wager,ticket,customer,stake,win,body,consistent FROM linked
      WHERE stake>0 AND stake=providerStake AND win=providerWin;
    CREATE UNIQUE INDEX pair_ticket ON pairs(ticket);
  `);
}

async function indexPending(db: Database, rows: Rows, scope: string) {
  const candidate = db.query("SELECT 1 FROM pairs WHERE ticket=?");
  const insert = db.query("INSERT INTO pending VALUES(?,?,?,?,?,?,?,?)");
  for (const row of rows) {
    if (!isRecord(row)) throw new Error("ERR_PENDING_ROW");
    const ticket = digits(row.TicketNumber);
    if (!ticket) throw new Error("ERR_PENDING_TICKET");
    // The manager book is much larger than the paired subset. Avoid decoding
    // unrelated descriptions or retaining them in the private database.
    if (!candidate.get(ticket)) continue;
    // Customer-scoped reports can leave customerID and Outcome blank. Only
    // Manager/getPending may establish ownership. Explicit contradictions veto it.
    const raw = row.customerID ?? row.CustomerID;
    const blank = raw == null || (typeof raw === "string" && raw.trim() === "");
    const customer = blank && scope ? scope : owner(raw);
    const valid =
      customer &&
      (!scope || customer === scope) &&
      agreesWithOwner(row, customer) &&
      row.WagerStatus === "P" &&
      (row.Outcome == null || row.Outcome === "" || row.Outcome === "P") &&
      hasOpenAmounts(row);
    insert.run(
      scope,
      ticket,
      customer,
      pendingCents(row.AmountWagered),
      pendingCents(row.ToWinAmount),
      valid ? 1 : 0,
      digits(row.WagerNumber),
      valid ? await internalWagerBlob(row, "pending") : null,
    );
  }
}

function count(db: Database, query: string) {
  return db.query<{ n: number }, []>(query).get()!.n;
}

/** No identifier, price, description, request or response body crosses this boundary. */
export async function verifyTickerPending(
  read: TickerProofReaders,
  now = Date.now,
) {
  const start = now();
  const toSec = Math.floor(start / 1000);
  const fromSec = toSec - windowSeconds;
  const fresh = () => {
    const at = now();
    if (at < start || at - start > maxReadMs) throw new Error("ERR_STALE_READ");
    return at;
  };
  const db = openSportsdeskSqlite(":memory:", { safeIntegers: false });
  let stage = "feeds";
  try {
    db.exec("PRAGMA temp_store=MEMORY");
    const [ticker, bets, manager] = await Promise.allSettled([
      read.ticker(),
      read.bets(fromSec, toSec),
      read.manager(fromSec * 1000),
    ]);
    if (
      ticker.status === "rejected" ||
      bets.status === "rejected" ||
      manager.status === "rejected"
    ) {
      stage =
        ticker.status === "rejected"
          ? "ticker"
          : bets.status === "rejected"
            ? "bets"
            : "manager";
      throw new Error("ERR_TICKER_INPUT");
    }
    fresh();
    stage = "identity";
    await indexFeeds(db, ticker.value, bets.value, fromSec, toSec);
    await indexPending(db, manager.value, "");
    db.exec(`
      CREATE TEMP TABLE owned AS SELECT p.* FROM pairs p JOIN pending m ON p.ticket=m.ticket
      GROUP BY p.ticket HAVING min(m.valid AND m.customer IS p.customer
         AND m.stake IS p.stake AND m.win IS p.win)=1;
    `);
    const scopes = db
      .query<{ customer: string; tickets: number }, [number]>(
        "SELECT customer,count(*) tickets FROM owned GROUP BY customer ORDER BY customer LIMIT ?",
      )
      .all(LIVE_PENDING_DEFAULT_TICKER_CUSTOMER_CAP);
    stage = "report";
    for (const { customer } of scopes) {
      fresh();
      const report = await read.report(customer);
      await indexPending(db, report, customer);
    }
    const managerMatched = count(db, "SELECT count(*) n FROM owned");
    const checked = scopes.reduce((sum, scope) => sum + scope.tickets, 0);
    stage = "blob";
    // Keep the original ticket-level confirmation measurable. Every leg must
    // occur in both reports, and every copy must match the ticker's bytes.
    const internalBlob = db
      .query<{ matched: number; unavailable: number; conflicts: number }, []>(
        `
      WITH confirmed AS (
        SELECT p.ticket,p.body,p.consistent FROM owned p JOIN pending r ON p.ticket=r.ticket AND r.scope!=''
        GROUP BY p.ticket HAVING min(r.valid AND r.scope IS p.customer
          AND r.customer IS p.customer AND r.stake IS p.stake AND r.win IS p.win)=1
      ), legs AS (
        SELECT c.ticket,r.leg,
          min(c.body IS NOT NULL AND r.leg IS NOT NULL AND r.body IS NOT NULL) AS available,
          count(DISTINCT r.scope)=2 AND min(c.consistent AND r.body IS c.body) AS agrees
        FROM confirmed c JOIN pending r USING(ticket) GROUP BY c.ticket,r.leg
      ), tickets AS (
        SELECT ticket,min(available) AS ready,min(agrees) AS agrees FROM legs GROUP BY ticket
      )
      SELECT count(*) FILTER (WHERE ready AND agrees) matched,
             count(*) FILTER (WHERE NOT ready) unavailable,
             count(*) FILTER (WHERE ready AND NOT agrees) conflicts FROM tickets
    `,
      )
      .get()!;
    const end = fresh();
    return {
      ok: true,
      mode: "read-only",
      startedAt: new Date(start).toISOString(),
      finishedAt: new Date(end).toISOString(),
      windowSeconds,
      tickerRows: ticker.value.length,
      betLegs: bets.value.length,
      managerLegs: manager.value.length,
      gsliveTickerRows: count(db, "SELECT count(*) n FROM tape"),
      openLinks: count(db, "SELECT count(*) n FROM linked"),
      invalidAmounts: count(
        db,
        "SELECT count(*) n FROM linked WHERE stake IS NULL OR win IS NULL OR providerStake IS NULL OR providerWin IS NULL OR stake=0 OR providerStake=0",
      ),
      exactPairs: count(db, "SELECT count(*) n FROM pairs"),
      managerMatched,
      customersChecked: scopes.length,
      checked,
      unchecked: managerMatched - checked,
      pendingConfirmed:
        internalBlob.matched +
        internalBlob.unavailable +
        internalBlob.conflicts,
      internalBlob,
      verified: internalBlob.matched,
      directTicketMatches: count(
        db,
        "SELECT count(*) n FROM owned WHERE ticket=wager",
      ),
    } as const;
  } catch (error) {
    return {
      ok: false,
      mode: "read-only",
      verified: null,
      internalBlob: null,
      stage,
      reason:
        error instanceof Error && error.message === "ERR_STALE_READ"
          ? "stale"
          : "unavailable",
    } as const;
  } finally {
    db.close();
  }
}
