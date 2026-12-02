#!/usr/bin/env bun
/**
 * @file scripts/f402_player_performance.ts
 * @description Read-only 31-day performance series for one or more F402 customers, with optional
 * per-figure-date ticket reconciliation, `getInfoPlayer` carryover split, batch ranking, and an
 * offline replay path over saved JSON.
 *
 * Wire (observed 2026-11-13, re-validated 2026-11-28):
 * - `POST /cloud/api/Manager/getPerformancePlayer`, form body in portal order
 *   `acc, period, operation, RRO, agentID, agentOwner` → `[{ Date, Won, Lost }]` × 31,
 *   cents, newest first. An unknown/out-of-scope account answers HTTP 200 `{"data":[]}`.
 * - `POST /cloud/api/Manager/getInfoPlayer`, form body
 *   `customerID, agentID, operation, RRO, agentOwner` → `INFO.data.CarryOverAmount` (cents) and
 *   `INFO.thisWeek.PreviousBalance` (whole USD); the CLI extracts those two numbers only and never
 *   writes the envelope (it carries credentials-adjacent fields).
 * - `POST /cloud/api/Report/getWagersByFigureDate`, JSON payload
 *   `{ RRO, agentID, agentOwner, customerID, date, figureDate, graded: 0, path, sort: 1, typeSort: 2, week: 0 }`
 *   → graded tickets; `Σ AmountWon - Σ AmountLost` is the day's customer net in cents.
 *
 * Every call is a **POST** (form or JSON) even though it reads: the portal's WAF counts POSTs as
 * writes, so calls are spaced by `PortalRequestGuard` (default 350 ms) and a 403/429 trips a
 * persisted cooldown instead of being retried. `--dry-run` prints the plan and exits without
 * building a transport; `--out` writes only after a run really read its inputs.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  DEFAULT_CARRYOVER_CACHE_TTL_MS,
  DEFAULT_MAX_CARRYOVER_FETCHES,
  carryOverCacheKey,
  emptyCarryOverCache,
  freshCarryOverEntry,
  planCarryOverFetches,
  readCarryOverCache,
  withCarryOverEntry,
  writeCarryOverCache,
  type CarryOverCacheFile,
} from "../lib/f402_carryover_cache.ts";
import {
  PortalBlockedError,
  PortalRequestGuard,
} from "../lib/f402_portal_guard.ts";

import {
  flagValue,
  hasFlag,
  parseCliArgs,
  printHelp,
  wantsHelp,
  type ParsedArgs,
} from "../lib/cli_args.ts";
import {
  buildManagerWagersByFigureDateBody,
  buildManagerWagersByFigureDatePayload,
  type ManagerWagersByFigureDatePayload,
} from "../lib/f402_probe.ts";
import {
  parseFigureDateWagersPayload,
  reconcilePerformanceWithCarryOver,
  summarizePerformancePlayer,
  type FigureDateWager,
  type ParsedPerformancePlayerDay,
  type PerformanceCarryOverReconciliation,
  type PerformancePlayerSummary,
  type RawPerformancePlayerRow,
} from "../lib/f402_figure_date_enricher.ts";
import {
  parseGetInfoPlayerProbe,
  type GetInfoPlayerEnvelope,
} from "../lib/f402_get_info_player.ts";
import { PROBE_HOST } from "../lib/f402_hierarchy_config.ts";
import {
  buildPerformancePlayerRequest,
  parsePlayerPerformancePayload,
  type PlayerPerformanceDay,
  type PlayerPerformanceRequest,
} from "../lib/f402_player_performance.ts";
import {
  reconcilePerformanceDays,
  readWireCents,
  type FigureDateReconciliation,
  type ReconciliationTotals,
} from "../lib/f402_player_performance_reconcile.ts";
import { createF402ReplayTransport } from "../lib/f402_replay_transport.ts";

const PERFORMANCE_PATH = "/cloud/api/Manager/getPerformancePlayer";
const INFO_PLAYER_PATH = "/cloud/api/Manager/getInfoPlayer";
const WAGERS_PATH = "/cloud/api/Report/getWagersByFigureDate";

export const CLI_VALUE_FLAGS: readonly string[] = [
  "--acc",
  "--acc-file",
  "--agent",
  "--owner",
  "--period",
  "--max-days",
  "--date",
  "--concurrency",
  "--out",
  "--from-file",
  "--wagers-dir",
  "--dump-wagers",
  "--min-interval-ms",
  "--cooldown-min",
  "--carryover-cache-ttl-min",
  "--max-carryover-fetches",
];
const SWITCH_FLAGS: readonly string[] = [
  "--drill-down",
  "--carryover",
  "--json",
  "--dry-run",
  "--fail-on-mismatch",
  "--refresh-carryover",
  "--help",
  "-h",
];

const HELP = `F402 player performance — 31-day daily P&L, carryover split, and graded-ticket reconciliation

Usage:
  bun run performance:player --acc <customerID> [--acc <customerID> …] --agent <agentID> [options]
  bun run performance:player --acc-file <watchlist.txt> --agent <agentID> [options]
  bun run performance:player --from-file <series.json|-> [--wagers-dir <dir>] [options]

Options:
  --acc <id>            Customer login the portal sends as \`acc\`. Repeat for a batch, or use --acc-file.
  --acc-file <path>     File of customer logins, one per line; blank lines and \`#\` comments are skipped.
  --agent <id>          Agent id; defaults to $F402_AGENT_ID when set. Required for live reads.
  --owner <id>          Agent owner; defaults to --agent.
  --period <n>          Portal period code (default: 0 = the 31-day series).
  --carryover           Also read getInfoPlayer CarryOverAmount and split the series into the
                        carryover window and the post-carryover window.
  --drill-down          Read /cloud/api/Report/getWagersByFigureDate per active day and reconcile
                        Σ AmountWon - Σ AmountLost against that day's Won - Lost.
  --max-days <n>        Cap the drill-down to the <n> newest active days (default: 31).
  --concurrency <n>     Parallel ticket reads per account (default: 4, max: 32).
  --min-interval-ms <n> Minimum spacing between manager POSTs (default: 350; env F402_MIN_INTERVAL_MS).
  --cooldown-min <n>    Cooldown after a 403/429, persisted to scratch/f402-portal-cooldown.json
                        (default: 60; env F402_COOLDOWN_MIN).
  --carryover-cache-ttl-min <n>
                        Reuse a cached getInfoPlayer carryover this many minutes (default: 1440).
  --refresh-carryover   Ignore cached carryover values; still writes the fresh ones.
  --max-carryover-fetches <n>
                        Refuse to start if the run would fetch more than n uncached carryovers
                        (default: 40); 0 disables the cap.
  --date <YYYY-MM-DD>   Reconcile only this figure date (must fall inside the returned window).
  --dump-wagers <dir>   With --drill-down, save each day's raw ticket response under <dir>/<acc>/
                        so a batch can be replayed account by account.
  --from-file <path>    Offline: read the series from JSON (\`-\` reads stdin). Accepts the raw
                        [{Date,Won,Lost}] array or a report written by --out; a report replays the
                        figure dates it recorded.
  --wagers-dir <dir>    Offline: directory of <figureDate>.json ticket responses for --drill-down,
                        either flat or under an <acc>/ subdirectory written by --dump-wagers.
  --out <path>          Write the full JSON report to <path> (parents are created).
  --json                Print the report as JSON instead of the tables.
  --dry-run             Print the requests/files the run would use and exit; no transport, no writes.
  --fail-on-mismatch    Exit 3 when --drill-down finds any day whose delta is non-zero.
  -h, --help            Show this help.

Exit codes:
  0  success
  1  transport, HTTP, or payload error
  2  usage error (missing/!valid flag)
  3  reconciliation mismatch with --fail-on-mismatch

Examples:
  bun run performance:player --acc BB55103 --agent BILLY666
  bun run performance:player --acc BB55103 --acc BRT106 --agent BILLY666 --drill-down --json
  bun run performance:player --acc-file data/watchlist.txt --agent BILLY666 --drill-down --out scratch/perf.json
  bun run performance:player --acc BB55103 --agent BILLY666 --carryover --drill-down --concurrency 8
  bun run performance:player --acc BB55103 --agent BILLY666 --drill-down --dump-wagers scratch/wagers
  bun run performance:player --from-file scratch/perf.json --wagers-dir scratch/wagers --drill-down
  bun run performance:player --acc BB55103 --agent BILLY666 --drill-down --fail-on-mismatch
`;

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export class UsageError extends Error {
  override readonly name = "UsageError";
  readonly example: string;

  constructor(message: string, example: string) {
    super(message);
    this.example = example;
  }
}

export class CliError extends Error {
  override readonly name = "CliError";
}

export interface CliEnv {
  readonly F402_AGENT_ID?: string | undefined;
  readonly F402_MIN_INTERVAL_MS?: string | undefined;
  readonly F402_COOLDOWN_MIN?: string | undefined;
}

export interface CliOptions {
  readonly accounts: readonly string[];
  readonly agentID: string;
  readonly agentOwner: string;
  readonly period: number;
  readonly drillDown: boolean;
  readonly carryover: boolean;
  readonly maxDays: number;
  readonly concurrency: number;
  readonly date: string | null;
  readonly outPath: string | null;
  readonly json: boolean;
  readonly dryRun: boolean;
  readonly failOnMismatch: boolean;
  readonly fromFile: string | null;
  readonly wagersDir: string | null;
  readonly dumpWagersDir: string | null;
  /** Minimum spacing between manager POSTs. */
  readonly minIntervalMs: number;
  /** Cooldown persisted after a 403/429, in milliseconds. */
  readonly cooldownMs: number;
  /** Ignore cached carryover values for this run (still writes fresh ones). */
  readonly refreshCarryover: boolean;
  readonly carryoverCacheTtlMs: number;
  readonly maxCarryoverFetches: number;
}

const USAGE_EXAMPLE =
  "bun run performance:player --acc <customerID> --agent <agentID>";

const WATCHLIST_EXAMPLE =
  "bun run performance:player --acc-file <watchlist.txt> --agent <agentID>";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requirePositiveInt(
  raw: string,
  flag: string,
  example: string,
  max: number,
): number {
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(
      `${flag} must be a non-negative integer (got "${raw}")`,
      example,
    );
  }
  const value = Number(raw);
  if (value > max) {
    throw new UsageError(`${flag} must be <= ${max} (got ${value})`, example);
  }
  return value;
}

function readWatchlist(path: string): readonly string[] {
  let text: string;
  try {
    text = readFileSync(resolve(process.cwd(), path), "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new UsageError(
      `cannot read --acc-file ${path}: ${detail}`,
      WATCHLIST_EXAMPLE,
    );
  }
  const accounts: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    accounts.push(trimmed);
  }
  return accounts;
}

/** Validate argv into options; throws `UsageError` with a copy-pasteable example. */
export function buildOptions(args: ParsedArgs, env: CliEnv): CliOptions {
  for (const name of args.values.keys()) {
    if (!CLI_VALUE_FLAGS.includes(name)) {
      throw new UsageError(`unknown flag ${name}`, USAGE_EXAMPLE);
    }
  }
  for (const name of args.switches) {
    if (!SWITCH_FLAGS.includes(name)) {
      throw new UsageError(`unknown flag ${name}`, USAGE_EXAMPLE);
    }
  }

  const accounts: string[] = [];
  for (const raw of args.values.get("--acc") ?? []) {
    const trimmed = raw.trim();
    if (trimmed !== "") accounts.push(trimmed);
  }
  const accFile = flagValue(args, "--acc-file", "").trim();
  if (accFile !== "") accounts.push(...readWatchlist(accFile));
  const uniqueAccounts = [...new Set(accounts)];

  const fromFileRaw = flagValue(args, "--from-file", "").trim();
  const fromFile =
    fromFileRaw === ""
      ? null
      : fromFileRaw === "-"
        ? "-"
        : resolve(process.cwd(), fromFileRaw);
  const offline = fromFile !== null;

  const agentID = flagValue(args, "--agent", env.F402_AGENT_ID ?? "").trim();
  const agentOwner = flagValue(args, "--owner", agentID).trim() || agentID;
  const period = requirePositiveInt(
    flagValue(args, "--period", "0"),
    "--period",
    USAGE_EXAMPLE,
    3650,
  );
  const maxDays = requirePositiveInt(
    flagValue(args, "--max-days", "31"),
    "--max-days",
    "--drill-down --max-days 7",
    366,
  );
  if (maxDays === 0) {
    throw new UsageError(
      "--max-days must be at least 1",
      "--drill-down --max-days 7",
    );
  }
  const concurrency = requirePositiveInt(
    flagValue(args, "--concurrency", "4"),
    "--concurrency",
    "--drill-down --concurrency 8",
    32,
  );
  if (concurrency === 0) {
    throw new UsageError("--concurrency must be at least 1", "--concurrency 8");
  }

  const minIntervalRaw =
    flagValue(args, "--min-interval-ms", "").trim() ||
    (env.F402_MIN_INTERVAL_MS ?? "").trim();
  const minIntervalMs =
    minIntervalRaw === ""
      ? 350
      : requirePositiveInt(
          minIntervalRaw,
          "--min-interval-ms",
          "--min-interval-ms 500",
          60_000,
        );
  if (minIntervalMs === 0) {
    throw new UsageError(
      "--min-interval-ms must be at least 1",
      "--min-interval-ms 500",
    );
  }
  const cooldownRaw =
    flagValue(args, "--cooldown-min", "").trim() ||
    (env.F402_COOLDOWN_MIN ?? "").trim();
  const cooldownMin =
    cooldownRaw === ""
      ? 60
      : requirePositiveInt(
          cooldownRaw,
          "--cooldown-min",
          "--cooldown-min 90",
          1440,
        );
  if (cooldownMin === 0) {
    throw new UsageError(
      "--cooldown-min must be at least 1",
      "--cooldown-min 90",
    );
  }

  const carryoverCacheTtlMin = requirePositiveInt(
    flagValue(
      args,
      "--carryover-cache-ttl-min",
      String(DEFAULT_CARRYOVER_CACHE_TTL_MS / 60_000),
    ),
    "--carryover-cache-ttl-min",
    "--carryover-cache-ttl-min 60",
    60 * 24 * 30,
  );
  if (carryoverCacheTtlMin === 0) {
    throw new UsageError(
      "--carryover-cache-ttl-min must be at least 1",
      "--carryover-cache-ttl-min 60",
    );
  }
  const maxCarryoverFetches = requirePositiveInt(
    flagValue(
      args,
      "--max-carryover-fetches",
      String(DEFAULT_MAX_CARRYOVER_FETCHES),
    ),
    "--max-carryover-fetches",
    "--max-carryover-fetches 10",
    5000,
  );

  const drillDown = hasFlag(args, "--drill-down");
  const carryover = hasFlag(args, "--carryover");
  const wagersDirRaw = flagValue(args, "--wagers-dir", "").trim();
  const dumpWagersRaw = flagValue(args, "--dump-wagers", "").trim();

  if (!offline && uniqueAccounts.length === 0) {
    throw new UsageError("no customer account specified", USAGE_EXAMPLE);
  }
  if (!offline && agentID === "") {
    throw new UsageError(
      "no agent specified and F402_AGENT_ID is not set",
      USAGE_EXAMPLE,
    );
  }
  if (offline && uniqueAccounts.length > 1) {
    throw new UsageError(
      "--from-file reconciles one series; pass a single --acc label",
      "--from-file series.json --acc BB55103",
    );
  }
  if (offline && carryover) {
    throw new UsageError(
      "--carryover needs getInfoPlayer, which --from-file does not read",
      "--carryover --acc BB55103 --agent BILLY666",
    );
  }
  if (wagersDirRaw !== "" && !drillDown) {
    throw new UsageError(
      "--wagers-dir is only meaningful with --drill-down",
      "--from-file series.json --wagers-dir scratch/wagers --drill-down",
    );
  }
  if (wagersDirRaw !== "" && !offline) {
    throw new UsageError(
      "--wagers-dir is the offline ticket source; live runs read the wire (use --drill-down)",
      "--from-file series.json --wagers-dir scratch/wagers --drill-down",
    );
  }
  if (dumpWagersRaw !== "" && (!drillDown || offline)) {
    throw new UsageError(
      "--dump-wagers needs a live --drill-down run",
      "--drill-down --dump-wagers scratch/wagers",
    );
  }

  const rawDate = flagValue(args, "--date", "").trim();
  if (
    rawDate !== "" &&
    (!YMD.test(rawDate) || Number.isNaN(Date.parse(`${rawDate}T00:00:00Z`)))
  ) {
    throw new UsageError(
      `--date must be YYYY-MM-DD (got "${rawDate}")`,
      "--date 2026-10-30 --drill-down",
    );
  }

  const rawOut = flagValue(args, "--out", "").trim();

  return {
    accounts: uniqueAccounts,
    agentID,
    agentOwner,
    period,
    drillDown,
    carryover,
    maxDays,
    concurrency,
    date: rawDate === "" ? null : rawDate,
    outPath: rawOut === "" ? null : resolve(process.cwd(), rawOut),
    json: hasFlag(args, "--json"),
    dryRun: hasFlag(args, "--dry-run"),
    failOnMismatch: hasFlag(args, "--fail-on-mismatch"),
    fromFile,
    wagersDir:
      wagersDirRaw === "" ? null : resolve(process.cwd(), wagersDirRaw),
    dumpWagersDir:
      dumpWagersRaw === "" ? null : resolve(process.cwd(), dumpWagersRaw),
    minIntervalMs,
    cooldownMs: cooldownMin * 60_000,
    refreshCarryover: hasFlag(args, "--refresh-carryover"),
    carryoverCacheTtlMs: carryoverCacheTtlMin * 60_000,
    maxCarryoverFetches,
  };
}

/** The portal's own parameter order; jQuery serializes the object in insertion order. */
export function serializePerformanceFormBody(
  request: PlayerPerformanceRequest,
): string {
  const params = new URLSearchParams();
  params.set("acc", request.acc);
  params.set("period", String(request.period));
  params.set("operation", request.operation);
  params.set("RRO", String(request.RRO));
  params.set("agentID", request.agentID);
  params.set("agentOwner", request.agentOwner);
  return params.toString();
}

export function serializeInfoPlayerFormBody(
  account: string,
  agentID: string,
  agentOwner: string,
): string {
  const params = new URLSearchParams();
  params.set("customerID", account);
  params.set("agentID", agentID);
  params.set("operation", "getInfoPlayer");
  params.set("RRO", "0");
  params.set("agentOwner", agentOwner);
  return params.toString();
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  // Preallocate the slots; every index is written by exactly one worker before `Promise.all`.
  results.length = items.length;
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        results[index] = await fn(items[index]!, index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export interface CarryOverSource {
  readonly carryOverCents: number;
  readonly previousBalanceUsd: number | null;
}

/** Extract only the carryover numbers from a getInfoPlayer envelope; never retain the envelope. */
export function extractCarryOverSource(
  envelope: GetInfoPlayerEnvelope,
): CarryOverSource | null {
  const carryOverCents = readWireCents(envelope.INFO.data.CarryOverAmount);
  if (carryOverCents === null) return null;

  let previousBalanceUsd: number | null = null;
  const week = envelope.INFO.thisWeek;
  if (isRecord(week)) {
    const raw = week.PreviousBalance;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      previousBalanceUsd = raw;
    } else if (typeof raw === "string" && raw.trim() !== "") {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) previousBalanceUsd = parsed;
    }
  }
  return { carryOverCents, previousBalanceUsd };
}

export type CarryOverReport =
  | { readonly status: "not-requested" }
  | { readonly status: "unavailable" }
  | {
      readonly status: "reconciled";
      readonly carryOverCents: number;
      readonly previousBalanceUsd: number | null;
      readonly reconciliation: PerformanceCarryOverReconciliation;
    };

export interface SeriesReport {
  readonly totalDays: number;
  readonly windowStart: string | null;
  readonly windowEnd: string | null;
  readonly activeDays: number;
  readonly winningDays: number;
  readonly losingDays: number;
  readonly breakEvenActiveDays: number;
  readonly dailyWinRatePct: number;
  readonly totalWonCents: number;
  readonly totalLostCents: number;
  readonly customerNetCents: number;
  readonly activeFigureDates: readonly string[];
  /** The accepted wire rows, kept so a written report can be replayed with --from-file. */
  readonly raw: readonly PlayerPerformanceDay[];
}

export interface DrillDownReport {
  readonly anchorDate: string;
  readonly requests: readonly ManagerWagersByFigureDatePayload[];
  readonly source: "wire" | "wagers-dir";
  readonly days: readonly FigureDateReconciliation[];
  readonly totals: ReconciliationTotals;
}

export interface AccountReport {
  readonly account: string;
  readonly agentID: string;
  readonly agentOwner: string;
  readonly period: number;
  readonly request:
    | { readonly url: string; readonly formBody: string }
    | { readonly source: "file"; readonly path: string };
  readonly carryover: CarryOverReport;
  readonly series: SeriesReport;
  readonly drillDown: DrillDownReport | null;
}

export interface RankingRow {
  readonly account: string;
  readonly customerNetCents: number;
  readonly reconciledDays: number;
  readonly mismatchedDays: number;
  readonly totalDeltaCents: number;
  readonly totalAbsoluteDeltaCents: number;
  readonly wagerRows: number;
}

export interface BatchReport {
  readonly generatedAtIso: string;
  readonly mode: "live" | "offline";
  readonly accounts: readonly AccountReport[];
  readonly ranking: readonly RankingRow[];
}

export function buildRanking(
  accounts: readonly AccountReport[],
): readonly RankingRow[] {
  return accounts
    .flatMap((account) =>
      account.drillDown === null
        ? []
        : [
            {
              account: account.account,
              customerNetCents: account.series.customerNetCents,
              reconciledDays: account.drillDown.totals.reconciledDays,
              mismatchedDays: account.drillDown.totals.mismatchedDays,
              totalDeltaCents: account.drillDown.totals.totalDeltaCents,
              totalAbsoluteDeltaCents:
                account.drillDown.totals.totalAbsoluteDeltaCents,
              wagerRows: account.drillDown.totals.totalWagerRows,
            },
          ],
    )
    .sort(
      (a, b) =>
        b.totalAbsoluteDeltaCents - a.totalAbsoluteDeltaCents ||
        Math.abs(b.customerNetCents) - Math.abs(a.customerNetCents) ||
        a.account.localeCompare(b.account),
    );
}

function reportUrl(path: string): string {
  return `${PROBE_HOST.replace(/\/$/, "")}${path}`;
}

function buildSeriesReport(
  summary: PerformancePlayerSummary,
  raw: readonly PlayerPerformanceDay[],
): SeriesReport {
  const dates = summary.days.map((day) => day.figureDate).sort();
  return {
    totalDays: summary.totalDays,
    windowStart: dates[0] ?? null,
    windowEnd: dates.at(-1) ?? null,
    activeDays: summary.activeDays,
    winningDays: summary.winningDays,
    losingDays: summary.losingDays,
    breakEvenActiveDays: summary.breakEvenActiveDays,
    dailyWinRatePct: summary.dailyWinRatePct,
    totalWonCents: summary.totalWonCents,
    totalLostCents: summary.totalLostCents,
    customerNetCents: summary.customerNetCents,
    activeFigureDates: summary.activeFigureDates,
    raw,
  };
}

function toWireRows(
  days: readonly PlayerPerformanceDay[],
): readonly RawPerformancePlayerRow[] {
  return days.map((day) => ({ Date: day.Date, Won: day.Won, Lost: day.Lost }));
}

async function postJson(
  transport: { fetch(url: string, init: RequestInit): Promise<Response> },
  label: string,
  url: string,
  init: RequestInit,
  guard: PortalRequestGuard,
): Promise<unknown> {
  guard.assertNotBlocked();
  await guard.wait();
  const response = await transport.fetch(url, init);
  const text = await response.text();
  if (!response.ok) {
    guard.noteResponse(response.status, text, label);
    throw new CliError(
      `${label} HTTP ${response.status}: ${text.slice(0, 200)}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError(`${label} returned invalid JSON: ${text.slice(0, 120)}`);
  }
}

async function readSeries(
  transport: { fetch(url: string, init: RequestInit): Promise<Response> },
  url: string,
  formBody: string,
  acc: string,
  guard: PortalRequestGuard,
): Promise<readonly PlayerPerformanceDay[]> {
  const raw = await postJson(
    transport,
    "getPerformancePlayer",
    url,
    {
      method: "POST",
      headers: {
        accept: "application/json, text/plain, */*",
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
      },
      body: formBody,
      redirect: "manual",
    },
    guard,
  );
  if (!Array.isArray(raw)) {
    // Observed 2026-11-28: an unknown/out-of-scope account answers HTTP 200 with `{"data":[]}`
    // rather than an empty array. Say that instead of leaking the parser's "must be an array".
    const keys = isRecord(raw) ? Object.keys(raw).join(",") : typeof raw;
    throw new CliError(
      `getPerformancePlayer returned no series for acc ${acc} (HTTP 200, keys: [${keys}]); check the account id and agent scope`,
    );
  }
  try {
    return parsePlayerPerformancePayload(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(`getPerformancePlayer payload rejected: ${detail}`);
  }
}

async function readCarryOverSource(
  transport: { fetch(url: string, init: RequestInit): Promise<Response> },
  account: string,
  options: CliOptions,
  guard: PortalRequestGuard,
): Promise<CarryOverSource | null> {
  const raw = await postJson(
    transport,
    "getInfoPlayer",
    reportUrl(INFO_PLAYER_PATH),
    {
      method: "POST",
      headers: {
        accept: "application/json, text/plain, */*",
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
      },
      body: serializeInfoPlayerFormBody(
        account,
        options.agentID,
        options.agentOwner,
      ),
      redirect: "manual",
    },
    guard,
  );
  try {
    const probe = parseGetInfoPlayerProbe(raw);
    return probe.found ? extractCarryOverSource(probe.envelope) : null;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(`getInfoPlayer payload rejected: ${detail}`);
  }
}

function selectDrillDownDays(
  options: CliOptions,
  summary: PerformancePlayerSummary,
): readonly ParsedPerformancePlayerDay[] {
  if (options.date !== null) {
    const match = summary.days.filter((day) => day.figureDate === options.date);
    if (match.length === 0) {
      const dates = summary.days.map((day) => day.figureDate).sort();
      throw new CliError(
        `figureDate ${options.date} is outside the returned window ${dates[0] ?? "?"}..${dates.at(-1) ?? "?"}`,
      );
    }
    return match;
  }
  return [...summary.days]
    .filter((day) => day.isActive)
    .sort((a, b) => b.figureDate.localeCompare(a.figureDate))
    .slice(0, options.maxDays);
}

function newestFigureDate(summary: PerformancePlayerSummary): string | null {
  const dates = summary.days.map((day) => day.figureDate).sort();
  return dates.at(-1) ?? null;
}

async function runDrillDown(
  transport: { fetch(url: string, init: RequestInit): Promise<Response> },
  options: CliOptions,
  account: string,
  guard: PortalRequestGuard,
  summary: PerformancePlayerSummary,
  dumpDir: string | null,
): Promise<DrillDownReport> {
  const selected = selectDrillDownDays(options, summary);
  if (selected.length === 0) {
    throw new CliError(
      "the series has no active figure date to drill into; drop --drill-down to read the summary",
    );
  }
  const anchorDate =
    options.date ?? newestFigureDate(summary) ?? selected[0]!.figureDate;
  const url = reportUrl(WAGERS_PATH);

  const results = await mapWithConcurrency(
    selected,
    options.concurrency,
    async (day) => {
      const payload = buildManagerWagersByFigureDatePayload({
        agentID: options.agentID,
        agentOwner: options.agentOwner,
        customerID: account,
        date: anchorDate,
        figureDate: day.figureDate,
        graded: 0,
      });
      const raw = await postJson(
        transport,
        "getWagersByFigureDate",
        url,
        {
          method: "POST",
          headers: {
            accept: "application/json, text/plain, */*",
            "content-type": "application/json",
            "x-requested-with": "XMLHttpRequest",
          },
          body: buildManagerWagersByFigureDateBody(payload),
          redirect: "manual",
        },
        guard,
      );
      if (dumpDir !== null) {
        const accountDir = join(dumpDir, account);
        mkdirSync(accountDir, { recursive: true });
        writeFileSync(
          join(accountDir, `${day.figureDate}.json`),
          `${JSON.stringify(raw, null, 2)}\n`,
        );
      }
      try {
        return {
          payload,
          figureDate: day.figureDate,
          wagers: parseFigureDateWagersPayload(raw),
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new CliError(
          `getWagersByFigureDate ${day.figureDate}: ${detail}`,
        );
      }
    },
  );

  const entries = new Map<string, readonly FigureDateWager[]>();
  for (const result of results) entries.set(result.figureDate, result.wagers);
  const reconciliation = reconcilePerformanceDays(selected, entries);
  return {
    anchorDate,
    requests: results.map((result) => result.payload),
    source: "wire",
    days: reconciliation.days,
    totals: reconciliation.totals,
  };
}

function readJsonFile(path: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(`cannot read ${label} ${path}: ${detail}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError(`${label} ${path} is not valid JSON`);
  }
}

async function readOfflineSeries(fromFile: string): Promise<unknown> {
  if (fromFile === "-") {
    const text = await Bun.stdin.text();
    if (text.trim() === "") {
      throw new CliError("--from-file - received empty stdin");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new CliError("stdin is not valid JSON");
    }
  }
  return readJsonFile(fromFile, "--from-file");
}

interface OfflineSeries {
  readonly rows: unknown;
  readonly recordedFigureDates: readonly string[];
}

function seriesPayloadOf(raw: unknown, account: string | null): OfflineSeries {
  if (Array.isArray(raw)) return { rows: raw, recordedFigureDates: [] };
  if (isRecord(raw)) {
    const accounts = raw.accounts;
    if (Array.isArray(accounts) && accounts.length > 0) {
      const chosen =
        account === null
          ? accounts[0]
          : (accounts.find(
              (entry) => isRecord(entry) && entry.account === account,
            ) ?? null);
      if (account !== null && chosen === null) {
        const labels = accounts
          .filter(isRecord)
          .map((entry) => String(entry.account ?? "?"))
          .join(", ");
        throw new CliError(
          `--from-file has no account ${account} (found: ${labels})`,
        );
      }
      if (isRecord(chosen)) {
        const series = chosen.series;
        if (isRecord(series) && Array.isArray(series.raw)) {
          const recorded: string[] = [];
          const drillDown = chosen.drillDown;
          if (isRecord(drillDown) && Array.isArray(drillDown.days)) {
            for (const day of drillDown.days) {
              if (isRecord(day) && typeof day.figureDate === "string") {
                recorded.push(day.figureDate);
              }
            }
          }
          return { rows: series.raw, recordedFigureDates: recorded };
        }
      }
    }
    if (Array.isArray(raw.data)) {
      return { rows: raw.data, recordedFigureDates: [] };
    }
  }
  throw new CliError(
    "--from-file has no performance series (expected the [{Date,Won,Lost}] array or a report written by --out)",
  );
}

async function runOfflineDrillDown(
  options: CliOptions,
  summary: PerformancePlayerSummary,
  recordedFigureDates: readonly string[],
): Promise<DrillDownReport> {
  if (options.wagersDir === null) {
    throw new CliError(
      "--drill-down needs --wagers-dir in offline mode (the wire is not read)",
    );
  }
  // Replaying a report replays the figure dates it recorded, so a --max-days 3 capture does not
  // demand 24 wager files. An explicit --date still narrows to one day.
  const selected =
    options.date === null && recordedFigureDates.length > 0
      ? summary.days.filter((day) =>
          recordedFigureDates.includes(day.figureDate),
        )
      : selectDrillDownDays(options, summary);
  if (selected.length === 0) {
    throw new CliError(
      "the series has no active figure date to drill into; drop --drill-down",
    );
  }
  const entries = new Map<string, readonly FigureDateWager[]>();
  const account = options.accounts[0] ?? "offline";
  for (const day of selected) {
    const perAccount = join(
      options.wagersDir,
      account,
      `${day.figureDate}.json`,
    );
    const flat = join(options.wagersDir, `${day.figureDate}.json`);
    const file = existsSync(perAccount)
      ? perAccount
      : existsSync(flat)
        ? flat
        : null;
    if (file === null) {
      throw new CliError(
        `missing wager response for ${day.figureDate}; looked in ${perAccount} and ${flat} (capture with --dump-wagers)`,
      );
    }
    try {
      entries.set(
        day.figureDate,
        parseFigureDateWagersPayload(readJsonFile(file, "wagers file")),
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CliError(`getWagersByFigureDate ${day.figureDate}: ${detail}`);
    }
  }
  const reconciliation = reconcilePerformanceDays(selected, entries);
  return {
    anchorDate:
      options.date ?? newestFigureDate(summary) ?? selected[0]!.figureDate,
    requests: [],
    source: "wagers-dir",
    days: reconciliation.days,
    totals: reconciliation.totals,
  };
}

function buildCarryOverReport(
  source: CarryOverSource,
  wireRows: readonly RawPerformancePlayerRow[],
): CarryOverReport {
  return {
    status: "reconciled",
    carryOverCents: source.carryOverCents,
    previousBalanceUsd: source.previousBalanceUsd,
    reconciliation: reconcilePerformanceWithCarryOver(
      wireRows,
      source.carryOverCents,
      source.previousBalanceUsd,
    ),
  };
}

function usd(cents: number): string {
  const dollars = cents / 100;
  const sign = dollars < 0 ? "-" : "";
  return `${sign}$${Math.abs(dollars).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function signedUsd(cents: number): string {
  return cents > 0 ? `+${usd(cents)}` : usd(cents);
}

function phaseOf(day: FigureDateReconciliation, report: AccountReport): string {
  if (report.carryover.status !== "reconciled") return "-";
  if (
    report.carryover.reconciliation.carryOverFigureDates.includes(
      day.figureDate,
    )
  ) {
    return "carry";
  }
  if (
    report.carryover.reconciliation.postCarryOverFigureDates.includes(
      day.figureDate,
    )
  ) {
    return "post";
  }
  return "-";
}

function renderCarryOver(report: AccountReport): string | null {
  const carry = report.carryover;
  if (carry.status === "not-requested") return null;
  if (carry.status === "unavailable") {
    return "carryover: unavailable (no CarryOverAmount on getInfoPlayer)";
  }
  const r = carry.reconciliation;
  const parity =
    r.previousBalanceParityDeltaCents === null
      ? "not checked"
      : r.previousBalanceParityMatched
        ? `ok (${usd(0)})`
        : `MISMATCH (${signedUsd(r.previousBalanceParityDeltaCents)})`;
  const window = r.prefixSumMatched
    ? `${r.windowStartFigureDate ?? "?"}..${r.windowEndFigureDate ?? "?"}`
    : "UNMATCHED";
  return `carryover: target ${usd(r.targetCarryOverCents)}  previousBalance parity ${parity}  prefix ${window}  post-carryover net ${signedUsd(r.postCarryOverNetCents)}`;
}

function renderAccount(report: AccountReport): string {
  const lines: string[] = [];
  const { series } = report;
  lines.push(
    `${report.account}  agent ${report.agentID}  owner ${report.agentOwner}  period ${report.period}`,
  );
  lines.push(
    `window ${series.windowStart ?? "?"}..${series.windowEnd ?? "?"}  ${series.totalDays}d  active ${series.activeDays}  ${series.winningDays}W/${series.losingDays}L  winRate ${series.dailyWinRatePct.toFixed(2)}%`,
  );
  lines.push(
    `won ${usd(series.totalWonCents)}  lost ${usd(series.totalLostCents)}  net ${signedUsd(series.customerNetCents)}  (house ${signedUsd(-series.customerNetCents)})`,
  );
  const carryLine = renderCarryOver(report);
  if (carryLine !== null) lines.push(carryLine);

  if (report.drillDown !== null) {
    const { drillDown } = report;
    lines.push("");
    lines.push(
      "flag figureDate    phase   perfNet        wagerNet       delta        rows  statuses",
    );
    for (const day of drillDown.days) {
      const flag = day.reconciled ? " " : "!";
      const statuses = Object.entries(day.statuses)
        .map(([status, count]) => `${status}:${count}`)
        .join(",");
      lines.push(
        `${flag}    ${day.figureDate}  ${phaseOf(day, report).padEnd(6)}  ${signedUsd(day.performanceNetCents).padEnd(13)}  ${signedUsd(day.wagerNetCents).padEnd(13)}  ${signedUsd(day.deltaCents).padEnd(11)}  ${String(day.wagerRows).padStart(4)}  ${statuses}`,
      );
    }
    lines.push("");
    lines.push(
      `reconciled ${drillDown.totals.reconciledDays}/${drillDown.totals.days} days  total delta ${usd(drillDown.totals.totalDeltaCents)}  absolute delta ${usd(drillDown.totals.totalAbsoluteDeltaCents)}  wagers ${drillDown.totals.totalWagerRows}`,
    );
    if (drillDown.totals.mismatchedDays > 0) {
      lines.push(
        `mismatched days: ${drillDown.days
          .filter((day) => !day.reconciled)
          .map((day) => `${day.figureDate} (${signedUsd(day.deltaCents)})`)
          .join(", ")}`,
      );
    }
  }
  return lines.join("\n");
}

function renderRanking(report: BatchReport): string | null {
  if (report.ranking.length === 0) return null;
  const lines = [
    "rank  account    mismatched  absDelta      net           wagers",
  ];
  report.ranking.forEach((row, index) => {
    lines.push(
      `${String(index + 1).padStart(4)}  ${row.account.padEnd(10)}  ${String(row.mismatchedDays).padStart(10)}  ${usd(row.totalAbsoluteDeltaCents).padEnd(12)}  ${signedUsd(row.customerNetCents).padEnd(13)}  ${row.wagerRows}`,
    );
  });
  return lines.join("\n");
}

function renderHuman(report: BatchReport): string {
  const blocks = report.accounts.map(renderAccount);
  const ranking = renderRanking(report);
  if (ranking !== null)
    blocks.push(`ranking (worst absolute delta first)\n${ranking}`);
  return blocks.join("\n\n");
}

function renderDryRun(options: CliOptions): string {
  if (options.fromFile !== null) {
    return JSON.stringify(
      {
        dryRun: true,
        mode: "offline",
        source: { fromFile: options.fromFile, wagersDir: options.wagersDir },
        accounts: options.accounts,
        drillDown: options.drillDown
          ? {
              note: "wager responses are read from --wagers-dir",
              date: options.date,
            }
          : null,
        note: "no transport is built and nothing is written",
      },
      null,
      2,
    );
  }

  return JSON.stringify(
    {
      dryRun: true,
      mode: "live",
      accounts: options.accounts.map((account) => ({
        account,
        agentID: options.agentID,
        agentOwner: options.agentOwner,
        period: options.period,
        requests: [
          {
            name: "getPerformancePlayer",
            method: "POST",
            url: reportUrl(PERFORMANCE_PATH),
            contentType: "application/x-www-form-urlencoded",
            body: serializePerformanceFormBody(
              buildPerformancePlayerRequest({
                acc: account,
                agentID: options.agentID,
                agentOwner: options.agentOwner,
                period: options.period,
              }),
            ),
          },
          ...(options.carryover
            ? [
                {
                  name: "getInfoPlayer",
                  method: "POST",
                  url: reportUrl(INFO_PLAYER_PATH),
                  contentType: "application/x-www-form-urlencoded",
                  body: serializeInfoPlayerFormBody(
                    account,
                    options.agentID,
                    options.agentOwner,
                  ),
                },
              ]
            : []),
        ],
      })),
      drillDown: options.drillDown
        ? {
            note: "one getWagersByFigureDate JSON read per selected figure date, after the series",
            maxDays: options.maxDays,
            concurrency: options.concurrency,
            date: options.date,
            dumpWagers: options.dumpWagersDir,
          }
        : null,
    },
    null,
    2,
  );
}

function writeArtifact(path: string, report: BatchReport): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
}

function finish(report: BatchReport, options: CliOptions): number {
  if (options.outPath !== null) writeArtifact(options.outPath, report);
  console.log(
    options.json ? JSON.stringify(report, null, 2) : renderHuman(report),
  );
  if (!options.json && options.outPath !== null) {
    console.error(`artifact: ${options.outPath}`);
  }

  let mismatchedDays = 0;
  let hasDrillDown = false;
  for (const account of report.accounts) {
    if (account.drillDown === null) continue;
    hasDrillDown = true;
    mismatchedDays += account.drillDown.totals.mismatchedDays;
  }
  return exitCodeFor(
    options,
    hasDrillDown ? { totals: { mismatchedDays } } : null,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runOffline(options: CliOptions): Promise<number> {
  const fromFile = options.fromFile;
  if (fromFile === null) throw new CliError("offline mode needs --from-file");
  const raw = await readOfflineSeries(fromFile);
  const offlineSeries = seriesPayloadOf(raw, options.accounts[0] ?? null);
  let days: readonly PlayerPerformanceDay[];
  try {
    days = parsePlayerPerformancePayload(offlineSeries.rows);
  } catch (error) {
    throw new CliError(`--from-file payload rejected: ${errorMessage(error)}`);
  }
  const summary = summarizePerformancePlayer(toWireRows(days));
  const account = options.accounts[0] ?? "offline";
  const drillDown = options.drillDown
    ? await runOfflineDrillDown(
        options,
        summary,
        offlineSeries.recordedFigureDates,
      )
    : null;
  const accountReport: AccountReport = {
    account,
    agentID: options.agentID === "" ? "offline" : options.agentID,
    agentOwner: options.agentOwner === "" ? "offline" : options.agentOwner,
    period: options.period,
    request: {
      source: "file",
      path: fromFile === "-" ? "stdin" : fromFile,
    },
    carryover: { status: "not-requested" },
    series: buildSeriesReport(summary, days),
    drillDown,
  };
  return finish(
    {
      generatedAtIso: new Date().toISOString(),
      mode: "offline",
      accounts: [accountReport],
      ranking: buildRanking([accountReport]),
    },
    options,
  );
}

async function reconcileAccountLive(
  transport: { fetch(url: string, init: RequestInit): Promise<Response> },
  options: CliOptions,
  account: string,
  guard: PortalRequestGuard,
  carryOverFor: (account: string) => Promise<CarryOverSource | null>,
): Promise<AccountReport> {
  const request = buildPerformancePlayerRequest({
    acc: account,
    agentID: options.agentID,
    agentOwner: options.agentOwner,
    period: options.period,
  });
  const formBody = serializePerformanceFormBody(request);
  const url = reportUrl(PERFORMANCE_PATH);

  const [days, carryOverSource] = await Promise.all([
    readSeries(transport, url, formBody, account, guard),
    options.carryover ? carryOverFor(account) : Promise.resolve(null),
  ]);
  const summary = summarizePerformancePlayer(toWireRows(days));
  const drillDown = options.drillDown
    ? await runDrillDown(
        transport,
        options,
        account,
        guard,
        summary,
        options.dumpWagersDir,
      )
    : null;

  return {
    account,
    agentID: options.agentID,
    agentOwner: options.agentOwner,
    period: options.period,
    request: { url, formBody },
    carryover:
      carryOverSource === null
        ? options.carryover
          ? { status: "unavailable" }
          : { status: "not-requested" }
        : buildCarryOverReport(carryOverSource, toWireRows(days)),
    series: buildSeriesReport(summary, days),
    drillDown,
  };
}

async function runLive(options: CliOptions): Promise<number> {
  const cachePath =
    (Bun.env.F402_CARRYOVER_CACHE_FILE ?? "").trim() ||
    resolve(process.cwd(), "scratch", "f402-carryover-cache.json");
  let cacheFile: CarryOverCacheFile = options.carryover
    ? readCarryOverCache(cachePath)
    : emptyCarryOverCache();
  const cacheKeyFor = (account: string): string =>
    carryOverCacheKey(options.agentID, options.agentOwner, account);
  const nowMs = Date.now();
  const cacheTtlMs = options.refreshCarryover ? 0 : options.carryoverCacheTtlMs;
  if (options.carryover) {
    const plan = planCarryOverFetches(
      options.accounts,
      cacheFile,
      cacheKeyFor,
      nowMs,
      cacheTtlMs,
      options.maxCarryoverFetches,
    );
    if (plan.overCap) {
      throw new CliError(
        `--carryover would fetch ${plan.fetches.length} getInfoPlayer value(s) (cap ${options.maxCarryoverFetches}); ` +
          "split the watchlist, raise --max-carryover-fetches deliberately, or let the cache fill",
      );
    }
    if (plan.hits.length > 0 || plan.fetches.length > 0) {
      process.stderr.write(
        `carryover cache: ${plan.hits.length} hit(s), ${plan.fetches.length} fetch(es)\n`,
      );
    }
  }
  const cachedCarryOver = new Map<string, CarryOverSource>();
  if (options.carryover) {
    for (const account of options.accounts) {
      const entry = freshCarryOverEntry(
        cacheFile,
        cacheKeyFor(account),
        nowMs,
        cacheTtlMs,
      );
      if (entry !== null) {
        cachedCarryOver.set(account, {
          carryOverCents: entry.carryOverCents,
          previousBalanceUsd: entry.previousBalanceUsd,
        });
      }
    }
  }

  const guard = new PortalRequestGuard({
    minIntervalMs: options.minIntervalMs,
    cooldownMs: options.cooldownMs,
    cooldownFile: resolve(
      process.cwd(),
      "scratch",
      "f402-portal-cooldown.json",
    ),
  });
  // Refuse before building a transport: a cooldown must cost zero requests.
  guard.assertNotBlocked();
  const transport = await createF402ReplayTransport();
  const carryOverFor = async (
    account: string,
  ): Promise<CarryOverSource | null> => {
    const hit = cachedCarryOver.get(account);
    if (hit !== undefined) return hit;
    const source = await readCarryOverSource(
      transport,
      account,
      options,
      guard,
    );
    if (source !== null) {
      cachedCarryOver.set(account, source);
      cacheFile = withCarryOverEntry(cacheFile, cacheKeyFor(account), {
        carryOverCents: source.carryOverCents,
        previousBalanceUsd: source.previousBalanceUsd,
        fetchedAtIso: new Date().toISOString(),
      });
      try {
        writeCarryOverCache(cachePath, cacheFile);
      } catch (error) {
        process.stderr.write(
          `warning: carryover cache not written: ${errorMessage(error)}\n`,
        );
      }
    }
    return source;
  };
  try {
    const accounts: AccountReport[] = [];
    for (const account of options.accounts) {
      accounts.push(
        await reconcileAccountLive(
          transport,
          options,
          account,
          guard,
          carryOverFor,
        ),
      );
    }
    return finish(
      {
        generatedAtIso: new Date().toISOString(),
        mode: "live",
        accounts,
        ranking: buildRanking(accounts),
      },
      options,
    );
  } finally {
    await transport.close();
  }
}

/** Exit 3 only when the caller asked for mismatch gating and a day actually diverged. */
export function exitCodeFor(
  options: Pick<CliOptions, "failOnMismatch">,
  drillDown: {
    readonly totals: Pick<ReconciliationTotals, "mismatchedDays">;
  } | null,
): number {
  return options.failOnMismatch &&
    drillDown !== null &&
    drillDown.totals.mismatchedDays > 0
    ? 3
    : 0;
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 0) {
    printHelp(HELP);
    return 2;
  }
  const args = parseCliArgs(argv, { valueFlags: CLI_VALUE_FLAGS });
  if (wantsHelp(args)) {
    printHelp(HELP);
    return 0;
  }

  let options: CliOptions;
  try {
    options = buildOptions(args, Bun.env);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`Error: ${error.message}`);
      console.error(`  ${error.example}`);
      return 2;
    }
    throw error;
  }

  if (options.dryRun) {
    console.log(renderDryRun(options));
    return 0;
  }

  try {
    return options.fromFile !== null
      ? await runOffline(options)
      : await runLive(options);
  } catch (error) {
    if (error instanceof PortalBlockedError) {
      // 75 (EX_TEMPFAIL): nothing was sent after the breaker opened; retry after the cooldown.
      console.error(`portal blocked: ${error.message}`);
      return 75;
    }
    // Message only: a CLI should not print a stack at an operator or an agent.
    console.error(`Error: ${errorMessage(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
