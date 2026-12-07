/**
 * Read-only Chrome cookie-jar importer for the GSLive Manager Tools session.
 *
 * The browser remains the source of truth for Cloudflare/GSID cookies; this module only reads a
 * Chrome Cookies SQLite database, decrypts macOS `v10`/`v11` values through Chrome Safe Storage,
 * and returns one canonical request Cookie header. It never prints or logs a cookie value.
 *
 * @file Lib/chrome_cookie_import.ts
 */

import { CookieMap } from "bun";
import { openSportsdeskSqlite } from "./sportsdesk_sqlite.ts";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const CHROME_SAFE_STORAGE = {
  service: "Chrome Safe Storage",
  name: "Chrome",
} as const;

export const MAX_IMPORTED_COOKIE_HEADER_BYTES = 16 * 1024;

const GSLIVE_HOSTS = new Set(["plive.sportswidgets.pro", ".sportswidgets.pro"]);

export interface ChromeCookieCandidate {
  /** Profile directory or explicit Cookies DB path. */
  readonly profilePath: string;
  readonly cookieDbPath: string;
  /** Sensitive: never print or journal this value. */
  readonly cookieHeader: string;
  readonly cookieNames: readonly string[];
  readonly hasCfClearance: boolean;
  readonly hasGa: boolean;
}

export interface ChromeCookieImportOptions {
  /** Explicit Chrome profile directory or Cookies SQLite path. */
  readonly profilePath?: string | undefined;
  /** Scan `Default` and `Profile *` below the Chrome root. */
  readonly allProfiles?: boolean | undefined;
  /** Test seam; defaults to `~/Library/Application Support/Google/Chrome`. */
  readonly chromeRoot?: string | undefined;
  /** Test seam; defaults to the macOS `Chrome Safe Storage` keychain item. */
  readonly safeStoragePassword?: string | undefined;
}

interface RawCookieRow {
  readonly host_key: string;
  readonly name: string;
  readonly value: string;
  readonly encrypted_value: Uint8Array;
  readonly path: string;
  readonly expires_utc: number;
  readonly is_secure: number;
  readonly is_httponly: number;
}

function isCookiesDb(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    // ignore: an unreadable cookies DB is not a usable profile
    return false;
  }
}

function chromeCookieDbCandidates(dir: string): readonly string[] {
  return [
    join(dir, "Cookies"),
    join(dir, "Network", "Cookies"),
    join(dir, "Default", "Cookies"),
    join(dir, "Default", "Network", "Cookies"),
  ].filter(isCookiesDb);
}

/** Resolve one profile, or scan the Chrome user-data root for every profile with a Cookies DB. */
export function resolveChromeCookieDbs(
  options: ChromeCookieImportOptions = {},
): readonly { readonly label: string; readonly cookieDbPath: string }[] {
  const explicit = options.profilePath?.trim();
  if (explicit) {
    const abs = resolve(explicit);
    if (!existsSync(abs))
      throw new Error(`Chrome profile path does not exist: ${abs}`);
    if (isCookiesDb(abs)) return [{ label: abs, cookieDbPath: abs }];
    const candidates = chromeCookieDbCandidates(abs);
    if (candidates.length === 0) {
      throw new Error(
        `No Chrome Cookies database under ${abs} (expected Cookies, Network/Cookies, or Default/Cookies)`,
      );
    }
    return candidates.map((cookieDbPath) => ({ label: abs, cookieDbPath }));
  }

  const root = resolve(
    options.chromeRoot ??
      join(homedir(), "Library", "Application Support", "Google", "Chrome"),
  );
  if (!existsSync(root))
    throw new Error(`Chrome user-data directory does not exist: ${root}`);
  const out: { label: string; cookieDbPath: string }[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name !== "Default" && !entry.name.startsWith("Profile "))
      continue;
    const dir = join(root, entry.name);
    for (const cookieDbPath of chromeCookieDbCandidates(dir)) {
      out.push({ label: entry.name, cookieDbPath });
    }
  }
  if (out.length === 0)
    throw new Error(`No Chrome profile Cookies databases under ${root}`);
  return out;
}

function decodeEncryptedCookie(
  encrypted: Uint8Array,
  hostKey: string,
  key: Buffer,
): string | null {
  const buf = Buffer.from(encrypted);
  const prefix = buf.subarray(0, 3).toString("utf8");
  if (prefix !== "v10" && prefix !== "v11") return null;
  try {
    const decipher = createDecipheriv(
      "aes-128-cbc",
      key,
      Buffer.alloc(16, 0x20),
    );
    let out = Buffer.concat([
      decipher.update(buf.subarray(3)),
      decipher.final(),
    ]);
    const hostHash = createHash("sha256").update(hostKey).digest();
    if (out.length >= 32 && out.subarray(0, 32).equals(hostHash)) {
      out = out.subarray(32);
    }
    return out.toString("utf8");
  } catch {
    // ignore: a profile without a usable GSID is skipped
    return null;
  }
}

function deriveCookieKey(password: string): Buffer {
  return pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
}

async function chromeSafeStoragePassword(
  override: string | undefined,
): Promise<string> {
  if (override !== undefined && override !== "") return override;
  const value = await Bun.secrets.get(CHROME_SAFE_STORAGE);
  if (value === null || value.trim() === "") {
    throw new Error(
      "Chrome Safe Storage is unavailable in Bun.secrets; unlock the login keychain and retry",
    );
  }
  return value;
}

function readRows(dbPath: string): readonly RawCookieRow[] {
  const db = openSportsdeskSqlite(dbPath, {
    readonly: true,
    safeIntegers: false,
  });
  try {
    return db
      .query(
        `SELECT host_key, name, value, encrypted_value, path,
                expires_utc, is_secure, is_httponly
         FROM cookies
         WHERE host_key LIKE '%sportswidgets.pro'
         ORDER BY
           CASE WHEN host_key = 'plive.sportswidgets.pro' THEN 0 ELSE 1 END,
           name, path`,
      )
      .all() as RawCookieRow[];
  } finally {
    db.close(false);
  }
}

function buildCookieHeader(
  rows: readonly RawCookieRow[],
  key: Buffer | null,
): string {
  const byName = new Map<string, { host: string; value: string }>();
  for (const row of rows) {
    if (!GSLIVE_HOSTS.has(row.host_key)) continue;
    if (row.path !== "/") continue;
    const value =
      row.value !== ""
        ? row.value
        : key === null
          ? null
          : decodeEncryptedCookie(row.encrypted_value, row.host_key, key);
    if (value === null || value === "") continue;
    const existing = byName.get(row.name);
    if (
      existing === undefined ||
      (row.host_key === "plive.sportswidgets.pro" &&
        existing.host !== "plive.sportswidgets.pro")
    ) {
      byName.set(row.name, { host: row.host_key, value });
    }
  }

  const jar = new CookieMap();
  for (const [name, entry] of byName) jar.set(name, entry.value);
  if (!jar.has("GSID")) {
    throw new Error(
      "Chrome profile has no plive.sportswidgets.pro GSID cookie",
    );
  }
  const header = [...jar.entries()]
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  if (Buffer.byteLength(header, "utf8") > MAX_IMPORTED_COOKIE_HEADER_BYTES) {
    throw new Error(
      `Imported Cookie header exceeds ${MAX_IMPORTED_COOKIE_HEADER_BYTES} bytes`,
    );
  }
  return header;
}

/** Read every requested Chrome profile and return normalized GSLive Cookie headers. */
export async function readChromeGsliveCandidates(
  options: ChromeCookieImportOptions = {},
): Promise<readonly ChromeCookieCandidate[]> {
  const dbs = resolveChromeCookieDbs(options);
  let key: Buffer | null = null;
  const out: ChromeCookieCandidate[] = [];
  for (const db of dbs) {
    const rows = readRows(db.cookieDbPath);
    const needsDecrypt = rows.some(
      (row) => row.value === "" && row.encrypted_value.length > 3,
    );
    if (needsDecrypt && key === null) {
      key = deriveCookieKey(
        await chromeSafeStoragePassword(options.safeStoragePassword),
      );
    }
    try {
      const cookieHeader = buildCookieHeader(rows, key);
      const jar = new CookieMap(cookieHeader);
      const cookieNames = [...jar.keys()];
      out.push({
        profilePath: db.label,
        cookieDbPath: db.cookieDbPath,
        cookieHeader,
        cookieNames,
        hasCfClearance: jar.has("cf_clearance"),
        hasGa: jar.has("_ga"),
      });
    } catch {
      // ignore: a profile without a usable GSID is skipped; callers receive only candidates.
    }
  }
  return out;
}
