/** Only explicitly measured telemetry may accompany a recorded alert. */
import { z } from "zod";
import { isRecord, sha256Hex } from "./shared_primitives.ts";

export class InvalidIncident extends Error {
  readonly code = "ERR_INCIDENT_INVALID";
  constructor() {
    super("ERR_INCIDENT_INVALID");
  }
}

const tiers = ["CRITICAL", "STEAM", "LATENCY", "RECREATIONAL"] as const;
const tier = z.enum(tiers);
const venue = z.string().regex(/^[A-Z0-9-]{1,10}$/);
const cents = z.int();
export const incidentTelemetry = z.object({
  rotation: z
    .string()
    .regex(/^[0-9]{1,6}$/)
    .optional(),
  liabilityCents: cents.optional(),
  gapCents: cents.optional(),
  hedge: z.enum(["OPEN", "PARTIAL", "HEDGED", "CLOSED"]).optional(),
  whatIfBps: z.int().optional(),
  tcaBps: z.int().optional(),
  rail: z
    .array(z.enum(["P0", "P1"]))
    .max(256)
    .optional(),
  // Ordered samples, oldest first. Never synthesize trading data from alert amounts.
  liabilitySeriesCents: z.array(cents).min(2).max(240).optional(),
  venueShareBps: z
    .array(
      z.object({
        venue,
        values: z.array(z.int().min(0).max(10000)).length(12),
      }),
    )
    .min(1)
    .max(4)
    .optional(),
  depth: z
    .array(z.object({ venue, size: z.int().nonnegative() }))
    .min(1)
    .max(8)
    .optional(),
});
export type IncidentTelemetry = z.infer<typeof incidentTelemetry>;
const omission = z.enum(["pipe_buf_budget", "invalid_measurement"]);
export type TelemetryOmission = z.infer<typeof omission>;
const deliveryId = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const usd = z
  .number()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER / 100);

const alertSchema = z.object({
  deliveryId,
  retriedFrom: deliveryId.optional(),
  attempts: z.int().nonnegative().optional(),
  telemetryOmitted: omission.optional(),
  verification: z
    .object({ tickerUnit: z.enum(["cents", "dollars"]), capUsd: usd })
    .optional(),
  wagerId: z.string(),
  tier,
  status: z.enum(["queued", "delivered", "dead", "acknowledged", "shadow"]),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  payload: z.object({
    amountUsd: usd.optional(),
    toWinUsd: usd.nullish(),
    clvCents: z.number().nullish(),
    telemetry: incidentTelemetry.optional(),
  }),
});

export type IncidentSource = "alert-ledger" | "synthetic" | "ticker-shadow";

export function incidentSnapshot(
  rows: readonly unknown[],
  id: string,
  source: IncidentSource = "alert-ledger",
) {
  const matches = rows.filter((row) => isRecord(row) && row.deliveryId === id);
  if (matches.length === 0) return null;
  const validated = alertSchema.safeParse(matches[0]);
  if (!validated.success || matches.length !== 1) throw new InvalidIncident();
  const {
    createdAt,
    updatedAt,
    wagerId,
    tier: category,
    status,
    payload,
  } = validated.data;
  if (
    (source === "ticker-shadow") !== (status === "shadow") ||
    (source === "ticker-shadow") !== Boolean(validated.data.verification)
  )
    throw new InvalidIncident();
  const end = Date.parse(createdAt);
  if (Date.parse(updatedAt) < end) throw new InvalidIncident();
  const buckets = tiers.map((label) => ({
    label,
    values: Array<number>(12).fill(0),
  }));
  for (const row of rows) {
    if (!isRecord(row) || typeof row.createdAt !== "string") continue;
    if ((row.status === "shadow") !== (status === "shadow")) continue;
    const age = end - Date.parse(row.createdAt);
    const bucket = buckets.find((b) => b.label === row.tier);
    if (!bucket || !Number.isFinite(age) || age < 0 || age >= 3600000) continue;
    const i = 11 - Math.floor(age / 300000);
    bucket.values[i] = (bucket.values[i] ?? 0) + 1;
  }
  const { attempts, retriedFrom, telemetryOmitted } = validated.data;
  const t = payload.telemetry;
  if (t && telemetryOmitted) throw new InvalidIncident();
  const series =
    t?.liabilitySeriesCents ??
    Array.from({ length: 12 }, (_, i) =>
      buckets.reduce((sum, b) => sum + (b.values[i] ?? 0), 0),
    );
  const stamp = new Date(end).toISOString();
  return {
    source,
    ...(validated.data.verification
      ? { verification: validated.data.verification }
      : {}),
    deliverySha256: sha256Hex(id),
    retriedFromSha256: retriedFrom ? sha256Hex(retriedFrom) : null,
    failedAttempts: attempts ?? null,
    telemetryStatus:
      telemetryOmitted ??
      (t && Object.keys(t).length ? "recorded" : "unreported"),
    observedAt: stamp,
    updatedAt: new Date(updatedAt).toISOString(),
    ticket: /^#?(?:W-)?\d{1,16}$/.test(wagerId)
      ? wagerId.replace(/^#/, "")
      : null,
    tier: category,
    status,
    stakeUsd: payload.amountUsd ?? null,
    toWinUsd: payload.toWinUsd ?? null,
    clvCents: payload.clvCents ?? null,
    rotation: t?.rotation ?? null,
    liabilityCents: t?.liabilityCents ?? null,
    gapCents: t?.gapCents ?? null,
    hedge: t?.hedge ?? null,
    whatIfBps: t?.whatIfBps ?? null,
    tcaBps: t?.tcaBps ?? null,
    rail: t?.rail
      ? {
          p0: t.rail.filter((p) => p === "P0").length,
          p1: t.rail.filter((p) => p === "P1").length,
        }
      : null,
    series,
    seriesUnit: t?.liabilitySeriesCents
      ? "liability-cents"
      : "recorded-alerts-per-5m",
    heatmap:
      t?.venueShareBps?.map((row) => ({
        label: row.venue,
        values: row.values,
      })) ?? buckets,
    heatmapUnit: t?.venueShareBps
      ? "venue-share-bps"
      : "recorded-alerts-per-5m",
    depth: t?.depth ?? null,
  } as const;
}
export type IncidentSnapshot = NonNullable<ReturnType<typeof incidentSnapshot>>;
