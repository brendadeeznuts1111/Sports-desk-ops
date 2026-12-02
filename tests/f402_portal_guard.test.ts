/**
 * @file tests/f402_portal_guard.test.ts
 * @description Pacing and ban cooldown for F402 manager requests. The incident this pins:
 * 2026-11-28, a bulk `getInfoPlayer` sweep (one POST per account, no pacing) got the desk IP
 * rate-limited; the guard must space requests and must refuse to send anything after a 403/429.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_PORTAL_MIN_INTERVAL_MS,
  PortalBlockedError,
  PortalRequestGuard,
} from "../lib/f402_portal_guard.ts";

function clock(startMs = 1_000_000): {
  now: () => number;
  advance: (ms: number) => void;
  sleep: (ms: number) => Promise<void>;
  sleeps: number[];
} {
  let now = startMs;
  const sleeps: number[] = [];
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    sleeps,
  };
}

function tempCooldownFile(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "f402-portal-guard-"));
  return {
    path: join(dir, "cooldown.json"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("PortalRequestGuard", () => {
  test("spaces sequential requests by the minimum interval", async () => {
    const c = clock();
    const guard = new PortalRequestGuard({
      minIntervalMs: 500,
      now: c.now,
      sleep: c.sleep,
      cooldownFile: join(tmpdir(), "unused-cooldown.json"),
    });
    await guard.wait();
    expect(c.sleeps).toEqual([]);
    await guard.wait();
    expect(c.sleeps).toEqual([500]);
    await guard.wait();
    expect(c.sleeps).toEqual([500, 500]);
    expect(DEFAULT_PORTAL_MIN_INTERVAL_MS).toBeGreaterThan(0);
  });

  test("a 429 writes a cooldown marker and refuses the next request", async () => {
    const c = clock();
    const file = tempCooldownFile();
    try {
      const guard = new PortalRequestGuard({
        cooldownMs: 60_000,
        now: c.now,
        sleep: c.sleep,
        cooldownFile: file.path,
      });
      expect(() =>
        guard.noteResponse(429, "Too Many Requests", "getInfoPlayer"),
      ).toThrow(PortalBlockedError);
      const record = JSON.parse(readFileSync(file.path, "utf8")) as {
        blockedUntilMs: number;
        status: number;
        endpoint: string;
      };
      expect(record.status).toBe(429);
      expect(record.endpoint).toBe("getInfoPlayer");
      expect(record.blockedUntilMs).toBe(1_060_000);
      expect(() => guard.assertNotBlocked()).toThrow(/cooldown/);
      await expect(guard.wait()).rejects.toThrow(PortalBlockedError);
      c.advance(60_001);
      expect(() => guard.assertNotBlocked()).not.toThrow();
    } finally {
      file.cleanup();
    }
  });

  test("a Cloudflare 403 body trips the breaker; a 500 does not", async () => {
    const c = clock();
    const file = tempCooldownFile();
    try {
      const guard = new PortalRequestGuard({
        cooldownMs: 60_000,
        now: c.now,
        sleep: c.sleep,
        cooldownFile: file.path,
      });
      expect(() =>
        guard.noteResponse(403, "<html>Attention Required! Cloudflare</html>"),
      ).toThrow(PortalBlockedError);
      expect(readFileSync(file.path, "utf8")).toContain('"status": 403');
    } finally {
      file.cleanup();
    }

    const other = tempCooldownFile();
    try {
      const guard = new PortalRequestGuard({ cooldownFile: other.path });
      expect(() => guard.noteResponse(500, "internal error")).not.toThrow();
      expect(() => guard.assertNotBlocked()).not.toThrow();
    } finally {
      other.cleanup();
    }
  });

  test("an existing unexpired marker blocks another process before any request", () => {
    const c = clock(2_000_000);
    const file = tempCooldownFile();
    try {
      writeFileSync(
        file.path,
        JSON.stringify({
          blockedUntilMs: 2_030_000,
          status: 403,
          endpoint: "getInfoPlayer",
          observedAtIso: "2026-11-28T22:35:00.000Z",
        }),
      );
      const guard = new PortalRequestGuard({
        now: c.now,
        sleep: c.sleep,
        cooldownFile: file.path,
      });
      expect(() => guard.assertNotBlocked()).toThrow(/30s remaining/);
      const error = (() => {
        try {
          guard.assertNotBlocked();
          return null;
        } catch (err) {
          return err;
        }
      })();
      expect(error).toBeInstanceOf(PortalBlockedError);
      if (error instanceof PortalBlockedError) {
        expect(error.status).toBe(403);
        expect(error.blockedUntilMs).toBe(2_030_000);
      }
    } finally {
      file.cleanup();
    }
  });

  test("an expired marker is ignored", () => {
    const c = clock(3_000_000);
    const file = tempCooldownFile();
    try {
      writeFileSync(
        file.path,
        JSON.stringify({
          blockedUntilMs: 2_000_000,
          status: 429,
          endpoint: "",
          observedAtIso: "2026-11-28T21:00:00.000Z",
        }),
      );
      const guard = new PortalRequestGuard({
        now: c.now,
        sleep: c.sleep,
        cooldownFile: file.path,
      });
      expect(() => guard.assertNotBlocked()).not.toThrow();
    } finally {
      file.cleanup();
    }
  });
});
