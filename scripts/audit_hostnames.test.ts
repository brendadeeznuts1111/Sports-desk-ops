import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  F402_CANONICAL_MUTATION_URL,
  F402_CANONICAL_VIG_URL,
} from "../lib/f402_manager.ts";
import { REPORT_PENDING_URL } from "../lib/f402_live_pending.ts";
import { F402_TICKER_URL } from "../lib/f402_live_ticker.ts";
import { AUDITED_ENDPOINTS_CACHE } from "../lib/hostname_surface_audit.ts";
import { PPM_FEED_URL, PPM_STAGING_FEED_URL } from "../lib/ppm_socket_feed.ts";
import {
  auditRepositoryHostnames,
  bump,
  classifyHostname,
  collect,
  extractFromText,
  isIp,
  normalizeHost,
  type HostHitSummary,
} from "./audit_hostnames.ts";

describe("scripts/audit_hostnames", () => {
  test("normalizeHost lowercases, strips scheme/userinfo/port/path, and punycodes IDNA", () => {
    expect(
      normalizeHost("HTTPS://User@WS-Subscriptions-CLOB.Polymarket.com:443/x"),
    ).toBe("ws-subscriptions-clob.polymarket.com");
    expect(normalizeHost("münchen.example")).toBe("xn--mnchen-3ya.example");
    expect(normalizeHost("example.com.")).toBe("example.com");
    expect(normalizeHost("clob")).toBe("clob");
    expect(normalizeHost("http://[::1]:8080/api")).toBe("[::1]");
    expect(normalizeHost("")).toBeNull();
    expect(normalizeHost("   ")).toBeNull();
  });

  test("extractFromText and bump preserve [::1], reject single-label truncations, and drop FILE_TLDS", () => {
    expect(isIp("[::1]")).toBe(true);
    expect(isIp("127.0.0.1")).toBe(true);
    expect(isIp("fantasy402.com")).toBe(false);

    const ipv6Map = extractFromText("http://[::1]:8080/api");
    expect(ipv6Map.get("[::1]")?.count).toBe(1);

    const truncated = extractFromText(
      "https://clob.${H_P}",
      "lib/hostname_surface_audit.ts",
    );
    expect(truncated.size).toBe(0);
    expect(truncated.get("clob")).toBeUndefined();

    const fileMap = new Map<string, HostHitSummary>();
    bump(fileMap, "foo.ts", "a.ts", 5);
    bump(fileMap, "bar.json", "a.ts", 5);
    bump(fileMap, "localhost", "a.ts", 5);
    expect(fileMap.has("foo.ts")).toBe(false);
    expect(fileMap.has("bar.json")).toBe(false);
    expect(fileMap.has("localhost")).toBe(true);
  });

  test("collect extracts URLs and caps sample sources via bump", () => {
    const out = new Map<string, HostHitSummary>();
    collect(
      out,
      "https://api.telegram.org/bot1/send https://API.TELEGRAM.ORG:443/bot2/send",
      "a.ts",
      2,
    );
    collect(out, "https://api.telegram.org/bot3", "b.ts", 2);
    collect(out, "https://api.telegram.org/bot4", "c.ts", 2);

    const entry = out.get("api.telegram.org");
    expect(entry).toBeDefined();
    expect(entry?.count).toBe(4);
    expect(entry?.sources).toEqual(["a.ts", "b.ts"]);
    bump(out, "https://not a valid host", "bad.ts", 2);
    expect(out.size).toBe(1);

    // Single-label template truncation artifacts must be rejected by bump/collect
    const truncated = new Map<string, HostHitSummary>();
    collect(
      truncated,
      "https://clob.${H_P}",
      "lib/hostname_surface_audit.ts",
      2,
    );
    expect(truncated.size).toBe(0);
    expect(truncated.get("clob")).toBeUndefined();

    // Localhost and IPv6 loopback still survive bump
    bump(truncated, "localhost", "local.ts", 2);
    bump(truncated, "http://[::1]:8080/api", "local.ts", 2);
    expect(truncated.has("localhost")).toBe(true);
    expect(truncated.has("[::1]")).toBe(true);
  });

  test("classifyHostname maps core sources and sinks to OriginDomainId and VenueId", () => {
    expect(classifyHostname("fantasy402.com")).toMatchObject({
      role: "source",
      originDomainId: "ORIGIN_SPORTSBOOK_FANTASY402",
      venueId: "f402",
    });
    expect(classifyHostname("plive.sportswidgets.pro")).toMatchObject({
      role: "source",
      originDomainId: "ORIGIN_SPORTSBOOK_GSLIVE_PARTNER118",
      venueId: "gslive_partner118",
    });
    expect(classifyHostname("gamma-api.polymarket.com")).toMatchObject({
      role: "source",
      originDomainId: "ORIGIN_EXCHANGE_POLYMARKET_CTF",
      venueId: "polymarket",
    });
    expect(classifyHostname("api.elections.kalshi.com")).toMatchObject({
      role: "source",
      originDomainId: "ORIGIN_EXCHANGE_KALSHI_REGULATED",
      venueId: "kalshi",
    });
    expect(
      classifyHostname("pub-d061f943df0e4477ba7ff200721eddb1.r2.dev"),
    ).toMatchObject({
      role: "sink",
      originDomainId: "ORIGIN_STORAGE_R2_LAKEHOUSE",
      venueId: "lakehouse",
    });
  });

  test("classifyHostname treats pandora.ganchrow.com as production and spandora.ganchrow.com as vendor staging", () => {
    expect(classifyHostname("pandora.ganchrow.com")).toEqual({
      role: "source",
      originDomainId: "ORIGIN_SPORTSBOOK_GSLIVE_PARTNER118",
      venueId: "gslive_partner118",
      category: "Ganchrow PPM Push Feed",
    });
    expect(classifyHostname("PANDORA.Ganchrow.com").role).toBe("source");
    expect(classifyHostname("spandora.ganchrow.com")).toEqual({
      role: "vendor",
      originDomainId: null,
      venueId: null,
      category: "Ganchrow PPM Push Feed (Vendor Staging)",
    });
    expect(classifyHostname("evil-pandora.ganchrow.com").role).toBe(
      "unclassified",
    );
    expect(classifyHostname("pandora.ganchrow.com.example.net").role).toBe(
      "unclassified",
    );
  });

  test("PPM_FEED_URL targets the production pandora host, not vendor staging", () => {
    const { hostname } = new URL(PPM_FEED_URL);
    expect(hostname).toBe("pandora.ganchrow.com");
    expect(classifyHostname(hostname).role).toBe("source");
    expect(classifyHostname(hostname).venueId).toBe("gslive_partner118");
    const staging = new URL(PPM_STAGING_FEED_URL).hostname;
    expect(staging).toBe("spandora.ganchrow.com");
    expect(classifyHostname(staging).role).toBe("vendor");
    expect(classifyHostname(staging).venueId).toBeNull();
  });

  test("classifyHostname covers every Fantasy402 portal and cloud host", () => {
    const f402 = {
      role: "source",
      originDomainId: "ORIGIN_SPORTSBOOK_FANTASY402",
      venueId: "f402",
    } as const;
    for (const host of [
      "fantasy402.com",
      "www.fantasy402.com",
      "fantasy402.net",
      "www.fantasy402.net",
      "cloud.fantasy402.com",
    ]) {
      expect(classifyHostname(host)).toMatchObject(f402);
    }
    expect(classifyHostname("cloud.fantasy402.com").category).toBe(
      "Fantasy402 Cloud Mutation Boundary",
    );
    expect(classifyHostname("www.fantasy402.com").category).toBe(
      "Fantasy402 Agent & Player API",
    );
    expect(classifyHostname("www.fantasy402.net").category).toBe(
      "Fantasy402 Agent & Player API",
    );
    expect(classifyHostname("evil-fantasy402.com").role).toBe("unclassified");
    expect(classifyHostname("cloud.fantasy402.com.example.net").role).toBe(
      "unclassified",
    );
  });

  test("every Fantasy402 URL constant in lib classifies as the f402 venue", () => {
    for (const url of [
      F402_CANONICAL_MUTATION_URL,
      F402_CANONICAL_VIG_URL,
      F402_TICKER_URL,
      REPORT_PENDING_URL,
    ]) {
      const { hostname } = new URL(url);
      const row = classifyHostname(hostname);
      expect({ url, venueId: row.venueId }).toEqual({ url, venueId: "f402" });
    }
    expect(new URL(F402_CANONICAL_MUTATION_URL).hostname).toBe(
      "cloud.fantasy402.com",
    );
  });

  test("only the exact ledger and search endpoints are publisher sinks", () => {
    for (const host of ["mcp.bookdeskops.com", "search.bookdeskops.com"]) {
      expect(classifyHostname(host)).toEqual({
        role: "sink",
        originDomainId: null,
        venueId: null,
        category: "BookDeskOps Ledger / Search Graph",
      });
    }
    expect(classifyHostname("other.bookdeskops.com").role).toBe("unclassified");
  });

  test("auditRepositoryHostnames discovers and classifies real repo sources", async () => {
    const root = resolve(import.meta.dir, "..");
    const rows = await auditRepositoryHostnames({ root });
    const hosts = new Set(rows.map((r) => r.host));

    expect(hosts.has("fantasy402.com")).toBe(true);
    expect(hosts.has("www.fantasy402.net")).toBe(true);
    expect(hosts.has("plive.sportswidgets.pro")).toBe(true);
    expect(hosts.has("gamma-api.polymarket.com")).toBe(true);
    expect(hosts.has("api.elections.kalshi.com")).toBe(true);
    expect(hosts.has("bun.sh")).toBe(true);
    expect(hosts.has("docs.linepros.com")).toBe(true);
    expect(classifyHostname("docs.linepros.com").role).toBe("doc");
    expect(rows.every((r) => r.role !== "unclassified")).toBe(true);
  });

  test("auditRepositoryHostnames skips generated worker-configuration.d.ts but still catches new unclassified hosts in real source", async () => {
    const root = mkdtempSync(join(tmpdir(), "audit-hostnames-"));
    try {
      for (const dir of [
        "lib",
        "src",
        "services",
        "workers/sample",
        "scripts",
        "packages",
        "config",
      ]) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      writeFileSync(
        join(root, "workers/sample/worker-configuration.d.ts"),
        "/** @see https://developer.mozilla.org/en-US/docs/Web/API */\ndeclare interface GeneratedEnv {}\n",
      );
      writeFileSync(
        join(root, "lib/probe.ts"),
        'export const ROGUE_URL = "https://rogue-unclassified-feed.biz/v1/odds";\n',
      );

      const rows = await auditRepositoryHostnames({ root });
      const unclassified = rows.filter((r) => r.role === "unclassified");
      expect(unclassified.map((r) => r.host)).toEqual([
        "rogue-unclassified-feed.biz",
      ]);
      expect(unclassified[0]?.sources).toEqual(["lib/probe.ts"]);
      expect(rows.some((r) => r.host === "developer.mozilla.org")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("registry and ruleset agree on every registered host in AUDITED_ENDPOINTS_CACHE", () => {
    const withHostname = AUDITED_ENDPOINTS_CACHE.filter(
      (ep) => ep.whatwgHostname !== "",
    );
    expect(withHostname.length).toBe(23);

    for (const ep of withHostname) {
      const actual = classifyHostname(ep.whatwgHostname);
      expect(actual.role).not.toBe("unclassified");
      if (ep.endpointId === "LOCAL-UWS-02") {
        expect(actual.role).toBe("local");
        expect(actual.originDomainId).toBe("ORIGIN_HOST_NSH_DESK_LOCAL");
      } else {
        expect(actual.role).toBe(ep.role);
      }
    }
  });
});
