/**
 * @file tests/f402_player_performance_cli.test.ts
 * @description CLI contract for `bun run performance:player` — batch account sources, carryover
 * option wiring, offline replay, dry-run plans, help, and usage failures. Dry-run, help, and the
 * offline replay read local files only, so no test in this file touches the network.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseCliArgs } from "../lib/cli_args.ts";
import { buildPerformancePlayerRequest } from "../lib/f402_player_performance.ts";
import type { GetInfoPlayerEnvelope } from "../lib/f402_get_info_player.ts";
import {
  buildOptions,
  buildRanking,
  CLI_VALUE_FLAGS,
  exitCodeFor,
  extractCarryOverSource,
  serializeInfoPlayerFormBody,
  serializePerformanceFormBody,
  UsageError,
  type AccountReport,
  type CliEnv,
  type CliOptions,
} from "../scripts/f402_player_performance.ts";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "f402_player_performance.ts");

function options(argv: readonly string[], env: CliEnv = {}): CliOptions {
  return buildOptions(parseCliArgs(argv, { valueFlags: CLI_VALUE_FLAGS }), env);
}

function run(
  args: readonly string[],
  env: Record<string, string> = {},
): { readonly code: number; readonly stdout: string; readonly stderr: string } {
  const proc = Bun.spawnSync({
    cmd: [process.execPath, SCRIPT, ...args],
    cwd: ROOT,
    env: { ...process.env, F402_AGENT_ID: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode ?? -1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

describe("buildOptions", () => {
  it("applies the documented defaults", () => {
    expect(options(["--acc", "BB55103", "--agent", "BILLY666"])).toEqual({
      accounts: ["BB55103"],
      agentID: "BILLY666",
      agentOwner: "BILLY666",
      period: 0,
      drillDown: false,
      carryover: false,
      maxDays: 31,
      concurrency: 4,
      date: null,
      outPath: null,
      json: false,
      dryRun: false,
      failOnMismatch: false,
      fromFile: null,
      wagersDir: null,
      dumpWagersDir: null,
      minIntervalMs: 350,
      cooldownMs: 60 * 60_000,
      refreshCarryover: false,
      carryoverCacheTtlMs: 1440 * 60_000,
      maxCarryoverFetches: 40,
    });
  });

  it("reads the carryover cache controls from flags", () => {
    const parsed = options([
      "--acc",
      "BB55103",
      "--agent",
      "BILLY666",
      "--carryover",
      "--refresh-carryover",
      "--carryover-cache-ttl-min",
      "60",
      "--max-carryover-fetches",
      "5",
    ]);
    expect(parsed.refreshCarryover).toBe(true);
    expect(parsed.carryoverCacheTtlMs).toBe(60 * 60_000);
    expect(parsed.maxCarryoverFetches).toBe(5);
  });

  it("refuses an over-cap carryover sweep before sending a request", () => {
    const cache = join(
      mkdtempSync(join(tmpdir(), "f402-carryover-cap-")),
      "cache.json",
    );
    const result = run(
      [
        "--acc",
        "BB1",
        "--acc",
        "BB2",
        "--agent",
        "BILLY666",
        "--carryover",
        "--max-carryover-fetches",
        "1",
      ],
      { F402_CARRYOVER_CACHE_FILE: cache },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("would fetch 2 getInfoPlayer value(s)");
    expect(result.stderr).toContain("--max-carryover-fetches");
  });

  it("paces requests and reads the guard settings from flags and env", () => {
    const fromFlags = options([
      "--acc",
      "BB55103",
      "--agent",
      "BILLY666",
      "--min-interval-ms",
      "900",
      "--cooldown-min",
      "15",
    ]);
    expect(fromFlags.minIntervalMs).toBe(900);
    expect(fromFlags.cooldownMs).toBe(15 * 60_000);

    const fromEnv = options(["--acc", "BB55103", "--agent", "BILLY666"], {
      F402_MIN_INTERVAL_MS: "250",
      F402_COOLDOWN_MIN: "5",
    });
    expect(fromEnv.minIntervalMs).toBe(250);
    expect(fromEnv.cooldownMs).toBe(5 * 60_000);

    expect(() =>
      options([
        "--acc",
        "BB55103",
        "--agent",
        "BILLY666",
        "--min-interval-ms",
        "0",
      ]),
    ).toThrow(/min-interval-ms must be at least 1/);
    expect(() =>
      options([
        "--acc",
        "BB55103",
        "--agent",
        "BILLY666",
        "--cooldown-min",
        "0",
      ]),
    ).toThrow(/cooldown-min must be at least 1/);
  });

  it("collects repeated --acc flags in order and drops duplicates", () => {
    const parsed = options([
      "--acc",
      "BB55103",
      "--acc",
      "BRT106",
      "--acc",
      "BB55103",
      "--agent",
      "BILLY666",
    ]);
    expect(parsed.accounts).toEqual(["BB55103", "BRT106"]);
  });

  it("reads --acc-file, skipping blanks and comments and deduping", () => {
    const dir = mkdtempSync(join(tmpdir(), "perf-watchlist-"));
    try {
      const file = join(dir, "watchlist.txt");
      writeFileSync(
        file,
        "# desk watchlist\nBB55103\n\n  BRT106  \nBB55103\n# trailing comment\n",
      );
      const parsed = options(["--acc-file", file, "--agent", "BILLY666"]);
      expect(parsed.accounts).toEqual(["BB55103", "BRT106"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails fast when --acc-file cannot be read", () => {
    expect(() =>
      options(["--acc-file", "/nonexistent/watchlist.txt", "--agent", "X"]),
    ).toThrow(/cannot read --acc-file/);
  });

  it("takes the agent from F402_AGENT_ID when --agent is omitted", () => {
    const parsed = options(["--acc", "BB55103"], { F402_AGENT_ID: "BILLY666" });
    expect(parsed.agentID).toBe("BILLY666");
    expect(parsed.agentOwner).toBe("BILLY666");
  });

  it("keeps --owner independent of --agent", () => {
    const parsed = options([
      "--acc",
      "BB55103",
      "--agent",
      "BILLY666",
      "--owner",
      "MASTER_A",
    ]);
    expect(parsed.agentID).toBe("BILLY666");
    expect(parsed.agentOwner).toBe("MASTER_A");
  });

  it("requires an account in live mode and names a runnable example", () => {
    expect(() => options(["--agent", "BILLY666"])).toThrow(UsageError);
    try {
      options(["--agent", "BILLY666"]);
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError);
      expect((error as UsageError).example).toContain("performance:player");
    }
  });

  it("requires an agent when the environment does not supply one", () => {
    expect(() => options(["--acc", "BB55103"])).toThrow(
      /no agent specified and F402_AGENT_ID/,
    );
  });

  it("allows exactly one account label in offline mode", () => {
    expect(() =>
      options(["--from-file", "series.json", "--acc", "A1", "--acc", "A2"]),
    ).toThrow(/--from-file reconciles one series/);
    expect(
      options(["--from-file", "series.json", "--acc", "A1"]).accounts,
    ).toEqual(["A1"]);
  });

  it("rejects carryover and wagers-dir combinations that cannot work", () => {
    expect(() =>
      options(["--from-file", "series.json", "--carryover"]),
    ).toThrow(/--carryover needs getInfoPlayer/);
    expect(() =>
      options(["--acc", "A1", "--agent", "X", "--wagers-dir", "scratch/w"]),
    ).toThrow(/--wagers-dir is only meaningful with --drill-down/);
    expect(() =>
      options([
        "--acc",
        "A1",
        "--agent",
        "X",
        "--drill-down",
        "--wagers-dir",
        "scratch/w",
      ]),
    ).toThrow(/--wagers-dir is the offline ticket source/);
    expect(() =>
      options(["--from-file", "series.json", "--dump-wagers", "scratch/w"]),
    ).toThrow(/--dump-wagers needs a live --drill-down run/);
  });

  it("rejects unknown flags instead of ignoring them", () => {
    expect(() =>
      options(["--acc", "BB55103", "--agent", "X", "--bogus"]),
    ).toThrow(/unknown flag --bogus/);
  });

  it("validates period, max-days, concurrency, and date", () => {
    expect(() =>
      options(["--acc", "A1", "--agent", "X", "--period", "abc"]),
    ).toThrow(/--period must be a non-negative integer/);
    expect(() =>
      options(["--acc", "A1", "--agent", "X", "--max-days", "0"]),
    ).toThrow(/--max-days must be at least 1/);
    expect(() =>
      options(["--acc", "A1", "--agent", "X", "--max-days", "99999"]),
    ).toThrow(/--max-days must be <= 366/);
    expect(() =>
      options(["--acc", "A1", "--agent", "X", "--concurrency", "0"]),
    ).toThrow(/--concurrency must be at least 1/);
    expect(() =>
      options(["--acc", "A1", "--agent", "X", "--concurrency", "99"]),
    ).toThrow(/--concurrency must be <= 32/);
    expect(() =>
      options(["--acc", "A1", "--agent", "X", "--date", "10/30/2026"]),
    ).toThrow(/--date must be YYYY-MM-DD/);
  });

  it("resolves output and data paths against the working directory", () => {
    const parsed = options([
      "--acc",
      "BB55103",
      "--agent",
      "BILLY666",
      "--out",
      "scratch/report.json",
      "--wagers-dir",
      "scratch/wagers",
      "--drill-down",
      "--from-file",
      "scratch/series.json",
    ]);
    expect(parsed.outPath).toBe(join(process.cwd(), "scratch/report.json"));
    expect(parsed.wagersDir).toBe(join(process.cwd(), "scratch/wagers"));
    expect(parsed.fromFile).toBe(join(process.cwd(), "scratch/series.json"));
  });
});

describe("extractCarryOverSource", () => {
  it("reads CarryOverAmount in cents and PreviousBalance in USD", () => {
    const envelope: GetInfoPlayerEnvelope = {
      INFO: {
        data: { CarryOverAmount: 7932500 },
        thisWeek: { PreviousBalance: 79325 },
      },
    };
    expect(extractCarryOverSource(envelope)).toEqual({
      carryOverCents: 7932500,
      previousBalanceUsd: 79325,
    });
  });

  it("treats a boolean thisWeek as no previous balance and a numeric string as USD", () => {
    expect(
      extractCarryOverSource({
        INFO: { data: { CarryOverAmount: 100 }, thisWeek: true },
      }),
    ).toEqual({ carryOverCents: 100, previousBalanceUsd: null });
    expect(
      extractCarryOverSource({
        INFO: {
          data: { CarryOverAmount: 100 },
          thisWeek: { PreviousBalance: "12.5" },
        },
      }),
    ).toEqual({ carryOverCents: 100, previousBalanceUsd: 12.5 });
  });

  it("returns null when the account has no CarryOverAmount", () => {
    expect(extractCarryOverSource({ INFO: { data: {} } })).toBeNull();
  });
});

describe("buildRanking", () => {
  it("orders accounts by absolute delta, then by absolute net", () => {
    const base = {
      agentID: "X",
      agentOwner: "X",
      period: 0,
      request: { url: "u", formBody: "b" },
      carryover: { status: "not-requested" } as const,
      series: {
        totalDays: 1,
        windowStart: null,
        windowEnd: null,
        activeDays: 1,
        winningDays: 1,
        losingDays: 0,
        breakEvenActiveDays: 0,
        dailyWinRatePct: 100,
        totalWonCents: 0,
        totalLostCents: 0,
        customerNetCents: 0,
        activeFigureDates: [],
        raw: [],
      },
    } satisfies Omit<AccountReport, "account" | "drillDown">;

    const withDelta = (
      account: string,
      delta: number,
      net: number,
    ): AccountReport => ({
      ...base,
      account,
      series: { ...base.series, customerNetCents: net },
      drillDown: {
        anchorDate: "2026-11-28",
        requests: [],
        source: "wire",
        days: [],
        totals: {
          days: 1,
          reconciledDays: 0,
          mismatchedDays: 1,
          totalDeltaCents: delta,
          totalAbsoluteDeltaCents: Math.abs(delta),
          totalWagerRows: 1,
        },
      },
    });

    const ranking = buildRanking([
      withDelta("SMALL", 100, 5_000),
      withDelta("BIG", -900, 1_000),
      { ...base, account: "NO_DRILL", drillDown: null },
    ]);
    expect(ranking.map((row) => row.account)).toEqual(["BIG", "SMALL"]);
    expect(ranking[0]?.totalAbsoluteDeltaCents).toBe(900);
  });
});

describe("serialize bodies", () => {
  it("emits the portal's performance parameter order", () => {
    expect(
      serializePerformanceFormBody(
        buildPerformancePlayerRequest({ acc: "BB55103", agentID: "BILLY666" }),
      ),
    ).toBe(
      "acc=BB55103&period=0&operation=getPerformancePlayer&RRO=1&agentID=BILLY666&agentOwner=BILLY666",
    );
  });

  it("emits the observed getInfoPlayer body", () => {
    expect(serializeInfoPlayerFormBody("BB55103", "BILLY666", "BILLY666")).toBe(
      "customerID=BB55103&agentID=BILLY666&operation=getInfoPlayer&RRO=0&agentOwner=BILLY666",
    );
  });
});

describe("exitCodeFor", () => {
  it("gates exit 3 on --fail-on-mismatch and a non-zero mismatched count", () => {
    expect(
      exitCodeFor({ failOnMismatch: true }, { totals: { mismatchedDays: 1 } }),
    ).toBe(3);
    expect(
      exitCodeFor({ failOnMismatch: false }, { totals: { mismatchedDays: 1 } }),
    ).toBe(0);
    expect(
      exitCodeFor({ failOnMismatch: true }, { totals: { mismatchedDays: 0 } }),
    ).toBe(0);
    expect(exitCodeFor({ failOnMismatch: true }, null)).toBe(0);
  });
});

describe("f402_player_performance CLI", () => {
  it("answers --help with examples and exit 0", () => {
    const result = run(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage:");
    expect(result.stdout).toContain("Examples:");
    expect(result.stdout).toContain("--carryover");
    expect(result.stdout).toContain("--from-file");
    expect(result.stdout).toContain("Exit codes:");
  });

  it("prints usage and exits 2 with no arguments", () => {
    const result = run([]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("Usage:");
  });

  it("fails fast with a copy-pasteable example when the account is missing", () => {
    const result = run(["--agent", "BILLY666"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("no customer account specified");
    expect(result.stderr).toContain("bun run performance:player --acc");
  });

  it("exits 2 on an unknown flag", () => {
    const result = run(["--acc", "BB55103", "--agent", "BILLY666", "--bogus"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown flag --bogus");
  });

  it("--dry-run lists one performance request per account and stays offline", () => {
    const result = run([
      "--acc",
      "BB55103",
      "--acc",
      "BRT106",
      "--agent",
      "BILLY666",
      "--carryover",
      "--drill-down",
      "--dry-run",
      "--json",
    ]);
    expect(result.code).toBe(0);
    const plan = JSON.parse(result.stdout) as {
      dryRun: boolean;
      mode: string;
      accounts: {
        account: string;
        requests: { name: string; body: string }[];
      }[];
      drillDown: null | { concurrency: number; note: string };
    };
    expect(plan.dryRun).toBe(true);
    expect(plan.mode).toBe("live");
    expect(plan.accounts.map((entry) => entry.account)).toEqual([
      "BB55103",
      "BRT106",
    ]);
    expect(plan.accounts[0]?.requests[0]?.body).toBe(
      "acc=BB55103&period=0&operation=getPerformancePlayer&RRO=1&agentID=BILLY666&agentOwner=BILLY666",
    );
    expect(plan.accounts[0]?.requests[1]?.body).toBe(
      "customerID=BB55103&agentID=BILLY666&operation=getInfoPlayer&RRO=0&agentOwner=BILLY666",
    );
    expect(plan.drillDown?.concurrency).toBe(4);
  });

  it("replays saved series and wager files offline without a transport", () => {
    const dir = mkdtempSync(join(tmpdir(), "perf-offline-"));
    try {
      const seriesPath = join(dir, "series.json");
      const wagersDir = join(dir, "wagers");
      mkdirSync(wagersDir);
      writeFileSync(
        seriesPath,
        JSON.stringify([
          { Date: "10/30/2026 Thursday", Won: 960000, Lost: 0 },
          { Date: "10/29/2026 Wednesday", Won: 0, Lost: 0 },
        ]),
      );
      writeFileSync(
        join(wagersDir, "2026-10-30.json"),
        JSON.stringify([
          { AmountWon: 320000, AmountLost: 0, WagerStatus: "W" },
          { AmountWon: 400000, AmountLost: 0, WagerStatus: "W" },
          { AmountWon: 240000, AmountLost: 0, WagerStatus: "W" },
        ]),
      );

      const result = run([
        "--from-file",
        seriesPath,
        "--wagers-dir",
        wagersDir,
        "--drill-down",
        "--acc",
        "BB55103",
        "--json",
      ]);
      expect(result.code).toBe(0);
      const report = JSON.parse(result.stdout) as {
        mode: string;
        accounts: {
          account: string;
          drillDown: {
            source: string;
            days: {
              figureDate: string;
              reconciled: boolean;
              deltaCents: number;
            }[];
            totals: { mismatchedDays: number; totalWagerRows: number };
          };
        }[];
      };
      expect(report.mode).toBe("offline");
      expect(report.accounts[0]?.account).toBe("BB55103");
      expect(report.accounts[0]?.drillDown.source).toBe("wagers-dir");
      expect(report.accounts[0]?.drillDown.days).toEqual([
        expect.objectContaining({
          figureDate: "2026-10-30",
          reconciled: true,
          deltaCents: 0,
        }),
      ]);
      expect(report.accounts[0]?.drillDown.totals).toMatchObject({
        mismatchedDays: 0,
        totalWagerRows: 3,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("selects the labeled account from a batch report and rejects unknown labels", () => {
    const dir = mkdtempSync(join(tmpdir(), "perf-offline-batch-"));
    try {
      const artifact = join(dir, "batch.json");
      const wagersDir = join(dir, "wagers");
      mkdirSync(join(wagersDir, "A2"), { recursive: true });
      writeFileSync(
        artifact,
        JSON.stringify({
          accounts: [
            {
              account: "A1",
              series: {
                raw: [{ Date: "10/30/2026 Thursday", Won: 0, Lost: 0 }],
              },
            },
            {
              account: "A2",
              series: {
                raw: [
                  { Date: "10/30/2026 Thursday", Won: 100000, Lost: 0 },
                  { Date: "10/29/2026 Wednesday", Won: 50000, Lost: 0 },
                ],
              },
              drillDown: { days: [{ figureDate: "2026-10-30" }] },
            },
          ],
        }),
      );
      writeFileSync(
        join(wagersDir, "A2", "2026-10-30.json"),
        JSON.stringify([
          {
            TicketNumber: 1,
            WagerNumber: 1,
            AmountWon: 100000,
            AmountLost: 0,
            WagerStatus: "W",
          },
        ]),
      );

      const ok = run([
        "--from-file",
        artifact,
        "--acc",
        "A2",
        "--wagers-dir",
        wagersDir,
        "--drill-down",
        "--json",
      ]);
      expect(ok.code).toBe(0);
      const report = JSON.parse(ok.stdout) as {
        accounts: {
          account: string;
          drillDown: {
            days: { figureDate: string }[];
            totals: { mismatchedDays: number };
          };
        }[];
      };
      expect(report.accounts[0]?.account).toBe("A2");
      expect(report.accounts[0]?.drillDown.totals.mismatchedDays).toBe(0);
      // Only 2026-10-30 has a saved wager file; the artifact recorded that day, so the replay
      // must not demand the second active day the capture never included.
      expect(
        report.accounts[0]?.drillDown.days.map((day) => day.figureDate),
      ).toEqual(["2026-10-30"]);

      const missing = run([
        "--from-file",
        artifact,
        "--acc",
        "A3",
        "--wagers-dir",
        wagersDir,
        "--drill-down",
      ]);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain("has no account A3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails offline when a selected day has no saved wager file", () => {
    const dir = mkdtempSync(join(tmpdir(), "perf-offline-missing-"));
    try {
      const seriesPath = join(dir, "series.json");
      writeFileSync(
        seriesPath,
        JSON.stringify([{ Date: "10/30/2026 Thursday", Won: 960000, Lost: 0 }]),
      );
      const result = run([
        "--from-file",
        seriesPath,
        "--wagers-dir",
        join(dir, "wagers"),
        "--drill-down",
        "--json",
      ]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("missing wager response");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits 3 on --fail-on-mismatch when an offline day diverges, still emitting the report", () => {
    const dir = mkdtempSync(join(tmpdir(), "perf-offline-mismatch-"));
    try {
      const seriesPath = join(dir, "series.json");
      const wagersDir = join(dir, "wagers");
      mkdirSync(wagersDir);
      writeFileSync(
        seriesPath,
        JSON.stringify([{ Date: "10/30/2026 Thursday", Won: 100000, Lost: 0 }]),
      );
      writeFileSync(
        join(wagersDir, "2026-10-30.json"),
        JSON.stringify([
          {
            TicketNumber: 1,
            WagerNumber: 1,
            AmountWon: 90000,
            AmountLost: 0,
            WagerStatus: "W",
          },
        ]),
      );
      const result = run([
        "--from-file",
        seriesPath,
        "--wagers-dir",
        wagersDir,
        "--drill-down",
        "--fail-on-mismatch",
        "--json",
      ]);
      expect(result.code).toBe(3);
      const report = JSON.parse(result.stdout) as {
        ranking: { mismatchedDays: number; totalDeltaCents: number }[];
      };
      expect(report.ranking[0]?.mismatchedDays).toBe(1);
      expect(report.ranking[0]?.totalDeltaCents).toBe(-10000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--dry-run describes the offline source instead of network requests", () => {
    const result = run([
      "--from-file",
      "series.json",
      "--wagers-dir",
      "scratch/wagers",
      "--drill-down",
      "--dry-run",
      "--json",
    ]);
    expect(result.code).toBe(0);
    const plan = JSON.parse(result.stdout) as {
      mode: string;
      source: { fromFile: string; wagersDir: string };
      note: string;
    };
    expect(plan.mode).toBe("offline");
    expect(plan.source.fromFile).toBe(join(ROOT, "series.json"));
    expect(plan.source.wagersDir).toBe(join(ROOT, "scratch/wagers"));
    expect(plan.note).toContain("nothing is written");
  });
});
