/**
 * @file lib/agent_guards.ts
 * @description Mechanical rules that used to live as AGENTS.md prose. Each rule is a pure scan
 * over `{ path, text }` so `tests/agent_guards.test.ts` can prove it bites; the CLI is
 * `scripts/check_agent_guards.ts` (`bun run check:agent-guards`).
 */

export type AgentGuardRule =
  | "semver-range-floor"
  | "npm-semver-import"
  | "verbose-fetch-assignment"
  | "dotenv-shell-read"
  | "bun-runtime-flag-after-entry"
  | "bun-check-multi-entry"
  | "bun-x-declared-bin"
  | "bun-profile-cpu-flag"
  | "bun-glob-brace-slash"
  | "test-real-keychain";

export interface AgentGuardFile {
  readonly path: string;
  readonly text: string;
}

export interface AgentGuardViolation {
  readonly rule: AgentGuardRule;
  readonly path: string;
  readonly line: number;
  readonly excerpt: string;
  readonly fix: string;
}

export interface AgentGuardAllowance {
  readonly rule: AgentGuardRule;
  readonly path: string;
  readonly reason: string;
}

/** Every exception names its file and its reason; a stale entry fails the gate. */
export const AGENT_GUARD_ALLOWLIST: readonly AgentGuardAllowance[] = [
  {
    rule: "semver-range-floor",
    path: "tests/nsh_desk_contract.test.ts",
    reason:
      "Asserts the stable-only NSH baseline that nsh_desk_cli.ts enforces.",
  },
  {
    rule: "semver-range-floor",
    path: "tests/bun_semver_policy.test.ts",
    reason:
      "Policy test containing literal fixture snippets for findThirdPartySemverUsages.",
  },
  {
    rule: "npm-semver-import",
    path: "tests/bun_semver_policy.test.ts",
    reason:
      "Policy test containing literal fixture snippets for findThirdPartySemverUsages.",
  },
  {
    rule: "npm-semver-import",
    path: "tests/market_index.test.ts",
    reason:
      "Matches upstream Harness install (`includePrerelease: true`), which Bun.semver cannot express.",
  },
  {
    rule: "verbose-fetch-assignment",
    path: "scripts/wagers_by_state_capture.ts",
    reason: "--verbose-fetch is refused unless the target is loopback.",
  },
  {
    rule: "bun-x-declared-bin",
    path: "scripts/deploy/deploy_docs.sh",
    reason:
      "Fallback only when bin/wrangler is absent: it wants the Cloudflare wrangler registry package.",
  },
  {
    rule: "bun-glob-brace-slash",
    path: "tests/bun_v144_hardened_surfaces.test.ts",
    reason: "Asserts Glob.match() on brace globstars; it never scans.",
  },
  {
    rule: "test-real-keychain",
    path: "tests/bun_eval_patterns.test.ts",
    reason:
      "macOS-only Bun.secrets capability probe on the credential-free `dx-probe` service (KEYCHAIN_PROBE_SERVICE).",
  },
  {
    rule: "test-real-keychain",
    path: "tests/support/capabilities.ts",
    reason:
      "hasSecretsWrite probe for that test: same `dx-probe` service, darwin and non-CI only.",
  },
  {
    rule: "test-real-keychain",
    path: "tests/keychain_guard.test.ts",
    reason:
      "Rule fixtures and the mutation proof; every call there runs under the runtime guard and must be denied.",
  },
];

/** Runtime flags that only mean something before the entrypoint; after it they reach argv. */
const BUN_RUNTIME_ONLY_FLAGS = [
  "--smol",
  "--hot",
  "--inspect",
  "--inspect-wait",
  "--inspect-brk",
  "--cpu-prof",
  "--cpu-prof-md",
  "--heap-prof",
  "--no-env-file",
  "--console-depth",
  "--no-orphans",
] as const;

const CODE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const SHELL_PATH = /(?:\.sh$|^bin\/dx$|^bin\/wrangler$|^\.githooks\/)/;
const WORKFLOW_PATH = /^\.github\/workflows\/.+\.ya?ml$/;
const TEST_PATH = /(?:^|\/)tests?\/|\.test\.[cm]?[jt]sx?$/;

function isCode(path: string): boolean {
  return CODE_EXT.test(path);
}

function isExecutedScriptSurface(path: string): boolean {
  return (
    SHELL_PATH.test(path) ||
    WORKFLOW_PATH.test(path) ||
    path === "package.json" ||
    /^packages\/[^/]+\/package\.json$/.test(path)
  );
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function excerptAt(text: string, index: number): string {
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  return text
    .slice(start, end === -1 ? undefined : end)
    .trim()
    .slice(0, 160);
}

/** `bun …` command lines in package.json `scripts` values, or the whole text for shell/CI. */
function commandLines(file: AgentGuardFile): { line: number; cmd: string }[] {
  if (file.path.endsWith("package.json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text);
    } catch {
      // ignore: malformed package.json is caught by manifest/pm gates
      return [];
    }
    const scripts =
      typeof parsed === "object" && parsed !== null && "scripts" in parsed
        ? (parsed as { scripts?: Record<string, unknown> }).scripts
        : undefined;
    const out: { line: number; cmd: string }[] = [];
    for (const [name, value] of Object.entries(scripts ?? {})) {
      if (typeof value !== "string") continue;
      const at = file.text.indexOf(`"${name}":`);
      out.push({ line: at === -1 ? 1 : lineOf(file.text, at), cmd: value });
    }
    return out;
  }
  return file.text.split("\n").map((cmd, i) => ({ line: i + 1, cmd }));
}

/** Split one shell-ish command into `bun` invocations (`a && bun x; bun y | z`). */
function bunInvocations(cmd: string): string[][] {
  const out: string[][] = [];
  for (const segment of cmd.split(/&&|\|\||[;|]/)) {
    const tokens = segment
      .trim()
      .replace(/^(?:-\s+)?(?:run:\s*)?/, "")
      .split(/\s+/)
      .filter(Boolean);
    while (tokens.length > 0 && /^[A-Z_][A-Z0-9_]*=/.test(tokens[0] ?? "")) {
      tokens.shift();
    }
    if (tokens[0] === "bun" || tokens[0] === "exec") {
      if (tokens[0] === "exec") tokens.shift();
      if (tokens[0] === "bun") out.push(tokens);
    }
  }
  return out;
}

/** Bun subcommands that are not a script/file entrypoint; flag order there is not argv-sensitive. */
const BUN_NON_ENTRY_SUBCOMMANDS = new Set([
  "add",
  "audit",
  "build",
  "check",
  "ci",
  "create",
  "dedupe",
  "exec",
  "fmt",
  "i",
  "info",
  "init",
  "install",
  "link",
  "lint",
  "outdated",
  "patch",
  "pm",
  "prune",
  "publish",
  "remove",
  "test",
  "unlink",
  "update",
  "upgrade",
  "why",
  "x",
]);

/**
 * Index of the entry token (`run <x>` target or bare file) in a `bun …` token list, or -1 when
 * the invocation is a non-entry subcommand (`bun ci`, `bun fmt`, `bun x`, …).
 */
function entryIndex(tokens: readonly string[]): number {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    if (t.startsWith("-")) {
      if (
        !t.includes("=") &&
        /^--(?:filter|cwd|elide-lines|preload|define|title)$/.test(t)
      ) {
        i++;
      }
      continue;
    }
    if (t === "run") continue;
    return BUN_NON_ENTRY_SUBCOMMANDS.has(t) ? -1 : i;
  }
  return -1;
}

export class AgentGuards {
  /**
   * `Bun.semver.satisfies(v, ">=X")` excludes every prerelease of a later tuple
   * (`1.4.6-canary.1` fails `>=1.4.5`), and `>=X-0` is tuple-bound the other way
   * (`1.4.5-canary.1` fails `>=1.4.4-0`). A floor is `Bun.semver.order(v, X) >= 0`.
   */
  static semverRangeFloor(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isCode(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    const re =
      /semver\.satisfies\(\s*[^,()]+(?:\([^()]*\))?[^,()]*,\s*[`"']>=/g;
    for (const m of file.text.matchAll(re)) {
      out.push({
        rule: "semver-range-floor",
        path: file.path,
        line: lineOf(file.text, m.index),
        excerpt: excerptAt(file.text, m.index),
        fix: "compare a floor with Bun.semver.order(version, floor) >= 0 after validating the version",
      });
    }
    return out;
  }

  static npmSemverImport(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isCode(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    const re =
      /(?:from\s+|\b\w*[rR]eq(?:uire)?\(\s*|import\(\s*)["']semver(?:\/[^"']*)?["']/g;
    for (const m of file.text.matchAll(re)) {
      out.push({
        rule: "npm-semver-import",
        path: file.path,
        line: lineOf(file.text, m.index),
        excerpt: excerptAt(file.text, m.index),
        fix: "use Bun.semver.order / Bun.semver.satisfies",
      });
    }
    return out;
  }

  /** Bun logs request headers verbatim (Authorization, Cookie) under verbose fetch. */
  static verboseFetchAssignment(file: AgentGuardFile): AgentGuardViolation[] {
    if (TEST_PATH.test(file.path)) return [];
    const code = isCode(file.path);
    if (!code && !isExecutedScriptSurface(file.path)) return [];
    const re = code
      ? /BUN_CONFIG_VERBOSE_FETCH["'\]]?\s*(?:=(?!=)|:)/g
      : /(?:^|[\s;&(])(?:export\s+)?BUN_CONFIG_VERBOSE_FETCH=|BUN_CONFIG_VERBOSE_FETCH:\s/gm;
    const out: AgentGuardViolation[] = [];
    for (const m of file.text.matchAll(re)) {
      out.push({
        rule: "verbose-fetch-assignment",
        path: file.path,
        line: lineOf(file.text, m.index),
        excerpt: excerptAt(file.text, m.index),
        fix: "use --dry-run output or capture fixtures; verbose fetch prints credential headers",
      });
    }
    return out;
  }

  /** `.env` is a 1Password FIFO on the operator machine; a shell read blocks or leaks secrets. */
  static dotenvShellRead(file: AgentGuardFile): AgentGuardViolation[] {
    const md = file.path.endsWith(".md");
    if (!md && !isExecutedScriptSurface(file.path)) return [];
    const re =
      /(?:^|[\s;&|(`])(?:source|\.|cat)\s+(?:\.\/)?\.env(?=[\s;"'`)]|$)/gm;
    const out: AgentGuardViolation[] = [];
    for (const m of file.text.matchAll(re)) {
      out.push({
        rule: "dotenv-shell-read",
        path: file.path,
        line: lineOf(file.text, m.index),
        excerpt: excerptAt(file.text, m.index),
        fix: "read credentials from ./cloudflare.env, $XDG_CONFIG_HOME, or `bun --env-file=<file>`",
      });
    }
    return out;
  }

  static bunRuntimeFlagAfterEntry(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isExecutedScriptSurface(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    for (const { line, cmd } of commandLines(file)) {
      for (const tokens of bunInvocations(cmd)) {
        const entry = entryIndex(tokens);
        if (entry === -1) continue;
        for (const t of tokens.slice(entry + 1)) {
          const name = t.split("=")[0] ?? t;
          if (name === "--") break;
          if ((BUN_RUNTIME_ONLY_FLAGS as readonly string[]).includes(name)) {
            out.push({
              rule: "bun-runtime-flag-after-entry",
              path: file.path,
              line,
              excerpt: cmd.trim().slice(0, 160),
              fix: `move ${name} before the entrypoint (\`bun ${name} run <entry>\`); after it Bun forwards it to argv`,
            });
          }
        }
      }
    }
    return out;
  }

  /** `bun --check a.ts b.ts` checks `a.ts`, then runs it with `b.ts` as argv. */
  static bunCheckMultiEntry(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isExecutedScriptSurface(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    for (const { line, cmd } of commandLines(file)) {
      for (const tokens of bunInvocations(cmd)) {
        const check = tokens.indexOf("--check");
        const entry = entryIndex(tokens);
        if (check === -1 || entry === -1 || check > entry) continue;
        const files = tokens.filter((t) => CODE_EXT.test(t));
        if (files.length > 1) {
          out.push({
            rule: "bun-check-multi-entry",
            path: file.path,
            line,
            excerpt: cmd.trim().slice(0, 160),
            fix: "use `bun check <files…>`; `bun --check` checks only the first file and then runs it",
          });
        }
      }
    }
    return out;
  }

  /** `bun x <name>` resolves the npm registry package of that name when the local link is missing. */
  static bunXDeclaredBin(
    file: AgentGuardFile,
    declaredBins: ReadonlySet<string>,
  ): AgentGuardViolation[] {
    if (!isExecutedScriptSurface(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    for (const { line, cmd } of commandLines(file)) {
      const invocations = bunInvocations(cmd);
      for (const segment of cmd.split(/&&|\|\||[;|]/)) {
        const tokens = segment
          .trim()
          .replace(/^(?:-\s+)?(?:run:\s*)?/, "")
          .split(/\s+/);
        if (tokens[0] === "bunx")
          invocations.push(["bun", "x", ...tokens.slice(1)]);
      }
      for (const tokens of invocations) {
        let i = 1;
        while ((tokens[i] ?? "").startsWith("-")) i++;
        if (tokens[i] !== "x") continue;
        i++;
        while ((tokens[i] ?? "").startsWith("-")) i++;
        const name = tokens[i] ?? "";
        if (declaredBins.has(name)) {
          out.push({
            rule: "bun-x-declared-bin",
            path: file.path,
            line,
            excerpt: cmd.trim().slice(0, 160),
            fix: `run node_modules/.bin/${name} or \`bun <bin target>\`; \`bun x ${name}\` can fetch an unrelated registry package`,
          });
        }
      }
    }
    return out;
  }

  /** Bun's profiler flags are `--cpu-prof*` / `--heap-prof`; `--profile-cpu` is a dx flag only. */
  static bunProfileCpuFlag(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isExecutedScriptSurface(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    for (const { line, cmd } of commandLines(file)) {
      for (const tokens of bunInvocations(cmd)) {
        if (
          tokens.some((t) => t === "--profile-cpu" || t === "--profile-heap")
        ) {
          out.push({
            rule: "bun-profile-cpu-flag",
            path: file.path,
            line,
            excerpt: cmd.trim().slice(0, 160),
            fix: "use --cpu-prof / --cpu-prof-md / --heap-prof (or ./bin/dx run --profile-cpu)",
          });
        }
      }
    }
    return out;
  }

  /**
   * `Glob.scan*()` yields nothing when a `{…}` alternative contains `/`
   * (`{skills,.agents/skills}/*.md` → 0 files on 1.4.5 and 1.4.6) although `match()` accepts
   * the same pattern, so a gate built on it passes vacuously.
   */
  static bunGlobBraceSlash(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isCode(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    const re = /new\s+(?:Bun\.)?Glob\(\s*([`"'])((?:(?!\1).)*)\1/g;
    for (const m of file.text.matchAll(re)) {
      const pattern = m[2] ?? "";
      const braces = pattern.replace(/\$\{[^}]*\}/g, "").match(/\{[^{}]*\}/g);
      if (!braces?.some((b) => b.includes("/"))) continue;
      out.push({
        rule: "bun-glob-brace-slash",
        path: file.path,
        line: lineOf(file.text, m.index),
        excerpt: excerptAt(file.text, m.index),
        fix: "scan one Glob per root (`for (const root of roots) new Bun.Glob(`${root}/**`)`); keep `/` out of brace alternatives",
      });
    }
    return out;
  }

  /**
   * Tests never read the real keychain: a test injects a fake provider instead of calling
   * `Bun.secrets` (or `secrets` from "bun"), passing it as the provider, or running the
   * `security` / `op` CLIs. The runtime half is lib/keychain_guard.ts (bunfig test preload).
   */
  static testRealKeychain(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isCode(file.path) || !TEST_PATH.test(file.path)) return [];
    if (file.path.startsWith("tests/support/keychain_guard")) return [];
    const patterns: RegExp[] = [
      /\bBun\.secrets\.(?:get|set|delete)\s*\(/g,
      /(?<!\bto(?:Be|Equal|StrictEqual)\()(?<=[(,]\s*)Bun\.secrets(?=\s*[,)])/g,
      /=\s*Bun\.secrets\s*[;,)\n]/g,
      /(?:\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(\s*\[?|\bcmd:\s*\[)\s*["'`](?:\/usr\/bin\/)?security\b/g,
      /(?:\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*\[?|\bcmd:\s*\[)\s*["'`](?:[\w./-]*\/)?op["'`]\s*,\s*\[?\s*["'`](?:read|run|inject|item|document|signin|whoami)["'`]/g,
      /\b(?:exec|execSync)\s*\(\s*["'`]op\s+(?:read|run|inject|item)\b/g,
      /\$`\s*(?:\/usr\/bin\/)?(?:security\s+[a-z]|op\s+(?:read|run|inject|item)\b)/g,
    ];
    if (
      /import\s*\{[^}]*\bsecrets\b[^}]*\}\s*from\s*["']bun["']/.test(file.text)
    ) {
      patterns.push(/(?<![.\w])secrets\.(?:get|set|delete)\s*\(/g);
    }
    const out: AgentGuardViolation[] = [];
    for (const re of patterns) {
      for (const m of file.text.matchAll(re)) {
        out.push({
          rule: "test-real-keychain",
          path: file.path,
          line: lineOf(file.text, m.index),
          excerpt: excerptAt(file.text, m.index),
          fix: "inject a fake provider (`{ get: async () => … }`) or a fake runner; the real keychain throws ERR_TEST_REAL_KEYCHAIN under bun test",
        });
      }
    }
    return out.sort((a, b) => a.line - b.line);
  }

  static scan(
    files: readonly AgentGuardFile[],
    declaredBins: ReadonlySet<string>,
    allowlist: readonly AgentGuardAllowance[] = AGENT_GUARD_ALLOWLIST,
  ): {
    violations: AgentGuardViolation[];
    staleAllowances: AgentGuardAllowance[];
  } {
    const raw: AgentGuardViolation[] = [];
    for (const file of files) {
      raw.push(
        ...AgentGuards.semverRangeFloor(file),
        ...AgentGuards.npmSemverImport(file),
        ...AgentGuards.verboseFetchAssignment(file),
        ...AgentGuards.dotenvShellRead(file),
        ...AgentGuards.bunRuntimeFlagAfterEntry(file),
        ...AgentGuards.bunCheckMultiEntry(file),
        ...AgentGuards.bunXDeclaredBin(file, declaredBins),
        ...AgentGuards.bunProfileCpuFlag(file),
        ...AgentGuards.bunGlobBraceSlash(file),
        ...AgentGuards.testRealKeychain(file),
      );
    }
    const allowed = (v: AgentGuardViolation): boolean =>
      allowlist.some((a) => a.rule === v.rule && a.path === v.path);
    const scanned = new Set(files.map((f) => f.path));
    const staleAllowances = allowlist.filter(
      (a) =>
        scanned.has(a.path) &&
        !raw.some((v) => v.rule === a.rule && v.path === a.path),
    );
    return { violations: raw.filter((v) => !allowed(v)), staleAllowances };
  }
}
