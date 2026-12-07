#!/usr/bin/env bun
/**
 * @file bin/bun_surface.ts
 * @description What this Bun build can actually do, and where its declarations disagree.
 *
 *   ./bin/dx bun
 *   ./bin/dx bun --url https://portal.example/api --json
 *   ./bin/dx bun --strict
 *
 * Read-only and offline: presence checks, a version comparison and a proxy
 * decision. Nothing here opens a socket or reads a credential.
 */

import * as bunJsc from "bun:jsc";
import * as bunSqlite from "bun:sqlite";
import * as nodeCrypto from "node:crypto";

import {
  flagValue,
  hasFlag,
  parseCliArgs,
  printHelp,
  wantsHelp,
} from "../lib/cli_args.ts";
import {
  describeProxy,
  proxyForUrl,
  readProxyEnv,
  redactProxyUrl,
} from "../scripts/capture/proxy.ts";
import type { TypesReport } from "./bun_types.ts";

const HELP = `
dx bun — runtime surface, declaration drift and proxy routing

Options:
  --url <url>        Also report which proxy this URL would use (http/https only)
  --baseline <path>  Diff namespace surface against a probe baseline
                     (default: tests/bun_baseline.json when it exists)
  --no-baseline      Skip the baseline diff
  --types            Slow compiler inventory of every declared member (~1 s).
                     The default report does not load it. Drift is read from
                     the installed bun.d.ts.
  --json             One JSON object on stdout
  --strict           Exit 1 when @types/bun does not match Bun.version
  -h, --help         This text

The baseline diff reads the 'ns.own' probe from 'bun run probe:bun' output —
typeof and own property names per namespace — and compares it to this runtime.
A removed member or a changed typeof exits 1; a new member is reported as a note.
Run 'bun run probe:bun' for the full behaviour diff.

Checks are presence-only (typeof), grouped by the subsystem that needs them.
Exit codes: 0 surface intact, 1 a required API is missing or --strict failed, 2 usage.

Examples:
  ./bin/dx bun
  ./bin/dx bun --json | jq .missing
  ./bin/dx bun --url https://portal.example/cloud/api/Manager/getWebLog
`.trim();

type Group = "core" | "capture" | "storage" | "compat";

interface Check {
  readonly group: Group;
  readonly name: string;
  readonly read: () => unknown;
}

const CHECKS: readonly Check[] = [
  // Core: every CLI path assumes these.
  { group: "core", name: "fetch", read: () => Bun.fetch },
  { group: "core", name: "serve", read: () => Bun.serve },
  { group: "core", name: "file", read: () => Bun.file },
  { group: "core", name: "write", read: () => Bun.write },
  { group: "core", name: "spawn", read: () => Bun.spawn },
  // `Bun.$` is the shell-tag used by dev scripts; the repo-wide rule is
  // **argv-only for credential paths** (see lib/f402_credentials_policy.ts and the
  // "Bun.$" section in docs/bun-upstream-reference.md). The pin exists so a runtime
  // downgrade cannot drop the primitive out from under the tests/scripts that use it.
  { group: "core", name: "$", read: () => Bun.$ },
  { group: "core", name: "$.escape", read: () => Bun.$.escape },
  { group: "core", name: "$.braces", read: () => Bun.$.braces },
  { group: "core", name: "sleep", read: () => Bun.sleep },
  { group: "core", name: "which", read: () => Bun.which },
  { group: "core", name: "inspect.table", read: () => Bun.inspect.table },
  { group: "core", name: "semver.satisfies", read: () => Bun.semver.satisfies },
  { group: "core", name: "HTMLRewriter", read: () => HTMLRewriter },
  { group: "core", name: "JSON5", read: () => Bun.JSON5.parse },
  { group: "core", name: "JSONL.parse", read: () => Bun.JSONL.parse },
  { group: "core", name: "JSONL.parseChunk", read: () => Bun.JSONL.parseChunk },
  {
    group: "capture",
    name: "readableStreamToArrayBuffer",
    read: () => Bun.readableStreamToArrayBuffer,
  },
  { group: "core", name: "CSRF", read: () => Bun.CSRF.generate },
  { group: "core", name: "password", read: () => Bun.password.hash },
  {
    group: "core",
    name: "isStandaloneExecutable",
    read: () => Bun.isStandaloneExecutable,
  },
  { group: "core", name: "sliceAnsi", read: () => Bun.sliceAnsi },
  { group: "core", name: "stripANSI", read: () => Bun.stripANSI },
  { group: "core", name: "Transpiler", read: () => Bun.Transpiler },
  { group: "core", name: "TOML", read: () => Bun.TOML.parse },
  { group: "core", name: "XML", read: () => Bun.XML.parse },
  { group: "core", name: "YAML", read: () => Bun.YAML.parse },
  { group: "core", name: "markdown", read: () => Bun.markdown.html },
  {
    group: "core",
    name: "bun:jsc.estimateShallowMemoryUsageOf",
    read: () => bunJsc.estimateShallowMemoryUsageOf,
  },
  {
    group: "core",
    name: "bun:jsc.heapStats",
    read: () => bunJsc.heapStats,
  },

  // Capture: the F402 / screenshot / catalog path.
  { group: "capture", name: "WebView", read: () => Bun.WebView },
  // Enumerable keys miss this one: class statics are non-enumerable, so a
  // capability check built on Object.keys(Bun.WebView) reports nothing.
  {
    group: "capture",
    name: "WebView.closeAll",
    read: () => Bun.WebView.closeAll,
  },
  { group: "capture", name: "Image", read: () => Bun.Image },
  { group: "capture", name: "FetchSession", read: () => Bun.FetchSession },
  { group: "capture", name: "CookieMap", read: () => Bun.CookieMap },
  { group: "capture", name: "connect", read: () => Bun.connect },
  { group: "capture", name: "listen", read: () => Bun.listen },
  { group: "capture", name: "udpSocket", read: () => Bun.udpSocket },
  { group: "capture", name: "dns.lookup", read: () => Bun.dns.lookup },
  { group: "capture", name: "dns.resolve", read: () => Bun.dns.resolve },
  { group: "capture", name: "secrets.get", read: () => Bun.secrets.get },
  { group: "capture", name: "Terminal", read: () => Bun.Terminal },
  { group: "capture", name: "Archive", read: () => Bun.Archive },

  // Storage: settlement and evidence paths.
  { group: "storage", name: "SQL", read: () => Bun.SQL },
  { group: "storage", name: "sql", read: () => Bun.sql },
  {
    group: "storage",
    name: "bun:sqlite.Database",
    read: () => bunSqlite.Database,
  },
  {
    group: "storage",
    name: "bun:sqlite.constants",
    read: () => bunSqlite.constants,
  },
  { group: "storage", name: "S3Client", read: () => Bun.S3Client },
  { group: "storage", name: "s3", read: () => Bun.s3 },
  { group: "storage", name: "RedisClient", read: () => Bun.RedisClient },
  { group: "storage", name: "cron", read: () => Bun.cron },

  // Compatibility: Web/Node surfaces this repo can adopt, pinned so a runtime downgrade
  // cannot remove them silently before adoption. They are presence-only like the rest; no
  // source path calls them yet, so a missing one is a review item, not a broken capture.
  {
    group: "compat",
    // node:crypto declares argon2Sync from Node 20.12; the cast keeps this check about the
    // binary, not about the @types/node copy installed today.
    name: "node:crypto.argon2Sync",
    read: () =>
      (nodeCrypto as unknown as Record<string, unknown>)["argon2Sync"],
  },
  {
    group: "compat",
    // Bun extension on the WHATWG client socket (pause/resume backpressure); lib.dom has no
    // declaration for it, so read it off the prototype rather than a typed value.
    name: "WebSocket.pause",
    read: () =>
      (WebSocket.prototype as unknown as Record<string, unknown>)["pause"],
  },
  {
    group: "compat",
    // Up to 3.5x faster than `new Uint8Array(size)` because the bytes are not zeroed; see
    // bun.com/reference/bun#bun.allocUnsafe and the "When to use `Bun.allocUnsafe`"
    // section in docs/bun-upstream-reference.md. Pinned so a downgrade cannot silently drop
    // the primitive our production call sites assume (f402_bet_ticker_jsonl.ts,
    // live_positions_cron.ts, gslive_tally_rollup.ts SoA columns).
    name: "allocUnsafe",
    read: () => Bun.allocUnsafe,
  },
];

interface Drift {
  readonly id: string;
  readonly note: string;
}

const DEFAULT_BASELINE = "tests/bun_baseline.json";

type BaselineSeverity = "removed" | "type" | "added";

interface BaselineDiff {
  readonly severity: BaselineSeverity;
  /** Member name, or `Member.prop` for a property change. */
  readonly member: string;
  readonly note: string;
}

interface BaselineReport {
  readonly path: string;
  readonly members: number;
  /** Namespace split derived from the baseline rows, not a second list. */
  readonly namespaces: { value: string[]; typeOnly: string[] };
  readonly diffs: BaselineDiff[];
}

interface BaselineRow {
  readonly k: string;
  readonly t: string;
  readonly own: string[] | null;
}

/** Throws on any row that is not `{ k: string, t: string, own: string[] | null }`. */
function parseBaselineRows(value: unknown): BaselineRow[] {
  if (!Array.isArray(value)) throw new Error("ns.own is not an array");
  return value.map((row: unknown) => {
    if (typeof row !== "object" || row === null) throw new Error("bad row");
    const { k, t, own } = row as Record<string, unknown>;
    const ownOk =
      own === null ||
      (Array.isArray(own) && own.every((p) => typeof p === "string"));
    if (typeof k !== "string" || typeof t !== "string" || !ownOk) {
      throw new Error("bad row");
    }
    return { k, t, own: own as string[] | null };
  });
}

/**
 * Diff the `ns.own` probe against the live runtime.
 *
 * Deliberately a subset of `bun run probe:bun`: one file read, no child
 * processes, so it can run in <50 ms before a capture. The full probe is still
 * the authority on eval/crash behaviour.
 */
async function baselineReport(
  path: string,
  required: boolean,
): Promise<BaselineReport | null> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    if (required) {
      console.error(`error: baseline not found: ${path}`);
      process.exit(2);
    }
    return null;
  }

  let raw: unknown;
  try {
    raw = await file.json();
  } catch {
    console.error(`error: baseline is not JSON: ${path}`);
    process.exit(2);
  }
  const probe =
    typeof raw === "object" && raw !== null
      ? (raw as Record<string, unknown>)["ns.own"]
      : undefined;
  const stdout =
    typeof probe === "object" && probe !== null
      ? (probe as Record<string, unknown>)["stdout"]
      : undefined;
  if (typeof stdout !== "string") {
    if (required) {
      console.error(
        `error: ${path} has no ns.own probe (not a probe:bun baseline)`,
      );
      process.exit(2);
    }
    return null;
  }

  let rows: BaselineRow[];
  try {
    rows = parseBaselineRows(JSON.parse(stdout));
  } catch {
    console.error(`error: ${path} has an unreadable ns.own probe`);
    process.exit(2);
  }

  const bun = Bun as unknown as Record<string, unknown>;
  const diffs: BaselineDiff[] = [];
  for (const row of rows) {
    const live = bun[row.k];
    const liveType = typeof live;
    if (live === undefined && row.t !== "undefined") {
      diffs.push({
        severity: "removed",
        member: row.k,
        note: `Bun.${row.k} was ${row.t} at baseline and is undefined now.`,
      });
      continue;
    }
    if (live !== undefined && liveType !== row.t) {
      diffs.push({
        severity: "type",
        member: row.k,
        note: `Bun.${row.k} was ${row.t} at baseline and is ${liveType} now.`,
      });
      continue;
    }
    if (row.own === null || live === undefined) continue;

    const liveOwn = new Set(Object.getOwnPropertyNames(live as object));
    for (const prop of row.own) {
      if (!liveOwn.has(prop)) {
        diffs.push({
          severity: "removed",
          member: `${row.k}.${prop}`,
          note: `Bun.${row.k}.${prop} existed at baseline and is gone.`,
        });
      }
    }
    for (const prop of liveOwn) {
      if (!row.own.includes(prop)) {
        diffs.push({
          severity: "added",
          member: `${row.k}.${prop}`,
          note: `Bun.${row.k}.${prop} is new since the baseline.`,
        });
      }
    }
  }
  return {
    path,
    members: rows.length,
    namespaces: {
      value: rows.filter((r) => r.t !== "undefined").map((r) => r.k),
      typeOnly: rows.filter((r) => r.t === "undefined").map((r) => r.k),
    },
    diffs,
  };
}

function hasFunction(value: unknown, name: string): boolean {
  if (typeof value !== "object" || value === null) return false;
  return typeof Reflect.get(value, name) === "function";
}

/** Runtime function names with no matching `function` in the installed dns namespace. */
export function undeclaredDnsFunctions(
  runtimeNames: readonly string[],
  declared: readonly string[],
): readonly string[] {
  const known = new Set(declared);
  return runtimeNames.filter((name) => !known.has(name)).sort();
}

function runtimeDnsFunctions(value: unknown): readonly string[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.getOwnPropertyNames(value).filter((name) =>
    hasFunction(value, name),
  );
}

/** Function names declared inside `namespace dns` in an installed `bun.d.ts`. */
export function declaredDnsFunctions(source: string): readonly string[] | null {
  const start = source.indexOf("namespace dns {");
  if (start < 0) return null;
  const marker = source.indexOf("interface DNSLookup", start);
  const body = source.slice(start, marker < 0 ? start + 12_000 : marker);
  const names: string[] = [];
  for (const match of body.matchAll(/\bfunction\s+([A-Za-z_]\w*)\s*\(/g)) {
    const name = match[1];
    if (name !== undefined) names.push(name);
  }
  return names;
}

async function installedBunDeclaration(
  typesVersion: string | null,
): Promise<string | null> {
  const candidates = [
    typesVersion === null
      ? null
      : `node_modules/.bun/bun-types@${typesVersion}/node_modules/bun-types/bun.d.ts`,
    "node_modules/bun-types/bun.d.ts",
    "node_modules/@types/bun/node_modules/bun-types/bun.d.ts",
  ];
  for (const relative of candidates) {
    if (relative === null) continue;
    const file = Bun.file(relative);
    if (await file.exists()) return file.text();
  }
  return null;
}

/**
 * Known declaration/runtime disagreements, measured rather than assumed.
 * `dns-resolve` is read from the installed `bun.d.ts`. It is not a hardcoded
 * version claim, and it does not load the TypeScript compiler.
 */
async function collectDrift(typesVersion: string | null): Promise<Drift[]> {
  const drift: Drift[] = [];
  const bun = Bun as unknown as Record<string, unknown>;

  if (
    bun["WebSocket"] === undefined &&
    typeof globalThis.WebSocket === "function"
  ) {
    drift.push({
      id: "websocket-global",
      note: "WebSocket is a global, not Bun.WebSocket; bun.com/reference lists it under Bun.",
    });
  }
  if (typesVersion !== null && typesVersion !== Bun.version) {
    drift.push({
      id: "types-version",
      note: `@types/bun ${typesVersion} does not match Bun ${Bun.version}.`,
    });
  }
  const source = await installedBunDeclaration(typesVersion);
  const declared = source === null ? null : declaredDnsFunctions(source);
  if (declared === null) {
    drift.push({
      id: "dns-resolve",
      note: "Installed bun.d.ts could not be read, so the dns namespace was not diffed.",
    });
  } else {
    const missing = undeclaredDnsFunctions(
      runtimeDnsFunctions(bun["dns"]),
      declared,
    );
    if (missing.length > 0) {
      drift.push({
        id: "dns-resolve",
        note: `Bun.dns runtime functions missing from the installed bun-types dns namespace: ${missing.join(", ")}.`,
      });
    }
  }
  return drift;
}

interface SurfaceReport {
  readonly runtime: {
    version: string;
    revision: string;
    typesVersion: string | null;
    typesMatch: boolean | null;
  };
  readonly checks: { name: string; group: Group; ok: boolean }[];
  /** Derived from the baseline; null when there is no baseline. */
  readonly namespaces: { value: string[]; typeOnly: string[] } | null;
  readonly baseline: BaselineReport | null;
  /** Present only with --types. */
  readonly types: TypesReport | null;
  readonly missing: string[];
  readonly drift: Drift[];
  readonly proxy: ReturnType<typeof proxyReport> | null;
  readonly pipeline: readonly {
    readonly id: string;
    readonly bun: string;
    readonly ok: boolean;
  }[];
}

async function typesVersion(): Promise<string | null> {
  const file = Bun.file("node_modules/@types/bun/package.json");
  if (!(await file.exists())) return null;
  try {
    const pkg = (await file.json()) as { version?: string };
    return pkg.version ?? null;
  } catch {
    // ignore: optional package.json may be absent or unreadable
    return null;
  }
}

function proxyReport(url: string | null) {
  const env = describeProxy(readProxyEnv());
  if (url === null) {
    return { url: null, mode: null, proxy: null, reason: null, env };
  }
  const decision = proxyForUrl(url);
  return {
    url,
    mode: decision.mode,
    proxy: decision.proxy === null ? null : redactProxyUrl(decision.proxy),
    reason: decision.reason,
    env,
  };
}

const VALUE_FLAGS = ["--url", "--baseline"];
const SWITCHES = new Set([
  "--json",
  "--strict",
  "--types",
  "--no-baseline",
  "-h",
  "--help",
]);
const parsed = parseCliArgs(process.argv.slice(2), { valueFlags: VALUE_FLAGS });
if (wantsHelp(parsed)) {
  printHelp(HELP);
  process.exit(0);
}
const usageErrors = [
  ...[...parsed.switches]
    .filter((flag) => !SWITCHES.has(flag))
    .map((flag) =>
      VALUE_FLAGS.includes(flag)
        ? `${flag} needs a value`
        : `unknown flag ${flag}`,
    ),
  ...[...parsed.values.keys()]
    .filter((flag) => !VALUE_FLAGS.includes(flag))
    .map((flag) => `unknown flag ${flag}`),
  ...parsed.positionals.map((arg) => `unexpected argument ${arg}`),
];
if (usageErrors.length > 0) {
  console.error(`error: ${usageErrors.join("; ")} (see --help)`);
  process.exit(2);
}

const rawUrl = flagValue(parsed, "--url", "");
let url: string | null = null;
if (rawUrl.length > 0) {
  let candidate: URL;
  try {
    candidate = new URL(rawUrl);
  } catch {
    console.error(`error: --url is not a valid URL: ${rawUrl}`);
    process.exit(2);
  }
  if (candidate.protocol !== "http:" && candidate.protocol !== "https:") {
    console.error(`error: --url must be http(s), got ${candidate.protocol}`);
    process.exit(2);
  }
  url = candidate.href;
}

const types = await typesVersion();
const explicitBaseline = hasFlag(parsed, "--baseline");
const baselinePath = hasFlag(parsed, "--no-baseline")
  ? null
  : flagValue(parsed, "--baseline", DEFAULT_BASELINE);
const baseline =
  baselinePath === null
    ? null
    : await baselineReport(baselinePath, explicitBaseline);
const namespaces = baseline?.namespaces ?? null;
const typesReport = hasFlag(parsed, "--types")
  ? await (
      await import("./bun_types.ts")
    ).declarationDrift(namespaces?.value ?? [])
  : null;
const results = CHECKS.map((check) => {
  let ok = false;
  try {
    ok = check.read() !== undefined && check.read() !== null;
  } catch {
    ok = false;
  }
  return { name: check.name, group: check.group, ok };
});

const report: SurfaceReport = {
  runtime: {
    version: Bun.version,
    revision: Bun.revision.slice(0, 10),
    typesVersion: types,
    typesMatch: types === null ? null : types === Bun.version,
  },
  checks: results,
  namespaces,
  baseline,
  types: typesReport,
  missing: results.filter((r) => !r.ok).map((r) => r.name),
  drift: await collectDrift(types),
  proxy: proxyReport(url),
  pipeline: [
    {
      id: "xml-ingest",
      bun: "Bun.XML.parse",
      ok:
        results.find((r) => r.name === "xmlParse")?.ok ??
        typeof Bun.XML?.parse === "function",
    },
    {
      id: "r2-chunk-hasher",
      bun: "Bun.CryptoHasher",
      ok: typeof Bun.CryptoHasher === "function",
    },
    {
      id: "cli-bins-shim",
      bun: "Bun.which",
      ok: typeof Bun.which === "function",
    },
  ],
};

if (hasFlag(parsed, "--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const counts = (group: Group) => {
    const rows = results.filter((r) => r.group === group);
    const ok = rows.filter((r) => r.ok).length;
    return `${ok}/${rows.length}`;
  };
  console.log(
    `Bun ${report.runtime.version} (${report.runtime.revision}) · @types/bun ${types ?? "not installed"}`,
  );
  console.log(
    `  surface   core ${counts("core")}   capture ${counts("capture")}   storage ${counts("storage")}   compat ${counts("compat")}`,
  );
  if (namespaces !== null) {
    console.log(
      `  namespace ${namespaces.value.length} value · ${namespaces.typeOnly.length} type-only (${namespaces.typeOnly.join(", ")})`,
    );
  }
  if (baseline !== null) {
    console.log(
      `  baseline  ${baseline.members} members · ${baseline.diffs.length} diff(s) (${baseline.path})`,
    );
    for (const diff of baseline.diffs) {
      console.log(`  ${diff.severity.padEnd(9)} ${diff.note}`);
    }
  }
  if (typesReport !== null) {
    if (typesReport.error !== null) {
      console.log(`  types     unavailable: ${typesReport.error}`);
    } else {
      console.log(
        `  types     declared ${typesReport.declared} · runtime ${typesReport.runtime} · ${typesReport.absent.length} absent · ${typesReport.undeclared.length} undeclared`,
      );
      if (typesReport.absent.length > 0) {
        console.log(`  absent    ${typesReport.absent.join(", ")}`);
      }
      if (typesReport.undeclared.length > 0) {
        console.log(`  undecl    ${typesReport.undeclared.join(", ")}`);
      }
      for (const gap of typesReport.namespaces) {
        if (gap.absent.length === 0 && gap.undeclared.length === 0) continue;
        const parts: string[] = [];
        if (gap.undeclared.length > 0)
          parts.push(`${gap.undeclared.length} undeclared`);
        if (gap.absent.length > 0) parts.push(`${gap.absent.length} absent`);
        console.log(`  gap       ${gap.name}: ${parts.join(" · ")}`);
      }
    }
  }
  if (report.missing.length > 0) {
    console.log(`  missing   ${report.missing.join(", ")}`);
  }
  for (const note of report.drift) console.log(`  drift     ${note.note}`);
  if (url !== null && report.proxy !== null) {
    const p = report.proxy;
    console.log(
      `  proxy     ${p.mode === "proxy" ? p.proxy : "direct"} (${p.reason}) for ${p.url}`,
    );
    const env = p.env;
    console.log(
      `  env       ${env.present ? `${env.http ?? "-"} / ${env.https ?? "-"}` : "no HTTP(S)_PROXY"} · NO_PROXY ${env.noProxyCount} entr${env.noProxyCount === 1 ? "y" : "ies"}`,
    );
  }
}

const strict = hasFlag(parsed, "--strict");
const baselineFailures =
  baseline?.diffs.filter((d) => d.severity !== "added") ?? [];
if (report.missing.length > 0 || baselineFailures.length > 0) process.exit(1);
if (strict && report.runtime.typesMatch === false) process.exit(1);
