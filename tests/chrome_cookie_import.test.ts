import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  readChromeGsliveCandidates,
  resolveChromeCookieDbs,
} from "../lib/chrome_cookie_import.ts";

let root: string;

function createCookieDb(
  path: string,
  rows: readonly Record<string, unknown>[],
): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const db = new Database(path);
  db.exec(`
    CREATE TABLE cookies (
      host_key TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL DEFAULT '',
      encrypted_value BLOB NOT NULL DEFAULT X'',
      path TEXT NOT NULL DEFAULT '/',
      expires_utc INTEGER NOT NULL DEFAULT 0,
      is_secure INTEGER NOT NULL DEFAULT 1,
      is_httponly INTEGER NOT NULL DEFAULT 0
    )
  `);
  const insert = db.prepare(
    "INSERT INTO cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const row of rows) {
    const encrypted = row.encrypted_value;
    insert.run(
      String(row.host_key),
      String(row.name),
      String(row.value ?? ""),
      Buffer.from(
        encrypted instanceof Uint8Array ? encrypted : new Uint8Array(),
      ),
      String(row.path ?? "/"),
      Number(row.expires_utc ?? 0),
      Number(row.is_secure ?? 1),
      Number(row.is_httponly ?? 0),
    );
  }
  db.close(false);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "chrome-cookie-import-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Chrome GSLive cookie import", () => {
  test("prefers the host-only plive GSID and preserves cf_clearance/_ga", async () => {
    const profile = join(root, "Profile 90");
    createCookieDb(join(profile, "Cookies"), [
      {
        host_key: ".sportswidgets.pro",
        name: "GSID",
        value: "domain-gsid",
        path: "/",
      },
      {
        host_key: "plive.sportswidgets.pro",
        name: "GSID",
        value: "host-gsid",
        path: "/",
      },
      {
        host_key: ".sportswidgets.pro",
        name: "_ga",
        value: "GA1.2.3",
        path: "/",
      },
      {
        host_key: "plive.sportswidgets.pro",
        name: "cf_clearance",
        value: "clearance",
        path: "/",
      },
      {
        host_key: "plive.sportswidgets.pro",
        name: "ignored",
        value: "not-root",
        path: "/live",
      },
      {
        host_key: "ppm.sportswidgets.pro",
        name: "GSID",
        value: "ppm-gsid",
        path: "/",
      },
    ]);

    const candidates = await readChromeGsliveCandidates({
      profilePath: profile,
      safeStoragePassword: "unused",
    });
    expect(candidates).toHaveLength(1);
    const candidate = candidates[0]!;
    const jar = new Bun.CookieMap(candidate.cookieHeader);
    expect(jar.get("GSID")).toBe("host-gsid");
    expect(jar.get("_ga")).toBe("GA1.2.3");
    expect(jar.get("cf_clearance")).toBe("clearance");
    expect(new Set(candidate.cookieNames)).toEqual(
      new Set(["GSID", "_ga", "cf_clearance"]),
    );
    expect(candidate.hasCfClearance).toBe(true);
    expect(candidate.hasGa).toBe(true);
    expect(
      JSON.stringify({ ...candidate, cookieHeader: undefined }),
    ).not.toContain("host-gsid");
  });

  test("skips profiles without a GSLive GSID", async () => {
    const profile = join(root, "Profile 91");
    createCookieDb(join(profile, "Cookies"), [
      {
        host_key: "plive.sportswidgets.pro",
        name: "skin",
        value: "skin",
        path: "/live",
      },
    ]);
    expect(
      await readChromeGsliveCandidates({
        profilePath: profile,
        safeStoragePassword: "unused",
      }),
    ).toEqual([]);
  });

  test("scans Default and Profile * directories from the Chrome root", () => {
    const chromeRoot = join(root, "chrome-root");
    createCookieDb(join(chromeRoot, "Default", "Cookies"), []);
    createCookieDb(join(chromeRoot, "Profile 92", "Cookies"), []);
    const dbs = resolveChromeCookieDbs({ chromeRoot });
    expect(dbs.map((db) => db.label).sort()).toEqual(["Default", "Profile 92"]);
  });
});
