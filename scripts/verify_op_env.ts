#!/usr/bin/env bun
/**
 * @file verify_op_env.ts
 * @description Fail-closed check for `.env.op` before installing the op-backed LaunchAgents.
 *
 *   bun run secrets:op:check [--file .env.op] [--json]
 *
 * Resolves every `op://` reference through the authenticated 1Password CLI and enforces the
 * unattended-login policy. Prints key names, sources and pass/fail only — never a value. Exits 1
 * on a missing reference, a duplicate key, an empty literal, or a missing/incorrect
 * `F402_ALLOW_ENV_CREDENTIALS=1`.
 */

import { parseArgs } from "node:util";

import { verifyOpEnv, type OpEnvReader } from "../lib/op_env.ts";

const USAGE = `usage: bun run scripts/verify_op_env.ts [--file <path>] [--json]

  --file <path>   env file to check (default: .env.op)
  --json          print the report as JSON (names and statuses only)

Requires OP_SERVICE_ACCOUNT_TOKEN in the environment for the op-backed launchd target.`;

function opReader(): OpEnvReader {
  const opBin = Bun.env.OP_BIN?.trim() || "op";
  return async (reference) => {
    let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
    try {
      proc = Bun.spawn([opBin, "read", reference], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (error) {
      throw new Error(
        `${opBin} is not runnable: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    const stdout = await new Response(proc.stdout).text();
    const code = await proc.exited;
    return code === 0 ? stdout : null;
  };
}

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    file: { type: "string", default: ".env.op" },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: true,
});

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const file = Bun.file(values.file);
if (!(await file.exists())) {
  console.error(`error: ${values.file} does not exist`);
  process.exit(1);
}

const report = await verifyOpEnv(await file.text(), opReader());

if (values.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  for (const check of report.checks) {
    console.log(
      `${check.ok ? "PASS" : "FAIL"} ${check.name} (${check.source}) — ${check.detail}`,
    );
  }
  for (const problem of report.problems) {
    console.error(`FAIL ${problem.name} — ${problem.detail}`);
  }
  console.log(
    report.ok
      ? `.env.op resolved: ${report.checks.length} key(s), 0 problem(s)`
      : `.env.op unresolved: ${report.problems.length} problem(s)`,
  );
}

process.exit(report.ok ? 0 : 1);
