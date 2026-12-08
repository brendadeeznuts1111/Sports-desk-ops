#!/usr/bin/env bun
/**
 * @file scripts/agent_text.ts
 * @description Inventory and gate for agent-facing prose (`lib/agent_text.ts`).
 *
 *   bun run agent:text                 # inventory: every tracked .md/.mdc, bytes, surface, loading
 *   bun run agent:text --json
 *   bun run agent:text --refs          # also count dead references in every doc (report only)
 *   bun run check:agent-text           # gate: dead-path/script/dx references + skill frontmatter (exit 1)
 */
import { existsSync, readFileSync } from "node:fs";
import {
  AgentText,
  DEFAULT_VENDORED_SKILLS,
  type AgentTextIssue,
} from "../lib/agent_text.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const argv = Bun.argv.slice(2);
const rootIndex = argv.indexOf("--root");
const ROOT =
  rootIndex === -1 ? `${import.meta.dir}/..` : (argv[rootIndex + 1] ?? ".");
const CHECK = argv.includes("--check");
const JSON_MODE = argv.includes("--json");
const ALL_REFS = argv.includes("--refs");

function git(args: string[], input?: string): { code: number; out: string } {
  const r = spawnSyncBounded(["git", ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
  });
  return { code: r.exitCode ?? 2, out: r.stdout.toString() };
}

const listed = git([
  "ls-files",
  "-z",
  "--cached",
  "--others",
  "--exclude-standard",
]);
if (listed.code !== 0) {
  console.error("agent:text: git ls-files failed");
  process.exit(2);
}
const tracked = listed.out.split("\0").filter((p) => p !== "");
const trackedSet = new Set(tracked);
const trackedDirs = new Set<string>();
for (const p of tracked) {
  for (let i = p.indexOf("/"); i !== -1; i = p.indexOf("/", i + 1))
    trackedDirs.add(p.slice(0, i));
}
const ignoredCache = new Map<string, boolean>();
const repo = {
  scripts: new Set(
    Object.keys(
      (
        JSON.parse(readFileSync(`${ROOT}/package.json`, "utf8")) as {
          scripts?: object;
        }
      ).scripts ?? {},
    ),
  ),
  dxCommands: AgentText.dxCommands(readFileSync(`${ROOT}/bin/dx`, "utf8")),
  isTracked: (p: string) => trackedSet.has(p) || trackedDirs.has(p),
  isIgnored: (p: string) => {
    let hit = ignoredCache.get(p);
    if (hit === undefined) {
      hit =
        git(["check-ignore", "-q", "--no-index", p]).code === 0 ||
        git(["check-ignore", "-q", "--no-index", `${p}/`]).code === 0;
      ignoredCache.set(p, hit);
    }
    return hit;
  },
};

const lockPath = `${ROOT}/skills-lock.json`;
const vendored = new Set<string>(DEFAULT_VENDORED_SKILLS);
if (existsSync(lockPath)) {
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
    skills?: object;
  };
  for (const name of Object.keys(lock.skills ?? {})) vendored.add(name);
}

const docs = tracked.filter(
  (p) => /\.(?:md|mdc)$/.test(p) && !p.includes("node_modules/"),
);
const entries = docs.map((p) =>
  AgentText.entry(p, readFileSync(`${ROOT}/${p}`).length, vendored),
);
const issues: AgentTextIssue[] = [];
const deadByFile = new Map<string, number>();
for (const entry of entries) {
  if (!entry.gated && !ALL_REFS) continue;
  const text = readFileSync(`${ROOT}/${entry.path}`, "utf8");
  const refs = AgentText.references(entry.path, text, repo);
  if (entry.gated) {
    issues.push(...refs);
    const fm = AgentText.skillFrontmatter(entry.path, text);
    if (fm !== null) issues.push(fm);
  }
  if (refs.length > 0) deadByFile.set(entry.path, refs.length);
}

if (CHECK) {
  for (const issue of issues)
    console.error(
      `  ${issue.path}:${issue.line} [${issue.kind}] ${issue.detail}`,
    );
  if (issues.length > 0) {
    console.error(
      `\ncheck:agent-text: ${issues.length} issue(s) (lib/agent_text.ts)`,
    );
    process.exit(1);
  }
  const gated = entries.filter((e) => e.gated);
  console.log(
    `check:agent-text: ok — ${gated.length} agent-loaded file(s), ${gated.reduce((n, e) => n + e.bytes, 0)} bytes`,
  );
  process.exit(0);
}

const bySurface = new Map<string, { files: number; bytes: number }>();
for (const e of entries) {
  const s = bySurface.get(e.surface) ?? { files: 0, bytes: 0 };
  s.files++;
  s.bytes += e.bytes;
  bySurface.set(e.surface, s);
}
const always = entries.filter((e) => e.loading === "always");
if (JSON_MODE) {
  process.stdout.write(
    `${JSON.stringify({ entries: entries.map((e) => ({ ...e, deadRefs: deadByFile.get(e.path) ?? 0 })), bySurface: Object.fromEntries(bySurface), issues }, null, 2)}\n`,
  );
} else {
  console.log(
    `${entries.length} files, ${entries.reduce((n, e) => n + e.bytes, 0)} bytes`,
  );
  console.log(
    `always loaded: ${always.map((e) => `${e.path} (${e.bytes} B)`).join(", ")}`,
  );
  for (const [surface, s] of [...bySurface].sort(
    (a, b) => b[1].bytes - a[1].bytes,
  )) {
    console.log(
      `  ${surface.padEnd(18)} ${String(s.files).padStart(4)} files ${String(s.bytes).padStart(9)} B`,
    );
  }
  for (const e of [...entries].sort((a, b) => b.bytes - a.bytes)) {
    const dead = deadByFile.get(e.path);
    console.log(
      `${String(e.bytes).padStart(8)}  ${e.surface.padEnd(18)} ${e.loading.padEnd(11)} ${e.gated ? "gated" : "     "} ${e.path}${dead ? `  dead-refs=${dead}` : ""}`,
    );
  }
}
