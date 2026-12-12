import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AGENT_GUARD_ALLOWLIST,
  AgentGuards,
  type AgentGuardFile,
  type AgentGuardRule,
} from "../lib/agent_guards.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_SCRIPT = path.join(REPO_ROOT, "scripts", "check_agent_guards.ts");
const SCRATCH = mkdtempSync(path.join(tmpdir(), "agent-guards-cli-"));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

const BINS = new Set(["dx", "sportsdesk-fraud", "wrangler"]);

function rules(files: AgentGuardFile[]): AgentGuardRule[] {
  return AgentGuards.scan(files, BINS, []).violations.map((v) => v.rule);
}

function pkg(scripts: Record<string, string>): AgentGuardFile {
  return { path: "package.json", text: JSON.stringify({ scripts }, null, 2) };
}

describe("AgentGuards", () => {
  test("semver range floors are rejected; order-based floors pass", () => {
    expect(
      rules([
        {
          path: "lib/a.ts",
          text: 'Bun.semver.satisfies(Bun.version, ">=1.4.4-0")',
        },
      ]),
    ).toEqual(["semver-range-floor"]);
    expect(
      rules([
        { path: "lib/a.ts", text: "Bun.semver.satisfies(v, `>=${MIN}`)" },
      ]),
    ).toEqual(["semver-range-floor"]);
    expect(
      rules([
        {
          path: "lib/a.ts",
          text: 'Bun.semver.order(v, "1.4.4-0") >= 0; Bun.semver.satisfies(v, "^1.0.0")',
        },
      ]),
    ).toEqual([]);
  });

  test("the npm semver package is rejected in code, including createRequire aliases", () => {
    expect(
      rules([{ path: "lib/a.ts", text: 'import semver from "semver";' }]),
    ).toEqual(["npm-semver-import"]);
    expect(
      rules([{ path: "tests/a.test.ts", text: 'const s = req("semver");' }]),
    ).toEqual(["npm-semver-import"]);
    expect(
      rules([{ path: "lib/a.ts", text: 'const name = "semver.satisfies";' }]),
    ).toEqual([]);
  });

  test("verbose fetch may be read but not set outside tests", () => {
    expect(
      rules([
        {
          path: "scripts/a.ts",
          text: "Bun.env.BUN_CONFIG_VERBOSE_FETCH = 'curl';",
        },
      ]),
    ).toEqual(["verbose-fetch-assignment"]);
    expect(
      rules([
        {
          path: "scripts/a.sh",
          text: "BUN_CONFIG_VERBOSE_FETCH=1 bun run x.ts",
        },
      ]),
    ).toEqual(["verbose-fetch-assignment"]);
    expect(
      rules([
        {
          path: "scripts/a.ts",
          text: "if (env.BUN_CONFIG_VERBOSE_FETCH === '1') {}",
        },
      ]),
    ).toEqual([]);
    expect(
      rules([
        {
          path: "tests/a.test.ts",
          text: "check({ BUN_CONFIG_VERBOSE_FETCH: '1' })",
        },
      ]),
    ).toEqual([]);
  });

  test("shell reads of .env are rejected, other env files are not", () => {
    for (const text of [
      "source .env",
      "set -a; . ./.env; set +a",
      "cat .env | grep X",
    ]) {
      expect(rules([{ path: "scripts/a.sh", text }])).toEqual([
        "dotenv-shell-read",
      ]);
    }
    expect(
      rules([{ path: "docs/x.md", text: "```sh\nsource .env\n```" }]),
    ).toEqual(["dotenv-shell-read"]);
    expect(
      rules([
        {
          path: "scripts/a.sh",
          text: '. "${credentials}"; source .env.op.example',
        },
      ]),
    ).toEqual([]);
  });

  test("runtime-only flags after the entrypoint are rejected", () => {
    expect(rules([pkg({ a: "bun run scripts/x.ts --smol" })])).toEqual([
      "bun-runtime-flag-after-entry",
    ]);
    expect(rules([pkg({ a: "bun --smol run scripts/x.ts --watch" })])).toEqual(
      [],
    );
    expect(rules([pkg({ a: "bun run x.ts -- --inspect" })])).toEqual([]);
    expect(
      rules([
        pkg({ a: "bun ci --no-env-file && bun prune --check --no-env-file" }),
      ]),
    ).toEqual([]);
  });

  test("bun --check with several files is rejected; bun check and fmt --check are not", () => {
    expect(rules([pkg({ a: "bun --check a.ts b.ts" })])).toEqual([
      "bun-check-multi-entry",
    ]);
    expect(rules([pkg({ a: "bun check a.ts b.ts" })])).toEqual([]);
    expect(rules([pkg({ a: "bun --cwd .. fmt --check a.ts b.ts" })])).toEqual(
      [],
    );
  });

  test("bun x on a declared bin is rejected in executed surfaces only", () => {
    expect(rules([pkg({ a: "bun x sportsdesk-fraud cross-ref A B" })])).toEqual(
      ["bun-x-declared-bin"],
    );
    expect(
      rules([
        {
          path: ".github/workflows/ci.yml",
          text: "      - run: bunx --bun wrangler deploy",
        },
      ]),
    ).toEqual(["bun-x-declared-bin"]);
    expect(rules([pkg({ a: "bun x stryker run" })])).toEqual([]);
    expect(
      rules([
        { path: "bin/wrangler", text: 'echo "`bun x wrangler` re-enters"' },
      ]),
    ).toEqual([]);
    expect(
      rules([{ path: "docs/a.md", text: "bun x sportsdesk-fraud cross-ref" }]),
    ).toEqual([]);
  });

  test("--profile-cpu is a dx flag, not a Bun flag", () => {
    expect(rules([pkg({ a: "bun --profile-cpu run x.ts" })])).toEqual([
      "bun-profile-cpu-flag",
    ]);
    expect(rules([pkg({ a: "./bin/dx run --profile-cpu x.ts" })])).toEqual([]);
  });

  test("a slash inside a Glob brace alternative is rejected, because scan() then yields nothing", () => {
    const bad =
      '[...new Bun.Glob("{skills,.agents/skills}/*/SKILL.md").scanSync()]';
    expect([...new Bun.Glob("{lib,tests/x}/*.ts").scanSync(".")]).toEqual([]);
    expect(rules([{ path: "lib/a.ts", text: bad }])).toEqual([
      "bun-glob-brace-slash",
    ]);
    expect(
      rules([
        { path: "lib/a.ts", text: "new Glob(`${root}/**/*.{ts,tsx}`)" },
        { path: "lib/b.ts", text: "new Bun.Glob('src/{a,b}/*.md')" },
        { path: "docs/a.md", text: bad },
      ]),
    ).toEqual([]);
  });

  test("comments, string literals, and local helpers are not TypeScript rule hits", () => {
    const text = [
      '// Bun.semver.satisfies(v, ">=1.0.0")',
      `const note = 'import semver from "semver";';`,
      "function satisfies(v: string): boolean { return v.length > 0; }",
      'const label = "BUN_CONFIG_VERBOSE_FETCH = 1";',
      "function Glob(pattern: string): string { return pattern; }",
      "const documented = 'new Bun.Glob(\"{skills,.agents/skills}/*.md\")';",
      'export const ok = Bun.semver.order(v, "1.4.4-0") >= 0;',
    ].join("\n");
    expect(rules([{ path: "lib/a.ts", text }])).toEqual([]);
  });

  test("an allowance suppresses only its rule/file and goes stale when the hit disappears", () => {
    const allow = [
      { rule: "npm-semver-import" as const, path: "lib/a.ts", reason: "t" },
    ];
    const hit = AgentGuards.scan(
      [{ path: "lib/a.ts", text: 'import s from "semver"' }],
      BINS,
      allow,
    );
    expect(hit.violations).toEqual([]);
    expect(hit.staleAllowances).toEqual([]);
    const gone = AgentGuards.scan(
      [{ path: "lib/a.ts", text: "" }],
      BINS,
      allow,
    );
    expect(gone.staleAllowances).toEqual(allow);
  });

  test("every allowance carries a reason", () => {
    for (const a of AGENT_GUARD_ALLOWLIST)
      expect(a.reason.length).toBeGreaterThan(20);
  });
});

describe("test-real-keychain static rule", () => {
  const scan = (text: string, file = "tests/x.test.ts") =>
    AgentGuards.testRealKeychain({ path: file, text });

  test("flags real keychain access from a test", () => {
    for (const text of [
      'await Bun.secrets.get({ service: "s", name: "n" });',
      "const v = await getSecretBounded(Bun.secrets, { service, name });",
      "setSecretsProviderForTests(Bun.secrets);",
      "let provider = Bun.secrets;",
      'Bun.spawnSync(["security", "find-generic-password", "-w"]);',
      'spawn("/usr/bin/security", ["find-identity"]);',
      'Bun.spawn({ cmd: ["op", "read", ref] });',
      'execSync("op read op://Private/x/y");',
      "await $`security find-generic-password -w -a X`;",
      'import { secrets } from "bun";\nawait secrets.get({ service: "s", name: "n" });',
    ]) {
      expect(scan(text).map((v) => v.rule)).toContain("test-real-keychain");
    }
  });

  test("comments, strings, and a local helper are not keychain reads", () => {
    const text = [
      '// await Bun.secrets.get({ service: "s", name: "n" });',
      "const note = \"await Bun.secrets.get({ service: 's', name: 'n' });\";",
      "function secrets(): null { return null; }",
      'const cmd = "Bun.spawnSync([\\"security\\", \\"find-generic-password\\"]);";',
    ].join("\n");
    expect(scan(text)).toEqual([]);
  });

  test("passes fakes, identity assertions, argv expectations and non-test files", () => {
    for (const text of [
      "const secrets = { get: async () => null };\nawait secrets.get({ service: 's', name: 'n' });",
      'expect(secrets).toBe(Bun.secrets);\nexpect(typeof Bun.secrets.get).toBe("function");',
      'expect(calls[0].argv).toEqual(["/usr/bin/security", "find-identity", "-v"]);',
      'runSecurity: rec("security", () => ok()),',
    ]) {
      expect(scan(text)).toEqual([]);
    }
    expect(
      scan('await Bun.secrets.get({ service: "s", name: "n" });', "lib/x.ts"),
    ).toEqual([]);
  });
});

describe("scripts/check_agent_guards.ts CLI", () => {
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

  test("exits 0 with JSON report on a clean repository", () => {
    const dir = createScratchRepo("clean-repo", {
      "package.json": JSON.stringify({
        name: "scratch",
        bin: { dx: "./bin/dx" },
        scripts: { check: "bun check lib/ok.ts" },
      }),
      "lib/ok.ts":
        'export const ok = Bun.semver.order("1.4.5", "1.4.4-0") >= 0;\n',
    });
    const res = runCli(["--root", dir, "--json"]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      scannedFiles: number;
      violations: unknown[];
      staleAllowances: unknown[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.scannedFiles).toBe(2);
    expect(parsed.violations).toEqual([]);
    expect(parsed.staleAllowances).toEqual([]);
  });

  test("exits 1 and reports multiple rule violations in JSON and human output", () => {
    const dir = createScratchRepo("dirty-repo", {
      "package.json": JSON.stringify({
        name: "scratch",
        bin: { dx: "./bin/dx" },
        scripts: {
          badBin: "bun x dx status",
          badProfile: "bun --profile-cpu run lib/bad.ts",
          badCheck: "bun --check lib/a.ts lib/b.ts",
        },
      }),
      "lib/bad.ts": [
        'import semver from "semver";',
        'export const floor = Bun.semver.satisfies(Bun.version, ">=1.4.5");',
        'export const g = new Bun.Glob("{skills,.agents/skills}/*.md");',
        "export { semver };",
      ].join("\n"),
      "scripts/bad.sh":
        "source .env\nBUN_CONFIG_VERBOSE_FETCH=1 bun run x.ts\n",
      "tests/bad.test.ts":
        'await Bun.secrets.get({ service: "com.bookdeskops.sportsdesk", name: "X" });\n',
    });

    const jsonRes = runCli(["--root", dir, "--json"]);
    expect(jsonRes.code).toBe(1);
    const parsed = JSON.parse(jsonRes.stdout) as {
      ok: boolean;
      violations: Array<{ rule: AgentGuardRule; path: string; line: number }>;
    };
    expect(parsed.ok).toBe(false);
    const hitRules = new Set(parsed.violations.map((v) => v.rule));
    expect(hitRules.has("bun-x-declared-bin")).toBe(true);
    expect(hitRules.has("bun-profile-cpu-flag")).toBe(true);
    expect(hitRules.has("bun-check-multi-entry")).toBe(true);
    expect(hitRules.has("npm-semver-import")).toBe(true);
    expect(hitRules.has("semver-range-floor")).toBe(true);
    expect(hitRules.has("bun-glob-brace-slash")).toBe(true);
    expect(hitRules.has("dotenv-shell-read")).toBe(true);
    expect(hitRules.has("verbose-fetch-assignment")).toBe(true);
    expect(hitRules.has("test-real-keychain")).toBe(true);

    const humanRes = runCli(["--root", dir]);
    expect(humanRes.code).toBe(1);
    expect(humanRes.stderr).toContain("check:agent-guards:");
    expect(humanRes.stderr).toContain("[semver-range-floor]");
  });

  test("exits 2 when invoked outside a git repository", () => {
    const nonGit = path.join(SCRATCH, "not-a-repo");
    mkdirSync(nonGit, { recursive: true });
    const res = runCli(["--root", nonGit]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("git ls-files failed");
  });
});
