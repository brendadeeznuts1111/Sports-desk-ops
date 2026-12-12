import { parseListAgentsByAgentWireText } from "./f402_list_agents_wire_boundary.ts";
import { parsePortalGeneralRows } from "./f402_portal_hierarchy_oracle.ts";

/**
 * Build the published directory v1 contract from an ordered, freshly acquired subtree.
 * Keys are AgentID, not Login. Every depth is retained; the portal's level-12 graph
 * projection is a separate contract. Performs no network, logging or disk writes.
 */
export async function buildAgentDirectoryFeed(
  envelopeText: string,
  rootAgentId: string,
  observedAt: string,
): Promise<{
  tree: string;
  index: string;
  agentCount: number;
  rootCount: number;
}> {
  function rejectDirectory(reason: string): never {
    throw new Error(`ERR_AGENT_DIRECTORY_${reason}`);
  }
  if (!rootAgentId.trim()) rejectDirectory("OWNER_REQUIRED");
  const observedTime = Date.parse(observedAt);
  if (!Number.isFinite(observedTime) || observedTime > Date.now())
    rejectDirectory("OBSERVATION_TIME");
  try {
    const envelope = parseListAgentsByAgentWireText(envelopeText);
    const rows = parsePortalGeneralRows(envelope.GENERAL);
    if (!rows.length || rows.length > 10_000) rejectDirectory("ROW_COUNT");
    const agents: Record<
      string,
      { i: string; l: number; t: string; s: number }
    > = Object.create(null);
    const nodes: Record<string, { l: number; p: string | null; t: string }> =
      Object.create(null);
    const roots: string[] = [];
    const ancestors: string[] = [];
    for (const row of rows) {
      const originalId = row.AgentID.trim();
      const id = originalId.toUpperCase();
      if (!id || !row.Login.trim() || !row.AgentType.trim())
        rejectDirectory("IDENTITY");
      if (!Number.isSafeInteger(row.Level) || row.Level < 1)
        rejectDirectory("LEVEL");
      if (
        typeof row.SeqNumber !== "number" ||
        !Number.isSafeInteger(row.SeqNumber) ||
        row.SeqNumber < 0
      )
        rejectDirectory("SEQUENCE");
      if (Object.hasOwn(agents, id)) rejectDirectory("DUPLICATE_ID");
      // A preorder traversal can descend by exactly one level, or return to any ancestor.
      if (row.Level > ancestors.length + 1) rejectDirectory("LEVEL_JUMP");
      ancestors.length = row.Level - 1;
      const parent = row.Level === 1 ? null : ancestors[row.Level - 2];
      if (
        parent === undefined ||
        (parent !== null && !Object.hasOwn(nodes, parent))
      )
        rejectDirectory("DANGLING_PARENT");
      if (parent === null) roots.push(id);
      nodes[id] = { l: row.Level, p: parent, t: row.AgentType };
      agents[id] = {
        i: originalId,
        l: row.Level,
        t: row.AgentType,
        s: row.SeqNumber,
      };
      ancestors.push(id);
    }
    // Parents are already emitted unique identities: forward edges and cycles are impossible.
    const agentCount = Object.keys(nodes).length;
    if (
      !roots.length ||
      agentCount !== rows.length ||
      Object.keys(agents).length !== agentCount
    )
      rejectDirectory("COUNT_MISMATCH");
    const provenance = {
      schemaVersion: 1,
      source: "getListAgenstByAgent",
      observedAt,
      generatedAt: new Date().toISOString(),
    };
    return {
      tree: JSON.stringify({
        ...provenance,
        agentCount,
        roots,
        collisions: 0,
        nodes,
      }),
      index: JSON.stringify({ ...provenance, agentCount, agents }),
      agentCount,
      rootCount: roots.length,
    };
  } catch (error) {
    // Parser failures can contain wire values. Return only locally defined fault codes.
    if (
      error instanceof Error &&
      /^ERR_AGENT_DIRECTORY_[A-Z_]+$/.test(error.message)
    )
      throw error;
  }
  return rejectDirectory("INVALID_ENVELOPE");
}
