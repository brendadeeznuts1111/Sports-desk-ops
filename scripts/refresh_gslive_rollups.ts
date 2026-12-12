#!/usr/bin/env bun
/** One private, live-only recovery. No automatic login, messaging or historical fallback. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGsliveTimestampMs } from "../lib/gslive_bet_event_log.ts";
import {
  assertSanitizedGsliveTallyArtifact,
  buildGsliveTallyRollup,
  DodGateFailureError,
} from "../lib/gslive_tally_rollup.ts";
import {
  GSLIVE_TALLY_POINTER_KEY,
  GSLIVE_TALLY_PREFIX,
} from "../lib/gslive_tally_sink.ts";
import type { R2S3Client } from "../lib/r2_s3_client.ts";
import { isRecord, sha256Hex } from "../lib/shared_primitives.ts";
import { WAGERS_R2_SUMMARY_KEY } from "../lib/wagers_live_sink.ts";
import {
  buildBetReportPayload,
  fetchBetReportRowsFromPayload,
  GSLIVE_NUMERIC_STATE_MAP,
  GSLIVE_STATES,
  requireManagerSession,
} from "./fetch-bet-tally.ts";
import { isOpenState } from "./gslive_tally_bridge3c.ts";
import {
  buildLiveWagerReport,
  sortLiveWagersByState,
  toLiveWagers,
} from "./gslive_wagers_by_state.ts";
import { openReportsBucket } from "./publish_report_feeds.ts";
import { buildSanitizedSummaryArtifact } from "./publish_wagers_snapshot.ts";

type Reports = Pick<R2S3Client, "bucket" | "getObject" | "writeWithMetadata">;
type Query = (
  body: ReturnType<typeof buildBetReportPayload>,
) => Promise<readonly unknown[]>;
const day = 86400;
const permittedStates = new Set<string>([
  ...Object.keys(GSLIVE_NUMERIC_STATE_MAP),
  ...GSLIVE_STATES,
  "open",
]);
function rejectRollup(reason: string): never {
  throw new Error("ERR_GSLIVE_ROLLUP_" + reason);
}
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value, null, 2) + "\n");

// Preserve string spelling for the tally's width and leading-zero checks.
function normalizeReportInteger(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? String(value)
    : value;
}

async function readPredecessor(
  store: Reports,
  key: string,
  allowAbsent = false,
) {
  const response = await store.getObject(key);
  if (allowAbsent && response.status === 404) return null;
  if (
    response.status !== 200 ||
    !response.etag ||
    response.etag.startsWith("W/")
  )
    rejectRollup("PREDECESSOR");
  const data: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(response.body),
  );
  if (
    !isRecord(data) ||
    typeof data.generatedAt !== "string" ||
    !(Date.parse(data.generatedAt) < Date.now())
  )
    rejectRollup("PREDECESSOR");
  return { etag: response.etag, data };
}

export async function refreshGsliveRollups(
  store: Reports,
  query: Query,
  publish: boolean,
) {
  if (store.bucket !== "sportsdesk-ops-reports") rejectRollup("BUCKET");
  const pointerKey = GSLIVE_TALLY_POINTER_KEY;
  const summaryKey = WAGERS_R2_SUMMARY_KEY;
  const priorPointer = await readPredecessor(store, pointerKey);
  const priorSummary = await readPredecessor(store, summaryKey);
  if (
    !priorPointer ||
    priorPointer.data.schemaVersion !== 1 ||
    typeof priorPointer.data.key !== "string" ||
    !/^gslive-tally\/\d{4}-\d{2}-\d{2}\/rollup\.json$/.test(
      priorPointer.data.key,
    ) ||
    !priorSummary ||
    priorSummary.data.kind !== "gslive-wagers" ||
    priorSummary.data.schemaVersion !== 2
  )
    rejectRollup("SCHEMA");

  const to = Math.floor(Date.now() / 1000);
  async function capture(days: number) {
    // Caller-supplied payloads cannot shrink the requested window on timeout.
    const payload = buildBetReportPayload({
      fromEpochSec: to - days * day,
      toEpochSec: to,
      dateFilterBy: "logTime",
    });
    const rows = await query(payload);
    if (
      !rows.length ||
      !rows.every(
        (row) =>
          isRecord(row) &&
          (typeof row.state === "number" || typeof row.state === "string") &&
          permittedStates.has(String(row.state).trim().toLowerCase()),
      )
    )
      rejectRollup("CAPTURE");
    return rows as readonly Record<string, unknown>[];
  }
  const recent = await capture(1);
  const open: Record<string, unknown>[] = recent
    .filter((row) => isOpenState(row.state))
    .map((row) => ({
      ...row,
      state: "0",
      betGroupId: normalizeReportInteger(row.betGroupId),
      ticketNumber: normalizeReportInteger(row.ticketNumber),
      type: normalizeReportInteger(row.type),
    }));
  if (
    !recent.some((row) => {
      const stamp = parseGsliveTimestampMs(row.logTime);
      return stamp != null && stamp >= (to - day) * 1000 && stamp <= Date.now();
    })
  )
    rejectRollup("OPEN_WINDOW");
  const inDay = (row: Record<string, unknown>) => {
    const stamp = parseGsliveTimestampMs(row.logTime);
    return (
      stamp !== null && stamp >= (to - day) * 1000 && stamp <= (to + 1) * 1000
    );
  };
  if (open.some((row) => !inDay(row))) rejectRollup("OPEN_WINDOW");
  const rows = await capture(7);
  // Open wagers have no grade time. Confirm a quiet placement window independently
  // against the wider report. An empty, stale or contradictory response is not zero.
  if (!open.length) {
    const current = (row: Record<string, unknown>) =>
      inDay(row) &&
      (parseGsliveTimestampMs(row.logTime) ?? 0) >= (to - 3600) * 1000;
    if (
      !recent.some(current) ||
      !rows.some(current) ||
      rows.some((row) => isOpenState(row.state) && inDay(row))
    )
      rejectRollup("UNCONFIRMED_ZERO");
  }
  const capturedAt = new Date().toISOString();
  const report = buildLiveWagerReport(
    sortLiveWagersByState(toLiveWagers(rows)),
    {
      capturedAt,
      fromEpochSec: to - 7 * day,
      toEpochSec: to,
      dateFilterBy: "logTime",
    },
  );
  const end = Date.parse(report.window.observedEnd ?? "");
  if (!(
    end >= (to - day) * 1000 &&
    end <= Date.now() &&
    end >= Date.parse(String(priorSummary.data.capturedAt))
  ))
    rejectRollup("STATE_WINDOW");

  const dir = await mkdtemp(join(tmpdir(), "sportsdesk-rollups-"));
  try {
    const summaryFile = join(dir, "states.json");
    const tallyFile = join(dir, "open.json");
    await writeFile(summaryFile, JSON.stringify(report), {
      flag: "wx",
      mode: 0o600,
    });
    await writeFile(
      tallyFile,
      JSON.stringify({ r: { bets: open }, from: to - day, to }),
      { flag: "wx", mode: 0o600 },
    );
    const summary = buildSanitizedSummaryArtifact(summaryFile, Date.now());
    const tally = await buildGsliveTallyRollup(tallyFile, {
      generatedAt: capturedAt,
    });
    assertSanitizedGsliveTallyArtifact(tally);
    if (
      tally.rowCount !== open.length ||
      tally.malformedRowCount !== 0 ||
      tally.window.toEpochSec !== to ||
      tally.window.fromEpochSec !== to - day ||
      !/^\d{4}-\d{2}-\d{2}$/.test(tally.deskDate)
    )
      rejectRollup("TALLY");
    const dailyKey = GSLIVE_TALLY_PREFIX + tally.deskDate + "/rollup.json";
    const priorDaily = await readPredecessor(store, dailyKey, true);
    if (
      priorDaily &&
      (priorDaily.data.kind !== tally.kind ||
        priorPointer.data.key !== dailyKey ||
        priorDaily.data.sourceSha256 !== priorPointer.data.sha256)
    )
      rejectRollup("DAILY_CONFLICT");
    const pointer = {
      schemaVersion: 1,
      deskDate: tally.deskDate,
      key: dailyKey,
      sha256: tally.sourceSha256,
      generatedAt: capturedAt,
    };
    const writeId = crypto.randomUUID();
    async function promote(
      key: string,
      body: Uint8Array,
      previous: Awaited<ReturnType<typeof readPredecessor>>,
      source: string,
      deskDate: string,
      sourceHash: string,
      generatedAt: string,
      version: number,
    ) {
      const sha256 = sha256Hex(body);
      if (publish) {
        if (Date.now() - to * 1000 > 300000) rejectRollup("TIMEOUT");
        await store.writeWithMetadata(key, body, {
          type: "application/json",
          cacheControl: "no-store",
          retry: 0,
          ...(previous ? { ifMatch: previous.etag } : { ifNoneMatch: "*" }),
          metadata: {
            "write-id": writeId,
            pii: "none",
            "schema-version": String(version),
            "desk-date": deskDate,
            "generated-at": generatedAt,
            source,
            sha256: sourceHash,
            "body-sha256": sha256,
          },
        });
        const check = await store.getObject(key);
        if (
          check.status !== 200 ||
          check.body.byteLength !== body.byteLength ||
          sha256Hex(check.body) !== sha256
        )
          rejectRollup("READBACK");
      }
      return { key, sha256, bytes: body.byteLength, verified: publish };
    }
    const daily = await promote(
      dailyKey,
      encode(tally),
      priorDaily,
      tally.kind,
      tally.deskDate,
      tally.sourceSha256,
      capturedAt,
      1,
    );
    const latest = await promote(
      pointerKey,
      encode(pointer),
      priorPointer,
      "gslive-tally-pointer",
      tally.deskDate,
      tally.sourceSha256,
      capturedAt,
      1,
    );
    const states = await promote(
      summaryKey,
      summary.bodyBytes,
      priorSummary,
      "gslive-wagers-live-ajax.php",
      summary.deskDate,
      summary.artifactSha,
      summary.generatedAt,
      2,
    );
    return {
      writeId,
      capturedAt,
      openRows: open.length,
      stateRows: rows.length,
      observedEnd: report.window.observedEnd,
      objects: [daily, latest, states],
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const [mode, ...extra] = Bun.argv.slice(2);
    if (extra.length || (mode !== "--dry-run" && mode !== "--publish"))
      rejectRollup("ARGUMENTS");
    const session = await requireManagerSession();
    const result = await refreshGsliveRollups(
      await openReportsBucket(),
      (payload) =>
        fetchBetReportRowsFromPayload({
          payload,
          cookieHeader: session.cookieHeader,
          sessionGate: session.sessionGate,
          timeoutMs: 60000,
          fetchImpl: (url, init) =>
            fetch(url, { ...init, redirect: "manual", proxy: false }),
        }),
      mode === "--publish",
    );
    console.log(JSON.stringify({ mode, ...result }));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const code =
      error instanceof DodGateFailureError
        ? "ERR_GSLIVE_ROLLUP_GATE_" + error.gate.gate
        : /^ERR_GSLIVE_ROLLUP_[A-Z_]+$/.test(message)
          ? message
          : /HTTP (401|403)|No manager session/i.test(message)
            ? "ERR_GSLIVE_SESSION"
            : "ERR_GSLIVE_ROLLUP_REQUEST";
    console.error(JSON.stringify({ code }));
    process.exitCode = 1;
  }
}
