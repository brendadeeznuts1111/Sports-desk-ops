import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import {
  BetHistoryRing,
  ERR_DOD_WIRE_VERSION,
  ERR_OPS_QUEUE_FULL,
  LINEPROS_PROTOCOL_VERSION,
  LINEPROS_RING_SLOTS,
  LINEPROS_STREAM_NDJSON_URI,
  LINEPROS_STREAM_URI,
  LINEPROS_UPSTREAM_FILTER_QUERY,
  LINEPROS_WIRE_VERSION,
  SnapshotCorruptError,
  assertWireVersion,
  cleanOrphanSnapshotTmp,
  createLineProsMcpStream,
  createRedactedLineProsSession,
  getLineProsIpMaskSaltFingerprint,
  isMaskedIpPrefixHash,
  maskIpPrefixHash,
  parseMoneyCents,
  resolveTsvColumnMap,
  restoreRingSnapshotZst,
  saveRingSnapshotZst,
  saveRingSnapshotZstSync,
  setLineProsIpMaskKey,
  startLineProsMcpServer,
} from "../src/mcp_linepros_stream.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function makeTsvRow(opts: {
  group: number;
  betId: number;
  ticketId?: number;
  status?: string;
  risk?: string;
  toWin?: string;
  result?: string;
  eventId?: number;
}): { line: string; cols: string[] } {
  const cols = [
    String(opts.group),
    String(opts.betId),
    String(opts.ticketId ?? opts.betId + 1000),
    "PLAYER1",
    "AGENT1",
    "2026-12-14T22:00:00Z",
    opts.status ?? "pending",
    "-110",
    opts.risk ?? "110.00",
    opts.toWin ?? "100.00",
    "0.00",
    opts.result ?? "0.00",
    "NBA",
    "Spread",
    String(opts.eventId ?? 55501),
  ];
  return { line: cols.join("\t"), cols };
}

describe("createRedactedLineProsSession", () => {
  test("never leaks cookie/JWT via Object.keys, JSON.stringify, or Bun.inspect", () => {
    const secret = "GSID=super-secret-jwt-token-xyz";
    const handle = createRedactedLineProsSession(secret, {
      account: "NOLAROSE",
      source: "bun-secrets",
    });
    expect(handle.readCookieHeader()).toBe(secret);
    expect(Object.keys(handle)).not.toContain("cookieHeader");
    expect(Object.getOwnPropertyNames(handle)).not.toContain("cookieHeader");
    expect(JSON.stringify(handle)).not.toContain(secret);
    expect(JSON.stringify(handle)).toBe(
      '{"account":"NOLAROSE","source":"bun-secrets","configured":true}',
    );
    expect(Bun.inspect(handle)).not.toContain(secret);
    expect(Bun.inspect(handle)).toContain("redacted");
  });

  test("rejects empty secret", () => {
    expect(() =>
      createRedactedLineProsSession("   ", { account: "X", source: "env" }),
    ).toThrow();
  });
});

describe("BetHistoryRing (SoA + zero-allocation dedupe)", () => {
  test("deduplicates (betGroup, betId) re-grades in place and delivers updated row", () => {
    const ring = new BetHistoryRing(8);
    const pending = makeTsvRow({ group: 10, betId: 100, status: "pending" });
    const regraded = makeTsvRow({
      group: 10,
      betId: 100,
      status: "win",
      result: "100.00",
    });
    const r1 = ring.push(pending.line, pending.cols);
    expect(r1).toMatchObject({ ok: true, seq: 1, updated: false, version: 1 });
    const r2 = ring.push(regraded.line, regraded.cols);
    expect(r2).toMatchObject({ ok: true, seq: 2, updated: true, version: 2 });

    expect(ring.stats()).toEqual({
      capacity: 8,
      uniqueRows: 1,
      writeSeq: 2,
      updates: 1,
      evictions: 0,
    });

    const tsv = ring.readSince(1, "tsv");
    expect(tsv.count).toBe(1);
    expect(tsv.nextSeq).toBe(2);
    expect(tsv.text).toBe(regraded.line);

    const ndjson = ring.readSince(0, "ndjson");
    expect(ndjson.count).toBe(1);
    const parsed = JSON.parse(ndjson.text) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      seq: 2,
      version: 2,
      betGroup: 10,
      betId: 100,
      status: "win",
      riskCents: 11000,
      toWinCents: 10000,
      resultCents: 10000,
      eventId: 55501,
    });
  });

  test("handles wraparound eviction with backward-shift hash-table integrity", () => {
    const ring = new BetHistoryRing(4);
    for (let i = 1; i <= 20; i += 1) {
      const row = makeTsvRow({
        group: i % 3,
        betId: i,
        status: "lose",
        result: "-110.00",
      });
      const res = ring.push(row.line, row.cols);
      expect(res.ok).toBe(true);
    }
    const stats = ring.stats();
    expect(stats.uniqueRows).toBe(4);
    expect(stats.evictions).toBe(16);

    // Updating the latest retained row must still hit its existing slot (no duplicate).
    const regrade = makeTsvRow({
      group: 20 % 3,
      betId: 20,
      status: "push",
      result: "0.00",
    });
    const upd = ring.push(regrade.line, regrade.cols);
    expect(upd).toMatchObject({ ok: true, updated: true, version: 2 });
    expect(ring.stats().uniqueRows).toBe(4);

    // Limit pagination must not skip unread rows.
    const page1 = ring.readSince(0, "tsv", 2);
    expect(page1.count).toBe(2);
    const page2 = ring.readSince(page1.nextSeq, "tsv", 10);
    expect(page2.count).toBe(2);
    expect(page2.nextSeq).toBe(ring.writeSeq);
  });

  test("rejects malformed TSV rows instead of coercing NaN to 0", () => {
    const ring = new BetHistoryRing(4);
    expect(ring.push("too\tfew", ["too", "few"]).ok).toBe(false);
    const bad = makeTsvRow({ group: 1, betId: 2, risk: "not-a-number" });
    expect(ring.push(bad.line, bad.cols).ok).toBe(false);
  });

  test("assertWireVersion throws ERR_DOD_WIRE_VERSION on drift", () => {
    expect(() => assertWireVersion(LINEPROS_WIRE_VERSION)).not.toThrow();
    expect(() => assertWireVersion("9.9.9")).toThrow(ERR_DOD_WIRE_VERSION);
  });

  test("defaults to 16_384 ring slots and honors LINEPROS_RING_SLOTS env override", async () => {
    expect(LINEPROS_RING_SLOTS).toBe(16_384);
    const defaultRing = new BetHistoryRing();
    expect(defaultRing.stats().capacity).toBe(16_384);
    expect(defaultRing.toWinCents).toBeInstanceOf(Int32Array);

    const prev = Bun.env.LINEPROS_RING_SLOTS;
    Bun.env.LINEPROS_RING_SLOTS = "2048";
    const { server, stream } = startLineProsMcpServer({ port: 0 });
    try {
      expect(stream.ring.stats().capacity).toBe(2048);
    } finally {
      if (prev === undefined) delete Bun.env.LINEPROS_RING_SLOTS;
      else Bun.env.LINEPROS_RING_SLOTS = prev;
      stream.closeAll();
      await server.stop(true);
    }
  });

  test("accepts negative toWinCents on pending SGP legs with blank price (21 cols)", () => {
    const ring = new BetHistoryRing(16);
    const cols = [
      "90001",
      "41778541",
      "1093858542",
      "P_SGP",
      "Buckeye 2",
      "AG_1",
      "pending",
      "",
      "20",
      "-3",
      "0",
      "0",
      "",
      "NFL",
      "197769801",
      "A vs B",
      "FG",
      "SGP",
      "2026-12-14T22:00:00Z",
      "",
      "192.0.2.10",
    ];
    expect(cols).toHaveLength(21);
    const colMap = resolveTsvColumnMap([
      "Bet group",
      "Bet id",
      "Ticket #",
      "Player",
      "Partner",
      "Agent",
      "Status",
      "Price",
      "Bet",
      "To win",
      "Premium",
      "Result",
      "Free Bet",
      "Sport/League",
      "Event Id",
      "Teams",
      "Period",
      "Market",
      "Bet time",
      "Grade time",
      "IP",
    ])!;
    const res = ring.push(cols.join("\t"), cols, colMap);
    expect(res).toMatchObject({ ok: true, seq: 1, updated: false, version: 1 });
    const ndjson = JSON.parse(ring.readSince(0, "ndjson").text) as {
      riskCents: number;
      toWinCents: number;
      resultCents: number;
      status: string;
    };
    expect(ndjson).toMatchObject({
      riskCents: 2000,
      toWinCents: -300,
      resultCents: 0,
      status: "pending",
    });
    const summary = ring.summarize();
    expect(summary.toWinCents).toBe(-300);
    expect(summary.tickets).toMatchObject({
      total: 1,
      graded: 0,
      pending: 1,
      singleLegTicketCount: 1,
      multiLegTicketCount: 0,
      pendingRiskCents: 2000,
      pendingCashRiskCents: 2000,
      pendingFreePlayRiskCents: 0,
      singleLegPendingToWinCents: -300,
      compoundedMultiLegPayout: null,
    });
  });

  test("summarize rolls up ticket-grain betGroup risk once, isolates single-leg To win/Result, and handles half_win/half_lose + Free Play", () => {
    const ring = new BetHistoryRing(64);
    const colMap = resolveTsvColumnMap([
      "Bet group",
      "Bet id",
      "Ticket #",
      "Player",
      "Partner",
      "Agent",
      "Status",
      "Price",
      "Bet",
      "To win",
      "Premium",
      "Result",
      "Free Bet",
      "Sport/League",
      "Event Id",
    ])!;
    const pushRow = (
      group: number,
      betId: number,
      status: string,
      risk: string,
      toWin: string,
      result: string,
      freeBet = "-",
    ) => {
      const cols = [
        String(group),
        String(betId),
        String(betId + 1000),
        "PLAYER1",
        "Buckeye 2",
        "AGENT1",
        status,
        "-110",
        risk,
        toWin,
        "0",
        result,
        freeBet,
        "NBA",
        "55501",
      ];
      expect(ring.push(cols.join("\t"), cols, colMap).ok).toBe(true);
    };

    // Group 1 (multi-leg): lose + pending + win -> ticket status "lose" (graded); To win/Result excluded from single-leg sums
    pushRow(1, 101, "win", "100.00", "250.00", "250.00");
    pushRow(1, 102, "pending", "100.00", "120.00", "0.00");
    pushRow(1, 103, "lose", "100.00", "80.00", "-100.00");

    // Group 2 (multi-leg): pending + win -> ticket status "pending"
    pushRow(2, 201, "win", "50.00", "120.00", "120.00");
    pushRow(2, 202, "pending", "50.00", "90.00", "0.00");

    // Group 3 (multi-leg): win + cancel -> ticket status "win" (graded)
    pushRow(3, 301, "win", "40.00", "80.00", "80.00");
    pushRow(3, 302, "cancel", "40.00", "40.00", "0.00");

    // Group 4 (multi-leg): all cancel -> ticket status "cancel" (graded)
    pushRow(4, 401, "cancel", "25.00", "25.00", "0.00");
    pushRow(4, 402, "cancel", "25.00", "25.00", "0.00");

    // Group 5 (multi-leg): push + cancel -> ticket status "push" (graded)
    pushRow(5, 501, "push", "30.00", "30.00", "0.00");
    pushRow(5, 502, "cancel", "30.00", "30.00", "0.00");

    // Group 6 (single-leg, cash): win -> included in single-leg To win/Result
    pushRow(6, 601, "win", "110.00", "100.00", "100.00");

    // Group 7 (single-leg, Free Play): half lose -> non-pending graded half_lose, Free Play risk separated
    pushRow(7, 701, "half lose", "20.00", "18.00", "-10.00", "Free Play (519)");

    // Group 8 (single-leg, pending): half-win vs pending
    pushRow(8, 801, "half win", "60.00", "55.00", "27.50");

    // Group 9 (multi-leg): half_lose + pending -> ticket stays pending
    pushRow(9, 901, "half-lose", "15.00", "10.00", "-7.50");
    pushRow(9, 902, "pending", "15.00", "12.00", "0.00");

    const s = ring.summarize();
    expect(s.matchedRows).toBe(16);
    expect(s.statusCounts).toEqual({
      pending: 3,
      win: 4,
      lose: 1,
      cancel: 4,
      push: 1,
      half_win: 1,
      half_lose: 2,
    });
    expect(s.tickets).toEqual({
      total: 9,
      graded: 7,
      pending: 2,
      singleLegTicketCount: 3,
      multiLegTicketCount: 6,
      riskCents: 45000,
      cashRiskCents: 43000,
      freePlayRiskCents: 2000,
      gradedRiskCents: 38500,
      gradedCashRiskCents: 36500,
      gradedFreePlayRiskCents: 2000,
      pendingRiskCents: 6500,
      pendingCashRiskCents: 6500,
      pendingFreePlayRiskCents: 0,
      singleLegToWinCents: 17300,
      singleLegResultCents: 11750,
      singleLegGradedToWinCents: 17300,
      singleLegGradedResultCents: 11750,
      singleLegGradedHouseProfitCents: -11750,
      singleLegPendingToWinCents: 0,
      compoundedMultiLegPayout: null,
      compoundedTickets: null,
      statusCounts: {
        pending: 2,
        win: 2,
        lose: 1,
        cancel: 1,
        push: 1,
        half_win: 1,
        half_lose: 1,
      },
    });
  });
});

describe("LinePros Streamable HTTP MCP server", () => {
  test("official @modelcontextprotocol/sdk Client tails TSV/NDJSON independently with SSE notifications", async () => {
    const { server, stream } = startLineProsMcpServer({
      port: 0,
      heartbeatMs: 100,
    });
    const base = `http://127.0.0.1:${server.port}/mcp`;
    const clientA = new Client({ name: "agent-a", version: "1.0.0" });
    const clientB = new Client({ name: "agent-b", version: "1.0.0" });
    const transportA = new StreamableHTTPClientTransport(new URL(base));
    const transportB = new StreamableHTTPClientTransport(new URL(base));
    const sseAbort = new AbortController();

    try {
      await clientA.connect(transportA);
      await clientB.connect(transportB);
      expect(transportA.sessionId).toBeString();
      expect(transportB.sessionId).toBeString();
      expect(transportA.sessionId).not.toBe(transportB.sessionId);
      expect(clientA.getServerVersion()?.version).toBe(LINEPROS_WIRE_VERSION);

      const listRes = await clientA.listResources();
      expect(listRes.resources.map((r) => r.uri)).toEqual([
        LINEPROS_STREAM_URI,
        LINEPROS_STREAM_NDJSON_URI,
      ]);

      await clientA.subscribeResource({ uri: LINEPROS_STREAM_URI });

      // Open SSE directly on GET /mcp to observe retry:, notifications/resources/updated, and : ping
      const sseRes = await fetch(base, {
        headers: { "Mcp-Session-Id": transportA.sessionId! },
        signal: sseAbort.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();

      const row1 = makeTsvRow({ group: 1, betId: 10, status: "pending" });
      const row2 = makeTsvRow({
        group: 1,
        betId: 11,
        status: "win",
        result: "100.00",
      });
      stream.onUpstreamBetRow(row1.line, row1.cols);
      stream.onUpstreamBetRow(row2.line, row2.cols);

      let sseBuf = "";
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuf += dec.decode(value, { stream: true });
        if (
          sseBuf.includes("retry: 3000") &&
          sseBuf.includes("notifications/resources/updated") &&
          sseBuf.includes(": ping")
        ) {
          break;
        }
      }
      sseAbort.abort();
      await reader.cancel().catch(() => {});
      expect(sseBuf).toContain("retry: 3000");
      expect(sseBuf).toContain("notifications/resources/updated");
      expect(sseBuf).toContain(": ping");

      // Client A reads TSV delta and advances its own cursor only.
      const readA = await clientA.readResource({ uri: LINEPROS_STREAM_URI });
      expect(readA.contents[0]).toMatchObject({
        uri: LINEPROS_STREAM_URI,
        mimeType: "text/tab-separated-values",
        text: `${row1.line}\n${row2.line}`,
      });
      const readAEmpty = await clientA.readResource({
        uri: LINEPROS_STREAM_URI,
      });
      expect(readAEmpty.contents[0]).toMatchObject({ text: "" });

      // Client B peeks without advancing, then consumes NDJSON independently.
      const peekB = await clientB.callTool({
        name: "tail_bet_history",
        arguments: { format: "ndjson", peek: true },
      });
      expect(peekB.structuredContent).toMatchObject({
        uri: LINEPROS_STREAM_NDJSON_URI,
        format: "ndjson",
        count: 2,
      });
      const readB = await clientB.readResource({
        uri: LINEPROS_STREAM_NDJSON_URI,
      });
      expect(readB.contents[0]?.mimeType).toBe("application/x-ndjson");
      expect(
        (readB.contents[0] as { text: string }).text.split("\n"),
      ).toHaveLength(2);

      // Terminating session A deletes it cleanly (204) and further requests return 404.
      const sidA = transportA.sessionId!;
      await transportA.terminateSession();
      const afterDelete = await fetch(base, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Mcp-Session-Id": sidA,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
      });
      expect(afterDelete.status).toBe(404);
    } finally {
      sseAbort.abort();
      await clientA.close();
      await clientB.close();
      stream.closeAll();
      await server.stop(true);
    }
  });

  test("enforces Origin, 405 Allow, 413 body limit, 400/404 session rules, 202 notify, and maxSessions 503", async () => {
    const stream = createLineProsMcpStream({
      maxSessions: 1,
      maxBodyBytes: 256,
      allowedOrigins: new Set(["http://127.0.0.1:9999"]),
    });
    const url = "http://127.0.0.1:9999/mcp";

    // Healthz reports protocol alignment
    const health = await stream.handleRequest(
      new Request("http://127.0.0.1:9999/healthz"),
    );
    const healthJson = (await health.json()) as Record<string, unknown>;
    expect(healthJson).toMatchObject({
      ok: true,
      server: "linepros-bet-history-mcp",
      version: LINEPROS_WIRE_VERSION,
      filterQuery: LINEPROS_UPSTREAM_FILTER_QUERY,
    });
    // Bun.unsafe.memoryFootprint(): observable JSC heap footprint on /healthz.
    expect(typeof healthJson.memoryFootprintBytes).toBe("number");

    // Disallowed Origin -> 403 FORBIDDEN_ORIGIN
    const evil = await stream.handleRequest(
      new Request(url, {
        method: "POST",
        headers: { origin: "https://evil.com" },
        body: "{}",
      }),
    );
    expect(evil.status).toBe(403);
    expect(await evil.json()).toEqual({ error: { code: "FORBIDDEN_ORIGIN" } });

    // Unsupported method -> 405 with Allow
    const put = await stream.handleRequest(new Request(url, { method: "PUT" }));
    expect(put.status).toBe(405);
    expect(put.headers.get("allow")).toBe("GET, POST, DELETE");

    // Oversized body -> 413
    const huge = await stream.handleRequest(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(300),
      }),
    );
    expect(huge.status).toBe(413);

    // Invalid JSON -> 400 -32700
    const badJson = await stream.handleRequest(
      new Request(url, { method: "POST", body: "{broken" }),
    );
    expect(badJson.status).toBe(400);
    expect((await badJson.json()) as { error: { code: number } }).toMatchObject(
      {
        error: { code: -32700 },
      },
    );

    // Missing session -> 400; unknown session -> 404
    expect(
      (
        await stream.handleRequest(
          new Request(url, {
            method: "POST",
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await stream.handleRequest(
          new Request(url, {
            method: "POST",
            headers: { "Mcp-Session-Id": "deadbeef" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
          }),
        )
      ).status,
    ).toBe(404);

    // Initialize session 1 -> 200 with protocolVersion 2025-03-26
    const init = await stream.handleRequest(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {},
        }),
      }),
    );
    expect(init.status).toBe(200);
    const sid = init.headers.get("Mcp-Session-Id")!;
    expect(sid).toBeString();
    expect(
      ((await init.json()) as { result: { protocolVersion: string } }).result
        .protocolVersion,
    ).toBe(LINEPROS_PROTOCOL_VERSION);

    // Notification -> 202 Accepted
    const notif = await stream.handleRequest(
      new Request(url, {
        method: "POST",
        headers: { "Mcp-Session-Id": sid },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      }),
    );
    expect(notif.status).toBe(202);

    // Second session exceeds maxSessions=1 -> 503 ERR_OPS_QUEUE_FULL
    const overflow = await stream.handleRequest(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: {},
        }),
      }),
    );
    expect(overflow.status).toBe(503);
    expect(JSON.stringify(await overflow.json())).toContain(ERR_OPS_QUEUE_FULL);

    stream.closeAll();
  });
});

describe("POST /ingest relay", () => {
  test("enforces Origin, 405 Allow, Bearer auth, non-loopback fail-closed, 413, and 415", async () => {
    const token = "relay-secret-token-value";
    const stream = createLineProsMcpStream({
      ingestToken: token,
      maxBodyBytes: 256,
      allowedOrigins: new Set(["http://127.0.0.1:9999"]),
    });
    const url = "http://127.0.0.1:9999/ingest";

    const getRes = await stream.handleRequest(
      new Request(url, { method: "GET" }),
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    const evil = await stream.handleRequest(
      new Request(url, {
        method: "POST",
        headers: {
          origin: "https://evil.com",
          authorization: `Bearer ${token}`,
          "content-type": "text/tab-separated-values",
        },
        body: "",
      }),
    );
    expect(evil.status).toBe(403);
    expect(await evil.json()).toEqual({ error: { code: "FORBIDDEN_ORIGIN" } });

    const missingAuth = await stream.handleRequest(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "text/tab-separated-values" },
        body: "",
      }),
    );
    expect(missingAuth.status).toBe(401);

    const wrongAuth = await stream.handleRequest(
      new Request(url, {
        method: "POST",
        headers: {
          authorization: "Bearer wrong",
          "content-type": "text/tab-separated-values",
        },
        body: "",
      }),
    );
    expect(wrongAuth.status).toBe(401);

    const huge = await stream.handleRequest(
      new Request(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "text/plain",
        },
        body: "a".repeat(300),
      }),
    );
    expect(huge.status).toBe(413);

    const unsupported = await stream.handleRequest(
      new Request(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "text/html",
        },
        body: "<html></html>",
      }),
    );
    expect(unsupported.status).toBe(415);

    // Non-loopback host without configured token fails closed with 401.
    const publicStream = createLineProsMcpStream();
    const remoteRes = await publicStream.handleRequest(
      new Request("http://example.com/ingest", {
        method: "POST",
        headers: { "content-type": "text/tab-separated-values" },
        body: "",
      }),
    );
    expect(remoteRes.status).toBe(401);
  });

  test("ingests TSV (skipping header) and JSON rows, counts re-grades, hides PII on 207/422, and notifies MCP clients", async () => {
    const token = "relay-test-token";
    const { server, stream } = startLineProsMcpServer({
      port: 0,
      ingestToken: token,
      heartbeatMs: 100,
    });
    const base = `http://127.0.0.1:${server.port}`;
    const client = new Client({ name: "relay-reader", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));

    try {
      await client.connect(transport);
      const r1 = makeTsvRow({ group: 7, betId: 700, status: "pending" });
      const r1Win = makeTsvRow({
        group: 7,
        betId: 700,
        status: "win",
        result: "100.00",
      });
      const r2 = makeTsvRow({
        group: 7,
        betId: 701,
        status: "lose",
        result: "-110.00",
      });

      // TSV with header + blank lines
      const tsvRes = await fetch(`${base}/ingest`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "text/tab-separated-values",
        },
        body: `Bet group\tBet id\tTicket #\n\n${r1.line}\n\n${r2.line}\n`,
      });
      expect(tsvRes.status).toBe(200);
      expect(await tsvRes.json()).toMatchObject({
        ok: true,
        accepted: 2,
        inserted: 2,
        updated: 0,
        rejected: 0,
        writeSeq: 2,
      });

      // JSON { rows: string[][] } triggers in-place re-grade update
      const jsonRes = await fetch(`${base}/ingest`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ rows: [r1Win.cols] }),
      });
      expect(jsonRes.status).toBe(200);
      expect(await jsonRes.json()).toMatchObject({
        ok: true,
        accepted: 1,
        inserted: 0,
        updated: 1,
        rejected: 0,
        writeSeq: 3,
      });

      // Mixed batch -> 207 Multi-Status, error never echoes raw player login
      const badRow = "bad\tPLAYER_PII_LOGIN\tshort";
      const mixedRes = await fetch(`${base}/ingest`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify([r2.line, badRow]),
      });
      expect(mixedRes.status).toBe(207);
      const mixedText = await mixedRes.text();
      expect(mixedText).not.toContain("PLAYER_PII_LOGIN");
      expect(JSON.parse(mixedText)).toMatchObject({
        ok: false,
        accepted: 1,
        updated: 1,
        rejected: 1,
      });

      // All-invalid batch -> 422
      const invalidRes = await fetch(`${base}/ingest`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "text/plain",
        },
        body: "only\ttwo",
      });
      expect(invalidRes.status).toBe(422);

      // MCP client reads updated rows via resources/read
      const read = await client.readResource({ uri: LINEPROS_STREAM_URI });
      const lines = (read.contents[0] as { text: string }).text.split("\n");
      expect(lines).toEqual([r1Win.line, r2.line]);
    } finally {
      await client.close();
      stream.closeAll();
      await server.stop(true);
    }
  });
});

describe("Header-driven 22-column TSV, parseMoneyCents, summarize_bet_history, and CLI entrypoint", () => {
  test("parseMoneyCents handles $, commas, accounting parens, and optional empty result", () => {
    expect(parseMoneyCents("$1,250.50")).toBe(125050);
    expect(parseMoneyCents("(45.00)")).toBe(-4500);
    expect(parseMoneyCents("-110.25")).toBe(-11025);
    expect(parseMoneyCents("", true)).toBe(0);
    expect(parseMoneyCents("—", true)).toBe(0);
    expect(parseMoneyCents("", false)).toBeNull();
    expect(parseMoneyCents("abc")).toBeNull();
  });

  test("resolveTsvColumnMap maps reordered 22-column headers and rejects missing required columns", () => {
    const header22 = [
      "Bet group",
      "Bet id",
      "Ticket #",
      "Player",
      "Agent",
      "If bet",
      "Then bet",
      "Status",
      "Price",
      "Bet",
      "To win",
      "Premium",
      "Result",
      "Free bet",
      "Sport/League",
      "Sport(SportId)",
      "League(LeagueId)",
      "Event Id",
      "Event Details",
      "Bet Time",
      "Grade Time",
      "Notes",
    ];
    const map = resolveTsvColumnMap(header22);
    expect(map).toEqual({
      betGroup: 0,
      betId: 1,
      ticketId: 2,
      player: 3,
      agent: 4,
      status: 7,
      risk: 9,
      toWin: 10,
      result: 12,
      eventId: 17,
      ip: -1,
      freeBet: 13,
      minCols: 18,
    });
    expect(resolveTsvColumnMap(["Bet group", "Bet id"])).toBeNull();
  });

  test("POST /ingest maps a 22-column TSV header and summarize_bet_history returns SoA rollups", async () => {
    const header = [
      "Bet group",
      "Bet id",
      "Ticket #",
      "Player",
      "Agent",
      "If bet",
      "Then bet",
      "Status",
      "Price",
      "Bet",
      "To win",
      "Premium",
      "Result",
      "Free bet",
      "Sport/League",
      "Sport(SportId)",
      "League(LeagueId)",
      "Event Id",
      "Event Details",
      "Bet Time",
      "Grade Time",
      "Notes",
    ].join("\t");
    const rowA = [
      "100",
      "2001",
      "9001",
      "P_A",
      "AG_ALPHA",
      "",
      "",
      "win",
      "-110",
      "$1,100.00",
      "$1,000.00",
      "0",
      "$1,000.00",
      "",
      "Basketball/NBA",
      "2",
      "4",
      "77001",
      "Spread",
      "",
      "",
      "",
    ].join("\t");
    const rowB = [
      "101",
      "2002",
      "9002",
      "P_B",
      "AG_BETA",
      "",
      "",
      "pending",
      "-105",
      "$500.00",
      "$476.19",
      "0",
      "—",
      "",
      "Football/NFL",
      "3",
      "5",
      "77002",
      "Total",
      "",
      "",
      "",
    ].join("\t");
    const rowC = [
      "102",
      "2003",
      "9003",
      "P_C",
      "AG_ALPHA",
      "",
      "",
      "lose",
      "-110",
      "$220.00",
      "$200.00",
      "0",
      "(220.00)",
      "",
      "Basketball/NBA",
      "2",
      "4",
      "77001",
      "Total",
      "",
      "",
      "",
    ].join("\t");

    const { server, stream } = startLineProsMcpServer({
      port: 0,
      ingestToken: "",
    });
    const base = `http://127.0.0.1:${server.port}`;
    const client = new Client({ name: "summary-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));

    try {
      const ingest = await fetch(`${base}/ingest`, {
        method: "POST",
        headers: { "content-type": "text/tab-separated-values" },
        body: `${header}\n${rowA}\n${rowB}\n${rowC}\n`,
      });
      expect(ingest.status).toBe(200);
      expect(await ingest.json()).toMatchObject({
        ok: true,
        accepted: 3,
        inserted: 3,
        rejected: 0,
      });

      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toEqual([
        "tail_bet_history",
        "summarize_bet_history",
        "correlate_syndicate_activity",
      ]);

      const full = await client.callTool({
        name: "summarize_bet_history",
        arguments: { topK: 5 },
      });
      expect(full.isError).toBe(false);
      expect(full.structuredContent).toMatchObject({
        uniqueRows: 3,
        matchedRows: 3,
        riskCents: 182000,
        toWinCents: 167619,
        resultCents: 78000,
        statusCounts: {
          pending: 1,
          win: 1,
          lose: 1,
          cancel: 0,
          push: 0,
          half_win: 0,
          half_lose: 0,
        },
        topEvents: [
          {
            eventId: 77001,
            rows: 2,
            riskCents: 132000,
            toWinCents: 120000,
            resultCents: 78000,
          },
          {
            eventId: 77002,
            rows: 1,
            riskCents: 50000,
            toWinCents: 47619,
            resultCents: 0,
          },
        ],
        topAgents: [
          {
            agent: "AG_ALPHA",
            rows: 2,
            riskCents: 132000,
            toWinCents: 120000,
            resultCents: 78000,
          },
          {
            agent: "AG_BETA",
            rows: 1,
            riskCents: 50000,
            toWinCents: 47619,
            resultCents: 0,
          },
        ],
      });

      const byAgent = await client.callTool({
        name: "summarize_bet_history",
        arguments: { agent: "AG_BETA", status: "pending" },
      });
      expect(byAgent.structuredContent).toMatchObject({
        matchedRows: 1,
        riskCents: 50000,
      });

      const missingAgent = await client.callTool({
        name: "summarize_bet_history",
        arguments: { agent: "NO_SUCH_AGENT" },
      });
      expect(missingAgent.structuredContent).toMatchObject({
        matchedRows: 0,
        riskCents: 0,
        topEvents: [],
        topAgents: [],
      });
    } finally {
      await client.close();
      stream.closeAll();
      await server.stop(true);
    }
  });

  test("import.meta.main entrypoint binds LINEPROS_MCP_PORT and serves /healthz", async () => {
    const proc = Bun.spawn(["bun", "src/mcp_linepros_stream.ts"], {
      env: {
        ...Bun.env,
        LINEPROS_MCP_PORT: "18791",
        LINEPROS_SNAPSHOT_PATH: "off",
        PPM_IP_MASK_SALT: "11".repeat(32),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      let ok = false;
      for (let i = 0; i < 30; i += 1) {
        try {
          const res = await fetch("http://127.0.0.1:18791/healthz");
          if (res.ok) {
            expect(await res.json()).toMatchObject({
              ok: true,
              server: "linepros-bet-history-mcp",
              version: LINEPROS_WIRE_VERSION,
            });
            ok = true;
            break;
          }
        } catch {
          // still starting
        }
        await Bun.sleep(100);
      }
      expect(ok).toBe(true);
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
    }
  });

  test("maskIpPrefixHash masks IPv4 to /24#hash and IPv6 to /48#hash deterministically", () => {
    const v4a = maskIpPrefixHash("192.0.2.42");
    const v4aRepeat = maskIpPrefixHash("192.0.2.42");
    const v4b = maskIpPrefixHash("192.0.2.99");
    expect(v4a).toMatch(/^192\.0\.2\.0\/24#[0-9a-f]{8}$/);
    expect(v4a).toBe(v4aRepeat);
    expect(v4a).not.toBe(v4b);
    expect(v4b).toMatch(/^192\.0\.2\.0\/24#[0-9a-f]{8}$/);
    expect(v4a).not.toContain("192.0.2.42");

    const v6 = maskIpPrefixHash("2001:db8:abcd:0012::1");
    expect(v6).toMatch(/^2001:db8:abcd::\/48#[0-9a-f]{8}$/);
    expect(v6).not.toContain("0012");
    expect(maskIpPrefixHash("")).toBeNull();
    expect(maskIpPrefixHash("not-an-ip")).toBeNull();
  });

  test("POST /ingest scrubs raw IPs before storage and correlate_syndicate_activity flags shared masked IPs", async () => {
    const header = [
      "Bet group",
      "Bet id",
      "Ticket #",
      "Player",
      "Partner",
      "Agent",
      "Status",
      "Price",
      "Bet",
      "To win",
      "Premium",
      "Result",
      "Free Bet",
      "Sport/League",
      "Event Id",
      "Teams",
      "Period",
      "Market",
      "Bet time",
      "Grade time",
      "IP",
      "Bet Log",
    ].join("\t");
    const mk = (
      group: number,
      betId: number,
      player: string,
      agent: string,
      eventId: number,
      risk: string,
      ip: string,
    ) =>
      [
        String(group),
        String(betId),
        String(betId + 500),
        player,
        "Buckeye 2",
        agent,
        "pending",
        "-110",
        risk,
        "100.00",
        "0",
        "",
        "",
        "NFL",
        String(eventId),
        "A vs B",
        "FG",
        "Prop",
        "2026-12-14T22:00:00Z",
        "",
        ip,
        "",
      ].join("\t");

    const sharedIp = "198.51.100.42";
    const soloIp = "203.0.113.9";
    const expectedMasked = maskIpPrefixHash(sharedIp)!;
    const body = [
      header,
      mk(1, 1001, "ACCT_A", "AG_1", 9001, "200.00", sharedIp),
      mk(2, 1002, "ACCT_B", "AG_2", 9001, "300.00", sharedIp),
      mk(3, 1003, "ACCT_C", "AG_3", 9002, "150.00", soloIp),
      mk(4, 1004, "ACCT_D", "AG_4", 9002, "50.00", "invalid-ip-literal"),
    ].join("\n");

    const { server, stream } = startLineProsMcpServer({
      port: 0,
      ingestToken: "",
    });
    const base = `http://127.0.0.1:${server.port}`;
    const client = new Client({ name: "syndicate-check", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));

    try {
      const ingest = await fetch(`${base}/ingest`, {
        method: "POST",
        headers: { "content-type": "text/tab-separated-values" },
        body,
      });
      expect(ingest.status).toBe(200);

      await client.connect(transport);
      const rawRead = await client.readResource({ uri: LINEPROS_STREAM_URI });
      const rawText = (rawRead.contents[0] as { text: string }).text;
      // Zero raw IP leakage anywhere in stored/served TSV lines (even malformed entries).
      expect(rawText).not.toContain(sharedIp);
      expect(rawText).not.toContain(soloIp);
      expect(rawText).not.toContain("invalid-ip-literal");
      expect(rawText).toContain(expectedMasked);
      expect(rawText).toContain("[REDACTED_IP]");

      const corr = await client.callTool({
        name: "correlate_syndicate_activity",
        arguments: { minPlayers: 2, minRows: 2 },
      });
      expect(corr.isError).toBe(false);
      const report = corr.structuredContent as {
        uniqueRows: number;
        rowsWithMaskedIp: number;
        flaggedClusters: number;
        clusters: Array<{
          ipMasked: string;
          rows: number;
          distinctPlayers: number;
          distinctAgents: number;
          distinctEvents: number;
          riskCents: number;
          players: string[];
          agents: string[];
          eventIds: number[];
        }>;
      };
      expect(JSON.stringify(report)).not.toContain(sharedIp);
      expect(JSON.stringify(report)).not.toContain(soloIp);
      expect(report).toMatchObject({
        uniqueRows: 4,
        rowsWithMaskedIp: 3,
        flaggedClusters: 1,
        clusters: [
          {
            ipMasked: expectedMasked,
            rows: 2,
            distinctPlayers: 2,
            distinctAgents: 2,
            distinctEvents: 1,
            riskCents: 50000,
            players: ["ACCT_A", "ACCT_B"],
            agents: ["AG_1", "AG_2"],
            eventIds: [9001],
          },
        ],
      });
    } finally {
      await client.close();
      stream.closeAll();
      await server.stop(true);
    }
  });

  test("isMaskedIpPrefixHash and maskIpPrefixHash pass through pre-masked /24 and /48 hashes", () => {
    const preMaskedV4 = "198.51.100.0/24#deadbeef";
    const preMaskedV6 = "2001:db8:abcd::/48#01234567";
    expect(isMaskedIpPrefixHash(preMaskedV4)).toBe(true);
    expect(isMaskedIpPrefixHash(preMaskedV6)).toBe(true);
    expect(isMaskedIpPrefixHash("999.0.0.0/24#deadbeef")).toBe(false);
    expect(isMaskedIpPrefixHash("198.51.100.42")).toBe(false);
    expect(maskIpPrefixHash(preMaskedV4)).toBe(preMaskedV4);
    expect(maskIpPrefixHash(preMaskedV6)).toBe(preMaskedV6);
  });

  test("GET /ingest/ws streams exact-cents structured deltas, enforces Origin/Bearer, and triggers SSE notifications", async () => {
    const token = "ws-relay-secret-token";
    const { server, stream } = startLineProsMcpServer({
      port: 0,
      ingestToken: token,
      heartbeatMs: 500,
      ingestAllowedOrigins: new Set(["https://relay.example.test"]),
    });
    const httpBase = `http://127.0.0.1:${server.port}`;
    const wsUrl = `ws://127.0.0.1:${server.port}/ingest/ws`;
    const client = new Client({ name: "ws-sse-reader", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`${httpBase}/mcp`),
    );
    const sseAbort = new AbortController();

    // Disallowed Origin on /ingest/ws and opted-in relay origin on /mcp both fail closed with 403.
    const evilWs = await fetch(`${httpBase}/ingest/ws`, {
      headers: {
        origin: "https://evil.com",
        authorization: `Bearer ${token}`,
      },
    });
    expect(evilWs.status).toBe(403);
    const relayOnMcp = await fetch(`${httpBase}/mcp`, {
      method: "POST",
      headers: {
        origin: "https://relay.example.test",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(relayOnMcp.status).toBe(403);

    // Missing Bearer on /ingest/ws fails closed with 401.
    const unauthWs = await fetch(`${httpBase}/ingest/ws`, {
      headers: { origin: "https://relay.example.test" },
    });
    expect(unauthWs.status).toBe(401);

    // Plain GET without Upgrade returns 426.
    const noUpgrade = await fetch(`${httpBase}/ingest/ws`, {
      headers: {
        origin: "https://relay.example.test",
        authorization: `Bearer ${token}`,
      },
    });
    expect(noUpgrade.status).toBe(426);

    const ws = new WebSocket(wsUrl, {
      perMessageDeflate: false,
      headers: {
        origin: "https://relay.example.test",
        authorization: `Bearer ${token}`,
      },
    });

    const replies: Array<Record<string, unknown>> = [];
    const waitForReplies = async (count: number) => {
      const deadline = Date.now() + 2_000;
      while (replies.length < count && Date.now() < deadline) {
        await Bun.sleep(10);
      }
      expect(replies.length).toBeGreaterThanOrEqual(count);
    };

    try {
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("ws failed")), {
          once: true,
        });
      });
      ws.addEventListener("message", (evt) => {
        replies.push(JSON.parse(String(evt.data)) as Record<string, unknown>);
      });

      await client.connect(transport);
      await client.subscribeResource({ uri: LINEPROS_STREAM_URI });
      const sseRes = await fetch(`${httpBase}/mcp`, {
        headers: { "Mcp-Session-Id": transport.sessionId! },
        signal: sseAbort.signal,
      });
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();

      ws.send(JSON.stringify({ type: "ping" }));
      await waitForReplies(1);
      expect(replies[0]).toMatchObject({ type: "pong", writeSeq: 0 });

      // Send exact-cents structured delta with pre-masked IP and Free Play flag.
      const preMasked = "198.51.100.0/24#aabbccdd";
      ws.send(
        JSON.stringify({
          type: "delta",
          rows: [
            {
              betGroup: 500,
              betId: 5001,
              ticketId: 95001,
              eventId: 197769801,
              player: "P_DELTA_1",
              agent: "AG_DELTA",
              status: "pending",
              risk: 883.41,
              toWin: 158.26,
              result: 0,
              ipMasked: preMasked,
            },
            {
              betGroup: 501,
              betId: 5002,
              ticketId: 95002,
              eventId: 197769801,
              player: "P_DELTA_2",
              agent: "AG_DELTA",
              status: "half lose",
              riskCents: 2050,
              toWinCents: -300,
              resultCents: -1025,
              freePlay: true,
              ip: "203.0.113.15",
            },
          ],
        }),
      );
      await waitForReplies(2);
      expect(replies[1]).toMatchObject({
        type: "ack",
        ok: true,
        accepted: 2,
        inserted: 2,
        updated: 0,
        rejected: 0,
      });

      // Re-grade row 5001 over the same socket -> updated: 1.
      ws.send(
        JSON.stringify({
          betGroup: 500,
          betId: 5001,
          ticketId: 95001,
          eventId: 197769801,
          player: "P_DELTA_1",
          agent: "AG_DELTA",
          status: "win",
          risk: 883.41,
          toWin: 158.26,
          result: 158.26,
          ipMasked: preMasked,
        }),
      );
      await waitForReplies(3);
      expect(replies[2]).toMatchObject({
        type: "ack",
        ok: true,
        accepted: 1,
        inserted: 0,
        updated: 1,
      });

      // Repeated raw IPv4 hits the memoized table and preserves correlation without leaking raw IP.
      ws.send(
        JSON.stringify({
          rows: [
            {
              betGroup: 502,
              betId: 5003,
              ticketId: 95003,
              eventId: 197769801,
              player: "P_DELTA_3",
              agent: "AG_DELTA",
              status: "lose",
              riskCents: 1000,
              toWinCents: 900,
              resultCents: -1000,
              ip: "203.0.113.15",
            },
          ],
        }),
      );
      await waitForReplies(4);
      expect(replies[3]).toMatchObject({ type: "ack", ok: true, accepted: 1 });

      // Invalid JSON frame returns structured error without dropping socket.
      ws.send("{bad-json");
      await waitForReplies(5);
      expect(replies[4]).toMatchObject({ type: "error", code: "INVALID_JSON" });

      // Verify SSE notification arrived and exact cents / pre-masked IP / memoized IPv4 survived.
      let sseBuf = "";
      const sseDeadline = Date.now() + 2_000;
      while (Date.now() < sseDeadline) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += dec.decode(value, { stream: true });
        if (sseBuf.includes("notifications/resources/updated")) break;
      }
      sseAbort.abort();
      await reader.cancel().catch(() => {});
      expect(sseBuf).toContain("notifications/resources/updated");

      const sum = await client.callTool({
        name: "summarize_bet_history",
        arguments: {},
      });
      expect(sum.structuredContent).toMatchObject({
        uniqueRows: 3,
        cashRiskCents: 89341,
        freePlayRiskCents: 2050,
        statusCounts: {
          pending: 0,
          win: 1,
          lose: 1,
          cancel: 0,
          push: 0,
          half_win: 0,
          half_lose: 1,
        },
        tickets: {
          total: 3,
          graded: 3,
          pending: 0,
          singleLegTicketCount: 3,
          multiLegTicketCount: 0,
          singleLegGradedResultCents: 13801,
          compoundedMultiLegPayout: null,
        },
      });

      const corr = await client.callTool({
        name: "correlate_syndicate_activity",
        arguments: { minPlayers: 2, minRows: 2 },
      });
      const corrStr = JSON.stringify(corr.structuredContent);
      expect(corrStr).not.toContain("203.0.113.15");
      expect(corrStr).toContain(maskIpPrefixHash("203.0.113.15")!);
      const rawRead = await client.readResource({ uri: LINEPROS_STREAM_URI });
      const rawText = (rawRead.contents[0] as { text: string }).text;
      expect(rawText).toContain(preMasked);
      expect(rawText).not.toContain("203.0.113.15");
    } finally {
      ws.close();
      sseAbort.abort();
      await client.close();
      stream.closeAll();
      await server.stop(true);
    }
  });

  test("supports deterministic using / await using disposal, STREAM_CLOSED guards, WS teardown, and O(1) memoryCost", async () => {
    let ref: ReturnType<typeof createLineProsMcpStream> | undefined;
    {
      using stream = createLineProsMcpStream({ capacity: 16 });
      ref = stream;
      const beforeMem = stream.ring.memoryCost();
      expect(beforeMem.typedArrayBytes).toBeGreaterThan(0);
      expect(beforeMem.rawTsvBytes).toBe(0);
      expect(beforeMem.labelTableBytes).toBe(0);
      expect(stream.ring.estimatedSize()).toBe(beforeMem.totalBytes);

      const pushRes = stream.onUpstreamStructuredRow({
        betGroup: 10,
        betId: 1001,
        ticketId: 9001,
        eventId: 55501,
        player: "P_MEM",
        agent: "AG_MEM",
        status: "pending",
        riskCents: 1000,
        toWinCents: 900,
        resultCents: 0,
      });
      expect(pushRes.ok).toBe(true);
      const afterMem = stream.ring.memoryCost();
      expect(afterMem.rawTsvBytes).toBeGreaterThan(0);
      expect(afterMem.labelTableBytes).toBeGreaterThan(0);
      expect(afterMem.totalBytes).toBe(
        afterMem.typedArrayBytes +
          afterMem.rawTsvBytes +
          afterMem.labelTableBytes,
      );
      expect(stream.ring.estimatedSize()).toBe(afterMem.totalBytes);

      // Re-grading with same length keeps rawTsvBytes and labelTableBytes stable.
      stream.onUpstreamStructuredRow({
        betGroup: 10,
        betId: 1001,
        ticketId: 9001,
        eventId: 55501,
        player: "P_MEM",
        agent: "AG_MEM",
        status: "pending",
        riskCents: 1000,
        toWinCents: 900,
        resultCents: 0,
      });
      expect(stream.ring.memoryCost()).toEqual(afterMem);

      const init = await stream.handleRequest(
        new Request("http://127.0.0.1:9999/mcp", {
          method: "POST",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {},
          }),
        }),
      );
      expect(init.status).toBe(200);
      expect(stream.sessionCount()).toBe(1);
      expect(stream.disposed).toBe(false);
    }
    expect(ref.disposed).toBe(true);
    expect(ref.sessionCount()).toBe(0);
    expect(ref.onUpstreamBetRow("", [])).toEqual({
      ok: false,
      error: "STREAM_CLOSED",
    });
    expect(
      ref.onUpstreamStructuredRow({
        betGroup: 11,
        betId: 1002,
        ticketId: 9002,
        eventId: 55501,
        status: "win",
        riskCents: 500,
        toWinCents: 500,
      }),
    ).toEqual({ ok: false, error: "STREAM_CLOSED" });
    expect(ref.ingestWsPayload('{"type":"ping"}')).toEqual({
      type: "error",
      code: "STREAM_CLOSED",
    });
    expect(ref.ring.stats().uniqueRows).toBe(1);
    const closedRes = await ref.handleRequest(
      new Request("http://127.0.0.1:9999/healthz"),
    );
    expect(closedRes.status).toBe(503);
    expect(await closedRes.json()).toEqual({
      error: { code: "STREAM_CLOSED" },
    });

    let serverRef: ReturnType<typeof startLineProsMcpServer> | undefined;
    let port = 0;
    let closePromise: Promise<number> | undefined;
    {
      await using started = startLineProsMcpServer({ port: 0, capacity: 16 });
      serverRef = started;
      port = started.server.port ?? 0;
      expect(started.closed).toBe(false);
      const health = (await (
        await fetch(`http://127.0.0.1:${port}/healthz`)
      ).json()) as {
        ok: boolean;
        memory: { totalBytes: number; typedArrayBytes: number };
      };
      expect(health.ok).toBe(true);
      expect(health.memory.totalBytes).toBe(health.memory.typedArrayBytes);

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ingest/ws`, {
        perMessageDeflate: false,
      });
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("ws error")), {
          once: true,
        });
      });
      const ackPromise = new Promise<Record<string, unknown>>((resolve) => {
        ws.addEventListener(
          "message",
          (evt) => resolve(JSON.parse(String(evt.data))),
          { once: true },
        );
      });
      closePromise = new Promise<number>((resolve) => {
        ws.addEventListener("close", (evt) => resolve(evt.code), {
          once: true,
        });
      });
      ws.send(
        JSON.stringify({
          betGroup: 1,
          betId: 1,
          ticketId: 10,
          eventId: 100,
          status: "win",
          riskCents: 1000,
          toWinCents: 900,
          resultCents: 900,
        }),
      );
      const ack = await ackPromise;
      expect(ack).toMatchObject({ type: "ack", ok: true, accepted: 1 });
      expect(typeof ack.durationMs).toBe("number");
      expect((ack.durationMs as number) >= 0).toBe(true);
      expect(started.wsConnectionCount()).toBe(1);
      // Exit `await using` block with WS still open — automatic async disposal closes it with 1001.
    }
    const wsCloseCode = await closePromise!;
    expect(wsCloseCode).toBe(1001);
    expect(serverRef.closed).toBe(true);
    expect(serverRef.stream.disposed).toBe(true);
    expect(serverRef.wsConnectionCount()).toBe(0);
    await expect(serverRef.close()).resolves.toBeUndefined();
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });
});

describe("Security & lifecycle regressions", () => {
  test("tightens masked IP validation, validates IPv6 hextets, and uses keyed HMAC-SHA256", () => {
    // Valid canonical masks
    expect(isMaskedIpPrefixHash("0.0.0.0/24#deadbeef")).toBe(true);
    expect(isMaskedIpPrefixHash("198.51.100.0/24#deadbeef")).toBe(true);
    expect(isMaskedIpPrefixHash("2001::/48#01234567")).toBe(true);
    expect(isMaskedIpPrefixHash("2001:db8::/48#01234567")).toBe(true);
    expect(isMaskedIpPrefixHash("2001:db8:abcd::/48#01234567")).toBe(true);

    // Invalid IPv4 leading zeros
    expect(isMaskedIpPrefixHash("01.2.3.0/24#deadbeef")).toBe(false);
    expect(isMaskedIpPrefixHash("192.002.1.0/24#deadbeef")).toBe(false);
    expect(isMaskedIpPrefixHash("00.0.0.0/24#deadbeef")).toBe(false);

    // Invalid IPv6 masks (too many groups, embedded ::, extra colons, bad hextet length, zero groups)
    expect(isMaskedIpPrefixHash("a:b:c:d::/48#01234567")).toBe(false);
    expect(isMaskedIpPrefixHash("1:2:3:4:5:6:7:8::/48#01234567")).toBe(false);
    expect(isMaskedIpPrefixHash("a::b::/48#01234567")).toBe(false);
    expect(isMaskedIpPrefixHash(":::::::::::/48#01234567")).toBe(false);
    expect(isMaskedIpPrefixHash("2001:0db88:abcd::/48#01234567")).toBe(false);
    expect(isMaskedIpPrefixHash("::/48#01234567")).toBe(false);

    // Arbitrary colon strings and IPv4-embedded IPv6 must not pass through expandIpv6Groups
    expect(maskIpPrefixHash("user:secret:tok:1:2:3:4:5")).toBeNull();
    expect(maskIpPrefixHash("notanip::1")).toBeNull();
    expect(maskIpPrefixHash("192.0.2.1::1")).toBeNull();
    expect(maskIpPrefixHash("::ffff:192.0.2.1")).toBeNull();
    expect(maskIpPrefixHash("1:2:3:4:5:6:7:8::")).toBeNull();

    // Keyed HMAC-SHA256 must differ from unsalted SHA-256 while remaining intra-process deterministic
    const rawV4 = "192.0.2.42";
    const unsaltedV4 = createHash("sha256")
      .update(rawV4, "utf8")
      .digest("hex")
      .slice(0, 8);
    expect(maskIpPrefixHash(rawV4)).toBe(maskIpPrefixHash(rawV4));
    expect(maskIpPrefixHash(rawV4)).not.toBe(`192.0.2.0/24#${unsaltedV4}`);

    const rawV6 = "2001:db8:abcd:12::1";
    const unsaltedV6 = createHash("sha256")
      .update("2001:db8:abcd:12:0:0:0:1", "utf8")
      .digest("hex")
      .slice(0, 8);
    expect(maskIpPrefixHash(rawV6)).toBe(maskIpPrefixHash(rawV6));
    expect(maskIpPrefixHash(rawV6)).not.toBe(
      `2001:db8:abcd::/48#${unsaltedV6}`,
    );
  });

  test("scrubs raw IPv4/IPv6 literals when columnMap.ip === -1 or in secondary columns, and rejects tab/newline in string[]", async () => {
    const ring = new BetHistoryRing(8);
    const v4 = "198.51.100.77";
    const v6 = "2001:db8:abcd:0001::9";
    const v4Mapped = "::ffff:192.0.2.55";
    const preMasked = "203.0.113.0/24#cafebabe";
    const cols = [
      "10",
      "1001",
      "2001",
      `user_${v4}`,
      "AGENT1",
      "2026-12-14T22:00:00Z",
      "pending",
      "-110",
      "110.00",
      "100.00",
      "0.00",
      "0.00",
      `[${v6}]:8080`,
      `${v4Mapped} ${preMasked}`,
      "55501",
    ];
    const res = ring.push(cols.join("\t"), cols);
    expect(res.ok).toBe(true);

    const tsv = ring.readSince(0, "tsv").text;
    const ndjson = ring.readSince(0, "ndjson").text;
    for (const out of [tsv, ndjson]) {
      expect(out).not.toContain(v4);
      expect(out).not.toContain(v6);
      expect(out).not.toContain(v4Mapped);
      expect(out).not.toContain("192.0.2.55");
      expect(out).toContain(maskIpPrefixHash(v4)!);
      expect(out).toContain(maskIpPrefixHash(v6)!);
      expect(out).toContain("[REDACTED_IP]");
      expect(out).toContain(preMasked);
      expect(out).toContain("2026-12-14T22:00:00Z");
    }

    // Secondary raw IP in non-IP column when columnMap.ip >= 0 is also scrubbed
    const colMap = resolveTsvColumnMap([
      "Bet group",
      "Bet id",
      "Ticket #",
      "Player",
      "Agent",
      "Status",
      "Bet",
      "To win",
      "Result",
      "Event Id",
      "IP",
      "Notes",
    ])!;
    const secCols = [
      "11",
      "1002",
      "2002",
      "P2",
      "AG2",
      "pending",
      "50.00",
      "45.00",
      "0.00",
      "55502",
      "192.0.2.10",
      `alt=${v4}`,
    ];
    expect(ring.push(secCols.join("\t"), secCols, colMap).ok).toBe(true);
    const secOut = ring.readSince(1, "tsv").text;
    expect(secOut).not.toContain("192.0.2.10");
    expect(secOut).not.toContain(v4);
    expect(secOut).toContain(maskIpPrefixHash("192.0.2.10")!);
    expect(secOut).toContain(maskIpPrefixHash(v4)!);

    // JSON string[] ingest rejects cells containing \t, \r, or \n
    using stream = createLineProsMcpStream({ capacity: 8 });
    for (const badCell of ["bad\tcell", "bad\ncell", "bad\rcell"]) {
      const row = makeTsvRow({ group: 1, betId: 1 }).cols;
      row[3] = badCell;
      const resp = await stream.handleRequest(
        new Request("http://127.0.0.1:9999/ingest", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ rows: [row] }),
        }),
      );
      expect(resp.status).toBe(400);
    }
    const wsReply = stream.ingestWsPayload(
      JSON.stringify([["Bet group", "Bet\tid", "Ticket #"]]),
    );
    expect(wsReply).toMatchObject({ type: "error", code: "INVALID_PAYLOAD" });
  });

  test("rejects uint32/int32/float overflows, guards nextPowerOfTwo, and caps LINEPROS_RING_SLOTS", async () => {
    expect(parseMoneyCents("1e20")).toBeNull();
    expect(parseMoneyCents("1e308")).toBeNull();
    expect(parseMoneyCents("25000000.00")).toBeNull();
    expect(parseMoneyCents("-25000000.00")).toBeNull();
    expect(parseMoneyCents("30000000.00", false, "uint32")).toBe(3_000_000_000);
    expect(parseMoneyCents("50000000.00", false, "uint32")).toBeNull();

    const ring = new BetHistoryRing(8);
    expect(
      ring.push(
        makeTsvRow({ group: 1, betId: 1 }).line.replace("1\t", "123.9\t"),
        Object.assign(makeTsvRow({ group: 1, betId: 1 }).cols, { 0: "123.9" }),
      ).ok,
    ).toBe(false);
    const wrappedId = makeTsvRow({ group: 1, betId: 1 });
    wrappedId.cols[1] = "4294967297";
    expect(ring.push(wrappedId.cols.join("\t"), wrappedId.cols).ok).toBe(false);
    const hugeRisk = makeTsvRow({ group: 1, betId: 2, risk: "50000000.00" });
    expect(ring.push(hugeRisk.line, hugeRisk.cols).ok).toBe(false);
    const hugeToWin = makeTsvRow({ group: 1, betId: 3, toWin: "25000000.00" });
    expect(ring.push(hugeToWin.line, hugeToWin.cols).ok).toBe(false);
    const infResult = makeTsvRow({ group: 1, betId: 4, result: "1e308" });
    expect(ring.push(infResult.line, infResult.cols).ok).toBe(false);

    // Structured row overflow checks
    expect(
      ring.pushStructured({
        betGroup: 4294967297,
        betId: 1,
        ticketId: 1,
        eventId: 1,
        status: "win",
        riskCents: 100,
        toWinCents: 100,
      }).ok,
    ).toBe(false);
    expect(
      ring.pushStructured({
        betGroup: 1,
        betId: 1,
        ticketId: 1,
        eventId: 1,
        status: "win",
        riskCents: 5e9,
        toWinCents: 100,
      }).ok,
    ).toBe(false);
    expect(
      ring.pushStructured({
        betGroup: 1,
        betId: 1,
        ticketId: 1,
        eventId: 1,
        status: "win",
        riskCents: 100,
        toWinCents: 2.5e9,
      }).ok,
    ).toBe(false);
    expect(
      ring.pushStructured({
        betGroup: 1,
        betId: 1,
        ticketId: 1,
        eventId: 1,
        status: "win",
        risk: 1e308,
        toWinCents: 100,
      }).ok,
    ).toBe(false);
    expect(
      ring.pushStructured({
        betGroup: 1,
        betId: 1,
        ticketId: 1,
        eventId: 1,
        status: "win",
        riskCents: 100.5,
        toWinCents: 100,
      }).ok,
    ).toBe(false);
    expect(ring.stats().uniqueRows).toBe(0);

    // nextPowerOfTwo guard rejects > 0x4000_0000 via BetHistoryRing constructor (capacity * 2)
    expect(() => new BetHistoryRing(0x2000_0001)).toThrow(
      /nextPowerOfTwo input out of bounds/,
    );

    // LINEPROS_RING_SLOTS cap at 1_048_576 falls back to default
    const prev = Bun.env.LINEPROS_RING_SLOTS;
    Bun.env.LINEPROS_RING_SLOTS = "2000000";
    try {
      await using started = startLineProsMcpServer({ port: 0 });
      expect(started.stream.ring.stats().capacity).toBe(LINEPROS_RING_SLOTS);
    } finally {
      if (prev === undefined) delete Bun.env.LINEPROS_RING_SLOTS;
      else Bun.env.LINEPROS_RING_SLOTS = prev;
    }
  });

  test("does not poison IPv4 memo or syndicate clusters with OTHER after MAX_IP_BUCKETS overflow", () => {
    const ring = new BetHistoryRing(2100);
    // Fill all 2,047 unique masked IP buckets (indices 1..2047)
    for (let i = 0; i < 2047; i += 1) {
      const a = 10;
      const b = (i >>> 8) & 0xff;
      const c = i & 0xff;
      const res = ring.pushStructured({
        betGroup: i + 1,
        betId: i + 1,
        ticketId: i + 1,
        eventId: 9001,
        player: `P_FILL_${i}`,
        agent: "AG_FILL",
        status: "pending",
        riskCents: 100,
        toWinCents: 100,
        ip: `${a}.${b}.${c}.1`,
      });
      expect(res.ok).toBe(true);
    }

    // Overflow with 3 unrelated IPs and repeat the third IP
    const over1 = "10.253.1.1";
    const over2 = "10.254.1.1";
    const over3 = "10.255.1.1";
    const expectedOver3 = maskIpPrefixHash(over3)!;
    const seqBefore = ring.writeSeq;
    for (const [idx, ip] of [over1, over2, over3, over3].entries()) {
      expect(
        ring.pushStructured({
          betGroup: 5000 + idx,
          betId: 5000 + idx,
          ticketId: 5000 + idx,
          eventId: 9002,
          player: `P_OVER_${idx}`,
          agent: "AG_OVER",
          status: "pending",
          riskCents: 200,
          toWinCents: 200,
          ip,
        }).ok,
      ).toBe(true);
    }

    const overflowText = ring.readSince(seqBefore, "tsv").text;
    expect(overflowText).not.toContain("OTHER");
    expect(overflowText.split(expectedOver3).length - 1).toBe(2);

    const report = ring.correlateSyndicateActivity({
      minPlayers: 2,
      minRows: 2,
    });
    expect(report.clusters.some((c) => c.ipMasked === "OTHER")).toBe(false);
    expect(report.flaggedClusters).toBe(0);
  });

  test("filtered summarize() preserves full-ring parlay leg counts and prevents payout leakage", () => {
    const ring = new BetHistoryRing(16);
    // 2-leg parlay betGroup=1 spanning two statuses, two events, and two agents
    expect(
      ring.pushStructured({
        betGroup: 1,
        betId: 101,
        ticketId: 1001,
        eventId: 100,
        player: "P1",
        agent: "AG_A",
        status: "win",
        riskCents: 10000,
        toWinCents: 25000,
        resultCents: 25000,
      }).ok,
    ).toBe(true);
    expect(
      ring.pushStructured({
        betGroup: 1,
        betId: 102,
        ticketId: 1002,
        eventId: 200,
        player: "P1",
        agent: "AG_B",
        status: "lose",
        riskCents: 10000,
        toWinCents: 12000,
        resultCents: -10000,
      }).ok,
    ).toBe(true);
    // Single-leg ticket on event 100 / AG_A
    expect(
      ring.pushStructured({
        betGroup: 2,
        betId: 201,
        ticketId: 2001,
        eventId: 100,
        player: "P2",
        agent: "AG_A",
        status: "win",
        riskCents: 5000,
        toWinCents: 4500,
        resultCents: 4500,
      }).ok,
    ).toBe(true);

    const byStatus = ring.summarize({ status: "win" });
    expect(byStatus.matchedRows).toBe(2);
    expect(byStatus.tickets).toMatchObject({
      total: 2,
      singleLegTicketCount: 1,
      multiLegTicketCount: 1,
      singleLegGradedResultCents: 4500,
      singleLegGradedHouseProfitCents: -4500,
      statusCounts: { win: 1, lose: 1 },
    });

    const byEvent = ring.summarize({ eventId: 100 });
    expect(byEvent.tickets).toMatchObject({
      total: 2,
      singleLegTicketCount: 1,
      multiLegTicketCount: 1,
      singleLegGradedResultCents: 4500,
      singleLegGradedHouseProfitCents: -4500,
      statusCounts: { win: 1, lose: 1 },
    });

    const byAgent = ring.summarize({ agent: "AG_A" });
    expect(byAgent.tickets).toMatchObject({
      total: 2,
      singleLegTicketCount: 1,
      multiLegTicketCount: 1,
      singleLegGradedResultCents: 4500,
      singleLegGradedHouseProfitCents: -4500,
      statusCounts: { win: 1, lose: 1 },
    });

    const noMatch = ring.summarize({ agent: "AG_B", status: "pending" });
    expect(noMatch.matchedRows).toBe(0);
    expect(noMatch.tickets.total).toBe(0);
  });

  test("handles post-read disposal TOCTOU, streaming 413 cap, SSE abort listener cleanup, WS cap, empty Origin, and non-loopback /mcp + /healthz auth", async () => {
    // 1. Post-body-read disposal TOCTOU returns 503 STREAM_CLOSED on /mcp and /ingest
    const raceStream = createLineProsMcpStream({ capacity: 8 });
    let releaseInit!: () => void;
    const initBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
          ),
        );
        releaseInit = () => controller.close();
      },
    });
    const initReqPromise = raceStream.handleRequest(
      new Request("http://127.0.0.1:9999/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: initBody,
      }),
    );
    let releaseIngest!: () => void;
    const ingestBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("only\ttwo"));
        releaseIngest = () => controller.close();
      },
    });
    const ingestReqPromise = raceStream.handleRequest(
      new Request("http://127.0.0.1:9999/ingest", {
        method: "POST",
        headers: { "content-type": "text/tab-separated-values" },
        body: ingestBody,
      }),
    );
    raceStream.dispose();
    releaseInit();
    releaseIngest();
    const initRaceRes = await initReqPromise;
    const ingestRaceRes = await ingestReqPromise;
    expect(initRaceRes.status).toBe(503);
    expect(await initRaceRes.json()).toEqual({
      error: { code: "STREAM_CLOSED" },
    });
    expect(ingestRaceRes.status).toBe(503);
    expect(await ingestRaceRes.json()).toEqual({
      error: { code: "STREAM_CLOSED" },
    });
    expect(raceStream.sessionCount()).toBe(0);

    // 2. Streaming body cap rejects spoofed content-length / chunked streams before buffering all chunks
    using capStream = createLineProsMcpStream({ maxBodyBytes: 64 });
    let pulledMcpChunks = 0;
    const hugeMcpBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledMcpChunks += 1;
        controller.enqueue(new Uint8Array(40).fill(97));
      },
    });
    const mcpTooBig = await capStream.handleRequest(
      new Request("http://127.0.0.1:9999/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "10",
        },
        body: hugeMcpBody,
      }),
    );
    expect(mcpTooBig.status).toBe(413);
    expect(pulledMcpChunks).toBeLessThanOrEqual(2);

    let pulledIngestChunks = 0;
    const hugeIngestBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledIngestChunks += 1;
        controller.enqueue(new Uint8Array(40).fill(98));
      },
    });
    const ingestTooBig = await capStream.handleRequest(
      new Request("http://127.0.0.1:9999/ingest", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: hugeIngestBody,
      }),
    );
    expect(ingestTooBig.status).toBe(413);
    expect(pulledIngestChunks).toBeLessThanOrEqual(2);

    // 3. SSE cleanup removes abort listener on DELETE /mcp
    using sseStream = createLineProsMcpStream({ heartbeatMs: 1_000 });
    const sseInit = await sseStream.handleRequest(
      new Request("http://127.0.0.1:9999/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
    );
    const sid = sseInit.headers.get("Mcp-Session-Id")!;
    const ac = new AbortController();
    let added = 0;
    let removed = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((
      ...args: Parameters<AbortSignal["addEventListener"]>
    ) => {
      if (args[0] === "abort") added += 1;
      origAdd(...args);
    }) as typeof ac.signal.addEventListener;
    ac.signal.removeEventListener = ((
      ...args: Parameters<AbortSignal["removeEventListener"]>
    ) => {
      if (args[0] === "abort") removed += 1;
      origRemove(...args);
    }) as typeof ac.signal.removeEventListener;
    const sseRes = await sseStream.handleRequest(
      new Request("http://127.0.0.1:9999/mcp", {
        method: "GET",
        headers: { "Mcp-Session-Id": sid },
        signal: ac.signal,
      }),
    );
    expect(sseRes.status).toBe(200);
    expect(added).toBe(1);
    const delRes = await sseStream.handleRequest(
      new Request("http://127.0.0.1:9999/mcp", {
        method: "DELETE",
        headers: { "Mcp-Session-Id": sid },
      }),
    );
    expect(delRes.status).toBe(204);
    expect(removed).toBe(1);

    // 4. Empty Origin: "" rejected with 403 while omitted Origin stays allowed
    using originStream = createLineProsMcpStream({
      allowedOrigins: new Set(["http://127.0.0.1:9999"]),
    });
    const emptyOriginMcp = await originStream.handleRequest(
      new Request("http://127.0.0.1:9999/mcp", {
        method: "POST",
        headers: { origin: "" },
        body: "{}",
      }),
    );
    expect(emptyOriginMcp.status).toBe(403);
    expect(await emptyOriginMcp.json()).toEqual({
      error: { code: "FORBIDDEN_ORIGIN" },
    });
    const emptyOriginIngest = await originStream.handleRequest(
      new Request("http://127.0.0.1:9999/ingest", {
        method: "POST",
        headers: { origin: "", "content-type": "text/plain" },
        body: "",
      }),
    );
    expect(emptyOriginIngest.status).toBe(403);
    const noOriginInit = await originStream.handleRequest(
      new Request("http://127.0.0.1:9999/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
    );
    expect(noOriginInit.status).toBe(200);

    // 5. Non-loopback host and requireMcpAuth: true fail closed with 401 on /mcp and /healthz
    using remoteStream = createLineProsMcpStream();
    for (const path of ["/healthz", "/mcp", "/ingest", "/ingest/ws"]) {
      const method = path === "/ingest" || path === "/mcp" ? "POST" : "GET";
      const res = await remoteStream.handleRequest(
        new Request(`http://example.com${path}`, {
          method,
          ...(method === "POST" ? { body: "{}" } : {}),
        }),
      );
      expect(res.status).toBe(401);
    }

    const token = "mcp-admin-secret-token";
    using authStream = createLineProsMcpStream({
      requireMcpAuth: true,
      ingestToken: token,
    });
    expect(
      (
        await authStream.handleRequest(
          new Request("http://127.0.0.1:9999/healthz"),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await authStream.handleRequest(
          new Request("http://127.0.0.1:9999/mcp", {
            method: "POST",
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
            }),
          }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await authStream.handleRequest(
          new Request("http://127.0.0.1:9999/healthz", {
            headers: { authorization: `Bearer ${token}` },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await authStream.handleRequest(
          new Request("http://127.0.0.1:9999/mcp", {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
            }),
          }),
        )
      ).status,
    ).toBe(200);

    // 6. maxWsConnections cap returns 503 for excess upgrades and frees slot on close
    await using wsServer = startLineProsMcpServer({
      port: 0,
      maxWsConnections: 1,
    });
    const wsPort = wsServer.server.port ?? 0;
    const ws1 = new WebSocket(`ws://127.0.0.1:${wsPort}/ingest/ws`, {
      perMessageDeflate: false,
    });
    await new Promise<void>((resolve, reject) => {
      ws1.addEventListener("open", () => resolve(), { once: true });
      ws1.addEventListener("error", () => reject(new Error("ws1 failed")), {
        once: true,
      });
    });
    expect(wsServer.wsConnectionCount()).toBe(1);
    const excessRes = await fetch(`http://127.0.0.1:${wsPort}/ingest/ws`, {
      headers: { upgrade: "websocket", connection: "Upgrade" },
    });
    expect(excessRes.status).toBe(503);
    expect(await excessRes.json()).toEqual({
      error: { code: ERR_OPS_QUEUE_FULL },
    });
    const ws1Closed = new Promise<void>((resolve) => {
      ws1.addEventListener("close", () => resolve(), { once: true });
    });
    ws1.close();
    await ws1Closed;
    const wsCloseDeadline = Date.now() + 1_000;
    while (wsServer.wsConnectionCount() > 0 && Date.now() < wsCloseDeadline) {
      await Bun.sleep(5);
    }
    expect(wsServer.wsConnectionCount()).toBe(0);
    const ws2 = new WebSocket(`ws://127.0.0.1:${wsPort}/ingest/ws`, {
      perMessageDeflate: false,
    });
    await new Promise<void>((resolve, reject) => {
      ws2.addEventListener("open", () => resolve(), { once: true });
      ws2.addEventListener("error", () => reject(new Error("ws2 failed")), {
        once: true,
      });
    });
    ws2.close();
  });

  test("saves and restores atomic zstd ring snapshots (crc32, pre-check, rotation, orphan cleanup, saltMismatch)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "linepros-zst-test-"));
    const snapPath = join(dir, "latest.jsonl.zst");
    try {
      const salt = Buffer.alloc(32, 0x42);
      setLineProsIpMaskKey(salt);
      expect(() => setLineProsIpMaskKey(new Uint8Array(16))).toThrow(
        "at least 32 bytes",
      );
      const maskedA = maskIpPrefixHash("198.51.100.77")!;
      setLineProsIpMaskKey(salt);
      const maskedB = maskIpPrefixHash("198.51.100.77")!;
      expect(maskedA).toBe(maskedB);

      const ring1 = new BetHistoryRing(64);
      ring1.pushStructured({
        betGroup: 500,
        betId: 5001,
        ticketId: 9001,
        eventId: 212386791,
        status: "win",
        riskCents: 10000,
        toWinCents: 24643,
        resultCents: 8737,
        groupResultCents: 24643,
        freePlay: false,
        agent: "AG_1",
        player: "P_1",
        ip: "198.51.100.77",
      });
      ring1.pushStructured({
        betGroup: 500,
        betId: 5002,
        ticketId: 9001,
        eventId: 212386791,
        status: "win",
        riskCents: 10000,
        toWinCents: 24643,
        resultCents: 8490,
        groupResultCents: 24643,
        freePlay: false,
        agent: "AG_1",
        player: "P_1",
        ip: "198.51.100.77",
      });

      const saved = await saveRingSnapshotZst(ring1, snapPath, {
        level: 3,
        keep: 3,
      });
      expect(saved.rows).toBe(2);
      expect(saved.compressedBytes).toBeGreaterThan(0);
      expect(saved.meta.format).toBe(1);
      expect(saved.meta.version).toBe(1);
      expect(saved.meta.crc32).toMatch(/^[0-9a-f]{8}$/);
      expect(saved.meta.saltFingerprint).toMatch(/^[0-9a-f]{16}$/);
      expect(saved.meta.saltFingerprint).toBe(
        getLineProsIpMaskSaltFingerprint(),
      );
      const emptySaved = await saveRingSnapshotZst(
        new BetHistoryRing(64),
        join(dir, "empty.jsonl.zst"),
      );
      expect(emptySaved.meta.crc32).toBe("00000000");

      const missing = await restoreRingSnapshotZst(
        new BetHistoryRing(64),
        join(dir, "nope.jsonl.zst"),
      );
      expect(missing.missing).toBe(true);
      expect(missing.loaded).toBe(0);
      expect(missing.saltMismatch).toBe(false);

      const ring2 = new BetHistoryRing(64);
      const restored = await restoreRingSnapshotZst(ring2, snapPath);
      expect(restored.missing).toBe(false);
      expect(restored.loaded).toBe(2);
      expect(restored.rejected).toBe(0);
      expect(restored.saltMismatch).toBe(false);
      expect(
        Bun.deepEquals(
          ring2.exportStructuredRows(),
          ring1.exportStructuredRows(),
          true,
        ),
      ).toBe(true);
      expect(ring2.summarize().tickets.compoundedTickets).toEqual(
        ring1.summarize().tickets.compoundedTickets,
      );
      expect(ring2.readSince(0, "tsv").text).not.toContain("198.51.100.77");
      expect(ring2.readSince(0, "tsv").text).toContain(maskedA);

      // Rotating salt surfaces saltMismatch without throwing.
      setLineProsIpMaskKey(Buffer.alloc(32, 0x99));
      const rotatedRestore = await restoreRingSnapshotZst(
        new BetHistoryRing(64),
        snapPath,
      );
      expect(rotatedRestore.loaded).toBe(2);
      expect(rotatedRestore.saltMismatch).toBe(true);
      setLineProsIpMaskKey(salt);

      // Bounded decompression guard rejects tiny maxOutputBytes cleanly.
      await expect(
        restoreRingSnapshotZst(new BetHistoryRing(64), snapPath, {
          maxOutputBytes: 16,
        }),
      ).rejects.toThrow(SnapshotCorruptError);

      // Corrupted CRC mid-payload rejects with SnapshotCorruptError("crc mismatch").
      const badCrcPath = join(dir, "bad-crc.jsonl.zst");
      const rawLine = JSON.stringify(ring1.exportStructuredRows()[0]);
      const tampered = rawLine.replace("AG_1", "AG_2");
      const badCrcBody = `${JSON.stringify({
        _meta: {
          ...saved.meta,
          rows: 1,
          uncompressedBytes: Buffer.byteLength(tampered),
          crc32: Bun.hash.crc32(new TextEncoder().encode(rawLine)).toString(16),
        },
      })}\n${tampered}`;
      await Bun.write(
        badCrcPath,
        Bun.zstdCompressSync(new TextEncoder().encode(badCrcBody)),
      );
      await expect(
        restoreRingSnapshotZst(new BetHistoryRing(64), badCrcPath),
      ).rejects.toThrow("crc mismatch");

      // Forged declared uncompressedBytes = 1<<30 fails fast in header pre-check.
      const bombPath = join(dir, "bomb.jsonl.zst");
      const bombBody = `${JSON.stringify({
        _meta: {
          ...saved.meta,
          uncompressedBytes: 1 << 30,
        },
      })}\n{}`;
      await Bun.write(
        bombPath,
        Bun.zstdCompressSync(new TextEncoder().encode(bombBody)),
      );
      await expect(
        restoreRingSnapshotZst(new BetHistoryRing(64), bombPath),
      ).rejects.toThrow("declared size exceeds bound");

      // Tampered header format/version is rejected fail-closed.
      const badPath = join(dir, "bad.jsonl.zst");
      await Bun.write(
        badPath,
        Bun.zstdCompressSync(
          new TextEncoder().encode(
            `${JSON.stringify({ _meta: { version: 99 } })}\n`,
          ),
        ),
      );
      await expect(
        restoreRingSnapshotZst(new BetHistoryRing(64), badPath),
      ).rejects.toThrow("header format/version mismatch");

      // Rotation keeps only the 3 newest rotated backups across 5 writes.
      for (let i = 0; i < 4; i += 1) {
        await saveRingSnapshotZst(ring1, snapPath, {
          keep: 3,
          sync: i === 3,
        });
      }
      const rotated = (
        await Array.fromAsync(new Bun.Glob("linepros-*.jsonl.zst").scan(dir))
      ).sort();
      expect(rotated.length).toBe(3);

      // Fully synchronous saveRingSnapshotZstSync completes before returning and rotates with scanSync.
      const syncSaved = saveRingSnapshotZstSync(ring1, snapPath, { keep: 3 });
      expect(syncSaved.rows).toBe(2);
      expect(syncSaved.retained).toBe(3);
      const syncRestored = await restoreRingSnapshotZst(
        new BetHistoryRing(64),
        snapPath,
      );
      expect(syncRestored.loaded).toBe(2);
      expect(syncRestored.meta?.crc32).toBe(syncSaved.meta.crc32);

      // Orphan .tmp.* cleanup removes leftover files at boot.
      const orphanPath = join(dir, "latest.jsonl.zst.tmp.abc");
      await Bun.write(orphanPath, "stale");
      expect(await Bun.file(orphanPath).exists()).toBe(true);
      expect(await cleanOrphanSnapshotTmp(dir)).toBe(1);
      expect(await Bun.file(orphanPath).exists()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("POST /debug/profile is loopback-only, fail-closed without token, Bearer-gated, bounded, single-flight, and captures CPU profile", async () => {
    await using noTokenSrv = startLineProsMcpServer({ port: 0, capacity: 16 });
    const noTokenBase = `http://127.0.0.1:${noTokenSrv.server.port}`;
    expect((await fetch(`${noTokenBase}/debug/profile`)).status).toBe(405);
    const noTokenRes = await fetch(`${noTokenBase}/debug/profile?ms=100`, {
      method: "POST",
    });
    expect(noTokenRes.status).toBe(403);
    expect(await noTokenRes.json()).toEqual({
      error: { code: "DEBUG_PROFILE_REQUIRES_TOKEN" },
    });

    const nonLoopback = createLineProsMcpStream({
      ingestToken: "prof-secret",
      serverHostname: "0.0.0.0",
    });
    const spoofRes = await nonLoopback.handleRequest(
      new Request("http://127.0.0.1:8790/debug/profile?ms=100", {
        method: "POST",
        headers: { authorization: "Bearer prof-secret" },
      }),
    );
    expect(spoofRes.status).toBe(403);
    expect(await spoofRes.json()).toEqual({
      error: { code: "DEBUG_PROFILE_LOOPBACK_ONLY" },
    });

    await using srv = startLineProsMcpServer({
      port: 0,
      capacity: 16,
      ingestToken: "prof-secret",
    });
    const base = `http://127.0.0.1:${srv.server.port}`;
    expect(
      (
        await fetch(`${base}/debug/profile?ms=100`, {
          method: "POST",
          headers: { origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await fetch(`${base}/debug/profile?ms=100`, { method: "POST" })).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${base}/debug/profile?ms=50`, {
          method: "POST",
          headers: { authorization: "Bearer prof-secret" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${base}/debug/profile?ms=60000`, {
          method: "POST",
          headers: { authorization: "Bearer prof-secret" },
        })
      ).status,
    ).toBe(400);

    // Concurrent calls: first captures, second gets 409 PROFILE_IN_FLIGHT.
    const [r1, r2] = await Promise.all([
      fetch(`${base}/debug/profile?ms=120`, {
        method: "POST",
        headers: { authorization: "Bearer prof-secret" },
      }),
      Bun.sleep(15).then(() =>
        fetch(`${base}/debug/profile?ms=120`, {
          method: "POST",
          headers: { authorization: "Bearer prof-secret" },
        }),
      ),
    ]);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toBe("no-store");
    const body = (await r1.json()) as {
      ok: boolean;
      nodeCount: number;
      sampleCount: number;
      profile: Record<string, unknown>;
    };
    expect(body.ok).toBe(true);
    expect(typeof body.nodeCount).toBe("number");
    expect(typeof body.profile).toBe("object");
    expect(r2.status).toBe(409);
    expect(await r2.json()).toEqual({ error: { code: "PROFILE_IN_FLIGHT" } });

    // POST /debug/heap shares identical fail-closed auth and returns V8 .heapsnapshot JSON.
    expect((await fetch(`${noTokenBase}/debug/heap`)).status).toBe(405);
    const noTokenHeap = await fetch(`${noTokenBase}/debug/heap`, {
      method: "POST",
    });
    expect(noTokenHeap.status).toBe(403);
    expect(await noTokenHeap.json()).toEqual({
      error: { code: "DEBUG_PROFILE_REQUIRES_TOKEN" },
    });
    expect((await fetch(`${base}/debug/heap`, { method: "POST" })).status).toBe(
      401,
    );
    expect(
      (
        await fetch(`${base}/debug/heap?format=jsc`, {
          method: "POST",
          headers: { authorization: "Bearer prof-secret" },
        })
      ).status,
    ).toBe(400);
    const heapRes = await fetch(`${base}/debug/heap`, {
      method: "POST",
      headers: { authorization: "Bearer prof-secret" },
    });
    expect(heapRes.status).toBe(200);
    expect(heapRes.headers.get("cache-control")).toBe("no-store");
    expect(heapRes.headers.get("content-disposition")).toContain(
      "linepros.heapsnapshot",
    );
    const heapJson = (await heapRes.json()) as {
      snapshot?: { node_count?: number; edge_count?: number };
      nodes?: unknown[];
      edges?: unknown[];
      strings?: unknown[];
    };
    expect(heapJson.snapshot?.node_count).toBeGreaterThan(0);
    expect(Array.isArray(heapJson.nodes)).toBe(true);
    expect(Array.isArray(heapJson.edges)).toBe(true);
    expect(Array.isArray(heapJson.strings)).toBe(true);
  });

  test("tools/call separates tool name lookup from call validation (-32602 vs -32601)", async () => {
    using stream = createLineProsMcpStream({ capacity: 16 });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => stream.handleRequest(req),
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const init = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      });
      const sid = init.headers.get("mcp-session-id")!;
      const callTool = async (id: number, params: unknown) => {
        const res = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": sid,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params,
          }),
        });
        return {
          status: res.status,
          body: (await res.json()) as {
            error?: { code: number; message: string };
            result?: { isError: boolean };
          },
        };
      };

      // Missing / empty / non-string params.name -> 400 / -32602 (not 404 / -32601).
      for (const badParams of [
        undefined,
        {},
        { name: "" },
        { name: "   " },
        { name: 42 },
      ]) {
        const res = await callTool(2, badParams);
        expect(res.status).toBe(400);
        expect(res.body.error?.code).toBe(-32602);
      }

      // Well-formed unknown tool name -> 404 / -32601.
      const unknown = await callTool(3, { name: "no_such_tool" });
      expect(unknown.status).toBe(404);
      expect(unknown.body.error?.code).toBe(-32601);

      // Non-object arguments -> 400 / -32602.
      for (const badArgs of [null, [], "str", 123]) {
        const res = await callTool(4, {
          name: "tail_bet_history",
          arguments: badArgs,
        });
        expect(res.status).toBe(400);
        expect(res.body.error?.code).toBe(-32602);
      }

      // Per-tool invalid argument values -> 400 / -32602 (no silent fallback).
      for (const [name, args] of [
        ["tail_bet_history", { format: "csv" }],
        ["tail_bet_history", { limit: 0 }],
        ["tail_bet_history", { peek: "yes" }],
        ["summarize_bet_history", { status: "bogus" }],
        ["summarize_bet_history", { eventId: -1 }],
        ["summarize_bet_history", { agent: "   " }],
        ["summarize_bet_history", { topK: 51 }],
        ["correlate_syndicate_activity", { minPlayers: 0 }],
        ["correlate_syndicate_activity", { minRows: 1.5 }],
        ["correlate_syndicate_activity", { topK: "5" }],
      ] as const) {
        const res = await callTool(5, { name, arguments: args });
        expect(res.status, `${name} ${JSON.stringify(args)}`).toBe(400);
        expect(res.body.error?.code, `${name} ${JSON.stringify(args)}`).toBe(
          -32602,
        );
      }

      // Valid call with omitted arguments still succeeds.
      const ok = await callTool(6, { name: "summarize_bet_history" });
      expect(ok.status).toBe(200);
      expect(ok.body.result?.isError).toBe(false);
    } finally {
      await server.stop(true);
    }
  });
});
