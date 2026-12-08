/**
 * @file lib/agent_text.ts
 * @description Inventory and gate for agent-facing prose. Agent-loaded text (root instructions,
 * repo skills, rules, the PR template, CONTRIBUTING) must reference only paths, `bun run` scripts
 * and `./bin/dx` subcommands that exist, with valid skill frontmatter. Everything else is
 * inventoried, not gated. CLI: `scripts/agent_text.ts` (`bun run check:agent-text`).
 */

export type AgentTextSurface =
  | "root-instructions"
  | "skill"
  | "skill-reference"
  | "vendored-skill"
  | "rule"
  | "contributor"
  | "architecture"
  | "runbook"
  | "evidence"
  | "archive"
  | "package-readme"
  | "doc";

/** How the text reaches an agent: injected every turn, injected as a skill description, or read on demand. */
export type AgentTextLoading = "always" | "description" | "on-demand";

export interface AgentTextEntry {
  readonly path: string;
  readonly bytes: number;
  readonly surface: AgentTextSurface;
  readonly loading: AgentTextLoading;
  readonly gated: boolean;
}

export interface AgentTextIssue {
  readonly path: string;
  readonly line: number;
  readonly kind:
    "dead-path" | "unknown-script" | "unknown-dx-command" | "skill-frontmatter";
  readonly detail: string;
}

export interface AgentTextRepo {
  readonly scripts: ReadonlySet<string>;
  readonly dxCommands: ReadonlySet<string>;
  /** True for a tracked file or a directory holding one. */
  readonly isTracked: (path: string) => boolean;
  /** True when git ignores the path (a deliberately-named local artifact, not a dead reference). */
  readonly isIgnored: (path: string) => boolean;
}

export const DEFAULT_VENDORED_SKILLS: readonly string[] = [
  "nsh",
  "nsh-design-guides",
];

const SKILL_FILE =
  /^(?:\.cursor|\.agents)\/skills\/([^/]+)\/SKILL\.md$|^skills\/([^/]+)\/SKILL\.md$/;
const SKILL_DIR = /^(?:\.cursor\/skills|\.agents\/skills|skills)\/([^/]+)\//;
const REPO_TOP =
  /^(?:lib|scripts|tests|docs|cli|bin|config|data|design|schema|src|packages|services|market|infra|verification|workers|types|static|examples|client|migrations|catalog|bench|skills|dsh-plugin[\w-]*|\.github|\.cursor|\.agents|\.githooks)\//;
const TOP_FILE =
  /^(?:[A-Z][A-Z_]+\.md|package\.json|bunfig\.toml|tsconfig[\w.]*\.json|\.bun-version|bun\.lock|mcp\.json)$/;

export class AgentText {
  static classify(
    path: string,
    vendoredSkills: ReadonlySet<string>,
  ): AgentTextEntry["surface"] {
    if (path === "AGENTS.md" || path === "CLAUDE.md")
      return "root-instructions";
    const skill = SKILL_DIR.exec(path)?.[1];
    if (skill !== undefined) {
      if (vendoredSkills.has(skill)) return "vendored-skill";
      return SKILL_FILE.test(path) ? "skill" : "skill-reference";
    }
    if (path.startsWith(".cursor/rules/")) return "rule";
    if (
      path === "CONTRIBUTING.md" ||
      path === ".github/PULL_REQUEST_TEMPLATE.md"
    )
      return "contributor";
    if (path.startsWith("docs/archive/")) return "archive";
    if (path.startsWith("docs/runbooks/")) return "runbook";
    if (path.startsWith("docs/evidence/") || path.startsWith("verification/"))
      return "evidence";
    if (/^docs\/(?:architecture|design|decisions)\//.test(path))
      return "architecture";
    if (/(?:^|\/)README\.md$/.test(path) && path !== "README.md")
      return "package-readme";
    return "doc";
  }

  static loading(surface: AgentTextSurface): AgentTextLoading {
    if (surface === "root-instructions" || surface === "rule") return "always";
    if (surface === "skill" || surface === "vendored-skill")
      return "description";
    return "on-demand";
  }

  static isGated(surface: AgentTextSurface): boolean {
    return (
      surface === "root-instructions" ||
      surface === "skill" ||
      surface === "skill-reference" ||
      surface === "rule" ||
      surface === "contributor"
    );
  }

  static entry(
    path: string,
    bytes: number,
    vendoredSkills: ReadonlySet<string>,
  ): AgentTextEntry {
    const surface = AgentText.classify(path, vendoredSkills);
    const loading =
      surface === "vendored-skill" && !path.endsWith("/SKILL.md")
        ? "on-demand"
        : AgentText.loading(surface);
    return { path, bytes, surface, loading, gated: AgentText.isGated(surface) };
  }

  /** Backticked, fenced, or linked repo paths, `bun run <script|path>` and `./bin/dx <command>` that do not resolve. */
  static references(
    path: string,
    text: string,
    repo: AgentTextRepo,
  ): AgentTextIssue[] {
    const issues: AgentTextIssue[] = [];
    const baseDir = path.includes("/")
      ? path.slice(0, path.lastIndexOf("/") + 1)
      : "";
    const lines = text.split("\n");
    let inFence = false;
    let fenceLang = "";

    const checkRepoPath = (
      lineNum: number,
      rawRef: string,
      relative: boolean,
      seenOnLine: Set<string>,
    ): void => {
      if (rawRef === "" || /^[a-z]+:/.test(rawRef) || /[*<>{}$…|]/.test(rawRef))
        return;
      let p = rawRef
        .replace(/:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/, "")
        .replace(/#.*$/, "")
        .replace(/[.,;:)\]]+$/, "")
        .replace(/\/$/, "");
      if (p === "") return;
      if (relative && !p.startsWith("/")) {
        p = AgentText.normalize(`${baseDir}${p}`);
      } else {
        p = p.replace(/^\.\//, "");
      }
      if (!REPO_TOP.test(`${p}/`) && !REPO_TOP.test(p) && !TOP_FILE.test(p))
        return;
      if (seenOnLine.has(p)) return;
      seenOnLine.add(p);
      if (
        TOP_FILE.test(p) &&
        baseDir !== "" &&
        repo.isTracked(`${baseDir}${p}`)
      ) {
        return;
      }
      if (!repo.isTracked(p) && !repo.isIgnored(p)) {
        issues.push({
          path,
          line: lineNum,
          kind: "dead-path",
          detail: rawRef,
        });
      }
    };

    const extractCommandTokens = (
      snippet: string,
      lineNum: number,
      seenOnLine: Set<string>,
    ): void => {
      const tokens = snippet.split(/\s+/);
      for (const rawTok of tokens) {
        const tok = rawTok.replace(/^["'(]+/, "").replace(/["'),;]+$/, "");
        if (tok === "" || tok.startsWith("-")) continue;
        if (tok.startsWith("../")) {
          checkRepoPath(lineNum, tok, true, seenOnLine);
        } else if (tok.startsWith("./") && REPO_TOP.test(tok.slice(2))) {
          checkRepoPath(lineNum, tok, false, seenOnLine);
        } else if (REPO_TOP.test(tok)) {
          checkRepoPath(lineNum, tok, false, seenOnLine);
        }
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const lineNum = i + 1;
      const fenceMatch = /^\s*```(\S*)/.exec(line);
      if (fenceMatch !== null) {
        if (!inFence) {
          inFence = true;
          fenceLang = (fenceMatch[1] ?? "").toLowerCase();
        } else {
          inFence = false;
          fenceLang = "";
        }
        continue;
      }

      const seenOnLine = new Set<string>();
      if (inFence) {
        if (
          fenceLang === "" ||
          fenceLang === "sh" ||
          fenceLang === "bash" ||
          fenceLang === "zsh" ||
          fenceLang === "shell"
        ) {
          const codePart = line.replace(/\s+#.*$/, "").trim();
          if (codePart !== "" && !codePart.startsWith("#")) {
            extractCommandTokens(codePart, lineNum, seenOnLine);
          }
        }
      } else {
        for (const m of line.matchAll(/`([^`]+)`/g)) {
          const span = (m[1] ?? "").trim();
          if (!/\s/.test(span)) {
            checkRepoPath(lineNum, span, span.startsWith("../"), seenOnLine);
          } else {
            extractCommandTokens(span, lineNum, seenOnLine);
          }
        }
        for (const m of line.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
          checkRepoPath(lineNum, m[1] ?? "", true, seenOnLine);
        }
      }

      for (const m of line.matchAll(
        /\bbun run ((?:--?[\w-]+(?:=\S+)?\s+)*)([\w:./*-]+)/g,
      )) {
        const flags = m[1] ?? "";
        const rawName = m[2] ?? "";
        const name = rawName.replace(/[.,;:]+$/, "");
        if (
          name === "" ||
          name.includes("*") ||
          /--(?:filter|cwd)/.test(flags) ||
          name.startsWith("-")
        ) {
          continue;
        }
        if (name.includes("/") || /\.[cm]?[jt]sx?$/.test(name)) {
          checkRepoPath(lineNum, name, name.startsWith("../"), seenOnLine);
          continue;
        }
        if (!repo.scripts.has(name)) {
          issues.push({
            path,
            line: lineNum,
            kind: "unknown-script",
            detail: `bun run ${name}`,
          });
        }
      }
      for (const m of line.matchAll(/(?:\.\/)?bin\/dx ([a-z][\w-]*)/g)) {
        const command = m[1] ?? "";
        if (!repo.dxCommands.has(command)) {
          issues.push({
            path,
            line: lineNum,
            kind: "unknown-dx-command",
            detail: `./bin/dx ${command}`,
          });
        }
      }
    }
    return issues;
  }

  static skillFrontmatter(path: string, text: string): AgentTextIssue | null {
    const dir = SKILL_FILE.exec(path);
    if (dir === null) return null;
    const expected = dir[1] ?? dir[2] ?? "";
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
    if (fm === undefined)
      return {
        path,
        line: 1,
        kind: "skill-frontmatter",
        detail: "missing YAML frontmatter",
      };
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(fm);
    } catch (error) {
      return {
        path,
        line: 1,
        kind: "skill-frontmatter",
        detail: `invalid YAML: ${String(error)}`,
      };
    }
    const record = (parsed ?? {}) as { name?: unknown; description?: unknown };
    if (record.name !== expected) {
      return {
        path,
        line: 1,
        kind: "skill-frontmatter",
        detail: `name ${String(record.name)} != directory ${expected}`,
      };
    }
    if (
      typeof record.description !== "string" ||
      record.description.trim() === "" ||
      record.description.length > 1024
    ) {
      return {
        path,
        line: 1,
        kind: "skill-frontmatter",
        detail: "description must be 1–1024 characters",
      };
    }
    return null;
  }

  static normalize(path: string): string {
    const out: string[] = [];
    for (const part of path.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") out.pop();
      else out.push(part);
    }
    return out.join("/");
  }

  /** Top-level `case` labels of `bin/dx` (`  combo)`, `  bridge|crossdomain)`). */
  static dxCommands(dxSource: string): Set<string> {
    const out = new Set<string>();
    for (const m of dxSource.matchAll(/^ {2}([a-z][\w|:-]*)\)/gm)) {
      for (const name of (m[1] ?? "").split("|")) out.add(name);
    }
    return out;
  }
}
