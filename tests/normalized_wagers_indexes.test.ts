import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  insertNormalizedWagers,
  normalizeWager,
} from "../lib/portal_period_taxonomy.ts";

/**
 * `insertNormalizedWagers` creates one index per predicate shape. These plans pin that each
 * query the projection serves (customer + time, agent + time, time window) is a SEARCH on its
 * own index, never a full-table SCAN, and that the DESC index order satisfies ORDER BY without a
 * temporary B-tree. Ids are synthetic.
 */

const QUERIES = {
  customerTime: {
    index: "idx_nw_customer_ts",
    sql: "SELECT wager_number FROM normalized_wagers WHERE customer_id = ?1 AND inserted_at >= ?2 ORDER BY inserted_at DESC",
    params: ["TESTC1", "2026-11-01 00:00:00"],
  },
  agentTime: {
    index: "idx_nw_agent_ts",
    sql: "SELECT wager_number FROM normalized_wagers WHERE agent_id = ?1 AND inserted_at >= ?2 ORDER BY inserted_at DESC",
    params: ["TESTA1", "2026-11-01 00:00:00"],
  },
  timeWindow: {
    index: "idx_nw_inserted_at",
    sql: "SELECT wager_number FROM normalized_wagers WHERE inserted_at >= ?1 AND inserted_at < ?2 ORDER BY inserted_at DESC",
    params: ["2026-11-01 00:00:00", "2026-11-03 00:00:00"],
  },
} as const;

function wager(n: number, customer: string, agent: string, insertedAt: string) {
  return normalizeWager({
    WagerNumber: `T${n}`,
    WagerType: "S",
    Period: "Game",
    ShortDesc: "Synthetic Over 41.5 -110",
    Risk: 10 + n,
    CustomerID: customer,
    AgentID: agent,
    Sport: "Football",
    TicketWriter: "Internet",
    InsertDateTime: insertedAt,
  });
}

function planDetails(
  db: Database,
  sql: string,
  params: readonly string[],
): string[] {
  const rows = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
    detail: string;
  }>;
  return rows.map((row) => row.detail);
}

function expectIndexedPlan(db: Database): void {
  for (const [name, query] of Object.entries(QUERIES)) {
    const details = planDetails(db, query.sql, query.params);
    const joined = `${name}: ${details.join(" | ")}`;
    expect(joined).toMatch(
      new RegExp(
        `SEARCH normalized_wagers USING (COVERING )?INDEX ${query.index} `,
      ),
    );
    expect(details.some((d) => /^SCAN normalized_wagers\b/.test(d))).toBe(
      false,
    );
    expect(details.some((d) => d.includes("USE TEMP B-TREE"))).toBe(false);
  }
}

describe("normalized_wagers predicate indexes", () => {
  test("the three targeted indexes exist after the first insert", () => {
    const db = new Database(":memory:");
    insertNormalizedWagers(db, []);
    const indexes = db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'normalized_wagers' AND name LIKE 'idx_nw_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    expect(indexes.map((row) => row.name)).toEqual([
      "idx_nw_agent_ts",
      "idx_nw_customer_ts",
      "idx_nw_inserted_at",
    ]);
    db.close();
  });

  test("every predicate searches its own index on a fresh table", () => {
    const db = new Database(":memory:");
    insertNormalizedWagers(db, []);
    expectIndexedPlan(db);
    db.close();
  });

  test("the plans still use the indexes after ANALYZE on a populated table", () => {
    const db = new Database(":memory:");
    const rows = [];
    for (let n = 0; n < 400; n++) {
      const day = String(1 + (n % 5)).padStart(2, "0");
      rows.push(
        wager(n, `TESTC${n % 40}`, `TESTA${n % 8}`, `2026-11-${day} 12:00:00`),
      );
    }
    insertNormalizedWagers(db, rows);
    db.run("ANALYZE");
    expectIndexedPlan(db);
    db.close();
  });

  test("an index-served query returns the same rows in insertion-time order", () => {
    const db = new Database(":memory:");
    insertNormalizedWagers(db, [
      wager(1, "TESTC1", "TESTA1", "2026-11-01 09:00:00"),
      wager(2, "TESTC1", "TESTA1", "2026-11-02 09:00:00"),
      wager(3, "TESTC2", "TESTA1", "2026-11-02 10:00:00"),
      wager(4, "TESTC1", "TESTA2", "2026-10-30 09:00:00"),
    ]);
    const byCustomer = db
      .query(QUERIES.customerTime.sql)
      .all(...QUERIES.customerTime.params) as Array<{ wager_number: string }>;
    expect(byCustomer.map((r) => r.wager_number)).toEqual(["T2", "T1"]);
    const byAgent = db
      .query(QUERIES.agentTime.sql)
      .all(...QUERIES.agentTime.params) as Array<{ wager_number: string }>;
    expect(byAgent.map((r) => r.wager_number)).toEqual(["T3", "T2", "T1"]);
    const inWindow = db
      .query(QUERIES.timeWindow.sql)
      .all(...QUERIES.timeWindow.params) as Array<{ wager_number: string }>;
    expect(inWindow.map((r) => r.wager_number)).toEqual(["T3", "T2", "T1"]);
    db.close();
  });
});
