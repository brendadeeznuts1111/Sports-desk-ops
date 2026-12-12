/**
 * Read-only SQLite inspection for the collector DO: schema listing,
 * `sqlite_stat1` presence/rows, or `EXPLAIN QUERY PLAN` for a single
 * `SELECT`/`WITH` statement with full-scan detection.
 *
 * Fail-closed by construction: the only statements ever executed are the
 * fixed schema/stat1 queries below and `EXPLAIN QUERY PLAN <validated
 * SELECT>`. A user-supplied query can never reach `sql.exec` unvalidated.
 *
 * @file workers/ppm-live-ticks/src/sqlite_inspect.ts
 */

const FORBIDDEN_SQL =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA|BEGIN|COMMIT|ROLLBACK)\b/i;

export type SqliteInspectMode = "explain" | "stat1" | "schema";

export interface SqliteInspectRequest {
  flavor?: "live" | "prematch";
  mode: SqliteInspectMode;
  query?: string;
  params?: unknown[];
}

export type SqliteInspectResult =
  | { mode: "schema"; objects: Record<string, SqlStorageValue>[] }
  | {
      mode: "stat1";
      stat1Present: boolean;
      rows: Record<string, SqlStorageValue>[];
    }
  | {
      mode: "explain";
      query: string;
      hasFullScan: boolean;
      plan: Record<string, SqlStorageValue>[];
    };

export function inspectSqliteReadOnly(
  sql: SqlStorage,
  mode: SqliteInspectMode,
  query?: string,
  params: unknown[] = [],
): SqliteInspectResult {
  if (mode === "schema") {
    return {
      mode,
      objects: sql
        .exec(
          "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name LIMIT 100",
        )
        .toArray(),
    };
  }

  if (mode === "stat1") {
    const hasStat1 =
      sql
        .exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1' LIMIT 1",
        )
        .toArray().length > 0;
    return hasStat1
      ? {
          mode,
          stat1Present: true,
          rows: sql
            .exec("SELECT tbl, idx, stat FROM sqlite_stat1 LIMIT 200")
            .toArray(),
        }
      : { mode, stat1Present: false, rows: [] };
  }

  if (mode !== "explain") {
    throw new Error("ERR_SQL_INVALID_MODE");
  }

  const trimmed = (query ?? "").trim().replace(/;+\s*$/, "");
  if (!trimmed || trimmed.includes(";") || trimmed.length > 4096) {
    throw new Error("ERR_SQL_INVALID_SINGLE_STATEMENT");
  }
  if (!/^(SELECT|WITH)\b/i.test(trimmed) || FORBIDDEN_SQL.test(trimmed)) {
    throw new Error("ERR_SQL_READONLY_SELECT_REQUIRED");
  }
  for (const param of params) {
    if (
      param !== null &&
      typeof param !== "string" &&
      typeof param !== "number"
    ) {
      throw new Error("ERR_SQL_INVALID_PARAMS");
    }
    if (typeof param === "number" && !Number.isFinite(param)) {
      throw new Error("ERR_SQL_INVALID_PARAMS");
    }
  }

  const plan = sql.exec(`EXPLAIN QUERY PLAN ${trimmed}`, ...params).toArray();
  const hasFullScan = plan.some((row) => {
    const detail = String(row.detail ?? "");
    return /\bSCAN\b/.test(detail) && !/\bCOVERING INDEX\b/.test(detail);
  });

  return { mode, query: trimmed, hasFullScan, plan };
}

/** Minimum spacing between automatic `ANALYZE` runs (24h). */
export const ANALYZE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a scheduled ANALYZE is due. `lastAnalyzedAtMs` is the persisted
 * `collector_meta.last_analyzed_at` value (epoch ms), or null/unparseable
 * when it has never run — both mean "due". The inspect endpoint above stays
 * strictly read-only; ANALYZE is only ever invoked by the DO's own cron
 * watchdog via `analyzeIfStale` in collector_do.ts.
 */
export function shouldAnalyze(
  lastAnalyzedAtMs: number | null,
  nowMs: number,
  intervalMs: number = ANALYZE_INTERVAL_MS,
): boolean {
  if (lastAnalyzedAtMs === null || !Number.isFinite(lastAnalyzedAtMs)) {
    return true;
  }
  return nowMs - lastAnalyzedAtMs >= intervalMs;
}

/**
 * Synchronous bearer comparison for callers that cannot await shared
 * `timingSafeBearerMatch` (clocks.ts, SHA-256 based). Length is checked
 * first, so this leaks token length only, never content.
 */
export function constantTimeBearerMatch(
  authHeader: string | null,
  expectedToken: string | undefined,
): boolean {
  if (!authHeader || !expectedToken || !authHeader.startsWith("Bearer "))
    return false;
  const provided = authHeader.slice(7);
  if (provided.length !== expectedToken.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) {
    diff |= provided.charCodeAt(i) ^ expectedToken.charCodeAt(i)!;
  }
  return diff === 0;
}
