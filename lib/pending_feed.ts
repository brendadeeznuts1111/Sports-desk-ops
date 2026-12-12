/** Fresh pending acquisition and existing sanitized Bridge 3b projection only. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSanitizedPendingArtifact,
  buildF402PendingRollup,
  F402_PENDING_MAX_BYTES,
} from "./f402_pending_rollup.ts";

const deskDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// Busy slates exceed 32 MiB before projection. Bound decoded input separately
// from the 64 KiB sanitized publication and the row count limit.
const MAX_PENDING_INPUT_BYTES = 64 * 1024 * 1024;
async function readPendingReport(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return PendingFeed.reject();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  const parts: string[] = [];
  try {
    if (
      Number(response.headers.get("content-length")) > MAX_PENDING_INPUT_BYTES
    )
      return PendingFeed.reject();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PENDING_INPUT_BYTES) return PendingFeed.reject();
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return JSON.parse(parts.join(""));
  } finally {
    await reader.cancel().catch(() => {
      // ignore: preserve the validation failure when the upstream stream already failed.
    });
    reader.releaseLock();
  }
}

class PendingFeed {
  static reject(): never {
    throw new Error("ERR_PENDING_FEED_INVALID");
  }

  static readNumber(value: unknown, integer = false): number {
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      Math.abs(value) > Number.MAX_SAFE_INTEGER ||
      (integer && !Number.isSafeInteger(value))
    )
      return PendingFeed.reject();
    return value;
  }

  static projectRow(input: unknown): Record<string, unknown> {
    if (input === null || typeof input !== "object" || Array.isArray(input))
      return PendingFeed.reject();
    const row = input as Record<string, unknown>;
    if (
      typeof row.Login !== "string" ||
      row.Login.trim() === "" ||
      (row.WagerStatus !== "P" && row.WagerStatus !== "O")
    )
      return PendingFeed.reject();
    const ticket = PendingFeed.readNumber(row.TicketNumber, true);
    const wager = PendingFeed.readNumber(row.WagerNumber, true);
    const stake = PendingFeed.readNumber(row.AmountWagered);
    const payout = PendingFeed.readNumber(row.ToWinAmount);
    if (ticket <= 0 || wager < 0 || stake < 0 || payout < 0)
      return PendingFeed.reject();
    if (
      typeof row.AcceptedDateTime !== "string" ||
      !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(
        row.AcceptedDateTime,
      )
    )
      return PendingFeed.reject();
    const projected: Record<string, unknown> = {
      Login: row.Login.trim(),
      TicketNumber: ticket,
      WagerNumber: wager,
      AmountWagered: stake,
      ToWinAmount: payout,
      AcceptedDateTime: row.AcceptedDateTime,
    };
    for (const field of [
      "ChosenTeamID",
      "Team1ID",
      "Team2ID",
      "Description",
      "SportType",
      "PeriodDescription",
    ]) {
      const value = row[field];
      if (value !== undefined && value !== null) {
        if (typeof value !== "string") return PendingFeed.reject();
        projected[field] = value;
      }
    }
    for (const field of [
      "totalPicks",
      "Team1RotNum",
      "Team2RotNum",
      "AdjSpread",
      "OrigSpread",
      "TeaserPoints",
    ]) {
      const value = row[field];
      if (value !== undefined && value !== null)
        projected[field] = PendingFeed.readNumber(value);
    }
    return projected;
  }
}

/** The callback must POST to /cloud/api/Manager/getPending using replay transport. */
export async function capturePendingFeed(
  agent: string,
  owner: string,
  fetchReport: (body: string) => Promise<Response>,
  now = Date.now(),
  observeValidatedRows?: (rows: readonly unknown[]) => void,
): Promise<{
  body: string;
  observedAt: string;
  rowCount: number;
  ticketCount: number;
}> {
  let directory: string | undefined;
  try {
    if (!agent.trim() || !owner.trim() || !Number.isFinite(now))
      return PendingFeed.reject();
    const observedAt = new Date(now).toISOString();
    const response = await fetchReport(
      JSON.stringify({
        agentID: agent.trim().toUpperCase(),
        agentOwner: owner.trim().toUpperCase(),
        path: "/qubic/api/Manager/getPending",
        RRO: 1,
        date: deskDate.format(now - 6 * 86_400_000),
        wagerType: "",
        sort: "1",
        typeSort: "2",
        week: 0,
        customerID: "0",
      }),
    );
    if (response.status !== 200 || response.redirected)
      return PendingFeed.reject();
    const age = response.headers.get("age");
    if (age !== null && (!/^\d+$/.test(age) || Number(age) > 60))
      return PendingFeed.reject();
    if ((response.headers.get("content-type") ?? "").includes("text/html"))
      return PendingFeed.reject();
    const payload = await readPendingReport(response);
    const rawRows: unknown = Array.isArray(payload)
      ? payload
      : payload !== null && typeof payload === "object"
        ? (payload as Record<string, unknown>).LIST
        : null;
    if (!Array.isArray(rawRows) || rawRows.length > 100_000)
      return PendingFeed.reject();
    const rows = rawRows.map(PendingFeed.projectRow);
    directory = await mkdtemp(join(tmpdir(), "pending-feed-"));
    const capture = join(directory, "pending.json");
    await writeFile(capture, JSON.stringify(rows), { mode: 0o600, flag: "wx" });
    const rollup = await buildF402PendingRollup(capture, {
      sourceKind: "capture",
      source: "Manager/getPending",
      live: true,
      generatedAt: observedAt,
      deskDate: deskDate.format(now),
    });
    assertSanitizedPendingArtifact(rollup);
    const body = JSON.stringify({
      _meta: {
        version: now,
        asOf: observedAt,
        slaSeconds: 3600,
        live: true,
        complete: true,
        totalCount: rollup.ticketCount,
        returnedCount: rollup.ticketCount,
        producer: "f402_pending_bridge3b",
        source: rollup.provenance.source,
      },
      ...rollup,
    });
    if (new TextEncoder().encode(body).byteLength > F402_PENDING_MAX_BYTES)
      return PendingFeed.reject();
    // Private, in-process report indexing only. Never serialize source rows into the receipt.
    observeValidatedRows?.(rawRows);
    return {
      body,
      observedAt,
      rowCount: rollup.rowCount,
      ticketCount: rollup.ticketCount,
    };
  } catch {
    throw new Error("ERR_PENDING_FEED_INVALID");
  } finally {
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true }).catch(() => {
        throw new Error("ERR_PENDING_FEED_CLEANUP");
      });
    }
  }
}
