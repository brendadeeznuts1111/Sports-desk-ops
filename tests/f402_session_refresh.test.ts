/**
 * @file f402_session_refresh.test.ts
 * @description Unit coverage for `lib/f402_session_refresh.ts`: every input a `decideRefresh`
 * call could receive, and the journal-line shape the runner writes. The production bug this
 * guards against is the "session expired 30 min after mint, nothing noticed" outage of
 * 2026-11-04. Each boundary (now == expiry, now == expiry - graceMs, missing session,
 * unparseable expiry) has its own test so a regression in the comparator is a loud test name.
 */

import { describe, expect, test } from "bun:test";

import type { F402Session } from "../lib/f402_session.ts";
import {
  DEFAULT_REFRESH_GRACE_MS,
  DEFAULT_REFRESH_TTL_MINUTES,
  REFRESH_EXIT,
  buildMintCommand,
  classifyMintStderr,
  computeRefreshBackoff,
  decideRefresh,
  hasEnvLoginCredentials,
  journalLine,
  REFRESH_BACKOFF_SCHEDULE_MS,
  tokenWindowFromSession,
  type RefreshFailureTick,
  type RefreshOutcome,
} from "../lib/f402_session_refresh.ts";

const NOW = Date.parse("2026-11-04T20:00:00.000Z");

function sessionExpiringAt(ms: number): F402Session {
  return {
    cookieHeader: "irrelevant=x",
    cookieNames: ["irrelevant"],
    obtainedAtIso: new Date(ms - 30 * 60 * 1000).toISOString(),
    expiresAtIso: new Date(ms).toISOString(),
  };
}

describe("decideRefresh", () => {
  test("null session → refresh with reason 'missing'", () => {
    const d = decideRefresh(null, NOW);
    expect(d.shouldRefresh).toBe(true);
    expect(d.reason).toBe("missing");
    expect(d.msUntilExpiry).toBeNull();
  });

  test("session with unparseable expiry → refresh with reason 'unparseable-expiry'", () => {
    const session: F402Session = {
      ...sessionExpiringAt(NOW + 60 * 60 * 1000),
      expiresAtIso: "not a date",
    };
    const d = decideRefresh(session, NOW);
    expect(d.shouldRefresh).toBe(true);
    expect(d.reason).toBe("unparseable-expiry");
    expect(d.msUntilExpiry).toBeNull();
  });

  test("expiry == now → expired (<= boundary)", () => {
    const d = decideRefresh(sessionExpiringAt(NOW), NOW);
    expect(d.shouldRefresh).toBe(true);
    expect(d.reason).toBe("expired");
    expect(d.msUntilExpiry).toBe(0);
  });

  test("expiry in the past → expired", () => {
    const d = decideRefresh(sessionExpiringAt(NOW - 1000), NOW);
    expect(d.shouldRefresh).toBe(true);
    expect(d.reason).toBe("expired");
    expect(d.msUntilExpiry).toBe(-1000);
  });

  test("expiry just under grace window → expiring-soon", () => {
    const d = decideRefresh(
      sessionExpiringAt(NOW + DEFAULT_REFRESH_GRACE_MS - 1),
      NOW,
    );
    expect(d.shouldRefresh).toBe(true);
    expect(d.reason).toBe("expiring-soon");
    expect(d.msUntilExpiry).toBe(DEFAULT_REFRESH_GRACE_MS - 1);
  });

  test("expiry exactly at grace boundary → fresh (< not ≤)", () => {
    const d = decideRefresh(
      sessionExpiringAt(NOW + DEFAULT_REFRESH_GRACE_MS),
      NOW,
    );
    expect(d.shouldRefresh).toBe(false);
    expect(d.reason).toBe("fresh");
  });

  test("expiry comfortably in the future → fresh", () => {
    const d = decideRefresh(sessionExpiringAt(NOW + 60 * 60 * 1000), NOW);
    expect(d.shouldRefresh).toBe(false);
    expect(d.reason).toBe("fresh");
    expect(d.msUntilExpiry).toBe(60 * 60 * 1000);
  });

  test("custom grace is honored", () => {
    const customGraceMs = 10 * 60 * 1000;
    const d = decideRefresh(
      sessionExpiringAt(NOW + 7 * 60 * 1000),
      NOW,
      customGraceMs,
    );
    expect(d.shouldRefresh).toBe(true);
    expect(d.reason).toBe("expiring-soon");
  });
});

describe("journalLine", () => {
  test("fresh no-op entry carries no `error`", () => {
    const outcome: RefreshOutcome = {
      observedAtMs: NOW,
      decision: {
        shouldRefresh: false,
        reason: "fresh",
        msUntilExpiry: 1200000,
      },
      attempted: false,
      ok: true,
      mintDurationMs: 0,
    };
    const line = journalLine(outcome);
    const parsed = JSON.parse(line.trim()) as Record<string, unknown>;
    expect(parsed.kind).toBe("f402-session-refresh");
    expect(parsed.reason).toBe("fresh");
    expect(parsed.attempted).toBe(false);
    expect(parsed.ok).toBe(true);
    expect("error" in parsed).toBe(false);
  });

  test("failed refresh carries an `error` classifier (never stderr)", () => {
    const outcome: RefreshOutcome = {
      observedAtMs: NOW,
      decision: {
        shouldRefresh: true,
        reason: "expired",
        msUntilExpiry: -60_000,
      },
      attempted: true,
      ok: false,
      mintDurationMs: 3200,
      error: "exit-nonzero",
    };
    const line = journalLine(outcome);
    const parsed = JSON.parse(line.trim()) as Record<string, unknown>;
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("exit-nonzero");
    expect(parsed.mintDurationMs).toBe(3200);
  });

  test("journal line ends with exactly one newline (JSONL contract)", () => {
    const outcome: RefreshOutcome = {
      observedAtMs: NOW,
      decision: { shouldRefresh: false, reason: "fresh", msUntilExpiry: 0 },
      attempted: false,
      ok: true,
      mintDurationMs: 0,
    };
    const line = journalLine(outcome);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1).includes("\n")).toBe(false);
  });

  test("journal never leaks a cookie, password, or 'session' field", () => {
    const outcome: RefreshOutcome = {
      observedAtMs: NOW,
      decision: {
        shouldRefresh: true,
        reason: "expiring-soon",
        msUntilExpiry: 60_000,
      },
      attempted: true,
      ok: true,
      mintDurationMs: 2100,
    };
    const parsed = JSON.parse(journalLine(outcome).trim()) as Record<
      string,
      unknown
    >;
    expect("cookieHeader" in parsed).toBe(false);
    expect("password" in parsed).toBe(false);
    expect("session" in parsed).toBe(false);
    expect("value" in parsed).toBe(false);
  });
});

describe("computeRefreshBackoff", () => {
  const BASE = 1_000_000;
  const tick = (
    overrides: Partial<RefreshFailureTick> = {},
  ): RefreshFailureTick => ({
    ok: true,
    attempted: true,
    observedAtMs: BASE,
    ...overrides,
  });

  test("a fresh history has no backoff", () => {
    const state = computeRefreshBackoff([], BASE + 60_000);
    expect(state.failures).toBe(0);
    expect(state.skip).toBe(false);
    expect(state.nextAttemptAtMs).toBeNull();
  });

  test("the first failure retries on the next tick", () => {
    const state = computeRefreshBackoff([tick({ ok: false })], BASE + 60_000);
    expect(state.failures).toBe(1);
    expect(state.skip).toBe(false);
    expect(state.nextAttemptAtMs).toBe(BASE);
  });

  test("the second failure waits 30 minutes", () => {
    const state = computeRefreshBackoff(
      [tick({ ok: false }), tick({ ok: false, observedAtMs: BASE + 300_000 })],
      BASE + 360_000,
    );
    expect(state.failures).toBe(2);
    expect(state.skip).toBe(true);
    expect(state.nextAttemptAtMs).toBe(BASE + 300_000 + 30 * 60_000);
    expect(
      computeRefreshBackoff(
        [
          tick({ ok: false }),
          tick({ ok: false, observedAtMs: BASE + 300_000 }),
        ],
        BASE + 300_000 + 31 * 60_000,
      ).skip,
    ).toBe(false);
  });

  test("the schedule caps at six hours", () => {
    const failures = Array.from({ length: 10 }, (_, i) =>
      tick({ ok: false, observedAtMs: BASE + i * 300_000 }),
    );
    const state = computeRefreshBackoff(failures, BASE + 60_000);
    expect(state.failures).toBe(10);
    expect(state.nextAttemptAtMs).toBe(
      BASE + 9 * 300_000 + REFRESH_BACKOFF_SCHEDULE_MS[4]!,
    );
  });

  test("backoff ticks neither extend nor reset the streak", () => {
    const state = computeRefreshBackoff(
      [
        tick({ ok: false, observedAtMs: BASE }),
        tick({
          ok: false,
          attempted: false,
          observedAtMs: BASE + 60_000,
        }),
        tick({ ok: false, observedAtMs: BASE + 120_000 }),
      ],
      BASE + 180_000,
    );
    expect(state.failures).toBe(2);
    expect(state.skip).toBe(true);
  });

  test("a success resets the streak", () => {
    const state = computeRefreshBackoff(
      [tick({ ok: false }), tick({ ok: true, observedAtMs: BASE + 60_000 })],
      BASE + 120_000,
    );
    expect(state.failures).toBe(0);
    expect(state.skip).toBe(false);
  });

  test("a rejected attempt jumps straight to the 30-minute rung", () => {
    const state = computeRefreshBackoff(
      [tick({ ok: false, mintFailure: "auth-rejected" })],
      BASE + 60_000,
    );
    expect(state.failures).toBe(1);
    expect(state.skip).toBe(true);
    expect(state.nextAttemptAtMs).toBe(BASE + 30 * 60_000);
  });
});

describe("classifyMintStderr", () => {
  test("reduces the failure to a fixed vocabulary without echoing text", () => {
    expect(classifyMintStderr("")).toBe("unknown");
    expect(classifyMintStderr("unrelated failure")).toBe("unknown");
    expect(
      classifyMintStderr(
        "navigation to https://www.fantasy402.com/ failed: Error: Chrome process closed the pipe",
      ),
    ).toBe("chrome-unavailable");
    expect(
      classifyMintStderr(
        "error: Chrome not found at /Applications/Google Chrome.app",
      ),
    ).toBe("chrome-unavailable");
    expect(classifyMintStderr("HTTP 403 <html>Just a moment...</html>")).toBe(
      "auth-rejected",
    );
    expect(classifyMintStderr("fetch failed: ETIMEDOUT")).toBe("timeout");
    expect(
      classifyMintStderr(
        "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
      ),
    ).toBe("credentials-unavailable");
    expect(classifyMintStderr("Location: /redirectlogin.php?x=1")).toBe(
      "redirected-to-login",
    );
    expect(classifyMintStderr("net::ERR_CONNECTION_RESET")).toBe(
      "navigation-failed",
    );
  });
});

describe("journalLine refresh method", () => {
  test("records the method and the renew fallback error", () => {
    const decision = {
      shouldRefresh: true,
      reason: "expiring-soon",
      msUntilExpiry: 60_000,
    } as const;
    const renewed = JSON.parse(
      journalLine({
        observedAtMs: NOW,
        decision,
        attempted: true,
        ok: true,
        mintDurationMs: 0,
        method: "renew-token",
      }).trim(),
    ) as Record<string, unknown>;
    expect(renewed.method).toBe("renew-token");

    const fallback = JSON.parse(
      journalLine({
        observedAtMs: NOW,
        decision,
        attempted: true,
        ok: false,
        mintDurationMs: 900,
        method: "login",
        renewError: "http-error",
        error: "exit-nonzero",
      }).trim(),
    ) as Record<string, unknown>;
    expect(fallback.method).toBe("login");
    expect(fallback.renewError).toBe("http-error");

    const mintFailed = JSON.parse(
      journalLine({
        observedAtMs: NOW,
        decision,
        attempted: true,
        ok: false,
        mintDurationMs: 38_000,
        method: "login",
        mintFailure: "chrome-unavailable",
        error: "exit-nonzero",
      }).trim(),
    ) as Record<string, unknown>;
    expect(mintFailed.mintFailure).toBe("chrome-unavailable");
  });
});

describe("constants", () => {
  test("DEFAULT_REFRESH_GRACE_MS is 5 minutes", () => {
    expect(DEFAULT_REFRESH_GRACE_MS).toBe(5 * 60 * 1000);
  });
  test("DEFAULT_REFRESH_TTL_MINUTES is 24 hours", () => {
    expect(DEFAULT_REFRESH_TTL_MINUTES).toBe(24 * 60);
  });
  test("REFRESH_EXIT codes are distinct and ok === 0", () => {
    const codes = new Set([
      REFRESH_EXIT.ok,
      REFRESH_EXIT.runnerError,
      REFRESH_EXIT.refreshFailed,
    ]);
    expect(codes.size).toBe(3);
    expect(REFRESH_EXIT.ok).toBe(0);
  });
});

describe("buildMintCommand", () => {
  test("uses execPath, --no-orphans, --no-env-file, and direct session_login.ts path", () => {
    const cmd = buildMintCommand(1440, {
      execPath: "/Users/operator/.bun/bin/bun",
      loginScriptPath: "/repo/scripts/session_login.ts",
    });
    expect(cmd).toEqual([
      "/Users/operator/.bun/bin/bun",
      "--no-orphans",
      "--no-env-file",
      "run",
      "/repo/scripts/session_login.ts",
      "--from-keychain",
      "--ttl-min",
      "1440",
    ]);
  });

  test("omits --from-keychain when fromKeychain is false (op run env credentials present)", () => {
    const cmd = buildMintCommand(1440, {
      execPath: "/Users/operator/.bun/bin/bun",
      loginScriptPath: "/repo/scripts/session_login.ts",
      fromKeychain: false,
    });
    expect(cmd).toEqual([
      "/Users/operator/.bun/bin/bun",
      "--no-orphans",
      "--no-env-file",
      "run",
      "/repo/scripts/session_login.ts",
      "--ttl-min",
      "1440",
    ]);
  });
});

describe("hasEnvLoginCredentials", () => {
  test("returns true only when both F402_AGENT_ID and F402_PASSWORD are non-blank", () => {
    expect(
      hasEnvLoginCredentials({
        F402_AGENT_ID: "AGENT1",
        F402_PASSWORD: "secret",
      }),
    ).toBe(true);
    expect(
      hasEnvLoginCredentials({ F402_AGENT_ID: "AGENT1", F402_PASSWORD: "   " }),
    ).toBe(false);
    expect(hasEnvLoginCredentials({ F402_AGENT_ID: "AGENT1" })).toBe(false);
    expect(hasEnvLoginCredentials({})).toBe(false);
  });
});

describe("tokenWindowFromSession", () => {
  const b64 = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwt = (payload: Record<string, unknown>): string =>
    `Bearer ${b64({ alg: "none" })}.${b64(payload)}.sig`;

  test("decodes a 21-minute bearer window", () => {
    const session: F402Session = {
      ...sessionExpiringAt(NOW),
      authorizationHeader: jwt({ nbf: 1_000, exp: 2_260 }),
    };
    const window = tokenWindowFromSession(session);
    expect(window?.windowMinutes).toBe(21);
    expect(window?.nbfIso).toBe("1970-01-01T00:16:40.000Z");
    expect(window?.expIso).toBe("1970-01-01T00:37:40.000Z");
  });

  test("returns null for an opaque token", () => {
    const session: F402Session = {
      ...sessionExpiringAt(NOW),
      authorizationHeader: "Bearer opaque-token",
    };
    expect(tokenWindowFromSession(session)).toBeNull();
  });

  test("returns null when nbf/exp are missing", () => {
    const session: F402Session = {
      ...sessionExpiringAt(NOW),
      authorizationHeader: jwt({ sub: "x" }),
    };
    expect(tokenWindowFromSession(session)).toBeNull();
  });

  test("returns null for a missing session or header", () => {
    expect(tokenWindowFromSession(null)).toBeNull();
    expect(tokenWindowFromSession(sessionExpiringAt(NOW))).toBeNull();
  });
});
