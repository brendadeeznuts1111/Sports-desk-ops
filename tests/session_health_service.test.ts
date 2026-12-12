import { expect, test } from "bun:test";
import {
  classifyManagerReceipt,
  probeReplaySession,
  SessionHealthService,
} from "../lib/session_health_service.ts";
const now = Date.parse("2026-12-12T12:00:00Z");
test("receipt proof rejects stale, future and failed observations", () => {
  const receipt = {
    schemaVersion: 1,
    checkedAt: new Date(now).toISOString(),
    lastSuccessAt: new Date(now).toISOString(),
    status: "active",
    httpStatus: 200,
  };
  expect(classifyManagerReceipt(receipt, now).status).toBe("ok");
  expect(classifyManagerReceipt(receipt, now + 600001).status).toBe(
    "unverified",
  );
  expect(classifyManagerReceipt(receipt, now - 1).status).toBe("unverified");
  expect(
    classifyManagerReceipt({ ...receipt, status: "login_required" }, now)
      .status,
  ).toBe("expired");
});
test("replay proof requires matching account response and closes transport", async () => {
  for (const [body, status, expected] of [
    [{ accountInfo: { Login: "FIXTURE", AgentType: "A" } }, 200, "ok"],
    [{ error: "denied" }, 200, "unverified"],
    [{ accountInfo: { Login: "OTHER", AgentType: "A" } }, 200, "unverified"],
    [{}, 401, "expired"],
  ] as const) {
    let closed = false;
    const result = await probeReplaySession({
      agent: "FIXTURE",
      env: { F402_BASE_URL: "https://www.fantasy402.net" },
      hasSession: () => true,
      now: () => now,
      transport: async () => ({
        label: "session-file",
        fetch: async (_url, init) => {
          expect(init.method).toBe("POST");
          return Response.json(body, { status });
        },
        close: async () => {
          closed = true;
        },
      }),
    });
    expect(result.status).toBe(expected);
    expect(closed).toBe(true);
    expect(JSON.stringify(result)).not.toContain("FIXTURE");
  }
});
test("session health uses the renewal base URL and refuses host drift before replay", async () => {
  const net = "https://www.fantasy402.net";
  const com = "https://www.fantasy402.com";
  for (const [env, expected] of [
    [{ F402_BASE_URL: net + "/" }, net],
    [{ F402_BASE_URL: com, F402_PROBE_HOST: com + "/" }, com],
    [{ F402_BASE_URL: net, F402_PROBE_HOST: com }, null],
    [{ F402_BASE_URL: com, F402_PROBE_HOST: net }, null],
    [{ F402_BASE_URL: net + ".invalid" }, null],
    [{ F402_PROBE_HOST: net }, null],
    [{}, null],
  ] as const) {
    const urls: string[] = [];
    let opened = false;
    const result = await probeReplaySession({
      agent: "FIXTURE",
      env,
      hasSession: () => true,
      transport: async () => {
        opened = true;
        return {
          label: "session-file",
          fetch: async (url) => {
            urls.push(String(url));
            return Response.json({
              accountInfo: { Login: "FIXTURE", AgentType: "A" },
            });
          },
          close: async () => {},
        };
      },
    });
    expect(urls).toEqual(
      expected ? [expected + "/cloud/api/Manager/getAccountInfoOwner"] : [],
    );
    expect(opened).toBe(expected !== null);
    expect(result.status).toBe(expected ? "ok" : "unverified");
  }
});

test("health returns immediately while refresh is pending and rejects other routes", async () => {
  let release!: (value: ReturnType<typeof classifyManagerReceipt>) => void;
  let calls = 0;
  const probe = () => {
    calls++;
    return new Promise<ReturnType<typeof classifyManagerReceipt>>((resolve) => {
      release = resolve;
    });
  };
  const service = new SessionHealthService(
    { f402: probe, gslive: async () => classifyManagerReceipt(null, now) },
    () => now,
  );
  const response = service.fetch(new Request("http://localhost/health"));
  expect(await response.json()).toMatchObject({
    checks: { auth: { f402: { status: "unverified" } } },
  });
  service.fetch(new Request("http://localhost/health"));
  await Promise.resolve();
  expect(calls).toBe(1);
  release(classifyManagerReceipt(null, now));
  await service.refresh();
  expect(
    service.fetch(new Request("http://localhost/health", { method: "POST" }))
      .status,
  ).toBe(405);
  expect(service.fetch(new Request("http://localhost/")).status).toBe(404);
});

test("receipt filesystem boundary rejects symlinks, broad permissions and malformed JSON", async () => {
  const { mkdtemp, writeFile, symlink, chmod, rm } =
    await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { readManagerReceipt } =
    await import("../lib/session_health_service.ts");
  const directory = await mkdtemp(join(tmpdir(), "health-receipt-"));
  const filename = join(directory, "receipt.json");
  try {
    const timestamp = new Date().toISOString();
    await writeFile(
      filename,
      JSON.stringify({
        schemaVersion: 1,
        checkedAt: timestamp,
        lastSuccessAt: timestamp,
        status: "active",
        httpStatus: 200,
      }),
      { mode: 0o600 },
    );
    expect((await readManagerReceipt(filename)).status).toBe("ok");
    await symlink(filename, join(directory, "link.json"));
    expect(
      (await readManagerReceipt(join(directory, "link.json"))).status,
    ).not.toBe("ok");
    await chmod(filename, 0o644);
    expect((await readManagerReceipt(filename)).status).toBe("unverified");
    await chmod(filename, 0o600);
    await writeFile(filename, "invalid");
    expect((await readManagerReceipt(filename)).status).not.toBe("ok");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a successful receipt requires HTTP success and a nonfuture success time", () => {
  const receipt = {
    schemaVersion: 1,
    status: "active",
    checkedAt: new Date(now).toISOString(),
    lastSuccessAt: new Date(now).toISOString(),
  };
  expect(classifyManagerReceipt(receipt, now).status).toBe("unverified");
  expect(
    classifyManagerReceipt({ ...receipt, httpStatus: 401 }, now).status,
  ).toBe("unverified");
  expect(
    classifyManagerReceipt(
      {
        ...receipt,
        httpStatus: 200,
        lastSuccessAt: new Date(now + 1).toISOString(),
      },
      now,
    ).status,
  ).toBe("unverified");
});

test("expired cached evidence cannot leak through a failed refresh", async () => {
  let clock = now;
  const status = classifyManagerReceipt(
    {
      schemaVersion: 1,
      checkedAt: new Date(now).toISOString(),
      lastSuccessAt: new Date(now).toISOString(),
      status: "active",
      httpStatus: 200,
    },
    clock,
  );
  const service = new SessionHealthService(
    {
      async f402() {
        if (clock > now) throw new Error("private provider error");
        return status;
      },
      async gslive() {
        return status;
      },
    },
    () => clock,
  );
  const read = () => service.fetch(new Request("http://localhost/health"));
  await service.refresh();
  expect(read().headers.get("cache-control")).toBe("no-store");
  expect(await read().json()).toMatchObject({
    checks: { auth: { f402: { status: "ok" } } },
  });
  clock += 120001;
  expect(await read().json()).toMatchObject({
    checks: { auth: { f402: { status: "unverified" } } },
  });
  await service.refresh();
  const body = await read().text();
  expect(body).not.toContain("private provider error");
  expect(JSON.parse(body)).toMatchObject({
    checks: {
      auth: { f402: { status: "unverified" }, gslive: { status: "ok" } },
    },
  });
  clock += 600000;
  await service.refresh();
  expect(await read().json()).toMatchObject({
    checks: { auth: { gslive: { status: "unverified" } } },
  });
});
