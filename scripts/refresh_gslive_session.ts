#!/usr/bin/env bun
/** Dedicated launchd job for the two manager reports. No scheduler or delivery hooks. */
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { mintGsid } from "../lib/gslive_auto_session.ts";
import {
  type ActiveManagerSession,
  requireManagerSession,
  writeManagerSessionGate,
} from "../lib/manager_session.ts";
import { getSecretBounded } from "../lib/secrets.ts";
import { isRecord } from "../lib/shared_primitives.ts";
import {
  bootstrapGanchrowSession,
  buildBetReportPayload,
  fetchBetReportRowsFromPayload,
} from "./fetch-bet-tally.ts";
import { openReportsBucket } from "./publish_report_feeds.ts";
import { refreshGsliveRollups } from "./refresh_gslive_rollups.ts";

const minute = 60000;
interface SessionHistory {
  lastSuccessAt: string | null;
  lastPublishedAt: string | null;
}
export interface SessionReceipt extends SessionHistory {
  schemaVersion: 1;
  checkedAt: string;
  status: "active" | "login_required" | "unavailable";
  httpStatus: number | null;
  renewal: "verified" | "renewed" | "manual_required" | "retry_later";
  feeds: "verified" | "pending" | "failed";
  nextCheckAt: string;
}

interface SessionOperations {
  readSession(): Promise<ActiveManagerSession>;
  exchangeGate(session: ActiveManagerSession): Promise<string>;
  saveGate(gate: string): Promise<void>;
  reserveLogin(): Promise<boolean>;
  signIn(): Promise<void>;
  clearPause(): Promise<void>;
  readReport: typeof fetchBetReportRowsFromPayload;
  publish(query: Parameters<typeof refreshGsliveRollups>[1]): Promise<void>;
  now(): number;
}

export class SessionDenied extends Error {
  constructor(
    readonly status: number,
    readonly expired: boolean,
  ) {
    super("ERR_MANAGER_AUTH");
  }
}

/** Only a recognized application expiry can authorize an automatic sign-in. */
export async function checkManagerResponse(response: Response) {
  if (
    response.status === 401 ||
    response.status === 403 ||
    response.headers.get("cf-mitigated") === "challenge"
  ) {
    const challenge = response.headers.get("cf-mitigated") === "challenge";
    const failure: unknown = challenge
      ? null
      : await response.json().catch(() => null);
    const expired =
      isRecord(failure) &&
      failure.e === 1 &&
      (failure.d === "Please login to your account" ||
        failure.d === "Could not log in");
    throw new SessionDenied(response.status, expired);
  }
  return response;
}

export async function refreshManagerReports(
  ops: SessionOperations,
  history: SessionHistory,
  dryRun = false,
): Promise<SessionReceipt> {
  let lastSuccessAt = history.lastSuccessAt;
  let lastPublishedAt = history.lastPublishedAt;
  let httpStatus: number | null = null;
  let renewed = false;
  const finish = (
    status: SessionReceipt["status"],
    renewal: SessionReceipt["renewal"],
    feeds: SessionReceipt["feeds"],
  ): SessionReceipt => {
    const at = ops.now();
    return {
      schemaVersion: 1,
      checkedAt: new Date(at).toISOString(),
      status,
      httpStatus,
      renewal,
      lastSuccessAt,
      lastPublishedAt,
      feeds,
      nextCheckAt: new Date(at + 5 * minute).toISOString(),
    };
  };
  const denied = () => finish("login_required", "manual_required", "pending");
  const unavailable = () => finish("unavailable", "retry_later", "pending");
  async function verify(session: ActiveManagerSession) {
    const to = Math.floor(ops.now() / 1000);
    try {
      await ops.readReport({
        cookieHeader: session.cookieHeader,
        sessionGate: session.sessionGate,
        payload: buildBetReportPayload({
          fromEpochSec: to - 3600,
          toEpochSec: to,
          dateFilterBy: "calcTime",
        }),
        timeoutMs: 20000,
      });
      httpStatus = 200;
      return true;
    } catch (error) {
      if (!(error instanceof SessionDenied)) throw error;
      httpStatus = error.status;
      if (!error.expired) throw error;
      return false;
    }
  }
  try {
    let session = await ops.readSession();
    if (!(await verify(session))) {
      if (dryRun) return denied();
      let gate: string | null = null;
      try {
        gate = await ops.exchangeGate(session);
      } catch (error) {
        if (!(error instanceof SessionDenied && error.expired)) throw error;
      }
      if (gate) {
        session = { ...session, sessionGate: gate };
        if (!(await verify(session))) return denied();
        await ops.saveGate(gate);
      } else {
        // Write the pause before the sign-in request. Even a crash cannot loop on credentials.
        if (session.source !== "keychain" || !(await ops.reserveLogin()))
          return denied();
        try {
          await ops.signIn();
          session = await ops.readSession();
          if (!(await verify(session))) return denied();
        } catch {
          // ignore: failed sign-in stays paused and reports login_required without exposing credentials.
          return denied();
        }
      }
      renewed = true;
    }
    lastSuccessAt = new Date(ops.now()).toISOString();
    const renewal = renewed ? "renewed" : "verified";
    if (dryRun) return finish("active", renewal, "pending");
    await ops.clearPause();
    if (
      !renewed &&
      lastPublishedAt &&
      ops.now() - Date.parse(lastPublishedAt) < 15 * minute
    )
      return finish("active", renewal, "verified");
    try {
      await ops.publish((payload) =>
        ops.readReport({
          cookieHeader: session.cookieHeader,
          sessionGate: session.sessionGate,
          payload,
          timeoutMs: 60000,
        }),
      );
      lastPublishedAt = new Date(ops.now()).toISOString();
      return finish("active", renewal, "verified");
    } catch (error) {
      if (error instanceof SessionDenied) {
        httpStatus = error.status;
        return finish("login_required", "manual_required", "failed");
      }
      return finish("active", renewal, "failed");
    }
  } catch (error) {
    if (error instanceof SessionDenied) return denied();
    return unavailable();
  }
}

const directFetch = Object.assign(
  async (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
    fetch(url, { ...init, redirect: "manual", proxy: false }),
  { preconnect: fetch.preconnect },
);
const readManager = async (url: string, init: RequestInit) =>
  checkManagerResponse(await directFetch(url, init));

function verifiedTime(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    !Number.isFinite(Date.parse(value)) ||
    Date.parse(value) > Date.now()
  )
    return null;
  return new Date(value).toISOString() === value ? value : null;
}

async function readHistory(filename: string): Promise<SessionHistory> {
  try {
    const value: unknown = JSON.parse(await readFile(filename, "utf8"));
    if (isRecord(value) && value.schemaVersion === 1)
      return {
        lastSuccessAt: verifiedTime(value.lastSuccessAt),
        lastPublishedAt: verifiedTime(value.lastPublishedAt),
      };
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
  }
  return { lastSuccessAt: null, lastPublishedAt: null };
}

export function createLoginPause(directory: string) {
  const filename = join(directory, "gslive-login.paused");
  return {
    async reserveLogin() {
      try {
        await writeFile(filename, "Awaiting verified report access\n", {
          mode: 0o600,
          flag: "wx",
        });
        return true;
      } catch (error) {
        if (isRecord(error) && error.code === "EEXIST") return false;
        throw error;
      }
    },
    async clearPause() {
      try {
        await unlink(filename);
      } catch (error) {
        if (!isRecord(error) || error.code !== "ENOENT") throw error;
      }
    },
  };
}

async function runSessionCheck(mode: string) {
  const directory = join(homedir(), ".local/state/sportsdesk");
  const filename = join(directory, "gslive-session-health.json");
  const dryRun = mode === "--dry-run";
  const pause = createLoginPause(directory);
  if (!dryRun) await mkdir(directory, { recursive: true, mode: 0o700 });
  if (mode === "--pause-login") await pause.reserveLogin();
  const receipt = await refreshManagerReports(
    {
      ...pause,
      now: Date.now,
      readSession: () =>
        requireManagerSession(
          { HOME: homedir() },
          {
            get: (options) => getSecretBounded(Bun.secrets, options, 5000),
          },
        ),
      readReport: (input) =>
        fetchBetReportRowsFromPayload({ ...input, fetchImpl: readManager }),
      exchangeGate: ({ cookieHeader }) =>
        bootstrapGanchrowSession({ cookieHeader, fetchImpl: readManager }),
      saveGate: writeManagerSessionGate,
      async signIn() {
        await mintGsid(directFetch, {
          get: (name) =>
            getSecretBounded(
              Bun.secrets,
              { service: "com.bookdeskops.sportsdesk", name },
              5000,
            ),
        });
      },
      async publish(query) {
        const result = await refreshGsliveRollups(
          await openReportsBucket(),
          query,
          true,
        );
        if (
          result.objects.length !== 3 ||
          !result.objects.every((item) => item.verified)
        )
          throw new Error("ERR_REPORT_VERIFICATION");
      },
    },
    await readHistory(filename),
    dryRun,
  );
  const line = JSON.stringify(receipt);
  if (!dryRun) {
    const temp = filename + "." + crypto.randomUUID();
    await writeFile(temp, line + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, filename);
  }
  console.log(line);
  if (receipt.status !== "active" || receipt.feeds === "failed")
    process.exitCode = 1;
}

if (import.meta.main) {
  try {
    const [mode, ...extra] = Bun.argv.slice(2);
    if (mode === "--help")
      console.log(
        "Usage: refresh_gslive_session.ts --dry-run | --scheduled | --pause-login",
      );
    else if (
      extra.length ||
      !mode ||
      !["--dry-run", "--scheduled", "--pause-login"].includes(mode)
    )
      throw new Error("ERR_ARGUMENTS");
    else await runSessionCheck(mode);
  } catch {
    console.error(JSON.stringify({ code: "ERR_MANAGER_SESSION_CHECK" }));
    process.exitCode = 1;
  }
}
