import { LoopbackAddress } from "./loopback.ts";
import { asOrigin } from "./origin.ts";

type StoredSessionCookie = {
  cookie: Bun.Cookie;
  expiresAt: number | undefined;
};

export const MAX_SESSION_COOKIE_BYTES = 4096;
const cookieName = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Keep encoded wire values intact: CookieMap decodes them, and serialize encodes again. */
function createCookieStore(
  base: URL,
  initialCookies: string | Record<string, string> | undefined,
  secureOrigin: boolean,
  maxCookies: number,
) {
  let records = new Map<string, StoredSessionCookie>();

  function purgeExpired(nowMs: number) {
    for (const [key, record] of records) {
      if (record.expiresAt !== undefined && record.expiresAt <= nowMs) {
        records.delete(key);
      }
    }
  }

  function defaultPath(requestPath: string) {
    const lastSlash = requestPath.lastIndexOf("/");
    return requestPath.startsWith("/") && lastSlash > 0
      ? requestPath.slice(0, lastSlash)
      : "/";
  }

  function parseCookie(
    raw: string,
    requestPath: string,
    nowMs: number,
    seed: boolean,
  ) {
    if (Buffer.byteLength(raw, "utf8") > MAX_SESSION_COOKIE_BYTES) {
      return null;
    }
    for (let i = 0; i < raw.length; i++) {
      const code = raw.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) return null;
    }
    const [pair = "", ...fields] = raw.split(";");
    const equals = pair.indexOf("=");
    if (equals <= 0) return null;
    const name = pair.slice(0, equals).trim();
    const value = pair.slice(equals + 1).trim();
    if (!cookieName.test(name)) return null;
    // RFC cookie-octet; quoted values are allowed, with their quotes preserved.
    const unquoted =
      value.length >= 2 && value.startsWith('"') && value.endsWith('"')
        ? value.slice(1, -1)
        : value;
    if (!/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/.test(unquoted))
      return null;

    let cookiePath = defaultPath(requestPath);
    // Seeds are caller-supplied request cookies scoped to this host and root.
    let explicitRoot = seed;
    let hasDomain = false;
    let domain: string | undefined;
    let secure = seed && secureOrigin && /^__(?:secure|host)-/i.test(name);
    let maxAge: number | undefined;
    let expiresAt: number | undefined;
    for (const field of fields) {
      const separator = field.indexOf("=");
      const attribute = (separator < 0 ? field : field.slice(0, separator))
        .trim()
        .toLowerCase();
      const attributeValue =
        separator < 0 ? "" : field.slice(separator + 1).trim();
      switch (attribute) {
        case "path":
          cookiePath = attributeValue.startsWith("/")
            ? attributeValue
            : defaultPath(requestPath);
          explicitRoot = attributeValue === "/";
          break;
        case "domain": {
          hasDomain = true;
          const candidate = attributeValue.toLowerCase().replace(/^\./, "");
          if (candidate !== base.hostname.toLowerCase()) return null;
          domain = candidate;
          break;
        }
        case "secure":
          secure = true;
          break;
        case "max-age":
          if (/^-?\d+$/.test(attributeValue)) {
            maxAge = Number(attributeValue);
          }
          break;
        case "expires": {
          const timestamp = Date.parse(attributeValue);
          if (Number.isFinite(timestamp)) expiresAt = timestamp;
          break;
        }
      }
    }
    if (secure && !secureOrigin) return null;
    const lowerName = name.toLowerCase();
    if (
      (lowerName.startsWith("__secure-") || lowerName.startsWith("__host-")) &&
      !secure
    )
      return null;
    if (lowerName.startsWith("__host-") && (!explicitRoot || hasDomain))
      return null;
    if (maxAge !== undefined) {
      expiresAt =
        maxAge <= 0 ? nowMs : Math.min(8.64e15, nowMs + maxAge * 1000);
    }
    let parsed: Bun.Cookie;
    try {
      parsed = Bun.Cookie.parse(raw);
    } catch {
      // ignore: malformed session cookie fails closed to null
      return null;
    }
    // Never trust parser defaults for Path or its relative Max-Age expiration.
    const cookie = new Bun.Cookie(name, value, {
      path: cookiePath,
      ...(domain === undefined ? {} : { domain }),
      secure,
      httpOnly: parsed.httpOnly,
      sameSite: parsed.sameSite,
      partitioned: parsed.partitioned,
      ...(maxAge !== undefined && Number.isSafeInteger(maxAge)
        ? { maxAge }
        : {}),
      ...(expiresAt === undefined ? {} : { expires: new Date(expiresAt) }),
    });
    return { cookie, expiresAt };
  }

  function ingestBatch(
    rawCookies: readonly string[],
    requestPath: string,
    nowMs: number,
    seed = false,
  ) {
    if (rawCookies.length === 0) return;
    purgeExpired(nowMs);
    const nextRecords = new Map(records);
    for (const raw of rawCookies) {
      const parsed = parseCookie(raw, requestPath, nowMs, seed);
      if (parsed === null) {
        if (seed) throw new TypeError("Invalid initial session cookie.");
        continue;
      }
      const key = `${parsed.cookie.name}\0${parsed.cookie.path}`;
      if (parsed.expiresAt !== undefined && parsed.expiresAt <= nowMs) {
        nextRecords.delete(key);
        continue;
      }
      if (!nextRecords.has(key) && nextRecords.size >= maxCookies) {
        throw new RangeError("Session cookie count exceeds the limit.");
      }
      nextRecords.set(key, parsed);
    }
    records = nextRecords;
  }

  function orderedCookies() {
    purgeExpired(Date.now());
    // Stable sort preserves Map insertion order among equally specific paths.
    return [...records.values()].sort(
      (a, b) => b.cookie.path.length - a.cookie.path.length,
    );
  }

  const seeds =
    typeof initialCookies === "string"
      ? initialCookies
          .split(";")
          .map((pair) => pair.trim())
          .filter(Boolean)
      : Object.entries(initialCookies ?? {}).map(([name, value]) => {
          if (
            !cookieName.test(name) ||
            typeof value !== "string" ||
            /[;\r\n]/.test(value)
          ) {
            throw new TypeError("Invalid initial session cookie.");
          }
          return `${name}=${value}`;
        });
  ingestBatch(seeds, "/", Date.now(), true);

  return {
    get(name: string): Bun.Cookie | null {
      const record = orderedCookies().find(
        (entry) => entry.cookie.name === name,
      );
      if (record === undefined) return null;
      // Construct a detached snapshot; callers may freely mutate it.
      return new Bun.Cookie({
        ...record.cookie.toJSON(),
        ...(record.expiresAt === undefined
          ? {}
          : { expires: new Date(record.expiresAt) }),
      });
    },
    get size() {
      purgeExpired(Date.now());
      return records.size;
    },
    cookieHeaderFor(pathname: string, isSecure: boolean) {
      return orderedCookies()
        .filter(
          ({ cookie }) =>
            (!cookie.secure || isSecure) &&
            (pathname === cookie.path ||
              (pathname.startsWith(cookie.path) &&
                (cookie.path.endsWith("/") ||
                  pathname[cookie.path.length] === "/"))),
        )
        .map(({ cookie }) => `${cookie.name}=${cookie.value}`)
        .join("; ");
    },
    ingestBatch,
    inspect() {
      const names = orderedCookies().map(
        ({ cookie }) => `${cookie.name}@${cookie.path}`,
      );
      return `SessionClient<${base.origin} cookies=[${names.join(", ")}]>`;
    },
  };
}

export interface SessionOptions {
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly maxCookies?: number;
  /** Permit Secure cookies on plaintext loopback connections for local development. */
  readonly allowInsecureLocalhost?: boolean;
}

export interface SessionClient {
  readonly origin: string;
  readonly size: number;
  get(name: string): Bun.Cookie | null;
  cookieHeaderFor(pathname: string, isSecure: boolean): string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  [Bun.inspect.custom](): string;
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export function createSessionClient(
  origin: string,
  initialCookies?: string | Record<string, string>,
  opts: SessionOptions = {},
): SessionClient {
  const base = asOrigin(origin);
  const { timeoutMs = 10_000, maxRedirects = 5, maxCookies = 64 } = opts;
  for (const [name, limit] of Object.entries({
    timeoutMs,
    maxRedirects,
    maxCookies,
  })) {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError(`${name} must be a nonnegative safe integer`);
    }
  }
  const loopback = LoopbackAddress.isHostname(base.hostname);
  const secureOrigin =
    base.protocol === "https:" ||
    (opts.allowInsecureLocalhost === true && loopback);
  const jar = createCookieStore(base, initialCookies, secureOrigin, maxCookies);

  function resolveTarget(
    reference: string,
    current: URL,
    redirect: boolean,
  ): URL {
    const target = URL.parse(reference, current.href);
    if (!target || target.username || target.password) {
      throw new TypeError("Invalid session request URL");
    }
    if (target.origin !== base.origin || target.protocol !== base.protocol) {
      throw new TypeError(
        redirect
          ? "Cross-origin redirect blocked"
          : "Cross-origin fetch blocked",
      );
    }
    return target;
  }

  return {
    origin: base.origin,
    get size() {
      return jar.size;
    },
    get: jar.get,
    cookieHeaderFor: jar.cookieHeaderFor,
    [Bun.inspect.custom]: jar.inspect,

    async fetch(path, init = {}) {
      let target = resolveTarget(path, base, false);
      let method = (init.method ?? "GET").toUpperCase();
      let body = init.body;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = init.signal
        ? AbortSignal.any([init.signal, timeout])
        : timeout;
      let headers: Headers;
      try {
        headers = new Headers(init.headers);
      } catch {
        throw new TypeError("Invalid session request headers");
      }
      const credentials = init.credentials !== "omit";
      const redirect = init.redirect ?? "manual";

      for (let hop = 0; ; hop++) {
        signal.throwIfAborted();
        // A caller-supplied Cookie applies only to its initial request. Select
        // cookies again after each redirect using the new path and any updates.
        if (hop > 0 || !credentials) headers.delete("cookie");
        if (credentials && !headers.has("cookie")) {
          const cookies = jar.cookieHeaderFor(target.pathname, secureOrigin);
          if (cookies) headers.set("cookie", cookies);
        }

        let response: Response;
        try {
          response = await fetch(target, {
            ...init,
            method,
            headers,
            body,
            signal,
            redirect: "manual",
          });
        } catch {
          signal.throwIfAborted();
          throw new TypeError("Session request failed");
        }
        try {
          if (credentials)
            jar.ingestBatch(
              response.headers.getSetCookie(),
              target.pathname,
              Date.now(),
            );
        } catch (error) {
          await response.body?.cancel();
          throw error;
        }
        const location = response.headers.get("location");
        if (
          !redirectStatuses.has(response.status) ||
          redirect === "manual" ||
          (redirect === "follow" && location === null)
        ) {
          return response;
        }

        await response.body?.cancel();
        if (redirect === "error")
          throw new TypeError("Session redirect blocked");
        if (hop >= maxRedirects)
          throw new Error(`Max redirects (${maxRedirects}) exceeded`);
        target = resolveTarget(location ?? "", target, true);
        if (
          ((response.status === 301 || response.status === 302) &&
            method === "POST") ||
          (response.status === 303 && method !== "GET" && method !== "HEAD")
        ) {
          method = "GET";
          body = undefined;
          for (const name of [
            "content-length",
            "content-type",
            "content-encoding",
            "content-language",
            "content-location",
            "transfer-encoding",
          ]) {
            headers.delete(name);
          }
        } else if (
          body &&
          typeof body === "object" &&
          (body instanceof ReadableStream || Symbol.asyncIterator in body)
        ) {
          throw new TypeError(
            "Cannot replay a streaming body across a redirect",
          );
        }
      }
    },
  };
}
