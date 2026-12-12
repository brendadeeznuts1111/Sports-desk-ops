import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeGradedCapture } from "../lib/graded_archive.ts";
import { retainLedgerReports } from "../lib/ledger_report.ts";
import { sha256Hex } from "../lib/shared_primitives.ts";
import {
  publishEnrichedBets,
  publishGradingStatus,
} from "../scripts/publish_dashboard_feeds.ts";

const encoder = new TextEncoder();
const grade = "grading/status.json";
const enriched = "live-bets/enriched.json";
function createReportsStore() {
  const objects = new Map<string, Uint8Array>();
  const writes: string[] = [];
  const put = (key: string, input: unknown) =>
    objects.set(key, encoder.encode(JSON.stringify(input)));
  const etag = (key: string) =>
    objects.has(key) ? '"' + sha256Hex(objects.get(key)!) + '"' : null;
  const store: Parameters<typeof publishEnrichedBets>[0] = {
    bucket: "sportsdesk-ops-reports",
    headEtag: async (key) => etag(key),
    getObject: async (key) =>
      objects.has(key)
        ? { status: 200, etag: etag(key), body: objects.get(key)! }
        : { status: 404, etag: null, body: null },
    writeWithMetadata: async (key, body, opts) => {
      if (objects.has(key)) expect(opts?.ifMatch).toBe(etag(key)!);
      else expect(opts?.ifNoneMatch).toBe("*");
      expect(opts?.retry).toBe(0);
      expect(opts?.cacheControl).toBe("no-store");
      const bytes = typeof body === "string" ? encoder.encode(body) : body;
      expect(opts?.metadata?.sha256).toBe(sha256Hex(bytes));
      writes.push(key);
      objects.set(key, bytes);
      return bytes.byteLength;
    },
  };
  const observedAt = new Date(Date.now() - 3000).toISOString();
  put("agent-index/latest.json", {
    schemaVersion: 1,
    observedAt,
    agentCount: 1,
    agents: { ROOT: { i: "ROOT", l: 1, t: "A", s: 1 } },
  });
  put("agent-tree/latest.json", {
    schemaVersion: 1,
    observedAt,
    agentCount: 1,
    roots: ["ROOT"],
    collisions: 0,
    nodes: { ROOT: { p: null, l: 1, t: "A" } },
  });
  const capture = (age: number) =>
    put("live-bets/latest.json", {
      schemaVersion: 1,
      operation: "/cloud/api/Report/Pending",
      dataSource: "capture:Report/Pending",
      pendingCount: 0,
      capturedAt: new Date(Date.now() - age).toISOString(),
      _meta: { live: true, complete: true, totalCount: 0, returnedCount: 0 },
      games: [],
    });
  capture(5000);
  return { objects, store, capture, writes };
}

test("only writes new inputs and preserves source time on repeat checks", async () => {
  const { store, capture, writes } = createReportsStore();
  await publishEnrichedBets(store, false);
  expect(writes).toEqual([]);
  const first = await publishEnrichedBets(store, true);
  expect(first.status).toBe("verified");
  expect((await publishEnrichedBets(store, true)).status).toBe("unchanged");
  capture(9000);
  await expect(publishEnrichedBets(store, true)).rejects.toThrow("REGRESSION");
  capture(50);
  await publishEnrichedBets(store, true);
  expect(writes).toEqual([enriched, enriched]);
});

test("blocks source changes, stale inputs, wrong bucket and corrupt readback", async () => {
  const { store, writes, capture } = createReportsStore();
  await expect(
    publishEnrichedBets({ ...store, bucket: "elsewhere" }, true),
  ).rejects.toThrow("BUCKET");
  await expect(
    publishEnrichedBets({ ...store, headEtag: async () => "changed" }, true),
  ).rejects.toThrow("SOURCE_CHANGED");
  capture(600000);
  await expect(publishEnrichedBets(store, true)).rejects.toThrow("TIMESTAMP");
  expect(writes).toEqual([]);
  capture(5000);
  await expect(
    publishEnrichedBets({ ...store, writeWithMetadata: async () => 1 }, true),
  ).rejects.toThrow("READBACK");
});

test("requires an acknowledged verified checkpoint and publishes only its grading summary", async () => {
  const root = await mkdtemp(join(tmpdir(), "desk-grading-"));
  try {
    const { objects, store, writes } = createReportsStore();
    const rows = encoder.encode('[{"CustomerID":"private-row"}]');
    const capturedAt = new Date().toISOString();
    const pair = {
      today: describeGradedCapture(rows, "graded-today.json"),
      scheduled: describeGradedCapture(rows, "graded-scheduled.json"),
      capturedAt,
    };
    const receipt = {
      schemaVersion: 1,
      source: "getGrading",
      scope: "agent",
      capturedAt,
      accountCount: 1,
      rowCount: 1,
      ticketCount: 1,
      latestGradeTime: null,
      latestAcceptedDate: null,
    } as const;
    const batchId = crypto.randomUUID();
    await retainLedgerReports(root, pair);
    await expect(publishGradingStatus(store, root, true)).rejects.toThrow();
    await expect(
      retainLedgerReports(root, pair, {
        batchId,
        receipt: { ...receipt, capturedAt: "bad" },
      }),
    ).rejects.toThrow("CHECKPOINT");
    await retainLedgerReports(root, pair, { batchId, receipt });
    await publishGradingStatus(store, root, false);
    expect(writes).toEqual([]);
    await publishGradingStatus(store, root, true);
    const body = new TextDecoder().decode(objects.get(grade)!);
    expect(body).not.toContain("private-row");
    expect(JSON.parse(body)).toMatchObject({
      ...receipt,
      batchId,
      kind: "grading-status",
    });
    await publishGradingStatus(store, root, true);
    expect(writes).toEqual([grade]);
    await writeFile(
      join(root, "Scratch/ledger-reports/graded/graded-today.json"),
      "[]",
    );
    objects.delete(grade);
    await expect(publishGradingStatus(store, root, true)).rejects.toThrow(
      "CACHE",
    );
    expect(writes).toEqual([grade]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
