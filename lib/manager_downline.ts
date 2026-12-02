/**
 * @file lib/manager_downline.ts
 * @description Explicit downline agent resolution for agent-scoped Manager Tools pulls.
 *
 * The Manager Tools `agent` filter (on `getBetReport` and the reports) matches ONE exact agent
 * code and does NOT roll up sub-agents (observed in the Manager Tools UI, issue #304). A pull for
 * an office therefore has to resolve the current child agents and query each code explicitly.
 *
 * The agent tree comes from a configured read-only source (an injected loader, or a JSON file
 * named by `GSLIVE_DOWNLINE_PATH`), is cached in memory with `fetchedAt`/`cachedAtMs`, and is
 * reloaded only when the cache is missing or older than the TTL. No agent code lives in source.
 */

import { z } from "zod";

import { buildGsLiveGetBetReportPayload } from "./gslive_manager_watchlist.ts";

export const DOWNLINE_PATH_ENV = "GSLIVE_DOWNLINE_PATH" as const;
export const DEFAULT_DOWNLINE_TTL_MS = 5 * 60 * 1000;

const agentCodeSchema = z
  .string()
  .trim()
  .min(1)
  .transform((code) => code.toUpperCase());

/** One edge of the agent tree: an exact agent code and its direct parent (null at the root). */
export const downlineEdgeSchema = z.object({
  agentCode: agentCodeSchema,
  parentAgentCode: agentCodeSchema.nullable(),
});

export const downlineSourceSchema = z.union([
  z.array(downlineEdgeSchema).min(1),
  z.object({ agents: z.array(downlineEdgeSchema).min(1) }),
]);

export type DownlineEdge = z.output<typeof downlineEdgeSchema>;

export type DownlineSourceErrorReason =
  | "not_configured"
  | "unreadable"
  | "invalid_json"
  | "invalid_shape"
  | "loader_failed"
  | "unknown_agent";

export class DownlineSourceError extends Error {
  override readonly name = "DownlineSourceError";
  readonly reason: DownlineSourceErrorReason;
  constructor(reason: DownlineSourceErrorReason, detail: string) {
    super(`downline source: ${reason} — ${detail}`);
    this.reason = reason;
  }
}

/** Read-only loader returning the raw downline document (parsed JSON). */
export type DownlineLoader = () => unknown;

export interface DownlineSnapshot {
  readonly edges: readonly DownlineEdge[];
  readonly fetchedAt: string;
  readonly cachedAtMs: number;
}

export interface DownlineResolver {
  /** Exact codes for `parentAgentCode` and every descendant, parent first, then sorted. */
  resolve(
    parentAgentCode: string,
    options?: { readonly includeParent?: boolean },
  ): Promise<readonly string[]>;
  /** Current snapshot (loads when missing or stale). */
  snapshot(): Promise<DownlineSnapshot>;
  invalidate(): void;
}

/** Load the downline document from a JSON file (path option or `GSLIVE_DOWNLINE_PATH`). */
export function downlineJsonFileLoader(path?: string): DownlineLoader {
  return async () => {
    const resolved = path ?? Bun.env[DOWNLINE_PATH_ENV];
    if (resolved === undefined || resolved.trim() === "") {
      throw new DownlineSourceError(
        "not_configured",
        `set ${DOWNLINE_PATH_ENV} or pass a loader`,
      );
    }
    const file = Bun.file(resolved);
    if (!(await file.exists())) {
      throw new DownlineSourceError("unreadable", `${resolved} does not exist`);
    }
    try {
      return await file.json();
    } catch {
      throw new DownlineSourceError(
        "invalid_json",
        `${resolved} is not valid JSON`,
      );
    }
  };
}

export function parseDownlineSource(raw: unknown): readonly DownlineEdge[] {
  const parsed = downlineSourceSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new DownlineSourceError(
      "invalid_shape",
      `${issue?.path.join(".") || "document"}: ${issue?.message ?? "invalid"}`,
    );
  }
  const edges = Array.isArray(parsed.data) ? parsed.data : parsed.data.agents;
  const seen = new Set<string>();
  for (const edge of edges) {
    if (seen.has(edge.agentCode)) {
      throw new DownlineSourceError(
        "invalid_shape",
        `agent code listed twice: ${edge.agentCode}`,
      );
    }
    seen.add(edge.agentCode);
  }
  return Object.freeze([...edges]);
}

export function createDownlineResolver(
  options: {
    readonly loader?: DownlineLoader;
    readonly ttlMs?: number;
    readonly now?: () => number;
  } = {},
): DownlineResolver {
  const loader = options.loader ?? downlineJsonFileLoader();
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_DOWNLINE_TTL_MS);
  const now = options.now ?? Date.now;
  let cached: DownlineSnapshot | null = null;
  let inflight: Promise<DownlineSnapshot> | null = null;

  async function load(): Promise<DownlineSnapshot> {
    let raw: unknown;
    try {
      raw = await loader();
    } catch (error) {
      if (error instanceof DownlineSourceError) throw error;
      throw new DownlineSourceError(
        "loader_failed",
        error instanceof Error ? error.message : String(error),
      );
    }
    const edges = parseDownlineSource(raw);
    const nowMs = now();
    return Object.freeze({
      edges,
      fetchedAt: new Date(nowMs).toISOString(),
      cachedAtMs: nowMs,
    });
  }

  async function snapshot(): Promise<DownlineSnapshot> {
    if (cached !== null && now() - cached.cachedAtMs < ttlMs) return cached;
    if (inflight === null) {
      inflight = load()
        .then((fresh) => {
          cached = fresh;
          return fresh;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return await inflight;
  }

  async function resolve(
    parentAgentCode: string,
    resolveOptions: { readonly includeParent?: boolean } = {},
  ): Promise<readonly string[]> {
    const parent = parentAgentCode.trim().toUpperCase();
    const { edges } = await snapshot();
    if (!edges.some((edge) => edge.agentCode === parent)) {
      throw new DownlineSourceError(
        "unknown_agent",
        `${parent} is not in the downline source`,
      );
    }
    const children = new Map<string, string[]>();
    for (const edge of edges) {
      if (edge.parentAgentCode === null) continue;
      const list = children.get(edge.parentAgentCode) ?? [];
      list.push(edge.agentCode);
      children.set(edge.parentAgentCode, list);
    }
    const visited = new Set<string>([parent]);
    const queue = [parent];
    while (queue.length > 0) {
      const code = queue.shift() as string;
      for (const child of children.get(code) ?? []) {
        if (visited.has(child)) continue; // cycle-safe
        visited.add(child);
        queue.push(child);
      }
    }
    visited.delete(parent);
    const descendants = [...visited].sort();
    return resolveOptions.includeParent === false
      ? descendants
      : [parent, ...descendants];
  }

  return {
    resolve,
    snapshot,
    invalidate() {
      cached = null;
    },
  };
}

export type BetReportPayload = ReturnType<
  typeof buildGsLiveGetBetReportPayload
>;

/**
 * One explicit `getBetReport` payload per exact agent code in the parent's downline.
 * Filters (`sId`, `period`, window, event) pass through unchanged; nothing narrows by default.
 */
export async function planDownlineBetReportQueries(
  parentAgentCode: string,
  resolver: DownlineResolver,
  base: Omit<
    Parameters<typeof buildGsLiveGetBetReportPayload>[0],
    "agentId"
  > = {},
): Promise<
  readonly { readonly agentCode: string; readonly payload: BetReportPayload }[]
> {
  const codes = await resolver.resolve(parentAgentCode);
  return codes.map((agentCode) => ({
    agentCode,
    payload: buildGsLiveGetBetReportPayload({ ...base, agentId: agentCode }),
  }));
}
