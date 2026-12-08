#!/usr/bin/env bun
/**
 * @file scripts/check_closing_keywords.ts
 * @description Refuse an accidental GitHub closing keyword (`fixes #12` inside a sentence) in a
 * commit message, a commit range, or a PR body. A deliberate close is a line holding only
 * `Closes #12`.
 *
 *   bun run check:closing-keywords --message-file .git/COMMIT_EDITMSG   # commit-msg hook
 *   bun run check:closing-keywords --range origin/main..HEAD
 *   PR_BODY="…" bun run check:closing-keywords --env PR_BODY
 */
import { readFileSync } from "node:fs";
import { ClosingKeywords } from "../lib/closing_keywords.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const argv = Bun.argv.slice(2);
function flag(name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

const sources: { label: string; text: string }[] = [];
const messageFile = flag("--message-file");
if (messageFile !== undefined) {
  sources.push({ label: messageFile, text: readFileSync(messageFile, "utf8") });
}
const envName = flag("--env");
if (envName !== undefined) {
  sources.push({ label: `$${envName}`, text: Bun.env[envName] ?? "" });
}
const range = flag("--range");
if (range !== undefined) {
  const log = spawnSyncBounded(["git", "log", "--format=%H%x00%B%x01", range], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (log.exitCode !== 0) {
    console.error(
      `check:closing-keywords: git log ${range} failed: ${log.stderr.toString().trim()}`,
    );
    process.exit(2);
  }
  for (const entry of log.stdout.toString().split("\x01")) {
    const [sha, body] = entry.trim().split("\0");
    if (sha && body !== undefined)
      sources.push({ label: sha.slice(0, 12), text: body });
  }
}
if (sources.length === 0) {
  console.error(
    "check:closing-keywords: pass --message-file <path>, --range <a..b> or --env <NAME>",
  );
  process.exit(2);
}

let hits = 0;
for (const source of sources) {
  for (const hit of ClosingKeywords.accidental(source.text)) {
    hits++;
    console.error(`  ${source.label}:${hit.line}: ${hit.text}`);
  }
}
if (hits > 0) {
  console.error(
    `\ncheck:closing-keywords: ${hits} closing keyword(s) paired with an issue reference outside a line of its own.\n` +
      "  GitHub closes the issue anyway (backticks and negation do not stop it). Reference the issue by\n" +
      "  number alone (`#12`, `Part of #12`), or put `Closes #12` on its own line to close it on purpose.",
  );
  process.exit(1);
}
console.log(`check:closing-keywords: ok — ${sources.length} message(s)`);
