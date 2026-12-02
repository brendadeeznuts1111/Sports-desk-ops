/**
 * Issue #304: the watchlist roster and partner id are configuration, not source literals;
 * the roster is cached with a timestamp and refreshed only when stale; `getBetReport` payloads
 * are unfiltered unless the caller narrows them. Synthetic ids only.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  // ast-grep-ignore: node-fs-read-write-file -- sync scan of source files and temp fixtures.
  readFileSync,
  rmSync,
  // ast-grep-ignore: node-fs-read-write-file -- sync temp fixtures for the source loader.
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  addDaysYmd,
  computeDeskDayStartEpochSeconds,
  computeDeskDayToTimeSeconds,
  resolveDeskDateYmd,
} from "../lib/gslive_manager_deeplink_sidecar.ts";
import * as watchlistModule from "../lib/gslive_manager_watchlist.ts";
import {
  WATCHLIST_PATH_ENV,
  WatchlistSourceError,
  buildGsLiveGetBetReportPayload,
  configureWatchlistSource,
  getUnifiedWatchlistRegistry,
  getWatchlistSnapshot,
  invalidateWatchlistCache,
  lookupWatchlistEntity,
  parseWatchlistSource,
} from "../lib/gslive_manager_watchlist.ts";
import { managerReportUrl } from "../lib/gslive_manager_endpoints.ts";
import {
  MANAGER_PARTNER_ID_ENV,
  ManagerPartnerIdMissingError,
  resolveManagerPartnerId,
} from "../lib/manager_tools_config.ts";
import { SYNTHETIC_WATCHLIST_PATH } from "./helpers/synthetic_watchlist.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const WATCHLIST_FILE = join(REPO_ROOT, "lib", "gslive_manager_watchlist.ts");

function syntheticRow(index: number): Record<string, unknown> {
  return {
    rank: index,
    customerLogin: `SYNTH_CUST_${index}`,
    agentId: "SYNTH_AGENT_A",
    proxyWallet: null,
    category: "INTERNAL_F402_SHARP",
  };
}

const roots: string[] = [];
function tempFile(name: string, body: string): string {
  const root = mkdtempSync(join(tmpdir(), "sdo-watchlist-304-"));
  roots.push(root);
  const path = join(root, name);
  writeFileSync(path, body);
  return path;
}

/** Run `fn` with the env var removed, restoring it afterwards. */
function withoutEnv<T>(name: string, fn: () => T): T {
  const saved = process.env[name];
  delete process.env[name];
  try {
    return fn();
  } finally {
    if (saved !== undefined) process.env[name] = saved;
  }
}

afterEach(() => {
  configureWatchlistSource(null);
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* anti-hardcoding scan                                                       */
/* -------------------------------------------------------------------------- */

const HEX_WALLET = /0x[a-fA-F0-9]{40}/;
/** A property key (not `r.customerLogin` in a ternary) assigned a string literal. */
const IDENTITY_FIELD_LITERAL =
  /(?<![.\w])["']?(customerLogin|agentId|masterAgentId|proxyWallet)["']?[ \t]*:[ \t]*["'`]/;
const LOGIN_SHAPED = /["'`]([A-Z][A-Z0-9]*_?[A-Z0-9]*[0-9][A-Z0-9_]*)["'`]/g;
const PARTNER_CONSTANT = /PARTNER_ID\s*=\s*["']?[0-9]+/;
const RANKED_ROW = /\brank\s*:\s*[0-9]+/g;
/** Closed category vocabulary is not an identity, even where it carries a digit. */
const VOCABULARY = new Set(["SIX_GATE_BET1_DISCOVERY"]);
const MIN_LOGIN_TABLE = 5;

/** Returns every reason `source` looks like a hardcoded identity list (empty = clean). */
function scanForHardcodedIdentities(source: string): string[] {
  const findings: string[] = [];
  if (HEX_WALLET.test(source)) findings.push("hex wallet literal");
  if (IDENTITY_FIELD_LITERAL.test(source))
    findings.push("identity field with a string literal");
  if (PARTNER_CONSTANT.test(source))
    findings.push("hardcoded partner id constant");
  const logins = [...source.matchAll(LOGIN_SHAPED)]
    .map((match) => match[1] ?? "")
    .filter((token) => !VOCABULARY.has(token));
  if (logins.length >= MIN_LOGIN_TABLE) {
    findings.push(`login-shaped literal table (${logins.length} tokens)`);
  }
  if ([...source.matchAll(RANKED_ROW)].length >= 3)
    findings.push("ranked row literals");
  return findings;
}

/** The watchlist module plus every lib/ file that re-exports from it. */
function watchlistSurfaceFiles(): string[] {
  const libDir = join(REPO_ROOT, "lib");
  const reexporters = readdirSync(libDir)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => join(libDir, name))
    .filter((path) => path !== WATCHLIST_FILE)
    .filter((path) => {
      const text = readFileSync(path, "utf8");
      return /export\s+(\*|\{[^}]*\})\s+from\s+["']\.\/gslive_manager_watchlist(\.ts)?["']/.test(
        text,
      );
    });
  return [WATCHLIST_FILE, ...reexporters];
}

describe("anti-hardcoding scan", () => {
  test("the watchlist module and its re-exports carry no identity list, wallet or partner literal", async () => {
    for (const path of watchlistSurfaceFiles()) {
      const findings = scanForHardcodedIdentities(await Bun.file(path).text());
      expect({ path, findings }).toEqual({ path, findings: [] });
    }
  });

  test("the scan is not vacuous: it flags each reintroduced shape", () => {
    const wallet = `const w = "0x${"ab".repeat(20)}";`;
    expect(scanForHardcodedIdentities(wallet)).toContain("hex wallet literal");
    expect(scanForHardcodedIdentities(`{ customerLogin: "SYNTH9" }`)).toContain(
      "identity field with a string literal",
    );
    expect(
      scanForHardcodedIdentities(`export const GSLIVE_PARTNER_ID = "9001";`),
    ).toContain("hardcoded partner id constant");
    const table = `["AB1", "CD2", "EF3", "GH4", "IJ5"]`;
    expect(
      scanForHardcodedIdentities(table).some((f) =>
        f.startsWith("login-shaped"),
      ),
    ).toBe(true);
    expect(
      scanForHardcodedIdentities(`{rank: 1}, {rank: 2}, {rank: 3}`),
    ).toContain("ranked row literals");
  });

  test("the module no longer exports a partner id constant", () => {
    expect("GSLIVE_PARTNER_ID" in watchlistModule).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* source loading + cache                                                     */
/* -------------------------------------------------------------------------- */

describe("watchlist source", () => {
  test("loads the configured JSON file: shape and a positive count, never a fixed count", () => {
    configureWatchlistSource({ path: SYNTHETIC_WATCHLIST_PATH });
    const registry = getUnifiedWatchlistRegistry();
    expect(registry.length).toBeGreaterThan(0);
    for (const entry of registry) {
      expect(entry.customerLogin.startsWith("SYNTH_")).toBe(true);
      expect(entry.gsLivePlayerId).toBe(`player_${entry.customerLogin}`);
      expect(entry.paddedCustomerId11.length).toBeGreaterThanOrEqual(11);
      expect(typeof entry.agentId).toBe("string");
    }
    const first = registry[0];
    if (first === undefined) throw new Error("synthetic fixture is empty");
    expect(lookupWatchlistEntity(first.gsLivePlayerId)?.customerLogin).toBe(
      first.customerLogin,
    );
  });

  test(`reads ${WATCHLIST_PATH_ENV} when nothing is configured`, () => {
    const saved = process.env[WATCHLIST_PATH_ENV];
    process.env[WATCHLIST_PATH_ENV] = SYNTHETIC_WATCHLIST_PATH;
    try {
      configureWatchlistSource(null);
      expect(getWatchlistSnapshot().source).toBe(SYNTHETIC_WATCHLIST_PATH);
    } finally {
      if (saved === undefined) delete process.env[WATCHLIST_PATH_ENV];
      else process.env[WATCHLIST_PATH_ENV] = saved;
    }
  });

  test("caches with a timestamp and reloads only when stale or invalidated", () => {
    let nowMs = Date.parse("2026-12-02T09:00:00.000Z");
    let loads = 0;
    configureWatchlistSource({
      loader: () => {
        loads += 1;
        return { entries: [syntheticRow(1), syntheticRow(2)] };
      },
      label: "synthetic-loader",
      ttlMs: 60_000,
      now: () => nowMs,
    });

    const first = getWatchlistSnapshot();
    expect(loads).toBe(1);
    expect(first.fetchedAt).toBe("2026-12-02T09:00:00.000Z");
    expect(first.cachedAtMs).toBe(nowMs);
    expect(first.source).toBe("synthetic-loader");

    nowMs += 59_999;
    expect(getWatchlistSnapshot()).toBe(first);
    getUnifiedWatchlistRegistry();
    expect(loads).toBe(1);

    nowMs += 1;
    const refreshed = getWatchlistSnapshot();
    expect(loads).toBe(2);
    expect(refreshed.cachedAtMs).toBe(nowMs);
    expect(refreshed).not.toBe(first);

    invalidateWatchlistCache();
    getWatchlistSnapshot();
    expect(loads).toBe(3);
  });

  test("operational fields are optional and default to neutral values", () => {
    const [entry] = parseWatchlistSource([syntheticRow(1)], "inline");
    expect(entry?.openVolumeUsd).toBe(0);
    expect(entry?.openLegsCount).toBe(0);
    expect(entry?.hasPendingWagers).toBe(false);
    expect(entry?.primaryRotations).toEqual([]);
    expect(entry?.masterAgentId).toBe("");
    expect(entry?.polymarketProfileUrl).toBeNull();
  });
});

describe("WatchlistSourceError (never a silent empty roster)", () => {
  function reasonOf(fn: () => unknown): string {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(WatchlistSourceError);
      return (error as WatchlistSourceError).reason;
    }
    throw new Error("expected WatchlistSourceError");
  }

  test("no configured source and no env var", () => {
    withoutEnv(WATCHLIST_PATH_ENV, () => {
      configureWatchlistSource(null);
      expect(reasonOf(() => getUnifiedWatchlistRegistry())).toBe(
        "not_configured",
      );
      // A second call still throws: nothing was cached as an empty success.
      expect(reasonOf(() => getUnifiedWatchlistRegistry())).toBe(
        "not_configured",
      );
    });
  });

  test("missing file, invalid JSON, invalid shape, failing loader", () => {
    configureWatchlistSource({
      path: join(tmpdir(), "sdo-304-does-not-exist.json"),
    });
    expect(reasonOf(() => getUnifiedWatchlistRegistry())).toBe("unreadable");

    configureWatchlistSource({ path: tempFile("bad.json", "{ not json") });
    expect(reasonOf(() => getUnifiedWatchlistRegistry())).toBe("invalid_json");

    configureWatchlistSource({ path: tempFile("empty.json", "[]") });
    expect(reasonOf(() => getUnifiedWatchlistRegistry())).toBe("invalid_shape");

    const badWallet = { ...syntheticRow(1), proxyWallet: "0xnot-a-wallet" };
    configureWatchlistSource({ loader: () => [badWallet] });
    expect(reasonOf(() => getUnifiedWatchlistRegistry())).toBe("invalid_shape");

    configureWatchlistSource({
      loader: () => [
        syntheticRow(1),
        { ...syntheticRow(2), customerLogin: "synth_cust_1" },
      ],
    });
    expect(reasonOf(() => getUnifiedWatchlistRegistry())).toBe("invalid_shape");

    configureWatchlistSource({
      loader: () => {
        throw new Error("lookup offline");
      },
    });
    expect(reasonOf(() => getUnifiedWatchlistRegistry())).toBe("loader_failed");
  });

  test("configureWatchlistSource needs a path or a loader", () => {
    expect(() => configureWatchlistSource({})).toThrow(WatchlistSourceError);
  });
});

/* -------------------------------------------------------------------------- */
/* getBetReport payload defaults                                              */
/* -------------------------------------------------------------------------- */

describe("buildGsLiveGetBetReportPayload defaults", () => {
  test("unfiltered by default: sId empty and period null, like fetch-bet-tally", () => {
    const payload = buildGsLiveGetBetReportPayload({
      customerLogin: "player_synth_cust_1",
    });
    expect(payload.action).toBe("getBetReport");
    expect(payload.sId).toBe("");
    expect(payload.period).toBeNull();
    expect(payload.partnerUserId).toBe("SYNTH_CUST_1");
    expect(payload.agent).toBe("");
  });

  test("explicit filters pass through unchanged", () => {
    const payload = buildGsLiveGetBetReportPayload({
      customerLogin: "SYNTH_CUST_1",
      agentId: " synth_agent_a ",
      sId: "7",
      period: "synthetic-period",
    });
    expect(payload.sId).toBe("7");
    expect(payload.period).toBe("synthetic-period");
    expect(payload.agent).toBe("SYNTH_AGENT_A");
  });

  test("an agent-scoped payload needs no customer login", () => {
    const payload = buildGsLiveGetBetReportPayload({
      agentId: "SYNTH_AGENT_B",
    });
    expect(payload.partnerUserId).toBe("");
    expect(payload.agent).toBe("SYNTH_AGENT_B");
  });

  test("dateFilterBy defaults to calcTime, accepts logTime, and refuses betTime", () => {
    expect(
      buildGsLiveGetBetReportPayload({ agentId: "SYNTH_AGENT_B" }).dateFilterBy,
    ).toBe("calcTime");
    expect(
      buildGsLiveGetBetReportPayload({
        agentId: "SYNTH_AGENT_B",
        dateFilterBy: "logTime",
      }).dateFilterBy,
    ).toBe("logTime");
    expect(() =>
      buildGsLiveGetBetReportPayload({
        agentId: "SYNTH_AGENT_B",
        // @ts-expect-error betTime is a hash-route value, never a body value
        dateFilterBy: "betTime",
      }),
    ).toThrow(/unknown dateFilterBy "betTime"/);
  });
});

/* -------------------------------------------------------------------------- */
/* getBetReport payload: supplied vs default window                           */
/* -------------------------------------------------------------------------- */

/** The window the builder computed before the per-desk-day memo: fresh math on every call. */
function freshDeskWindow() {
  const dateYmd = resolveDeskDateYmd();
  return {
    from: computeDeskDayStartEpochSeconds(dateYmd),
    to: computeDeskDayStartEpochSeconds(addDaysYmd(dateYmd, 1)) - 1,
    toTime: computeDeskDayToTimeSeconds(dateYmd),
  };
}

describe("buildGsLiveGetBetReportPayload window options", () => {
  afterEach(() => {
    setSystemTime();
  });

  // Normal CST/CDT days, both DST transition days, and instants either side of desk midnight.
  const INSTANTS = [
    "2026-01-15T12:00:00Z",
    "2026-07-15T03:30:00Z", // desk date is still the 14th (CDT)
    "2026-03-08T07:00:00Z", // spring-forward day (23h)
    "2026-03-08T20:00:00Z",
    "2026-11-01T05:30:00Z", // fall-back day (25h)
    "2026-11-01T18:00:00Z",
    "2026-12-02T05:59:59Z",
    "2026-12-02T06:00:00Z", // desk midnight under CST
    "2026-12-02T06:00:01Z",
  ] as const;

  const SUPPLIED = { fromEpochSec: 1_790_000_000, toEpochSec: 1_790_086_399 };

  test("every combination of supplied and omitted bounds matches a fresh computation", () => {
    for (const iso of INSTANTS) {
      setSystemTime(new Date(iso));
      const fresh = freshDeskWindow();
      const both = buildGsLiveGetBetReportPayload({ ...SUPPLIED });
      expect([both.from, both.to, both.toTime]).toEqual([
        SUPPLIED.fromEpochSec,
        SUPPLIED.toEpochSec,
        fresh.toTime,
      ]);
      const fromOnly = buildGsLiveGetBetReportPayload({
        fromEpochSec: SUPPLIED.fromEpochSec,
      });
      expect([fromOnly.from, fromOnly.to, fromOnly.toTime]).toEqual([
        SUPPLIED.fromEpochSec,
        fresh.to,
        fresh.toTime,
      ]);
      const toOnly = buildGsLiveGetBetReportPayload({
        toEpochSec: SUPPLIED.toEpochSec,
      });
      expect([toOnly.from, toOnly.to, toOnly.toTime]).toEqual([
        fresh.from,
        SUPPLIED.toEpochSec,
        fresh.toTime,
      ]);
      const neither = buildGsLiveGetBetReportPayload({});
      expect([neither.from, neither.to, neither.toTime]).toEqual([
        fresh.from,
        fresh.to,
        fresh.toTime,
      ]);
    }
  });

  test("a payload with supplied bounds is identical on repeat calls and to the omitted-bounds shape", () => {
    setSystemTime(new Date("2026-12-02T18:00:00Z"));
    const first = buildGsLiveGetBetReportPayload({
      agentId: "synth_agent_a",
      ...SUPPLIED,
    });
    const second = buildGsLiveGetBetReportPayload({
      agentId: "synth_agent_a",
      ...SUPPLIED,
    });
    expect(second).toEqual(first);
    const defaults = buildGsLiveGetBetReportPayload({
      agentId: "synth_agent_a",
    });
    const { from, to, ...restDefaults } = defaults;
    const { from: sFrom, to: sTo, ...restSupplied } = first;
    expect(restSupplied).toEqual(restDefaults);
    expect([sFrom, sTo]).toEqual([SUPPLIED.fromEpochSec, SUPPLIED.toEpochSec]);
    expect(to - from).toBe(86_399);
  });

  test("the memoised window rolls over exactly at desk midnight and on a clock change", () => {
    setSystemTime(new Date("2026-12-02T05:59:59Z"));
    const before = buildGsLiveGetBetReportPayload({});
    setSystemTime(new Date("2026-12-02T06:00:00Z"));
    const after = buildGsLiveGetBetReportPayload({});
    expect(after.from).toBe(before.to + 1);
    // Clock moves backwards (tests, NTP step): the older day is recomputed, not reused.
    setSystemTime(new Date("2026-12-02T05:59:59Z"));
    expect(buildGsLiveGetBetReportPayload({}).from).toBe(before.from);
    // Spring-forward day: the day is 23h, so toTime is 82799 even when bounds are supplied.
    setSystemTime(new Date("2026-03-08T20:00:00Z"));
    const dst = buildGsLiveGetBetReportPayload({ ...SUPPLIED });
    expect(dst.toTime).toBe(82_799);
    setSystemTime(new Date("2026-11-01T18:00:00Z"));
    expect(buildGsLiveGetBetReportPayload({ ...SUPPLIED }).toTime).toBe(89_999);
  });

  test("an invalid dateFilterBy still throws when both bounds are supplied", () => {
    expect(() =>
      buildGsLiveGetBetReportPayload({
        ...SUPPLIED,
        // @ts-expect-error betTime is a hash-route value, never a body value
        dateFilterBy: "betTime",
      }),
    ).toThrow(/unknown dateFilterBy "betTime"/);
  });
});

/* -------------------------------------------------------------------------- */
/* partner id is configuration                                                */
/* -------------------------------------------------------------------------- */

describe("partner id configuration", () => {
  test("explicit option wins, env is the fallback, absence throws a named error", () => {
    expect(
      resolveManagerPartnerId({ partnerId: 9001, read: () => "9002" }),
    ).toBe(9001);
    expect(resolveManagerPartnerId({ read: () => "9002" })).toBe(9002);
    expect(() => resolveManagerPartnerId({ read: () => undefined })).toThrow(
      ManagerPartnerIdMissingError,
    );
    expect(() => resolveManagerPartnerId({ read: () => "abc" })).toThrow(
      ManagerPartnerIdMissingError,
    );
    expect(() => resolveManagerPartnerId({ partnerId: 0 })).toThrow(
      ManagerPartnerIdMissingError,
    );
  });

  test("report URLs require a partner id instead of a silent library default", () => {
    const window = { fromEpochSec: 1, toEpochSec: 2 };
    withoutEnv(MANAGER_PARTNER_ID_ENV, () => {
      expect(() => managerReportUrl("summary-report", window)).toThrow(
        ManagerPartnerIdMissingError,
      );
    });
    const url = new URL(managerReportUrl("summary-report", window, 9001));
    expect(url.searchParams.get("partnerId")).toBe("9001");
  });
});
