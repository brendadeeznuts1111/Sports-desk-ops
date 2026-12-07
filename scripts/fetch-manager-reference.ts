#!/usr/bin/env bun
/**
 * Fetch Manager Tools reference data (read-only GETs, one subcommand per endpoint).
 *
 *   common          GET /api/v3/manager-tools/common/                              → manager-common.json
 *   i18n            GET /manager-tools/translations/v2/getI18nResources/index.php  → i18n-resources.json
 *   live-data       GET /live/data?countries=true&leagues=true&sports=true         → live-data.json
 *   report-periods  GET /manager-tools/reports/periods/index.php                   → report-periods.json
 *
 * Auth: GSID session cookie from Bun.env.GSLIVE_SESSION_ID (.env mount, gitignored; legacy GSID
 * also read). `live-data` is public and only sends the cookie when one is set.
 * Bun's `fetch` auto-decodes gzip/br/deflate; we send accept + cookie + referer + user-agent only.
 *
 * Fail-closed: 302 = GSID expired, non-ok = error, non-JSON content-type = login HTML trap
 * (avoids JSON.parse throwing "Unexpected token '<'"). Every request goes through
 * `assertManagerRequestAllowed` (directly for `live-data`, via `manager_fetch` /
 * `fetchReportPeriods` for the others), so only allow-listed read-only routes can leave the box.
 * Files are written atomically; an HTML login page can never be persisted as JSON.
 *
 * Usage:
 *   bun run scripts/fetch-manager-reference.ts <common|i18n|live-data|report-periods> [--out <path>]
 *   ./bin/dx fetch-common | fetch-i18n | fetch-live-data | fetch-report-periods
 */

import { z } from "zod";
import {
  fetchReportPeriods,
  GSLIVE_LIVE_DATA_URL,
  GSLIVE_REPORT_PERIODS_URL,
  parseLiveDataCatalog,
} from "../lib/gslive_manager_endpoints.ts";
import {
  assertBunFloor,
  getJsonWithRetry,
  MANAGER_REFERER,
  MANAGER_USER_AGENT,
  requireGsid,
  writeJsonFileIfChanged,
} from "../lib/manager_fetch.ts";
import { assertManagerRequestAllowed } from "../lib/manager_tools_allowlist.ts";

// ---------------------------------------------------------------------------
// common
// ---------------------------------------------------------------------------

const COMMON_URL =
  "https://plive.sportswidgets.pro/api/v3/manager-tools/common/";

async function runCommon(args: readonly string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      `Usage: bun run scripts/fetch-manager-reference.ts common [--help|-h]

Fetch Manager Tools common reference data.

  GET https://plive.sportswidgets.pro/api/v3/manager-tools/common/

Auth is cookie-based: the GSID session GUID (from Bun.env.GSLIVE_SESSION_ID / .env; legacy GSID also read).

Output:
  - manager-common.json  (atomic write, gitignored)
  - pretty-printed JSON to stdout

Exit codes:
  0  success
  1  missing GSLIVE_SESSION_ID, non-ok HTTP, non-JSON body, or redirect-to-login

Set GSLIVE_SESSION_ID in .env (gitignored) or export it before running (legacy GSID also read).`,
    );
    return;
  }

  assertBunFloor("fetch-common");

  const cookie = requireGsid("fetch-common");

  const response = await getJsonWithRetry(COMMON_URL, cookie, "fetch-common");

  const raw: unknown = await response.json();
  const parsed = z.unknown().safeParse(raw); // shape varies; zod boundary once
  if (!parsed.success) {
    throw new Error("fetch-common: response is not valid JSON");
  }

  const common = parsed.data as Record<string, unknown>;
  const topKeys = Object.keys(common);
  const entryCount = Array.isArray(common) ? common.length : topKeys.length;

  const outPath = "manager-common.json";
  const { pretty, wrote } = await writeJsonFileIfChanged(outPath, common);

  console.log(
    `fetch-common → ${outPath} (top-level entries: ${entryCount}, keys: ${topKeys.join(", ")})${wrote ? "" : " (unchanged)"}`,
  );
  console.log(pretty);
}

// ---------------------------------------------------------------------------
// i18n
// ---------------------------------------------------------------------------

const I18N_URL =
  "https://plive.sportswidgets.pro/manager-tools/translations/v2/getI18nResources/index.php";

interface FetchI18nOpts {
  readonly lng: string;
  readonly ns: string;
  readonly appId: string;
}

function buildI18nUrl(opts: FetchI18nOpts): string {
  const url = new URL(I18N_URL);
  url.searchParams.set("lng", opts.lng);
  url.searchParams.set("ns", opts.ns);
  url.searchParams.set("appId", opts.appId);
  return url.toString();
}

/** zod boundary schema — parse external JSON once. */
const i18nSchema = z.record(z.string(), z.unknown());

async function runI18n(args: readonly string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      `Usage: bun run scripts/fetch-manager-reference.ts i18n [--help|-h]

Fetch Manager Tools i18n translation resources.

  GET https://plive.sportswidgets.pro/manager-tools/translations/v2/getI18nResources/index.php?lng=en&ns=translation&appId=2

Auth is cookie-based: the GSID session GUID (from Bun.env.GSLIVE_SESSION_ID / .env; legacy GSID also read).

Output:
  - i18n-resources.json  (atomic write, gitignored)
  - pretty-printed JSON to stdout

Exit codes:
  0  success
  1  missing GSLIVE_SESSION_ID, non-ok HTTP, non-JSON body, or redirect-to-login

Set GSLIVE_SESSION_ID in .env (gitignored) or export it before running (legacy GSID also read).`,
    );
    return;
  }

  assertBunFloor("fetch-i18n");

  const cookie = requireGsid("fetch-i18n");

  const opts: FetchI18nOpts = {
    lng: "en",
    ns: "translation",
    appId: "2",
  };

  const response = await getJsonWithRetry(
    buildI18nUrl(opts),
    cookie,
    "fetch-i18n",
  );

  const raw: unknown = await response.json();
  const parsed = i18nSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `fetch-i18n: unexpected response shape — ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`,
    );
  }

  const resources = parsed.data;
  const namespace = resources[opts.ns];
  const keyCount = namespace ? Object.keys(namespace).length : 0;

  const outPath = "i18n-resources.json";
  const { pretty, wrote } = await writeJsonFileIfChanged(outPath, resources);

  console.log(
    `fetch-i18n → ${outPath} (namespace: ${opts.ns}, keys: ${keyCount}, total namespaces: ${Object.keys(resources).length})${wrote ? "" : " (unchanged)"}`,
  );
  console.log(pretty);
}

// ---------------------------------------------------------------------------
// live-data
// ---------------------------------------------------------------------------

export interface FetchLiveDataOptions {
  readonly outPath: string;
  readonly cookieHeader: string;
  readonly fetchImpl?: typeof fetch;
}

export async function fetchLiveData(options: FetchLiveDataOptions): Promise<{
  summary: NonNullable<ReturnType<typeof parseLiveDataCatalog>>;
  wrote: boolean;
  outPath: string;
}> {
  const headers: Record<string, string> = {
    accept: "application/json",
    referer: MANAGER_REFERER,
    "user-agent": MANAGER_USER_AGENT,
  };
  if (options.cookieHeader.trim() !== "") headers.cookie = options.cookieHeader;
  assertManagerRequestAllowed({ method: "GET", url: GSLIVE_LIVE_DATA_URL });
  const response = await (options.fetchImpl ?? fetch)(GSLIVE_LIVE_DATA_URL, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(
      `fetch-live-data: redirected to ${response.headers.get("location") ?? "(unknown)"} — session expired`,
    );
  }
  if (!response.ok) {
    throw new Error(`fetch-live-data: HTTP ${response.status}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("json")) {
    throw new Error(
      `fetch-live-data: not JSON (content-type: ${contentType || "<none>"}) — login HTML`,
    );
  }
  const raw: unknown = await response.json();
  const summary = parseLiveDataCatalog(raw);
  if (summary === null) {
    throw new Error(
      "fetch-live-data: catalog JSON lacks sports/leagues/countries maps",
    );
  }
  const { wrote } = await writeJsonFileIfChanged(options.outPath, raw);
  return { summary, wrote, outPath: options.outPath };
}

async function runLiveData(args: readonly string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: bun run scripts/fetch-manager-reference.ts live-data [--out <path>]

Fetch the public Manager Tools live-data catalog (sports, leagues, countries).

  GET https://plive.sportswidgets.pro/live/data?countries=true&leagues=true&sports=true

Auth: none required; GSLIVE_SESSION_ID/GSID is sent when present.
Output: live-data.json by default (atomic write, gitignored), summary on stdout.
Exit: 0 success · 1 HTTP/non-JSON/shape failure.
`);
    return;
  }
  assertBunFloor("fetch-live-data");
  let outPath = "live-data.json";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1] !== undefined) {
      outPath = args[++i] as string;
    }
  }
  const cookieHeader =
    (Bun.env.GSLIVE_SESSION_ID ?? "").trim() !== ""
      ? `GSID=${(Bun.env.GSLIVE_SESSION_ID as string).trim()}`
      : (Bun.env.GSID ?? "").trim() !== ""
        ? `GSID=${(Bun.env.GSID as string).trim()}`
        : "";
  const result = await fetchLiveData({ outPath, cookieHeader });
  console.log(
    `live-data → ${result.outPath} (sports: ${result.summary.sports}, leagues: ${result.summary.leagues}, countries: ${result.summary.countries})${result.wrote ? "" : " (unchanged)"}`,
  );
}

// ---------------------------------------------------------------------------
// report-periods
// ---------------------------------------------------------------------------

export interface FetchReportPeriodsOptions {
  readonly outPath: string;
  readonly cookieHeader: string;
  readonly fetchImpl?: typeof fetch;
}

export async function fetchAndWriteReportPeriods(
  options: FetchReportPeriodsOptions,
): Promise<{ periods: readonly string[]; wrote: boolean; outPath: string }> {
  const periods = await fetchReportPeriods({
    cookieHeader: options.cookieHeader,
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
  if (periods === null) {
    throw new Error(
      `fetch-report-periods: ${GSLIVE_REPORT_PERIODS_URL} did not return a JSON string array — session expired or shape drift`,
    );
  }
  const { wrote } = await writeJsonFileIfChanged(options.outPath, periods);
  return { periods, wrote, outPath: options.outPath };
}

async function runReportPeriods(args: readonly string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: bun run scripts/fetch-manager-reference.ts report-periods [--out <path>]

Fetch the Manager Tools report period vocabulary.

  GET https://plive.sportswidgets.pro/manager-tools/reports/periods/index.php

Auth: GSLIVE_SESSION_ID (legacy GSID) from Bun.env/.env.
Output: report-periods.json by default (atomic write, gitignored), count on stdout.
Exit: 0 success · 1 HTTP/non-JSON/shape failure.
`);
    return;
  }
  assertBunFloor("fetch-report-periods");
  let outPath = "report-periods.json";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1] !== undefined)
      outPath = args[++i] as string;
  }
  const modern = (Bun.env.GSLIVE_SESSION_ID ?? "").trim();
  const legacy = (Bun.env.GSID ?? "").trim();
  const gsid = modern !== "" ? modern : legacy;
  const result = await fetchAndWriteReportPeriods({
    outPath,
    cookieHeader: gsid === "" ? "" : `GSID=${gsid}`,
  });
  console.log(
    `report-periods → ${result.outPath} (${result.periods.length} labels)${result.wrote ? "" : " (unchanged)"}`,
  );
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

/** Subcommand → runner; `label` keeps the legacy `fetch-<name>:` error prefix per endpoint. */
const SUBCOMMANDS = {
  common: { label: "fetch-common", run: runCommon },
  i18n: { label: "fetch-i18n", run: runI18n },
  "live-data": { label: "fetch-live-data", run: runLiveData },
  "report-periods": { label: "fetch-report-periods", run: runReportPeriods },
} as const;

type FetchSubcommand = keyof typeof SUBCOMMANDS;

const USAGE = `Usage: bun run scripts/fetch-manager-reference.ts <${Object.keys(SUBCOMMANDS).join("|")}> [--help|-h] [--out <path>]

Read-only Manager Tools reference fetches (allow-listed GETs only):
  common          /api/v3/manager-tools/common/             → manager-common.json
  i18n            getI18nResources/index.php                → i18n-resources.json
  live-data       /live/data (public catalog)               → live-data.json
  report-periods  /manager-tools/reports/periods/index.php  → report-periods.json
`;

function isSubcommand(name: string | undefined): name is FetchSubcommand {
  return name !== undefined && Object.hasOwn(SUBCOMMANDS, name);
}

async function main(argv: readonly string[]): Promise<void> {
  const [name, ...rest] = argv;
  if (name === "--help" || name === "-h") {
    console.log(USAGE);
    return;
  }
  if (!isSubcommand(name)) {
    console.error(USAGE);
    process.exit(1);
  }
  const { label, run } = SUBCOMMANDS[name];
  try {
    await run(rest);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${label}: ${message}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
