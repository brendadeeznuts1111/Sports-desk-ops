import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildGsliveTallyRollup,
  computeSettledRoiBasisPoints,
  NULL_CLV_SENTINEL_BIGINT,
  parseCentsStrict,
  parseLineHundredths,
  rechunkBytes,
  roundDivHalfEven,
  sniffBetCaptureCompression,
  streamBetReportBets,
} from "../lib/gslive_tally_rollup.ts";

import { selectOpenBetGroups } from "../scripts/gslive_tally_bridge3c.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

function bet(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    betGroupId: "100",
    ticketNumber: "900001",
    type: "0",
    state: "2",
    displaySportId: "8",
    period: "m",
    bet: "100",
    result: "-100",
    betGroupResult: "-100.000",
    betDetails: JSON.stringify({ f: "2.86" }),
    isFreePlay: null,
    ...partial,
  };
}

async function report(
  bets: readonly Record<string, unknown>[],
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gslive-tally-"));
  dirs.push(dir);
  const path = join(dir, "betReport-all.json");
  await writeFile(
    path,
    JSON.stringify({
      r: { bets },
      e: 0,
      d: "",
      from: 1793163600,
      to: 1793771999,
    }),
  );
  return path;
}

describe("fixed point", () => {
  test("parseCentsStrict matches the four-harness oracle and rejects overflow", () => {
    expect(parseCentsStrict("-12,037.64")).toBe(-1_203_764n);
    expect(parseCentsStrict("+$4,719.695")).toBe(471_970n);
    expect(parseCentsStrict("100")).toBe(10_000n);
    expect(() => parseCentsStrict("99999999999999999999.99")).toThrow();
  });

  test("banker's rounding is half-to-even and the residual is exact", () => {
    expect(roundDivHalfEven(312_5n, 10n)).toBe(312n);
    expect(roundDivHalfEven(937_5n, 10n)).toBe(938n);
    const exact = computeSettledRoiBasisPoints(10_000n, 10_000n);
    expect(exact.roiBps).toBe(10_000n);
    expect(exact.roundingResidualCents).toBe(0n);
    const half = computeSettledRoiBasisPoints(3n, 32n);
    expect(half.roiBps).toBe(938n);
    expect(half.roiBps! * 32n + half.roundingResidualCents).toBe(30_000n);
    expect(computeSettledRoiBasisPoints(1n, 0n)).toEqual({
      roiBps: null,
      roundingResidualCents: 0n,
    });
  });

  test("line hundredths and the missing-close sentinel", () => {
    expect(parseLineHundredths("2.86")).toBe(286n);
    expect(parseLineHundredths(undefined)).toBeNull();
    expect(NULL_CLV_SENTINEL_BIGINT).toBe(-2_147_483_648n);
  });
});

describe("streaming rollup", () => {
  test("capture and rollup agree on lifecycle, mixed groups, zero results and free play", async () => {
    const pending = (gid: string, extra: Record<string, unknown> = {}) =>
      bet({
        betGroupId: gid,
        state: "1",
        result: null,
        betGroupResult: null,
        gradeTime: null,
        calcTime: "0",
        ...extra,
      });
    const bets = [
      pending("1", { state: 1, type: "1" }),
      pending("1", { type: "1" }),
      pending("2", { isFreePlay: "1" }),
      pending("3", { betGroupResult: "0.000" }),
      pending("4", { gradeTime: "2026-12-01" }),
      pending("5", { state: "2" }),
      pending("6", { state: "3" }),
      pending("7", { state: "99" }),
      pending("8", { resultTime: "12345" }),
      pending("9", { type: "1" }),
      bet({ betGroupId: "9", type: "1" }),
    ];
    for (const rows of [bets, bets.toReversed()]) {
      const selected = selectOpenBetGroups(rows);
      expect(selected).toHaveLength(3);
      for (const input of [rows, selected]) {
        const rollup = await buildGsliveTallyRollup(
          await report(input as Record<string, unknown>[]),
        );
        expect(rollup.totals.openExposureCents).toBe(10_000);
      }
    }
  });
  test("live pending rows stay open in memory and never enter settled ROI or win counts", async () => {
    const rows = [1, 2, 3, 4, 5].map((i) =>
      bet({
        betGroupId: String(i),
        state: "1",
        betGroupResult: null,
        result: null,
      }),
    );
    const open = await buildGsliveTallyRollup({ from: 1, to: 900, bets: rows });
    expect(open.cells[0]?.settlementState).toBe("open");
    expect(open.totals).toMatchObject({
      openExposureCents: 50000,
      settledNetCents: 0,
      roiBps: null,
      holdBps: null,
    });
    const won = rows.map((r) => ({
      ...r,
      state: "2",
      betGroupResult: "20.00",
    }));
    const settled = await buildGsliveTallyRollup({
      from: 1,
      to: 900,
      bets: won,
    });
    expect(settled.cells[0]?.settlementState).toBe("win");
    expect(settled.totals).toMatchObject({
      openExposureCents: 0,
      settledNetCents: 10000,
      roiBps: 2000,
    });
  });

  test("streams across tiny chunk boundaries", async () => {
    const path = await report([
      bet({ betGroupId: "1" }),
      bet({ betGroupId: "2" }),
    ]);
    const seen: unknown[] = [];
    for await (const row of streamBetReportBets(path, { chunkBytes: 7 }))
      seen.push(row);
    expect(seen).toHaveLength(2);
  });

  test("dedupes M.G<betGroupId>, splits channels, keeps counts-only free play", async () => {
    const straight = [1, 2, 3, 4, 5].map((n) =>
      bet({ betGroupId: String(100 + n), ticketNumber: String(900000 + n) }),
    );
    const parlays = Array.from({ length: 5 }, (_, index) => {
      const gid = String(200 + index);
      const ticket = String(900200 + index);
      return [
        bet({
          betGroupId: gid,
          ticketNumber: ticket,
          type: "1",
          bet: "60",
          result: "-60",
          betGroupResult: "-60.000",
          displaySportId: "4",
        }),
        bet({
          betGroupId: gid,
          ticketNumber: ticket,
          type: "1",
          bet: "60",
          result: "43.47",
          betGroupResult: "-60.000",
          displaySportId: "8",
        }),
      ];
    }).flat();
    const freePlay = bet({
      betGroupId: "300",
      ticketNumber: "900300",
      isFreePlay: "1",
      bet: "50",
      displaySportId: "220",
      period: "s12",
    });
    const rollup = await buildGsliveTallyRollup(
      await report([...straight, ...parlays, freePlay]),
    );

    expect(rollup.rowCount).toBe(16);
    expect(rollup.distinctBetGroupCount).toBe(11);
    expect(rollup.totals.freePlayTickets).toBe(1);
    const all = rollup.cells.map((cell) => cell.channel);
    expect(all).toContain("GSLIVE");
    expect(all).toContain("GSBUILDER");
    expect(rollup.totals.ticketCount).toBe(11);
    expect(rollup.totals.legCount).toBe(16);
    // each parlay's risk counted once (6,000 cents); free play adds no money
    expect(rollup.totals.riskCents).toBe(5 * 10_000 + 5 * 6_000);
    expect(
      rollup.suppressed.ticketCount +
        rollup.cells.reduce((n, c) => n + c.ticketCount, 0),
    ).toBe(11);
    const text = JSON.stringify(rollup);
    expect(text).not.toContain("900001");
    expect(text).not.toContain('"betGroupId"');
    expect(rollup.gates.find((g) => g.gate === 8)?.status).toBe("skipped");
    expect(
      rollup.gates.filter((g) => g.gate <= 6).every((g) => g.status === "pass"),
    ).toBe(true);
  });

  test("k=5 suppression leaves a sparse cell out and reconciles totals", async () => {
    const dense = [1, 2, 3, 4, 5].map((n) =>
      bet({
        betGroupId: String(10 + n),
        ticketNumber: String(900010 + n),
        period: "m",
      }),
    );
    const sparse = bet({
      betGroupId: "99",
      ticketNumber: "900099",
      period: "s12",
    });
    const rollup = await buildGsliveTallyRollup(
      await report([...dense, sparse]),
    );
    expect(rollup.cells.length).toBe(1);
    expect(rollup.suppressed.cellCount).toBe(1);
    expect(rollup.suppressed.ticketCount).toBe(1);
    expect(rollup.cells[0]?.ticketCount).toBe(5);
    expect(rollup.totals.ticketCount).toBe(6);
  });

  test("non-numeric or zero-padded betGroupId is malformed, not folded", async () => {
    const rollup = await buildGsliveTallyRollup(
      await report([
        bet({ betGroupId: "001", ticketNumber: "900001" }),
        bet({ betGroupId: "abc", ticketNumber: "900002" }),
        bet({ betGroupId: "2", ticketNumber: "900003" }),
      ]),
    );
    expect(rollup.malformedRowCount).toBe(2);
    expect(rollup.distinctBetGroupCount).toBe(1);
    expect(rollup.totals.ticketCount).toBe(1);
  });

  test("label cardinality beyond 64 fails closed at GATE-02", async () => {
    const rows = Array.from({ length: 65 }, (_, index) =>
      bet({
        betGroupId: String(1000 + index),
        ticketNumber: String(910000 + index),
        period: `p${index}`,
      }),
    );
    await expect(buildGsliveTallyRollup(await report(rows))).rejects.toThrow(
      /period label cardinality exceeds 64/,
    );
  });

  test("CLV stays null when fc is missing and sums when present", async () => {
    const missing = [1, 2, 3, 4, 5].map((n) =>
      bet({
        betGroupId: String(20 + n),
        ticketNumber: String(900020 + n),
        betDetails: JSON.stringify({ f: "2.86" }),
      }),
    );
    const present = [6, 7, 8, 9, 10].map((n) =>
      bet({
        betGroupId: String(30 + n),
        ticketNumber: String(900030 + n),
        betDetails: JSON.stringify({ f: "2.90", fc: "2.80" }),
      }),
    );
    const rollup = await buildGsliveTallyRollup(
      await report([...missing, ...present]),
    );
    expect(rollup.clv.value).toBeNull();
    expect(rollup.clv.clvEligibleLegCount).toBe(5);
    expect(rollup.clv.clvSumLineHundredths).toBe(50);
  });
});

async function compressedReport(
  bets: readonly Record<string, unknown>[],
  format: "gzip" | "zstd",
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gslive-tally-"));
  dirs.push(dir);
  const path = join(dir, `betReport-all.json.${format}`);
  const body = JSON.stringify({
    r: { bets },
    e: 0,
    d: "",
    from: 1793163600,
    to: 1793771999,
  });
  await writeFile(
    path,
    format === "gzip" ? Bun.gzipSync(body) : Bun.zstdCompressSync(body),
  );
  return path;
}

describe("compressed bet-report captures", () => {
  test("sniffs the gzip and zstd magic bytes; plain JSON is null", () => {
    expect(sniffBetCaptureCompression(Bun.gzipSync("{}"))).toBe("gzip");
    expect(sniffBetCaptureCompression(Bun.zstdCompressSync("{}"))).toBe("zstd");
    expect(
      sniffBetCaptureCompression(new TextEncoder().encode("{}")),
    ).toBeNull();
  });

  test("gzip and zstd captures stream through the same parser", async () => {
    const bets = [bet({ betGroupId: "7001" }), bet({ betGroupId: "7002" })];
    for (const format of ["gzip", "zstd"] as const) {
      const seen: string[] = [];
      for await (const row of streamBetReportBets(
        await compressedReport(bets, format),
        { chunkBytes: 7 },
      )) {
        seen.push(String(row.betGroupId));
      }
      expect(seen).toEqual(["7001", "7002"]);
    }
  });

  test("a truncated compressed capture fails with a named decode error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gslive-tally-"));
    dirs.push(dir);
    const path = join(dir, "betReport-all.json.gz");
    const full = Bun.gzipSync(
      JSON.stringify({ r: { bets: [bet({})] }, e: 0, d: "" }),
    );
    // Cut mid-body: dropping only the trailer can still decode completely.
    await writeFile(path, full.slice(0, Math.max(12, full.length >> 1)));
    const drain = async () => {
      for await (const _row of streamBetReportBets(path)) {
        // drain until the decoder or the parser fails
      }
    };
    await expect(drain()).rejects.toThrow(/streamBetReportBets: /);
  });
});

describe("capture chunk bound", () => {
  test("rechunkBytes bounds every read without losing bytes", async () => {
    const parts = [
      new Uint8Array([1, 2, 3]),
      new Uint8Array([4, 5, 6, 7]),
      new Uint8Array([8, 9, 10]),
    ];
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
    const seen: number[][] = [];
    for await (const chunk of rechunkBytes(source, 2)) {
      seen.push([...chunk]);
    }
    expect(seen.every((chunk) => chunk.length <= 2)).toBe(true);
    expect(seen.flat()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test("rechunkBytes rejects an invalid bound instead of guessing", () => {
    const empty = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    expect(() => rechunkBytes(empty(), 0)).toThrow(RangeError);
    expect(() => rechunkBytes(empty(), 2.5)).toThrow(RangeError);
    expect(() => rechunkBytes(empty(), Number.NaN)).toThrow(RangeError);
  });
});
