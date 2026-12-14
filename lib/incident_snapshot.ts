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
const telemetry = z.object({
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
export type IncidentTelemetry = z.infer<typeof telemetry>;

const alertSchema = z.object({
  deliveryId: z.string().regex(/^[A-Za-z0-9_-]{1,96}$/),
  wagerId: z.string(),
  tier,
  status: z.enum(["queued", "delivered", "dead", "acknowledged"]),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  payload: z.object({
    amountUsd: z
      .number()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER / 100)
      .optional(),
    telemetry: telemetry.optional(),
  }),
});

export function incidentSnapshot(
  rows: readonly unknown[],
  id: string,
  source: "alert-ledger" | "synthetic" = "alert-ledger",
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
  const end = Date.parse(createdAt);
  if (Date.parse(updatedAt) < end) throw new InvalidIncident();
  const buckets = tiers.map((label) => ({
    label,
    values: Array<number>(12).fill(0),
  }));
  for (const row of rows) {
    if (!isRecord(row) || typeof row.createdAt !== "string") continue;
    const age = end - Date.parse(row.createdAt);
    const bucket = buckets.find((b) => b.label === row.tier);
    if (!bucket || !Number.isFinite(age) || age < 0 || age >= 3600000) continue;
    const i = 11 - Math.floor(age / 300000);
    bucket.values[i] = (bucket.values[i] ?? 0) + 1;
  }
  const t = payload.telemetry;
  const series =
    t?.liabilitySeriesCents ??
    Array.from({ length: 12 }, (_, i) =>
      buckets.reduce((sum, b) => sum + (b.values[i] ?? 0), 0),
    );
  const stamp = new Date(end).toISOString();
  return {
    source,
    deliverySha256: sha256Hex(id),
    observedAt: stamp,
    updatedAt: new Date(updatedAt).toISOString(),
    ticket: /^\d{1,16}$/.test(wagerId) ? wagerId : null,
    tier: category,
    status,
    stakeUsd: payload.amountUsd ?? null,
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
