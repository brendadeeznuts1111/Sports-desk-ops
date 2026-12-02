/**
 * @file lib/f402_agent_id.ts
 * @description One normalization for Fantasy402 agent ids: trim, then uppercase.
 *
 * Fantasy402 agent logins are uppercase on the wire (`AgentIdentifier` in the branded types,
 * `packages/api` and the CLI already uppercase them). Pure: callers pass the raw value, typically
 * an explicit flag or an injected `env` map; this module never reads `Bun.env` itself.
 */

/** Trimmed, uppercased agent id; `""` for a missing or blank value. */
export function normalizeF402AgentId(raw: string | null | undefined): string {
  return (raw ?? "").trim().toUpperCase();
}

/** First non-blank candidate, normalized; `null` when every candidate is blank. */
export function firstF402AgentId(
  ...candidates: readonly (string | null | undefined)[]
): string | null {
  for (const candidate of candidates) {
    const agentId = normalizeF402AgentId(candidate);
    if (agentId !== "") return agentId;
  }
  return null;
}
