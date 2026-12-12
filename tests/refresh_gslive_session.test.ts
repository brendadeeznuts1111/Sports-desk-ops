import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractBetRows } from "../scripts/fetch-bet-tally.ts";
import {
  checkManagerResponse,
  createLoginPause,
  refreshManagerReports,
  SessionDenied,
} from "../scripts/refresh_gslive_session.ts";

const start = Date.parse("2026-12-11T10:00:00Z");
const previous = { lastSuccessAt: null, lastPublishedAt: null };
type Operations = Parameters<typeof refreshManagerReports>[0];

function scenario() {
  const calls: string[] = [];
  let ready = false;
  const ops: Operations = {
    now: () => start,
    async readSession() {
      calls.push("load");
      return {
        source: "keychain",
        cookieHeader: "fixture-only",
        sessionGate: "test",
      };
    },
    async exchangeGate() {
      calls.push("exchange");
      throw new SessionDenied(403, true);
    },
    async saveGate() {
      calls.push("save");
    },
    async reserveLogin() {
      calls.push("reserve");
      return true;
    },
    async signIn() {
      calls.push("login");
      ready = true;
    },
    async clearPause() {
      calls.push("clear");
    },
    async readReport() {
      calls.push("report");
      if (!ready) throw new SessionDenied(401, true);
      return [];
    },
    async publish() {
      calls.push("publish");
    },
  };
  return { ops, calls };
}

test("a dry run only checks current report access", async () => {
  const { ops, calls } = scenario();
  const result = await refreshManagerReports(ops, previous, true);
  expect(result.status).toBe("login_required");
  expect(result.httpStatus).toBe(401);
  expect(calls).toEqual(["load", "report"]);
});

test("renew an expired Keychain session once and verify before publication", async () => {
  const { ops, calls } = scenario();
  const receipt = await refreshManagerReports(ops, previous);
  expect(calls).toEqual([
    "load",
    "report",
    "exchange",
    "reserve",
    "login",
    "load",
    "report",
    "clear",
    "publish",
  ]);
  expect(receipt).toMatchObject({
    status: "active",
    httpStatus: 200,
    renewal: "renewed",
    feeds: "verified",
    lastPublishedAt: new Date(start).toISOString(),
  });
  expect(Object.keys(receipt)).toHaveLength(9);
  expect(JSON.stringify(receipt)).not.toContain("fixture-only");
  calls.length = 0;
  ops.now = () => start + 300000;
  expect((await refreshManagerReports(ops, receipt)).renewal).toBe("verified");
  expect(calls).toEqual(["load", "report", "clear"]);
  ops.now = () => start + 900000;
  await refreshManagerReports(ops, receipt);
  expect(calls.at(-1)).toBe("publish");
});

test("persist the exchanged gate only after a full report succeeds", async () => {
  const { ops, calls } = scenario();
  ops.exchangeGate = async () => "fresh";
  ops.readReport = async ({ sessionGate }) => {
    if (sessionGate !== "fresh") throw new SessionDenied(401, true);
    return [];
  };
  expect((await refreshManagerReports(ops, previous)).renewal).toBe("renewed");
  expect(calls).toEqual(["load", "save", "clear", "publish"]);
  calls.length = 0;
  ops.readReport = async () => {
    throw new SessionDenied(401, true);
  };
  expect((await refreshManagerReports(ops, previous)).status).toBe(
    "login_required",
  );
  expect(calls).toEqual(["load"]);
});

test("a rejected sign-in stays paused across processes until a real report succeeds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "manager-test-"));
  try {
    const { ops, calls } = scenario();
    ops.signIn = async () => {
      calls.push("login");
      throw new Error("private fixture");
    };
    const run = () =>
      refreshManagerReports({ ...ops, ...createLoginPause(dir) }, previous);
    expect((await run()).status).toBe("login_required");
    expect((await stat(join(dir, "gslive-login.paused"))).mode & 0o777).toBe(
      0o600,
    );
    expect((await run()).status).toBe("login_required");
    expect(calls.filter((s) => s === "login")).toHaveLength(1);
    expect(calls).not.toContain("publish");
    ops.readReport = async () => [];
    expect((await run()).feeds).toBe("verified");
    expect(await createLoginPause(dir).reserveLogin()).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unexpected responses, connectivity failures and challenges never initiate a login", async () => {
  const { ops, calls } = scenario();
  for (const error of [new Error("timeout"), new SessionDenied(403, false)]) {
    ops.readReport = async () => {
      throw error;
    };
    expect((await refreshManagerReports(ops, previous)).status).not.toBe(
      "active",
    );
  }
  expect(calls).toEqual(["load", "load"]);
  const body = { e: 1, d: "Please login to your account", r: [] };
  expect(() => extractBetRows({ ...body, bets: [] })).toThrow("error envelope");
  await expect(
    checkManagerResponse(Response.json(body, { status: 401 })),
  ).rejects.toMatchObject({ expired: true });
  await expect(
    checkManagerResponse(
      Response.json(body, {
        status: 403,
        headers: { "cf-mitigated": "challenge" },
      }),
    ),
  ).rejects.toMatchObject({ expired: false });
  await expect(
    checkManagerResponse(new Response("<html>", { status: 403 })),
  ).rejects.toMatchObject({ expired: false });
});

test("feed failure never advances last publication and mid-run expiry revokes active status", async () => {
  const { ops } = scenario();
  const history = {
    lastSuccessAt: null,
    lastPublishedAt: new Date(start - 3600000).toISOString(),
  };
  ops.readReport = async () => [];
  ops.publish = async () => {
    throw new Error("readback");
  };
  expect(await refreshManagerReports(ops, history)).toMatchObject({
    status: "active",
    feeds: "failed",
    lastPublishedAt: history.lastPublishedAt,
  });
  ops.publish = async () => {
    throw new SessionDenied(401, true);
  };
  expect(await refreshManagerReports(ops, history)).toMatchObject({
    status: "login_required",
    httpStatus: 401,
    feeds: "failed",
    lastPublishedAt: history.lastPublishedAt,
  });
});
