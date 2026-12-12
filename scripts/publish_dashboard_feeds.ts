#!/usr/bin/env bun
/** Publish private dashboard views from acknowledged grades and captured positions only. */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { buildLiveBetEnrichment } from "../lib/live_bet_enrichment.ts";
import { readVerifiedReports } from "../lib/ledger_report.ts";
import type { R2S3Client } from "../lib/r2_s3_client.ts";
import { isRecord, sha256Hex } from "../lib/shared_primitives.ts";
import { openReportsBucket } from "./publish_report_feeds.ts";

const bucket = "sportsdesk-ops-reports";
const gradingKey = "grading/status.json";
const enrichedKey = "live-bets/enriched.json";
type Store = Pick<
  R2S3Client,
  "bucket" | "getObject" | "writeWithMetadata" | "headEtag"
>;
const fetchImpl = Object.assign(
  (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    fetch(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    }),
  { preconnect: fetch.preconnect },
);
const count = z.int().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const checkpointSchema = z.object({
  today: digest,
  scheduled: digest,
  gradingReceipt: z.object({
    schemaVersion: z.literal(1),
    batchId: z.uuid(),
    source: z.literal("getGrading"),
    scope: z.literal("agent"),
    capturedAt: z.iso.datetime(),
    ticketCount: count,
    rowCount: count,
    accountCount: count,
    latestAcceptedDate: z.iso.date().nullable(),
    latestGradeTime: z
      .string()
      .regex(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/)
      .nullable(),
  }),
});

function rejectFeed(code: string): never {
  throw new Error("ERR_DASHBOARD_FEED_" + code);
}

function parseBody(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

async function readObject(store: Store, key: string) {
  if (store.bucket !== bucket) rejectFeed("BUCKET");
  const result = await store.getObject(key, { fetchImpl });
  if (result.status === 404) return null;
  if (!result.etag || result.etag.startsWith("W/")) rejectFeed("ETAG");
  return {
    key,
    etag: result.etag,
    data: parseBody(result.body),
    sha256: sha256Hex(result.body),
  };
}

async function publishSnapshot(
  store: Store,
  key: typeof gradingKey | typeof enrichedKey,
  snapshot: { kind: string; capturedAt: string; generatedAt: string },
  publish: boolean,
  confirmInputs: () => Promise<void>,
) {
  const previous = await readObject(store, key);
  const time = Date.parse(snapshot.capturedAt);
  const sla = key === gradingKey ? 1800000 : 300000;
  if (!Number.isFinite(time) || time > Date.now() || Date.now() - time > sla)
    rejectFeed("STALE");
  if (previous) {
    const prior = previous.data;
    if (
      !isRecord(prior) ||
      prior.kind !== snapshot.kind ||
      prior.schemaVersion !== 1 ||
      typeof prior.capturedAt !== "string" ||
      !Number.isFinite(Date.parse(prior.capturedAt))
    )
      rejectFeed("PREDECESSOR");
    if (Date.parse(prior.capturedAt) > time) rejectFeed("REGRESSION");
    if (Date.parse(prior.capturedAt) === time) {
      const same = { ...snapshot, generatedAt: prior.generatedAt };
      if (
        sha256Hex(new TextEncoder().encode(JSON.stringify(same))) !==
        previous.sha256
      )
        rejectFeed("CONFLICT");
      return {
        key,
        capturedAt: snapshot.capturedAt,
        status: "unchanged",
        sha256: previous.sha256,
      };
    }
  }
  await confirmInputs();
  if (Date.now() - time > sla) rejectFeed("STALE");
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  const sha256 = sha256Hex(bytes);
  const receipt = {
    key,
    capturedAt: snapshot.capturedAt,
    sha256,
    byteLength: bytes.byteLength,
  };
  if (!publish) return { ...receipt, status: "dry-run" };
  const writeId = crypto.randomUUID();
  await store.writeWithMetadata(key, bytes, {
    type: "application/json",
    cacheControl: "no-store",
    retry: 0,
    fetchImpl,
    ...(previous ? { ifMatch: previous.etag } : { ifNoneMatch: "*" }),
    metadata: {
      "write-id": writeId,
      "schema-version": "1",
      "observed-at": snapshot.capturedAt,
      "generated-at": snapshot.generatedAt,
      source: snapshot.kind,
      sha256,
    },
  });
  const check = await store.getObject(key, { fetchImpl });
  if (
    check.status !== 200 ||
    check.body.byteLength !== bytes.byteLength ||
    sha256Hex(check.body) !== sha256
  )
    rejectFeed("READBACK");
  return { ...receipt, status: "verified", writeId };
}

export async function publishGradingStatus(
  store: Store,
  root: string,
  publish: boolean,
) {
  const file = resolve(root, "Scratch/ledger-reports/graded/verified.json");
  const marker = checkpointSchema.parse(parseBody(await readFile(file)));
  const receipt = marker.gradingReceipt;
  if (
    receipt.ticketCount > receipt.rowCount ||
    receipt.accountCount > receipt.rowCount
  )
    rejectFeed("COUNTS");
  // Only a successful archive and final ledger acknowledgement can create this marker.
  const snapshot = {
    ...receipt,
    kind: "grading-status",
    generatedAt: new Date().toISOString(),
  };
  const result = await publishSnapshot(
    store,
    gradingKey,
    snapshot,
    publish,
    async () => {
      const pair = await readVerifiedReports(root);
      if (
        pair.today.descriptor.sha256 !== marker.today ||
        pair.scheduled.descriptor.sha256 !== marker.scheduled
      )
        rejectFeed("CHECKPOINT");
      const latest = checkpointSchema.parse(parseBody(await readFile(file)));
      if (latest.gradingReceipt.batchId !== receipt.batchId)
        rejectFeed("CHECKPOINT");
    },
  );
  return {
    ...result,
    batchId: receipt.batchId,
    ticketCount: receipt.ticketCount,
  };
}

export async function publishEnrichedBets(store: Store, publish: boolean) {
  const sources = await Promise.all(
    [
      "live-bets/latest.json",
      "agent-index/latest.json",
      "agent-tree/latest.json",
    ].map(
      async (key) =>
        (await readObject(store, key)) ?? rejectFeed("MISSING_SOURCE"),
    ),
  );
  const report = buildLiveBetEnrichment(
    sources[0]!.data,
    sources[1]!.data,
    sources[2]!.data,
    Date.now(),
  );
  const snapshot = {
    ...report,
    sources: sources.map(({ key, sha256 }) => ({ key, sha256 })),
  };
  const result = await publishSnapshot(
    store,
    enrichedKey,
    snapshot,
    publish,
    async () => {
      await Promise.all(
        sources.map(async (source) => {
          if ((await store.headEtag(source.key, { fetchImpl })) !== source.etag)
            rejectFeed("SOURCE_CHANGED");
        }),
      );
    },
  );
  return {
    ...result,
    rowCount: report.rowCount,
    matchedCount: report.matchedCount,
    unmatchedCount: report.unmatchedCount,
    totalOpen: report.totalOpen,
  };
}

function recordFailure(key: string, error: unknown) {
  const code =
    error instanceof Error &&
    /^ERR_(?:DASHBOARD_FEED|LIVE_BET_ENRICHMENT|LEDGER_GRADING|REPORT_FEEDS)_[A-Z_]+$/.test(
      error.message,
    )
      ? error.message
      : error instanceof Error && error.name === "KeychainTimeoutError"
        ? "ERR_DASHBOARD_FEED_KEYCHAIN_TIMEOUT"
        : "ERR_DASHBOARD_FEED_REQUEST";
  console.error(JSON.stringify({ key, code }));
  process.exitCode = 1;
}

async function main() {
  const [mode, scope = "both", ...rest] = process.argv.slice(2);
  if (
    rest.length ||
    !(mode === "--dry-run" || mode === "--publish") ||
    !["grading", "enrichment", "both"].includes(scope)
  )
    rejectFeed("ARGUMENTS");
  const store = await openReportsBucket();
  for (const target of ["enrichment", "grading"]) {
    if (scope !== "both" && scope !== target) continue;
    try {
      const result =
        target === "enrichment"
          ? await publishEnrichedBets(store, mode === "--publish")
          : await publishGradingStatus(
              store,
              resolve(import.meta.dir, ".."),
              mode === "--publish",
            );
      if (mode === "--dry-run" || result.status !== "unchanged")
        console.log(JSON.stringify(result));
    } catch (error) {
      recordFailure(target, error);
    }
  }
}
if (import.meta.main)
  await main().catch((error: unknown) => recordFailure("dashboard", error));
