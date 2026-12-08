/**
 * @file lib/agent_search_index.ts
 * @description Deterministic, checked-in agent discovery index (`docs/agent-index.json`)
 * and ranked, paginated, read-only search over repo skills, runbooks, docs, package scripts,
 * `./bin/dx` commands, and MCP tools.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AgentText, DEFAULT_VENDORED_SKILLS } from "./agent_text.ts";
import { HOME_PATH_PLACEHOLDER_USERS } from "./home_paths.ts";
import { McpToolHandler } from "./mcp_tool_handler.ts";
import { spawnSyncBounded } from "./spawn_sync_bounded.ts";

export const AGENT_INDEX_RELATIVE_PATH = "docs/agent-index.json" as const;
export const AGENT_INDEX_SCHEMA_VERSION = 1 as const;
const DEFAULT_AGENT_SEARCH_LIMIT = 15 as const;
export const MAX_AGENT_SEARCH_LIMIT = 50 as const;

export const AGENT_INDEX_KINDS = [
  "skill",
  "runbook",
  "doc",
  "script",
  "dx_command",
  "mcp_tool",
] as const;

export type AgentIndexKind = (typeof AGENT_INDEX_KINDS)[number];

export const AGENT_MCP_SERVERS = [
  "sportsdesk-desk",
  "sportsdesk-ops",
  "dx",
  "bun-docs",
] as const;

export type AgentMcpServer = (typeof AGENT_MCP_SERVERS)[number];

interface AgentMcpToolRecord {
  readonly name: string;
  readonly server: AgentMcpServer;
  readonly path: string;
  readonly description: string;
  readonly readOnly: boolean;
}

interface AgentIndexEntry {
  readonly id: string;
  readonly keywords: readonly string[];
  readonly kind: AgentIndexKind;
  readonly name: string;
  readonly path: string;
  readonly server?: AgentMcpServer | undefined;
  readonly summary: string;
  readonly surface?: string | undefined;
}

export interface AgentIndexDocument {
  readonly countsByKind: Readonly<Record<AgentIndexKind, number>>;
  readonly entries: readonly AgentIndexEntry[];
  readonly schemaVersion: typeof AGENT_INDEX_SCHEMA_VERSION;
  readonly totalEntries: number;
}

interface AgentSearchQuery {
  readonly query?: string | undefined;
  readonly kinds?: readonly AgentIndexKind[] | undefined;
  readonly server?: AgentMcpServer | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

interface AgentSearchHit {
  readonly id: string;
  readonly kind: AgentIndexKind;
  readonly name: string;
  readonly path: string;
  readonly score: number;
  readonly server?: AgentMcpServer | undefined;
  readonly summary: string;
  readonly surface?: string | undefined;
}

interface AgentSearchResponse {
  readonly countsByKind: Readonly<Record<AgentIndexKind, number>>;
  readonly filters: {
    readonly kinds: readonly AgentIndexKind[];
    readonly server: AgentMcpServer | null;
  };
  readonly hasMore: boolean;
  readonly indexPath: string;
  readonly limit: number;
  readonly nextOffset: number | null;
  readonly offset: number;
  readonly ok: true;
  readonly query: string;
  readonly results: readonly AgentSearchHit[];
  readonly schemaVersion: number;
  readonly total: number;
}

export class AgentIndexError extends Error {
  readonly errorCode: string;

  constructor(errorCode: string, message: string) {
    super(message);
    this.name = "AgentIndexError";
    this.errorCode = errorCode;
  }
}

const PLACEHOLDER_USER_SET = new Set(
  HOME_PATH_PLACEHOLDER_USERS.map((u) => u.toLowerCase()),
);

const HOME_USER_RE = /\/(Users|home)\/([A-Za-z0-9._-]+)/gu;
const WINDOWS_USER_RE = /[A-Za-z]:\\Users\\([A-Za-z0-9._-]+)/gu;
const SKILL_FILE_RE =
  /^(?:\.cursor|\.agents)\/skills\/([^/]+)\/SKILL\.md$|^skills\/([^/]+)\/SKILL\.md$/;

const KIND_PRIORITY: Readonly<Record<AgentIndexKind, number>> = {
  mcp_tool: 6,
  skill: 5,
  runbook: 4,
  dx_command: 3,
  script: 2,
  doc: 1,
};

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "md",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

const BUN_DOCS_TOOL_SUMMARIES: Readonly<Record<string, string>> = {
  search_bun: "Search official Bun documentation pages with ranked citations.",
  read_bun_page: "Read a Bun documentation page by path from bun.sh/docs/mcp.",
  list_bun_pages: "List available Bun documentation pages under a path prefix.",
  grep_bun: "Grep exact code or CLI flag snippets across official Bun docs.",
};

function scrubForeignHomePaths(text: string): string {
  const posixScrubbed = text.replace(
    HOME_USER_RE,
    (full, _root: string, account: string) => {
      if (/^\.+$/.test(account)) return full;
      if (PLACEHOLDER_USER_SET.has(account.toLowerCase())) return full;
      return "[REDACTED_PATH]";
    },
  );
  return posixScrubbed.replace(WINDOWS_USER_RE, (full, account: string) => {
    if (/^\.+$/.test(account)) return full;
    if (PLACEHOLDER_USER_SET.has(account.toLowerCase())) return full;
    return "[REDACTED_PATH]";
  });
}

function emptyCountsByKind(): Record<AgentIndexKind, number> {
  return {
    doc: 0,
    dx_command: 0,
    mcp_tool: 0,
    runbook: 0,
    script: 0,
    skill: 0,
  };
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

async function introspectMcpServer(
  server: McpServer,
  serverName: AgentMcpServer,
  path: string,
): Promise<AgentMcpToolRecord[]> {
  const client = new Client({
    name: "agent-search-index-builder",
    version: "1.0.0",
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    const { tools } = await client.listTools();
    return tools
      .map((tool) => ({
        name: tool.name,
        server: serverName,
        path,
        description: tool.description ?? "",
        readOnly: tool.annotations?.readOnlyHint === true,
      }))
      .sort((a, b) => compareLex(a.name, b.name));
  } finally {
    await client.close();
  }
}

function canonicalEntry(entry: AgentIndexEntry): AgentIndexEntry {
  return {
    id: entry.id,
    keywords: entry.keywords,
    kind: entry.kind,
    name: entry.name,
    path: entry.path,
    ...(entry.server !== undefined ? { server: entry.server } : {}),
    summary: entry.summary,
    ...(entry.surface !== undefined ? { surface: entry.surface } : {}),
  };
}

const AGENT_INDEX_ENTRY_SCHEMA = z.object({
  id: z.string(),
  keywords: z.array(z.string()),
  kind: z.enum(AGENT_INDEX_KINDS),
  name: z.string(),
  path: z.string(),
  server: z.enum(AGENT_MCP_SERVERS).optional(),
  summary: z.string(),
  surface: z.string().optional(),
});

const AGENT_INDEX_DOCUMENT_SCHEMA = z.object({
  countsByKind: z.object({
    doc: z.number().int().min(0),
    dx_command: z.number().int().min(0),
    mcp_tool: z.number().int().min(0),
    runbook: z.number().int().min(0),
    script: z.number().int().min(0),
    skill: z.number().int().min(0),
  }),
  entries: z.array(AGENT_INDEX_ENTRY_SCHEMA),
  schemaVersion: z.literal(AGENT_INDEX_SCHEMA_VERSION),
  totalEntries: z.number().int().min(0),
});

/** Static-only namespace for building, verifying, loading, and searching `docs/agent-index.json`. */
export class AgentSearchIndex {
  private constructor() {}

  /** Scrub credentials, host paths, and extraneous whitespace from indexed/returned text. */
  static sanitizeText(raw: string, maxLength = 220): string {
    const singleLine = raw.replace(/\s+/gu, " ").trim();
    const redacted = scrubForeignHomePaths(
      McpToolHandler.redactErrorText(singleLine),
    );
    if (redacted.length <= maxLength) return redacted;
    return `${redacted.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
  }

  /** Extract deterministic, sorted, deduplicated search tokens. */
  static tokenize(text: string): string[] {
    const tokens = new Set<string>();
    const lower = text.toLowerCase();
    for (const raw of lower.split(/[^a-z0-9:_-]+/u)) {
      if (raw.length < 2) continue;
      if (!STOP_WORDS.has(raw)) tokens.add(raw);
      for (const part of raw.split(/[:_-]+/u)) {
        if (part.length >= 2 && !STOP_WORDS.has(part)) {
          tokens.add(part);
        }
      }
    }
    return [...tokens].sort(compareLex);
  }

  /** Parse concise name + summary from a markdown doc or SKILL.md YAML frontmatter. */
  static extractMarkdownMeta(
    relPath: string,
    text: string,
  ): {
    readonly name: string;
    readonly summary: string;
    readonly headings: string[];
  } {
    const skillMatch = SKILL_FILE_RE.exec(relPath);
    if (skillMatch !== null) {
      const dirName = skillMatch[1] ?? skillMatch[2] ?? relPath;
      const fm = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
      if (fm !== undefined) {
        try {
          const parsed = Bun.YAML.parse(fm) as {
            name?: unknown;
            description?: unknown;
          };
          const name =
            typeof parsed.name === "string" && parsed.name.trim() !== ""
              ? parsed.name.trim()
              : dirName;
          const desc =
            typeof parsed.description === "string" &&
            parsed.description.trim() !== ""
              ? parsed.description.trim()
              : dirName;
          return {
            name,
            summary: AgentSearchIndex.sanitizeText(desc, 240),
            headings: [name],
          };
        } catch {
          // ignore: malformed YAML falls through to markdown heading extraction
        }
      }
    }

    const lines = text.replace(/^---\n[\s\S]*?\n---\n/, "").split("\n");
    let title = "";
    let lead = "";
    const headings: string[] = [];
    let inFence = false;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith("```")) {
        inFence = !inFence;
        continue;
      }
      if (inFence || line === "") continue;
      if (line.startsWith("#")) {
        const headingText = line
          .replace(/^#+\s*/u, "")
          .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
          .replace(/[`*]/gu, "")
          .trim();
        if (headingText !== "") {
          if (title === "" && line.startsWith("# ")) {
            title = headingText;
          }
          if (headings.length < 6) headings.push(headingText);
        }
        continue;
      }
      if (
        lead === "" &&
        !line.startsWith("|") &&
        !line.startsWith("<!--") &&
        !line.startsWith("---") &&
        !line.startsWith(">") &&
        !line.startsWith("![")
      ) {
        lead = line
          .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
          .replace(/\*\*/gu, "")
          .trim();
      }
      if (title !== "" && lead !== "" && headings.length >= 4) break;
    }

    const baseName = relPath.split("/").pop() ?? relPath;
    const displayName = title !== "" ? title : baseName;
    const summaryRaw =
      title !== "" &&
      lead !== "" &&
      !lead.toLowerCase().startsWith(title.toLowerCase())
        ? `${title} — ${lead}`
        : lead !== ""
          ? lead
          : displayName;
    return {
      name: AgentSearchIndex.sanitizeText(displayName, 120),
      summary: AgentSearchIndex.sanitizeText(summaryRaw, 220),
      headings,
    };
  }

  /** Extract `./bin/dx` subcommands and descriptions from `bin/dx`. */
  static extractDxCommands(
    dxSource: string,
  ): Array<{ readonly name: string; readonly summary: string }> {
    const commands = AgentText.dxCommands(dxSource);
    const descriptions = new Map<string, string>();
    for (const rawLine of dxSource.split("\n")) {
      const match =
        /^\s{2,4}([a-z][a-z0-9|:-]*)(?:\s+[^\s#][^#]*?)?\s{2,}(.+?)\s*$/u.exec(
          rawLine,
        );
      if (match === null) continue;
      const cmdToken = match[1] ?? "";
      const desc = match[2] ?? "";
      if (desc === "" || desc.startsWith(")")) continue;
      for (const alias of cmdToken.split("|")) {
        if (commands.has(alias) && !descriptions.has(alias)) {
          descriptions.set(alias, desc);
        }
      }
    }
    return [...commands].sort(compareLex).map((name) => ({
      name,
      summary: AgentSearchIndex.sanitizeText(
        descriptions.get(name) ?? `Run \`./bin/dx ${name}\` operator command.`,
        200,
      ),
    }));
  }

  /** Collect live MCP tool contracts from all 3 local servers + the `bun-docs` client. */
  static async collectMcpTools(root: string): Promise<AgentMcpToolRecord[]> {
    const [deskMod, dxMod, opsMod, bunDocsMod] = await Promise.all([
      import("../scripts/mcp_desk_server.ts"),
      import("../scripts/mcp_dx_server.ts"),
      import("./sportsdesk_mcp_server.ts"),
      import("../scripts/bun_docs_mcp.ts"),
    ]);
    const [deskTools, dxTools, opsTools] = await Promise.all([
      introspectMcpServer(
        deskMod.createDeskMcpServer({ repoPath: root }),
        "sportsdesk-desk",
        "scripts/mcp_desk_server.ts",
      ),
      introspectMcpServer(
        dxMod.createDxMcpServer(),
        "dx",
        "scripts/mcp_dx_server.ts",
      ),
      introspectMcpServer(
        opsMod.createSportsdeskMcpServer(),
        "sportsdesk-ops",
        "lib/sportsdesk_mcp_server.ts",
      ),
    ]);
    const bunDocsTools: AgentMcpToolRecord[] = bunDocsMod.MCP_TOOL_NAMES.map(
      (name) => ({
        name,
        server: "bun-docs" as const,
        path: "scripts/bun_docs_mcp.ts",
        description:
          BUN_DOCS_TOOL_SUMMARIES[name] ??
          `Official Bun docs MCP tool (${name}) via scripts/bun_docs_mcp.ts.`,
        readOnly: true,
      }),
    ).sort((a, b) => compareLex(a.name, b.name));

    return [...deskTools, ...opsTools, ...dxTools, ...bunDocsTools].sort(
      (a, b) => compareLex(`${a.server}:${a.name}`, `${b.server}:${b.name}`),
    );
  }

  /** List tracked repo files via `git ls-files` (deterministic sorted order). */
  static listTrackedFiles(root: string): string[] {
    const result = spawnSyncBounded(["git", "ls-files", "-z"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      throw new AgentIndexError(
        "ERR_AGENT_INDEX_GIT_FAILED",
        `git ls-files failed with exit ${String(result.exitCode)}`,
      );
    }
    return result.stdout
      .toString()
      .split("\0")
      .filter((p) => p !== "")
      .sort(compareLex);
  }

  /** Build the deterministic agent discovery index from tracked repository files and MCP servers. */
  static build(options: {
    readonly root: string;
    readonly mcpTools: readonly AgentMcpToolRecord[];
    readonly trackedFiles?: readonly string[] | undefined;
  }): AgentIndexDocument {
    const root = resolve(options.root);
    const tracked =
      options.trackedFiles !== undefined
        ? [...options.trackedFiles].sort(compareLex)
        : AgentSearchIndex.listTrackedFiles(root);

    const vendored = new Set<string>(DEFAULT_VENDORED_SKILLS);
    const lockPath = resolve(root, "skills-lock.json");
    if (existsSync(lockPath)) {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
        skills?: Record<string, unknown>;
      };
      for (const name of Object.keys(lock.skills ?? {})) {
        vendored.add(name);
      }
    }

    const entries: AgentIndexEntry[] = [];

    for (const relPath of tracked) {
      if (
        !/\.(?:md|mdc)$/u.test(relPath) ||
        relPath.includes("node_modules/")
      ) {
        continue;
      }
      const absPath = resolve(root, relPath);
      if (!existsSync(absPath)) continue;
      const surface = AgentText.classify(relPath, vendored);
      if (surface === "archive") continue;

      const text = readFileSync(absPath, "utf8");
      const meta = AgentSearchIndex.extractMarkdownMeta(relPath, text);
      let kind: AgentIndexKind = "doc";
      let id = `doc:${relPath}`;
      if (SKILL_FILE_RE.test(relPath)) {
        kind = "skill";
        id = `skill:${meta.name}`;
      } else if (
        relPath.startsWith("docs/runbooks/") &&
        relPath !== "docs/runbooks/README.md"
      ) {
        kind = "runbook";
        id = `runbook:${relPath}`;
      }

      const keywords = AgentSearchIndex.tokenize(
        [
          kind,
          surface,
          meta.name,
          relPath,
          ...meta.headings,
          meta.summary,
        ].join(" "),
      ).slice(0, 24);

      entries.push(
        canonicalEntry({
          id,
          keywords,
          kind,
          name: meta.name,
          path: relPath,
          summary: meta.summary,
          surface,
        }),
      );
    }

    const pkgPath = resolve(root, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      const scriptEntries = Object.entries(pkg.scripts ?? {}).sort(([a], [b]) =>
        compareLex(a, b),
      );
      for (const [scriptName, command] of scriptEntries) {
        const summary = AgentSearchIndex.sanitizeText(command, 180);
        const keywords = AgentSearchIndex.tokenize(
          `script bun run ${scriptName} ${summary}`,
        ).slice(0, 18);
        entries.push(
          canonicalEntry({
            id: `script:${scriptName}`,
            keywords,
            kind: "script",
            name: scriptName,
            path: "package.json",
            summary,
          }),
        );
      }
    }

    const dxPath = resolve(root, "bin/dx");
    if (existsSync(dxPath)) {
      const dxSource = readFileSync(dxPath, "utf8");
      for (const cmd of AgentSearchIndex.extractDxCommands(dxSource)) {
        const keywords = AgentSearchIndex.tokenize(
          `dx command ${cmd.name} ${cmd.summary}`,
        ).slice(0, 18);
        entries.push(
          canonicalEntry({
            id: `dx_command:${cmd.name}`,
            keywords,
            kind: "dx_command",
            name: `dx ${cmd.name}`,
            path: "bin/dx",
            summary: cmd.summary,
          }),
        );
      }
    }

    for (const tool of [...options.mcpTools].sort((a, b) =>
      compareLex(`${a.server}:${a.name}`, `${b.server}:${b.name}`),
    )) {
      const summary = AgentSearchIndex.sanitizeText(tool.description, 220);
      const keywords = AgentSearchIndex.tokenize(
        `mcp tool ${tool.server} ${tool.name} ${tool.path} ${summary}`,
      ).slice(0, 24);
      entries.push(
        canonicalEntry({
          id: `mcp_tool:${tool.server}:${tool.name}`,
          keywords,
          kind: "mcp_tool",
          name: tool.name,
          path: tool.path,
          server: tool.server,
          summary,
        }),
      );
    }

    entries.sort((a, b) => compareLex(a.id, b.id));
    const countsByKind = emptyCountsByKind();
    for (const entry of entries) {
      countsByKind[entry.kind] += 1;
    }

    return {
      countsByKind,
      entries,
      schemaVersion: AGENT_INDEX_SCHEMA_VERSION,
      totalEntries: entries.length,
    };
  }

  /** Serialize deterministically with trailing newline and alphabetical keys. */
  static serialize(doc: AgentIndexDocument): string {
    return `${JSON.stringify(doc, null, 2)}\n`;
  }

  /** Compare a committed JSON string against a freshly built document (key-order & value exact). */
  static isFresh(committedRaw: string, expected: AgentIndexDocument): boolean {
    try {
      const parsed: unknown = JSON.parse(committedRaw);
      return JSON.stringify(parsed) === JSON.stringify(expected);
    } catch {
      // ignore: malformed committed JSON is treated as stale by isFresh
      return false;
    }
  }

  /** Load and validate the checked-in `docs/agent-index.json` fail-closed. */
  static load(root: string): {
    readonly document: AgentIndexDocument;
    readonly indexPath: string;
  } {
    const indexPath = resolve(root, AGENT_INDEX_RELATIVE_PATH);
    if (!existsSync(indexPath)) {
      throw new AgentIndexError(
        "ERR_AGENT_INDEX_MISSING",
        `Agent index is missing at ${AGENT_INDEX_RELATIVE_PATH}. Regenerate with \`bun run agent:index\`.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(indexPath, "utf8"));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AgentIndexError(
        "ERR_AGENT_INDEX_INVALID",
        `Failed to parse ${AGENT_INDEX_RELATIVE_PATH}: ${message}`,
      );
    }
    const validated = AGENT_INDEX_DOCUMENT_SCHEMA.safeParse(parsed);
    if (!validated.success) {
      throw new AgentIndexError(
        "ERR_AGENT_INDEX_INVALID",
        `Invalid ${AGENT_INDEX_RELATIVE_PATH} structure; expected schemaVersion=${AGENT_INDEX_SCHEMA_VERSION} with entries[]. Regenerate with \`bun run agent:index\`.`,
      );
    }
    return {
      document: validated.data,
      indexPath: AGENT_INDEX_RELATIVE_PATH,
    };
  }

  /** Deterministic, ranked, paginated read-only search across the agent index. */
  static search(
    doc: AgentIndexDocument,
    rawQuery: AgentSearchQuery = {},
  ): AgentSearchResponse {
    const queryText = (rawQuery.query ?? "").trim();
    const queryLower = queryText.toLowerCase();
    const queryTokens =
      queryText === "" ? [] : AgentSearchIndex.tokenize(queryText);

    const kindSet =
      rawQuery.kinds !== undefined && rawQuery.kinds.length > 0
        ? new Set<AgentIndexKind>(rawQuery.kinds)
        : null;
    const serverFilter = rawQuery.server ?? null;
    const limit = Math.min(
      MAX_AGENT_SEARCH_LIMIT,
      Math.max(1, Math.trunc(rawQuery.limit ?? DEFAULT_AGENT_SEARCH_LIMIT)),
    );
    const offset = Math.max(0, Math.trunc(rawQuery.offset ?? 0));

    const scored: AgentSearchHit[] = [];
    const countsByKind = emptyCountsByKind();

    for (const entry of doc.entries) {
      if (kindSet !== null && !kindSet.has(entry.kind)) continue;
      if (serverFilter !== null && entry.server !== serverFilter) continue;

      let score = 0;
      if (queryText === "") {
        score = KIND_PRIORITY[entry.kind];
      } else {
        const idLower = entry.id.toLowerCase();
        const nameLower = entry.name.toLowerCase();
        const pathLower = entry.path.toLowerCase();
        const summaryLower = entry.summary.toLowerCase();
        const keywordSet = new Set(entry.keywords);

        if (nameLower === queryLower || idLower === queryLower) {
          score += 120;
        } else if (nameLower.startsWith(queryLower)) {
          score += 70;
        } else if (nameLower.includes(queryLower)) {
          score += 45;
        }
        if (pathLower.includes(queryLower)) {
          score += 35;
        }
        if (summaryLower.includes(queryLower)) {
          score += 20;
        }

        let matchedTokens = 0;
        for (const token of queryTokens) {
          let tokenHit = false;
          if (keywordSet.has(token)) {
            score += 25;
            tokenHit = true;
          }
          if (nameLower.includes(token)) {
            score += 20;
            tokenHit = true;
          } else if (pathLower.includes(token)) {
            score += 15;
            tokenHit = true;
          } else if (summaryLower.includes(token)) {
            score += 10;
            tokenHit = true;
          }
          if (tokenHit) matchedTokens += 1;
        }

        if (score === 0 || (queryTokens.length > 0 && matchedTokens === 0)) {
          continue;
        }
        if (queryTokens.length > 1 && matchedTokens === queryTokens.length) {
          score += 40;
        }
        score += KIND_PRIORITY[entry.kind];
      }

      countsByKind[entry.kind] += 1;
      const hit: AgentSearchHit = {
        id: entry.id,
        kind: entry.kind,
        name: entry.name,
        path: entry.path,
        score,
        summary: AgentSearchIndex.sanitizeText(entry.summary, 220),
        ...(entry.server !== undefined ? { server: entry.server } : {}),
        ...(entry.surface !== undefined ? { surface: entry.surface } : {}),
      };
      scored.push(hit);
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const prioDiff = KIND_PRIORITY[b.kind] - KIND_PRIORITY[a.kind];
      if (prioDiff !== 0) return prioDiff;
      return compareLex(a.id, b.id);
    });

    const total = scored.length;
    const page = scored.slice(offset, offset + limit);
    const hasMore = offset + page.length < total;
    const nextOffset = hasMore ? offset + page.length : null;

    return {
      countsByKind,
      filters: {
        kinds:
          kindSet === null ? [] : [...kindSet].sort((a, b) => compareLex(a, b)),
        server: serverFilter,
      },
      hasMore,
      indexPath: AGENT_INDEX_RELATIVE_PATH,
      limit,
      nextOffset,
      offset,
      ok: true,
      query: queryText,
      results: page,
      schemaVersion: doc.schemaVersion,
      total,
    };
  }
}
