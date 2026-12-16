import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BUILD_FEATURES, DESCRIPTIONS, FEATURES } from "../types/features.ts";
import {
  activeBuildTarget,
  evaluateWagerRisk,
  type RiskAssessment,
  type Wager,
} from "../examples/feature_flags/risk_engine.ts";

const ROOT = join(import.meta.dir, "..");
const RISK_ENGINE = join(ROOT, "examples/feature_flags/risk_engine.ts");
const WAGER: Wager = {
  ticketId: "TKT-402-9901",
  customerLogin: "agent_syn_bettor1",
  sport: "NFL",
  stake: 2500,
  odds: 4.5,
  isLive: true,
};

function evaluateInSubprocess(features: readonly string[]): RiskAssessment {
  const flags = features.map((flag) => "--feature=" + flag);
  const script = [
    "import { evaluateWagerRisk } from " + JSON.stringify(RISK_ENGINE) + ";",
    "const wager = " + JSON.stringify(WAGER) + ";",
    "const saved = console.log; console.log = () => {};",
    "const assessment = evaluateWagerRisk(wager);",
    "console.log = saved;",
    "console.log(JSON.stringify(assessment));",
  ].join("\n");
  const run = Bun.spawnSync([process.execPath, ...flags, "-e", script], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  return JSON.parse(run.stdout.toString().trim()) as RiskAssessment;
}

describe("feature flag baseline examples", () => {
  test("target matrix and descriptions match the baseline", async () => {
    expect(FEATURES).toEqual([
      "DEBUG",
      "PROD",
      "TEST",
      "ANALYTICS",
      "EXPERIMENTAL",
    ]);
    expect(BUILD_FEATURES).toEqual({
      dev: ["DEBUG", "TEST", "ANALYTICS", "EXPERIMENTAL"],
      prod: ["PROD", "ANALYTICS"],
      test: ["DEBUG", "TEST", "ANALYTICS"],
    });
    for (const flag of FEATURES) {
      expect(DESCRIPTIONS[flag]?.length).toBeGreaterThan(0);
    }
    const readme = await Bun.file(
      join(ROOT, "examples/feature_flags/README.md"),
    ).text();
    expect(readme).toContain(
      '`dev`: `["DEBUG", "TEST", "ANALYTICS", "EXPERIMENTAL"]`',
    );
    expect(readme).toContain('`prod`: `["PROD", "ANALYTICS"]`');
    expect(readme).toContain('`test`: `["DEBUG", "TEST", "ANALYTICS"]`');
  });

  test("unbundled baseline reports unbundled and the base risk score", () => {
    expect(activeBuildTarget()).toBe("unbundled");
    const assessment = evaluateWagerRisk(WAGER);
    expect(assessment).toMatchObject({
      riskScore: 40,
      action: "REVIEW",
      buildTarget: "unbundled",
    });
    expect(assessment.flags).toEqual(["HIGH_STAKE_LIVE"]);
  });

  test("dev, test and prod flag sets select their build targets and rules", () => {
    const dev = evaluateInSubprocess(BUILD_FEATURES.dev);
    expect(dev).toMatchObject({
      riskScore: 90,
      action: "REJECT",
      buildTarget: "dev",
    });
    expect(dev.flags).toEqual([
      "HIGH_STAKE_LIVE",
      "EXPERIMENTAL_SYNDICATE_SUSPECT",
    ]);

    const testRun = evaluateInSubprocess(BUILD_FEATURES.test);
    expect(testRun).toMatchObject({
      riskScore: 40,
      action: "REVIEW",
      buildTarget: "test",
    });
    expect(testRun.flags).toEqual(["HIGH_STAKE_LIVE"]);

    const prod = evaluateInSubprocess(BUILD_FEATURES.prod);
    expect(prod).toMatchObject({
      riskScore: 40,
      action: "REVIEW",
      buildTarget: "prod",
    });
    expect(prod.flags).toEqual(["HIGH_STAKE_LIVE"]);
  });

  test("enhanced demo exits cleanly after passing its DCE checks", () => {
    const run = Bun.spawnSync(
      [process.execPath, join(ROOT, "examples/feature_flags/demo.ts")],
      {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const output = run.stdout.toString();
    expect(output).toContain("Dead-Code Verification:");
    expect(output).toContain(
      "prod bundle retains wager_evaluated analytics: ✓ YES",
    );
    expect(output).toContain("All feature-flag baseline checks passed.");
  });
});
