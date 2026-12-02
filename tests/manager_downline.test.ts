/**
 * Issue #304: the Manager Tools `agent` filter is exact-match only and does not roll up
 * sub-agents, so agent-scoped pulls resolve the downline explicitly. Synthetic codes only.
 */
import { describe, expect, test } from "bun:test";

import {
  DownlineSourceError,
  createDownlineResolver,
  downlineJsonFileLoader,
  planDownlineBetReportQueries,
} from "../lib/manager_downline.ts";
import { SYNTHETIC_DOWNLINE_PATH } from "./helpers/synthetic_watchlist.ts";

interface SyntheticBet {
  readonly betId: string;
  readonly agent: string;
}

/** Synthetic bets: two direct on parent-office children, one on a grandchild, one outside. */
const BETS: readonly SyntheticBet[] = [
  { betId: "SYNTH_BET_1", agent: "SYNTH_AGENT_A" },
  { betId: "SYNTH_BET_2", agent: "SYNTH_AGENT_B" },
  { betId: "SYNTH_BET_3", agent: "SYNTH_AGENT_A1" },
  { betId: "SYNTH_BET_4", agent: "SYNTH_AGENT_C" },
];

/** Stand-in for Manager Tools getBetReport: `agent` matches ONE exact code, no roll-up. */
function exactAgentBetReport(payload: {
  readonly agent: string;
}): readonly SyntheticBet[] {
  return payload.agent === ""
    ? BETS
    : BETS.filter((bet) => bet.agent === payload.agent);
}

describe("exact agent filter", () => {
  test("an exact parent code does not include sub-agent bets", () => {
    expect(exactAgentBetReport({ agent: "SYNTH_MASTER" })).toEqual([]);
    expect(
      exactAgentBetReport({ agent: "SYNTH_AGENT_A" }).map((bet) => bet.betId),
    ).toEqual(["SYNTH_BET_1"]);
  });

  test("downline expansion issues one explicit query per resolved agent code", async () => {
    const resolver = createDownlineResolver({
      loader: downlineJsonFileLoader(SYNTHETIC_DOWNLINE_PATH),
    });
    const queries = await planDownlineBetReportQueries(
      "synth_master",
      resolver,
      { fromEpochSec: 10, toEpochSec: 20 },
    );
    expect(queries.map((query) => query.agentCode)).toEqual([
      "SYNTH_MASTER",
      "SYNTH_AGENT_A",
      "SYNTH_AGENT_A1",
      "SYNTH_AGENT_B",
    ]);
    for (const query of queries) {
      expect(query.payload.agent).toBe(query.agentCode);
      expect(query.payload.action).toBe("getBetReport");
      expect(query.payload.sId).toBe("");
      expect(query.payload.period).toBeNull();
      expect(query.payload.from).toBe(10);
      expect(query.payload.to).toBe(20);
    }
    const betIds = queries.flatMap((query) =>
      exactAgentBetReport(query.payload).map((bet) => bet.betId),
    );
    expect(betIds.sort()).toEqual([
      "SYNTH_BET_1",
      "SYNTH_BET_2",
      "SYNTH_BET_3",
    ]);
    expect(betIds).not.toContain("SYNTH_BET_4");
  });
});

describe("downline resolver", () => {
  test("descendants only, sorted, cycle-safe", async () => {
    const resolver = createDownlineResolver({
      loader: () => [
        { agentCode: "SYNTH_P", parentAgentCode: null },
        { agentCode: "SYNTH_Y", parentAgentCode: "SYNTH_P" },
        { agentCode: "SYNTH_X", parentAgentCode: "SYNTH_Y" },
        { agentCode: "SYNTH_Z", parentAgentCode: "SYNTH_X" },
        { agentCode: "SYNTH_Q", parentAgentCode: "SYNTH_Z" },
      ],
    });
    expect(await resolver.resolve("SYNTH_P", { includeParent: false })).toEqual(
      ["SYNTH_Q", "SYNTH_X", "SYNTH_Y", "SYNTH_Z"],
    );
    expect(await resolver.resolve("SYNTH_Q")).toEqual(["SYNTH_Q"]);

    const cyclic = createDownlineResolver({
      loader: () => [
        { agentCode: "SYNTH_A", parentAgentCode: "SYNTH_B" },
        { agentCode: "SYNTH_B", parentAgentCode: "SYNTH_A" },
      ],
    });
    expect(await cyclic.resolve("SYNTH_A")).toEqual(["SYNTH_A", "SYNTH_B"]);
  });

  test("caches with a timestamp, reloads only when stale or invalidated", async () => {
    let nowMs = Date.parse("2026-12-02T09:00:00.000Z");
    let loads = 0;
    const resolver = createDownlineResolver({
      loader: () => {
        loads += 1;
        return { agents: [{ agentCode: "SYNTH_P", parentAgentCode: null }] };
      },
      ttlMs: 30_000,
      now: () => nowMs,
    });
    const [first, concurrent] = await Promise.all([
      resolver.snapshot(),
      resolver.snapshot(),
    ]);
    expect(loads).toBe(1);
    expect(concurrent).toBe(first);
    expect(first.fetchedAt).toBe("2026-12-02T09:00:00.000Z");
    expect(first.cachedAtMs).toBe(nowMs);
    nowMs += 29_999;
    await resolver.resolve("SYNTH_P");
    expect(loads).toBe(1);
    nowMs += 1;
    await resolver.resolve("SYNTH_P");
    expect(loads).toBe(2);
    resolver.invalidate();
    await resolver.snapshot();
    expect(loads).toBe(3);
  });

  test("named errors for missing, invalid or unknown sources", async () => {
    const reason = async (promise: Promise<unknown>): Promise<string> => {
      try {
        await promise;
      } catch (error) {
        expect(error).toBeInstanceOf(DownlineSourceError);
        return (error as DownlineSourceError).reason;
      }
      throw new Error("expected DownlineSourceError");
    };
    expect(
      await reason(
        createDownlineResolver({
          loader: downlineJsonFileLoader("/nonexistent/sdo-304-downline.json"),
        }).snapshot(),
      ),
    ).toBe("unreadable");
    expect(
      await reason(createDownlineResolver({ loader: () => [] }).snapshot()),
    ).toBe("invalid_shape");
    expect(
      await reason(
        createDownlineResolver({
          loader: () => [
            { agentCode: "SYNTH_P", parentAgentCode: null },
            { agentCode: "synth_p", parentAgentCode: null },
          ],
        }).snapshot(),
      ),
    ).toBe("invalid_shape");
    expect(
      await reason(
        createDownlineResolver({
          loader: () => {
            throw new Error("lookup offline");
          },
        }).snapshot(),
      ),
    ).toBe("loader_failed");
    const resolver = createDownlineResolver({
      loader: downlineJsonFileLoader(SYNTHETIC_DOWNLINE_PATH),
    });
    expect(await reason(resolver.resolve("SYNTH_NOT_THERE"))).toBe(
      "unknown_agent",
    );
  });
});
