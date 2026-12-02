/**
 * @file f402_agent_id.test.ts
 * @description `F402_AGENT_ID` trim + uppercase, and the shared helpers that now apply it. Every
 * case passes a synthetic id through an explicit option or injected `env` map; the real
 * `Bun.env.F402_AGENT_ID` is never read or written here.
 */

import { describe, expect, test } from "bun:test";

import {
  firstF402AgentId,
  normalizeF402AgentId,
} from "../lib/f402_agent_id.ts";
import { fetchLiveBetTicker } from "../lib/f402_live_ticker.ts";
import { fetchF402Pending } from "../lib/f402_pending_fetch.ts";
import { resolveCaptureVars } from "../scripts/capture/ops.ts";

const SYNTHETIC_RAW = "  agent7x  ";
const SYNTHETIC = "AGENT7X";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("normalizeF402AgentId", () => {
  test("trims and uppercases", () => {
    expect(normalizeF402AgentId(SYNTHETIC_RAW)).toBe(SYNTHETIC);
    expect(normalizeF402AgentId("\tMixed_Case-1\n")).toBe("MIXED_CASE-1");
  });

  test("missing or blank is empty", () => {
    expect(normalizeF402AgentId(undefined)).toBe("");
    expect(normalizeF402AgentId(null)).toBe("");
    expect(normalizeF402AgentId("   ")).toBe("");
  });

  test("firstF402AgentId skips blanks and normalizes the winner", () => {
    expect(firstF402AgentId(undefined, "  ", SYNTHETIC_RAW, "OTHER")).toBe(
      SYNTHETIC,
    );
    expect(firstF402AgentId(undefined, null, " ")).toBeNull();
    expect(firstF402AgentId()).toBeNull();
  });
});

describe("normalization sites", () => {
  test("fetchLiveBetTicker: explicit agentId", async () => {
    let body = "";
    const result = await fetchLiveBetTicker({
      agentId: SYNTHETIC_RAW,
      session: null,
      env: {},
      fetchImpl: async (_url, init) => {
        body = String(init?.body ?? "");
        return jsonResponse({ LIST: [] });
      },
    });
    expect(result.agentId).toBe(SYNTHETIC);
    expect(new URLSearchParams(body).get("agentID")).toBe(SYNTHETIC);
  });

  test("fetchLiveBetTicker: injected env F402_AGENT_ID", async () => {
    let body = "";
    const result = await fetchLiveBetTicker({
      session: null,
      env: { F402_AGENT_ID: SYNTHETIC_RAW },
      fetchImpl: async (_url, init) => {
        body = String(init?.body ?? "");
        return jsonResponse({ LIST: [] });
      },
    });
    expect(result.agentId).toBe(SYNTHETIC);
    expect(new URLSearchParams(body).get("agentOwner")).toBe(SYNTHETIC);
  });

  test("fetchF402Pending: explicit agentId", async () => {
    let sent: Record<string, unknown> = {};
    await fetchF402Pending({
      token: "t".repeat(24),
      date: "2026-12-02",
      baseUrl: "https://fantasy402.invalid",
      agentId: SYNTHETIC_RAW,
      agentOwner: "OWNER1",
      fetchImpl: async (_input, init) => {
        sent = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        return jsonResponse({ LIST: [] });
      },
    });
    expect(sent["agentID"]).toBe(SYNTHETIC);
  });

  test("resolveCaptureVars: injected env F402_AGENT_ID", () => {
    const vars = resolveCaptureVars(
      { F402_AGENT_ID: SYNTHETIC_RAW },
      new Date("2026-12-02T12:00:00.000Z"),
    );
    expect(vars.agentID).toBe(SYNTHETIC);
    expect(resolveCaptureVars({}, new Date()).agentID).toBe("");
  });
});
