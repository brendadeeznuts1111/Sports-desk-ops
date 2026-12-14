import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listShadowIncidents,
  pollTickerShadow,
  type ShadowInputs,
} from "../lib/ticker_shadow.ts";
import { openSportsdeskSqlite } from "../lib/sportsdesk_sqlite.ts";
import { sha256Hex } from "../lib/shared_primitives.ts";
import { startDashboardServer } from "../scripts/dev_dashboard.ts";
import { normalizeLiveWagersResponse } from "../packages/ui/src/hydration.ts";
import { alertsForWager } from "../packages/ui/src/ticket_inspector.ts";
import { incidentSnapshot } from "../lib/incident_snapshot.ts";

const tick = {
  WagerNumber: "0042",
  CustomerID: " alpha ",
  Login: "PRIVATE-LOGIN",
  TicketWriter: "GSLIVE",
  AmountWagered: 12345,
  ToWinAmount: 10000,
  VolumeAmount: 2,
  InsertDateTime: "2026-12-14 10:20:10",
  ShortDesc: "PRIVATE-DESCRIPTION",
};
const pending = {
  TicketNumber: "0042",
  WagerNumber: 1,
  customerID: "ALPHA",
  WagerStatus: "P",
  Outcome: "P",
  AmountWagered: 12345,
  ToWinAmount: 10000,
};
const book = { customer_id: "alpha", sharp_score: 92, clv_bps: 800 };
let root: string;
let input: ShadowInputs;
const report = (...rows: unknown[]) =>
  writeFileSync(input.pendingReport, JSON.stringify({ Pending: rows }));
const append = (...rows: unknown[]) =>
  appendFileSync(
    input.ticker,
    rows.map((row) => JSON.stringify(row) + "\n").join(""),
  );
const poll = () => pollTickerShadow(input);
const list = () => listShadowIncidents(input.directory);
const ledger = () => join(input.directory, "ticker-shadow.sqlite");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "desk-shadow-"));
  input = {
    ticker: join(root, "ticker.jsonl"),
    book: join(root, "book.json"),
    pendingReport: join(root, "report.json"),
    directory: join(root, "private"),
  };
  writeFileSync(input.ticker, "");
  writeFileSync(input.book, JSON.stringify([book]));
  report(pending);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("private collector replay", () => {
  test("CLI always baselines silently and reconnects without a session, publication or raw output", () => {
    const run = (...args: string[]) =>
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "scripts/f402_bet_ticker_bridge3a.ts",
          "--from-jsonl",
          input.ticker,
          "--once",
          "--shadow-ledger",
          input.directory,
          "--pending-report",
          input.pendingReport,
          "--score-book",
          input.book,
          ...args,
        ],
        { env: { PATH: process.env.PATH, HOME: root } },
      );
    append({ ...tick, WagerNumber: "0041" });
    expect(run("--publish-baseline").exitCode).toBe(2);
    expect(run("--dry-run").exitCode).toBe(2);
    expect(JSON.parse(run().stdout.toString())).toMatchObject({
      mode: "shadow",
      baseline: true,
      recorded: 0,
    });
    append(tick);
    const first = run();
    expect(first.exitCode).toBe(0);
    expect(first.stderr.toString()).toBe("");
    expect(JSON.parse(first.stdout.toString())).toMatchObject({
      recorded: 1,
      cents: 1,
    });
    expect(first.stdout.toString()).not.toMatch(
      /alpha|0042|PRIVATE|deliveryId/i,
    );
    append(tick);
    expect(JSON.parse(run().stdout.toString())).toMatchObject({
      recorded: 0,
      duplicates: 1,
    });
    expect(list()).toHaveLength(1);
    expect(statSync(ledger()).mode & 0o777).toBe(0o600);
    expect(statSync(input.directory).mode & 0o777).toBe(0o700);
    writeFileSync(input.pendingReport, "PRIVATE invalid JSON");
    const failed = run();
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString().trim()).toBe("ERR_SHADOW_POLL");
  });
  test("accepts cents or exact dollars only with both independently verified amounts", async () => {
    append(tick);
    expect(await poll()).toMatchObject({ baseline: true, recorded: 0 });
    expect(list()).toHaveLength(0);
    report(
      pending,
      { ...pending, TicketNumber: "0043" },
      { ...pending, TicketNumber: "0044" },
      { ...pending, TicketNumber: "0045" },
    );
    append(
      tick,
      tick,
      { ...tick, WagerNumber: "0043", AmountWagered: 123.45, ToWinAmount: 100 },
      { ...tick, WagerNumber: "0044", ToWinAmount: 100 },
      {
        ...tick,
        WagerNumber: "0045",
        AmountWagered: 123.451,
        ToWinAmount: 100,
      },
    );
    expect(await poll()).toMatchObject({
      recorded: 2,
      dollars: 1,
      cents: 1,
      duplicates: 1,
      held: 2,
    });
    for (const row of list()) {
      expect(row.payload).toEqual({
        customerId: "ALPHA",
        amountUsd: 123.45,
        toWinUsd: 100,
      });
      expect(row).toMatchObject({
        status: "shadow",
        tier: "CRITICAL",
        createdAt: "2026-12-14T15:20:10.000Z",
      });
      expect(row.deliveryId).toMatch(/^shadow-[a-f0-9]{64}$/);
    }
    append({ ...tick, CustomerID: "other" });
    expect(await poll()).toMatchObject({ conflicts: 1, recorded: 0 });
  });
  test("excludes mirrors, unknown writers, invalid identities, missing money and invalid timestamps", async () => {
    await poll();
    const rows = [
      "ALERT",
      "BLOCKED",
      "NON_SPORTS_DROP",
      "unexpected",
      "Internet",
    ].map((TicketWriter) => ({ ...tick, TicketWriter }));
    rows.push(
      { ...tick, CustomerID: "" },
      { ...tick, CustomerID: "UNKNOWN" },
      { ...tick, WagerNumber: "0" },
      { ...tick, InsertDateTime: "?" },
      { ...tick, AmountWagered: -1 },
    );
    append(
      ...rows,
      { ...tick, ToWinAmount: null },
      { ...tick, TicketNumber: "45" },
      tick,
    );
    expect(await poll()).toMatchObject({
      recorded: 1,
      excluded: rows.length + 2,
    });
  });
  test("no fuzzy joins, field substitution, stale settlement or ambiguous ownership", async () => {
    await poll();
    report(
      { ...pending, TicketNumber: "42" },
      { ...pending, TicketNumber: "43", customerID: "other" },
      { ...pending, TicketNumber: "44", WagerStatus: "W" },
      { ...pending, TicketNumber: "45", netResultCents: 1 },
      { ...pending, TicketNumber: "46", AmountWagered: 12345.5 },
      { ...pending, TicketNumber: "47" },
      { ...pending, TicketNumber: "47", customerID: "other" },
      { ...pending, TicketNumber: "48" },
    );
    for (const WagerNumber of ["0042", "43", "44", "45", "46", "47", "48"])
      append({ ...tick, WagerNumber });
    append({ ...tick, WagerNumber: "48", CustomerID: "other" });
    expect(await poll()).toMatchObject({ held: 6, waiting: 1, recorded: 0 });
    report(pending);
    expect(await poll()).toMatchObject({ held: 6, waiting: 0, recorded: 1 });
    expect(list()[0]?.wagerId).toBe("0042");
  });
  test("deleted and settled legs invalidate the ticket even when both status flags remain P", async () => {
    await poll();
    const conflicts = [
      { DeleteDateTime: "2026-12-14 11:05:00" },
      { DeletedBy: "operator" },
      { AmountRefunded: "1" },
      { AmountWon: 10000 },
      { AmountLost: 12345 },
      { AmountRefunded: "0.001" },
      { AmountWon: false },
    ];
    report(
      ...conflicts.flatMap((fields, index) => {
        const row = { ...pending, TicketNumber: String(index + 1) };
        append({ ...tick, WagerNumber: row.TicketNumber });
        return index % 2
          ? [row, { ...row, ...fields }]
          : [{ ...row, ...fields }, row];
      }),
      { ...pending, AmountWon: null, AmountLost: "0", AmountRefunded: 0 },
    );
    append(tick);
    expect(await poll()).toMatchObject({ held: conflicts.length, recorded: 1 });
    expect(list().map((row) => row.wagerId)).toEqual(["0042"]);
  });
  test("rejects mixed, deletion and replay envelopes without consuming the ticker", async () => {
    await poll();
    append(tick);
    for (const extra of [
      { operation: "PendingDelete" },
      { INFO: { LIST: [pending] } },
      { source: "capture:replay:f402-bets.jsonl" },
      { _meta: { producer: "live_positions_cron" } },
      { complete: false },
      { error: "incomplete" },
    ]) {
      writeFileSync(
        input.pendingReport,
        JSON.stringify({ Pending: [pending], ...extra }),
      );
      await expect(poll()).rejects.toThrow("ERR_SHADOW_PENDING_REPORT");
    }
    expect(list()).toHaveLength(0);
    report(pending);
    expect(await poll()).toMatchObject({ recorded: 1 });
  });
  test("late evidence and measured score only, no invented CLV or fabricated score", async () => {
    report();
    await poll();
    append(tick);
    expect(await poll()).toMatchObject({ waiting: 1, recorded: 0 });
    report(pending, { ...pending, WagerNumber: 2 });
    for (const rows of [
      [],
      [book, { ...book, sharp_score: 88 }],
      [{ ...book, sharp_score: 101 }],
      [{ ...book, customer_id: "alpha_2" }],
    ]) {
      writeFileSync(input.book, JSON.stringify(rows));
      expect(await poll()).toMatchObject({ waiting: 1, recorded: 0 });
    }
    writeFileSync(input.book, JSON.stringify([{ ...book, sharp_score: 82 }]));
    expect(await poll()).toMatchObject({ waiting: 0, recorded: 1 });
    expect(list()[0]?.tier).toBe("STEAM");
    expect(list()[0]?.payload).not.toHaveProperty("clvCents");
    report({ ...pending, TicketNumber: "50" });
    append({ ...tick, WagerNumber: "50" });
    writeFileSync(input.book, JSON.stringify([{ ...book, sharp_score: 0 }]));
    expect(await poll()).toMatchObject({ recorded: 0, belowThreshold: 1 });
  });
  test("an invalid reference or a failed cursor write rolls back the whole batch", async () => {
    await poll();
    append(tick);
    writeFileSync(
      input.pendingReport,
      JSON.stringify({ Pending: [pending], dataSource: "local-replay" }),
    );
    await expect(poll()).rejects.toThrow("ERR_SHADOW_PENDING_REPORT");
    report(pending);
    const db = openSportsdeskSqlite(ledger());
    try {
      db.exec(
        "CREATE TRIGGER fail_cursor BEFORE INSERT ON cursor BEGIN SELECT RAISE(ABORT,'write failure'); END;",
      );
      await expect(poll()).rejects.toThrow("write failure");
      expect(list()).toHaveLength(0);
      db.exec("DROP TRIGGER fail_cursor");
    } finally {
      db.close();
    }
    expect(await poll()).toMatchObject({ recorded: 1 });
    expect(await poll()).toMatchObject({ recorded: 0, duplicates: 0 });
    expect(list()).toHaveLength(1);
  });
  test("concurrent pollers commit once and the next poll resumes safely", async () => {
    await poll();
    append(tick);
    const results = await Promise.allSettled([poll(), poll()]);
    let recorded = 0;
    for (const result of results) {
      if (result.status === "fulfilled") recorded += result.value.recorded;
      else expect(result.reason.message).toBe("ERR_SHADOW_CURSOR_CHANGED");
    }
    expect(recorded).toBe(1);
    expect(list()).toHaveLength(1);
    expect(await poll()).toMatchObject({ recorded: 0, duplicates: 0 });
  });
  test("a bounded incremental read resumes at the first incomplete record", async () => {
    await poll();
    const noise = JSON.stringify({
      ...tick,
      TicketWriter: "ALERT",
      ShortDesc: "x".repeat(1024),
    });
    appendFileSync(input.ticker, (noise + "\n").repeat(500));
    append(tick);
    const first = await poll();
    expect(first.recorded).toBe(0);
    const second = await poll();
    expect(first.excluded + second.excluded).toBe(500);
    expect(second).toMatchObject({ recorded: 1, skipped: 0 });
    expect(list()).toHaveLength(1);
  });
  test("partial lines, rotation and ledger path isolation", async () => {
    await poll();
    appendFileSync(input.ticker, "not-json\n" + JSON.stringify(tick));
    expect(await poll()).toMatchObject({ skipped: 1, recorded: 0 });
    appendFileSync(input.ticker, "\n");
    expect(await poll()).toMatchObject({ recorded: 1 });
    renameSync(input.ticker, input.ticker + ".old");
    append(tick, tick);
    expect(await poll()).toMatchObject({
      baseline: true,
      recorded: 0,
      duplicates: 0,
    });
    await expect(
      pollTickerShadow({ ...input, ticker: join(root, "other.jsonl") }),
    ).rejects.toThrow("ERR_SHADOW_WRONG_STREAM");
    chmodSync(input.directory, 0o755);
    expect(list).toThrow("ERR_SHADOW_PRIVATE_DIRECTORY");
  });
});

test("read-only dashboard joins inspector and handoff to the same redacted incident", async () => {
  await poll();
  append(tick);
  await poll();
  expect(() =>
    startDashboardServer({
      hostname: "0.0.0.0",
      port: 0,
      tickerShadowDirectory: input.directory,
    }),
  ).toThrow("ERR_SHADOW_LOOPBACK_REQUIRED");
  const handle = startDashboardServer({
    hostname: "127.0.0.1",
    port: 0,
    tickerShadowDirectory: input.directory,
    apiOnly: true,
    watchFiles: false,
  });
  const request = (path: string, init?: RequestInit) =>
    fetch(new URL(path, handle.url), init);
  try {
    const records = list();
    const id = records[0]!.deliveryId;
    const response = await request("/api/alerts?status=all");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toMatchObject({
      alerts: records,
      total: 1,
      tickerShadow: {
        baseline: false,
        recorded: 1,
        waiting: 0,
        held: 0,
        skipped: 0,
        excluded: 0,
        observedAt: expect.any(String),
      },
    });
    expect(
      await (await request("/api/alerts?status=shadow")).json(),
    ).toMatchObject({ alerts: records, total: 1 });
    expect(
      await (await request("/api/alerts?status=queued")).json(),
    ).toMatchObject({ alerts: [], total: 0 });
    for (const path of ["sweep", id + "/ack", id + "/retry"])
      expect(
        (await request("/api/alerts/" + path, { method: "POST" })).status,
      ).toBe(403);
    expect(
      (
        await request("/api/alerts", {
          headers: { Origin: "https://outside.example" },
        })
      ).status,
    ).toBe(403);
    const wagers = normalizeLiveWagersResponse(
      await (await request("/api/wagers")).json(),
    );
    expect(wagers?.provenance.kind).toBe("capture");
    expect(wagers?.wagers[0]).toMatchObject({
      ticketId: "0042",
      riskUsd: 123.45,
      toWinUsd: 100,
      clvCents: null,
      autoExecute: false,
    });
    expect(alertsForWager(records, wagers!.wagers[0]!)).toEqual(records);
    expect(() => incidentSnapshot(records, id)).toThrow("ERR_INCIDENT_INVALID");
    const base = "/api/incident/" + id + "/";
    const preview = (await (await request(base + "manifest.json")).json()) as {
      revision: string;
      reference: string;
      source: string;
    };
    expect(preview.source).toBe("ticker-shadow");
    expect(preview.reference).toBe(sha256Hex(id).slice(0, 12));
    const archive = await request(
      base + "bundle.tar.zst?revision=" + preview.revision,
    );
    expect(archive.status).toBe(200);
    const files = await new Bun.Archive(
      await Bun.zstdDecompress(await archive.bytes()),
    ).files();
    const manifest = await files.get("manifest.json")!.text();
    expect(manifest).not.toMatch(/ALPHA|PRIVATE|shadow-[a-f0-9]{64}/);
    expect(JSON.parse(manifest)).toMatchObject({
      revision: preview.revision,
      snapshot: {
        ticket: "0042",
        source: "ticker-shadow",
        verification: { tickerUnit: "cents", capUsd: 250 },
        status: "shadow",
        clvCents: null,
        stakeUsd: 123.45,
        toWinUsd: 100,
      },
    });
    expect(sha256Hex(await files.get("card.png")!.bytes())).toBe(
      sha256Hex(await (await request(base + "card.png")).bytes()),
    );
  } finally {
    handle.stop(true);
  }
});
