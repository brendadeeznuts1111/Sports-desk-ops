import { describe, expect, test } from "bun:test";

import { ledgerCustomerId } from "../lib/ledger_ids.ts";
import type { CustomerRow } from "../lib/customer_profile.ts";
import {
  assertNoRawPii,
  buildCustomerPatternEdges,
  buildCustomerPatternsSnapshot,
  buildGraphEdgesFromSources,
  buildGraphSyncChunks,
  buildTimingRingEdges,
  buildTimingRingsChunks,
  clampIpSubnet,
  fetchTimingRingPairs,
  pruneStaleGraphArtifacts,
  syncCustomerPatternsToGraph,
  type CustomerPatternsSnapshot,
} from "../scripts/publish_customer_patterns.ts";

const GENERATED_AT = "2026-12-11T17:00:00.000Z";

function liveRow(overrides: Partial<CustomerRow> = {}): CustomerRow {
  return {
    customer_id: "BG994450",
    provenance: "live-wagers",
    status: "Active",
    agent_id: "99BONGO4",
    recent_tickets: [
      {
        wager_number: 1,
        league: "NBA",
        market: "SPREAD",
        risk_usd: 100,
        net_usd: 90,
        result: "WIN",
        channel: "GSLIVE",
        placed_at: "2026-12-11 11:35:16.340",
      },
      {
        wager_number: 2,
        league: "NBA",
        market: "TOTAL",
        risk_usd: 50,
        net_usd: -50,
        result: "LOSS",
        channel: "Internet",
        placed_at: "2026-12-10 09:00:00.000",
      },
    ],
    open_positions: [
      {
        sport: "Hockey",
        market: "MONEYLINE",
        risk_usd: 25,
        placed_at: "2026-12-11T12:00:00Z",
        writer: "GSLIVE",
      },
    ],
    ...overrides,
  };
}

describe("clampIpSubnet", () => {
  test("clamps raw IPv4 and CIDR inputs to the /24 network", () => {
    expect(clampIpSubnet("104.28.14.77")).toBe("104.28.14.0/24");
    expect(clampIpSubnet("104.28.14.77/32")).toBe("104.28.14.0/24");
    expect(clampIpSubnet("203.0.113.128/25")).toBe("203.0.113.0/24");
    expect(clampIpSubnet("203.0.113.0/24")).toBe("203.0.113.0/24");
  });

  test("clamps IPv6 to /64 and rejects garbage", () => {
    expect(clampIpSubnet("2001:db8:85a3:8d3:1319:8a2e:370:7348")).toBe(
      "2001:db8:85a3:8d3::/64",
    );
    expect(clampIpSubnet("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clampIpSubnet("not-an-ip")).toBeNull();
    expect(clampIpSubnet("999.1.1.1")).toBeNull();
    expect(clampIpSubnet("")).toBeNull();
    expect(clampIpSubnet(null)).toBeNull();
    expect(clampIpSubnet(undefined)).toBeNull();
  });
});

describe("buildCustomerPatternsSnapshot", () => {
  test("schema bounds, merges live+book, and stays null-honest for unmeasured fields", () => {
    const bookRow: CustomerRow = {
      customer_id: "BG994450",
      agent_id: "99BONGO4",
      master_agent: "MASTER1",
      context_type: "SHARP",
      delay_seconds: 3,
      ip_subnet: "104.28.14.77",
      lifetime_volume_usd: 5000,
      lifetime_net_usd: 450,
      hold_pct: 9,
      clv_bps: 120,
      sharp_score: 81.5,
      total_wagers: 42,
      recent_tickets: [],
    };
    const snapshot = buildCustomerPatternsSnapshot(
      {
        liveRows: [liveRow()],
        harvestedRows: [],
        harvestedRawById: new Map(),
        bookRows: [bookRow],
      },
      { windowDays: 30, generatedAt: GENERATED_AT },
    );

    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.generatedAt).toBe(GENERATED_AT);
    expect(snapshot.windowDays).toBe(30);
    expect(snapshot.rowCount).toBe(1);
    expect(snapshot.rows).toHaveLength(1);

    const row = snapshot.rows[0]!;
    expect<string>(row.customerId).toBe("BG994450");
    expect(row.agentId).toBe("99BONGO4");
    expect(row.masterAgentId).toBe("MASTER1");
    expect(row.venues).toEqual(["FANTASY_402"]);
    expect(row.styles).toContain("SHARP");
    expect(row.clvBps).toBe(120);
    expect(row.betCount).toBe(42);
    expect(row.handleUsd).toBe(5000);
    // Book lifetime_net is desk-sign (shares hold_pct sign) -> player net flips.
    expect(row.netUsd).toBe(-450);
    expect(row.holdPct).toBe(9);
    expect(row.sharpAxisScore).toBe(81.5);
    expect(row.volumeAxisScore).not.toBeNull();
    expect(row.delaySec).toBe(3);
    expect(row.ipSubnets).toEqual(["104.28.14.0/24"]);
    expect(row.topSports).toEqual(["NBA"]);
    expect(row.topSubSports).toEqual(["Hockey"]);
    expect(row.topMarkets).toEqual(["SPREAD", "TOTAL"]);
    expect(row.liveSharePct).toBe(66.7);
    expect(row.lastBetAt).toBe("2026-12-11T12:00:00Z");
    expect(row.ringClusterId).toBeNull();
  });

  test("unmeasured fields stay null (no book row, no CLV, no delay, no subnet)", () => {
    const snapshot = buildCustomerPatternsSnapshot(
      {
        liveRows: [liveRow({ recent_tickets: [], open_positions: [] })],
        harvestedRows: [],
        harvestedRawById: new Map(),
        bookRows: [],
      },
      { windowDays: 7, generatedAt: GENERATED_AT },
    );
    const row = snapshot.rows[0]!;
    expect(row.clvBps).toBeNull();
    expect(row.holdPct).toBeNull();
    expect(row.liveSharePct).toBeNull();
    expect(row.delaySec).toBeNull();
    expect(row.lastBetAt).toBeNull();
    expect(row.ipSubnets).toEqual([]);
    expect(row.handleUsd).toBeNull();
    expect(row.netUsd).toBeNull();
    expect(row.masterAgentId).toBeNull();
  });

  test("synthetic seed-book rows are never published", () => {
    const synthBook: CustomerRow = {
      customer_id: "SYNTH_SYN_01",
      agent_id: "SYNTH_AGENT_01",
      master_agent: "SYNTH_MASTER_01",
      ip_subnet: "203.0.113.0/24",
      clv_bps: 40,
      recent_tickets: [],
    };
    const snapshot = buildCustomerPatternsSnapshot(
      {
        liveRows: [liveRow()],
        harvestedRows: [],
        harvestedRawById: new Map(),
        bookRows: [synthBook],
      },
      { windowDays: 30, generatedAt: GENERATED_AT },
    );
    expect<string[]>(snapshot.rows.map((r) => r.customerId)).toEqual([
      "BG994450",
    ]);
  });

  test("output carries zero raw PII: allowlisted keys, no raw IPs, no emails/logins", () => {
    const snapshot = buildCustomerPatternsSnapshot(
      {
        liveRows: [liveRow()],
        harvestedRows: [],
        harvestedRawById: new Map(),
        bookRows: [],
      },
      { windowDays: 30, generatedAt: GENERATED_AT },
    );
    expect(() => assertNoRawPii(snapshot)).not.toThrow();
    const json = JSON.stringify(snapshot);
    // Clamped subnet form is allowed; a bare IPv4 literal is not.
    expect(/\b(?:\d{1,3}\.){3}\d{1,3}(?![\d/:])/.test(json)).toBe(false);
    const allowed = new Set([
      "customerId",
      "agentId",
      "masterAgentId",
      "venues",
      "styles",
      "sharpAxisScore",
      "volumeAxisScore",
      "clvBps",
      "betCount",
      "handleUsd",
      "netUsd",
      "holdPct",
      "liveSharePct",
      "topSports",
      "topSubSports",
      "topMarkets",
      "ipSubnets",
      "ringClusterId",
      "delaySec",
      "lastBetAt",
    ]);
    for (const row of snapshot.rows) {
      for (const key of Object.keys(row)) expect(allowed.has(key)).toBe(true);
    }
  });

  test("harvested sub-accounts sharing a master form a ring cluster", () => {
    const mk = (id: string): CustomerRow => ({
      customer_id: id,
      provenance: "harvested-live-profiles",
      master_agent: "MASTER9",
      recent_tickets: [],
    });
    const snapshot = buildCustomerPatternsSnapshot(
      {
        liveRows: [],
        harvestedRows: [mk("SUB_02"), mk("SUB_03"), mk("SOLO1")],
        harvestedRawById: new Map([
          ["SUB_02", { subAccountIndex: 2, syndicateProb: 0.9 }],
          ["SUB_03", { subAccountIndex: 3, syndicateProb: 0.8 }],
          ["SOLO1", { subAccountIndex: 0, syndicateProb: 0.1 }],
        ]),
        bookRows: [],
      },
      { windowDays: 30, generatedAt: GENERATED_AT },
    );
    const byId = new Map<string, string | null>(
      snapshot.rows.map((r) => [r.customerId, r.ringClusterId]),
    );
    expect(byId.get("SUB_02")).toBe("ring-MASTER9");
    expect(byId.get("SUB_03")).toBe("ring-MASTER9");
    expect(byId.get("SOLO1")).toBeNull();
  });
});

describe("graph edge export (--sync-graph)", () => {
  function snapshotWithRows(
    rows: CustomerPatternsSnapshot["rows"],
  ): CustomerPatternsSnapshot {
    return {
      schemaVersion: 1,
      generatedAt: GENERATED_AT,
      windowDays: 30,
      rowCount: rows.length,
      rows,
    };
  }

  const baseRow = {
    agentId: "AG1",
    masterAgentId: "M1",
    venues: ["FANTASY_402"] as const,
    styles: ["sharp", "square"],
    sharpAxisScore: null,
    volumeAxisScore: null,
    clvBps: null,
    betCount: 1,
    handleUsd: null,
    netUsd: null,
    holdPct: null,
    liveSharePct: null,
    topSports: [],
    topSubSports: [],
    topMarkets: [],
    ipSubnets: ["104.28.14.0/24"],
    ringClusterId: "ring-M1",
    delaySec: null,
    lastBetAt: null,
  };

  test("emits deduplicated managed_by/reports_to/in_ring/uses_subnet/has_style edges (square excluded)", () => {
    const snapshot = snapshotWithRows([
      { ...baseRow, customerId: ledgerCustomerId("C1") },
      { ...baseRow, customerId: ledgerCustomerId("C2") },
      {
        ...baseRow,
        customerId: ledgerCustomerId("C3"),
        agentId: "AG2",
        ringClusterId: null,
        ipSubnets: [],
      },
    ]);
    const edges = buildCustomerPatternEdges(snapshot);
    const keys = edges.map((e) => `${e.src}|${e.rel}|${e.dst}`);
    // reports_to AG1->M1 shared by C1/C2 must appear exactly once.
    expect(
      keys.filter((k) => k === "agent:AG1|reports_to|master:M1"),
    ).toHaveLength(1);
    expect(keys).toContain("cust:C1|managed_by|agent:AG1");
    expect(keys).toContain("cust:C1|in_ring|ring:ring-M1");
    expect(keys).toContain("cust:C1|uses_subnet|subnet:104.28.14.0/24");
    expect(keys).toContain("cust:C1|has_style|style:sharp");
    expect(keys.some((k) => k.includes("style:square"))).toBe(false);
    expect(keys).toContain("agent:AG2|reports_to|master:M1");
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("uses_subnet re-clamps defensively: a raw IP can never become an edge dst", () => {
    const snapshot = snapshotWithRows([
      {
        ...baseRow,
        customerId: ledgerCustomerId("C9"),
        ipSubnets: ["104.28.14.77"],
      },
    ]);
    const edges = buildCustomerPatternEdges(snapshot);
    expect(edges.filter((e) => e.rel === "uses_subnet")).toEqual([
      { src: "cust:C9", rel: "uses_subnet", dst: "subnet:104.28.14.0/24" },
    ]);
  });

  test("chunks respect <=200 edges, <=32 tags, <=512KiB body, and search-graph/ key prefix", () => {
    const manyRows = Array.from({ length: 150 }, (_, i) => ({
      ...baseRow,
      customerId: ledgerCustomerId(`CUST${i}`),
      ringClusterId: `ring-R${i % 3}`,
      styles: ["sharp", "steam"],
    }));
    const snapshot = snapshotWithRows(manyRows);
    const edges = buildCustomerPatternEdges(snapshot);
    expect(edges.length).toBeGreaterThan(200);
    const chunks = buildGraphSyncChunks(snapshot, edges);
    expect(chunks.length).toBeGreaterThan(1);
    let total = 0;
    for (const chunk of chunks) {
      expect(chunk.edges.length).toBeLessThanOrEqual(200);
      expect(chunk.tags.length).toBeLessThanOrEqual(32);
      expect(
        new TextEncoder().encode(chunk.body).byteLength,
      ).toBeLessThanOrEqual(524_288);
      expect(chunk.r2Key.startsWith("search-graph/customer-patterns/")).toBe(
        true,
      );
      const bodyJson = JSON.parse(chunk.body) as {
        edges: Array<{ src: string; rel: string; dst: string }>;
      };
      expect(bodyJson.edges).toHaveLength(chunk.edges.length);
      total += chunk.edges.length;
      // Zero raw PII in bodies: no bare IPv4 literals (clamped /24s allowed).
      expect(/\b(?:\d{1,3}\.){3}\d{1,3}(?![\d/:])/.test(chunk.body)).toBe(
        false,
      );
      expect(chunk.body.includes("@")).toBe(false);
    }
    expect(total).toBe(edges.length);
    // Stable ids/keys per group so re-runs upsert instead of accumulating.
    expect(new Set(chunks.map((c) => c.r2Key)).size).toBe(chunks.length);
    expect(new Set(chunks.map((c) => c.id)).size).toBe(chunks.length);
    const rebuilt = buildGraphSyncChunks(snapshot, edges);
    expect(rebuilt.map((c) => c.r2Key)).toEqual(chunks.map((c) => c.r2Key));
  });

  test("HTTP 200 HTML (Access intercept) counts as chunk failures, never silent success", async () => {
    const snapshot = snapshotWithRows([
      { ...baseRow, customerId: ledgerCustomerId("CXHTML") },
    ]);
    const htmlFetch = (async () =>
      new Response(
        "<!DOCTYPE html><title>Sign in - Cloudflare Access</title>",
        {
          status: 200,
          headers: { "content-type": "text/html" },
        },
      )) as unknown as typeof fetch;
    const result = await syncCustomerPatternsToGraph(snapshot, {
      token: "test-token-not-real",
      fetchImpl: htmlFetch,
    });
    expect(result.chunks).toBeGreaterThan(0);
    expect(result.failures.length).toBe(result.chunks);
    expect(result.failures[0]?.error).toContain("unparseable response");
  });

  test("pruneStaleGraphArtifacts deletes only keys outside the current chunk set", async () => {
    const deleted: string[] = [];
    const client = {
      async list() {
        return {
          objects: [
            { key: "search-graph/customer-patterns/agent-AG1-0.json" },
            { key: "search-graph/customer-patterns/1760000000000-3.json" },
            { key: "search-graph/customer-patterns/ring-R1-1.json" },
            { key: "search-graph/other/keep-me.json" },
          ],
          truncated: false,
        };
      },
      async delete(key: string) {
        deleted.push(key);
      },
    };
    const keep = new Set(["search-graph/customer-patterns/agent-AG1-0.json"]);
    const result = await pruneStaleGraphArtifacts(client, keep);
    expect(result.listed).toBe(4);
    expect(result.deleted).toBe(3);
    expect(deleted).toEqual([
      "search-graph/customer-patterns/1760000000000-3.json",
      "search-graph/customer-patterns/ring-R1-1.json",
      "search-graph/other/keep-me.json",
    ]);
    expect(result.failures).toEqual([]);

    // Dry-run lists but deletes nothing.
    deleted.length = 0;
    const dry = await pruneStaleGraphArtifacts(client, keep, { dryRun: true });
    expect(dry.deleted).toBe(0);
    expect(dry.stale).toHaveLength(3);
    expect(deleted).toEqual([]);
  });

  test("pruneStaleGraphArtifacts refuses to delete from a truncated listing", async () => {
    let deleteCalls = 0;
    const client = {
      async list() {
        // Bun S3 shape (contents/isTruncated) exercised here.
        return {
          contents: [{ key: "search-graph/customer-patterns/stale-0.json" }],
          isTruncated: true,
        };
      },
      async delete() {
        deleteCalls += 1;
      },
    };
    const result = await pruneStaleGraphArtifacts(client, new Set());
    expect(result.truncated).toBe(true);
    expect(result.deleted).toBe(0);
    expect(deleteCalls).toBe(0);
  });

  test("sync is fail-soft: per-chunk failures are collected, never thrown", async () => {
    const snapshot = snapshotWithRows([
      { ...baseRow, customerId: ledgerCustomerId("CX1") },
    ]);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("boom", { status: 503 });
    }) as unknown as typeof fetch;
    const result = await syncCustomerPatternsToGraph(snapshot, {
      token: "test-token-not-real",
      fetchImpl,
    });
    expect(calls).toBeGreaterThan(0);
    expect(result.edges).toBeGreaterThan(0);
    expect(result.failures.length).toBe(result.chunks);
    expect(result.failures[0]?.error).toContain("HTTP 503");
  });

  test("sync sends artifact_ingest calls with bearer auth and schema-shaped arguments", async () => {
    const snapshot = snapshotWithRows([
      { ...baseRow, customerId: ledgerCustomerId("CX2") },
    ]);
    const seen: Array<{ auth: string | null; body: string }> = [];
    const fetchImpl = (async (
      _url: unknown,
      init?: { headers?: Record<string, string>; body?: string },
    ) => {
      seen.push({
        auth: init?.headers?.authorization ?? null,
        body: init?.body ?? "",
      });
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "Indexed x (5 edges)" }] },
      });
    }) as unknown as typeof fetch;
    const result = await syncCustomerPatternsToGraph(snapshot, {
      token: "test-token-not-real",
      fetchImpl,
    });
    expect(result.failures).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.auth).toBe("Bearer test-token-not-real");
      const rpc = JSON.parse(call.body) as {
        method: string;
        params: { name: string; arguments: Record<string, unknown> };
      };
      expect(rpc.method).toBe("tools/call");
      expect(rpc.params.name).toBe("artifact_ingest");
      const args = rpc.params.arguments;
      expect(
        String(args.r2Key).startsWith("search-graph/customer-patterns/"),
      ).toBe(true);
      expect(Array.isArray(args.edges)).toBe(true);
      expect((args.edges as unknown[]).length).toBeLessThanOrEqual(200);
    }
  });

  test("chunk keys never contain '..' even for dotted agent ids (CHASE..)", () => {
    const snapshot = snapshotWithRows([
      {
        ...baseRow,
        customerId: ledgerCustomerId("CDOT1"),
        agentId: "CHASE..",
        masterAgentId: null,
        ringClusterId: null,
      },
    ]);
    const edges = buildCustomerPatternEdges(snapshot);
    const chunks = buildGraphSyncChunks(snapshot, edges);
    expect(chunks.length).toBeGreaterThan(0);
    for (const chunk of chunks) {
      expect(chunk.r2Key.includes("..")).toBe(false);
      expect(chunk.r2Key.startsWith("search-graph/customer-patterns/")).toBe(
        true,
      );
    }
  });

  test("R2-sourced profiles union: profile-only edges, tree-resolved master, SYNTH excluded, deduped", () => {
    const snapshot = snapshotWithRows([
      { ...baseRow, customerId: ledgerCustomerId("C1") },
    ]);
    const profiles = [
      {
        customerId: ledgerCustomerId("C1"),
        agentId: "AG1",
        masterAgent: "PROFILEMASTER",
      },
      {
        customerId: ledgerCustomerId("PONLY1"),
        agentId: "AGX",
        masterAgent: "PROFILEMASTER",
      },
      {
        customerId: ledgerCustomerId("SYNTH_EVIL"),
        agentId: "AGX",
        masterAgent: "PROFILEMASTER",
      },
    ];
    const treeNodes = {
      AG1: { p: "MID1", t: "A" },
      MID1: { p: "TOPMASTER", t: "M" },
      TOPMASTER: { p: null, t: "M" },
      AGX: { p: "TOPMASTER", t: "A" },
    };
    const edges = buildGraphEdgesFromSources(snapshot, profiles, treeNodes);
    const keys = edges.map((e) => `${e.src}|${e.rel}|${e.dst}`);
    expect(keys).toContain("cust:PONLY1|managed_by|agent:AGX");
    // Tree resolution wins over the profile's stored master label.
    expect(keys).toContain("agent:AGX|reports_to|master:TOPMASTER");
    expect(keys).toContain("agent:AG1|reports_to|master:TOPMASTER");
    expect(keys.some((k) => k.includes("SYNTH"))).toBe(false);
    expect(keys.some((k) => k.includes("PROFILEMASTER"))).toBe(false);
    expect(new Set(keys).size).toBe(keys.length);
    // Snapshot edges preserved.
    expect(keys).toContain("cust:C1|in_ring|ring:ring-M1");
    expect(keys).toContain("cust:C1|uses_subnet|subnet:104.28.14.0/24");

    const chunks = buildGraphSyncChunks(snapshot, edges);
    for (const chunk of chunks) {
      expect(chunk.edges.length).toBeLessThanOrEqual(200);
      expect(chunk.r2Key.startsWith("search-graph/customer-patterns/")).toBe(
        true,
      );
    }
    expect(new Set(chunks.map((c) => c.r2Key)).size).toBe(chunks.length);
  });

  test("sync with R2 profiles sends the union edge set", async () => {
    const snapshot = snapshotWithRows([
      { ...baseRow, customerId: ledgerCustomerId("C1") },
    ]);
    const sentEdges: Array<{ src: string; rel: string; dst: string }> = [];
    const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
      const rpc = JSON.parse(init?.body ?? "{}") as {
        params: {
          arguments: {
            edges: Array<{ src: string; rel: string; dst: string }>;
          };
        };
      };
      sentEdges.push(...rpc.params.arguments.edges);
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "Indexed" }] },
      });
    }) as unknown as typeof fetch;
    const result = await syncCustomerPatternsToGraph(snapshot, {
      token: "test-token-not-real",
      fetchImpl,
      profiles: [
        {
          customerId: ledgerCustomerId("PONLY1"),
          agentId: "AGX",
          masterAgent: "M1",
        },
      ],
      treeNodes: { AGX: { p: "M1", t: "A" }, M1: { p: null, t: "M" } },
    });
    expect(result.failures).toEqual([]);
    expect(
      sentEdges.some((e) => e.src === "cust:PONLY1" && e.rel === "managed_by"),
    ).toBe(true);
  });
});

describe("timing-ring graph feed", () => {
  test("buildTimingRingEdges canonicalizes and dedupes pairs", () => {
    const edges = buildTimingRingEdges([
      { customerA: "CB", customerB: "CA", coHits: 3 },
      { customerA: "CA", customerB: "CB", coHits: 3 },
      { customerA: "CA", customerB: "CA" },
      { customerA: "", customerB: "CB" },
    ]);
    expect(edges).toEqual([
      { src: "cust:CA", rel: "timing_ring", dst: "cust:CB" },
    ]);
  });

  test("buildTimingRingsChunks uses stable timing-rings keys, <=200 edges each", () => {
    const pairs = Array.from({ length: 250 }, (_, i) => ({
      customerA: `A${i}`,
      customerB: `B${i}`,
    }));
    const chunks = buildTimingRingsChunks(pairs, GENERATED_AT);
    expect(chunks.length).toBe(2);
    expect(chunks[0]?.r2Key).toBe(
      "search-graph/customer-patterns/timing-rings.json",
    );
    expect(chunks[1]?.r2Key).toBe(
      "search-graph/customer-patterns/timing-rings-2.json",
    );
    for (const c of chunks) {
      expect(c.edges.length).toBeLessThanOrEqual(200);
      expect(c.r2Key.startsWith("search-graph/customer-patterns/")).toBe(true);
      expect(new TextEncoder().encode(c.body).byteLength).toBeLessThanOrEqual(
        524_288,
      );
    }
  });

  test("fetchTimingRingPairs rejects HTML 200 intercepts, accepts ok JSON", async () => {
    const htmlFetch = (async () =>
      new Response("<!DOCTYPE html><title>Sign in</title>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;
    await expect(
      fetchTimingRingPairs({ token: "t", fetchImpl: htmlFetch }),
    ).rejects.toThrow(/not acknowledged/);

    const okFetch = (async () =>
      Response.json({
        ok: true,
        totalPairs: 1,
        pairs: [{ customerA: "CA", customerB: "CB", coHits: 4 }],
      })) as unknown as typeof fetch;
    const pairs = await fetchTimingRingPairs({
      token: "t",
      fetchImpl: okFetch,
    });
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.customerA).toBe("CA");
  });
});
