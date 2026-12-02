/**
 * @file tests/install_session_refresh_agent.test.ts
 * @description Contract for `scripts/install_session_refresh_agent.sh`: the no-side-effect
 * preview paths (`--print`, `--dry-run`), the target-tree guard rails, XML escaping, and
 * `--no-load` writing into a temp HOME without touching launchd.
 *
 * The failure this pins: a plist installed from a shared checkout keeps running that tree after
 * it moves branches (2026-11-28: the agent ran a pre-renewal tree and retried a broken login
 * every 5 minutes). `--repo-path` + the freshness warnings make the target tree explicit.
 */
import { describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "install_session_refresh_agent.sh");

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(args: readonly string[], home: string): RunResult {
  const proc = Bun.spawnSync({
    cmd: ["bash", SCRIPT, ...args],
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: home,
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode ?? -1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A minimal checkout: the refresher script plus the two session-refresh templates. */
function fakeCheckout(withRenewal: boolean): string {
  const repo = join(tempDir("f402-install-repo-"), "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "infra", "launchd"), { recursive: true });
  writeFileSync(
    join(repo, "scripts", "f402_session_refresh.ts"),
    withRenewal
      ? "// renewF402Session is imported here in the real tree\nexport {};\n"
      : "// pre-renewal refresher\nexport {};\n",
  );
  for (const label of [
    "com.bookdeskops.sportsdesk.session-refresh",
    "com.bookdeskops.sportsdesk.session-watch",
  ]) {
    cpSync(
      join(ROOT, "infra", "launchd", `${label}.plist`),
      join(repo, "infra", "launchd", `${label}.plist`),
    );
  }
  return repo;
}

describe("install_session_refresh_agent.sh", () => {
  test("--help lists the preview and repo-path options", () => {
    const home = tempDir("f402-install-home-");
    try {
      const result = run(["--help"], home);
      expect(result.code).toBe(0);
      expect(result.stderr).toContain("--repo-path");
      expect(result.stderr).toContain("--print");
      expect(result.stderr).toContain("--dry-run");
      expect(result.stderr).toContain("--no-load");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--print renders the plist for this checkout without writing or loading", () => {
    const home = tempDir("f402-install-home-");
    try {
      const result = run(["install", "--print", "--repo-path", ROOT], home);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(
        "<!-- com.bookdeskops.sportsdesk.session-refresh -->",
      );
      // The installer canonicalizes with `cd -P`; /var is a symlink to /private/var on macOS.
      expect(result.stdout).toContain(`<string>${realpathSync(ROOT)}</string>`);
      expect(result.stdout).not.toContain("__REPO_PATH__");
      expect(existsSync(join(home, "Library", "LaunchAgents"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--dry-run prints the plan and writes nothing", () => {
    const home = tempDir("f402-install-home-");
    try {
      const result = run(["install", "--dry-run", "--repo-path", ROOT], home);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`dry-run: repo=${ROOT}`);
      expect(result.stdout).toContain(
        "com.bookdeskops.sportsdesk.session-refresh",
      );
      expect(result.stdout).toContain("would launchctl bootstrap");
      expect(existsSync(join(home, "Library", "LaunchAgents"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("rejects a --repo-path that has no refresher script", () => {
    const home = tempDir("f402-install-home-");
    const empty = tempDir("f402-install-empty-");
    try {
      const result = run(["install", "--dry-run", "--repo-path", empty], home);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("f402_session_refresh.ts not found");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("warns when the target tree predates browser-free renewal", () => {
    const home = tempDir("f402-install-home-");
    const repo = fakeCheckout(false);
    try {
      const result = run(["install", "--dry-run", "--repo-path", repo], home);
      expect(result.code).toBe(0);
      expect(result.stderr).toContain("predates browser-free renewal");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("escapes XML metacharacters in the checkout path", () => {
    const home = tempDir("f402-install-home-");
    const repo = fakeCheckout(true);
    const spaced = join(dirname(repo), "a & b");
    renameSync(repo, spaced);
    try {
      const result = run(["install", "--print", "--repo-path", spaced], home);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("a &amp; b");
      expect(result.stdout).not.toContain("a & b");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(dirname(spaced), { recursive: true, force: true });
    }
  });

  test("--no-load writes both plists into a temp HOME and skips launchctl", () => {
    const home = tempDir("f402-install-home-");
    const repo = fakeCheckout(true);
    try {
      const result = run(
        [
          "install",
          "--no-load",
          "--repo-path",
          repo,
          "--target",
          "session-refresh",
        ],
        home,
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("written (not loaded)");
      const refreshPlist = join(
        home,
        "Library",
        "LaunchAgents",
        "com.bookdeskops.sportsdesk.session-refresh.plist",
      );
      const watchPlist = join(
        home,
        "Library",
        "LaunchAgents",
        "com.bookdeskops.sportsdesk.session-watch.plist",
      );
      expect(existsSync(refreshPlist)).toBe(true);
      expect(existsSync(watchPlist)).toBe(true);
      const rendered = readFileSync(refreshPlist, "utf8");
      expect(rendered).toContain(`<string>${realpathSync(repo)}</string>`);
      expect(rendered).not.toContain("__REPO_PATH__");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
