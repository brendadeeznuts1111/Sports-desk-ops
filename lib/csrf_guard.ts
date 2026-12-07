/**
 * @file lib/csrf_guard.ts
 * @description Fail-closed CSRF request layer on top of `lib/csrf.ts`.
 *
 * `lib/csrf.ts` owns token issuance/verification (`Bun.CSRF`). This guard adds the request-level
 * checks every unsafe (state-changing) request must pass, in order:
 *
 *   1. `Sec-Fetch-Site` — `cross-site` and any unrecognised value are rejected.
 *   2. `Origin` — must be present and equal the request origin (or an allow-listed origin).
 *   3. Double-submit — the cookie token and the header token must be byte-equal (constant time)
 *      and must verify as a signed, unexpired `Bun.CSRF` token.
 *
 * Safe methods (GET/HEAD/OPTIONS) pass untouched. Opt-in: nothing imports this guard implicitly,
 * so existing `requireCsrf` callers in `lib/http_auth.ts` are unchanged.
 */

import { timingSafeEqual } from "node:crypto";
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  issueCsrf,
  verifyCsrf,
  type CsrfOptions,
} from "./csrf.ts";

/** Stable machine-readable rejection codes. */
export type CsrfGuardCode =
  | "cross_site"
  | "origin_missing"
  | "origin_mismatch"
  | "header_missing"
  | "cookie_missing"
  | "token_mismatch"
  | "token_invalid";

export type CsrfGuardResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: CsrfGuardCode;
      readonly reason: string;
    };

export interface CsrfGuardOptions {
  /** Extra origins accepted besides the request origin, e.g. `https://app.example.com`. */
  readonly allowedOrigins?: readonly string[];
  /** Derive the request origin from `X-Forwarded-Proto`/`-Host`; enable only behind a trusted proxy. */
  readonly trustProxy?: boolean;
  /** Accept unsafe requests with no `Origin` header (non-browser clients). Default: reject. */
  readonly allowMissingOrigin?: boolean;
  /** Options forwarded to `verifyCsrf`, or a per-request resolver (e.g. to bind a session id). */
  readonly csrf?: CsrfOptions | ((req: Request) => CsrfOptions | undefined);
  /** Cookie to read the token from. Default: `CSRF_COOKIE_NAME`. */
  readonly cookieName?: string;
  /** Header to read the token from. Default: `CSRF_HEADER_NAME`. */
  readonly headerName?: string;
}

export interface CsrfIssueOptions {
  readonly csrf?: Omit<CsrfOptions, "expiresIn">;
  /** Token and cookie lifetime in ms. Default: the `lib/csrf.ts` TTL. */
  readonly expiresInMs?: number;
  /** Force the `Secure` attribute (otherwise inferred from an https request URL). */
  readonly secure?: boolean;
  /** Default `strict`. */
  readonly sameSite?: "strict" | "lax";
  readonly cookieName?: string;
}

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
const FETCH_SITE_ALLOWED: ReadonlySet<string> = new Set([
  "same-origin",
  "same-site",
  "none",
]);
const DEFAULT_COOKIE_TTL_MS = 8 * 60 * 60 * 1000;

const OK: CsrfGuardResult = { ok: true };
const fail = (code: CsrfGuardCode, reason: string): CsrfGuardResult => ({
  ok: false,
  code,
  reason,
});

export class CsrfRequestGuard {
  private constructor() {}

  /** Methods that never need a CSRF token (RFC 9110 safe methods, minus TRACE/CONNECT). */
  static isSafeMethod(method: string): boolean {
    return SAFE_METHODS.has(method.toUpperCase());
  }

  /** Evaluate a request. Never throws; any unexpected condition is a rejection. */
  static check(req: Request, options: CsrfGuardOptions = {}): CsrfGuardResult {
    if (CsrfRequestGuard.isSafeMethod(req.method)) return OK;

    const site = req.headers.get("sec-fetch-site");
    if (site !== null) {
      const normalized = site.trim().toLowerCase();
      if (normalized === "cross-site") {
        return fail("cross_site", "Cross-site fetch is not allowed");
      }
      if (!FETCH_SITE_ALLOWED.has(normalized)) {
        return fail("cross_site", "Unrecognised Sec-Fetch-Site value");
      }
    }

    const origin = CsrfRequestGuard.checkOrigin(req, options);
    if (!origin.ok) return origin;

    return CsrfRequestGuard.checkToken(req, options);
  }

  /** `null` when the request may proceed, otherwise a ready 403 `Response`. */
  static enforce(
    req: Request,
    options: CsrfGuardOptions = {},
  ): Response | null {
    const result = CsrfRequestGuard.check(req, options);
    return result.ok
      ? null
      : CsrfRequestGuard.reject(result.code, result.reason);
  }

  /** Middleware form matching `requireCsrf(req, next)` in `lib/http_auth.ts`. */
  static async wrap(
    req: Request,
    next: () => Promise<Response>,
    options: CsrfGuardOptions = {},
  ): Promise<Response> {
    return CsrfRequestGuard.enforce(req, options) ?? next();
  }

  static reject(code: CsrfGuardCode, reason: string): Response {
    return new Response(
      JSON.stringify({ error: "csrf_rejected", code, reason }),
      {
        status: 403,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }

  /**
   * Issue a token plus its double-submit cookie. The cookie is deliberately not HttpOnly so the
   * client can echo it in the request header; `SameSite=Strict` by default.
   */
  static issue(
    req?: Request,
    options: CsrfIssueOptions = {},
  ): { readonly token: string; readonly cookie: string } {
    const expiresInMs = options.expiresInMs ?? DEFAULT_COOKIE_TTL_MS;
    const signed = issueCsrf({ ...options.csrf, expiresIn: expiresInMs });
    const cookie = new Bun.Cookie(
      options.cookieName ?? CSRF_COOKIE_NAME,
      signed,
      {
        httpOnly: false,
        sameSite: options.sameSite ?? "strict",
        secure: options.secure ?? CsrfRequestGuard.isHttps(req),
        path: "/",
        maxAge: Math.max(1, Math.ceil(expiresInMs / 1000)),
      },
    ).serialize();
    return { token: signed, cookie };
  }

  /** Origin the browser would report for this request, honouring `trustProxy`. */
  static requestOrigin(req: Request, trustProxy = false): string {
    if (trustProxy) {
      const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
      const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
      if (proto && host) return new URL(`${proto}://${host}`).origin;
    }
    return new URL(req.url).origin;
  }

  private static isHttps(req?: Request): boolean {
    if (!req) return false;
    try {
      return new URL(req.url).protocol === "https:";
    } catch {
      // ignore: malformed request URL fails closed to non-HTTPS
      return false;
    }
  }

  private static checkOrigin(
    req: Request,
    options: CsrfGuardOptions,
  ): CsrfGuardResult {
    const header = req.headers.get("origin");
    if (header === null || header === "") {
      return options.allowMissingOrigin
        ? OK
        : fail("origin_missing", "Origin header is required");
    }
    try {
      const origin = new URL(header).origin;
      if (origin === "null") {
        return fail("origin_mismatch", "Opaque Origin is not allowed");
      }
      const allowed = new Set<string>([
        CsrfRequestGuard.requestOrigin(req, options.trustProxy === true),
      ]);
      for (const extra of options.allowedOrigins ?? []) {
        allowed.add(new URL(extra).origin);
      }
      return allowed.has(origin)
        ? OK
        : fail("origin_mismatch", "Origin does not match request origin");
    } catch {
      return fail("origin_mismatch", "Origin header is malformed");
    }
  }

  private static checkToken(
    req: Request,
    options: CsrfGuardOptions,
  ): CsrfGuardResult {
    const header =
      req.headers.get(options.headerName ?? CSRF_HEADER_NAME) ?? "";
    if (!header) return fail("header_missing", "Missing CSRF token header");
    const cookie = CsrfRequestGuard.cookieValue(
      req,
      options.cookieName ?? CSRF_COOKIE_NAME,
    );
    if (!cookie) return fail("cookie_missing", "Missing CSRF cookie");
    if (!CsrfRequestGuard.constantTimeEqual(header, cookie)) {
      return fail("token_mismatch", "CSRF token does not match cookie");
    }
    const csrf =
      typeof options.csrf === "function" ? options.csrf(req) : options.csrf;
    return verifyCsrf(header, csrf)
      ? OK
      : fail("token_invalid", "CSRF token failed verification");
  }

  /** Read a cookie via `BunRequest.cookies` when present, else parse the `Cookie` header. */
  private static cookieValue(req: Request, name: string): string {
    const bunCookies = (req as Request & { cookies?: Bun.CookieMap }).cookies;
    const jar =
      bunCookies instanceof Bun.CookieMap
        ? bunCookies
        : new Bun.CookieMap(req.headers.get("cookie") ?? "");
    return jar.get(name) ?? "";
  }

  private static constantTimeEqual(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  }
}
