/**
 * @file lib/board_projection_sqlite.ts
 * @description Disposable SQLite projection of archived XML-ingest board generations.
 *
 * The database is a cache of R2. Schema changes bump `PRAGMA user_version` and
 * the next open drops and rebuilds. Rows with `eventId32 == 0` are not inserted;
 * they are counted on the generation. Latest-generation reads use
 * `SELECT max(generation_u32)` (an `ORDER BY generation_u32 DESC LIMIT 1` scans).
 * Call `analyze` after a bulk load so the event/market plans search the covering
 * index. Pruning deletes generation rows only; it never deletes R2 objects.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "bun:sqlite";
import {
  MARKET_KIND_MASK,
  MARKET_KIND_SHIFT,
  PERIOD_MASK,
  PERIOD_SHIFT,
  SUB_SPORT_MASK,
  SUB_SPORT_SHIFT,
  WAGER_TYPE_MASK,
  WAGER_TYPE_SHIFT,
} from "../src/lib/portal_taxonomy_normalizer.ts";
import { openSportsdeskSqlite, sqlInt } from "./sportsdesk_sqlite.ts";
import type { TraceId } from "./trace_id.ts";

/** ~24h of a 60s ingest cadence. */
export const DEFAULT_RETAIN_GENERATIONS = 1440;

export const BOARD_PROJECTION_SCHEMA_VERSION = 1;

/** Repo-relative default. `scratch/` is gitignored. */
export const DEFAULT_BOARD_PROJECTION_RELATIVE_PATH =
  "scratch/board/board_projection.sqlite";

export type BoardChunkEncoding = "identity" | "zstd";

export interface BoardOddsRow {
  readonly rowIndex: number;
  readonly eventId32: number;
  readonly marketKey15: number;
  readonly lineHundredths: number | null;
  readonly lineUnknown: 0 | 1;
}

export interface BoardGenerationWrite {
  readonly generationU32: number;
  readonly generationKey: string;
  readonly merkleRootSha256: string;
  readonly prevGenerationKey: string | null;
  readonly chunkKey: string;
  readonly chunkEncoding: BoardChunkEncoding;
  readonly watermarkCursor: string;
  readonly dataWindowMaxEpochMs: number;
  readonly r2PublishedAtEpochMs: number;
  readonly rowCount: number;
  readonly lineUnknownCount: number;
  readonly missingEventIdCount: number;
  readonly duplicateKeyCount: number;
  readonly ingestTraceId: string | null;
  readonly projectionTraceId: TraceId;
  readonly projectedAtEpochMs: number;
  readonly odds: readonly BoardOddsRow[];
}

export type BoardProjectOutcome = "inserted" | "skipped";

const SHA256_HEX = /^[0-9a-f]{64}$/;

function virtualColumn(name: string, shift: number, mask: number): string {
  return `${name} INTEGER GENERATED ALWAYS AS ((market_key15 >> ${shift}) & ${mask}) VIRTUAL`;
}

const CREATE_GENERATIONS = `
CREATE TABLE board_generations (
  generation_u32 INTEGER PRIMARY KEY CHECK (generation_u32 BETWEEN 1 AND 4294967295),
  generation_key TEXT NOT NULL UNIQUE,
  merkle_root_sha256 TEXT NOT NULL UNIQUE CHECK (length(merkle_root_sha256) = 64),
  prev_generation_key TEXT,
  chunk_key TEXT NOT NULL,
  chunk_encoding TEXT NOT NULL CHECK (chunk_encoding IN ('identity', 'zstd')),
  watermark_cursor TEXT NOT NULL,
  data_window_max_epoch_ms INTEGER NOT NULL,
  r2_published_at_epoch_ms INTEGER NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count >= 0),
  line_unknown_count INTEGER NOT NULL CHECK (line_unknown_count >= 0),
  missing_event_id_count INTEGER NOT NULL DEFAULT 0,
  duplicate_key_count INTEGER NOT NULL DEFAULT 0,
  ingest_trace_id TEXT,
  projection_trace_id TEXT NOT NULL,
  projected_at_epoch_ms INTEGER NOT NULL
) STRICT
`;

const CREATE_ODDS = `
CREATE TABLE board_odds (
  generation_u32 INTEGER NOT NULL REFERENCES board_generations(generation_u32) ON DELETE CASCADE,
  row_index INTEGER NOT NULL CHECK (row_index >= 0),
  event_id32 INTEGER NOT NULL CHECK (event_id32 BETWEEN 1 AND 4294967295),
  market_key15 INTEGER NOT NULL CHECK (market_key15 BETWEEN 0 AND 32767),
  line_hundredths INTEGER CHECK (line_hundredths BETWEEN -2147483648 AND 2147483647),
  line_unknown INTEGER NOT NULL CHECK (line_unknown IN (0, 1)),
  ${virtualColumn("sub_sport_code6", SUB_SPORT_SHIFT, SUB_SPORT_MASK)},
  ${virtualColumn("wager_type_code3", WAGER_TYPE_SHIFT, WAGER_TYPE_MASK)},
  ${virtualColumn("period_code4", PERIOD_SHIFT, PERIOD_MASK)},
  ${virtualColumn("market_kind_code2", MARKET_KIND_SHIFT, MARKET_KIND_MASK)},
  CHECK ((line_unknown = 1) = (line_hundredths IS NULL)),
  PRIMARY KEY (generation_u32, row_index)
) STRICT, WITHOUT ROWID
`;

const CREATE_ODDS_INDEX = `
CREATE INDEX IF NOT EXISTS board_odds_event_market_gen_cov
  ON board_odds (
    event_id32,
    market_key15,
    generation_u32 DESC,
    line_hundredths,
    line_unknown
  )
`;

/**
 * Queries the projection serves. Latest generation is `max(generation_u32)`.
 * `ORDER BY generation_u32 DESC LIMIT 1` scans `board_generations` even after
 * `ANALYZE` and is not one of these statements.
 */
export const BOARD_PROJECTION_SQL = {
  currentLine: `
    SELECT row_index, line_hundredths, line_unknown, generation_u32
    FROM board_odds
    WHERE event_id32 = ?1
      AND market_key15 = ?2
      AND generation_u32 = (SELECT max(generation_u32) FROM board_generations)
    ORDER BY row_index
  `,
  lineAsOfGeneration: `
    SELECT row_index, line_hundredths, line_unknown
    FROM board_odds
    WHERE event_id32 = ?1
      AND market_key15 = ?2
      AND generation_u32 = ?3
    ORDER BY row_index
  `,
  wholeGeneration: `
    SELECT row_index, event_id32, market_key15, line_hundredths, line_unknown
    FROM board_odds
    WHERE generation_u32 = ?1
    ORDER BY row_index
  `,
  latestGeneration: `
    SELECT max(generation_u32) AS generation_u32 FROM board_generations
  `,
  prune: `
    DELETE FROM board_generations WHERE generation_u32 < ?1
  `,
} as const;

function pragmaUserVersion(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as {
    user_version: number | bigint;
  };
  return sqlInt(row.user_version);
}

function createSchema(db: Database): void {
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec("DROP TABLE IF EXISTS board_odds");
  db.exec("DROP TABLE IF EXISTS board_generations");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(CREATE_GENERATIONS);
  db.exec(CREATE_ODDS);
  db.exec(CREATE_ODDS_INDEX);
  db.exec(`PRAGMA user_version = ${BOARD_PROJECTION_SCHEMA_VERSION}`);
}

export class BoardProjection {
  /** Open the projection, rebuilding when `user_version` is not current. */
  static open(path: string): Database {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    const db = openSportsdeskSqlite(path);
    db.exec("PRAGMA foreign_keys = ON");
    if (pragmaUserVersion(db) !== BOARD_PROJECTION_SCHEMA_VERSION) {
      createSchema(db);
    } else {
      db.exec(CREATE_ODDS_INDEX);
    }
    return db;
  }

  /**
   * Insert one generation, or skip when the same generation is already stored
   * under the same merkle root. A stored generation whose root differs throws
   * `ERR_BOARD_PROJECTION_DIVERGED` and writes nothing.
   */
  static projectGeneration(
    db: Database,
    write: BoardGenerationWrite,
  ): BoardProjectOutcome {
    if (!SHA256_HEX.test(write.merkleRootSha256)) {
      throw new Error(
        "ERR_BOARD_PROJECTION_DIVERGED: merkle_root_sha256 is not 64 lowercase hex characters",
      );
    }
    if (write.odds.length + write.missingEventIdCount !== write.rowCount) {
      throw new Error(
        "ERR_DOD_CSR_CONSERVATION_BREACH: odds rows plus missing event ids do not equal row_count",
      );
    }
    const insert = db.transaction((row: BoardGenerationWrite) => {
      const existing = db
        .query(
          "SELECT merkle_root_sha256 FROM board_generations WHERE generation_u32 = ?1",
        )
        .get(row.generationU32) as
        { merkle_root_sha256: string } | null | undefined;
      if (existing !== null && existing !== undefined) {
        if (existing.merkle_root_sha256 !== row.merkleRootSha256) {
          throw new Error(
            `ERR_BOARD_PROJECTION_DIVERGED: generation ${row.generationU32} is stored as ${existing.merkle_root_sha256}, archive has ${row.merkleRootSha256}`,
          );
        }
        return "skipped" as const;
      }
      db.run(
        `INSERT INTO board_generations (
          generation_u32, generation_key, merkle_root_sha256, prev_generation_key,
          chunk_key, chunk_encoding, watermark_cursor, data_window_max_epoch_ms,
          r2_published_at_epoch_ms, row_count, line_unknown_count,
          missing_event_id_count, duplicate_key_count, ingest_trace_id,
          projection_trace_id, projected_at_epoch_ms
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)`,
        [
          row.generationU32,
          row.generationKey,
          row.merkleRootSha256,
          row.prevGenerationKey,
          row.chunkKey,
          row.chunkEncoding,
          row.watermarkCursor,
          row.dataWindowMaxEpochMs,
          row.r2PublishedAtEpochMs,
          row.rowCount,
          row.lineUnknownCount,
          row.missingEventIdCount,
          row.duplicateKeyCount,
          row.ingestTraceId,
          row.projectionTraceId,
          row.projectedAtEpochMs,
        ],
      );
      const odds = db.prepare(
        `INSERT INTO board_odds (
          generation_u32, row_index, event_id32, market_key15, line_hundredths, line_unknown
        ) VALUES (?1,?2,?3,?4,?5,?6)`,
      );
      for (const odd of row.odds) {
        if (odd.eventId32 === 0) {
          throw new Error(
            "ERR_DOD_CSR_CONSERVATION_BREACH: event id 0 cannot be inserted into board_odds",
          );
        }
        odds.run(
          row.generationU32,
          odd.rowIndex,
          odd.eventId32,
          odd.marketKey15,
          odd.lineHundredths,
          odd.lineUnknown,
        );
      }
      return "inserted" as const;
    });
    return insert(write);
  }

  /** Refresh planner stats. Event/market plans need this before they use the covering index. */
  static analyze(db: Database): void {
    db.exec("ANALYZE");
  }

  /**
   * Keep the newest `retainGenerations` generation numbers (by `generation_u32`,
   * which is the ingest order). Odds rows leave with their generation via
   * `ON DELETE CASCADE`. Returns the number of generation rows deleted.
   */
  static prune(db: Database, retainGenerations: number): number {
    if (!Number.isInteger(retainGenerations) || retainGenerations < 1) {
      throw new Error(
        "ERR_SYNC_BOARD_USAGE: --retain-generations must be an integer >= 1",
      );
    }
    const latest = BoardProjection.latestGeneration(db);
    if (latest === null) return 0;
    const cutoff = latest - retainGenerations + 1;
    if (cutoff <= 1) return 0;
    const result = db.run(BOARD_PROJECTION_SQL.prune, [cutoff]);
    return sqlInt(result.changes);
  }

  static latestGeneration(db: Database): number | null {
    const row = db.query(BOARD_PROJECTION_SQL.latestGeneration).get() as {
      generation_u32: number | bigint | null;
    };
    if (row.generation_u32 === null) return null;
    return sqlInt(row.generation_u32);
  }

  /**
   * sha256 over `gen|row|event|market|line|unknown\\n` for every odds row, ordered
   * by `(generation_u32, row_index)`. A null line is an empty field.
   */
  static projectionSha256(db: Database): string {
    const rows = db
      .query(
        `SELECT generation_u32, row_index, event_id32, market_key15, line_hundredths, line_unknown
         FROM board_odds
         ORDER BY generation_u32, row_index`,
      )
      .all() as Array<{
      generation_u32: number | bigint;
      row_index: number | bigint;
      event_id32: number | bigint;
      market_key15: number | bigint;
      line_hundredths: number | bigint | null;
      line_unknown: number | bigint;
    }>;
    const hasher = new Bun.CryptoHasher("sha256");
    for (const row of rows) {
      const line =
        row.line_hundredths === null ? "" : String(sqlInt(row.line_hundredths));
      hasher.update(
        `${sqlInt(row.generation_u32)}|${sqlInt(row.row_index)}|${sqlInt(row.event_id32)}|${sqlInt(row.market_key15)}|${line}|${sqlInt(row.line_unknown)}\n`,
      );
    }
    return hasher.digest("hex");
  }
}
