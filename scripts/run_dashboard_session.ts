import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { z } from "zod";
import { asOrigin } from "../lib/origin.ts";
import {
  createSessionClient,
  MAX_SESSION_COOKIE_BYTES,
  type SessionClient,
} from "../lib/dashboard_cookie_session.ts";

type SessionCommand = "login" | "status" | "logout";

const defaultJar = ".local/dashboard.cookies";
const originComment = "# Dashboard origin: ";
const cookieOctets = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;
const identity = z.object({
  authenticated: z.literal(true),
  operatorId: z.string().min(1),
  role: z.enum(["OPERATOR", "ADMIN"]),
});
const signedOut = z.object({ authenticated: z.literal(false) });
const help = {
  login: `Usage: bun run dashboard-session:login --origin URL [--operator ID] [--cookie-jar FILE] [--token-env NAME]
Enter the access token at the hidden prompt, pipe it on stdin, or name an exported variable.
Login saves an owner-only Netscape cookie jar (default ${defaultJar}).
Examples:
  bun run dashboard-session:login --origin https://127.0.0.1:3000 --operator desk-operator
  bun run dashboard-session:login --origin https://127.0.0.1:3000 --token-env SPORTSDESK_DASHBOARD_TOKEN`,
  status: `Usage: bun run dashboard-session:status [--origin URL] [--cookie-jar FILE]
Check the session with the dashboard. The default jar is ${defaultJar}.
Status uses the origin saved by login. Supply --origin URL for an unstamped jar.
A confirmed signed-out response prints {"authenticated":false} and exits 0.
Examples:
  bun run dashboard-session:status`,
  logout: `Usage: bun run dashboard-session:logout [--origin URL] [--cookie-jar FILE|-]
Revoke the session saved in ${defaultJar}. Use --cookie-jar FILE for another jar.
Logout uses the origin saved by login. Supply --origin URL for an unstamped jar.
Redirected jar data overrides the default. Use --cookie-jar - to require input on stdin.
The input file is read-only. Success writes {"authenticated":false} to stdout.
Examples:
  bun run dashboard-session:logout
  bun run dashboard-session:logout --origin https://127.0.0.1:3000 --cookie-jar - < operator.cookies`,
};

class SessionCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

function optionValue(values?: string[]): string | undefined {
  if (values === undefined) return undefined;
  if (values.length !== 1 || !values[0]?.trim()) {
    throw new SessionCommandError(
      "Each supplied option requires exactly one value. See --help.",
      2,
    );
  }
  return values[0];
}

function parseDashboardOrigin(value: string): URL {
  let origin: URL;
  try {
    origin = asOrigin(value);
  } catch {
    throw new SessionCommandError(
      "Expected a dashboard origin such as https://127.0.0.1:3000.",
      2,
    );
  }
  if (
    origin.protocol === "http:" &&
    origin.hostname !== "[::1]" &&
    !/^127(?:\.\d{1,3}){3}$/.test(origin.hostname)
  ) {
    throw new SessionCommandError(
      "Use HTTPS or a loopback IP address for local HTTP.",
      2,
    );
  }
  return origin;
}

function parseCookieJar(jar: string, requestedOrigin?: URL) {
  const entries = jar.split(/\r?\n/);
  let origin = requestedOrigin;
  if (!origin) {
    const saved = entries.find((entry) => entry.startsWith(originComment));
    if (!saved) {
      throw new SessionCommandError(
        "No saved dashboard origin. Supply --origin URL.",
        2,
      );
    }
    origin = parseDashboardOrigin(saved.slice(originComment.length));
  }
  const cookies = new Map<string, string>();
  const retained: string[] = [];
  const host = origin.hostname;
  const jarHost = host.startsWith("[") ? host.slice(1, -1) : host;
  const now = Math.floor(Date.now() / 1000);
  const invalid = () =>
    new SessionCommandError("Invalid or ambiguous dashboard cookie jar.", 2);
  for (const entry of entries) {
    if (!entry || entry === "# Netscape HTTP Cookie File") continue;
    if (entry.startsWith(originComment)) {
      if (entry !== originComment + origin.origin) {
        throw new SessionCommandError(
          "This jar belongs to another dashboard origin. Use its original --origin or a separate --cookie-jar.",
          2,
        );
      }
      continue;
    }
    const line = entry.replace(/^#HttpOnly_/, "");
    if (line.startsWith("#")) {
      retained.push(entry);
      continue;
    }
    const fields = line.split("\t");
    if (fields.length !== 7) throw invalid();
    const [domain, subdomains, path, secure, expires, name, value] = fields;
    if (
      domain === undefined ||
      subdomains === undefined ||
      path === undefined ||
      secure === undefined ||
      expires === undefined ||
      name === undefined ||
      value === undefined
    ) {
      throw invalid();
    }
    if (
      (name !== "sd_session" && name !== "sd_csrf") ||
      (domain.toLowerCase() !== jarHost && domain.toLowerCase() !== host) ||
      subdomains !== "FALSE" ||
      path !== "/" ||
      (secure === "TRUE" && origin.protocol !== "https:")
    ) {
      retained.push(entry);
      continue;
    }
    const expiresAt = Number(expires);
    if (
      !/^(TRUE|FALSE)$/.test(secure) ||
      !/^\d+$/.test(expires) ||
      !Number.isSafeInteger(expiresAt)
    )
      throw invalid();
    if (expiresAt !== 0 && expiresAt <= now) continue;
    if (
      !cookieOctets.test(value) ||
      name.length + 1 + value.length > MAX_SESSION_COOKIE_BYTES ||
      cookies.has(name)
    )
      throw invalid();
    cookies.set(name, value);
  }
  return {
    origin,
    session: cookies.get("sd_session"),
    csrf: cookies.get("sd_csrf"),
    retained,
  };
}

function serializeDashboardCookies(
  headers: Headers,
  origin: URL,
  client: SessionClient,
): string[] {
  const rows = new Map<string, string>();
  const host = origin.hostname.replace(/^\[|\]$/g, "");
  const now = Math.floor(Date.now() / 1000);
  for (const field of headers.getSetCookie()) {
    const name = field.slice(0, field.indexOf("=")).trim();
    if (name !== "sd_session" && name !== "sd_csrf") continue;
    const cookie = client.get(name);
    const expiry = cookie?.expires
      ? Math.floor(cookie.expires.getTime() / 1000)
      : 0;
    if (
      !cookie ||
      rows.has(name) ||
      !cookieOctets.test(cookie.value) ||
      cookie.domain ||
      !/;\s*path=\/(?:\s*;|\s*$)/i.test(field) ||
      cookie.path !== "/" ||
      cookie.secure !== (origin.protocol === "https:") ||
      cookie.httpOnly !== (name === "sd_session") ||
      (cookie.expires && expiry <= now)
    ) {
      throw new SessionCommandError(
        "Login returned an invalid or duplicate dashboard cookie.",
      );
    }
    rows.set(
      name,
      [
        cookie.httpOnly ? "#HttpOnly_" + host : host,
        "FALSE",
        "/",
        cookie.secure ? "TRUE" : "FALSE",
        expiry,
        name,
        cookie.value,
      ].join("\t"),
    );
  }
  if (rows.size !== 2)
    throw new SessionCommandError(
      "Login did not supply a usable dashboard cookie pair.",
    );
  return [...rows.values()];
}

async function readLoginToken(variable?: string) {
  let token: string | undefined;
  if (variable !== undefined) {
    token = process.env[variable];
  } else if (process.stdin.isTTY) {
    const muted = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    const reader = createInterface({
      input: process.stdin,
      output: muted,
      terminal: true,
      historySize: 0,
    });
    process.stderr.write("Dashboard access token: ");
    try {
      for await (const line of reader) {
        token = line;
        break;
      }
    } finally {
      reader.close();
      process.stderr.write("\n");
    }
  } else {
    token = await Bun.stdin.text();
  }
  if (!token?.trim())
    throw new SessionCommandError(
      "Supply a dashboard access token on stdin, at the prompt, or with --token-env NAME.",
      2,
    );
  return token.trim();
}

async function readJarFile(file: string, allowMissing: boolean) {
  try {
    if (!(await lstat(file)).isFile()) throw new Error();
    return await readFile(file, "utf8");
  } catch (error) {
    if (
      allowMissing &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return "";
    throw new SessionCommandError(
      "Cannot read the cookie jar. Check --cookie-jar and its file permissions.",
      2,
    );
  }
}

export async function runDashboardSession(
  command: SessionCommand,
  args: string[],
): Promise<number> {
  try {
    const stringOption = { type: "string", multiple: true } as const;
    const values = parseArgs({
      args,
      options: {
        origin: stringOption,
        "cookie-jar": stringOption,
        help: { type: "boolean", short: "h" },
        operator: stringOption,
        "token-env": stringOption,
      },
    }).values;
    if (values.help) {
      console.log(help[command]);
      return 0;
    }
    if (command !== "login" && (values.operator || values["token-env"])) {
      throw new SessionCommandError(help[command], 2);
    }
    const rawOrigin = optionValue(values.origin);
    const requestedOrigin =
      rawOrigin === undefined ? undefined : parseDashboardOrigin(rawOrigin);
    const jarPath = optionValue(values["cookie-jar"]);
    const file = jarPath ?? defaultJar;
    const options = {
      redirect: "error",
      proxy: false,
      tls: { rejectUnauthorized: true },
    } as const;

    async function requestDashboardAuth(
      origin: URL,
      route: "login" | "logout" | "me",
      init: RequestInit,
      cookies?: Record<string, string>,
    ) {
      const client = createSessionClient(origin.origin, cookies);
      const response = await client.fetch("/api/auth/" + route, {
        ...options,
        ...init,
      });
      if (response.status !== 200)
        throw new SessionCommandError(
          `Dashboard ${command} returned HTTP ${response.status}.`,
        );
      return { response, client };
    }

    if (command === "login") {
      if (!requestedOrigin) throw new SessionCommandError(help.login, 2);
      const origin = requestedOrigin;
      const operatorId = optionValue(values.operator);
      const token = await readLoginToken(optionValue(values["token-env"]));
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      // Reserve the destination before signing in. Only rename a fully written private jar.
      const pending = file + ".pending";
      const output = await open(pending, "wx", 0o600).catch(
        (error: unknown) => {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "EEXIST"
          ) {
            throw new SessionCommandError(
              "A .pending file exists beside the jar. If a previous login was interrupted, confirm it has stopped before moving that file aside and retrying.",
            );
          }
          throw new SessionCommandError(
            "Cannot create a private cookie jar. Check the destination permissions.",
          );
        },
      );
      let published = false;
      try {
        const previous = parseCookieJar(await readJarFile(file, true), origin);
        const { response, client } = await requestDashboardAuth(
          origin,
          "login",
          {
            method: "POST",
            headers: {
              origin: origin.origin,
              "content-type": "application/json",
            },
            body: JSON.stringify({ operatorId, token }),
          },
          previous.session ? { sd_session: previous.session } : undefined,
        );
        const body = identity
          .extend({ ok: z.literal(true), authRequired: z.boolean().optional() })
          .parse(await response.json());
        if (body.authRequired === false)
          throw new SessionCommandError(
            "This dashboard has sign-in disabled and does not issue session cookies.",
          );
        const rows = serializeDashboardCookies(
          response.headers,
          origin,
          client,
        );
        await output.writeFile(
          [
            "# Netscape HTTP Cookie File",
            originComment + origin.origin,
            ...previous.retained,
            ...rows,
            "",
          ].join("\n"),
        );
        await output.close();
        await rename(pending, file);
        published = true;
        console.log(JSON.stringify(identity.parse(body)));
      } finally {
        await output.close();
        if (!published) await unlink(pending);
      }
      return 0;
    }

    let jar: string | undefined;
    if (command === "logout" && jarPath === "-") {
      jar = await Bun.stdin.text();
    } else if (
      command === "logout" &&
      jarPath === undefined &&
      !process.stdin.isTTY
    ) {
      jar = (await Bun.stdin.text()) || undefined;
    }
    jar ??= await readJarFile(
      file,
      command === "status" && jarPath === undefined,
    );
    const { origin, session, csrf } = parseCookieJar(jar, requestedOrigin);
    if (command === "status") {
      const { response } = await requestDashboardAuth(
        origin,
        "me",
        {},
        session ? { sd_session: session } : undefined,
      );
      const body = z
        .union([
          identity.extend({
            authRequired: z.literal(false),
            method: z.literal("dev-disabled"),
          }),
          identity,
          signedOut,
        ])
        .parse(await response.json());
      console.log(JSON.stringify(body));
    } else {
      if (!session || !csrf)
        throw new SessionCommandError(
          "Expected one unexpired sd_session and sd_csrf for the dashboard origin.",
          2,
        );
      let proof: string;
      try {
        proof = decodeURIComponent(csrf);
      } catch {
        proof = "";
      }
      if (!/^[\x21-\x7e]+$/.test(proof))
        throw new SessionCommandError("Invalid dashboard CSRF cookie.", 2);
      const { response } = await requestDashboardAuth(
        origin,
        "logout",
        {
          method: "POST",
          headers: { "x-csrf-token": proof, origin: origin.origin },
        },
        { sd_session: session, sd_csrf: csrf },
      );
      signedOut.extend({ ok: z.literal(true) }).parse(await response.json());
      console.log('{"authenticated":false}');
    }
    return 0;
  } catch (error) {
    if (error instanceof SessionCommandError) {
      console.error(error.message);
      return error.exitCode;
    }
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      error.code.startsWith("ERR_PARSE_ARGS_")
    ) {
      console.error(help[command]);
      return 2;
    }
    console.error(
      `Dashboard ${command} was unconfirmed. Check the origin, TLS trust, server response and cookie jar location.`,
    );
    return 1;
  }
}

if (import.meta.main) {
  const [command, ...args] = Bun.argv.slice(2);
  if (command === "login" || command === "status" || command === "logout") {
    process.exitCode = await runDashboardSession(command, args);
  } else {
    console.error(
      "Usage: bun scripts/run_dashboard_session.ts <login|status|logout> --help",
    );
    process.exitCode = 2;
  }
}
