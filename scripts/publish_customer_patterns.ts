#!/usr/bin/env bun
/**
 * Publish `customer-patterns/latest.json` to R2 (`sportsdesk-ops-reports`).
 *
 * Read-only pattern snapshot for the bookdeskops-mcp `customer_pattern_search`
 * tool. Sources (all local artifacts, merged by upper-cased customer id):
 *  - live captures (`data/live-wagers.json`, `data/live-bets.json`) via
 *    `customerRowsFromLiveCaptures` — the real, book-independent customer set;
 *  - harvested live profiles (`reports/harvested-live-profiles.json`) via
 *    `customerRowFromHarvestedProfile` — measured lifetime net/hold/CLV/sharp;
 *  - the customer book (`enriched_customers_full.json`) for enrichment fields
 *    only, and only for non-synthetic rows: the local seed book is synthetic
 *    demo data (`SYNTH_*`), which must never be published as real patterns.
 *
 * Null-honesty: unmeasured fields stay `null` (never 0). Zero raw PII: rows
 * are built field-by-field from an allowlist — no logins/names, emails,
 * phones, selections, or raw IPs; IPs are clamped to /24 (v4) / /64 (v6)
 * subnets by `clampIpSubnet`.
 *
 * Write path: existing SigV4 CAS client (`R2S3Client.writeWithMetadata`)
 * with `Cache-Control: no-store`, a fresh UUID `x-amz-meta-write-id`
 * (metadata key `write-id`), and strong CAS on the key itself
 * (`If-None-Match: *` on gen 1, `If-Match: <etag>` afterwards, zero rebases).
 *
 * Usage:
 *   bun scripts/publish_customer_patterns.ts [--window-days=30] [--dry-run] [--sync-graph]
 * `--sync-graph` additionally exports deduplicated customer/agent/ring/subnet/
 * style edges to bookdeskops-search-graph (fail-soft, after the R2 publish).
 * Credentials come from the environment / Bun.secrets via
 * `R2S3Client.fromEnvOrSecrets()` (e.g. `./bin/dx exec --with r2 -- bun ...`).
 */

import { resolve } from "node:path";

import { ledgerCustomerId, type LedgerCustomerId } from "../lib/ledger_ids.ts";
import type { CustomerRow } from "../lib/customer_profile.ts";
import { summarizeTickets } from "../lib/customer_profile.ts";
import { rateCustomerBookRow } from "../lib/customer_rating.ts";
import {
  customerRowFromHarvestedProfile,
  customerRowsFromLiveCaptures,
} from "../lib/customer_source_rows.ts";
import { R2PreconditionFailedError, R2S3Client } from "../lib/r2_s3_client.ts";
import { getSecretBounded } from "../lib/secrets.ts";

export const CUSTOMER_PATTERNS_KEY = "customer-patterns/latest.json";
export const CUSTOMER_PATTERNS_SCHEMA_VERSION = 1;

export type CustomerPatternVenue = "FANTASY_402" | "PARTNER_118";

export interface CustomerPatternRow {
  readonly customerId: LedgerCustomerId;
  readonly agentId: string | null;
  readonly masterAgentId: string | null;
  readonly venues: readonly CustomerPatternVenue[];
  readonly styles: readonly string[];
  readonly sharpAxisScore: number | null;
  readonly volumeAxisScore: number | null;
  readonly clvBps: number | null;
  readonly betCount: number | null;
  readonly handleUsd: number | null;
  readonly netUsd: number | null;
  readonly holdPct: number | null;
  readonly liveSharePct: number | null;
  readonly topSports: readonly string[];
  readonly topSubSports: readonly string[];
  readonly topMarkets: readonly string[];
  readonly ipSubnets: readonly string[];
  readonly ringClusterId: string | null;
  readonly delaySec: number | null;
  readonly lastBetAt: string | null;
}

export interface CustomerPatternsSnapshot {
  readonly schemaVersion: typeof CUSTOMER_PATTERNS_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly windowDays: number;
  readonly rowCount: number;
  readonly rows: readonly CustomerPatternRow[];
}

const REPO_ROOT = resolve(import.meta.dir, "..");

function finiteNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function textVal(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

/**
 * Clamp an IP or CIDR to its network subnet: IPv4 → `a.b.c.0/24`,
 * IPv6 → first four hextets + `::/64`. Anything unparseable → `null`.
 * This is the only form in which an address may leave this process.
 */
export function clampIpSubnet(input: string | null | undefined): string | null {
  if (input == null) return null;
  const raw = input.trim().split("%")[0] ?? "";
  if (raw === "") return null;
  const addr = (raw.split("/")[0] ?? "").trim();

  if (addr.includes(".")) {
    const parts = addr.split(".");
    if (parts.length !== 4) return null;
    const octets: number[] = [];
    for (const part of parts) {
      if (!/^\d{1,3}$/.test(part)) return null;
      const n = Number(part);
      if (n > 255) return null;
      octets.push(n);
    }
    return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
  }

  if (addr.includes(":")) {
    const [head, tail] = addr.split("::");
    const headGroups = head === "" || head === undefined ? [] : head.split(":");
    const tailGroups = tail === undefined || tail === "" ? [] : tail.split(":");
    const missing = 8 - headGroups.length - tailGroups.length;
    if (missing < 0) return null;
    const groups = [
      ...headGroups,
      ...Array.from({ length: missing }, () => "0"),
      ...tailGroups,
    ];
    if (groups.length !== 8) return null;
    const kept: string[] = [];
    for (const g of groups.slice(0, 4)) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      kept.push(g.toLowerCase());
    }
    return `${kept.join(":")}::/64`;
  }

  return null;
}

function isSyntheticId(id: string): boolean {
  return id.toUpperCase().startsWith("SYNTH");
}

function normalizePlacedAt(value: string | null): string | null {
  if (value === null) return null;
  // Live captures use "2026-12-11 11:35:16.340"; ISO-8601 uses "T".
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)
    ? `${value.slice(0, 10)}T${value.slice(11)}`
    : value;
}

function topKeysByRisk(
  buckets: Readonly<
    Record<
      string,
      { readonly n: number; readonly riskUsd: number; readonly netUsd: number }
    >
  >,
  limit: number,
): string[] {
  return Object.entries(buckets)
    .filter(([name]) => name !== "" && name !== "UNKNOWN")
    .sort((a, b) => b[1].riskUsd - a[1].riskUsd || b[1].n - a[1].n)
    .slice(0, limit)
    .map(([name]) => name);
}

export interface CustomerPatternSources {
  readonly liveRows: readonly CustomerRow[];
  readonly harvestedRows: readonly CustomerRow[];
  /** Raw harvested profile objects by upper-cased id (syndicate fields live here). */
  readonly harvestedRawById: ReadonlyMap<string, Record<string, unknown>>;
  readonly bookRows: readonly CustomerRow[];
}

export function buildCustomerPatternsSnapshot(
  sources: CustomerPatternSources,
  opts: { readonly windowDays: number; readonly generatedAt: string },
): CustomerPatternsSnapshot {
  const byId = new Map<
    string,
    { live?: CustomerRow; harvested?: CustomerRow; book?: CustomerRow }
  >();
  const put = (kind: "live" | "harvested" | "book", row: CustomerRow): void => {
    const id = (row.customer_id ?? "").trim().toUpperCase();
    if (id === "" || isSyntheticId(id)) return;
    if (
      isSyntheticId(row.agent_id ?? "") ||
      isSyntheticId(row.master_agent ?? "")
    ) {
      // Synthetic-seeded agents/masters taint the row identity; skip.
      if (kind === "book") return;
    }
    const entry = byId.get(id) ?? {};
    entry[kind] = row;
    byId.set(id, entry);
  };
  for (const r of sources.liveRows) put("live", r);
  for (const r of sources.harvestedRows) put("harvested", r);
  for (const r of sources.bookRows) {
    if (isSyntheticId(r.customer_id ?? "")) continue;
    put("book", r);
  }

  // Ring derivation: harvested sub-accounts sharing a master agent form a
  // cluster. Transparent derivation from masterAgentId — no invented ids.
  const ringGroups = new Map<string, string[]>();
  for (const [id, entry] of byId) {
    const raw = sources.harvestedRawById.get(id);
    const master =
      entry.harvested?.master_agent ?? entry.book?.master_agent ?? null;
    if (raw === undefined || master === null) continue;
    const subIdx = finiteNum(raw["subAccountIndex"]);
    const syndProb = finiteNum(raw["syndicateProb"]);
    if (
      (subIdx !== null && subIdx >= 1) ||
      (syndProb !== null && syndProb >= 0.5)
    ) {
      const group = ringGroups.get(master) ?? [];
      group.push(id);
      ringGroups.set(master, group);
    }
  }
  const ringById = new Map<string, string>();
  for (const [master, members] of ringGroups) {
    if (members.length >= 2) {
      for (const id of members) ringById.set(id, `ring-${master}`);
    }
  }

  const rows: CustomerPatternRow[] = [];
  for (const [id, entry] of [...byId.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    rows.push(buildRow(id, entry, ringById.get(id) ?? null));
  }

  return {
    schemaVersion: CUSTOMER_PATTERNS_SCHEMA_VERSION,
    generatedAt: opts.generatedAt,
    windowDays: opts.windowDays,
    rowCount: rows.length,
    rows,
  };
}

function buildRow(
  id: string,
  entry: { live?: CustomerRow; harvested?: CustomerRow; book?: CustomerRow },
  ringClusterId: string | null,
): CustomerPatternRow {
  const book = entry.book;
  const harvested = entry.harvested;
  const live = entry.live;

  const tickets = [
    ...(live?.recent_tickets ?? []),
    ...(harvested?.recent_tickets ?? []),
    ...(book?.recent_tickets ?? []),
  ];
  const positions = [
    ...(live?.open_positions ?? []),
    ...(harvested?.open_positions ?? []),
    ...(book?.open_positions ?? []),
  ];

  const mergedAgentId = textVal(
    book?.agent_id ?? harvested?.agent_id ?? live?.agent_id,
  );
  const mergedMasterAgentId = textVal(
    book?.master_agent ?? harvested?.master_agent,
  );
  const merged: CustomerRow = {
    customer_id: id,
    ...(mergedAgentId === null ? {} : { agent_id: mergedAgentId }),
    ...(mergedMasterAgentId === null
      ? {}
      : { master_agent: mergedMasterAgentId }),
    ...(book?.delay_seconds !== undefined
      ? { delay_seconds: book.delay_seconds }
      : {}),
    ...(book?.ip_subnet !== undefined ? { ip_subnet: book.ip_subnet } : {}),
    ...(book?.clv_bps !== undefined
      ? { clv_bps: book.clv_bps }
      : harvested?.clv_bps !== undefined
        ? { clv_bps: harvested.clv_bps }
        : {}),
    ...(book?.sharp_score !== undefined
      ? { sharp_score: book.sharp_score }
      : harvested?.sharp_score !== undefined
        ? { sharp_score: harvested.sharp_score }
        : {}),
    ...(book?.hold_pct !== undefined
      ? { hold_pct: book.hold_pct }
      : harvested?.hold_pct !== undefined
        ? { hold_pct: harvested.hold_pct }
        : {}),
    ...(book?.lifetime_volume_usd !== undefined
      ? { lifetime_volume_usd: book.lifetime_volume_usd }
      : {}),
    ...(book?.lifetime_net_usd !== undefined
      ? { lifetime_net_usd: book.lifetime_net_usd }
      : harvested?.lifetime_net_usd !== undefined
        ? { lifetime_net_usd: harvested.lifetime_net_usd }
        : {}),
    ...(book?.context_type !== undefined
      ? { context_type: book.context_type }
      : {}),
    recent_tickets: tickets,
    open_positions: positions,
  };

  let rating: ReturnType<typeof rateCustomerBookRow> | null = null;
  try {
    rating = rateCustomerBookRow(merged);
  } catch {
    rating = null;
  }

  const summary = summarizeTickets(tickets);
  const sampleRisk = tickets.reduce(
    (acc, t) => acc + (finiteNum(t.risk_usd) ?? 0),
    0,
  );
  const sampleNetMeasured = tickets.some((t) => finiteNum(t.net_usd) !== null);
  const sampleNet = tickets.reduce(
    (acc, t) => acc + (finiteNum(t.net_usd) ?? 0),
    0,
  );

  const lifetimeNet =
    finiteNum(book?.lifetime_net_usd) ?? finiteNum(harvested?.lifetime_net_usd);
  const netUsd =
    lifetimeNet !== null
      ? (rating?.netUsd ?? null)
      : sampleNetMeasured
        ? sampleNet
        : null;

  const handleUsd =
    finiteNum(book?.lifetime_volume_usd) ??
    (sampleRisk > 0
      ? sampleRisk
      : rating !== null && rating.totalRiskUsd > 0
        ? rating.totalRiskUsd
        : null);

  // Book sharp_score is already a 0-100 axis. The harvested dodSharpScore
  // is a different scale (-50..15) and must not feed this axis; the rating
  // composite (documented 0-10, occasionally out of range) is the fallback.
  const sharpBook = finiteNum(book?.sharp_score);
  const clampAxis = (v: number): number =>
    Math.round(Math.min(100, Math.max(0, v)) * 10) / 10;
  const sharpAxisScore =
    sharpBook !== null
      ? clampAxis(sharpBook)
      : rating !== null
        ? clampAxis(Math.min(10, Math.max(0, rating.score)) * 10)
        : null;
  const volumeAxisScore =
    rating !== null && Number.isFinite(rating.confidence)
      ? clampAxis(rating.confidence * 100)
      : null;

  const styles = [
    ...new Set(
      [
        textVal(book?.context_type),
        rating?.primaryArchetype ?? null,
        ...(rating?.signatures ?? []),
      ].filter((s): s is string => s !== null && s.trim() !== ""),
    ),
  ].slice(0, 4);

  const venues = new Set<CustomerPatternVenue>();
  if (live !== undefined || book !== undefined) venues.add("FANTASY_402");
  for (const p of positions) {
    const writer = (p.writer ?? "").toUpperCase();
    if (
      writer.includes("PARTNER") ||
      writer.includes("118") ||
      writer.includes("PPM")
    ) {
      venues.add("PARTNER_118");
    }
  }
  const orderedVenues: CustomerPatternVenue[] = [
    ...(venues.has("FANTASY_402") ? ["FANTASY_402" as const] : []),
    ...(venues.has("PARTNER_118") ? ["PARTNER_118" as const] : []),
  ];

  let liveSharePct: number | null = null;
  {
    let liveN = 0;
    let totalN = 0;
    for (const t of tickets) {
      const ch = (t.channel ?? "").trim().toUpperCase();
      if (ch !== "") {
        totalN += 1;
        if (ch === "GSLIVE") liveN += 1;
      }
    }
    for (const p of positions) {
      const w = (p.writer ?? "").trim().toUpperCase();
      if (w !== "") {
        totalN += 1;
        if (w === "GSLIVE") liveN += 1;
      }
    }
    if (totalN > 0) liveSharePct = Math.round((liveN / totalN) * 1000) / 10;
  }

  const placedCandidates = [
    ...tickets.map((t) => normalizePlacedAt(textVal(t.placed_at))),
    ...positions.map((p) => normalizePlacedAt(textVal(p.placed_at))),
    normalizePlacedAt(textVal(book?.last_active_at)),
  ].filter((v): v is string => v !== null);
  const lastBetAt =
    placedCandidates.length > 0 ? placedCandidates.sort().at(-1)! : null;

  const subnet = clampIpSubnet(book?.ip_subnet ?? harvested?.ip_subnet ?? null);

  return {
    customerId: ledgerCustomerId(id),
    agentId: textVal(book?.agent_id ?? harvested?.agent_id ?? live?.agent_id),
    masterAgentId: textVal(book?.master_agent ?? harvested?.master_agent),
    venues: orderedVenues,
    styles,
    sharpAxisScore,
    volumeAxisScore,
    clvBps:
      rating?.clvBps ??
      finiteNum(book?.clv_bps) ??
      finiteNum(harvested?.clv_bps),
    betCount:
      finiteNum(book?.total_wagers) ??
      (rating !== null && rating.sampleSize > 0
        ? rating.sampleSize
        : tickets.length + positions.length > 0
          ? tickets.length + positions.length
          : null),
    handleUsd,
    netUsd,
    holdPct:
      finiteNum(book?.hold_pct) ??
      finiteNum(harvested?.hold_pct) ??
      summary.holdPct,
    liveSharePct,
    topSports: topKeysByRisk(summary.byLeague, 3),
    topSubSports: [
      ...new Map(
        positions
          .map((p) => textVal(p.sport))
          .filter((s): s is string => s !== null)
          .map((s) => [s.toLowerCase(), s] as const),
      ).values(),
    ].slice(0, 3),
    topMarkets: topKeysByRisk(summary.byMarket, 3),
    ipSubnets: subnet === null ? [] : [subnet],
    ringClusterId,
    delaySec: finiteNum(book?.delay_seconds),
    lastBetAt,
  };
}

const FORBIDDEN_ROW_KEYS =
  /^(login|name|email|phone|selection|shortdesc|ipaddress|rawip)$/i;
const RAW_IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?![\d/:])/;

export function assertNoRawPii(snapshot: CustomerPatternsSnapshot): void {
  for (const row of snapshot.rows) {
    for (const key of Object.keys(row)) {
      if (FORBIDDEN_ROW_KEYS.test(key)) {
        throw new Error(`ERR_CUSTOMER_PATTERNS_PII_KEY: ${key}`);
      }
    }
  }
  const json = JSON.stringify(snapshot);
  if (RAW_IPV4_RE.test(json)) {
    throw new Error(
      "ERR_CUSTOMER_PATTERNS_RAW_IP: unclamped IPv4 literal in snapshot",
    );
  }
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(json)) {
    throw new Error(
      "ERR_CUSTOMER_PATTERNS_EMAIL: email-shaped value in snapshot",
    );
  }
}

async function readJsonIfExists(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  return file.json();
}

function rowsArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw !== null && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    for (const key of ["customers", "rows", "profiles", "data"]) {
      if (Array.isArray(rec[key])) return rec[key] as unknown[];
    }
  }
  return [];
}

export async function loadCustomerPatternSources(
  root: string = REPO_ROOT,
): Promise<CustomerPatternSources> {
  const bookRaw = await readJsonIfExists(
    resolve(root, "enriched_customers_full.json"),
  );
  if (bookRaw === null) {
    throw new Error(
      "[CUSTOMER_BOOK_MISSING] enriched_customers_full.json does not exist; the book must be built before patterns can be derived (this is not an empty snapshot).",
    );
  }
  const bookRows = rowsArray(bookRaw) as CustomerRow[];

  const wagersRaw = await readJsonIfExists(
    resolve(root, "data/live-wagers.json"),
  );
  const betsRaw = await readJsonIfExists(resolve(root, "data/live-bets.json"));
  const liveRows = customerRowsFromLiveCaptures(wagersRaw, betsRaw);

  const harvestedRaw = await readJsonIfExists(
    resolve(root, "reports/harvested-live-profiles.json"),
  );
  const harvestedList = rowsArray(harvestedRaw);
  const harvestedRows: CustomerRow[] = [];
  const harvestedRawById = new Map<string, Record<string, unknown>>();
  for (const entry of harvestedList) {
    const row = customerRowFromHarvestedProfile(entry);
    if (row === null) continue;
    harvestedRows.push(row);
    if (entry !== null && typeof entry === "object") {
      harvestedRawById.set(
        row.customer_id.toUpperCase(),
        entry as Record<string, unknown>,
      );
    }
  }

  return { liveRows, harvestedRows, harvestedRawById, bookRows };
}

// ---------------------------------------------------------------------------
// Optional search-graph edge sync (--sync-graph)
//
// Edges are exported to bookdeskops-search-graph via its MCP `artifact_ingest`
// tool (https://search.bookdeskops.com/mcp, Bearer SEARCH_MCP_TOKEN). Every
// call strictly obeys the live schema limits: r2Key under
// `search-graph/customer-patterns/`, edges.length <= 200, tags.length <= 32,
// body.length <= 524288 bytes. Sync is fail-soft: the R2 CAS publish happens
// first and is never rolled back when the graph sync fails.
// ---------------------------------------------------------------------------

export const SEARCH_GRAPH_MCP_URL = "https://search.bookdeskops.com/mcp";
export const SEARCH_GRAPH_KEY_PREFIX = "search-graph/customer-patterns/";
const SEARCH_GRAPH_MAX_EDGES = 200;
const SEARCH_GRAPH_MAX_TAGS = 32;
const SEARCH_GRAPH_MAX_BODY_BYTES = 524_288;
const SEARCH_GRAPH_KEYCHAIN_SERVICE = "bookdeskops-search-graph";

export interface CustomerPatternEdge {
  readonly src: string;
  readonly rel: string;
  readonly dst: string;
}

const cmpEdge = (a: CustomerPatternEdge, b: CustomerPatternEdge): number =>
  a.src.localeCompare(b.src) ||
  a.rel.localeCompare(b.rel) ||
  a.dst.localeCompare(b.dst);

function makeEdgePusher(edges: CustomerPatternEdge[]) {
  const seen = new Set(
    edges.map((e) => `${e.src}\u0000${e.rel}\u0000${e.dst}`),
  );
  return (src: string, rel: string, dst: string): void => {
    if (src.length > 256 || dst.length > 256 || rel.length > 64) return;
    const key = `${src}\u0000${rel}\u0000${dst}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ src, rel, dst });
  };
}

/** Deduplicated (src, rel, dst) edges derived from a snapshot's rows. */
export function buildCustomerPatternEdges(
  snapshot: CustomerPatternsSnapshot,
): CustomerPatternEdge[] {
  const edges: CustomerPatternEdge[] = [];
  const push = makeEdgePusher(edges);
  for (const row of snapshot.rows) {
    const cust = `cust:${row.customerId}`;
    if (row.agentId !== null) {
      push(cust, "managed_by", `agent:${row.agentId}`);
      if (row.masterAgentId !== null) {
        push(
          `agent:${row.agentId}`,
          "reports_to",
          `master:${row.masterAgentId}`,
        );
      }
    }
    if (row.ringClusterId !== null) {
      push(cust, "in_ring", `ring:${row.ringClusterId}`);
    }
    for (const subnet of row.ipSubnets) {
      // Subnets are already clamped by construction; re-clamp defensively
      // so a raw IP can never become an edge destination.
      const clamped = clampIpSubnet(subnet);
      if (clamped !== null) push(cust, "uses_subnet", `subnet:${clamped}`);
    }
    for (const style of row.styles) {
      if (style.trim().toLowerCase() === "square") continue;
      push(cust, "has_style", `style:${style}`);
    }
  }
  return edges.sort(cmpEdge);
}

export interface GraphProfileLike {
  readonly customerId?: string | null;
  readonly agentId?: string | null;
  readonly masterAgent?: string | null;
}

export type GraphTreeNodes = Readonly<
  Record<string, { readonly p?: string | null; readonly t?: string | null }>
>;

/** Walk agent-tree parent links to the root ancestor (the master). */
export function resolveMasterAgentId(
  treeNodes: GraphTreeNodes | null,
  agentId: string | null,
  fallback: string | null,
): string | null {
  if (treeNodes === null || agentId === null) return fallback;
  const lookup = (id: string) =>
    treeNodes[id] ??
    treeNodes[`${id}.`] ??
    treeNodes[id.replace(/\.$/, "")] ??
    null;
  const seen = new Set<string>();
  let current: string | null = agentId;
  let root: string | null = null;
  while (current !== null && current.trim() !== "" && !seen.has(current)) {
    seen.add(current);
    const node = lookup(current);
    if (node === null) break;
    root = current;
    current = typeof node.p === "string" ? node.p : null;
  }
  return root ?? fallback;
}

/**
 * Union of snapshot edges and full-roster profile edges (R2-sourced):
 * profile customers contribute managed_by/reports_to edges with the master
 * resolved through the agent tree (profile masterAgent as fallback).
 * SYNTH_* profile customers are excluded, matching the snapshot builder.
 */
export function buildGraphEdgesFromSources(
  snapshot: CustomerPatternsSnapshot,
  profiles: readonly GraphProfileLike[],
  treeNodes: GraphTreeNodes | null,
): CustomerPatternEdge[] {
  const edges = buildCustomerPatternEdges(snapshot);
  const push = makeEdgePusher(edges);
  for (const profile of profiles) {
    const customerId = profile.customerId?.trim() ?? "";
    if (customerId === "" || isSyntheticId(customerId)) continue;
    const agentId = profile.agentId?.trim() ?? "";
    if (agentId === "") continue;
    const cust = `cust:${customerId}`;
    push(cust, "managed_by", `agent:${agentId}`);
    const master = resolveMasterAgentId(
      treeNodes,
      agentId,
      profile.masterAgent?.trim() ?? null,
    );
    if (master !== null && master.trim() !== "") {
      push(`agent:${agentId}`, "reports_to", `master:${master}`);
    }
  }
  return edges.sort(cmpEdge);
}

export interface GraphSyncChunk {
  readonly id: string;
  readonly r2Key: string;
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly edges: readonly CustomerPatternEdge[];
}

/**
 * Group edges into per-ring/agent batches (a customer's ring when present,
 * else its agent; reports_to edges batch under their master), then chunk
 * each group to <= 200 edges. Every chunk obeys the artifact_ingest limits.
 */
export function buildGraphSyncChunks(
  snapshot: CustomerPatternsSnapshot,
  edges: readonly CustomerPatternEdge[],
): GraphSyncChunk[] {
  const rowByCust = new Map<string, CustomerPatternRow>(
    snapshot.rows.map((r) => [r.customerId, r]),
  );
  const groupOf = (edge: CustomerPatternEdge): string => {
    if (edge.src.startsWith("cust:")) {
      const row = rowByCust.get(edge.src.slice("cust:".length));
      if (row?.ringClusterId) return `ring:${row.ringClusterId}`;
      if (row?.agentId) return `agent:${row.agentId}`;
      // Profile-only customers (R2 roster without a snapshot row) batch
      // under their managed_by agent.
      if (edge.rel === "managed_by") return edge.dst;
      return "unassigned";
    }
    return edge.dst; // reports_to edges batch under master:<id>
  };
  const groups = new Map<string, CustomerPatternEdge[]>();
  for (const edge of edges) {
    const key = groupOf(edge);
    const group = groups.get(key) ?? [];
    group.push(edge);
    groups.set(key, group);
  }

  const chunks: GraphSyncChunk[] = [];
  let batch = 0;
  for (const groupKey of [...groups.keys()].sort()) {
    const groupEdges = [...groups.get(groupKey)!].sort(cmpEdge);
    // Stable per-group slug: re-runs upsert the same artifact ids/keys
    // instead of accumulating a fresh set of graph objects every cycle.
    const slug =
      groupKey
        .replace(/^[^A-Za-z0-9]+/, "")
        .replace(/[^A-Za-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80) || "group";
    let chunkIndex = 0;
    for (let i = 0; i < groupEdges.length; i += SEARCH_GRAPH_MAX_EDGES) {
      const slice = groupEdges.slice(i, i + SEARCH_GRAPH_MAX_EDGES);
      if (slice.length === 0) continue;
      const body = JSON.stringify({
        schemaVersion: 1,
        generatedAt: snapshot.generatedAt,
        batch,
        group: groupKey,
        edges: slice,
      });
      if (
        new TextEncoder().encode(body).byteLength > SEARCH_GRAPH_MAX_BODY_BYTES
      ) {
        throw new Error(
          `ERR_GRAPH_SYNC_BODY_TOO_LARGE: batch ${batch} exceeds ${SEARCH_GRAPH_MAX_BODY_BYTES} bytes`,
        );
      }
      chunks.push({
        id: `customer-patterns/${slug}-${chunkIndex}`,
        r2Key: `${SEARCH_GRAPH_KEY_PREFIX}${slug}-${chunkIndex}.json`,
        kind: "customer-patterns",
        title: `Customer pattern edges batch ${batch + 1} (${groupKey})`,
        body,
        tags: ["customer-patterns", "sportsdesk-ops"].slice(
          0,
          SEARCH_GRAPH_MAX_TAGS,
        ),
        edges: slice,
      });
      batch += 1;
      chunkIndex += 1;
    }
  }
  return chunks;
}

export async function resolveSearchMcpToken(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<string | null> {
  const fromEnv = env["SEARCH_MCP_TOKEN"]?.trim();
  if (fromEnv) return fromEnv;
  try {
    const fromKeychain = await getSecretBounded(
      Bun.secrets,
      { service: SEARCH_GRAPH_KEYCHAIN_SERVICE, name: "SEARCH_MCP_TOKEN" },
      5_000,
    );
    const trimmed = fromKeychain?.trim() ?? "";
    return trimmed === "" ? null : trimmed;
  } catch {
    // ignore: callers treat null as unavailable and report a fixed error without credential details.
    return null;
  }
}

function parseMcpJsonRpcText(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Streamable HTTP may answer text/event-stream; take the last data frame.
    let last: unknown = null;
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        last = JSON.parse(line.slice("data:".length).trim());
      } catch {
        // ignore: non-JSON SSE data frames do not replace the last valid JSON response.
      }
    }
    parsed = last;
  }
  return parsed;
}

/**
 * Read the full roster + agent hierarchy from R2 for graph sync.
 * Throws on missing keys/credentials; callers fail soft to snapshot-only edges.
 */
export async function fetchGraphSourcesFromR2(): Promise<{
  readonly profiles: GraphProfileLike[];
  readonly treeNodes: GraphTreeNodes | null;
}> {
  const client = await R2S3Client.fromEnvOrSecrets();
  if (client === null) {
    throw new Error(
      "R2 credentials unresolved for graph source fetch (env: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CLOUDFLARE_ACCOUNT_ID, R2_BUCKET_NAME)",
    );
  }
  const readKey = async (key: string): Promise<unknown> => {
    const etag = await client.headEtag(key);
    if (etag === null) throw new Error(`${key} missing in reports bucket`);
    return JSON.parse(await client.file(key).text()) as unknown;
  };
  const profilesDoc = (await readKey("customer-profiles/latest.json")) as {
    profiles?: unknown;
  };
  const profiles = Array.isArray(profilesDoc.profiles)
    ? (profilesDoc.profiles as GraphProfileLike[])
    : [];
  const treeDoc = (await readKey("agent-tree/latest.json")) as {
    nodes?: GraphTreeNodes;
  };
  const treeNodes = (treeDoc.nodes ?? treeDoc) as GraphTreeNodes;
  return { profiles, treeNodes };
}

export interface TimingRingPair {
  readonly customerA: string;
  readonly customerB: string;
  readonly coHits?: number;
  readonly avgDeltaSec?: number | null;
  readonly totalStakeUsd?: number | null;
  readonly sampleRotNums?: readonly number[];
}

/** Deduplicated timing_ring edges from DO pairs (canonical custA<custB). */
export function buildTimingRingEdges(
  pairs: readonly TimingRingPair[],
): CustomerPatternEdge[] {
  const seen = new Set<string>();
  const edges: CustomerPatternEdge[] = [];
  for (const p of pairs) {
    const a = String(p.customerA ?? "").trim();
    const b = String(p.customerB ?? "").trim();
    if (a === "" || b === "" || a === b) continue;
    const [src, dst] = a < b ? [a, b] : [b, a];
    const key = `${src}\u0000${dst}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ src: `cust:${src}`, rel: "timing_ring", dst: `cust:${dst}` });
  }
  return edges.sort(cmpEdge);
}

/** Dedicated stable artifact(s) for timing edges: timing-rings.json, <=200 edges each. */
export function buildTimingRingsChunks(
  pairs: readonly TimingRingPair[],
  generatedAt: string,
): GraphSyncChunk[] {
  const edges = buildTimingRingEdges(pairs);
  const chunks: GraphSyncChunk[] = [];
  for (let i = 0; i < edges.length; i += SEARCH_GRAPH_MAX_EDGES) {
    const slice = edges.slice(i, i + SEARCH_GRAPH_MAX_EDGES);
    const suffix = chunks.length === 0 ? "" : `-${chunks.length + 1}`;
    const body = JSON.stringify({
      schemaVersion: 1,
      generatedAt,
      kind: "timing-rings",
      edges: slice,
    });
    if (
      new TextEncoder().encode(body).byteLength > SEARCH_GRAPH_MAX_BODY_BYTES
    ) {
      throw new Error(
        "ERR_GRAPH_SYNC_BODY_TOO_LARGE: timing-rings chunk exceeds 512KiB",
      );
    }
    chunks.push({
      id: `customer-patterns/timing-rings${suffix}`,
      r2Key: `${SEARCH_GRAPH_KEY_PREFIX}timing-rings${suffix}.json`,
      kind: "customer-patterns-timing",
      title: `Customer timing-ring pairs${suffix}`,
      body,
      tags: ["customer-patterns", "timing-rings"],
      edges: slice,
    });
  }
  return chunks;
}

export async function resolveLedgerToken(): Promise<string | null> {
  const fromEnv = process.env["LEDGER_WRITE_TOKEN"]?.trim();
  if (fromEnv) return fromEnv;
  try {
    const fromKeychain = await getSecretBounded(
      Bun.secrets,
      { service: "bookdeskops-mcp", name: "LEDGER_WRITE_TOKEN" },
      5_000,
    );
    const trimmed = fromKeychain?.trim() ?? "";
    return trimmed === "" ? null : trimmed;
  } catch {
    // ignore: callers treat null as unavailable and report a fixed error without credential details.
    return null;
  }
}

/**
 * Fetch timing-ring pairs from BookLedgerDO via its bearer-gated internal
 * endpoint. Throws on any non-ok/unparseable response (callers fail-soft).
 */
export async function fetchTimingRingPairs(opts: {
  readonly token: string;
  readonly endpoint?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<TimingRingPair[]> {
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(
    opts.endpoint ??
      "https://mcp.bookdeskops.com/_internal/ledger/timing-rings",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.token}`,
      },
      body: JSON.stringify({
        windowSec: 15,
        minCoOccurrences: 3,
        sinceDays: 7,
        limit: 50,
      }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `timing-rings fetch failed HTTP ${res.status}: ${text.slice(0, 200)}`,
    );
  }
  let json: { ok?: unknown; pairs?: TimingRingPair[] } | null = null;
  try {
    json = JSON.parse(text) as { ok?: unknown; pairs?: TimingRingPair[] };
  } catch {
    json = null;
  }
  if (json === null || json.ok !== true || !Array.isArray(json.pairs)) {
    throw new Error(
      `timing-rings not acknowledged (HTTP ${res.status}, possible Access HTML intercept): ${text.slice(0, 200)}`,
    );
  }
  return json.pairs;
}

export async function syncCustomerPatternsToGraph(
  snapshot: CustomerPatternsSnapshot,
  opts: {
    readonly token: string;
    readonly endpoint?: string;
    readonly fetchImpl?: typeof fetch;
    /** Full-roster R2 profiles; when present, edges union with snapshot edges. */
    readonly profiles?: readonly GraphProfileLike[];
    readonly treeNodes?: GraphTreeNodes | null;
    /** Extra pre-built chunks appended after the main graph chunks. */
    readonly extraChunks?: readonly GraphSyncChunk[];
  },
): Promise<{
  readonly edges: number;
  readonly chunks: number;
  readonly chunkKeys: readonly string[];
  readonly failures: readonly {
    readonly batch: number;
    readonly error: string;
  }[];
}> {
  const edges =
    opts.profiles !== undefined
      ? buildGraphEdgesFromSources(
          snapshot,
          opts.profiles,
          opts.treeNodes ?? null,
        )
      : buildCustomerPatternEdges(snapshot);
  const chunks = [
    ...buildGraphSyncChunks(snapshot, edges),
    ...(opts.extraChunks ?? []),
  ];
  const doFetch = opts.fetchImpl ?? fetch;
  const endpoint = opts.endpoint ?? SEARCH_GRAPH_MCP_URL;
  const failures: { batch: number; error: string }[] = [];

  for (const [index, chunk] of chunks.entries()) {
    try {
      const res = await doFetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${opts.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: index + 1,
          method: "tools/call",
          params: {
            name: "artifact_ingest",
            arguments: {
              id: chunk.id,
              r2Key: chunk.r2Key,
              kind: chunk.kind,
              title: chunk.title,
              body: chunk.body,
              tags: chunk.tags,
              edges: chunk.edges,
            },
          },
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      if (!res.ok) {
        failures.push({ batch: index, error: `HTTP ${res.status}` });
        continue;
      }
      const json = parseMcpJsonRpcText(text) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
        error?: { message?: string };
      } | null;
      if (json === null) {
        // HTTP 200 with an unparseable body (e.g. an Access sign-in page
        // intercepting the path) must never count as a synced chunk.
        failures.push({
          batch: index,
          error: `unparseable response (HTTP ${res.status}, possible Access HTML intercept): ${text.slice(0, 200)}`,
        });
      } else if (!json.result && !json.error) {
        failures.push({
          batch: index,
          error: `missing JSON-RPC result (HTTP ${res.status})`,
        });
      } else if (json?.error) {
        failures.push({
          batch: index,
          error: String(json.error.message ?? "JSON-RPC error").slice(0, 300),
        });
      } else if (json?.result?.isError) {
        failures.push({
          batch: index,
          error: String(json.result.content?.[0]?.text ?? "tool error").slice(
            0,
            300,
          ),
        });
      }
    } catch (err) {
      failures.push({
        batch: index,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
    }
  }
  return {
    edges:
      edges.length +
      (opts.extraChunks ?? []).reduce((a, c) => a + c.edges.length, 0),
    chunks: chunks.length,
    chunkKeys: chunks.map((c) => c.r2Key),
    failures,
  };
}

export interface GraphArtifactClientLike {
  list(input: { readonly prefix?: string; readonly limit?: number }): Promise<{
    /** Bun S3Client shape. */
    readonly contents?: readonly { readonly key: string }[] | null;
    /** Generic shape used by test fakes. */
    readonly objects?: readonly { readonly key: string }[] | null;
    readonly truncated?: boolean;
    readonly isTruncated?: boolean;
  }>;
  delete(key: string): Promise<void>;
}

/**
 * Delete stale search-graph/customer-patterns/ artifacts not in the current
 * chunk set. The graph DO has no artifact-delete tool, so its object rows
 * for deleted payloads remain as tombstones (edges are keyed independently
 * by (src, rel, dst) and are unaffected). Fail-soft per key.
 */
export async function pruneStaleGraphArtifacts(
  client: GraphArtifactClientLike,
  keepKeys: ReadonlySet<string>,
  opts: { readonly dryRun?: boolean } = {},
): Promise<{
  readonly listed: number;
  readonly stale: readonly string[];
  readonly deleted: number;
  readonly failures: readonly {
    readonly key: string;
    readonly error: string;
  }[];
  readonly truncated: boolean;
}> {
  const listedResult = await client.list({
    prefix: SEARCH_GRAPH_KEY_PREFIX,
    limit: 1000,
  });
  const objects = listedResult.contents ?? listedResult.objects ?? [];
  const truncated = Boolean(listedResult.truncated || listedResult.isTruncated);
  const stale = objects
    .map((o) => o.key)
    .filter((key) => !keepKeys.has(key))
    .sort();
  if (truncated || opts.dryRun === true) {
    return {
      listed: objects.length,
      stale,
      deleted: 0,
      failures: [],
      truncated,
    };
  }
  const failures: { key: string; error: string }[] = [];
  let deleted = 0;
  for (const key of stale) {
    try {
      await client.delete(key);
      deleted += 1;
    } catch (err) {
      failures.push({
        key,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
    }
  }
  return { listed: objects.length, stale, deleted, failures, truncated };
}

export async function publishCustomerPatterns(opts: {
  readonly windowDays: number;
  readonly dryRun: boolean;
}): Promise<{
  readonly snapshot: CustomerPatternsSnapshot;
  readonly bytes: number;
  readonly writeId: string | null;
  readonly etagBefore: string | null;
}> {
  const sources = await loadCustomerPatternSources();
  const snapshot = buildCustomerPatternsSnapshot(sources, {
    windowDays: opts.windowDays,
    generatedAt: new Date().toISOString(),
  });
  assertNoRawPii(snapshot);
  const data = JSON.stringify(snapshot);
  const bytes = new TextEncoder().encode(data).byteLength;

  if (opts.dryRun) {
    return { snapshot, bytes, writeId: null, etagBefore: null };
  }

  const client = await R2S3Client.fromEnvOrSecrets();
  if (client === null) {
    throw new Error(
      "[R2_CREDENTIALS_MISSING] no R2 credentials resolved (env names: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CLOUDFLARE_ACCOUNT_ID, R2_BUCKET_NAME); inject via ./bin/dx exec --with r2",
    );
  }
  const etagBefore = await client.headEtag(CUSTOMER_PATTERNS_KEY);
  const writeId = crypto.randomUUID();
  try {
    await client.writeWithMetadata(CUSTOMER_PATTERNS_KEY, data, {
      type: "application/json",
      cacheControl: "no-store",
      metadata: { "write-id": writeId, "schema-version": "1", pii: "none" },
      ...(etagBefore === null ? { ifNoneMatch: "*" } : { ifMatch: etagBefore }),
      retry: 0,
    });
  } catch (err) {
    if (err instanceof R2PreconditionFailedError) {
      throw new Error(
        `ERR_R2_MANIFEST_CAS_REJECTED: ${CUSTOMER_PATTERNS_KEY} changed concurrently (zero rebases); re-run the publisher`,
        { cause: err },
      );
    }
    throw err;
  }
  return { snapshot, bytes, writeId, etagBefore };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const syncGraph = args.includes("--sync-graph");
  const windowArg = args.find((a) => a.startsWith("--window-days"));
  const windowDaysRaw = windowArg?.includes("=")
    ? windowArg.split("=")[1]
    : undefined;
  const windowDays = windowDaysRaw !== undefined ? Number(windowDaysRaw) : 30;
  if (!Number.isInteger(windowDays) || windowDays <= 0) {
    console.error("error: --window-days must be a positive integer");
    process.exit(2);
  }
  try {
    const result = await publishCustomerPatterns({ windowDays, dryRun });

    // Optional graph sync runs strictly after the R2 CAS publish and is
    // fail-soft: a sync failure warns (structured) and never rolls back R2.
    let graphSync: unknown = null;
    if (syncGraph) {
      // Re-source the full roster + hierarchy from R2 (fail-soft to
      // snapshot-only edges). graphGroupOf in chunking still keys off the
      // snapshot rows; profile-only customers batch under their agent.
      let graphSources: Awaited<
        ReturnType<typeof fetchGraphSourcesFromR2>
      > | null = null;
      let graphSourcesWarning: string | null = null;
      try {
        graphSources = await fetchGraphSourcesFromR2();
      } catch (err) {
        graphSourcesWarning = (
          err instanceof Error ? err.message : String(err)
        ).slice(0, 300);
        console.error(
          JSON.stringify({
            event: "customer_patterns_graph_sync_warning",
            stage: "r2-source-fetch",
            error: graphSourcesWarning,
          }),
        );
      }
      if (dryRun) {
        const edges =
          graphSources !== null
            ? buildGraphEdgesFromSources(
                result.snapshot,
                graphSources.profiles,
                graphSources.treeNodes,
              )
            : buildCustomerPatternEdges(result.snapshot);
        const chunks = buildGraphSyncChunks(result.snapshot, edges);
        let stalePreview: unknown = null;
        try {
          const pruneClient = await R2S3Client.fromEnvOrSecrets();
          if (pruneClient !== null) {
            const preview = await pruneStaleGraphArtifacts(
              pruneClient,
              new Set(chunks.map((c) => c.r2Key)),
              { dryRun: true },
            );
            stalePreview = {
              listed: preview.listed,
              staleCount: preview.stale.length,
              truncated: preview.truncated,
            };
          }
        } catch {
          stalePreview = null;
        }
        graphSync = {
          mode: "dry-run",
          edges: edges.length,
          chunks: chunks.length,
          maxEdgesPerChunk: Math.max(0, ...chunks.map((c) => c.edges.length)),
          profilesFromR2: graphSources?.profiles.length ?? null,
          sourcesWarning: graphSourcesWarning,
          staleArtifactsPreview: stalePreview,
        };
      } else {
        try {
          const token = await resolveSearchMcpToken();
          if (token === null) {
            throw new Error(
              "SEARCH_MCP_TOKEN unresolved (env SEARCH_MCP_TOKEN unset and Bun.secrets bookdeskops-search-graph/SEARCH_MCP_TOKEN unavailable)",
            );
          }
          // Timing-ring feed (fail-soft): pairs from BookLedgerDO become a
          // dedicated stable artifact; failure never blocks the main sync.
          let timingChunks: GraphSyncChunk[] = [];
          let timingInfo: Record<string, unknown> = { pairs: 0, edges: 0 };
          try {
            const ledgerToken = await resolveLedgerToken();
            if (ledgerToken === null)
              throw new Error("LEDGER_WRITE_TOKEN unresolved");
            const pairs = await fetchTimingRingPairs({ token: ledgerToken });
            timingChunks = buildTimingRingsChunks(
              pairs,
              result.snapshot.generatedAt,
            );
            timingInfo = {
              pairs: pairs.length,
              edges: timingChunks.reduce((a, c) => a + c.edges.length, 0),
            };
          } catch (err) {
            timingInfo = {
              pairs: 0,
              edges: 0,
              error: (err instanceof Error ? err.message : String(err)).slice(
                0,
                300,
              ),
            };
            console.error(
              JSON.stringify({
                event: "customer_patterns_timing_rings_warning",
                error: (err instanceof Error ? err.message : String(err)).slice(
                  0,
                  300,
                ),
              }),
            );
          }
          const synced = await syncCustomerPatternsToGraph(result.snapshot, {
            token,
            ...(graphSources !== null
              ? {
                  profiles: graphSources.profiles,
                  treeNodes: graphSources.treeNodes,
                }
              : {}),
            ...(timingChunks.length > 0 ? { extraChunks: timingChunks } : {}),
          });
          const { chunkKeys, ...syncedCounts } = synced;
          graphSync = { ...syncedCounts, timingRings: timingInfo };
          if (synced.failures.length === 0) {
            // Prune stale artifacts only after a fully successful sync.
            try {
              const pruneClient = await R2S3Client.fromEnvOrSecrets();
              if (pruneClient !== null) {
                const pruneResult = await pruneStaleGraphArtifacts(
                  pruneClient,
                  new Set(chunkKeys),
                );
                graphSync = {
                  ...syncedCounts,
                  timingRings: timingInfo,
                  prune: pruneResult,
                };
                if (pruneResult.failures.length > 0) {
                  console.error(
                    JSON.stringify({
                      event: "customer_patterns_graph_prune_warning",
                      failures: pruneResult.failures.length,
                      first: pruneResult.failures[0] ?? null,
                    }),
                  );
                }
              }
            } catch (err) {
              console.error(
                JSON.stringify({
                  event: "customer_patterns_graph_prune_warning",
                  error: String(err instanceof Error ? err.message : err).slice(
                    0,
                    300,
                  ),
                }),
              );
            }
          }
          if (synced.failures.length > 0) {
            console.error(
              JSON.stringify({
                event: "customer_patterns_graph_sync_warning",
                failures: synced.failures.length,
                first: synced.failures[0] ?? null,
              }),
            );
          }
        } catch (err) {
          graphSync = {
            error: err instanceof Error ? err.message : String(err),
          };
          console.error(
            JSON.stringify({
              event: "customer_patterns_graph_sync_warning",
              error: String(err instanceof Error ? err.message : err).slice(
                0,
                300,
              ),
            }),
          );
        }
      }
    }

    const venueCounts: Record<string, number> = {};
    for (const row of result.snapshot.rows) {
      for (const v of row.venues) venueCounts[v] = (venueCounts[v] ?? 0) + 1;
    }
    console.log(
      JSON.stringify(
        {
          mode: dryRun ? "dry-run" : "publish",
          key: CUSTOMER_PATTERNS_KEY,
          bytes: result.bytes,
          rowCount: result.snapshot.rowCount,
          windowDays: result.snapshot.windowDays,
          generatedAt: result.snapshot.generatedAt,
          venues: venueCounts,
          writeId: result.writeId,
          etagBefore: result.etagBefore,
          graphSync,
        },
        null,
        2,
      ),
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
