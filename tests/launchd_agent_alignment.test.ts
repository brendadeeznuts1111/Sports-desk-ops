/**
 * Every `infra/launchd/*.plist` parses through `Bun.XML.parse` (`lib/launchd_plist.ts`) and launches
 * a Bun entrypoint the way `scripts/install_session_refresh_agent.sh` installs it: the `__BUN_BIN__`
 * placeholder, `--no-env-file`, a repo-relative `.ts` entrypoint that exists, run from `__REPO_PATH__`.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { basename, join } from "node:path";

import {
  describeLaunchAgent,
  LaunchAgentShapeError,
  parseLaunchdPlist,
  parsePlistDict,
  type PlistDict,
} from "../lib/launchd_plist.ts";

const ROOT = join(import.meta.dir, "..");
const PLISTS = [
  ...new Glob("infra/launchd/*.plist").scanSync({ cwd: ROOT }),
].sort();

describe("infra/launchd agents", () => {
  test("there are agents to check, and the alias reads them identically", async () => {
    expect(PLISTS.length).toBeGreaterThanOrEqual(3);
    expect(parseLaunchdPlist).toBe(parsePlistDict);
  });

  for (const rel of PLISTS) {
    test(`${rel} launches an existing Bun entrypoint`, async () => {
      const dict = parseLaunchdPlist(await Bun.file(join(ROOT, rel)).text());
      const agent = describeLaunchAgent(dict);
      expect(agent.label).toBe(
        basename(rel, ".plist").replace(/\.(op|env)$/, ""),
      );
      expect(
        agent.bunFlags.some(
          (flag) => flag === "--no-env-file" || flag.startsWith("--env-file="),
        ),
      ).toBe(true);
      expect(await Bun.file(join(ROOT, agent.entrypoint)).exists()).toBe(true);
      // Runtime flags must be ones `bun` accepts before `run` (long flags only, no values with spaces).
      for (const flag of agent.bunFlags)
        expect(flag).toMatch(/^--[a-z][a-z-]*(=\S+)?$/);
      expect(Object.keys(dict)).toContain("StandardErrorPath");
    });
  }

  test("the installer substitutes every placeholder the agents use", async () => {
    const installer = await Bun.file(
      join(ROOT, "scripts/install_session_refresh_agent.sh"),
    ).text();
    for (const rel of PLISTS) {
      const xml = await Bun.file(join(ROOT, rel)).text();
      // Comments document placeholders too; only placeholders in values must be substituted.
      const body = xml.replace(/<!--[\s\S]*?-->/g, "");
      for (const [ph] of body.matchAll(/__[A-Z_]+__/g)) {
        expect({ rel, ph, substituted: installer.includes(ph) }).toEqual({
          rel,
          ph,
          substituted: true,
        });
      }
    }
  });
});

const base = (over: Record<string, unknown>): PlistDict =>
  ({
    Label: "x.agent",
    ProgramArguments: [
      "__BUN_BIN__",
      "--no-env-file",
      "run",
      "scripts/a.ts",
      "--flag",
    ],
    WorkingDirectory: "__REPO_PATH__",
    ...over,
  }) as PlistDict;

describe("describeLaunchAgent", () => {
  test("bun and op-run launchers", () => {
    expect(describeLaunchAgent(base({}))).toEqual({
      label: "x.agent",
      launcher: "bun",
      bunFlags: ["--no-env-file"],
      entrypoint: "scripts/a.ts",
      entrypointArgs: ["--flag"],
      workingDirectory: "__REPO_PATH__",
    });
    const op = describeLaunchAgent(
      base({
        ProgramArguments: [
          "__OP_BIN__",
          "run",
          "--env-file=x",
          "--",
          "__BUN_BIN__",
          "--no-env-file",
          "run",
          "svc/a.ts",
        ],
      }),
    );
    expect(op.launcher).toBe("op-run");
    expect(op.entrypoint).toBe("svc/a.ts");
  });

  test("unsupported shapes throw ERR_LAUNCH_AGENT_SHAPE", () => {
    const bad: Record<string, unknown>[] = [
      { Label: "" },
      { ProgramArguments: "bun run a.ts" },
      {
        ProgramArguments: [
          "/usr/local/bin/bun",
          "--no-env-file",
          "run",
          "a.ts",
        ],
      },
      { ProgramArguments: ["__BUN_BIN__", "run", "a.ts"] },
      { ProgramArguments: ["__BUN_BIN__", "--no-env-file", "a.ts"] },
      {
        ProgramArguments: ["__BUN_BIN__", "x", "--no-env-file", "run", "a.ts"],
      },
      {
        ProgramArguments: ["__BUN_BIN__", "--no-env-file", "run", "/abs/a.ts"],
      },
      { ProgramArguments: ["__BUN_BIN__", "--no-env-file", "run", "../a.ts"] },
      {
        ProgramArguments: [
          "__BUN_BIN__",
          "--no-env-file",
          "run",
          "dist/binary",
        ],
      },
      {
        ProgramArguments: [
          "__OP_BIN__",
          "inject",
          "__BUN_BIN__",
          "--no-env-file",
          "run",
          "a.ts",
        ],
      },
      { WorkingDirectory: "/var/agents" },
    ];
    for (const over of bad) {
      expect(() => describeLaunchAgent(base(over))).toThrow(
        LaunchAgentShapeError,
      );
    }
  });
});
