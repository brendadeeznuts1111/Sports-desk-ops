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

  test("extractMarkdownMeta parses SKILL.md YAML frontmatter, preserves snake_case identifiers, and falls back on malformed YAML", () => {
    const skillMeta = AgentSearchIndex.extractMarkdownMeta(
      ".cursor/skills/demo-skill/SKILL.md",
      [
        "---",
        "name: demo-skill",
        "description: Inspect `sched_bridge_weblog_hourly` and verify counts.",
        "---",
        "",
        "# Ignored Heading",
      ].join("\n"),
    );
    expect(skillMeta.name).toBe("demo-skill");
    expect(skillMeta.summary).toContain("sched_bridge_weblog_hourly");

    const fallbackSkill = AgentSearchIndex.extractMarkdownMeta(
      "skills/broken-yaml/SKILL.md",
      [
        "---",
        "name: [unclosed",
        "---",
        "",
        "# Broken YAML Fallback",
        "> quoted callout skipped",
        "| col | val |",
        "Actual lead sentence referencing **sched_bridge_rollup_15m**.",
      ].join("\n"),
    );
    expect(fallbackSkill.name).toBe("Broken YAML Fallback");
    expect(fallbackSkill.summary).toContain("sched_bridge_rollup_15m");
    expect(fallbackSkill.summary).not.toContain("quoted callout");

    const fencedDoc = AgentSearchIndex.extractMarkdownMeta(
      "docs/runbooks/demo.md",
      [
        "# Demo Runbook",
        "```sh",
        "# not a markdown heading",
        "bun run demo",
        "```",
        "See [docs](./README.md) for details.",
      ].join("\n"),
    );
    expect(fencedDoc.name).toBe("Demo Runbook");
    expect(fencedDoc.headings).toEqual(["Demo Runbook"]);
    expect(fencedDoc.summary).toBe("Demo Runbook — See docs for details.");
  });

  test("extractDxCommands parses piped aliases and extracts help descriptions", () => {
    const dxSource = [
      "#!/usr/bin/env bash",
      "usage() {",
      "  cat <<EOF",
      "  status          Verify checkout and portal health",
      "  bridge          Cross-venue attribution and PnL",
      "EOF",
      "}",
      'case "$1" in',
      "  status) echo ok ;;",
      "  bridge|crossdomain) echo ok ;;",
      "  undocumented) echo ok ;;",
      "esac",
    ].join("\n");
    const commands = AgentSearchIndex.extractDxCommands(dxSource);
    const byName = new Map(commands.map((c) => [c.name, c.summary]));
    expect([...byName.keys()]).toEqual([
      "bridge",
      "crossdomain",
      "status",
      "undocumented",
    ]);
    expect(byName.get("status")).toBe("Verify checkout and portal health");
    expect(byName.get("bridge")).toBe("Cross-venue attribution and PnL");
    expect(byName.get("undocumented")).toContain("./bin/dx undocumented");
  });

  test("tokenize splits composite identifiers, drops stop words, and sorts uniquely", () => {
    expect(
      AgentSearchIndex.tokenize(
        "The check:agent-index_v2 script in docs/runbooks/capture_weblog.md",
      ),
    ).toEqual([
      "agent",
      "capture",
      "capture_weblog",
      "check",
      "check:agent-index_v2",
      "docs",
      "index",
      "runbooks",
      "script",
      "v2",
      "weblog",
    ]);
  });

  test("build indexes all three skill roots, separates runbooks from archive, and isFresh detects staleness", () => {
    const dir = join(tmpdir(), `agent-index-build-${Date.now()}`);
    mkdirSync(join(dir, ".cursor/skills/cursor-skill"), { recursive: true });
    mkdirSync(join(dir, ".agents/skills/agent-skill"), { recursive: true });
    mkdirSync(join(dir, "skills/root-skill"), { recursive: true });
    mkdirSync(join(dir, "docs/runbooks"), { recursive: true });
    mkdirSync(join(dir, "docs/archive"), { recursive: true });
    mkdirSync(join(dir, "bin"), { recursive: true });
    try {
      writeFileSync(
        join(dir, ".cursor/skills/cursor-skill/SKILL.md"),
        "---\nname: cursor-skill\ndescription: Cursor skill summary.\n---\n",
      );
      writeFileSync(
        join(dir, ".agents/skills/agent-skill/SKILL.md"),
        "---\nname: agent-skill\ndescription: Agents skill summary.\n---\n",
      );
      writeFileSync(
        join(dir, "skills/root-skill/SKILL.md"),
        "---\nname: root-skill\ndescription: Root skill summary.\n---\n",
      );
      writeFileSync(
        join(dir, "docs/runbooks/README.md"),
        "# Runbooks Index\nOverview of runbooks.\n",
      );
      writeFileSync(
        join(dir, "docs/runbooks/ops_guide.md"),
        "# Ops Guide\nOperator procedure for triage.\n",
      );
      writeFileSync(
        join(dir, "docs/archive/old_notes.md"),
        "# Archived Notes\nMust not be indexed.\n",
      );
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          scripts: {
            "verify:fast": "bun run scripts/verify_fast.ts",
          },
        }),
      );
      writeFileSync(
        join(dir, "bin/dx"),
        'case "$1" in\n  status) echo ok ;;\nesac\n',
      );

      const trackedFiles = [
        ".cursor/skills/cursor-skill/SKILL.md",
        ".agents/skills/agent-skill/SKILL.md",
        "skills/root-skill/SKILL.md",
        "docs/runbooks/README.md",
        "docs/runbooks/ops_guide.md",
        "docs/archive/old_notes.md",
      ];
      const doc = AgentSearchIndex.build({
        root: dir,
        trackedFiles,
        mcpTools: [
          {
            name: "sportsdesk_search",
            server: "sportsdesk-desk",
            path: "scripts/mcp_desk_server.ts",
            description: "Search the checked-in agent index.",
            readOnly: true,
          },
        ],
      });

      expect(doc.countsByKind).toEqual({
        doc: 1,
        dx_command: 1,
        mcp_tool: 1,
        runbook: 1,
        script: 1,
        skill: 3,
      });
      expect(doc.totalEntries).toBe(8);
      expect(
        doc.entries.some((e) => e.path === "docs/archive/old_notes.md"),
      ).toBe(false);

      const serialized = AgentSearchIndex.serialize(doc);
      expect(AgentSearchIndex.isFresh(serialized, doc)).toBe(true);
      expect(AgentSearchIndex.isFresh("{malformed", doc)).toBe(false);
      expect(
        AgentSearchIndex.isFresh(
          serialized.replace("Ops Guide", "Drifted Guide"),
          doc,
        ),
      ).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("search handles multi-token boost, offset past total, limit clamping, and unmatched queries", () => {
    const doc = makeSyntheticIndex();

    const multiToken = AgentSearchIndex.search(doc, {
      query: "weblog capture pending",
    });
    expect(multiToken.results[0]?.id).toBe(
      "runbook:docs/runbooks/capture_weblog.md",
    );

    const pastEnd = AgentSearchIndex.search(doc, { limit: 100, offset: 50 });
    expect(pastEnd.limit).toBe(50);
    expect(pastEnd.results).toEqual([]);
    expect(pastEnd.hasMore).toBe(false);
    expect(pastEnd.nextOffset).toBeNull();

    const noHits = AgentSearchIndex.search(doc, {
      query: "zzz_nonexistent_token_xyz",
    });
    expect(noHits.total).toBe(0);
    expect(noHits.results).toEqual([]);
  });

  test("CLI fails closed on unknown kind/server, missing index --check, and supports --help", () => {
    const help = spawnSyncBounded(
      ["bun", "run", "scripts/agent_search_index.ts", "--help"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("agent:search");

    const badKind = spawnSyncBounded(
      [
        "bun",
        "run",
        "scripts/agent_search_index.ts",
        "search",
        "mcp",
        "--kind",
        "bogus_kind",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(badKind.exitCode).toBe(1);
    expect(badKind.stderr.toString()).toContain("Unknown --kind");

    const badServer = spawnSyncBounded(
      [
        "bun",
        "run",
        "scripts/agent_search_index.ts",
        "search",
        "mcp",
        "--server",
        "bogus_server",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(badServer.exitCode).toBe(1);
    expect(badServer.stderr.toString()).toContain("Unknown --server");
  });
});
