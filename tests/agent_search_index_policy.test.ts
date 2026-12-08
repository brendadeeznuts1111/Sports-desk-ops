import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  AGENT_INDEX_RELATIVE_PATH,
  AgentSearchIndex,
} from "../lib/agent_search_index.ts";
import { AgentText } from "../lib/agent_text.ts";
import { findForeignHomePaths, findHomePaths } from "../lib/home_paths.ts";
import { SPORTSDESK_MCP_TOOL_NAMES } from "../lib/sportsdesk_mcp_server.ts";
import { MCP_TOOL_NAMES as BUN_DOCS_MCP_TOOL_NAMES } from "../scripts/bun_docs_mcp.ts";
import {
  DESK_MCP_TOOL_NAMES,
  createDeskMcpServer,
} from "../scripts/mcp_desk_server.ts";
import { DX_MCP_TOOL_NAMES } from "../scripts/mcp_dx_server.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const REPO_SCAN_TIMEOUT_MS = 30_000;

describe("agent search index policy", () => {
  test(
    "docs/agent-index.json exists and is byte-for-byte fresh against tracked files and MCP servers",
    async () => {
      const indexAbsPath = resolve(REPO_ROOT, AGENT_INDEX_RELATIVE_PATH);
      expect(existsSync(indexAbsPath)).toBe(true);

      const committed = readFileSync(indexAbsPath, "utf8");
      const mcpTools = await AgentSearchIndex.collectMcpTools(REPO_ROOT);
      const generated = AgentSearchIndex.build({ root: REPO_ROOT, mcpTools });
      expect(AgentSearchIndex.isFresh(committed, generated)).toBe(true);
    },
    REPO_SCAN_TIMEOUT_MS,
  );

  test(
    "every tracked skill, runbook, MCP tool, package script, and dx command appears in docs/agent-index.json",
    () => {
      const { document } = AgentSearchIndex.load(REPO_ROOT);
      const byPath = new Map(
        document.entries.map((entry) => [entry.path, entry]),
      );
      const byId = new Map(document.entries.map((entry) => [entry.id, entry]));

      const tracked = AgentSearchIndex.listTrackedFiles(REPO_ROOT);
      const skillFiles = tracked.filter((p) =>
        /^(?:\.cursor|\.agents)\/skills\/[^/]+\/SKILL\.md$|^skills\/[^/]+\/SKILL\.md$/u.test(
          p,
        ),
      );
      expect(skillFiles.length).toBeGreaterThan(0);
      const missingSkills = skillFiles.filter(
        (p) => byPath.get(p)?.kind !== "skill",
      );
      expect(missingSkills).toEqual([]);

      const runbookFiles = tracked.filter(
        (p) =>
          p.startsWith("docs/runbooks/") &&
          p.endsWith(".md") &&
          p !== "docs/runbooks/README.md",
      );
      expect(runbookFiles.length).toBeGreaterThan(0);
      const missingRunbooks = runbookFiles.filter(
        (p) => byId.get(`runbook:${p}`)?.kind !== "runbook",
      );
      expect(missingRunbooks).toEqual([]);

      const runbooksReadme = readFileSync(
        resolve(REPO_ROOT, "docs/runbooks/README.md"),
        "utf8",
      );
      const unlistedRunbooks = runbookFiles.filter((p) => {
        const fileName = p.slice("docs/runbooks/".length);
        return !runbooksReadme.includes(fileName);
      });
      expect(unlistedRunbooks).toEqual([]);

      const expectedMcpIds = [
        ...DESK_MCP_TOOL_NAMES.map(
          (name) => `mcp_tool:sportsdesk-desk:${name}`,
        ),
        ...SPORTSDESK_MCP_TOOL_NAMES.map(
          (name) => `mcp_tool:sportsdesk-ops:${name}`,
        ),
        ...DX_MCP_TOOL_NAMES.map((name) => `mcp_tool:dx:${name}`),
        ...BUN_DOCS_MCP_TOOL_NAMES.map((name) => `mcp_tool:bun-docs:${name}`),
      ];
      const missingMcpTools = expectedMcpIds.filter(
        (id) => byId.get(id)?.kind !== "mcp_tool",
      );
      expect(missingMcpTools).toEqual([]);

      const pkg = JSON.parse(
        readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"),
      ) as { scripts?: Record<string, string> };
      const missingScripts = Object.keys(pkg.scripts ?? {}).filter(
        (name) => byId.get(`script:${name}`)?.kind !== "script",
      );
      expect(missingScripts).toEqual([]);

      const dxCommands = AgentText.dxCommands(
        readFileSync(resolve(REPO_ROOT, "bin/dx"), "utf8"),
      );
      const missingDx = [...dxCommands].filter(
        (name) => byId.get(`dx_command:${name}`)?.kind !== "dx_command",
      );
      expect(missingDx).toEqual([]);
    },
    REPO_SCAN_TIMEOUT_MS,
  );

  test("docs/agent-index.json leaks no operator/foreign home paths or credentials", () => {
    const raw = readFileSync(
      resolve(REPO_ROOT, AGENT_INDEX_RELATIVE_PATH),
      "utf8",
    );
    expect(findHomePaths(AGENT_INDEX_RELATIVE_PATH, raw)).toEqual([]);
    expect(
      findForeignHomePaths(AGENT_INDEX_RELATIVE_PATH, raw, "/home/ci"),
    ).toEqual([]);
    expect(raw).not.toMatch(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/iu);
    expect(raw).not.toMatch(/[a-z][a-z0-9+.-]*:\/\/[^/@\s]+:[^/@\s]+@/iu);
  });

  test("AGENTS.md points agents at sportsdesk_search and docs/agent-index.json", () => {
    const agentsMd = readFileSync(resolve(REPO_ROOT, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("`sportsdesk_search`");
    expect(agentsMd).toContain("`docs/agent-index.json`");
    expect(agentsMd).toContain("`bun run agent:index`");
    expect(agentsMd).toContain("`bun run check:agent-index`");
  });

  test("sportsdesk_search MCP tool enforces typed schema, pagination, and readOnlyHint", async () => {
    const client = new Client({
      name: "agent-search-policy-test",
      version: "1.0.0",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const server = createDeskMcpServer({ repoPath: REPO_ROOT });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const { tools } = await client.listTools();
      const searchTool = tools.find((t) => t.name === "sportsdesk_search");
      expect(searchTool).toBeDefined();
      expect(searchTool?.annotations?.readOnlyHint).toBe(true);
      expect(searchTool?.annotations?.destructiveHint).toBe(false);

      const res = await client.callTool({
        name: "sportsdesk_search",
        arguments: {
          query: "verify-sportsdesk-ops",
          kinds: ["skill"],
          limit: 5,
          offset: 0,
        },
      });
      expect(res.isError).not.toBe(true);
      const structured = res.structuredContent as {
        ok: boolean;
        results: Array<{ id: string; kind: string }>;
      };
      expect(structured.ok).toBe(true);
      expect(structured.results[0]?.id).toBe("skill:verify-sportsdesk-ops");
      expect(structured.results[0]?.kind).toBe("skill");

      const rejected = await client.callTool({
        name: "sportsdesk_search",
        arguments: { kinds: ["not_a_real_kind"] },
      });
      expect(rejected.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});
