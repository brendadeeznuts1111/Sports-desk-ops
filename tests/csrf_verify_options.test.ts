/**
 * @file tests/csrf_verify_options.test.ts
 * @description verifyCsrf separates untrusted token input (=> false) from caller/config errors (=> throw).
 * Bun.CSRF.verify treats `maxAge: 0` as "no age check" and throws TypeError/RangeError for bad options;
 * a catch-all around it used to turn those config errors into a silent `false`.
 */

import { describe, expect, test } from "bun:test";
import { InvalidCsrfOptionsError, issueCsrf, verifyCsrf } from "../lib/csrf.ts";
import { requireCsrf } from "../lib/http_auth.ts";

const SECRET = "FIXTURE_CSRF_SECRET";
const SESSION = "FIXTURE_SESSION_ID";
const asNumber = (value: unknown): number => value as number;

describe("verifyCsrf maxAge is validated, not swallowed", () => {
  const token = issueCsrf({ secret: SECRET, expiresIn: 3_600_000 });

  for (const [label, maxAge] of [
    ['"60000"', asNumber("60000")],
    ["true", asNumber(true)],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-1", -1],
    ["1.5", 1.5],
  ] as const) {
    test(`maxAge=${label} throws InvalidCsrfOptionsError`, () => {
      expect(() => verifyCsrf(token, { secret: SECRET, maxAge })).toThrow(
        InvalidCsrfOptionsError,
      );
    });
  }

  test("maxAge=0 throws instead of disabling the age check", async () => {
    await Bun.sleep(30);
    expect(verifyCsrf(token, { secret: SECRET, maxAge: 10 })).toBe(false);
    expect(() => verifyCsrf(token, { secret: SECRET, maxAge: 0 })).toThrow(
      InvalidCsrfOptionsError,
    );
  });

  test("a positive integer maxAge still verifies", () => {
    expect(verifyCsrf(token, { secret: SECRET, maxAge: 60_000 })).toBe(true);
  });
});

describe("verifyCsrf lets caller errors propagate", () => {
  const token = issueCsrf({ secret: SECRET });

  test("empty secret surfaces Bun's TypeError", () => {
    expect(() => verifyCsrf(token, { secret: "" })).toThrow(TypeError);
  });

  test("unsupported algorithm surfaces Bun's TypeError", () => {
    expect(() =>
      verifyCsrf(token, {
        secret: SECRET,
        algorithm: "md5" as unknown as "sha256",
      }),
    ).toThrow(TypeError);
  });
});

describe("verifyCsrf still fails closed on untrusted token input", () => {
  test("empty, garbage and truncated tokens are false", () => {
    const token = issueCsrf({ secret: SECRET, sessionId: SESSION });
    for (const bad of [
      "",
      "garbage",
      "@@@@",
      "A".repeat(4096),
      token.slice(0, 10),
    ]) {
      expect(verifyCsrf(bad, { secret: SECRET, sessionId: SESSION })).toBe(
        false,
      );
    }
  });

  test("an empty session id (from an empty sd_session cookie) is false, not a throw", () => {
    const token = issueCsrf({ secret: SECRET, sessionId: SESSION });
    expect(verifyCsrf(token, { secret: SECRET, sessionId: "" })).toBe(false);
  });

  test("requireCsrf answers 403 for an empty sd_session cookie", async () => {
    const token = issueCsrf();
    const req = new Request("http://localhost/api/x", {
      method: "POST",
      headers: {
        cookie: `sd_session=; sd_csrf=${encodeURIComponent(token)}`,
        "x-csrf-token": token,
      },
    });
    const res = await requireCsrf(req, async () => new Response("ALLOWED"));
    expect(res.status).toBe(403);
  });
});
