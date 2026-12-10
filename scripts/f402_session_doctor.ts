#!/usr/bin/env bun
/**
 * @file scripts/f402_session_doctor.ts
 * @description One read-only report for the F402 session-refresh chain: the installed
 * LaunchAgent, the tree it actually runs, the session file, the journal, and whether renewal
 * could keep the current session alive.
 *
 * This is the command the 2026-11-28 incident needed: the agent kept failing every 5 minutes
 * while the journal said only `error:"exit-nonzero"`; nothing showed that the installed plist
 * pointed at a pre-renewal tree whose session had already expired.
 *
 * Read-only. `--probe-chrome` is the only option that launches anything (a headless Chrome probe
 * through `diagnoseChromeBackend()`), and it reports a sandbox denial instead of hiding it.
 *
 * Exit codes: 0 healthy, 1 attention, 2 broken, 64 usage error.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  parseLaunchdPlist,
  PlistXmlParseError,
  type PlistDict,
} from "../lib/launchd_plist.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

import {
  flagValue,
  hasFlag,
  parseCliArgs,
  printHelp,
  wantsHelp,
} from "../lib/cli_args.ts";
import {
  assessSessionDoctor,
  DEFAULT_JOURNAL_STALE_MINUTES,
  SESSION_REFRESH_LABEL,
  type DoctorJournalFacts,
  type DoctorSessionFacts,
  type DoctorTickFacts,
  type DoctorTreeFacts,
  type SessionDoctorFacts,
  type SessionDoctorReport,
} from "../lib/f402_session_doctor.ts";
import {
  readF402Session,
  resolveF402SessionPath,
  type F402Session,
} from "../lib/f402_session.ts";
import { canRenewSession } from "../lib/f402_session_renew.ts";
import { parseWatchTick } from "../lib/f402_session_watch.ts";
import {
  F402_KEYCHAIN_NAMES,
  readSecretCanonicalThenLegacy,
} from "../lib/secrets.ts";
import { diagnoseChromeBackend } from "../lib/webview_backend_diagnostics.ts";

const ROOT = resolve(import.meta.dir, "..");
const DEFAULT_PLIST = join(
  homedir(),
  "Library",
  "LaunchAgents",
  `${SESSION_REFRESH_LABEL}.plist`,
);

const VALUE_FLAGS: readonly string[] = [
  "--plist",
  "--journal",
  "--session",
  "--tree",
];
const SWITCH_FLAGS: readonly string[] = [
  "--json",
  "--probe-chrome",
  "--help",
  "-h",
];

const HELP = `F402 session-refresh doctor — one read-only view of the refresh chain

Usage:
  bun run session:refresh:doctor [options]

Checks: the installed LaunchAgent (and the WorkingDirectory it runs), that tree's refresher
(renewToken present? branch? dirty?), the session file's expiry and renewal eligibility, the last
journal ticks and failure streak, and optionally the Chrome backend.

Options:
  --json            Machine-readable report (verdict, issues, nextAction, facts).
  --probe-chrome    Also run diagnoseChromeBackend() (launches headless Chrome; reports a
                    sandbox denial as chrome-unavailable).
  --plist <path>    LaunchAgent plist (default: ~/Library/LaunchAgents/${SESSION_REFRESH_LABEL}.plist).
  --tree <dir>      Checkout the agent runs (default: the plist's WorkingDirectory).
  --journal <path>  Refresh journal (default: <tree>/scratch/f402-session-refresh.jsonl).
  --session <path>  Session file (default: F402_SESSION_FILE or the standard cache path).
  -h, --help        Show this help.

Exit codes: 0 healthy, 1 attention, 2 broken, 64 usage error.

Examples:
  bun run session:refresh:doctor
  bun run session:refresh:doctor --json
  bun run session:refresh:doctor --probe-chrome
  bun run session:refresh:doctor --tree ~/code/sportsdesk-session-refresh
`;

interface Options {
  readonly json: boolean;
  readonly probeChrome: boolean;
  readonly plistPath: string;
  readonly journalPath: string | null;
  readonly sessionPath: string;
  readonly treeOverride: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptions(argv: readonly string[]): Options | null {
  const args = parseCliArgs(argv, { valueFlags: VALUE_FLAGS });
  for (const name of args.values.keys()) {
    if (!VALUE_FLAGS.includes(name)) return null;
  }
  for (const name of args.switches) {
    if (!SWITCH_FLAGS.includes(name)) return null;
  }
  const journal = flagValue(args, "--journal", "").trim();
  const tree = flagValue(args, "--tree", "").trim();
  return {
    json: hasFlag(args, "--json"),
    probeChrome: hasFlag(args, "--probe-chrome"),
    plistPath: resolve(flagValue(args, "--plist", "").trim() || DEFAULT_PLIST),
    journalPath: journal === "" ? null : resolve(journal),
    sessionPath: resolve(
      flagValue(args, "--session", "").trim() || resolveF402SessionPath(),
    ),
    treeOverride: tree === "" ? null : resolve(tree),
  };
}

function readPlistFacts(path: string): SessionDoctorFacts["agent"] {
  if (!existsSync(path)) {
    return {
      plistPath: path,
      installed: false,
      workingDirectory: null,
      startIntervalSeconds: null,
      runAtLoad: null,
    };
  }
  let xml = "";
  try {
    xml = readFileSync(path, "utf8");
  } catch (err) {
    console.warn(
      "[f402_session_doctor] failed to read installed launchd plist:",
      err instanceof Error ? err.message : String(err),
    );
    return {
      plistPath: path,
      installed: true,
      workingDirectory: null,
      startIntervalSeconds: null,
      runAtLoad: null,
    };
  }
  let dict: PlistDict;
  try {
    dict = parseLaunchdPlist(xml);
  } catch (err) {
    if (!(err instanceof PlistXmlParseError)) throw err;
    // Installed but unreadable as a property list: say so, and report no facts rather than
    // guessing them from a torn or hand-edited file.
    console.error(`session:refresh:doctor: ${path}: ${err.message}`);
    return {
      plistPath: path,
      installed: true,
      workingDirectory: null,
      startIntervalSeconds: null,
      runAtLoad: null,
    };
  }
  const workingDirectory =
    typeof dict["WorkingDirectory"] === "string"
      ? dict["WorkingDirectory"]
      : null;
  const interval = dict["StartInterval"];
  return {
    plistPath: path,
    installed: true,
    workingDirectory,
    startIntervalSeconds:
      typeof interval === "number" &&
      Number.isSafeInteger(interval) &&
      interval >= 0
        ? interval
        : null,
    runAtLoad: dict["RunAtLoad"] === true,
  };
}

function gitOutput(tree: string, args: readonly string[]): string | null {
  const proc = spawnSyncBounded({
    cmd: ["git", "-C", tree, ...args],
    stdout: "pipe",
    stderr: "ignore",
  });
  if (proc.exitCode !== 0) return null;
  return new TextDecoder().decode(proc.stdout).trim();
}

function readTreeFacts(
  override: string | null,
  plist: SessionDoctorFacts["agent"],
): DoctorTreeFacts {
  const path = override ?? plist.workingDirectory;
  if (path === null) {
    return {
      path: null,
      refresherPresent: false,
      renewalPresent: false,
      branch: null,
      dirty: false,
    };
  }
  const refreshScript = join(path, "scripts", "f402_session_refresh.ts");
  const refresherPresent = existsSync(refreshScript);
  let renewalPresent = false;
  if (refresherPresent) {
    try {
      renewalPresent = readFileSync(refreshScript, "utf8").includes(
        "renewF402Session",
      );
    } catch {
      renewalPresent = false;
    }
  }
  const branch = gitOutput(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = gitOutput(path, ["status", "--porcelain"]);
  return {
    path,
    refresherPresent,
    renewalPresent,
    branch: branch === "" ? null : branch,
    dirty: status !== null && status !== "",
  };
}

function readSessionFacts(path: string, nowMs: number): DoctorSessionFacts {
  let expiresAtIso: string | null = null;
  let hasBearer = false;
  let present = false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isRecord(parsed)) {
      present = true;
      if (typeof parsed.expiresAtIso === "string") {
        expiresAtIso = parsed.expiresAtIso;
      }
      hasBearer =
        typeof parsed.authorizationHeader === "string" &&
        parsed.authorizationHeader.trim() !== "";
    }
  } catch {
    present = existsSync(path);
  }

  let live: F402Session | null = null;
  try {
    live = readF402Session({ path });
  } catch {
    live = null;
  }
  const msUntilExpiry =
    expiresAtIso === null ? null : Date.parse(expiresAtIso) - nowMs;
  const expired =
    !Number.isFinite(msUntilExpiry ?? Number.NaN) ||
    (msUntilExpiry !== null && msUntilExpiry <= 0);

  // Resolved by the caller (`agentIdResolvable`), which may read the keychain.
  return {
    path,
    present,
    expiresAtIso,
    hasBearer,
    expired,
    msUntilExpiry,
    renewalEligible: canRenewSession(live, nowMs),
    agentIdAvailable: false,
  };
}

function tickFacts(line: string): DoctorTickFacts | null {
  const tick = parseWatchTick(line);
  if (tick === null) return null;
  return {
    observedAtIso:
      tick.observedAtMs === null
        ? null
        : new Date(tick.observedAtMs).toISOString(),
    reason: tick.reason,
    ok: tick.ok,
    method: tick.method ?? null,
    mintFailure: tick.mintFailure ?? null,
    renewError: tick.renewError ?? null,
    error: tick.error,
  };
}

function readJournalFacts(path: string, nowMs: number): DoctorJournalFacts {
  if (!existsSync(path)) {
    return {
      path,
      present: false,
      ageMinutes: null,
      last: null,
      consecutiveFailures: 0,
    };
  }
  let ageMinutes: number | null = null;
  try {
    ageMinutes = Math.max(0, (nowMs - statSync(path).mtimeMs) / 60_000);
  } catch {
    ageMinutes = null;
  }
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = "";
  }
  const lines = text.split("\n").reverse();
  let last: DoctorTickFacts | null = null;
  let consecutiveFailures = 0;
  for (const line of lines) {
    const tick = tickFacts(line);
    if (tick === null) continue;
    last ??= tick;
    if (tick.ok === false) {
      consecutiveFailures += 1;
      continue;
    }
    break;
  }
  return {
    path,
    present: true,
    ageMinutes,
    last,
    consecutiveFailures,
  };
}

async function readChromeFacts(
  probe: boolean,
): Promise<SessionDoctorFacts["chrome"]> {
  if (!probe) return { probed: false, available: null, failure: null };
  try {
    const diagnosis = await diagnoseChromeBackend();
    return {
      probed: true,
      available: diagnosis.available === true,
      failure: diagnosis.available === true ? null : diagnosis.failure,
    };
  } catch {
    // ignore: Chrome backend diagnostic probe converts exceptions into structured failure report
    return { probed: true, available: false, failure: "probe-threw" };
  }
}

async function agentIdResolvable(): Promise<boolean> {
  if ((Bun.env.F402_AGENT_ID ?? "").trim() !== "") return true;
  try {
    const id =
      (
        await readSecretCanonicalThenLegacy(F402_KEYCHAIN_NAMES.agentId)
      )?.trim() ?? "";
    return id !== "";
  } catch {
    // ignore: locked or unavailable keychain reports agentId as absent
    return false;
  }
}

function renderHuman(report: SessionDoctorReport): string {
  const { facts } = report;
  const lines: string[] = [
    "F402 session-refresh doctor",
    `verdict: ${report.verdict}`,
  ];
  if (report.issues.length === 0) {
    lines.push("issues: none");
  } else {
    lines.push("issues:");
    for (const issue of report.issues) {
      lines.push(`  [${issue.severity}] ${issue.code}: ${issue.detail}`);
    }
  }
  lines.push(`next: ${report.nextAction}`);
  lines.push(
    `agent: installed=${facts.agent.installed} workingDirectory=${facts.agent.workingDirectory ?? "-"} interval=${facts.agent.startIntervalSeconds ?? "-"}s runAtLoad=${facts.agent.runAtLoad ?? "-"}`,
  );
  lines.push(
    `tree: ${facts.tree.path ?? "-"} branch=${facts.tree.branch ?? "-"} dirty=${facts.tree.dirty} refresher=${facts.tree.refresherPresent} renewal=${facts.tree.renewalPresent}`,
  );
  lines.push(
    `session: ${facts.session.path} present=${facts.session.present} expires=${facts.session.expiresAtIso ?? "-"} bearer=${facts.session.hasBearer} renewalEligible=${facts.session.renewalEligible}`,
  );
  const last = facts.journal.last;
  lines.push(
    `journal: ${facts.journal.path} age=${facts.journal.ageMinutes === null ? "-" : facts.journal.ageMinutes.toFixed(1)}min threshold=${DEFAULT_JOURNAL_STALE_MINUTES}min consecutiveFailures=${facts.journal.consecutiveFailures}` +
      (last === null
        ? " last=-"
        : ` last=(reason=${last.reason ?? "?"} ok=${last.ok ?? "?"} method=${last.method ?? "-"} mintFailure=${last.mintFailure ?? "-"})`),
  );
  lines.push(
    `chrome: probed=${facts.chrome.probed} available=${facts.chrome.available ?? "-"} failure=${facts.chrome.failure ?? "-"}`,
  );
  return lines.join("\n");
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(parseCliArgs(argv, { valueFlags: VALUE_FLAGS }))) {
    printHelp(HELP);
    return 0;
  }
  const options = parseOptions(argv);
  if (options === null) {
    printHelp(HELP);
    return 64;
  }

  const nowMs = Date.now();
  const agent = readPlistFacts(options.plistPath);
  const tree = readTreeFacts(options.treeOverride, agent);
  const journalPath =
    options.journalPath ??
    (tree.path === null
      ? resolve(ROOT, "scratch", "f402-session-refresh.jsonl")
      : join(tree.path, "scratch", "f402-session-refresh.jsonl"));
  const sessionFactsBase = readSessionFacts(options.sessionPath, nowMs);
  const agentIdAvailable = await agentIdResolvable();
  const session: DoctorSessionFacts = {
    ...sessionFactsBase,
    agentIdAvailable,
  };
  const facts: SessionDoctorFacts = {
    agent,
    tree,
    session,
    journal: readJournalFacts(journalPath, nowMs),
    chrome: await readChromeFacts(options.probeChrome),
  };
  const report = assessSessionDoctor(facts);

  console.log(
    options.json ? JSON.stringify(report, null, 2) : renderHuman(report),
  );
  return report.verdict === "healthy"
    ? 0
    : report.verdict === "attention"
      ? 1
      : 2;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
