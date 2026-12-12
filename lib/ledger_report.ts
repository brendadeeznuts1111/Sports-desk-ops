/** Agent reports use their own ticket namespace. Never join to ticker IDs. */
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  f402ServerDateYmd,
  parseF402ServerTimestampMs,
} from "./f402_eastern_time.ts";
import { PROBE_HOST } from "./f402_hierarchy_config.ts";
import { createF402ReplayTransport } from "./f402_replay_transport.ts";
import {
  describeGradedCapture,
  readGradedPair,
  type GradedPair,
} from "./graded_archive.ts";
import { normalizeGradingReport } from "./ledger_grading.ts";
import { readReportAgentId } from "./f402_report_agent.ts";
import { isRecord } from "./shared_primitives.ts";

const reportFields = [
  "TicketNumber",
  "WagerNumber",
  "PlayNumber",
  "ItemNumber",
  "CustomerID",
  "WagerType",
  "FreePlayFlag",
  "WagerStatus",
  "AcceptedDateTime",
  "Description",
  "LegDescription",
  "ChosenTeamID",
  "LegWagerType",
  "Outcome",
  "PeriodDescription",
  "Amount",
  "AmountWagered",
  "ToWinAmount",
  "PlacedOn",
  "GradeDateTime",
] as const;

function extractReportRows(result: unknown) {
  if (
    !isRecord(result) ||
    !isRecord(result.LIST) ||
    !Array.isArray(result.LIST.INFO)
  )
    throw new Error("ERR_LEDGER_GRADING_ENVELOPE");
  return result.LIST.INFO.map((row: unknown) => {
    if (!isRecord(row)) throw new Error("ERR_LEDGER_GRADING_ROW");
    // Do not forward the login, session metadata or arbitrary nested fields.
    const fields: Record<string, unknown> = {};
    for (const field of reportFields) {
      const value = row[field];
      if (value === undefined) continue;
      if (
        value !== null &&
        typeof value !== "number" &&
        typeof value !== "string"
      )
        throw new Error("ERR_LEDGER_GRADING_FIELD");
      fields[field] = value;
    }
    return fields;
  });
}

export async function captureLedgerReports(
  agent: string,
  now: number,
  fetchReport: (body: string) => Promise<Response>,
) {
  const day = f402ServerDateYmd(now);
  if (!day || !agent.trim())
    throw new Error("ERR_LEDGER_GRADING_CONFIGURATION");
  const start = day + "T00:00:00.000Z";
  const end = new Date(now).toISOString();
  async function requestWindow(from: string) {
    const response = await fetchReport(
      JSON.stringify({
        customerID: "",
        agent,
        start: from,
        end,
        graded: 1,
        type: "",
        agentOwner: agent,
        agentID: agent,
        RRO: 1,
      }),
    );
    if (!response.ok)
      throw new Error("ERR_LEDGER_GRADING_HTTP_" + response.status);
    const result: unknown = await response.json();
    return new TextEncoder().encode(JSON.stringify(extractReportRows(result)));
  }
  // Query the overlapping window first to catch earlier placements settled today.
  const prior = new Date(Date.parse(start) - 86_400_000).toISOString();
  const scheduled = describeGradedCapture(
    await requestWindow(prior),
    "graded-scheduled.json",
  );
  const today = describeGradedCapture(
    await requestWindow(start),
    "graded-today.json",
  );
  const report = normalizeGradingReport(today.rows.concat(scheduled.rows));
  if (report.latestGradeTime !== null) {
    const grade = parseF402ServerTimestampMs(report.latestGradeTime);
    if (
      !Number.isFinite(grade) ||
      grade > now + 300_000 ||
      grade < now - 48 * 3600_000
    )
      throw new Error("ERR_LEDGER_GRADING_WINDOW");
  }
  const capturedAt = new Date().toISOString();
  return { captures: { today, scheduled, capturedAt }, report };
}

export async function refreshLedgerReports() {
  const agent =
    Bun.env.F402_AGENT_ID?.trim() ||
    (await readReportAgentId().catch(() => {
      throw new Error("ERR_LEDGER_GRADING_KEYCHAIN");
    }));
  if (!agent) throw new Error("ERR_LEDGER_GRADING_AGENT");
  // The existing session agent owns renewals. Never open an interactive login in launchd.
  const transport = await createF402ReplayTransport({ remintOn401: false });
  try {
    return await captureLedgerReports(agent, Date.now(), (body) =>
      transport.fetch(PROBE_HOST + "/cloud/api/Report/getGrading", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      }),
    );
  } finally {
    await transport.close();
  }
}

export function buildGradingReceipt(
  capture: Awaited<ReturnType<typeof captureLedgerReports>>,
  ticketCount: number,
) {
  const { report, captures } = capture;
  return {
    schemaVersion: 1,
    source: "getGrading",
    scope: "agent",
    capturedAt: captures.capturedAt,
    accountCount: report.accountCount,
    rowCount: report.rows.length,
    ticketCount,
    latestAcceptedDate: report.latestAcceptedDate,
    latestGradeTime: report.latestGradeTime,
  } as const;
}
export type GradingReceipt = ReturnType<typeof buildGradingReceipt>;

export function verifyGradingReceipt(
  expected: GradingReceipt,
  batchId: string,
  value: unknown,
) {
  if (
    !isRecord(value) ||
    value.batchId !== batchId ||
    Object.entries(expected).some(([key, field]) => value[key] !== field)
  )
    throw new Error("ERR_LEDGER_GRADING_ACK");
}

/** Write only after the archive AND final ledger acknowledgement. The hash
 * marker is committed last. Partial copies cannot qualify for fallback. */
export async function retainLedgerReports(
  root: string,
  pair: GradedPair,
  acknowledgement?: {
    batchId: ReturnType<typeof crypto.randomUUID>;
    receipt: GradingReceipt;
  },
) {
  if (acknowledgement && acknowledgement.receipt.capturedAt !== pair.capturedAt)
    throw new Error("ERR_LEDGER_GRADING_CHECKPOINT");
  const dir = resolve(root, "Scratch/ledger-reports/graded");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  async function replaceCapture(name: string, bytes: Uint8Array | string) {
    const dest = resolve(dir, name);
    const temp = dest + "." + crypto.randomUUID() + ".tmp";
    try {
      await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
      await rename(temp, dest);
    } finally {
      await rm(temp, { force: true });
    }
  }
  for (const file of [pair.today, pair.scheduled])
    await replaceCapture(file.descriptor.name, file.bytes);
  await replaceCapture(
    "verified.json",
    JSON.stringify({
      today: pair.today.descriptor.sha256,
      scheduled: pair.scheduled.descriptor.sha256,
      eventLabelsPublished: true,
      ...(acknowledgement
        ? {
            gradingReceipt: {
              ...acknowledgement.receipt,
              batchId: acknowledgement.batchId,
            },
          }
        : {}),
    }),
  );
}

export async function readVerifiedReports(root: string) {
  const directory = "Scratch/ledger-reports/graded";
  const marker: unknown = await Bun.file(
    resolve(root, directory, "verified.json"),
  ).json();
  const pair = await readGradedPair(root, directory);
  if (
    !isRecord(marker) ||
    marker.today !== pair.today.descriptor.sha256 ||
    marker.scheduled !== pair.scheduled.descriptor.sha256
  )
    throw new Error("ERR_LEDGER_GRADING_CACHE");
  return {
    ...pair,
    eventLabelsPublished: marker.eventLabelsPublished === true,
  };
}
