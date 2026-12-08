#!/usr/bin/env bun
/**
 * @file scripts/agent_search_index.ts
 * @description Generate, verify (`--check`), and search the checked-in agent discovery index
 * (`docs/agent-index.json`).
 *
 *   bun run agent:index                       # regenerate docs/agent-index.json
 *   bun run check:agent-index                 # exit 1 if docs/agent-index.json is missing or stale
 *   bun run agent:search <query> [--kind skill,runbook] [--server sportsdesk-desk] [--limit 15] [--offset 0] [--json]
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AGENT_INDEX_KINDS,
  AGENT_INDEX_RELATIVE_PATH,
  AGENT_MCP_SERVERS,
  AgentSearchIndex,
  type AgentIndexKind,
  type AgentMcpServer,
} from "../lib/agent_search_index.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

function parseFlagValue(argv: readonly string[], flag: string): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === flag) return argv[i + 1] ?? null;
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return null;
}

function stripFlags(argv: readonly string[]): string[] {
  const valueFlags = new Set([
    "--root",
    "--kind",
    "--kinds",
    "--server",
    "--limit",
    "--offset",
  ]);
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--")) {
      if (valueFlags.has(arg)) i += 1;
      continue;
    }
    positional.push(arg);
  }
  return positional;
}

function parseKinds(raw: string | null): AgentIndexKind[] | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const allowed = new Set<string>(AGENT_INDEX_KINDS);
  const kinds: AgentIndexKind[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    if (!allowed.has(trimmed)) {
      throw new Error(
        `Unknown --kind "${trimmed}". Expected one of: ${AGENT_INDEX_KINDS.join(", ")}`,
      );
    }
    kinds.push(trimmed as AgentIndexKind);
  }
  return kinds;
}

function parseServer(raw: string | null): AgentMcpServer | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (!(AGENT_MCP_SERVERS as readonly string[]).includes(trimmed)) {
    throw new Error(
      `Unknown --server "${trimmed}". Expected one of: ${AGENT_MCP_SERVERS.join(", ")}`,
    );
  }
  return trimmed as AgentMcpServer;
}

async function main(): Promise<void> {
  const argv = Bun.argv.slice(2);
  const rootArg = parseFlagValue(argv, "--root");
  const root =
    rootArg !== null ? resolve(rootArg) : resolve(import.meta.dir, "..");
  const isCheck = argv.includes("--check");
  const isJson = argv.includes("--json");
  const isSearch = argv.includes("--search") || argv[0] === "search";

  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      [
        "Usage:",
        "  bun run agent:index                       Regenerate docs/agent-index.json",
        "  bun run check:agent-index                 Verify docs/agent-index.json matches tracked tree",
        "  bun run agent:search <query> [flags]      Search skills, runbooks, docs, scripts, dx commands, MCP tools",
        "",
        "Search flags:",
        `  --kind <list>     Comma-separated kinds (${AGENT_INDEX_KINDS.join(",")})`,
        `  --server <name>   MCP server filter (${AGENT_MCP_SERVERS.join(",")})`,
        "  --limit <1..50>   Max results per page (default 15)",
        "  --offset <n>      Pagination offset (default 0)",
        "  --json            Emit machine-readable JSON",
      ].join("\n"),
    );
    process.exit(0);
  }

  if (isSearch) {
    const positionals = stripFlags(argv);
    const queryParts =
      positionals[0] === "search" ? positionals.slice(1) : positionals;
    const query = queryParts.join(" ").trim();
    const kinds = parseKinds(
      parseFlagValue(argv, "--kind") ?? parseFlagValue(argv, "--kinds"),
    );
    const server = parseServer(parseFlagValue(argv, "--server"));
    const limitRaw = parseFlagValue(argv, "--limit");
    const offsetRaw = parseFlagValue(argv, "--offset");
    const limit = limitRaw !== null ? Number.parseInt(limitRaw, 10) : undefined;
    const offset =
      offsetRaw !== null ? Number.parseInt(offsetRaw, 10) : undefined;

    const { document } = AgentSearchIndex.load(root);
    const response = AgentSearchIndex.search(document, {
      query,
      kinds,
      server,
      limit: Number.isFinite(limit) ? limit : undefined,
      offset: Number.isFinite(offset) ? offset : undefined,
    });

    if (isJson) {
      process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
      return;
    }

    console.log(
      `agent:search "${response.query}" — ${response.results.length} of ${response.total} hit(s) (offset=${response.offset}, limit=${response.limit}, hasMore=${String(response.hasMore)})`,
    );
    for (const hit of response.results) {
      const scope = hit.server !== undefined ? ` [${hit.server}]` : "";
      console.log(
        `  [${hit.kind}${scope}] ${hit.name} (${hit.path}) — ${hit.summary}`,
      );
    }
    return;
  }

  const mcpTools = await AgentSearchIndex.collectMcpTools(root);
  const generatedDoc = AgentSearchIndex.build({ root, mcpTools });
  const serialized = AgentSearchIndex.serialize(generatedDoc);
  const outputPath = resolve(root, AGENT_INDEX_RELATIVE_PATH);

  if (isCheck) {
    if (!existsSync(outputPath)) {
      console.error(
        `check:agent-index: missing ${AGENT_INDEX_RELATIVE_PATH}; run \`bun run agent:index\`.`,
      );
      process.exit(1);
    }
    const committed = readFileSync(outputPath, "utf8");
    if (!AgentSearchIndex.isFresh(committed, generatedDoc)) {
      console.error(
        `check:agent-index: ${AGENT_INDEX_RELATIVE_PATH} is stale; regenerate with \`bun run agent:index\` and commit the result.`,
      );
      process.exit(1);
    }
    console.log(
      `check:agent-index: ok — ${generatedDoc.totalEntries} entries (${JSON.stringify(generatedDoc.countsByKind)})`,
    );
    return;
  }

  writeFileSync(outputPath, serialized, "utf8");
  spawnSyncBounded(["bun", "fmt", "--no-script", outputPath], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  console.log(
    `agent:index: wrote ${AGENT_INDEX_RELATIVE_PATH} (${generatedDoc.totalEntries} entries: ${JSON.stringify(generatedDoc.countsByKind)})`,
  );
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`agent_search_index error: ${message}`);
    process.exit(1);
  }
}
