/**
 * @file tests/f402_session_doctor.test.ts
 * @description Verdict table for `assessSessionDoctor` and the CLI contract. The incident this
 * pins: the agent was installed and ticking but ran a pre-renewal tree whose session had expired,
 * and the journal only said `exit-nonzero`; the doctor must surface exactly those three facts and
 * one next action.
 */
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  assessSessionDoctor,
  type SessionDoctorFacts,
} from "../lib/f402_session_doctor.ts";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "f402_session_doctor.ts");
const LABEL = "com.bookdeskops.sportsdesk.session-refresh";
const NOW = Date.parse("2026-11-28T21:00:00Z");

function facts(
  overrides: Partial<SessionDoctorFacts> = {},
): SessionDoctorFacts {
  return {
    agent: {
      plistPath: join(tmpdir(), "agent.plist"),
      installed: true,
      workingDirectory: "/tree",
      startIntervalSeconds: 300,
      runAtLoad: true,
    },
    tree: {
      path: "/tree",
      refresherPresent: true,
      renewalPresent: true,
      branch: "main",
      dirty: false,
    },
    session: {
      path: join(tmpdir(), "session.json"),
      present: true,
      expiresAtIso: new Date(NOW + 600_000).toISOString(),
      hasBearer: true,
      expired: false,
      msUntilExpiry: 600_000,
      renewalEligible: true,
      agentIdAvailable: true,
    },
    journal: {
      path: "/tree/scratch/f402-session-refresh.jsonl",
      present: true,
      ageMinutes: 1,
      last: {
        observedAtIso: new Date(NOW - 60_000).toISOString(),
        reason: "fresh",
        ok: true,
        method: "renew-token",
        mintFailure: null,
        renewError: null,
        error: null,
      },
      consecutiveFailures: 0,
    },
    chrome: { probed: false, available: null, failure: null },
    ...overrides,
  };
}

function codes(report: ReturnType<typeof assessSessionDoctor>): string[] {
  return report.issues.map((issue) => issue.code);
}

describe("assessSessionDoctor", () => {
  test("a coherent chain is healthy with no next action", () => {
    const report = assessSessionDoctor(facts());
    expect(report.verdict).toBe("healthy");
    expect(report.issues).toEqual([]);
    expect(report.nextAction).toBe("none");
  });

  test("an uninstalled agent is broken and points at the installer", () => {
    const report = assessSessionDoctor(
      facts({
        agent: {
          plistPath: join(tmpdir(), "missing.plist"),
          installed: false,
          workingDirectory: null,
          startIntervalSeconds: null,
          runAtLoad: null,
        },
      }),
    );
    expect(report.verdict).toBe("broken");
    expect(codes(report)).toContain("agent-not-installed");
    expect(report.nextAction).toContain("install_session_refresh_agent.sh");
  });

  test("a pre-renewal tree is attention with a reinstall action", () => {
    const report = assessSessionDoctor(
      facts({
        tree: {
          path: "/tree",
          refresherPresent: true,
          renewalPresent: false,
          branch: "main",
          dirty: false,
        },
      }),
    );
    expect(report.verdict).toBe("attention");
    expect(codes(report)).toContain("tree-pre-renewal");
    expect(report.nextAction).toContain("install --repo-path");
  });

  test("an expired session is broken and needs a login", () => {
    const report = assessSessionDoctor(
      facts({
        session: {
          path: join(tmpdir(), "session.json"),
          present: true,
          expiresAtIso: new Date(NOW - 60_000).toISOString(),
          hasBearer: true,
          expired: true,
          msUntilExpiry: -60_000,
          renewalEligible: false,
          agentIdAvailable: true,
        },
      }),
    );
    expect(report.verdict).toBe("broken");
    expect(codes(report)).toContain("session-expired");
    expect(codes(report)).toContain("session-needs-login");
    expect(report.nextAction).toContain("bun run session:login");
  });

  test("a silent journal is broken and names the kickstart", () => {
    const report = assessSessionDoctor(
      facts({
        journal: {
          path: "/tree/scratch/f402-session-refresh.jsonl",
          present: true,
          ageMinutes: 30,
          last: null,
          consecutiveFailures: 0,
        },
      }),
    );
    expect(report.verdict).toBe("broken");
    expect(codes(report)).toContain("agent-silent");
    expect(report.nextAction).toContain("launchctl kickstart");
  });

  test("a failed last tick is attention and reports the classifier", () => {
    const report = assessSessionDoctor(
      facts({
        journal: {
          path: "/tree/scratch/f402-session-refresh.jsonl",
          present: true,
          ageMinutes: 1,
          last: {
            observedAtIso: new Date(NOW - 60_000).toISOString(),
            reason: "expiring-soon",
            ok: false,
            method: "login",
            mintFailure: "chrome-unavailable",
            renewError: null,
            error: "exit-nonzero",
          },
          consecutiveFailures: 1,
        },
      }),
    );
    expect(report.verdict).toBe("attention");
    const issue = report.issues.find((i) => i.code === "last-tick-failed");
    expect(issue?.detail).toContain("mintFailure=chrome-unavailable");
    expect(report.nextAction).toContain("tail -3");
  });

  test("a failed Chrome probe is attention", () => {
    const report = assessSessionDoctor(
      facts({
        chrome: { probed: true, available: false, failure: "sandbox-denied" },
      }),
    );
    expect(report.verdict).toBe("attention");
    expect(codes(report)).toContain("chrome-unavailable");
  });
});

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(args: readonly string[], home: string): RunResult {
  const proc = Bun.spawnSync({
    cmd: [process.execPath, SCRIPT, ...args],
    cwd: ROOT,
    env: { ...process.env, HOME: home, F402_AGENT_ID: "BILLY666" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode ?? -1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function writePlist(home: string, tree: string): string {
  const path = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>WorkingDirectory</key><string>${tree}</string>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
</dict></plist>
`,
  );
  return path;
}

function writeFixtureRepo(): {
  readonly dir: string;
  readonly tree: string;
  readonly plist: string;
  readonly journal: string;
  readonly session: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "f402-doctor-"));
  const tree = join(dir, "tree");
  mkdirSync(join(tree, "scripts"), { recursive: true });
  writeFileSync(
    join(tree, "scripts", "f402_session_refresh.ts"),
    "// renewF402Session\nexport {};\n",
  );
  const journal = join(tree, "scratch", "f402-session-refresh.jsonl");
  mkdirSync(dirname(journal), { recursive: true });
  writeFileSync(
    journal,
    `${JSON.stringify({
      kind: "f402-session-refresh",
      observedAtMs: Date.now(),
      reason: "fresh",
      ok: true,
      method: "renew-token",
      mintDurationMs: 0,
    })}\n`,
  );
  const session = join(dir, "session.json");
  const expires = new Date(Date.now() + 600_000).toISOString();
  writeFileSync(
    session,
    JSON.stringify({
      cookieHeader: "session=test",
      cookieNames: ["session"],
      authorizationHeader: "Bearer test-token",
      obtainedAtIso: new Date().toISOString(),
      expiresAtIso: expires,
    }),
    { mode: 0o600 },
  );
  const plist = writePlist(join(dir, "home"), tree);
  return { dir, tree, plist, journal, session };
}

describe("f402 session doctor CLI", () => {
  test("--help lists the probe flag", () => {
    const result = run(["--help"], tmpdir());
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--probe-chrome");
  });

  test("--json reports a healthy chain with exit 0", () => {
    const fixture = writeFixtureRepo();
    try {
      const result = run(
        [
          "--json",
          "--plist",
          fixture.plist,
          "--tree",
          fixture.tree,
          "--journal",
          fixture.journal,
          "--session",
          fixture.session,
        ],
        join(fixture.dir, "home"),
      );
      expect(result.code).toBe(0);
      const report = JSON.parse(result.stdout) as {
        verdict: string;
        nextAction: string;
        facts: { agent: { installed: boolean } };
      };
      expect(report.verdict).toBe("healthy");
      expect(report.nextAction).toBe("none");
      expect(report.facts.agent.installed).toBe(true);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test("--json reports a missing agent as broken with exit 2", () => {
    const fixture = writeFixtureRepo();
    try {
      const missing = join(fixture.dir, "nope.plist");
      expect(existsSync(missing)).toBe(false);
      const result = run(
        [
          "--json",
          "--plist",
          missing,
          "--tree",
          fixture.tree,
          "--journal",
          fixture.journal,
          "--session",
          fixture.session,
        ],
        join(fixture.dir, "home"),
      );
      expect(result.code).toBe(2);
      const report = JSON.parse(result.stdout) as {
        verdict: string;
        issues: { code: string }[];
      };
      expect(report.verdict).toBe("broken");
      expect(report.issues.map((i) => i.code)).toContain("agent-not-installed");
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});
