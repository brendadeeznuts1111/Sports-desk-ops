import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { traceId } from "../lib/trace_id.ts";
import { sqlInt } from "../lib/sportsdesk_sqlite.ts";
import {
  BOARD_PROJECTION_SCHEMA_VERSION,
  BOARD_PROJECTION_SQL,
  BoardProjection,
  DEFAULT_RETAIN_GENERATIONS,
  type BoardGenerationWrite,
  type BoardOddsRow,
} from "../lib/board_projection_sqlite.ts";
import { packSubSportComboKey15 } from "../src/lib/portal_taxonomy_normalizer.ts";

const TRACE = traceId("0190a6e4-3c5b-7d2e-9f10-123456789abc");

function sha(n: number): string {
  return n.toString(16).padStart(64, "a");
}

function odds(
  rowIndex: number,
  eventId32: number,
  marketKey15: number,
  line: number | null,
): BoardOddsRow {
  return {
    rowIndex,
    eventId32,
    marketKey15,
    lineHundredths: line,
    lineUnknown: line === null ? 1 : 0,
  };
}

function generation(
  generationU32: number,
  rows: readonly BoardOddsRow[],
  missingEventIdCount = 0,
): BoardGenerationWrite {
  return {
    generationU32,
    generationKey: `generations/xml-ingest/gen-${generationU32}`,
    merkleRootSha256: sha(generationU32),
    prevGenerationKey:
      generationU32 === 1
        ? null
        : `generations/xml-ingest/gen-${generationU32 - 1}`,
    chunkKey: `chunks/${sha(generationU32)}.bin`,
    chunkEncoding: "identity",
    watermarkCursor: `wm-${generationU32}`,
    dataWindowMaxEpochMs: 1_700_000_000_000,
    r2PublishedAtEpochMs: 1_700_000_000_000,
    rowCount: rows.length + missingEventIdCount,
    lineUnknownCount: rows.filter((row) => row.lineUnknown === 1).length,
    missingEventIdCount,
    duplicateKeyCount: 0,
    ingestTraceId: TRACE,
    projectionTraceId: TRACE,
    projectedAtEpochMs: 1_700_000_000_100,
    odds: rows,
  };
}

function planDetails(
  db: Database,
  sql: string,
  params: readonly number[],
): string[] {
  const rows = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
    detail: string;
  }>;
  return rows.map((row) => row.detail);
}

describe("board projection sqlite", () => {
  test("retains 1440 generations by default and rebuilds an older user_version", () => {
    expect(DEFAULT_RETAIN_GENERATIONS).toBe(1440);
    const dir = mkdtempSync(join(tmpdir(), "board-projection-"));
    const path = join(dir, "board.sqlite");
    const db = BoardProjection.open(path);
    expect(
      BoardProjection.projectGeneration(
        db,
        generation(1, [odds(0, 7, 1, 100)]),
      ),
    ).toBe("inserted");
    db.exec("PRAGMA user_version = 0");
    db.close();
    const rebuilt = BoardProjection.open(path);
    const version = rebuilt.query("PRAGMA user_version").get() as {
      user_version: number | bigint;
    };
    expect(sqlInt(version.user_version)).toBe(BOARD_PROJECTION_SCHEMA_VERSION);
    expect(BoardProjection.latestGeneration(rebuilt)).toBeNull();
    rebuilt.close();
  });

  test("skips event id 0, stores virtual taxonomy columns, and cascades a prune", () => {
    const db = BoardProjection.open(":memory:");
    const packed = packSubSportComboKey15(1, 2, 3, 1);
    expect(
      BoardProjection.projectGeneration(
        db,
        generation(1, [odds(0, 11, packed, 350), odds(2, 11, packed, null)], 1),
      ),
    ).toBe("inserted");
    const stored = db
      .query(
        `SELECT row_index, event_id32, sub_sport_code6, wager_type_code3, period_code4,
                market_kind_code2, line_hundredths, line_unknown
         FROM board_odds ORDER BY row_index`,
      )
      .all() as Array<Record<string, number | bigint | null>>;
    expect(stored.map((row) => sqlInt(row.row_index))).toEqual([0, 2]);
    expect(stored.map((row) => sqlInt(row.event_id32))).toEqual([11, 11]);
    expect(sqlInt(stored[0]!.sub_sport_code6 as number | bigint)).toBe(1);
    expect(sqlInt(stored[0]!.wager_type_code3 as number | bigint)).toBe(2);
    expect(sqlInt(stored[0]!.period_code4 as number | bigint)).toBe(3);
    expect(sqlInt(stored[0]!.market_kind_code2 as number | bigint)).toBe(1);
    expect(stored[1]!.line_hundredths).toBeNull();
    expect(sqlInt(stored[1]!.line_unknown as number | bigint)).toBe(1);
    const counts = db
      .query(
        "SELECT missing_event_id_count, line_unknown_count, row_count FROM board_generations",
      )
      .get() as Record<string, number | bigint>;
    expect(sqlInt(counts.missing_event_id_count)).toBe(1);
    expect(sqlInt(counts.line_unknown_count)).toBe(1);
    expect(sqlInt(counts.row_count)).toBe(3);
    expect(() =>
      db.run(
        "INSERT INTO board_odds (generation_u32, row_index, event_id32, market_key15, line_hundredths, line_unknown) VALUES (1, 3, 4, 1, 10, 1)",
      ),
    ).toThrow();
    BoardProjection.projectGeneration(
      db,
      generation(2, [odds(0, 11, packed, 400)]),
    );
    expect(BoardProjection.prune(db, 1)).toBe(1);
    expect(BoardProjection.latestGeneration(db)).toBe(2);
    const remaining = db
      .query("SELECT count(*) AS n FROM board_odds")
      .get() as {
      n: number | bigint;
    };
    expect(sqlInt(remaining.n)).toBe(1);
    db.close();
  });

  test("is idempotent for the same generation and root, and diverges on a different root", () => {
    const db = BoardProjection.open(":memory:");
    const first = generation(1, [odds(0, 4, 1, 25)]);
    expect(BoardProjection.projectGeneration(db, first)).toBe("inserted");
    expect(BoardProjection.projectGeneration(db, first)).toBe("skipped");
    expect(() =>
      BoardProjection.projectGeneration(db, {
        ...first,
        merkleRootSha256: sha(99),
      }),
    ).toThrow("ERR_BOARD_PROJECTION_DIVERGED");
    const roots = db
      .query("SELECT merkle_root_sha256 FROM board_generations")
      .all() as Array<{ merkle_root_sha256: string }>;
    expect(roots.map((row) => row.merkle_root_sha256)).toEqual([
      first.merkleRootSha256,
    ]);
    db.close();
  });

  test("verify hash is the ordered gen|row|event|market|line|unknown lines", () => {
    const db = BoardProjection.open(":memory:");
    BoardProjection.projectGeneration(
      db,
      generation(1, [odds(0, 4, 8, 25), odds(1, 4, 8, null)]),
    );
    const hash = BoardProjection.projectionSha256(db);
    expect(hash).toBe(BoardProjection.projectionSha256(db));
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update("1|0|4|8|25|0\n");
    hasher.update("1|1|4|8||1\n");
    expect(hash).toBe(hasher.digest("hex"));
    db.close();
  });

  test("latest generation is max(), and the served plans search after ANALYZE", () => {
    const db = BoardProjection.open(":memory:");
    const market = packSubSportComboKey15(1, 0, 0, 0);
    for (let generationU32 = 1; generationU32 <= 8; generationU32 += 1) {
      const rows: BoardOddsRow[] = [];
      for (let row = 0; row < 200; row += 1) {
        rows.push(odds(row, 1 + (row % 40), row % 5, (row % 11) * 25));
      }
      BoardProjection.projectGeneration(db, generation(generationU32, rows));
    }
    const queries: Array<[string, string, readonly number[]]> = [
      ["current", BOARD_PROJECTION_SQL.currentLine, [1, market % 5]],
      ["asof", BOARD_PROJECTION_SQL.lineAsOfGeneration, [1, 2, 4]],
      ["whole", BOARD_PROJECTION_SQL.wholeGeneration, [4]],
      ["latest", BOARD_PROJECTION_SQL.latestGeneration, []],
      ["prune", BOARD_PROJECTION_SQL.prune, [2]],
    ];
    const before = Object.fromEntries(
      queries.map(([name, sql, params]) => [
        name,
        planDetails(db, sql, params).join(" | "),
      ]),
    );
    expect(before.asof).not.toContain("board_odds_event_market_gen_cov");
    expect(BOARD_PROJECTION_SQL.latestGeneration).toContain(
      "max(generation_u32)",
    );
    expect(BOARD_PROJECTION_SQL.latestGeneration).not.toContain("ORDER BY");
    const forbidden =
      "SELECT generation_u32 FROM board_generations ORDER BY generation_u32 DESC LIMIT 1";
    expect(planDetails(db, forbidden, []).join(" | ")).toMatch(/\bSCAN\b/);

    BoardProjection.analyze(db);

    for (const [name, sql, params] of queries) {
      const details = planDetails(db, sql, params);
      const joined = `${name}: ${details.join(" | ")}`;
      expect(joined).toMatch(/\bSEARCH\b/);
      expect(joined).not.toMatch(/\bSCAN\b/);
    }
    expect(
      planDetails(db, BOARD_PROJECTION_SQL.lineAsOfGeneration, [1, 2, 4]).join(
        " | ",
      ),
    ).toContain("board_odds_event_market_gen_cov");
    expect(planDetails(db, forbidden, []).join(" | ")).toMatch(/\bSCAN\b/);
    expect(BoardProjection.latestGeneration(db)).toBe(8);
    const current = db
      .query(BOARD_PROJECTION_SQL.currentLine)
      .all(3, 2) as Array<{
      generation_u32: number | bigint;
    }>;
    expect(new Set(current.map((row) => sqlInt(row.generation_u32)))).toEqual(
      new Set([8]),
    );
    db.close();
  });
});
