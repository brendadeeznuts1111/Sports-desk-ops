/**
 * @file examples/feature_flags/demo.ts
 * @description Executable showcase demonstrating:
 * 1. Compile-time feature flags in risk evaluation (dev / test / prod targets)
 * 2. Background worker execution via Bun IPC with process.execPath
 * 3. Dead-code elimination in Bun.build with BUILD_FEATURES for all three targets
 * 4. Strong DCE assertions: the demo exits non-zero if any baseline check fails
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_FEATURES } from "../../types/features.ts";
import {
  activeBuildTarget,
  evaluateWagerRisk,
  type RiskAssessment,
  type Wager,
} from "./risk_engine.ts";

const currentDir = dirname(fileURLToPath(import.meta.url));

let failures = 0;

function check(label: string, ok: boolean): void {
  console.log(`- ${label}: ${ok ? "✓ YES" : "✗ NO"}`);
  if (!ok) failures++;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function bundleFor(target: "dev" | "test" | "prod"): Promise<string> {
  const build = await Bun.build({
    entrypoints: [join(currentDir, "risk_engine.ts")],
    target: "bun",
    minify: true,
    features: [...BUILD_FEATURES[target]],
  });
  if (!build.success) {
    throw new Error(
      `Bun.build failed for ${target}: ${build.logs.map((entry) => entry.message).join("; ")}`,
    );
  }
  const output = build.outputs[0];
  if (output === undefined)
    throw new Error(`Bun.build produced no output for ${target}`);
  return await output.text();
}

async function builtAssessment(
  code: string,
  wager: Wager,
): Promise<RiskAssessment> {
  // Evaluate transformed code in-memory. Suppress its DEBUG/ANALYTICS logs for a clean demo.
  const savedLog = console.log;
  console.log = () => {};
  try {
    const module = (await import(
      "data:text/javascript;base64," + Buffer.from(code).toString("base64")
    )) as { evaluateWagerRisk(input: Wager): RiskAssessment };
    return module.evaluateWagerRisk(wager);
  } finally {
    console.log = savedLog;
  }
}

async function runDemo(): Promise<void> {
  console.log("=== 0. Target Matrix (BUILD_FEATURES) ===");
  for (const [target, features] of Object.entries(BUILD_FEATURES)) {
    console.log(`- ${target}: ${features.join(", ")}`);
  }
  check(
    "dev target = DEBUG, TEST, ANALYTICS, EXPERIMENTAL",
    sameList(BUILD_FEATURES.dev, [
      "DEBUG",
      "TEST",
      "ANALYTICS",
      "EXPERIMENTAL",
    ]),
  );
  check(
    "prod target = PROD, ANALYTICS",
    sameList(BUILD_FEATURES.prod, ["PROD", "ANALYTICS"]),
  );
  check(
    "test target = DEBUG, TEST, ANALYTICS",
    sameList(BUILD_FEATURES.test, ["DEBUG", "TEST", "ANALYTICS"]),
  );

  console.log("\n=== 1. In-Process Evaluation ===");
  const testWager: Wager = {
    ticketId: "TKT-402-9901",
    customerLogin: "agent_syn_bettor1",
    sport: "NFL",
    stake: 2500,
    odds: 4.5,
    isLive: true,
  };

  const localAssessment = evaluateWagerRisk(testWager);
  console.log(
    "In-process assessment:",
    JSON.stringify(localAssessment, null, 2),
  );
  console.log("Active target in this process:", activeBuildTarget());

  console.log(
    "\n=== 2. IPC Subprocess Worker (process.execPath + serialization: json) ===",
  );
  const workerScript = join(currentDir, "ipc_worker.ts");

  let workerAssessment: RiskAssessment | undefined;
  const workerFeatureArgs = BUILD_FEATURES.dev.map(
    (flag) => `--feature=${flag}`,
  );
  const workerProc = Bun.spawn(
    [process.execPath, ...workerFeatureArgs, workerScript],
    {
      ipc(msg: { assessment?: RiskAssessment }) {
        if (msg.assessment) {
          workerAssessment = msg.assessment;
        }
      },
      serialization: "json",
    },
  );

  workerProc.send({ wager: testWager });

  let attempts = 0;
  while (!workerAssessment && attempts < 20) {
    await Bun.sleep(50);
    attempts++;
  }

  workerProc.send({ shutdown: true });
  await workerProc.exited;

  console.log(
    "Worker received via IPC:",
    JSON.stringify(workerAssessment, null, 2),
  );
  check(
    "worker reports dev buildTarget",
    workerAssessment?.buildTarget === "dev",
  );
  check(
    "worker applies EXPERIMENTAL syndicate heuristic",
    workerAssessment?.flags.includes("EXPERIMENTAL_SYNDICATE_SUSPECT") === true,
  );

  console.log(
    "\n=== 3. Bun.build Dead-Code Elimination (BUILD_FEATURES.dev/test/prod) ===",
  );
  const devCode = await bundleFor("dev");
  const testCode = await bundleFor("test");
  const prodCode = await bundleFor("prod");
  const devAssessment = await builtAssessment(devCode, testWager);
  const testAssessment = await builtAssessment(testCode, testWager);
  const prodAssessment = await builtAssessment(prodCode, testWager);

  console.log(
    `Dev Bundle Size:  ${devCode.length} bytes (Includes telemetry, syndicate heuristics, trace)`,
  );
  console.log(
    `Test Bundle Size: ${testCode.length} bytes (TEST + DEBUG + ANALYTICS, no EXPERIMENTAL)`,
  );
  console.log(
    `Prod Bundle Size: ${prodCode.length} bytes (Zero debug overhead, stripped bun:bundle, ANALYTICS retained)`,
  );

  console.log("\nDead-Code Verification:");
  check("dev bundle includes DEBUG_TRACE", devCode.includes("DEBUG_TRACE"));
  check(
    "dev bundle includes EXPERIMENTAL_SYNDICATE_SUSPECT",
    devCode.includes("EXPERIMENTAL_SYNDICATE_SUSPECT"),
  );
  check(
    "dev bundle includes wager_evaluated analytics",
    devCode.includes("wager_evaluated"),
  );
  check(
    "dev bundle evaluates with dev buildTarget + syndicate heuristic",
    devAssessment.buildTarget === "dev" &&
      devAssessment.riskScore === 90 &&
      devAssessment.flags.includes("EXPERIMENTAL_SYNDICATE_SUSPECT"),
  );

  check("test bundle includes DEBUG_TRACE", testCode.includes("DEBUG_TRACE"));
  check(
    "test bundle excludes EXPERIMENTAL_SYNDICATE_SUSPECT",
    !testCode.includes("EXPERIMENTAL_SYNDICATE_SUSPECT"),
  );
  check(
    "test bundle includes wager_evaluated analytics",
    testCode.includes("wager_evaluated"),
  );
  check(
    "test bundle reports buildTarget test and baseline score",
    testAssessment.buildTarget === "test" &&
      testAssessment.riskScore === 40 &&
      testAssessment.flags.length === 1 &&
      testAssessment.flags[0] === "HIGH_STAKE_LIVE",
  );

  check("prod bundle excludes DEBUG_TRACE", !prodCode.includes("DEBUG_TRACE"));
  check(
    "prod bundle excludes EXPERIMENTAL_SYNDICATE_SUSPECT",
    !prodCode.includes("EXPERIMENTAL_SYNDICATE_SUSPECT"),
  );
  check(
    "prod bundle retains wager_evaluated analytics",
    prodCode.includes("wager_evaluated"),
  );
  check(
    "prod bundle reports buildTarget prod and baseline score",
    prodAssessment.buildTarget === "prod" &&
      prodAssessment.riskScore === 40 &&
      prodAssessment.flags.length === 1 &&
      prodAssessment.flags[0] === "HIGH_STAKE_LIVE",
  );
  check(
    "all bundles remove bun:bundle import",
    !devCode.includes("bun:bundle") &&
      !testCode.includes("bun:bundle") &&
      !prodCode.includes("bun:bundle"),
  );

  if (failures > 0) {
    console.error(`\n${failures} feature-flag baseline check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log("\nAll feature-flag baseline checks passed.");
  }
}

if (import.meta.main) {
  await runDemo();
}
