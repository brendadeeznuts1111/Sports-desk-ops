/**
 * @file tests/customer_drilldown_taxonomy.test.ts
 * @description Wager taxonomy and micro-market audit over the customer book sample:
 * the derived dimensions, the micro rule, per-customer scoping, and provenance that
 * says what was derived instead of implying a market observation.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadDeskToolDefinitions } from "../dsh-plugin/index.js";
import {
  runDeskTool,
  type DeskToolDefinition,
} from "../scripts/mcp_desk_server.ts";

const BOOK = [
  {
    customer_id: "CUST001",
    recent_tickets: [
      {
        wager_number: 1,
        league: "CFB",
        market: "SPREAD",
        selection: "HOME -3 (-110)",
        risk_usd: 1000,
        net_usd: 900,
        result: "WIN",
      },
      {
        wager_number: 2,
        league: "NBA",
        market: "TOTAL",
        selection: "1st half over 210 (-110)",
        risk_usd: 500,
        net_usd: -500,
        result: "LOSS",
      },
      {
        wager_number: 3,
        league: "MLB",
        market: "PLAYER PROP",
        selection: "Judge over 1.5 TB",
        risk_usd: 200,
        net_usd: 180,
        result: "WIN",
      },
    ],
  },
  {
    customer_id: "CUST002",
    recent_tickets: [
      {
        wager_number: 4,
        league: "NHL",
        market: "ALT LINE",
        selection: "Puck line -1.5 (+150)",
        risk_usd: 300,
        net_usd: 0,
        result: "PUSH",
      },
    ],
  },
];

interface TaxonomyResult {
  readonly available: boolean;
  readonly reason?: string;
  readonly scope?: {
    readonly kind: string;
    readonly customerId: string | null;
    readonly customers: number;
    readonly sampledTickets: number;
  };
  readonly dimensions?: Record<
    string,
    { key: string; tickets: number; customers: number; riskUsd: number }[]
  >;
  readonly microMarketAudit?: {
    readonly tickets: number;
    readonly sharePctOfSample: number | null;
    readonly customers: number;
    readonly riskUsd: number;
    readonly rule: string;
    readonly byMarketKind: { key: string }[];
  };
  readonly provenance?: {
    readonly sampleOnly: boolean;
    readonly fields: string[];
    readonly note: string;
  };
}

async function callTaxonomy(
  args: Readonly<Record<string, unknown>>,
): Promise<TaxonomyResult> {
  const dir = mkdtempSync(join(tmpdir(), "customer-taxonomy-"));
  try {
    // The plugin refuses a repoPath that is not a sportsdesk-ops checkout.
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "sportsdesk-ops", private: true }),
    );
    writeFileSync(
      join(dir, "enriched_customers_full.json"),
      JSON.stringify(BOOK),
    );
    const tools = loadDeskToolDefinitions({
      repoPath: dir,
    }) as DeskToolDefinition[];
    const tool = tools.find(
      (candidate) => candidate.name === "sportsdesk_customer",
    );
    if (tool === undefined) throw new Error("sportsdesk_customer is missing");
    const result = await runDeskTool(
      tool,
      { report: "taxonomy", ...args },
      5_000,
      dir,
    );
    const block = Array.isArray(result.content) ? result.content[0] : undefined;
    if (block === undefined || block.type !== "text") {
      throw new Error("expected a text tool result");
    }
    return JSON.parse(block.text) as TaxonomyResult;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("customer taxonomy report", () => {
  test("classifies the cohort sample and audits micro markets", async () => {
    const body = await callTaxonomy({});
    expect(body.available).toBe(true);
    expect(body.scope).toEqual({
      kind: "cohort",
      customerId: null,
      customers: 2,
      sampledTickets: 4,
    });
    expect(body.dimensions?.sport?.map((row) => row.key).sort()).toEqual([
      "baseball",
      "basketball",
      "football",
      "hockey",
    ]);
    expect(body.dimensions?.marketKind?.map((row) => row.key).sort()).toEqual([
      "alt_line",
      "prop",
      "spread",
      "total",
    ]);
    // 1st-half total, player prop, alternate line: three of four.
    expect(body.microMarketAudit?.tickets).toBe(3);
    expect(body.microMarketAudit?.sharePctOfSample).toBe(75);
    expect(body.microMarketAudit?.customers).toBe(2);
    expect(body.microMarketAudit?.riskUsd).toBe(1000);
    expect(body.microMarketAudit?.rule).toContain("not the full game");
  });

  test("scopes to one customer and reports the sample only", async () => {
    const body = await callTaxonomy({ customerId: "cust001" });
    expect(body.scope?.kind).toBe("customer");
    expect(body.scope?.customerId).toBe("cust001");
    expect(body.scope?.sampledTickets).toBe(3);
    expect(body.microMarketAudit?.tickets).toBe(2);
    expect(body.provenance?.sampleOnly).toBe(true);
    expect(body.provenance?.fields).toContain("selection");
    expect(body.provenance?.note).toContain("closing price");
  });

  test("an unknown customer is MISSING, not an empty taxonomy", async () => {
    const body = await callTaxonomy({ customerId: "NOPE" });
    expect(body.available).toBe(false);
    expect(body.reason).toBe("unknown_customer");
  });
});
