import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  looksBinary,
  SECRET_ALLOWLIST,
  scanText,
  type SecretKind,
} from "../lib/secret_scan.ts";

/**
 * The check exists because a HAR with "redacted" in its name shipped 311-character `cf_clearance`
 * and 199-character `__cf_bm` values while the sweep it was certified by said violationCount 0.
 * The sweep matched a raw `Cookie:` header line and never looked at a HAR's
 * {"name":"cookie","value":"…"} shape.
 */

const CLEARANCE = `cf_clearance=${"C".repeat(311)}`;
const BOT_MGMT = `__cf_bm=${"b".repeat(199)}`;
const JWT = `eyJhbGciOiJIUzI1NiJ9.${"p".repeat(40)}.${"s".repeat(43)}`;

describe("scanText", () => {
  test("finds the four shapes that matter", () => {
    const kinds = scanText(
      [
        CLEARANCE,
        BOT_MGMT,
        `Authorization: Bearer ${JWT}`,
        // Built at runtime: the literal would make this file fail its own scan once it is
        // tracked, which is exactly what happened the first time this test was committed.
        `-----BEGIN ${"RSA "}PRIVATE KEY-----`,
      ].join("\n"),
    ).map((finding) => finding.kind);
    expect(kinds).toContain("cloudflare-clearance");
    expect(kinds).toContain("cloudflare-bot-management");
    expect(kinds).toContain("jwt");
    expect(kinds).toContain("bearer-token");
    expect(kinds).toContain("private-key");
  });

  test("reports the line and never the value", () => {
    const [finding] = scanText(`first line\n${CLEARANCE}`);
    expect(finding?.line).toBe(2);
    expect(finding?.masked).toContain("311 chars");
    expect(finding?.masked).not.toContain("C".repeat(20));
  });

  test("short test values are not credentials", () => {
    expect(scanText("cf_clearance=live123")).toEqual([]);
    expect(scanText("__cf_bm=abc")).toEqual([]);
    expect(scanText("Bearer abcdefghijkl")).toEqual([]);
  });

  test("the documented placeholder is not a credential", () => {
    expect(scanText("Bearer <SPORTSDESK_ADMIN_TOKEN>")).toEqual([]);
    expect(scanText("Authorization: Bearer ${TOKEN}")).toEqual([]);
  });

  test("a published example token is allowed, its neighbours are not", () => {
    const publicSample =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    expect(scanText(publicSample)).toEqual([]);
    // One character different is a different token.
    expect(scanText(publicSample.slice(0, -1) + "X").length).toBe(1);
  });

  test("a clean file has no findings", () => {
    expect(
      scanText("const token = process.env.SPORTSDESK_ADMIN_TOKEN;"),
    ).toEqual([]);
  });
});

// Every token-shaped value below is assembled at runtime from a prefix and filler, so this file
// stays clean under its own scan (see "the scanner's own fixtures").
const GOOGLE_KEY = `${"AI"}za${"S".repeat(35)}`;
const GITHUB_PAT = `${"gh"}p_${"a1".repeat(18)}`;
const GITHUB_OAUTH = `${"gh"}o_${"B2".repeat(18)}`;
const GITHUB_FINE = `${"github"}_pat_${"c3".repeat(15)}`;
const AWS_KEY = `${"AK"}IA${"Q7".repeat(8)}`;
const TELEGRAM_TOKEN = `${"1234567890"}:${"Ab-_".repeat(8)}xyz`;
const DSN = (password: string): string =>
  `${"post"}gres://app:${password}@db.internal:5432/desk`;

describe("scanText: vendor and cloud credential shapes", () => {
  const cases: readonly [SecretKind, string, string][] = [
    [
      "google-api-key",
      "maps.googleapis.com/maps/api/js?key=" + GOOGLE_KEY,
      GOOGLE_KEY,
    ],
    ["github-token", `GITHUB_TOKEN=${GITHUB_PAT}`, GITHUB_PAT],
    ["github-token", `token: "${GITHUB_OAUTH}"`, GITHUB_OAUTH],
    ["github-token", `GH_TOKEN=${GITHUB_FINE}`, GITHUB_FINE],
    ["aws-access-key", `AWS_ACCESS_KEY_ID=${AWS_KEY}`, AWS_KEY],
    [
      "telegram-bot-token",
      `TELEGRAM_BOT_TOKEN=${TELEGRAM_TOKEN}`,
      TELEGRAM_TOKEN,
    ],
    [
      "telegram-bot-token",
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getMe`,
      TELEGRAM_TOKEN,
    ],
    [
      "db-url-password",
      `DATABASE_URL=${DSN("hunter2hunter2")}`,
      "hunter2hunter2",
    ],
  ];

  for (const [kind, line, value] of cases) {
    test(`flags ${kind} and masks the value`, () => {
      const findings = scanText(`first\n${line}`);
      expect(findings.map((finding) => finding.kind)).toEqual([kind]);
      expect(findings[0]?.line).toBe(2);
      expect(findings[0]?.masked).not.toContain(value.slice(0, 8));
    });
  }

  test("a value one character too short is not flagged", () => {
    expect(scanText(`key=${GOOGLE_KEY.slice(0, -1)}`)).toEqual([]);
    expect(scanText(`${"gh"}p_${"a".repeat(35)}`)).toEqual([]);
    expect(scanText(AWS_KEY.slice(0, -1))).toEqual([]);
    expect(scanText(`123456789:${"A".repeat(34)}`)).toEqual([]);
    expect(scanText(`1234567:${"A".repeat(35)}`)).toEqual([]);
  });

  test("a longer run of the same alphabet is not an AWS key id", () => {
    expect(scanText(`${AWS_KEY}Z`)).toEqual([]);
  });

  test("DSN placeholders and password-less URLs are not credentials", () => {
    for (const password of [
      "<password>",
      "${DB_PASSWORD}",
      "[REDACTED]",
      "[REDACTED_SECRET]",
      "changeme",
      "xxxx",
    ]) {
      expect(scanText(DSN(password))).toEqual([]);
    }
    expect(scanText("postgres://db.internal:5432/desk")).toEqual([]);
    expect(scanText("https://example.test:8443/path")).toEqual([]);
  });

  test("the AWS documentation example key is a published sample", () => {
    expect(scanText(`AWS_ACCESS_KEY_ID=${"AKIA"}IOSFODNN7EXAMPLE`)).toEqual([]);
  });
});

describe("SECRET_ALLOWLIST", () => {
  test("applies to its path and kind only", () => {
    const line = `GITHUB_TOKEN: "${GITHUB_PAT}"`;
    const allowedPath = "tests/doc_template_hydrator.test.ts";
    expect(scanText(line, allowedPath)).toEqual([]);
    expect(scanText(line, "lib/other.ts").length).toBe(1);
    expect(scanText(line).length).toBe(1);
    // Another kind in the allowlisted file still fails.
    expect(scanText(`key=${GOOGLE_KEY}`, allowedPath).length).toBe(1);
  });

  test("the frozen vendor bundle may carry a vendor browser key", () => {
    const line = `maps?key=${GOOGLE_KEY}`;
    expect(
      scanText(line, "verification/manager-boot-oracle/pinned/util.js"),
    ).toEqual([]);
    expect(
      scanText(line, "verification/manager-boot-oracle/run.ts").length,
    ).toBe(1);
  });

  test("every entry names a reason and at least one kind", () => {
    for (const entry of SECRET_ALLOWLIST) {
      expect(entry.reason.length).toBeGreaterThan(20);
      expect(entry.kinds.length).toBeGreaterThan(0);
    }
  });
});

describe("the scanner's own fixtures", () => {
  test("no tracked file carries the shapes it looks for", () => {
    // The pattern is assembled in the private-key case above so this file can be scanned like
    // any other; this assertion is the regression guard for that.
    const source = readFileSync(import.meta.path, "utf8");
    expect(scanText(source)).toEqual([]);
  });
});

describe("looksBinary", () => {
  test("a NUL byte marks a file as binary", () => {
    expect(looksBinary(new Uint8Array([0x89, 0x50, 0x4e, 0x00]))).toBe(true);
    expect(looksBinary(new TextEncoder().encode("plain text"))).toBe(false);
  });
});
