import { z } from "zod";
import type { LiveBetGame } from "./live_bets.ts";

const integer = z.number().int().safe();
const teamSchema = z
  .object({
    name: z.string(),
    shortName: z.string(),
    score: z.number().finite(),
    logo: z.string().nullable(),
    logoUrl: z.string().nullable(),
    rotationNumber: integer.nullable(),
  })
  .strip();
const gameSchema = z
  .object({
    hierarchy: z.never().optional(),
    ticketNumber: z.string(),
    wagerNumber: z.string(),
    ticketKey: z.string(),
    agent: z
      .object({
        key: z.string(),
        id: z.string(),
        level: integer.nullable(),
        agentType: z.string().nullable(),
      })
      .strip(),
    customerID: z.string(),
    status: z.string(),
    sport: z.string(),
    subSport: z.string(),
    period: z.string(),
    wagerType: z.string(),
    picks: integer.nonnegative(),
    description: z.string(),
    chosenTeam: z.string().nullable(),
    wagered: integer,
    toWin: integer,
    gameDateTime: z.string().nullable(),
    acceptedAt: z.string().nullable(),
    team1: teamSchema,
    team2: teamSchema,
  })
  .strip();
const liveSchema = z.object({
  schemaVersion: z.literal(1),
  capturedAt: z.string(),
  dataSource: z.string().startsWith("capture:"),
  operation: z.literal("/cloud/api/Report/Pending"),
  pendingCount: integer.nonnegative(),
  games: z.array(gameSchema).max(10_000),
  _meta: z.object({
    live: z.literal(true),
    complete: z.boolean(),
    totalCount: integer.nonnegative(),
    returnedCount: integer.nonnegative(),
  }),
});
const indexSchema = z.object({
  schemaVersion: z.literal(1),
  observedAt: z.string(),
  agentCount: integer.positive(),
  agents: z.record(
    z.string(),
    z.object({
      i: z.string().min(1),
      l: integer.positive(),
      t: z.string().min(1),
      s: integer.nonnegative(),
    }),
  ),
});
const treeSchema = z.object({
  schemaVersion: z.literal(1),
  observedAt: z.string(),
  agentCount: integer.positive(),
  collisions: z.literal(0),
  roots: z.array(z.string()).min(1),
  nodes: z.record(
    z.string(),
    z.object({
      l: integer.positive(),
      p: z.string().nullable(),
      t: z.string().min(1),
    }),
  ),
});

export interface LiveBetHierarchy {
  readonly matched: boolean;
  readonly level: number | null;
  readonly parent: string | null;
  readonly root: string | null;
}

/** JSON wire fields corresponding to LiveBetGame's internal branded identities. */
export type LiveBetEnrichmentGame = Omit<
  LiveBetGame,
  "ticketKey" | "customerID" | "agent"
> & {
  readonly ticketKey: string;
  readonly customerID: string;
  readonly agent: Omit<LiveBetGame["agent"], "key"> & { readonly key: string };
  readonly hierarchy: LiveBetHierarchy;
};

/** Preserve known row fields; strip unknown properties at each boundary. No I/O. */
export function buildLiveBetEnrichment(
  live: unknown,
  index: unknown,
  tree: unknown,
  now: number,
) {
  function rejectEnrichment(reason: string): never {
    throw new Error(`ERR_LIVE_BET_ENRICHMENT_${reason}`);
  }
  try {
    if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime()))
      rejectEnrichment("CLOCK");
    const capture = liveSchema.parse(live);
    const directory = indexSchema.parse(index);
    const hierarchy = treeSchema.parse(tree);
    const captureTime = Date.parse(capture.capturedAt);
    const directoryTime = Date.parse(directory.observedAt);
    if (
      !Number.isFinite(captureTime) ||
      captureTime > now ||
      now - captureTime > 300_000
    )
      rejectEnrichment("LIVE_TIMESTAMP");
    if (
      directory.observedAt !== hierarchy.observedAt ||
      !Number.isFinite(directoryTime) ||
      directoryTime > now ||
      now - directoryTime > 86_400_000
    )
      rejectEnrichment("DIRECTORY_TIMESTAMP");
    const rowCount = capture.games.length;
    if (
      capture.pendingCount !== rowCount ||
      capture._meta.returnedCount !== rowCount ||
      capture._meta.totalCount < rowCount ||
      (capture._meta.complete && capture._meta.totalCount !== rowCount)
    )
      rejectEnrichment("LIVE_COUNTS");
    const keys = Object.keys(directory.agents);
    if (
      keys.length !== directory.agentCount ||
      Object.keys(hierarchy.nodes).length !== hierarchy.agentCount ||
      hierarchy.agentCount !== directory.agentCount
    )
      rejectEnrichment("DIRECTORY_COUNTS");
    const expectedRoots = new Set(hierarchy.roots);
    if (expectedRoots.size !== hierarchy.roots.length)
      rejectEnrichment("DUPLICATE_ROOT");
    const rootsById = new Map<string, string>();
    let roots = 0;
    for (const key of keys) {
      const agent = directory.agents[key]!;
      const node = hierarchy.nodes[key];
      if (
        key !== key.trim().toUpperCase() ||
        !key ||
        agent.i.trim().toUpperCase() !== key ||
        !node ||
        node.l !== agent.l ||
        node.t !== agent.t
      )
        rejectEnrichment("DIRECTORY_JOIN");
      if (node.p === null) {
        roots++;
        if (node.l !== 1 || !expectedRoots.has(key))
          rejectEnrichment("ROOT_MEMBERSHIP");
      } else {
        const parent = hierarchy.nodes[node.p];
        if (!parent || parent.l !== node.l - 1 || expectedRoots.has(key))
          rejectEnrichment("PARENT");
      }
      const visited = new Set<string>();
      let cursor = key;
      for (;;) {
        if (visited.has(cursor)) rejectEnrichment("CYCLE");
        visited.add(cursor);
        const current = hierarchy.nodes[cursor];
        if (!current) rejectEnrichment("PARENT");
        if (current.p === null) {
          rootsById.set(key, cursor);
          break;
        }
        cursor = current.p;
      }
    }
    if (roots !== expectedRoots.size) rejectEnrichment("ROOT_MEMBERSHIP");
    let matchedCount = 0;
    const games: LiveBetEnrichmentGame[] = capture.games.map((game) => {
      const key = game.agent.id.trim().toUpperCase();
      const node = Object.hasOwn(hierarchy.nodes, key)
        ? hierarchy.nodes[key]
        : undefined;
      if (node) matchedCount++;
      const enrichment: LiveBetHierarchy = node
        ? {
            matched: true,
            level: node.l,
            parent: node.p,
            root: rootsById.get(key)!,
          }
        : { matched: false, level: null, parent: null, root: null };
      return { ...game, hierarchy: enrichment };
    });
    return {
      schemaVersion: 1 as const,
      kind: "live-bets-enriched" as const,
      capturedAt: capture.capturedAt,
      directoryObservedAt: directory.observedAt,
      generatedAt: new Date(now).toISOString(),
      rowCount,
      matchedCount,
      unmatchedCount: rowCount - matchedCount,
      totalOpen: capture._meta.totalCount,
      complete: capture._meta.complete,
      games,
    };
  } catch (error) {
    if (
      error instanceof Error &&
      /^ERR_LIVE_BET_ENRICHMENT_[A-Z_]+$/.test(error.message)
    )
      throw error;
  }
  // Do not propagate parser details containing private source fields.
  return rejectEnrichment("INVALID_INPUT");
}
