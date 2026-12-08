import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_INDEX_RELATIVE_PATH,
  AGENT_INDEX_SCHEMA_VERSION,
  AgentIndexError,
  AgentSearchIndex,
  type AgentIndexDocument,
} from "../lib/agent_search_index.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

function makeSyntheticIndex(): AgentIndexDocument {
  return {
    countsByKind: {
      doc: 1,
      dx_command: 1,
      mcp_tool: 2,
      runbook: 1,
      script: 1,
      skill: 1,
    },
    entries: [
      {
        id: "doc:docs/engineering-standards.md",
        keywords: ["bun", "doc", "engineering", "mcp", "standards"],
        kind: "doc",
        name: "Engineering Standards",
        path: "docs/engineering-standards.md",
        summary: "Landed Bun 1.4.5 and MCP engineering standards.",
        surface: "doc",
      },
      {
        id: "dx_command:status",
        keywords: ["checkout", "dx", "status"],
        kind: "dx_command",
        name: "dx status",
        path: "bin/dx",
        summary: "Verify checkout state and credentials.",
      },
      {
        id: "mcp_tool:bun-docs:search_bun",
        keywords: ["bun", "docs", "mcp", "search"],
        kind: "mcp_tool",
        name: "search_bun",
        path: "scripts/bun_docs_mcp.ts",
        server: "bun-docs",
        summary: "Search official Bun documentation pages with citations.",
      },
      {
        id: "mcp_tool:sportsdesk-desk:sportsdesk_weblogs",
        keywords: ["desk", "getweblog", "mcp", "sportsdesk", "weblog"],
        kind: "mcp_tool",
        name: "sportsdesk_weblogs",
        path: "scripts/mcp_desk_server.ts",
        server: "sportsdesk-desk",
        summary: "Inspect getWebLog evidence counts.",
      },
      {
        id: "runbook:docs/runbooks/capture_weblog.md",
        keywords: ["capture", "pending", "runbook", "weblog"],
        kind: "runbook",
        name: "Capture weblog activity for pending accounts",
        path: "docs/runbooks/capture_weblog.md",
        summary: "How to capture account-scoped getWebLog activity.",
        surface: "runbook",
      },
      {
        id: "script:check:agent-index",
        keywords: ["agent", "check", "index", "script"],
        kind: "script",
        name: "check:agent-index",
        path: "package.json",
        summary: "bun run scripts/agent_search_index.ts --check",
      },
      {
        id: "skill:bun-cron",
        keywords: ["bun", "cron", "schedule", "skill"],
        kind: "skill",
        name: "bun-cron",
        path: ".agents/skills/bun-cron/SKILL.md",
        summary: "Author and verify native Bun cron workflows.",
        surface: "skill",
      },
    ],
    schemaVersion: AGENT_INDEX_SCHEMA_VERSION,
    totalEntries: 7,
  };
}

describe("AgentSearchIndex", () => {
  test("sanitizeText scrubs credentials and non-placeholder home paths while preserving placeholders", () => {
    const nonPlaceholderHome = ["", "Users", "privateacct", ".env"].join("/");
    const raw = [
      "Authorization: Bearer top-secret-token-value",
      "https://operator:pa55word@internal.example.com/api",
      `path=${nonPlaceholderHome}`,
      "placeholder=/Users/operator/demo and /home/ci/workspace",
    ].join("   ");

    const clean = AgentSearchIndex.sanitizeText(raw, 400);
    expect(clean).not.toContain("top-secret-token-value");
    expect(clean).not.toContain("pa55word");
    expect(clean).not.toContain("privateacct");
    expect(clean).toContain("Bearer [REDACTED]");
    expect(clean).toContain("https://[REDACTED]@internal.example.com/api");
    expect(clean).toContain("[REDACTED_PATH]");
  });

  test("search ranks exact and multi-token matches ahead of partial matches and supports kind/server filters", () => {
    const doc = makeSyntheticIndex();

    const exact = AgentSearchIndex.search(doc, { query: "bun-cron" });
    expect(exact.ok).toBe(true);
    expect(exact.results[0]?.id).toBe("skill:bun-cron");

    const filtered = AgentSearchIndex.search(doc, {
      query: "weblog",
      kinds: ["runbook"],
    });
    expect(filtered.total).toBe(1);
    expect(filtered.results[0]?.id).toBe(
      "runbook:docs/runbooks/capture_weblog.md",
    );

    const byServer = AgentSearchIndex.search(doc, {
      server: "sportsdesk-desk",
    });
    expect(byServer.total).toBe(1);
    expect(byServer.results[0]?.name).toBe("sportsdesk_weblogs");
  });

  test("search supports deterministic pagination with limit, offset, hasMore, and nextOffset", () => {
    const doc = makeSyntheticIndex();

    const page1 = AgentSearchIndex.search(doc, { limit: 3, offset: 0 });
    expect(page1.total).toBe(7);
    expect(page1.results).toHaveLength(3);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(3);

    const page2 = AgentSearchIndex.search(doc, { limit: 3, offset: 3 });
    expect(page2.results).toHaveLength(3);
    expect(page2.hasMore).toBe(true);
    expect(page2.nextOffset).toBe(6);

    const page3 = AgentSearchIndex.search(doc, { limit: 3, offset: 6 });
    expect(page3.results).toHaveLength(1);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextOffset).toBeNull();

    const seen = [
      ...page1.results.map((r) => r.id),
      ...page2.results.map((r) => r.id),
      ...page3.results.map((r) => r.id),
    ];
    expect(new Set(seen).size).toBe(7);
  });

  test("load fails closed on missing or corrupt docs/agent-index.json", () => {
    const dir = join(tmpdir(), `agent-index-test-${Date.now()}`);
    mkdirSync(join(dir, "docs"), { recursive: true });
    try {
      let missingErr: unknown;
      try {
        AgentSearchIndex.load(dir);
      } catch (err) {
        missingErr = err;
      }
      expect(missingErr).toBeInstanceOf(AgentIndexError);
      expect((missingErr as AgentIndexError).errorCode).toBe(
        "ERR_AGENT_INDEX_MISSING",
      );
      expect((missingErr as AgentIndexError).message).toContain(
        AGENT_INDEX_RELATIVE_PATH,
      );

      writeFileSync(join(dir, AGENT_INDEX_RELATIVE_PATH), "{not-json", "utf8");
      let invalidErr: unknown;
      try {
        AgentSearchIndex.load(dir);
      } catch (err) {
        invalidErr = err;
      }
      expect(invalidErr).toBeInstanceOf(AgentIndexError);
      expect((invalidErr as AgentIndexError).errorCode).toBe(
        "ERR_AGENT_INDEX_INVALID",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI search returns structured JSON over the checked-in index", () => {
    const run = spawnSyncBounded(
      [
        "bun",
        "run",
        "scripts/agent_search_index.ts",
        "search",
        "sportsdesk_search",
        "--kind",
        "mcp_tool",
        "--limit",
        "5",
        "--json",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(run.exitCode).toBe(0);
    const parsed = JSON.parse(run.stdout.toString()) as {
      ok: boolean;
      results: Array<{ id: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.results[0]?.id).toBe(
      "mcp_tool:sportsdesk-desk:sportsdesk_search",
    );
  });
});
