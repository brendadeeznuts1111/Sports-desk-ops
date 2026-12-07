#!/usr/bin/env bun
/**
 * @file scripts/agent_env_doctor.ts
 * @description One command that reports the environment gaps an agent hits *before* it wastes
 * tool calls on them. The 2026-11-04 audit of 24 session traces found the recurring friction was
 * not the code: missing worktree dependencies, the gitignored `enriched_customers_full.json`,
 * no browser/CDP, a sandbox that cannot write `~/.dsh`, and deploy credentials living outside the
 * documented paths. Each check prints the exact next command instead of leaving the agent to
 * discover it through a failed gate.
 *
 *   bun run agent:doctor            human report; exit 1 only on FAIL
 *   bun run agent:doctor --json     machine-readable checks
 *
 * This is a diagnostic: it never writes, installs, or changes policy.
 */

import fs from "node:fs";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import os from "node:os";
import path from "node:path";

import {
  resolveBunServePort,
  resolveSportsdeskDaemonPort,
} from "../lib/bun_serve_port.ts";

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  readonly id: string;
  readonly status: CheckStatus;
  readonly title: string;
  readonly detail?: string;
  readonly fix?: string;
}

const ROOT = path.resolve(import.meta.dirname, "..");

function exists(target: string): boolean {
  try {
    fs.accessSync(target);
    return true;
  } catch {
    // ignore: fs.accessSync existence probe returns boolean
    return false;
  }
}

/**
 * State of a `node_modules/.bin` entry. `dangling` is the workspace case: the bin is a symlink
 * into `node_modules/<workspace>`, so the link exists while its target does not, which a plain
 * `exists()` reports as "missing" and sends the reader looking for the wrong fix.
 */
export function binLinkState(target: string): "ok" | "missing" | "dangling" {
  try {
    fs.lstatSync(target);
  } catch {
    // ignore: lstatSync throws ENOENT when symlink target is missing
    return "missing";
  }
  try {
    fs.accessSync(target);
    return "ok";
  } catch {
    // ignore: accessSync throws when symlink target is dangling
    return "dangling";
  }
}

function readJson(target: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(target, "utf8"));
  } catch {
    // ignore: diagnostic JSON reader returns null for missing or invalid files
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function spawnText(command: readonly string[], cwd: string): string | null {
  try {
    const result = spawnSyncBounded([...command], {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
    });
    return result.exitCode === 0 ? result.stdout.toString().trim() : null;
  } catch {
    // ignore: optional probe command may not be installed on PATH
    return null;
  }
}

/** One dependency whose `preinstall`/`install`/`postinstall` Bun refused to run. */
export interface BlockedInstallScript {
  readonly packageName: string;
  readonly phase: string;
}

/** Package name from a `bun pm untrusted` module path (`…/node_modules/@scope/name`). */
function packageNameFromModulePath(target: string): string | null {
  const clean = target.trim();
  if (clean === "") return null;
  const marker = clean.lastIndexOf("node_modules/");
  const tail =
    marker === -1 ? clean : clean.slice(marker + "node_modules/".length);
  const parts = tail.split("/");
  const scope = parts[0];
  if (scope !== undefined && scope.startsWith("@")) {
    const name = parts[1];
    return name === undefined || name === "" ? null : `${scope}/${name}`;
  }
  return scope === undefined || scope === "" ? null : scope;
}

/**
 * Parse `bun pm untrusted`. Bun exits 0 whether or not scripts were blocked, so the
 * text is the only signal: a clean run prints "Found 0 untrusted dependencies", while
 * a blocked package prints a module path and its `» [phase]:` command lines.
 */
export function parseBlockedInstallScripts(
  stdout: string,
): BlockedInstallScript[] {
  if (/Found 0 untrusted dependencies/.test(stdout)) return [];
  const blocked: BlockedInstallScript[] = [];
  const lines = stdout.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const phase = /»\s*\[([a-z]+)\]/.exec(lines[index] ?? "");
    if (phase === null) continue;
    const header = lines[index - 1] ?? "";
    const packageName = packageNameFromModulePath(
      header.split(/\s+@/)[0] ?? "",
    );
    if (packageName !== null) {
      blocked.push({ packageName, phase: phase[1] ?? "install" });
    }
  }
  return blocked;
}

/** One installed dependency whose node_modules copy does not match the bun.lock resolution. */
export interface DependencyDrift {
  readonly packageName: string;
  readonly installed: string;
  readonly locked: string;
}

/**
 * Registry versions from a Bun text lockfile. bun.lock v2 is a bespoke text format (not JSON -
 * JSON.parse rejects it), so this reads the packages map in the shape the file uses:
 * "name": ["name@version", "", {}, "sha512-..."]. Workspace and git resolutions do not start with
 * a digit and are skipped: they have no installable registry version to compare.
 */
export function lockedRegistryVersions(lockText: string): Map<string, string> {
  const locked = new Map<string, string>();
  const start = lockText.indexOf(
    String.fromCharCode(34) + "packages" + String.fromCharCode(34) + ": {",
  );
  if (start === -1) return locked;
  const entry =
    /^\s*"((?:@[^"/]+\/)?[^"/]+)": \["(?:[^"\\]|\\.)*?@([0-9][^"+]*?)"/gm;
  for (const match of lockText.slice(start).matchAll(entry)) {
    const name = match[1];
    const version = match[2];
    if (name !== undefined && version !== undefined && !locked.has(name)) {
      locked.set(name, version);
    }
  }
  return locked;
}

function readPackageVersion(dir: string): string | null {
  const manifest = record(readJson(path.join(dir, "package.json")));
  const version = manifest?.version;
  return typeof version === "string" ? version : null;
}

/**
 * Top-level node_modules entries whose installed version differs from bun.lock.
 *
 * Catches the failure `bun install --frozen-lockfile` reported as "no changes" on 2026-11-17:
 * the lock pinned @types/node@26.6.6 while node_modules/@types/node still linked 22.15.3, so
 * `bun check` typechecked against stale Node globals and every typecheck gate went red. Only
 * top-level entries are compared; nested store links are the package manager's business.
 */
export function findDependencyDrift(root: string): DependencyDrift[] {
  const nodeModules = path.join(root, "node_modules");
  if (!exists(nodeModules)) return [];
  let lockText: string;
  try {
    lockText = fs.readFileSync(path.join(root, "bun.lock"), "utf8");
  } catch {
    // ignore: missing bun.lock produces an empty dependency list
    return [];
  }
  const locked = lockedRegistryVersions(lockText);
  const drifts: DependencyDrift[] = [];

  const check = (pkgDir: string, packageName: string): void => {
    const wanted = locked.get(packageName);
    if (wanted === undefined || !/^\d+\.\d+\.\d+/.test(wanted)) return;
    const installed = readPackageVersion(pkgDir);
    if (installed === null || installed === wanted) return;
    drifts.push({ packageName, installed, locked: wanted });
  };

  for (const entry of fs.readdirSync(nodeModules)) {
    if (entry.startsWith(".")) continue;
    if (entry.startsWith("@")) {
      const scopedDir = path.join(nodeModules, entry);
      let scoped: string[];
      try {
        scoped = fs.readdirSync(scopedDir);
      } catch {
        // ignore: skip unreadable scoped node_modules directory during scan
        continue;
      }
      for (const name of scoped) {
        check(path.join(scopedDir, name), entry + "/" + name);
      }
    } else {
      check(path.join(nodeModules, entry), entry);
    }
  }
  return drifts.sort((a, b) => a.packageName.localeCompare(b.packageName));
}

/** The main checkout when root is a linked worktree; null for a normal checkout. */
export function mainCheckoutRoot(root: string): string | null {
  const common = spawnText(["git", "rev-parse", "--git-common-dir"], root);
  if (common === null || common === "") return null;
  const absolute = path.resolve(root, common);
  if (path.basename(absolute) !== ".git") return null;
  const parent = path.dirname(absolute);
  return parent === root ? null : parent;
}

/**
 * `Bun.WebView` is the capture path this repo uses (`./bin/dx shot`,
 * scripts/capture/webview.ts), and it needs no external browser. The previous
 * Playwright-cache probe predates that and told operators to install Chromium for
 * a job WebView already does — a stale pointer, not a real gap.
 */
const webViewAvailable = (): boolean =>
  typeof (Bun as unknown as { WebView?: unknown }).WebView === "function";

async function probe(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(1_200),
    });
    return response.ok;
  } catch {
    // ignore: daemon health probe treats unreachable endpoint as false
    return false;
  }
}

function hashOf(target: string): string | null {
  try {
    return new Bun.CryptoHasher("sha256")
      .update(fs.readFileSync(target))
      .digest("hex");
  } catch {
    // ignore: missing file returns null SHA-256 in diagnostic probe
    return null;
  }
}

/** Collect every check. Exported so tests can drive it without a terminal. */
export async function runDoctor(root = ROOT): Promise<Check[]> {
  const checks: Check[] = [];
  const main = mainCheckoutRoot(root);

  checks.push({
    id: "runtime",
    status: "ok",
    title: `Bun ${Bun.version} on ${process.platform}/${process.arch}`,
    detail: `cwd ${root}${main === null ? "" : ` · linked worktree of ${main}`}`,
  });

  const nodeModules = path.join(root, "node_modules");
  const mainModules = main === null ? null : path.join(main, "node_modules");
  if (exists(nodeModules)) {
    const bunTypes =
      exists(path.join(nodeModules, "bun-types")) ||
      exists(path.join(nodeModules, "@types", "bun"));
    checks.push({
      id: "deps",
      status: bunTypes ? "ok" : "warn",
      title: "node_modules present",
      ...(bunTypes
        ? {}
        : {
            detail:
              "bun-types/@types/bun is missing; the `dx bun` surface test fails",
            fix: "bun install --frozen-lockfile",
          }),
    });
  } else if (mainModules !== null && exists(mainModules)) {
    checks.push({
      id: "deps",
      status: "fail",
      title: "node_modules missing in this worktree",
      detail:
        "tests that import dependencies and the `dx bun` surface test will fail here",
      fix: `ln -s ${mainModules} ${nodeModules}   # or: bun install --frozen-lockfile`,
    });
  } else {
    checks.push({
      id: "deps",
      status: "fail",
      title: "node_modules missing",
      fix: "bun install --frozen-lockfile",
    });
  }

  if (exists(nodeModules)) {
    const drift = findDependencyDrift(root);
    checks.push({
      id: "deps-drift",
      status: drift.length === 0 ? "ok" : "warn",
      title:
        drift.length === 0
          ? "installed packages match bun.lock"
          : drift.length + " installed package(s) drift from bun.lock",
      ...(drift.length === 0
        ? {}
        : {
            detail:
              drift
                .slice(0, 5)
                .map(
                  (entry) =>
                    entry.packageName +
                    ": installed " +
                    entry.installed +
                    ", lock " +
                    entry.locked,
                )
                .join(" | ") +
              (drift.length > 5 ? " | +" + (drift.length - 5) + " more" : ""),
            fix: "bun install --frozen-lockfile   # if it reports no changes, delete the stale node_modules entry and reinstall",
          }),
    });
  }

  const untrustedStdout = exists(nodeModules)
    ? spawnText([process.execPath, "pm", "untrusted"], root)
    : null;
  if (untrustedStdout !== null) {
    const blocked = parseBlockedInstallScripts(untrustedStdout);
    checks.push({
      id: "install-scripts",
      status: blocked.length === 0 ? "ok" : "warn",
      title:
        blocked.length === 0
          ? "no dependency lifecycle scripts blocked"
          : `${blocked.length} dependency lifecycle script(s) blocked`,
      ...(blocked.length === 0
        ? {}
        : {
            detail: `${blocked
              .slice(0, 5)
              .map((entry) => `${entry.packageName} [${entry.phase}]`)
              .join(" · ")}${
              blocked.length > 5 ? ` · +${blocked.length - 5} more` : ""
            }`,
            fix: `bun pm trust ${blocked
              .slice(0, 3)
              .map((entry) => entry.packageName)
              .join(" ")}   # or: bun install --ignore-scripts`,
          }),
    });
  }

  const requiredBins = ["dx", "sportsdesk", "wrangler", "nsh-desk"];
  const binDir = path.join(nodeModules, ".bin");
  const binStates = requiredBins.map(
    (name) => [name, binLinkState(path.join(binDir, name))] as const,
  );
  const missingBins = binStates
    .filter(([, state]) => state !== "ok")
    .map(([name]) => name);
  const danglingBins = binStates
    .filter(([, state]) => state === "dangling")
    .map(([name]) => name);
  checks.push({
    id: "cli-bins",
    status: missingBins.length === 0 ? "ok" : "warn",
    title:
      missingBins.length === 0
        ? "workspace bun x CLI bins linked in node_modules/.bin"
        : `node_modules/.bin missing ${missingBins.join(", ")}`,
    ...(missingBins.length === 0
      ? {}
      : {
          detail:
            danglingBins.length === 0
              ? "bun x <cli> expects packages/sportsdesk-ops linked"
              : `${danglingBins.join(", ")} exist as links whose target is gone — the workspace package is not linked, so the install is stale or incomplete`,
          fix: "./bin/dx exec bun-deps install   # or: bun install --frozen-lockfile",
        }),
  });

  const book = path.join(root, "enriched_customers_full.json");
  const mainBook =
    main === null ? null : path.join(main, "enriched_customers_full.json");
  if (exists(book)) {
    checks.push({ id: "book", status: "ok", title: "customer book present" });
  } else if (mainBook !== null && exists(mainBook)) {
    checks.push({
      id: "book",
      status: "warn",
      title: "gitignored customer book missing here",
      detail:
        "tests/sportsdesk_cli_rankings.test.ts and tests/customer_profile_audit.test.ts error without it",
      fix: `ln -s ${mainBook} ${book}`,
    });
  } else {
    checks.push({
      id: "book",
      status: "warn",
      title: "gitignored customer book missing",
      detail:
        "two rankings/profile tests error; every other gate runs without it",
      fix: "bun run scripts/audit_customer_book.ts  # or symlink a built enriched_customers_full.json",
    });
  }

  const feedPath = path.join(root, "docs", "graph-live-feed.json");
  const feed = record(readJson(feedPath));
  if (feed === null) {
    checks.push({
      id: "feed",
      status: "fail",
      title: "docs/graph-live-feed.json missing or unreadable",
      fix: "bun run scripts/graph_feed_poller_daemon.ts --once",
    });
  } else {
    const provenance = record(feed.provenance);
    const polymarket =
      provenance === null ? null : record(provenance.polymarket);
    checks.push({
      id: "feed",
      status: "ok",
      title: `graph feed ${String(feed.dataMode ?? "unknown")} · ${String(feed.lastUpdatedCdt ?? "no timestamp")}`,
      detail: [
        `source ${String(polymarket?.source ?? "unknown")}`,
        `wallets ok ${String(polymarket?.walletsOk ?? "?")} / invalid ${String(polymarket?.walletsInvalid ?? "?")}`,
        `legs ${String(feed.totalOpenLegsCount ?? "?")}`,
      ].join(" · "),
      fix: "bun run scripts/graph_feed_poller_daemon.ts --once --live --no-backtest-artifact",
    });
  }

  const docsHash = hashOf(path.join(root, "docs", "graph.html"));
  const distHash = hashOf(path.join(root, "dist", "graph.html"));
  checks.push({
    id: "dist",
    status: distHash === null ? "warn" : distHash === docsHash ? "ok" : "warn",
    title:
      distHash === null
        ? "dist/ is not staged"
        : distHash === docsHash
          ? "dist/ graph.html matches docs/"
          : "dist/ graph.html is stale",
    fix: "bun run docs:stage",
  });

  checks.push({
    id: "graphviz",
    status: Bun.which("dot") === null ? "warn" : "ok",
    title:
      Bun.which("dot") === null
        ? "graphviz `dot` not found"
        : "graphviz `dot` present",
    fix: "brew install graphviz  # the dot-render test needs it",
  });

  const webView = webViewAvailable();
  const cdpUp = await probe("http://127.0.0.1:9222/json/version");
  checks.push({
    id: "browser",
    status: webView ? "ok" : "warn",
    title: webView
      ? `Bun.WebView available (${Bun.version})`
      : "Bun.WebView is missing from this runtime",
    detail: webView
      ? cdpUp
        ? "a CDP endpoint is also reachable on :9222"
        : "capture needs no external browser"
      : "stock Chrome cannot initialize its own sandbox here",
    fix: webView
      ? "./bin/dx shot <url> --out scratch/shots/x.png   # WebKit via Bun.WebView"
      : "reinstall the pinned Bun (/ .bun-version) — Bun.WebView is built in",
  });

  const sportsdeskPort = resolveSportsdeskDaemonPort(Bun.env, 4020);
  const webviewPort = resolveBunServePort(Bun.env);
  const sportsdeskUp = await probe(`http://127.0.0.1:${sportsdeskPort}/health`);
  const webviewUp =
    webviewPort !== 0 &&
    (await probe(`http://127.0.0.1:${webviewPort}/health`));
  const daemonUp = sportsdeskUp || webviewUp;
  const activeDaemonPort = sportsdeskUp ? sportsdeskPort : webviewPort;

  checks.push({
    id: "daemon",
    status: daemonUp ? "ok" : "warn",
    title: daemonUp
      ? `sportsdesk daemon up on :${activeDaemonPort} (API /health reachable)`
      : `sportsdesk daemon not running on :${sportsdeskPort} (run: bun run serve)`,
    fix: `PORT=${sportsdeskPort} bun run serve`,
  });

  const dashboardUp =
    (await probe("http://127.0.0.1:4022/health")) ||
    (await probe("http://127.0.0.1:4022/"));
  checks.push({
    id: "dashboard",
    status: dashboardUp ? "ok" : "warn",
    title: dashboardUp
      ? "dashboard dev server up on :4022 (SPA, PTY terminal & live stream)"
      : "dashboard dev server not running on :4022",
    fix: "bun run dev",
  });

  const dshDir = path.join(os.homedir(), ".dsh");
  let dshWritable = false;
  try {
    fs.accessSync(dshDir, fs.constants.W_OK);
    dshWritable = true;
  } catch {
    dshWritable = false;
  }
  checks.push({
    id: "dsh-writes",
    status: dshWritable ? "ok" : "warn",
    title: dshWritable
      ? "~/.dsh is writable (pre-push logs and proof cache work)"
      : "~/.dsh is not writable from this sandbox",
    detail: dshWritable
      ? ""
      : "the pre-push gate still runs, but its log/proof-cache writes are denied; nothing is lost",
  });

  const tokenFiles = [
    path.join(root, "cloudflare.env"),
    path.join(
      Bun.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"),
      "cloudflare",
      "pages.env",
    ),
  ];
  const tokenFile = tokenFiles.find(exists);
  const envToken =
    Bun.env.CLOUDFLARE_API_TOKEN !== undefined &&
    Bun.env.CLOUDFLARE_API_TOKEN !== "";
  checks.push({
    id: "deploy",
    status: envToken || tokenFile !== undefined ? "ok" : "warn",
    title:
      envToken || tokenFile !== undefined
        ? "Pages deploy token available"
        : "no Pages token in env or documented paths",
    detail: envToken
      ? "CLOUDFLARE_API_TOKEN set in this shell"
      : (tokenFile ??
        "missing ./cloudflare.env and $XDG_CONFIG_HOME/cloudflare/pages.env"),
    fix: "source a Pages-scoped CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID (never .env; it carries R2/F402 secrets)",
  });

  return checks;
}

/** exit 1 only when something actually blocks a gate; warnings stay green. */
export function exitCode(checks: readonly Check[]): number {
  return checks.some((check) => check.status === "fail") ? 1 : 0;
}

/** Deterministic text report (no colors, no timestamps) for tests and terminals. */
export function renderReport(checks: readonly Check[], root = ROOT): string {
  const count = (status: CheckStatus): number =>
    checks.filter((check) => check.status === status).length;
  const lines = [
    `agent:doctor · ${root}`,
    `${checks.length} checks · ${count("ok")} ok · ${count("warn")} warn · ${count("fail")} fail`,
    "",
  ];
  const label: Record<CheckStatus, string> = {
    ok: "OK  ",
    warn: "WARN",
    fail: "FAIL",
  };
  for (const check of checks) {
    lines.push(`${label[check.status]} ${check.title}`);
    if (check.detail !== undefined && check.detail !== "") {
      lines.push(`     ${check.detail}`);
    }
    if (check.fix !== undefined && check.fix !== "" && check.status !== "ok") {
      lines.push(`     fix: ${check.fix}`);
    }
  }
  lines.push(
    "",
    count("fail") > 0
      ? "RESULT: FAIL — fix the FAIL lines before running gates"
      : "RESULT: PASS (warnings are optional)",
  );
  return lines.join("\n");
}

async function main(): Promise<number> {
  const json = process.argv.includes("--json");
  const checks = await runDoctor(ROOT);
  if (json) {
    console.log(JSON.stringify({ root: ROOT, checks }, null, 2));
  } else {
    console.log(renderReport(checks, ROOT));
  }
  return exitCode(checks);
}

if (import.meta.main) {
  process.exit(await main());
}
