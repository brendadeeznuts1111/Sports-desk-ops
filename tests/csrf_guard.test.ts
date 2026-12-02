/**
 * @file tests/csrf_guard.test.ts
 * @description Request-layer CSRF guard: sec-fetch-site, Origin, double-submit token, cookie helper.
 */

import { describe, expect, it } from "bun:test";
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  issueCsrf,
  type CsrfOptions,
} from "../lib/csrf.ts";
import { CsrfRequestGuard, type CsrfGuardCode } from "../lib/csrf_guard.ts";

const URL_BASE = "http://localhost:4022";
const ORIGIN = URL_BASE;
const ALT_KEY = ["foreign", "unshared", "key"].join("-");
const mint = (options?: CsrfOptions): string => issueCsrf(options);
const UNSAFE = ["POST", "PUT", "PATCH", "DELETE"] as const;

const build = (
  method: string,
  token: string,
  extra: Record<string, string> = {},
  cookieToken: string = token,
): Request =>
  new Request(`${URL_BASE}/api/action`, {
    method,
    headers: {
      origin: ORIGIN,
      cookie: `${CSRF_COOKIE_NAME}=${cookieToken}`,
      [CSRF_HEADER_NAME]: token,
      ...extra,
    },
  });

const codeOf = (res: ReturnType<typeof CsrfRequestGuard.check>): string =>
  res.ok ? "ok" : res.code;

describe("CsrfRequestGuard.check", () => {
  describe("valid same-origin unsafe requests", () => {
    for (const method of UNSAFE) {
      it(`accepts ${method} with matching signed cookie + header`, () => {
        const token = mint();
        expect(CsrfRequestGuard.check(build(method, token))).toEqual({
          ok: true,
        });
        expect(CsrfRequestGuard.enforce(build(method, token))).toBeNull();
      });
    }

    it("accepts sec-fetch-site same-origin, same-site and none", () => {
      const token = mint();
      for (const site of ["same-origin", "same-site", "none", "Same-Origin"]) {
        const req = build("POST", token, { "sec-fetch-site": site });
        expect(CsrfRequestGuard.check(req).ok).toBe(true);
      }
    });

    it("reads the cookie from BunRequest.cookies when present", () => {
      const token = mint();
      const req = new Request(`${URL_BASE}/api/action`, {
        method: "POST",
        headers: { origin: ORIGIN, [CSRF_HEADER_NAME]: token },
      });
      Object.defineProperty(req, "cookies", {
        value: new Bun.CookieMap(`${CSRF_COOKIE_NAME}=${token}`),
      });
      expect(CsrfRequestGuard.check(req).ok).toBe(true);
    });

    it("decodes percent-encoded cookie values", () => {
      const token = mint();
      const req = build("POST", token, {}, encodeURIComponent(token));
      expect(CsrfRequestGuard.check(req).ok).toBe(true);
    });

    it("honours custom cookie and header names", () => {
      const token = mint();
      const req = new Request(`${URL_BASE}/x`, {
        method: "POST",
        headers: { origin: ORIGIN, cookie: `t=${token}`, "x-tok": token },
      });
      expect(
        CsrfRequestGuard.check(req, { cookieName: "t", headerName: "x-tok" })
          .ok,
      ).toBe(true);
      expect(codeOf(CsrfRequestGuard.check(req))).toBe("header_missing");
    });
  });

  describe("safe methods", () => {
    for (const method of ["GET", "HEAD", "OPTIONS", "get"]) {
      it(`passes ${method} with no token, origin or fetch metadata`, () => {
        const req = new Request(`${URL_BASE}/api/action`, {
          method: method.toUpperCase(),
        });
        expect(CsrfRequestGuard.check(req)).toEqual({ ok: true });
      });
    }

    it("passes safe methods even when cross-site", () => {
      const req = new Request(`${URL_BASE}/api/action`, {
        headers: {
          "sec-fetch-site": "cross-site",
          origin: "https://evil.test",
        },
      });
      expect(CsrfRequestGuard.check(req).ok).toBe(true);
    });

    it("classifies methods", () => {
      expect(CsrfRequestGuard.isSafeMethod("GET")).toBe(true);
      expect(CsrfRequestGuard.isSafeMethod("options")).toBe(true);
      for (const m of [...UNSAFE, "TRACE", "CONNECT", "PROPFIND"]) {
        expect(CsrfRequestGuard.isSafeMethod(m)).toBe(false);
      }
    });
  });

  describe("sec-fetch-site", () => {
    it("rejects cross-site unsafe requests even with a valid token", () => {
      const token = mint();
      const req = build("POST", token, { "sec-fetch-site": "cross-site" });
      expect(codeOf(CsrfRequestGuard.check(req))).toBe("cross_site");
    });

    it("fails closed on unrecognised values", () => {
      const token = mint();
      const req = build("POST", token, { "sec-fetch-site": "bogus" });
      expect(codeOf(CsrfRequestGuard.check(req))).toBe("cross_site");
    });
  });

  describe("Origin", () => {
    it("rejects a missing Origin by default", () => {
      const token = mint();
      const req = new Request(`${URL_BASE}/api/action`, {
        method: "POST",
        headers: {
          cookie: `${CSRF_COOKIE_NAME}=${token}`,
          [CSRF_HEADER_NAME]: token,
        },
      });
      expect(codeOf(CsrfRequestGuard.check(req))).toBe("origin_missing");
      expect(CsrfRequestGuard.check(req, { allowMissingOrigin: true }).ok).toBe(
        true,
      );
    });

    it("rejects an empty Origin header", () => {
      const token = mint();
      const req = build("POST", token, { origin: "" });
      expect(codeOf(CsrfRequestGuard.check(req))).toBe("origin_missing");
    });

    it("rejects mismatched origins (host, port, scheme)", () => {
      const token = mint();
      for (const origin of [
        "https://evil.test",
        "http://localhost:9999",
        "https://localhost:4022",
        "http://localhost.evil.test:4022",
      ]) {
        const req = build("POST", token, { origin });
        expect(codeOf(CsrfRequestGuard.check(req))).toBe("origin_mismatch");
      }
    });

    it("rejects malformed and opaque origins", () => {
      const token = mint();
      for (const origin of ["not a url", "null"]) {
        const req = build("POST", token, { origin });
        expect(codeOf(CsrfRequestGuard.check(req))).toBe("origin_mismatch");
      }
    });

    it("accepts allow-listed origins and rejects others", () => {
      const token = mint();
      const req = build("POST", token, { origin: "https://app.example.com" });
      expect(codeOf(CsrfRequestGuard.check(req))).toBe("origin_mismatch");
      expect(
        CsrfRequestGuard.check(req, {
          allowedOrigins: ["https://app.example.com/some/path"],
        }).ok,
      ).toBe(true);
    });

    it("fails closed on a malformed allow-list entry", () => {
      const token = mint();
      const req = build("POST", token, { origin: "https://evil.test" });
      expect(
        codeOf(CsrfRequestGuard.check(req, { allowedOrigins: ["::bad::"] })),
      ).toBe("origin_mismatch");
    });

    it("uses forwarded headers only when trustProxy is set", () => {
      const token = mint();
      const proxied = build("POST", token, {
        origin: "https://ops.example.com",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "ops.example.com",
      });
      expect(codeOf(CsrfRequestGuard.check(proxied))).toBe("origin_mismatch");
      expect(CsrfRequestGuard.check(proxied, { trustProxy: true }).ok).toBe(
        true,
      );
    });
  });

  describe("double-submit token", () => {
    it("rejects a missing header", () => {
      const token = mint();
      const req = new Request(`${URL_BASE}/api/action`, {
        method: "POST",
        headers: { origin: ORIGIN, cookie: `${CSRF_COOKIE_NAME}=${token}` },
      });
      expect(codeOf(CsrfRequestGuard.check(req))).toBe("header_missing");
    });

    it("rejects a missing cookie", () => {
      const token = mint();
      const req = new Request(`${URL_BASE}/api/action`, {
        method: "POST",
        headers: { origin: ORIGIN, [CSRF_HEADER_NAME]: token },
      });
      expect(codeOf(CsrfRequestGuard.check(req))).toBe("cookie_missing");
    });

    it("rejects a cookie that differs from the header", () => {
      const a = mint();
      const b = mint();
      expect(codeOf(CsrfRequestGuard.check(build("POST", a, {}, b)))).toBe(
        "token_mismatch",
      );
      expect(
        codeOf(CsrfRequestGuard.check(build("POST", a, {}, `${a}x`))),
      ).toBe("token_mismatch");
    });

    it("rejects matching but unsigned/garbage tokens", () => {
      expect(codeOf(CsrfRequestGuard.check(build("POST", "bad")))).toBe(
        "token_invalid",
      );
    });

    it("rejects a tampered token even when cookie and header agree", () => {
      const token = mint();
      const flipped = `${token.slice(0, -2)}${token.endsWith("AA") ? "BB" : "AA"}`;
      expect(codeOf(CsrfRequestGuard.check(build("POST", flipped)))).toBe(
        "token_invalid",
      );
    });

    it("rejects a token signed with a foreign secret", () => {
      const foreign = mint({ secret: ALT_KEY });
      expect(codeOf(CsrfRequestGuard.check(build("POST", foreign)))).toBe(
        "token_invalid",
      );
    });

    it("rejects an expired token", async () => {
      const token = mint({ expiresIn: 5 });
      await Bun.sleep(25);
      expect(codeOf(CsrfRequestGuard.check(build("POST", token)))).toBe(
        "token_invalid",
      );
    });

    it("enforces session binding through the csrf resolver", () => {
      const token = mint({ sessionId: "session-a" });
      const req = build("POST", token);
      expect(
        CsrfRequestGuard.check(req, { csrf: { sessionId: "session-a" } }).ok,
      ).toBe(true);
      expect(
        CsrfRequestGuard.check(req, {
          csrf: () => ({ sessionId: "session-b" }),
        }).ok,
      ).toBe(false);
      expect(codeOf(CsrfRequestGuard.check(req))).toBe("token_invalid");
    });
  });

  it("evaluates checks in order: fetch-site, origin, then token", () => {
    const req = new Request(`${URL_BASE}/api/action`, {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site", origin: "https://evil.test" },
    });
    expect(codeOf(CsrfRequestGuard.check(req))).toBe("cross_site");
    const noOrigin = new Request(`${URL_BASE}/api/action`, { method: "POST" });
    expect(codeOf(CsrfRequestGuard.check(noOrigin))).toBe("origin_missing");
  });
});

describe("CsrfRequestGuard.enforce / wrap / reject", () => {
  it("returns a no-store JSON 403 with a stable code", async () => {
    const res = CsrfRequestGuard.enforce(
      new Request(`${URL_BASE}/api/action`, { method: "DELETE" }),
    );
    expect(res?.status).toBe(403);
    expect(res?.headers.get("cache-control")).toBe("no-store");
    expect(res?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res?.headers.get("content-type")).toContain("application/json");
    const body = (await res?.json()) as {
      error: string;
      code: CsrfGuardCode;
      reason: string;
    };
    expect(body.error).toBe("csrf_rejected");
    expect(body.code).toBe("origin_missing");
    expect(body.reason.length).toBeGreaterThan(0);
  });

  it("wrap runs next only when the guard passes", async () => {
    const token = mint();
    const ok = await CsrfRequestGuard.wrap(
      build("POST", token),
      async () => new Response("ALLOWED"),
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("ALLOWED");

    let called = false;
    const denied = await CsrfRequestGuard.wrap(
      build("POST", token, { "sec-fetch-site": "cross-site" }),
      async () => {
        called = true;
        return new Response("ALLOWED");
      },
    );
    expect(denied.status).toBe(403);
    expect(called).toBe(false);
  });
});

describe("CsrfRequestGuard.issue", () => {
  it("issues a verifiable token whose cookie round-trips through the guard", () => {
    const { token, cookie } = CsrfRequestGuard.issue();
    const parsed = Bun.Cookie.parse(cookie);
    expect(parsed.name).toBe(CSRF_COOKIE_NAME);
    expect(parsed.value).toBe(token);
    const req = build("POST", token, {}, parsed.value);
    expect(CsrfRequestGuard.check(req).ok).toBe(true);
  });

  it("formats cookie attributes: not HttpOnly, SameSite=Strict, Path=/, Max-Age", () => {
    const { cookie } = CsrfRequestGuard.issue(undefined, {
      expiresInMs: 90_000,
    });
    const parsed = Bun.Cookie.parse(cookie);
    expect(parsed.httpOnly).toBe(false);
    expect(parsed.sameSite).toBe("strict");
    expect(parsed.secure).toBe(false);
    expect(parsed.path).toBe("/");
    expect(parsed.maxAge).toBe(90);
    expect(cookie).not.toContain("HttpOnly");
  });

  it("sets Secure for https requests or when forced, and honours sameSite/name", () => {
    const https = CsrfRequestGuard.issue(
      new Request("https://ops.example.com/api/csrf"),
    );
    expect(Bun.Cookie.parse(https.cookie).secure).toBe(true);
    const http = CsrfRequestGuard.issue(new Request("http://localhost/x"));
    expect(Bun.Cookie.parse(http.cookie).secure).toBe(false);
    const forced = CsrfRequestGuard.issue(undefined, {
      secure: true,
      sameSite: "lax",
      cookieName: "custom_csrf",
    });
    const parsed = Bun.Cookie.parse(forced.cookie);
    expect(parsed.secure).toBe(true);
    expect(parsed.sameSite).toBe("lax");
    expect(parsed.name).toBe("custom_csrf");
  });

  it("rounds sub-second lifetimes up to a 1 second Max-Age", () => {
    const { cookie } = CsrfRequestGuard.issue(undefined, { expiresInMs: 15 });
    expect(Bun.Cookie.parse(cookie).maxAge).toBe(1);
  });

  it("binds the token to a session id and rejects NaN lifetimes", () => {
    const { token } = CsrfRequestGuard.issue(undefined, {
      csrf: { sessionId: "s1" },
    });
    expect(
      CsrfRequestGuard.check(build("POST", token), {
        csrf: { sessionId: "s1" },
      }).ok,
    ).toBe(true);
    expect(CsrfRequestGuard.check(build("POST", token)).ok).toBe(false);
    expect(() =>
      CsrfRequestGuard.issue(undefined, { expiresInMs: Number.NaN }),
    ).toThrow(RangeError);
  });
});
