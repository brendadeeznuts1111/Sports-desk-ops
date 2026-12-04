#!/usr/bin/env bun
/**
 * @file write_runtime_env.ts
 * @description Materialize a 0600 runtime env file from the resolver's environment.
 *
 * The op-backed LaunchAgent cannot run `op` under launchd on machines where the CLI is blocked
 * there, so the installer resolves `.env.op` once (interactively) and writes a private file the
 * LaunchAgent passes to Bun with `--env-file`. This helper is the only writer: it accepts the
 * values from its own process environment, never argv, and prints names + byte counts only.
 *
 *   op run --env-file=.env.op -- bun run scripts/write_runtime_env.ts --out <path>
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

const REQUIRED = ["F402_AGENT_ID", "F402_PASSWORD"] as const;
const ALLOW = "F402_ALLOW_ENV_CREDENTIALS";
/** Only the refresher's own keys, so unrelated .env.op secrets are not copied to disk. */
const OPTIONAL = ["F402_BASE_URL"] as const;

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    out: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: true,
});

if (values.help || !values.out) {
  console.error("usage: bun scripts/write_runtime_env.ts --out <path>");
  process.exit(values.help ? 0 : 2);
}

const env = Bun.env as Record<string, string | undefined>;
const problems: string[] = [];
if ((env[ALLOW] ?? "") !== "1") problems.push(`${ALLOW} must be 1`);
const lines: string[] = [`${ALLOW}=1`];
for (const name of [...REQUIRED, ...OPTIONAL]) {
  const value = env[name];
  if (value === undefined || value === "") {
    if ((REQUIRED as readonly string[]).includes(name))
      problems.push(`${name} is empty`);
    continue;
  }
  if (value.includes("\n") || value.includes("\r")) {
    problems.push(`${name} contains a newline`);
    continue;
  }
  lines.push(`${name}=${value}`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`error: ${problem}`);
  process.exit(1);
}

const out = values.out;
mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
writeFileSync(out, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
chmodSync(out, 0o600);
console.log(`wrote ${out} (${lines.length} key(s), 0600)`);
