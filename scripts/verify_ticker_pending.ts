/** One opt-in live comparison, without publishing, persisting or dispatching. */
import { fetchBetReportRows } from "./fetch-bet-tally.ts";
import { fetchLiveBetTicker } from "../lib/f402_live_ticker.ts";
import {
  fetchLivePending,
  REPORT_PENDING_OPERATION,
} from "../lib/f402_live_pending.ts";
import { BET_TICKER_OPERATION } from "../lib/live_wagers.ts";
import { resolvePullBaseUrl } from "../lib/f402_readonly_puller.ts";
import {
  fetchF402Pending,
  validateF402Token,
} from "../lib/f402_pending_fetch.ts";
import { createF402ReplayTransport } from "../lib/f402_replay_transport.ts";
import { readF402Session } from "../lib/f402_session.ts";
import { firstF402AgentId } from "../lib/f402_agent_id.ts";
import { requireManagerSession } from "../lib/manager_session.ts";
import {
  F402_KEYCHAIN_NAMES,
  readSecretCanonicalThenLegacy,
} from "../lib/secrets.ts";
import { verifyTickerPending } from "../lib/ticker_reconciliation.ts";

// The live readers predate the shared portal origin. Keep all three reads on
// the same validated session host, retaining only their read-only paths.
export function tickerProofEndpoints(env: Record<string, string | undefined>) {
  const baseUrl = resolvePullBaseUrl(undefined, env);
  return {
    baseUrl,
    endpoint(url: string) {
      const { pathname } = new URL(url);
      if (
        pathname !== BET_TICKER_OPERATION &&
        pathname !== REPORT_PENDING_OPERATION &&
        pathname !== "/cloud/api/Manager/getPending"
      )
        throw new Error("ERR_TICKER_ENDPOINT");
      return baseUrl + pathname;
    },
  };
}

async function liveComparison() {
  // A configured replay proxy may serve an old sample. Do not label it live or
  // bypass the operator's routing policy.
  if (Bun.env.F402_REPLAY_PROXY_URL?.trim())
    return {
      ok: false,
      mode: "read-only",
      verified: null,
      internalBlob: null,
      stage: "session",
      reason: "replay_proxy",
    } as const;
  const portal = tickerProofEndpoints(Bun.env);
  const session = readF402Session();
  const token = validateF402Token(session?.authorizationHeader ?? "");
  const agent =
    firstF402AgentId(Bun.env.F402_AGENT_ID) ??
    firstF402AgentId(
      await readSecretCanonicalThenLegacy(F402_KEYCHAIN_NAMES.agentId),
    );
  if (!session || !token || !agent) throw new Error("ERR_TICKER_SESSION");
  const manager = await requireManagerSession();
  const transport = await createF402ReplayTransport({
    remintOn401: false,
    readSession: () => session,
  });
  try {
    const fetchImpl = (url: string, init: RequestInit) =>
      transport.fetch(portal.endpoint(url), { ...init, redirect: "manual" });
    const summary = await verifyTickerPending({
      async ticker() {
        const result = await fetchLiveBetTicker({
          agentId: agent,
          session,
          fetchImpl,
        });
        if (!result.ok || result.rawRowCount !== result.rows.length)
          throw new Error("ERR_TICKER_READ");
        return result.rows;
      },
      bets(fromEpochSec, toEpochSec) {
        return fetchBetReportRows({
          fromEpochSec,
          toEpochSec,
          cookieHeader: manager.cookieHeader,
          sessionGate: manager.sessionGate ?? "",
          dateFilterBy: "logTime",
          timeoutMs: 15000,
        });
      },
      async manager(fromMs) {
        const result = await fetchF402Pending({
          token,
          agentId: agent,
          agentOwner: agent,
          date: new Date(fromMs).toLocaleDateString("en-CA", {
            timeZone: "America/Chicago",
          }),
          baseUrl: portal.baseUrl,
          fetchImpl,
        });
        return result.legs;
      },
      async report(customer) {
        const result = await fetchLivePending({
          customers: [customer],
          requireRawReport: true,
          session,
          fetchImpl,
          timeoutMs: 5000,
        });
        if (!result.ok || result.partial || result.customersAttempted !== 1)
          throw new Error("ERR_PENDING_READ");
        return result.rows;
      },
    });
    return { ...summary, source: "live" };
  } finally {
    await transport.close();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== "--live") {
    console.log(
      "Usage: bun run verify:ticker-pending --live\nChecks the ticker, GSLive bets, both pending reports and internal wager blobs. Outputs counts only.",
    );
    process.exitCode = args.length === 1 && args[0] === "--help" ? 0 : 2;
  } else {
    const result = await liveComparison().catch(() => ({
      ok: false,
      mode: "read-only",
      verified: null,
      internalBlob: null,
      stage: "session",
      reason: "unavailable",
    }));
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  }
}
