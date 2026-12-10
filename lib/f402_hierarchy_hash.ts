/**
 * Hierarchy hashes — async SHA-256 hex via `Bun.CryptoHasher.hash`.
 * The Promise return stays so callers that await these helpers are unchanged.
 * Measured on Bun 1.4.5: hex output matches `crypto.subtle.digest("SHA-256")`.
 */

import type { ListAgentsByAgentEnvelope } from "./f402_list_agents_by_agent.ts";
import { normalizeAgentTreeGeneralRows } from "./f402_list_agents_by_agent.ts";

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(value, stableReplacer)}\n`;
}

function stableReplacer(_key: string, val: unknown): unknown {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map((item) => item);
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}

export async function sha256Hex(
  data: Uint8Array<ArrayBuffer> | string,
): Promise<string> {
  return Bun.CryptoHasher.hash("sha256", data, "hex");
}

/** Short fingerprint for pre-dedupe (first 8 bytes of SHA-256). */
export async function fastBodyFingerprint(
  body: Uint8Array<ArrayBuffer>,
): Promise<string> {
  return Bun.CryptoHasher.hash("sha256", body, "hex").slice(0, 16);
}

export async function envelopeTreeHash(
  envelope: ListAgentsByAgentEnvelope,
): Promise<string> {
  const tree = normalizeAgentTreeGeneralRows(envelope.GENERAL);
  return sha256Hex(stableStringify(tree));
}
