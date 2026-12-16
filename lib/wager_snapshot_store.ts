/**
 * @file wager_snapshot_store.ts
 * @description Pull the live-wagers and f402-bet-ticker R2 snapshots read-only, load them into a
 * bun:sqlite `wagers` table, and export rejected wagers by partner and insert date.
 *
 * Sources and what they can answer:
 * - `live-wagers/latest.json` is the F402 getBetTicker `{ LIST: [...] }` feed, one row per wager.
 *   Rows carry CustomerID, AgentID, InsertDateTime and (sometimes) the F402 WagerStatus code.
 * - `f402-bet-ticker/latest.json` is the sanitized Bridge 3a aggregate (counts by channel and wager
 *   type, `x-amz-meta-pii: none`). It has no wager rows, so it loads into `snapshots` only.
 *
 * A filter the loaded data cannot answer is an error, never an empty result: partner is matched
 * exactly on a partner column, and only when some loaded row carries one; state=rejected needs a
 * state vocabulary that contains "rejected". F402 WagerStatus (W/L/X/P) does not.
 */

import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { toLiveWager } from "./live_wagers.ts";
import {
  isS3Error,
  resolveR2S3Options,
  resolveSecretBackedEnv,
  type BunSecretsReader,
  type R2S3Env,
} from "./r2_s3_client.ts";
import { openSportsdeskSqlite } from "./sportsdesk_sqlite.ts";

export const WAGER_SNAPSHOT_BUCKET = "sportsdesk-ops-reports";
export const LIVE_WAGERS_KEY = "live-wagers/latest.json";
export const BET_TICKER_KEY = "f402-bet-ticker/latest.json";
export const WAGER_SNAPSHOT_KEYS = [LIVE_WAGERS_KEY, BET_TICKER_KEY] as const;
export type WagerSnapshotKey = (typeof WAGER_SNAPSHOT_KEYS)[number];

/** Exact raw-row keys accepted as the partner column. None appears in the captured ticker rows. */
export const PARTNER_ROW_KEYS = [
  "PartnerID",
  "PartnerId",
  "partnerId",
  "partner_id",
] as const;
/** Raw-row keys that carry a named wager state (GSLive vocabulary includes "rejected"). */
export const STATE_ROW_KEYS = [
  "State",
  "state",
  "betState",
  "BetState",
] as const;
/** F402 WagerStatus codes (vendor getWagerStatus). There is no rejected code. */
export const F402_WAGER_STATUS_STATES: Readonly<Record<string, string>> = {
  W: "won",
  L: "lost",
  X: "cancelled_or_pushed",
  P: "pending",
};

export type WagerSnapshotErrorCode =
  | "ERR_UNSUPPORTED_FILTER"
  | "ERR_INVALID_FILTER"
  | "ERR_R2_CREDENTIALS_MISSING"
  | "ERR_SNAPSHOT_MISSING"
  | "ERR_SNAPSHOT_INVALID"
  | "ERR_PARTNER_FIELD_UNAVAILABLE"
  | "ERR_STATE_UNAVAILABLE";

/** Exit code per error, so scripts can branch without parsing text. */
export const WAGER_SNAPSHOT_EXIT_CODES: Readonly<
  Record<WagerSnapshotErrorCode, number>
> = {
  ERR_UNSUPPORTED_FILTER: 2,
  ERR_INVALID_FILTER: 2,
  ERR_R2_CREDENTIALS_MISSING: 3,
  ERR_SNAPSHOT_MISSING: 4,
  ERR_SNAPSHOT_INVALID: 4,
  ERR_PARTNER_FIELD_UNAVAILABLE: 5,
  ERR_STATE_UNAVAILABLE: 5,
};

export class WagerSnapshotError extends Error {
  override readonly name = "WagerSnapshotError";
  constructor(
    readonly code: WagerSnapshotErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface WagerSnapshot {
  readonly key: WagerSnapshotKey;
  /** Where the body came from: `r2://bucket/key` or a local path. */
  readonly origin: string;
  readonly payload: unknown;
}

export interface SnapshotColumns {
  readonly key: WagerSnapshotKey;
  readonly origin: string;
  readonly observedAt: string | null;
  readonly rowCount: number;
  /** Top-level keys of the object. */
  readonly topLevel: readonly string[];
  /** Union of keys across wager rows (live-wagers) or aggregate entries (bet ticker), sorted. */
  readonly rowKeys: readonly string[];
}

export type WagerRow = {
  readonly sourceKey: WagerSnapshotKey;
  readonly wagerNumber: number;
  readonly customerId: string;
  readonly login: string;
  readonly agentId: string;
  readonly agentLogin: string;
  readonly partnerId: string | null;
  readonly state: string | null;
  readonly wagerType: string;
  readonly ticketWriter: string;
  readonly amountWagered: number;
  readonly toWinAmount: number;
  readonly volumeAmount: number;
  readonly insertedAt: string;
};

export interface RejectedExportQuery {
  readonly partner: string;
  /** Inclusive `YYYY-MM-DD`, compared with the date part of the source's InsertDateTime. */
  readonly from: string;
  readonly to: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sortedKeys = (records: readonly Record<string, unknown>[]): string[] =>
  [...new Set(records.flatMap((record) => Object.keys(record)))].sort();

/** Reads the two snapshots: R2 through Bun.S3Client, or a local mirror directory. */
export class WagerSnapshotSource {
  /** Read-only pull of both keys. Missing credentials or objects throw, never fall back. */
  static async pullFromR2(
    options: {
      readonly bucket?: string;
      readonly env?: R2S3Env;
      readonly secrets?: BunSecretsReader | null;
    } = {},
  ): Promise<WagerSnapshot[]> {
    const env = await resolveSecretBackedEnv(
      options.env ?? Bun.env,
      options.secrets === undefined ? Bun.secrets : options.secrets,
    );
    const resolved = resolveR2S3Options(env);
    if (resolved === null)
      throw new WagerSnapshotError(
        "ERR_R2_CREDENTIALS_MISSING",
        "R2 read credentials are not configured: set R2_ACCESS_KEY_ID + R2_SECRET_ACCESS_KEY " +
          "(or CLOUDFLARE_R2_TOKEN_ID + CLOUDFLARE_R2_API_TOKEN) and CLOUDFLARE_ACCOUNT_ID, " +
          "or pass --snapshot-dir <dir> to read a local mirror.",
      );
    const bucket = options.bucket ?? WAGER_SNAPSHOT_BUCKET;
    const client = new Bun.S3Client({
      accessKeyId: resolved.accessKeyId,
      secretAccessKey: resolved.secretAccessKey,
      endpoint: resolved.endpoint,
      bucket,
      ...(resolved.sessionToken === undefined
        ? {}
        : { sessionToken: resolved.sessionToken }),
      ...(resolved.region === undefined ? {} : { region: resolved.region }),
    });
    return Promise.all(
      WAGER_SNAPSHOT_KEYS.map(async (key): Promise<WagerSnapshot> => {
        const origin = "r2://" + bucket + "/" + key;
        let text: string;
        try {
          text = await client.file(key).text();
        } catch (error) {
          if (
            isS3Error(error) &&
            (error as { code?: string }).code === "NoSuchKey"
          )
            throw new WagerSnapshotError(
              "ERR_SNAPSHOT_MISSING",
              origin + " does not exist",
            );
          throw new WagerSnapshotError(
            "ERR_SNAPSHOT_MISSING",
            origin +
              " could not be read: " +
              (error instanceof Error ? error.message : String(error)),
          );
        }
        return {
          key,
          origin,
          payload: WagerSnapshotSource.parse(origin, text),
        };
      }),
    );
  }

  /** Reads `<dir>/live-wagers/latest.json` and `<dir>/f402-bet-ticker/latest.json`. */
  static async readFromDir(dir: string): Promise<WagerSnapshot[]> {
    return Promise.all(
      WAGER_SNAPSHOT_KEYS.map(async (key): Promise<WagerSnapshot> => {
        const origin = join(dir, key);
        const file = Bun.file(origin);
        if (!(await file.exists()))
          throw new WagerSnapshotError(
            "ERR_SNAPSHOT_MISSING",
            origin + " does not exist",
          );
        return {
          key,
          origin,
          payload: WagerSnapshotSource.parse(origin, await file.text()),
        };
      }),
    );
  }

  static parse(origin: string, text: string): unknown {
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new WagerSnapshotError(
        "ERR_SNAPSHOT_INVALID",
        origin +
          " is not JSON: " +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }
}

/** The bun:sqlite store: one `wagers` table plus per-snapshot column metadata. */
export class WagerSnapshotStore {
  static readonly SCHEMA = [
    "CREATE TABLE wagers (" +
      "source_key TEXT NOT NULL, wager_number INTEGER NOT NULL, customer_id TEXT NOT NULL, " +
      "login TEXT NOT NULL, agent_id TEXT NOT NULL, agent_login TEXT NOT NULL, partner_id TEXT, " +
      "state TEXT, wager_type TEXT NOT NULL, ticket_writer TEXT NOT NULL, " +
      "amount_wagered REAL NOT NULL, to_win_amount REAL NOT NULL, volume_amount REAL NOT NULL, " +
      "inserted_at TEXT NOT NULL, PRIMARY KEY (source_key, wager_number)) STRICT",
    "CREATE INDEX wagers_partner_state_date ON wagers (partner_id, state, inserted_at)",
    "CREATE TABLE snapshots (" +
      "key TEXT PRIMARY KEY, origin TEXT NOT NULL, observed_at TEXT, row_count INTEGER NOT NULL, " +
      "top_level_json TEXT NOT NULL, row_keys_json TEXT NOT NULL, " +
      "has_partner INTEGER NOT NULL, has_named_state INTEGER NOT NULL) STRICT",
  ] as const;

  /** Opens `path` (default in-memory) and creates the schema. */
  static open(path = ":memory:"): Database {
    const db = openSportsdeskSqlite(path);
    db.run("DROP TABLE IF EXISTS wagers");
    db.run("DROP TABLE IF EXISTS snapshots");
    for (const statement of WagerSnapshotStore.SCHEMA) db.run(statement);
    return db;
  }

  static load(db: Database, snapshots: readonly WagerSnapshot[]): void {
    const insertWager = db.prepare(
      "INSERT OR REPLACE INTO wagers VALUES (" +
        "$sourceKey, $wagerNumber, $customerId, $login, $agentId, $agentLogin, $partnerId, $state, " +
        "$wagerType, $ticketWriter, $amountWagered, $toWinAmount, $volumeAmount, $insertedAt)",
    );
    const insertSnapshot = db.prepare(
      "INSERT OR REPLACE INTO snapshots VALUES (" +
        "$key, $origin, $observedAt, $rowCount, $topLevel, $rowKeys, $hasPartner, $hasNamedState)",
    );
    db.transaction(() => {
      for (const snapshot of snapshots) {
        const rows = WagerSnapshotStore.rawRows(snapshot);
        for (const row of rows)
          insertWager.run(WagerSnapshotStore.toWagerRow(snapshot.key, row));
        const columns = WagerSnapshotStore.columnsOf(snapshot);
        insertSnapshot.run({
          key: snapshot.key,
          origin: snapshot.origin,
          observedAt: columns.observedAt,
          rowCount: columns.rowCount,
          topLevel: JSON.stringify(columns.topLevel),
          rowKeys: JSON.stringify(columns.rowKeys),
          hasPartner: rows.some(
            (row) => WagerSnapshotStore.partnerOf(row) !== null,
          )
            ? 1
            : 0,
          hasNamedState: rows.some(
            (row) => WagerSnapshotStore.namedStateOf(row) !== null,
          )
            ? 1
            : 0,
        });
      }
    })();
  }

  /** Wager rows of a snapshot: the live-wagers LIST; the bet-ticker aggregate has none. */
  static rawRows(snapshot: WagerSnapshot): Record<string, unknown>[] {
    if (snapshot.key !== LIVE_WAGERS_KEY) return [];
    const payload = snapshot.payload;
    const list = Array.isArray(payload)
      ? payload
      : isRecord(payload)
        ? payload.LIST
        : undefined;
    const rows = Array.isArray(list) ? list : isRecord(list) ? [list] : null;
    if (rows === null)
      throw new WagerSnapshotError(
        "ERR_SNAPSHOT_INVALID",
        snapshot.origin + " has no LIST array of wager rows",
      );
    return rows.filter(
      (row): row is Record<string, unknown> =>
        isRecord(row) && "WagerNumber" in row,
    );
  }

  static partnerOf(row: Record<string, unknown>): string | null {
    for (const key of PARTNER_ROW_KEYS) {
      const value = row[key];
      if (value !== undefined && value !== null && String(value).trim() !== "")
        return String(value).trim();
    }
    return null;
  }

  static namedStateOf(row: Record<string, unknown>): string | null {
    for (const key of STATE_ROW_KEYS) {
      const value = row[key];
      if (typeof value === "string" && value.trim() !== "")
        return value.trim().toLowerCase();
    }
    return null;
  }

  static stateOf(row: Record<string, unknown>): string | null {
    const named = WagerSnapshotStore.namedStateOf(row);
    if (named !== null) return named;
    const code =
      typeof row.WagerStatus === "string"
        ? row.WagerStatus.trim().toUpperCase()
        : "";
    return code === ""
      ? null
      : (F402_WAGER_STATUS_STATES[code] ?? "f402:" + code);
  }

  static toWagerRow(
    sourceKey: WagerSnapshotKey,
    row: Record<string, unknown>,
  ): WagerRow {
    const wager = toLiveWager(row);
    return {
      sourceKey,
      wagerNumber: wager.wagerNumber,
      customerId: wager.customerId,
      login: wager.login,
      agentId: wager.agentId,
      agentLogin: wager.agentLogin,
      partnerId: WagerSnapshotStore.partnerOf(row),
      state: WagerSnapshotStore.stateOf(row),
      wagerType: wager.wagerType,
      ticketWriter: wager.ticketWriter,
      amountWagered: wager.amountWagered,
      toWinAmount: wager.toWinAmount,
      volumeAmount: wager.volumeAmount,
      insertedAt: wager.insertedAt,
    };
  }

  static columnsOf(snapshot: WagerSnapshot): SnapshotColumns {
    const payload = isRecord(snapshot.payload) ? snapshot.payload : {};
    const observed =
      payload.observedAt ?? payload.capturedAt ?? payload.generatedAt;
    const rows =
      snapshot.key === LIVE_WAGERS_KEY
        ? WagerSnapshotStore.rawRows(snapshot)
        : [payload.byChannel, payload.byWagerType]
            .flatMap((entries) => (Array.isArray(entries) ? entries : []))
            .filter(isRecord);
    return {
      key: snapshot.key,
      origin: snapshot.origin,
      observedAt:
        typeof observed === "string" && observed !== "" ? observed : null,
      rowCount: snapshot.key === LIVE_WAGERS_KEY ? rows.length : 0,
      topLevel: Object.keys(payload).sort(),
      rowKeys: sortedKeys(rows),
    };
  }

  static columns(db: Database): SnapshotColumns[] {
    return db
      .query<
        {
          key: WagerSnapshotKey;
          origin: string;
          observed_at: string | null;
          row_count: number | bigint;
          top_level_json: string;
          row_keys_json: string;
        },
        []
      >(
        "SELECT key, origin, observed_at, row_count, top_level_json, row_keys_json FROM snapshots ORDER BY key",
      )
      .all()
      .map((row) => ({
        key: row.key,
        origin: row.origin,
        observedAt: row.observed_at,
        rowCount: Number(row.row_count),
        topLevel: JSON.parse(row.top_level_json) as string[],
        rowKeys: JSON.parse(row.row_keys_json) as string[],
      }));
  }
}

/** Validates the export query and runs it against a loaded store. */
export class RejectedWagerExport {
  static readonly STATE = "rejected";
  static readonly DATE = /^\d{4}-\d{2}-\d{2}$/;

  static assertDate(flag: string, value: string): void {
    const ms = Date.parse(value + "T00:00:00Z");
    if (
      !RejectedWagerExport.DATE.test(value) ||
      !Number.isFinite(ms) ||
      new Date(ms).toISOString().slice(0, 10) !== value
    )
      throw new WagerSnapshotError(
        "ERR_INVALID_FILTER",
        flag +
          " must be a calendar date YYYY-MM-DD (got " +
          JSON.stringify(value) +
          ")",
      );
  }

  static validate(query: RejectedExportQuery): void {
    if (query.partner.trim() === "")
      throw new WagerSnapshotError(
        "ERR_INVALID_FILTER",
        "--partner must be a non-empty partner id",
      );
    RejectedWagerExport.assertDate("--from", query.from);
    RejectedWagerExport.assertDate("--to", query.to);
    if (query.from > query.to)
      throw new WagerSnapshotError(
        "ERR_INVALID_FILTER",
        "--from " + query.from + " is after --to " + query.to,
      );
  }

  static describeColumns(columns: readonly SnapshotColumns[]): string {
    return columns
      .map(
        (c) =>
          "  " +
          c.key +
          " (" +
          c.rowCount +
          " wager rows): " +
          (c.rowKeys.length === 0
            ? "no wager rows; top-level " + c.topLevel.join(", ")
            : c.rowKeys.join(", ")),
      )
      .join("\n");
  }

  static run(db: Database, query: RejectedExportQuery): WagerRow[] {
    RejectedWagerExport.validate(query);
    const flags = db
      .query<{ partner: number | bigint; named_state: number | bigint }, []>(
        "SELECT COALESCE(MAX(has_partner), 0) AS partner, COALESCE(MAX(has_named_state), 0) AS named_state FROM snapshots",
      )
      .get() ?? { partner: 0, named_state: 0 };
    const columns = WagerSnapshotStore.columns(db);
    if (Number(flags.partner) === 0)
      throw new WagerSnapshotError(
        "ERR_PARTNER_FIELD_UNAVAILABLE",
        "--partner cannot be applied: no loaded snapshot row carries a partner field (" +
          PARTNER_ROW_KEYS.join(" / ") +
          "). Partner is never inferred from customerId or agentId.\n" +
          "Available columns:\n" +
          RejectedWagerExport.describeColumns(columns),
      );
    if (Number(flags.named_state) === 0)
      throw new WagerSnapshotError(
        "ERR_STATE_UNAVAILABLE",
        "state=rejected cannot be applied: no loaded snapshot row carries a named wager state (" +
          STATE_ROW_KEYS.join(" / ") +
          "); F402 WagerStatus is W/L/X/P and has no rejected code.\n" +
          "Available columns:\n" +
          RejectedWagerExport.describeColumns(columns),
      );
    return (
      db
        .query<
          {
            sourceKey: WagerSnapshotKey;
            wagerNumber: number | bigint;
            customerId: string;
            login: string;
            agentId: string;
            agentLogin: string;
            partnerId: string | null;
            state: string | null;
            wagerType: string;
            ticketWriter: string;
            amountWagered: number;
            toWinAmount: number;
            volumeAmount: number;
            insertedAt: string;
          },
          { partner: string; state: string; from: string; to: string }
        >(
          "SELECT source_key AS sourceKey, wager_number AS wagerNumber, customer_id AS customerId, " +
            "login, agent_id AS agentId, agent_login AS agentLogin, partner_id AS partnerId, state, " +
            "wager_type AS wagerType, ticket_writer AS ticketWriter, amount_wagered AS amountWagered, " +
            "to_win_amount AS toWinAmount, volume_amount AS volumeAmount, inserted_at AS insertedAt " +
            "FROM wagers WHERE partner_id = $partner AND state = $state " +
            "AND substr(inserted_at, 1, 10) BETWEEN $from AND $to " +
            "ORDER BY inserted_at, wager_number",
        )
        .all({
          partner: query.partner.trim(),
          state: RejectedWagerExport.STATE,
          from: query.from,
          to: query.to,
        })
        // The shared opener uses safeIntegers; wager numbers fit in a double (uint32 on the wire).
        .map((row) => ({ ...row, wagerNumber: Number(row.wagerNumber) }))
    );
  }

  static toJsonl(rows: readonly WagerRow[]): string {
    return rows.map((row) => JSON.stringify(row) + "\n").join("");
  }
}
