import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentText, type AgentTextRepo } from "../lib/agent_text.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_SCRIPT = path.join(REPO_ROOT, "scripts", "agent_text.ts");
const SCRATCH = mkdtempSync(path.join(tmpdir(), "agent-text-cli-"));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

const repo: AgentTextRepo = {
  scripts: new Set(["verify:fast", "check:agent-text"]),
  dxCommands: new Set(["combo", "bridge", "crossdomain"]),
  isTracked: (p) =>
    [
      "bin/dx",
      "lib/real.ts",
      "scripts/real.ts",
      "docs/runbooks/a.md",
      "docs/runbooks",
      "AGENTS.md",
    ].includes(p),
  isIgnored: (p) => p.startsWith("scratch/") || p === "data/live-bets.json",
};

describe("AgentText.classify", () => {
  const vendored = new Set(["nsh"]);
  test("surfaces and loading", () => {
    expect(AgentText.entry("AGENTS.md", 1, vendored)).toMatchObject({
      surface: "root-instructions",
      loading: "always",
      gated: true,
    });
    expect(
      AgentText.entry(".cursor/skills/x/SKILL.md", 1, vendored),
    ).toMatchObject({ surface: "skill", loading: "description", gated: true });
    expect(
      AgentText.entry(".cursor/skills/x/features/a.md", 1, vendored),
    ).toMatchObject({ surface: "skill-reference", gated: true });
    expect(
      AgentText.entry(".agents/skills/nsh/SKILL.md", 1, vendored),
    ).toMatchObject({
      surface: "vendored-skill",
      loading: "description",
      gated: false,
    });
    expect(
      AgentText.entry(".agents/skills/nsh/references/r.md", 1, vendored),
    ).toMatchObject({ loading: "on-demand" });
    expect(AgentText.entry("docs/architecture/x.md", 1, vendored).surface).toBe(
      "architecture",
    );
    expect(AgentText.entry("docs/runbooks/x.md", 1, vendored).surface).toBe(
      "runbook",
    );
    expect(AgentText.entry("market/README.md", 1, vendored).surface).toBe(
      "package-readme",
    );
  });
});

describe("AgentText.references", () => {
  test("live paths, ignored artifacts, scripts and dx commands resolve", () => {
    const text = [
      "Run `bun run verify:fast`, then `./bin/dx combo legs` or `./bin/dx crossdomain`.",
      "See `lib/real.ts:12-40,50-55` and [runbook](docs/runbooks/a.md#x); `data/live-bets.json` stays untracked.",
      "`scratch/shots/x.png`, `lib/*.ts`, `<path>`, `bun run scripts/real.ts`, `bun run --filter '@a/b' build`.",
    ].join("\n");
    expect(AgentText.references("AGENTS.md", text, repo)).toEqual([]);
  });

  test("catches backticked relative paths, multi-token commands, fenced shell blocks, and dead bun run file paths", () => {
    const text = [
      "Run `../../bin/doctor.sh` before driving.",
      "Or `bash scripts/missing.sh` and `bun run scripts/gone.ts`.",
      "```sh",
      "source .cursor/skills/s/bin/missing.sh",
      "```",
    ].join("\n");
    const issues = AgentText.references(
      ".cursor/skills/s/features/f.md",
      text,
      repo,
    );
    expect(issues).toEqual([
      {
        path: ".cursor/skills/s/features/f.md",
        line: 1,
        kind: "dead-path",
        detail: "../../bin/doctor.sh",
      },
      {
        path: ".cursor/skills/s/features/f.md",
        line: 2,
        kind: "dead-path",
        detail: "scripts/missing.sh",
      },
      {
        path: ".cursor/skills/s/features/f.md",
        line: 2,
        kind: "dead-path",
        detail: "scripts/gone.ts",
      },
      {
        path: ".cursor/skills/s/features/f.md",
        line: 4,
        kind: "dead-path",
        detail: ".cursor/skills/s/bin/missing.sh",
      },
    ]);
  });

  test("dead paths, unknown scripts and unknown dx commands are reported with their line", () => {
    const text =
      "`lib/gone.ts`\nbun run verify:slow\n./bin/dx doctor\n[x](../../../lib/real.ts)";
    const kinds = AgentText.references(
      ".cursor/skills/s/SKILL.md",
      text,
      repo,
    ).map((i) => [i.kind, i.line]);
    expect(kinds).toEqual([
      ["dead-path", 1],
      ["unknown-script", 2],
      ["unknown-dx-command", 3],
    ]);
  });

  test("relative links resolve from the citing file", () => {
    const issues = AgentText.references(
      ".cursor/skills/s/features/f.md",
      "[x](../../../../lib/real.ts) [y](../../../../lib/nope.ts)",
      repo,
    );
    expect(issues.map((i) => i.detail)).toEqual(["../../../../lib/nope.ts"]);
  });
});

describe("AgentText gates", () => {
  test("skill frontmatter: name matches the directory and description is bounded", () => {
    const ok = "---\nname: s\ndescription: >-\n  Does a thing.\n---\n# S\n";
    expect(
      AgentText.skillFrontmatter(".cursor/skills/s/SKILL.md", ok),
    ).toBeNull();
    expect(
      AgentText.skillFrontmatter(".cursor/skills/t/SKILL.md", ok)?.detail,
    ).toContain("name s != directory t");
    expect(
      AgentText.skillFrontmatter("skills/s/SKILL.md", "# no frontmatter")
        ?.detail,
    ).toBe("missing YAML frontmatter");
    expect(
      AgentText.skillFrontmatter(
        "skills/s/SKILL.md",
        "---\nname: s\ndescription: ''\n---\n",
      )?.kind,
    ).toBe("skill-frontmatter");
  });

  test("dx subcommands come from the top-level case labels", () => {
    const dx =
      'case "$1" in\n  help|--help|-h)\n  combo)\n    case x in\n      status) ;;\n  bridge|crossdomain)\n';
    const commands = AgentText.dxCommands(dx);
    for (const c of ["help", "combo", "bridge", "crossdomain"])
      expect(commands.has(c)).toBe(true);
    expect(commands.has("status")).toBe(false);
  });
});

describe("agent text names only real desk MCP tools", () => {
  test("every backticked sportsdesk_* tool in AGENTS.md and skills is served or deliberately closed", async () => {
    const { DESK_MCP_TOOL_NAMES, DESK_MCP_CLOSED_TOOLS } =
      await import("../scripts/mcp_desk_server.ts");
    const known = new Set<string>([
      ...DESK_MCP_TOOL_NAMES,
      ...DESK_MCP_CLOSED_TOOLS,
    ]);
    const files = [
      "AGENTS.md",
      ...["skills", ".cursor/skills", ".agents/skills"].flatMap((root) => [
        ...new Bun.Glob(`${root}/**/*.md`).scanSync({ dot: true }),
      ]),
    ];
    expect(files.length).toBeGreaterThan(1);
    const unknown: string[] = [];
    for (const file of files) {
      const text = await Bun.file(file).text();
      for (const m of text.matchAll(/`(sportsdesk_[a-z_]+)`/g))
        if (!known.has(m[1] as string)) unknown.push(`${file}: ${m[1]}`);
    }
    expect(unknown).toEqual([]);
  });
});

describe("scripts/agent_text.ts CLI", () => {
  function createScratchRepo(
    name: string,
    files: Record<string, string>,
  ): string {
    const dir = path.join(SCRATCH, name);
    mkdirSync(dir, { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, body);
    }
    return dir;
  }

  function runCli(args: readonly string[]) {
    const proc = Bun.spawnSync([process.execPath, CLI_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    };
  }

  test("--check accepts an AGENTS.md well over 1.5 KB when all references resolve", () => {
    const dir = createScratchRepo("large-agents-ok", {
      "package.json": JSON.stringify({
        name: "scratch",
        scripts: { "verify:fast": "echo ok" },
      }),
      "bin/dx": 'case "$1" in\n  status) ;;\nesac\n',
      "lib/live.ts": "export const ok = true;\n",
      "AGENTS.md": `# AGENTS\n\nRun \`bun run verify:fast\` and \`./bin/dx status\`. See \`lib/live.ts\`.\n${"x".repeat(3_000)}\n`,
    });
    const res = runCli(["--root", dir, "--check"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("check:agent-text: ok");
  });

  test("--check fails on dead paths, unknown scripts, unknown dx commands, and bad skill frontmatter", () => {
    const dir = createScratchRepo("broken-refs", {
      "package.json": JSON.stringify({
        name: "scratch",
        scripts: { "verify:fast": "echo ok" },
      }),
      "bin/dx": 'case "$1" in\n  status) ;;\nesac\n',
      "AGENTS.md":
        "See `lib/deleted.ts`, run `bun run ghost:script` and `./bin/dx doctor`.\n",
      "skills/demo/SKILL.md": "# missing frontmatter\n",
    });
    const res = runCli(["--root", dir, "--check"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("[dead-path]");
    expect(res.stderr).toContain("[unknown-script]");
    expect(res.stderr).toContain("[unknown-dx-command]");
    expect(res.stderr).toContain("[skill-frontmatter]");
  });

  test("--json emits structured inventory and issue records", () => {
    const dir = createScratchRepo("json-inventory", {
      "package.json": JSON.stringify({ name: "scratch", scripts: {} }),
      "bin/dx": 'case "$1" in\n  help) ;;\nesac\n',
      "AGENTS.md": "# AGENTS\n",
    });
    const res = runCli(["--root", dir, "--json"]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      entries: Array<{ path: string; surface: string }>;
      issues: unknown[];
    };
    expect(parsed.entries.some((e) => e.path === "AGENTS.md")).toBe(true);
    expect(parsed.issues).toEqual([]);
  });
});
