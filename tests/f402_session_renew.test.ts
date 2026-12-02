/**
 * @file tests/f402_session_renew.test.ts
 * @description Browser-free `renewToken` renewal: preflight classification, wire shape, the
 * rotated-session write, and the failure modes that must not touch the network.
 *
 * The contract under test is the portal's own refresh loop: form body `operation=renewToken` plus
 * the agent fields, current cookie + bearer, response `{ code }`. A test fixture JWT is synthetic;
 * no live credential or session file is read.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decodeF402BearerWindow } from "../lib/f402_jwt.ts";
import type { F402Session } from "../lib/f402_session.ts";
import {
  buildRenewTokenFormBody,
  canRenewSession,
  parseRenewTokenCode,
  renewF402Session,
} from "../lib/f402_session_renew.ts";

const NOW = Date.parse("2026-11-28T20:00:00Z");
const NOW_SEC = Math.floor(NOW / 1000);

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwtWithWindow(nbfSec: number, expSec: number): string {
  return `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({ nbf: nbfSec, exp: expSec })}.signature`;
}

function sessionAt(expSec: number, withBearer = true): F402Session {
  return {
    cookieHeader: "cf_clearance=abc; __cf_bm=def",
    cookieNames: ["cf_clearance", "__cf_bm"],
    ...(withBearer
      ? { authorizationHeader: `Bearer ${jwtWithWindow(NOW_SEC, expSec)}` }
      : {}),
    obtainedAtIso: new Date(NOW - 60_000).toISOString(),
    expiresAtIso: new Date(expSec * 1000 - 120_000).toISOString(),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("canRenewSession", () => {
  test("only a live session with a bearer is renewable", () => {
    expect(canRenewSession(sessionAt(NOW_SEC + 600), NOW)).toBe(true);
    expect(canRenewSession(null, NOW)).toBe(false);
    expect(canRenewSession(sessionAt(NOW_SEC - 60), NOW)).toBe(false);
    expect(canRenewSession(sessionAt(NOW_SEC + 600, false), NOW)).toBe(false);
  });
});

describe("parseRenewTokenCode", () => {
  test("accepts a plain code and rejects unusable envelopes", () => {
    expect(parseRenewTokenCode({ code: " a.b.c " })).toBe("a.b.c");
    expect(parseRenewTokenCode({ code: "" })).toBeNull();
    expect(parseRenewTokenCode({ code: 42 })).toBeNull();
    expect(parseRenewTokenCode({})).toBeNull();
    expect(parseRenewTokenCode(null)).toBeNull();
    expect(parseRenewTokenCode({ code: "a\nb" })).toBeNull();
  });
});

describe("buildRenewTokenFormBody", () => {
  test("emits operation then the agent fields the portal prefilter adds", () => {
    expect(buildRenewTokenFormBody("BILLY666", "BILLY666")).toBe(
      "operation=renewToken&agentID=BILLY666&agentOwner=BILLY666",
    );
  });
});

describe("renewF402Session", () => {
  test("posts the portal body with the current cookie/bearer and rotates the session", async () => {
    const session = sessionAt(NOW_SEC + 600);
    const freshExp = NOW_SEC + 1800;
    const seen: { url: string; headers: Headers | null; body: string } = {
      url: "",
      headers: null,
      body: "",
    };
    const captured: { session: F402Session | null } = { session: null };

    const outcome = await renewF402Session({
      session,
      nowMs: NOW,
      agentID: "BILLY666",
      fetchImpl: async (url, init) => {
        seen.url = url;
        seen.headers = new Headers(init.headers);
        seen.body = String(init.body ?? "");
        return jsonResponse({ code: jwtWithWindow(NOW_SEC, freshExp) });
      },
      writeSession: (next) => {
        captured.session = next;
        return join(tmpdir(), "test-session.json");
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.status).toBe(200);
    expect(seen.url).toContain("/cloud/api/System/renewToken");
    if (seen.headers === null) throw new Error("expected captured headers");
    expect(seen.headers.get("cookie")).toBe(session.cookieHeader);
    expect(seen.headers.get("authorization")).toBe(
      session.authorizationHeader ?? null,
    );
    expect(seen.body).toBe(
      "operation=renewToken&agentID=BILLY666&agentOwner=BILLY666",
    );
    if (captured.session === null)
      throw new Error("expected a rotated session");
    const rotated = captured.session;
    expect(rotated.cookieHeader).toBe(session.cookieHeader);
    expect(rotated.cookieNames).toEqual(session.cookieNames);
    expect(decodeF402BearerWindow(rotated.authorizationHeader)?.expMs).toBe(
      freshExp * 1000,
    );
    expect(Date.parse(rotated.expiresAtIso)).toBe(freshExp * 1000 - 120_000);
  });

  test("does not touch the network for missing, expired, bearerless, or agentless sessions", async () => {
    let calls = 0;
    const fetchImpl = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({ code: jwtWithWindow(NOW_SEC, NOW_SEC + 600) });
    };
    const writeSession = (): string => {
      throw new Error("must not write");
    };

    expect(
      await renewF402Session({
        session: null,
        nowMs: NOW,
        agentID: "X",
        fetchImpl,
        writeSession,
      }),
    ).toEqual({ ok: false, reason: "missing-session" });
    expect(
      await renewF402Session({
        session: sessionAt(NOW_SEC - 60),
        nowMs: NOW,
        agentID: "X",
        fetchImpl,
        writeSession,
      }),
    ).toEqual({ ok: false, reason: "expired" });
    expect(
      await renewF402Session({
        session: sessionAt(NOW_SEC + 600, false),
        nowMs: NOW,
        agentID: "X",
        fetchImpl,
        writeSession,
      }),
    ).toEqual({ ok: false, reason: "no-bearer" });
    expect(
      await renewF402Session({
        session: sessionAt(NOW_SEC + 600),
        nowMs: NOW,
        agentID: "   ",
        fetchImpl,
        writeSession,
      }),
    ).toEqual({ ok: false, reason: "agent-required" });
    expect(calls).toBe(0);
  });

  test("reports a 401 without writing a session", async () => {
    let wrote = false;
    const outcome = await renewF402Session({
      session: sessionAt(NOW_SEC + 600),
      nowMs: NOW,
      agentID: "BILLY666",
      fetchImpl: async () => new Response("", { status: 401 }),
      writeSession: () => {
        wrote = true;
        return join(tmpdir(), "x");
      },
    });
    expect(outcome).toEqual({ ok: false, reason: "http-error", status: 401 });
    expect(wrote).toBe(false);
  });

  test("rejects a non-JSON response, an opaque code, and an already-expired token", async () => {
    const base = {
      session: sessionAt(NOW_SEC + 600),
      nowMs: NOW,
      agentID: "BILLY666",
      writeSession: () => join(tmpdir(), "x"),
    };
    expect(
      await renewF402Session({
        ...base,
        fetchImpl: async () => new Response("not json", { status: 200 }),
      }),
    ).toEqual({ ok: false, reason: "invalid-response" });
    expect(
      await renewF402Session({
        ...base,
        fetchImpl: async () => jsonResponse({ code: "opaque-token" }),
      }),
    ).toEqual({ ok: false, reason: "invalid-token" });
    expect(
      await renewF402Session({
        ...base,
        fetchImpl: async () =>
          jsonResponse({ code: jwtWithWindow(NOW_SEC - 1200, NOW_SEC - 600) }),
      }),
    ).toEqual({ ok: false, reason: "invalid-token" });
  });
});

describe("session:refresh runner", () => {
  test("--dry-run reports that a live bearer is renewal-eligible", async () => {
    const dir = mkdtempSync(join(tmpdir(), "f402-renew-runner-"));
    try {
      const sessionPath = join(dir, "session.json");
      // The runner uses the real clock, so this fixture must be live relative to Date.now().
      const realNowSec = Math.floor(Date.now() / 1000);
      writeFileSync(
        sessionPath,
        JSON.stringify({
          cookieHeader: "cf_clearance=abc",
          cookieNames: ["cf_clearance"],
          authorizationHeader: `Bearer ${jwtWithWindow(realNowSec, realNowSec + 300)}`,
          obtainedAtIso: new Date().toISOString(),
          // Inside the 5-minute refresh grace but still live, so the decider says expiring-soon.
          expiresAtIso: new Date((realNowSec + 120) * 1000).toISOString(),
        }),
        { mode: 0o600 },
      );
      const script = join(
        import.meta.dir,
        "..",
        "scripts",
        "f402_session_refresh.ts",
      );
      const proc = Bun.spawnSync({
        cmd: [process.execPath, script, "--dry-run"],
        cwd: join(import.meta.dir, ".."),
        env: {
          ...process.env,
          F402_SESSION_FILE: sessionPath,
          F402_REFRESH_JOURNAL: join(dir, "journal.jsonl"),
          F402_LIVE_LOGIN: "",
          F402_AGENT_ID: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = new TextDecoder().decode(proc.stdout);
      expect(proc.exitCode).toBe(0);
      expect(stdout).toContain("renew-eligible=true");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
