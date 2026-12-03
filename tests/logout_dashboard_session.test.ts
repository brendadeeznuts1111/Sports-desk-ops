import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const command = fileURLToPath(
  new URL("../scripts/logout_dashboard_session.ts", import.meta.url),
);
const sessionValue = "session-fixture-value";
const csrfValue = "csrf-fixture-value";
const unrelatedValue = "unrelated-fixture-value";
const loginToken = "login-fixture-token";
const encodedSession = "session-fixture%2Fencoded";
const encodedCsrf = "csrf-fixture%2Bencoded";
const sessionCommand = fileURLToPath(
  new URL("../scripts/run_dashboard_session.ts", import.meta.url),
);

function cookieRow(
  name: string,
  value: string,
  overrides: readonly string[] = [],
): string {
  const fields = [
    "127.0.0.1",
    "FALSE",
    "/",
    "FALSE",
    "4102444800",
    name,
    value,
  ];
  overrides.forEach((value, index) => {
    if (value !== "") fields[index] = value;
  });
  return fields.join("\t");
}

function cookieJar(rows: readonly string[]): string {
  return ["# Netscape HTTP Cookie File", ...rows, ""].join("\n");
}

const sessionRow = cookieRow("sd_session", sessionValue);
const csrfRow = cookieRow("sd_csrf", csrfValue);
const validJar = cookieJar([sessionRow, csrfRow]);

async function invoke(
  args: readonly string[],
  jar = "",
  executable = command,
  options: { cwd?: string; env?: Record<string, string> } = {},
) {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", executable, ...args],
    {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        ...options.env,
        HTTP_PROXY: "",
        HTTPS_PROXY: "",
        http_proxy: "",
        https_proxy: "",
      },
    },
  );
  child.stdin.write(jar);
  child.stdin.end();
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  // Assertions never include jar contents or received credential headers in failure output.
  expect(
    [
      sessionValue,
      csrfValue,
      unrelatedValue,
      loginToken,
      encodedSession,
      encodedCsrf,
    ].some((value) => (stdout + stderr).includes(value)),
  ).toBe(false);
  return { code, stdout, stderr };
}

test("logout command help succeeds without a server or cookie jar", async () => {
  const result = await invoke(["--help"]);
  expect(result.code).toBe(0);
  expect(result.stdout.includes("--origin")).toBe(true);
});

test("logout command forwards only the matching dashboard cookie pair", async () => {
  let requests = 0;
  let validRequest = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests++;
      const cookies = request.headers.get("cookie")?.split(/;\s*/).sort();
      const expected = [
        `sd_session=${sessionValue}`,
        `sd_csrf=${csrfValue}`,
      ].sort();
      validRequest =
        request.method === "POST" &&
        new URL(request.url).pathname === "/api/auth/logout" &&
        JSON.stringify(cookies) === JSON.stringify(expected) &&
        request.headers.get("x-csrf-token") === csrfValue;
      return Response.json({ ok: true, authenticated: false });
    },
  });
  try {
    const jar = cookieJar([
      `#HttpOnly_${sessionRow}`,
      csrfRow,
      cookieRow("other", unrelatedValue),
      cookieRow("sd_session", unrelatedValue, ["other.invalid"]),
      cookieRow("sd_csrf", unrelatedValue, ["other.invalid"]),
    ]);
    const result = await invoke(["--origin", server.url.origin], jar);
    expect(result.code).toBe(0);
    expect(result.stdout.trim() === '{"authenticated":false}').toBe(true);
    expect(result.stderr.length).toBe(0);
    expect(requests).toBe(1);
    expect(validRequest).toBe(true);
  } finally {
    await server.stop(true);
  }
});

test("logout command rejects invalid input before making a request", async () => {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return Response.json({ authenticated: false });
    },
  });
  try {
    const origin = server.url.origin;
    const invalidArgs = [
      [],
      ["--origin"],
      ["--unknown"],
      ["--origin", origin, "--origin", origin],
      ["--origin", `${origin}/private`],
      ["--origin", `${origin}?query=1`],
      ["--origin", `${origin}#fragment`],
      ["--origin", origin.replace("http://", "http://user@")],
      ["--origin", "http://example.invalid"],
    ];
    for (const [index, args] of invalidArgs.entries()) {
      const result = await invoke(args, validJar);
      expect(result.code, `invalid argument case ${index + 1}`).toBe(2);
      expect(result.stdout.length).toBe(0);
    }
    const invalidJars = [
      "",
      "malformed fixture\n",
      cookieJar([sessionRow]),
      cookieJar([csrfRow]),
      cookieJar([sessionRow, sessionRow, csrfRow]),
      cookieJar([sessionRow, csrfRow, cookieRow("sd_csrf", unrelatedValue)]),
      cookieJar([cookieRow("sd_session", sessionValue, ["", "TRUE"]), csrfRow]),
      cookieJar([
        cookieRow("sd_session", sessionValue, ["", "", "/private"]),
        csrfRow,
      ]),
      cookieJar([
        cookieRow("sd_session", sessionValue, ["", "", "", "TRUE"]),
        csrfRow,
      ]),
      cookieJar([
        cookieRow("sd_session", sessionValue, ["", "", "", "", "1"]),
        csrfRow,
      ]),
      cookieJar([
        cookieRow("sd_session", sessionValue, ["", "", "", "", "invalid"]),
        csrfRow,
      ]),
      cookieJar([cookieRow("sd_session", ""), csrfRow]),
      cookieJar([cookieRow("sd_session", "x".repeat(4096)), csrfRow]),
      cookieJar([sessionRow, csrfRow, "malformed fixture"]),
    ];
    for (const [index, jar] of invalidJars.entries()) {
      const result = await invoke(
        ["--origin", origin, "--cookie-jar", "-"],
        jar,
      );
      expect(result.code, `invalid cookie case ${index + 1}`).toBe(2);
      expect(result.stdout.length).toBe(0);
    }
    for (const originRows of [
      [origin + "/private"],
      ["http://example.invalid"],
      [origin, "https://other.invalid"],
    ]) {
      const jar = cookieJar([
        ...originRows.map((value) => "# Dashboard origin: " + value),
        sessionRow,
        csrfRow,
      ]);
      const result = await invoke(["--cookie-jar", "-"], jar);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
    }
    expect(requests).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test("logout command rejects unconfirmed responses and does not follow redirects", async () => {
  let mode = 0;
  let redirected = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/api/auth/logout") redirected++;
      switch (mode) {
        case 0:
          return Response.json({ error: sessionValue }, { status: 403 });
        case 1:
          return Response.json({ authenticated: true });
        case 2:
          return Response.json({ authenticated: false });
        case 3:
          return new Response("malformed fixture");
        default:
          return new Response(null, {
            status: 302,
            headers: { location: "/redirected" },
          });
      }
    },
  });
  const origin = server.url.origin;
  try {
    for (mode = 0; mode < 5; mode++) {
      const result = await invoke(["--origin", origin], validJar);
      expect(result.code).toBe(1);
      expect(result.stdout.length).toBe(0);
    }
    expect(redirected).toBe(0);
  } finally {
    await server.stop(true);
  }
  const unreachable = await invoke(["--origin", origin], validJar);
  expect(unreachable.code).toBe(1);
  expect(unreachable.stdout.length).toBe(0);
});

function loginCookies(session = encodedSession, csrf = encodedCsrf): Headers {
  const headers = new Headers();
  headers.append(
    "Set-Cookie",
    `sd_session=${session}; Path=/; HttpOnly; Max-Age=3600; SameSite=Lax`,
  );
  headers.append(
    "Set-Cookie",
    `sd_csrf=${csrf}; Path=/; Expires=Fri, 01 Jan 2100 00:00:00 GMT; SameSite=Lax`,
  );
  headers.append("Set-Cookie", `other=${unrelatedValue}; Path=/`);
  return headers;
}

test("login command stores only issued dashboard cookies in a private jar", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dashboard-session-test-"));
  const cookieFile = join(directory, "cookies.txt");
  let requestValid = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body: unknown = await request.json();
      requestValid =
        request.method === "POST" &&
        new URL(request.url).pathname === "/api/auth/login" &&
        typeof body === "object" &&
        body !== null &&
        "token" in body &&
        body.token === loginToken &&
        "operatorId" in body &&
        body.operatorId === "fixture-operator" &&
        !request.headers.has("cookie");
      return Response.json(
        {
          ok: true,
          authenticated: true,
          operatorId: "fixture-operator",
          role: "OPERATOR",
          token: loginToken,
        },
        { headers: loginCookies() },
      );
    },
  });
  try {
    const before = Math.floor(Date.now() / 1000);
    const result = await invoke(
      [
        "login",
        "--origin",
        server.url.origin,
        "--cookie-jar",
        cookieFile,
        "--operator",
        "fixture-operator",
      ],
      `${loginToken}\n`,
      sessionCommand,
    );
    expect(result.code).toBe(0);
    expect(
      result.stdout.trim() ===
        JSON.stringify({
          authenticated: true,
          operatorId: "fixture-operator",
          role: "OPERATOR",
        }),
    ).toBe(true);
    expect(requestValid).toBe(true);
    const saved = await readFile(cookieFile, "utf8");
    const rows = saved
      .split(/\r?\n/)
      .filter(
        (line) =>
          line && (!line.startsWith("#") || line.startsWith("#HttpOnly_")),
      )
      .map((line) => line.split("\t"));
    expect(rows.length).toBe(2);
    const session = rows.find((row) => row[5] === "sd_session");
    const csrf = rows.find((row) => row[5] === "sd_csrf");
    expect(
      session?.[0] === "#HttpOnly_127.0.0.1" &&
        session[1] === "FALSE" &&
        session[2] === "/" &&
        session[3] === "FALSE" &&
        session[6] === encodedSession,
    ).toBe(true);
    expect(
      csrf?.[0] === "127.0.0.1" &&
        csrf[1] === "FALSE" &&
        csrf[2] === "/" &&
        csrf[3] === "FALSE" &&
        csrf[6] === encodedCsrf,
    ).toBe(true);
    expect(
      Number(session?.[4]) >= before + 3600 &&
        Number(session?.[4]) <= Math.floor(Date.now() / 1000) + 3600,
    ).toBe(true);
    expect(Number(csrf?.[4]) === 4102444800).toBe(true);
    expect(saved.includes(unrelatedValue)).toBe(false);
    if (process.platform !== "win32")
      expect((await stat(cookieFile)).mode & 0o777).toBe(0o600);
    let mismatchedRequests = 0;
    const otherServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        mismatchedRequests++;
        return Response.json({ authenticated: false });
      },
    });
    try {
      for (const operation of ["login", "status", "logout"]) {
        const mismatch = await invoke(
          [
            operation,
            "--origin",
            otherServer.url.origin,
            "--cookie-jar",
            cookieFile,
          ],
          operation === "login" ? loginToken : "",
          sessionCommand,
        );
        expect(mismatch.code).toBe(2);
        expect(mismatch.stdout.length).toBe(0);
      }
      expect(mismatchedRequests).toBe(0);
      expect((await readFile(cookieFile, "utf8")) === saved).toBe(true);
    } finally {
      await otherServer.stop(true);
    }
  } finally {
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test("login command preserves the previous jar on rejected or incomplete replies", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dashboard-session-test-"));
  const cookieFile = join(directory, "cookies.txt");
  let mode = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      if (mode === 0)
        return Response.json({ error: loginToken }, { status: 401 });
      const headers = new Headers();
      const issuedSession = mode === 5 ? "x".repeat(4096) : encodedSession;
      headers.append(
        "Set-Cookie",
        `sd_session=${issuedSession}; Path=/; HttpOnly; Max-Age=3600`,
      );
      if (mode > 1)
        headers.append(
          "Set-Cookie",
          `sd_csrf=${encodedCsrf}; Path=${mode === 2 ? "/private" : "/"}; Max-Age=3600${mode === 3 ? "; Secure" : ""}`,
        );
      if (mode === 4)
        headers.append(
          "Set-Cookie",
          `sd_session=${encodedSession}; Path=/; HttpOnly; Max-Age=3600`,
        );
      return Response.json(
        {
          ok: true,
          authenticated: true,
          operatorId: "fixture-operator",
          role: "OPERATOR",
        },
        { headers },
      );
    },
  });
  try {
    await writeFile(cookieFile, validJar, { mode: 0o600 });
    for (mode = 0; mode <= 5; mode++) {
      const result = await invoke(
        ["login", "--origin", server.url.origin, "--cookie-jar", cookieFile],
        loginToken,
        sessionCommand,
      );
      expect(result.code, `login rejection case ${mode + 1}`).toBe(1);
      expect(result.stdout.length).toBe(0);
      expect((await readFile(cookieFile, "utf8")) === validJar).toBe(true);
    }
  } finally {
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test("status command sends the session alone and reports signed-out state without altering its jar", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dashboard-session-test-"));
  const cookieFile = join(directory, "cookies.txt");
  let signedIn = true;
  let validRequests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (
        request.method === "GET" &&
        new URL(request.url).pathname === "/api/auth/me" &&
        request.headers.get("cookie") === `sd_session=${sessionValue}` &&
        !request.headers.has("x-csrf-token")
      )
        validRequests++;
      return Response.json(
        signedIn
          ? {
              authenticated: true,
              operatorId: "fixture-operator",
              role: "OPERATOR",
              session: sessionValue,
            }
          : { authenticated: false },
      );
    },
  });
  try {
    await writeFile(cookieFile, validJar, { mode: 0o600 });
    const args = [
      "status",
      "--origin",
      server.url.origin,
      "--cookie-jar",
      cookieFile,
    ];
    const authenticated = await invoke(args, "", sessionCommand);
    expect(authenticated.code).toBe(0);
    expect(
      authenticated.stdout.trim() ===
        JSON.stringify({
          authenticated: true,
          operatorId: "fixture-operator",
          role: "OPERATOR",
        }),
    ).toBe(true);
    signedIn = false;
    const signedOut = await invoke(args, "", sessionCommand);
    expect(signedOut.code).toBe(0);
    expect(signedOut.stdout.trim() === '{"authenticated":false}').toBe(true);
    expect(validRequests).toBe(2);
    expect((await readFile(cookieFile, "utf8")) === validJar).toBe(true);
  } finally {
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test("login rotates the default jar, status reads it and logout revokes its session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dashboard-session-test-"));
  const cookieFile = join(directory, ".local", "dashboard.cookies");
  const options = { cwd: directory, env: { DASHBOARD_TEST_TOKEN: loginToken } };
  const identity = {
    authenticated: true,
    operatorId: "fixture-operator",
    role: "OPERATOR",
  };
  const loginRequests: boolean[] = [];
  const statusRequests: boolean[] = [];
  let revoked = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/auth/logout") {
        if (
          request.method !== "POST" ||
          request.headers.get("cookie") !==
            `sd_session=${sessionValue}; sd_csrf=${csrfValue}` ||
          request.headers.get("x-csrf-token") !== csrfValue
        ) {
          return new Response(null, { status: 403 });
        }
        revoked = true;
        return Response.json({ ok: true, authenticated: false });
      }
      if (pathname === "/api/auth/me") {
        const initial = loginRequests.length === 0;
        statusRequests.push(
          request.method === "GET" &&
            !request.headers.has("x-csrf-token") &&
            request.headers.get("cookie") ===
              (initial ? null : `sd_session=${sessionValue}`),
        );
        return Response.json(
          initial || revoked ? { authenticated: false } : identity,
        );
      }
      const first = loginRequests.length === 0;
      const body: unknown = await request.json();
      loginRequests.push(
        request.method === "POST" &&
          pathname === "/api/auth/login" &&
          request.headers.get("cookie") ===
            (first ? null : `sd_session=${encodedSession}`) &&
          typeof body === "object" &&
          body !== null &&
          "token" in body &&
          body.token === loginToken,
      );
      return Response.json(
        { ok: true, ...identity },
        {
          headers: first
            ? loginCookies()
            : loginCookies(sessionValue, csrfValue),
        },
      );
    },
  });
  try {
    const originArgs = ["--origin", server.url.origin];
    const missingJar = await invoke(originArgs, "", command, options);
    expect(missingJar.code).toBe(2);
    const initial = await invoke(
      ["status", ...originArgs],
      "",
      sessionCommand,
      options,
    );
    expect(initial.code).toBe(0);
    expect(initial.stdout.trim() === '{"authenticated":false}').toBe(true);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await invoke(
        ["login", ...originArgs, "--token-env", "DASHBOARD_TEST_TOKEN"],
        "",
        sessionCommand,
        options,
      );
      expect(result.code).toBe(0);
      expect(result.stdout.trim() === JSON.stringify(identity)).toBe(true);
      const saved = await readFile(cookieFile, "utf8");
      expect(
        saved.includes(
          `\tsd_session\t${attempt === 0 ? encodedSession : sessionValue}\n`,
        ),
      ).toBe(true);
      expect(
        saved.includes(
          `\tsd_csrf\t${attempt === 0 ? encodedCsrf : csrfValue}\n`,
        ),
      ).toBe(true);
      if (attempt === 1)
        expect(
          saved.includes(encodedSession) || saved.includes(encodedCsrf),
        ).toBe(false);
      if (process.platform !== "win32")
        expect((await stat(cookieFile)).mode & 0o777).toBe(0o600);
    }
    const current = await invoke(["status"], "", sessionCommand, options);
    expect(current.code).toBe(0);
    expect(current.stdout.trim() === JSON.stringify(identity)).toBe(true);
    const emptyInput = await invoke(
      [...originArgs, "--cookie-jar", "-"],
      "",
      command,
      options,
    );
    expect(emptyInput.code).toBe(2);
    const invalidInput = await invoke(
      originArgs,
      "malformed fixture\n",
      command,
      options,
    );
    expect(invalidInput.code).toBe(2);
    expect(revoked).toBe(false);

    const unstamped = await invoke([], validJar, command, options);
    expect(unstamped.code).toBe(2);
    expect(unstamped.stderr).toContain("--origin");
    expect(revoked).toBe(false);
    const logout = await invoke([], "", command, options);
    expect(logout.code).toBe(0);
    expect(logout.stdout.trim()).toBe('{"authenticated":false}');
    const afterLogout = await invoke(["status"], "", sessionCommand, options);
    expect(afterLogout.code).toBe(0);
    expect(afterLogout.stdout.trim()).toBe('{"authenticated":false}');
    expect(loginRequests).toEqual([true, true]);
    expect(statusRequests).toEqual([true, true, true]);
  } finally {
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});
