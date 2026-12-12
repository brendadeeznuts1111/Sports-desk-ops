import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledgerCustomerId } from "../lib/ledger_ids.ts";
import { readReportAgentId } from "../lib/f402_report_agent.ts";
import {
  CANONICAL_SECRETS_SERVICE,
  LEGACY_SECRETS_SERVICE,
} from "../lib/secrets.ts";
import {
  buildGradingReceipt,
  captureLedgerReports,
  retainLedgerReports,
  readVerifiedReports,
} from "../lib/ledger_report.ts";
import {
  buildGradedWagers,
  changedGradedTickets,
  indexRosterAgents,
  publishGradedTickets,
} from "../scripts/publish_book_ledger.ts";

test("background report agents tolerate a delayed canonical lookup before legacy fallback", async () => {
  const calls: string[] = [];
  const id = await readReportAgentId({
    async get({ service }) {
      calls.push(service);
      if (service === CANONICAL_SECRETS_SERVICE) {
        await Bun.sleep(550);
        return null;
      }
      return " 00123 ";
    },
  });
  expect(id).toBe("00123");
  expect(calls).toEqual([CANONICAL_SECRETS_SERVICE, LEGACY_SECRETS_SERVICE]);
});

test("a failed agent lookup never falls through to another scope", async () => {
  let calls = 0;
  await expect(
    readReportAgentId({
      async get() {
        calls++;
        throw new Error("locked");
      },
    }),
  ).rejects.toThrow("locked");
  expect(calls).toBe(1);
  expect(
    await readReportAgentId({
      async get() {
        return null;
      },
    }),
  ).toBeNull();
});

test("agent attribution preserves leading zeroes and the last matching roster entry", () => {
  const agents = indexRosterAgents([
    { customerId: ledgerCustomerId("z"), agentId: null },
    { customerId: ledgerCustomerId("01a"), agentId: "original" },
    { customerId: ledgerCustomerId("01A"), agentId: "current" },
  ]);
  expect(agents.get("01A")).toBe("current");
  expect(agents.get("1A")).toBeUndefined();
  expect(agents.get("Z")).toBeNull();
  expect(agents.get("00")).toBeUndefined();
  expect(indexRosterAgents([]).get("Z")).toBeUndefined();
});

const row = {
  TicketNumber: "42",
  WagerNumber: "1",
  CustomerID: "A",
  WagerStatus: "W",
  Amount: "750.0",
  AmountWagered: "1000",
  AcceptedDateTime: "2026-12-10 13:00:00.000",
  GradeDateTime: "2026-12-11 13:00:00.000",
  FreePlayFlag: "N",
  WagerType: "S",
  Description: "Basketball / Example",
  Login: "private",
  Password: "private",
};
const now = Date.parse("2026-12-11T19:01:00.000Z");
const batchId = "55555555-0000-4000-8000-000000000000";
function fixture() {
  return captureLedgerReports("agent", now, async (body) => {
    const request = JSON.parse(body);
    expect(request).toMatchObject({
      agentID: "agent",
      customerID: "",
      graded: 1,
      end: new Date(now).toISOString(),
    });
    const prior = request.start === "2026-12-10T00:00:00.000Z";
    const sibling = {
      ...row,
      WagerNumber: "2",
      WagerStatus: "L",
      Amount: "-1000",
    };
    return Response.json({
      LIST: {
        INFO: prior ? [row, { ...row, PlayNumber: "2" }, sibling] : [row],
      },
    });
  });
}
test("agent windows overlap without repeated money or login fields", async () => {
  const capture = await fixture();
  expect(capture.captures.scheduled.descriptor.rowCount).toBe(3);
  expect(capture.captures.today.descriptor.rowCount).toBe(1);
  expect(
    new TextDecoder().decode(capture.captures.scheduled.bytes),
  ).not.toContain("private");
  const rows = buildGradedWagers(capture.report.rows, new Map());
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    status: "MIXED",
    stakeUsd: 20,
    netUsd: -2.5,
  });
  expect(changedGradedTickets(rows, rows)).toEqual([]);
  expect(changedGradedTickets(rows, [])).toEqual(rows);
  const labeled = [{ ...rows[0]!, eventLabel: "Away vs Home" }];
  expect(changedGradedTickets(labeled, labeled, false)).toEqual(labeled);
  expect(changedGradedTickets(labeled, labeled, true)).toEqual([]);
  const unlabeled = [{ ...rows[0]!, eventLabel: null }];
  expect(changedGradedTickets(unlabeled, unlabeled, false)).toEqual([]);
  expect(changedGradedTickets(rows, [{ ...rows[0]!, netUsd: 2.5 }])).toEqual(
    rows,
  );
  expect(buildGradingReceipt(capture, rows.length)).toMatchObject({
    accountCount: 1,
    rowCount: 2,
    ticketCount: 1,
    latestGradeTime: row.GradeDateTime,
    latestAcceptedDate: "2026-12-10",
  });
});
test("rejects stale, failed or malformed upstream reports", async () => {
  for (const body of [
    { LIST: { INFO: null } },
    { LIST: { INFO: [{ ...row, GradeDateTime: "2026-10-01 00:00:00" }] } },
  ]) {
    await expect(
      captureLedgerReports("agent", now, async () => Response.json(body)),
    ).rejects.toThrow("ERR_LEDGER_GRADING");
  }
  await expect(
    captureLedgerReports(
      "agent",
      now,
      async () => new Response(null, { status: 401 }),
    ),
  ).rejects.toThrow("HTTP_401");
});
test("only verified capture pairs can be reused after an upstream failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "ledger-graded-"));
  try {
    const { captures } = await fixture();
    await retainLedgerReports(root, captures);
    expect((await readVerifiedReports(root)).eventLabelsPublished).toBe(true);
    await writeFile(
      join(root, "Scratch/ledger-reports/graded/verified.json"),
      JSON.stringify({
        today: captures.today.descriptor.sha256,
        scheduled: captures.scheduled.descriptor.sha256,
      }),
    );
    expect((await readVerifiedReports(root)).eventLabelsPublished).toBe(false);
    expect((await readVerifiedReports(root)).today.descriptor).toEqual(
      captures.today.descriptor,
    );
    await writeFile(
      join(root, "Scratch/ledger-reports/graded/graded-today.json"),
      "[]",
    );
    await expect(readVerifiedReports(root)).rejects.toThrow(
      "ERR_LEDGER_GRADING_CACHE",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("only final successful ledger batch can acknowledge a grading receipt", async () => {
  const c = await fixture();
  const [item] = buildGradedWagers(c.report.rows, new Map());
  const rows = Array.from({ length: 2001 }, (_, idx) => ({
    ...item!,
    ticketNumber: String(idx),
  }));
  const receipt = { ...buildGradingReceipt(c, 2001), rowCount: 2001 };
  let calls = 0;
  expect(
    await publishGradedTickets(batchId, rows, receipt, async (body) => {
      calls++;
      expect(body.gradingReceipt).toEqual(calls === 1 ? undefined : receipt);
      return { gradingReceipt: { ...receipt, batchId } };
    }),
  ).toBe(2);
  await expect(
    publishGradedTickets(batchId, [], receipt, async () => ({ ok: true })),
  ).rejects.toThrow("ERR_LEDGER_GRADING_ACK");
  await expect(
    publishGradedTickets(batchId, [], receipt, async () => ({
      gradingReceipt: { ...receipt, batchId: "older" },
    })),
  ).rejects.toThrow("ERR_LEDGER_GRADING_ACK");
});
test("empty successful check explicitly acknowledges zero, with no fabricated outcomes", async () => {
  const c = await captureLedgerReports("agent", now, async () =>
    Response.json({ LIST: { INFO: [] } }),
  );
  const receipt = buildGradingReceipt(c, 0);
  expect(receipt).toMatchObject({
    rowCount: 0,
    ticketCount: 0,
    latestAcceptedDate: null,
    latestGradeTime: null,
  });
  expect(
    await publishGradedTickets(batchId, [], receipt, async (body) => {
      expect(body.gradedWagers).toEqual([]);
      return { gradingReceipt: { ...receipt, batchId } };
    }),
  ).toBe(1);
});
