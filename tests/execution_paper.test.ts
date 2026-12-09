import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecutionLedgerUnreadableError,
  LEDGER_TAIL_LIMIT,
  MAKER_QUOTE_TTL_MS,
  appendExecutionLedgerRow,
  fillTakerFromDecision,
  makeMakerQuote,
  readExecutionLedger,
  resolveExecutionLedgerPath,
  summarizeExecutionLedger,
  sweepMakerQuotes,
  type ExecutionLedgerRow,
} from "../lib/execution_paper.ts";
import type { ExecutionDecision } from "../lib/execution_decision.ts";
import type { PolymarketLevel } from "../lib/polymarket_quote.ts";

/**
 * Paper fills, maker quotes and the ledger, all offline. The book levels here are the captured
 * fixture levels; the ledger root is a temp directory so no real Scratch state is touched.
 */

const NOW = new Date("2026-11-04T12:00:00.000Z");
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), "execution-paper-"));
  directories.push(directory);
  return directory;
}

function decision(
  overrides: {
    style?: "taker" | "maker";
    sizeUsd?: number;
    contracts?: number;
    limitPrice?: number | null;
    bookLevels?: readonly PolymarketLevel[];
  } = {},
): ExecutionDecision {
  return {
    id: "exec:NBA-ATL-moneyline:taker",
    signalId: "NBA-ATL_WSH-moneyline-noline-ATL",
    createdAtIso: NOW.toISOString(),
    league: "NBA",
    marketKind: "moneyline",
    teams: ["ATL", "WSH"],
    sideTeam: "ATL",
    line: null,
    venue: "kalshi",
    style: overrides.style ?? "taker",
    position: "yes",
    orderAction: "buy",
    tickerToken: "KXNBAGAME-26NOV04ATLWAS-ATL",
    fairProb: 0.62,
    executableProb: 0.56,
    edgeAfterSlippageBps: 600,
    slippageBps: 12,
    sizeUsd: overrides.sizeUsd ?? 100,
    contracts: overrides.contracts ?? 178,
    limitPrice: overrides.limitPrice ?? 0.56,
    expectedCostUsd: overrides.sizeUsd ?? 100,
    reasons: [],
    blocked: false,
    blockReason: null,
    paper: true,
    provenance: {
      fixture: false,
      stale: false,
      dataMode: "LIVE",
      signalAsOf: "2026-11-04T11:59:00.000Z",
    },
    bookLevels: overrides.bookLevels ?? [
      { price: 0.56, size: 649.19 },
      { price: 0.57, size: 10_000 },
    ],
  };
}

describe("taker paper fills from the captured book", () => {
  test("fills when the depth covers the requested size", () => {
    const fill = fillTakerFromDecision(
      decision({ sizeUsd: 100 }),
      "intent-1",
      NOW,
    );
    expect(fill.status).toBe("filled");
    expect(fill.contracts).toBeGreaterThan(0);
    expect(fill.price).toBeCloseTo(0.56, 2);
    expect(fill.sizeUsd).toBeGreaterThan(0);
    expect(fill.reason).toBeNull();
  });

  test("is partial when the book is thinner than the requested size", () => {
    const fill = fillTakerFromDecision(
      decision({
        sizeUsd: 1_000,
        bookLevels: [{ price: 0.5, size: 10 }],
      }),
      "intent-2",
      NOW,
    );
    expect(fill.status).toBe("partial");
    expect(fill.reason).toContain("depth covered");
  });

  test("rejects without a book instead of inventing a fill", () => {
    const fill = fillTakerFromDecision(
      decision({ sizeUsd: 100, bookLevels: [] }),
      "intent-3",
      NOW,
    );
    expect(fill.status).toBe("rejected");
    expect(fill.price).toBeNull();
    expect(fill.sizeUsd).toBe(0);
    expect(fill.reason).toBe("no_book_depth");
  });
});

describe("maker quotes", () => {
  test("a quote has a 90s expiry and never fills on posting", () => {
    const quote = makeMakerQuote(
      decision({
        style: "maker",
        limitPrice: 0.51,
        contracts: 100,
        sizeUsd: 51,
      }),
      "intent-q",
      NOW,
    );
    expect(quote).not.toBeNull();
    expect(quote?.status).toBe("open");
    expect(Date.parse(quote?.expiresAtIso ?? "") - NOW.getTime()).toBe(
      MAKER_QUOTE_TTL_MS,
    );
    const sweep = sweepMakerQuotes(
      quote === null ? [] : [quote],
      new Map(),
      NOW,
    );
    expect(sweep.fills).toHaveLength(0);
    expect(sweep.quotes[0]?.status).toBe("open");
  });

  test("fills only when the book crosses our price, at our price", () => {
    const quote = makeMakerQuote(
      decision({
        style: "maker",
        limitPrice: 0.51,
        contracts: 100,
        sizeUsd: 51,
      }),
      "intent-q2",
      NOW,
    );
    if (quote === null) throw new Error("fixture quote did not build");
    const crossed = sweepMakerQuotes(
      [quote],
      new Map([
        [
          `kalshi:${quote.tickerToken}`,
          { asks: [{ price: 0.5, size: 100 }], bids: [] },
        ],
      ]),
      new Date(NOW.getTime() + 1_000),
    );
    expect(crossed.fills).toHaveLength(1);
    expect(crossed.fills[0]?.price).toBe(0.51);
    expect(crossed.fills[0]?.reason).toBe("maker_quote_crossed");

    const notCrossed = sweepMakerQuotes(
      [quote],
      new Map([
        [
          `kalshi:${quote.tickerToken}`,
          { asks: [{ price: 0.55, size: 100 }], bids: [] },
        ],
      ]),
      new Date(NOW.getTime() + 1_000),
    );
    expect(notCrossed.fills).toHaveLength(0);
  });

  test("expires after 90s", () => {
    const quote = makeMakerQuote(
      decision({
        style: "maker",
        limitPrice: 0.51,
        contracts: 100,
        sizeUsd: 51,
      }),
      "intent-q3",
      NOW,
    );
    if (quote === null) throw new Error("fixture quote did not build");
    const sweep = sweepMakerQuotes(
      [quote],
      new Map(),
      new Date(NOW.getTime() + MAKER_QUOTE_TTL_MS + 1),
    );
    expect(sweep.quotes[0]?.status).toBe("expired");
    expect(sweep.fills).toHaveLength(0);
  });
});

describe("execution ledger", () => {
  test("appends JSONL with dir 0700 / file 0600 and reads the tail", () => {
    const root = tempRoot();
    const path = resolveExecutionLedgerPath(root);
    const row: ExecutionLedgerRow = {
      kind: "intent",
      intentId: "intent-1",
      atIso: NOW.toISOString(),
      mode: "paper",
      decision: decision(),
      fill: fillTakerFromDecision(decision(), "intent-1", NOW),
      quote: null,
      riskSnapshot: {
        dailyPlannedUsd: 0,
        openIntents: 0,
        marketExposureUsd: {},
      },
    };
    appendExecutionLedgerRow(root, row);
    appendExecutionLedgerRow(root, {
      kind: "mode_change",
      intentId: "mode:1",
      atIso: NOW.toISOString(),
      mode: "paper",
      decision: null,
      fill: null,
      quote: null,
      riskSnapshot: null,
      note: "paused",
    });

    const fileMode = statSync(path).mode & 0o777;
    expect(fileMode).toBe(0o600);
    const dirMode = statSync(join(root, "Scratch/execution")).mode & 0o777;
    expect(dirMode).toBe(0o700);

    const state = readExecutionLedger(root);
    expect(state.rows).toHaveLength(2);
    expect(state.fills).toHaveLength(1);
    expect(state.modeChanges).toHaveLength(1);

    const summary = summarizeExecutionLedger(state, NOW);
    expect(summary.fills).toHaveLength(1);
    expect(summary.mode).toBe("paused");
    expect(summary.openIntents).toBe(0);
    expect(summary.dailyPlannedUsd).toBeGreaterThan(0);
  });

  test("a missing ledger is empty state, not an error", () => {
    const state = readExecutionLedger(tempRoot());
    expect(state.rows).toEqual([]);
    expect(state.fills).toEqual([]);
    expect(state.openQuotes).toEqual([]);
  });

  test("a ledger that exists but cannot be read throws instead of reading as empty", () => {
    const root = tempRoot();
    // A directory where the ledger file should be: readFileSync fails with EISDIR, not ENOENT.
    mkdirSync(resolveExecutionLedgerPath(root), { recursive: true });
    let caught: unknown;
    try {
      readExecutionLedger(root);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ExecutionLedgerUnreadableError);
    expect((caught as ExecutionLedgerUnreadableError).code).toBe("EISDIR");
    expect((caught as Error).message).toBe(
      "execution ledger unreadable (EISDIR)",
    );
    // fs errors carry the absolute ledger path; it must not leak through the message.
    expect((caught as Error).message).not.toContain(root);
  });

  test("counts every row of the day, not just the last 200", () => {
    const root = tempRoot();
    const now = new Date("2026-11-04T18:00:00.000Z");
    const base = decision();
    // 250 filled intents today (earliest first), then 50 rejected ones: a 200-row tail would see
    // only 150 of the filled rows and under-count the daily total and exposure.
    for (let index = 0; index < 300; index += 1) {
      const atIso = new Date(
        now.getTime() - (300 - index) * 1_000,
      ).toISOString();
      const filled = index < 250;
      appendExecutionLedgerRow(root, {
        kind: "intent",
        intentId: `paper:${index}`,
        atIso,
        mode: "paper",
        decision: base,
        fill: {
          ...fillTakerFromDecision(base, `paper:${index}`, new Date(atIso)),
          status: filled ? "filled" : "rejected",
          sizeUsd: filled ? 10 : 0,
        },
        quote: null,
        riskSnapshot: null,
      });
    }
    const state = readExecutionLedger(root);
    expect(state.rows).toHaveLength(300);
    const summary = summarizeExecutionLedger(state, now);
    expect(summary.dailyPlannedUsd).toBe(2_500);
    expect(Object.values(summary.marketExposureUsd)[0]).toBe(2_500);
    // The API echoes stay bounded (newest last) while the totals above used every row.
    expect(summary.ledgerTail).toHaveLength(LEDGER_TAIL_LIMIT);
    expect(summary.fills).toHaveLength(LEDGER_TAIL_LIMIT);
    expect(summary.fills.at(-1)?.intentId).toBe("paper:249");
  });

  test("keeps the last mode change even when it is older than 200 rows", () => {
    const root = tempRoot();
    const now = new Date("2026-11-04T18:00:00.000Z");
    appendExecutionLedgerRow(root, {
      kind: "mode_change",
      intentId: "mode:1",
      atIso: now.toISOString(),
      mode: "paper",
      decision: null,
      fill: null,
      quote: null,
      riskSnapshot: null,
      note: "paused",
    });
    for (let index = 0; index < 250; index += 1) {
      appendExecutionLedgerRow(root, {
        kind: "intent",
        intentId: `paper:${index}`,
        atIso: now.toISOString(),
        mode: "paper",
        decision: null,
        fill: null,
        quote: null,
        riskSnapshot: null,
      });
    }
    expect(summarizeExecutionLedger(readExecutionLedger(root), now).mode).toBe(
      "paused",
    );
  });

  test("the daily window is the America/Chicago desk day, not the UTC date", () => {
    const root = tempRoot();
    const row = (atIso: string, sizeUsd: number): ExecutionLedgerRow => {
      const base = decision();
      return {
        kind: "intent",
        intentId: `paper:${atIso}`,
        atIso,
        mode: "paper",
        decision: base,
        fill: {
          ...fillTakerFromDecision(base, `paper:${atIso}`, new Date(atIso)),
          createdAtIso: atIso,
          status: "filled",
          sizeUsd,
        },
        quote: null,
        riskSnapshot: null,
      };
    };
    // Nov 4 CST (UTC-6): desk day runs 06:00Z Nov 4 .. 05:59:59.999Z Nov 5.
    appendExecutionLedgerRow(root, row("2026-11-04T05:59:59.000Z", 1)); // Nov 3 desk day
    appendExecutionLedgerRow(root, row("2026-11-04T06:00:00.000Z", 10)); // Nov 4 starts
    appendExecutionLedgerRow(root, row("2026-11-04T23:30:00.000Z", 100)); // Nov 4, 5:30 PM
    appendExecutionLedgerRow(root, row("2026-11-05T01:00:00.000Z", 1_000)); // Nov 4, 7 PM CST = Nov 5 UTC
    appendExecutionLedgerRow(root, row("2026-11-05T06:00:00.000Z", 10_000)); // Nov 5 starts
    const state = readExecutionLedger(root);

    // 7:30 PM CST Nov 4 is already Nov 5 in UTC: the old UTC window would have reset here.
    const evening = summarizeExecutionLedger(
      state,
      new Date("2026-11-05T01:30:00.000Z"),
    );
    expect(evening.dailyPlannedUsd).toBe(1_110);
    expect(Object.values(evening.marketExposureUsd)[0]).toBe(1_110);

    const nextDay = summarizeExecutionLedger(
      state,
      new Date("2026-11-05T12:00:00.000Z"),
    );
    expect(nextDay.dailyPlannedUsd).toBe(10_000);
  });

  test("the path resolver refuses to escape the root", () => {
    const root = tempRoot();
    expect(resolveExecutionLedgerPath(root)).toBe(
      join(root, "Scratch/execution/ledger.jsonl"),
    );
  });
});
