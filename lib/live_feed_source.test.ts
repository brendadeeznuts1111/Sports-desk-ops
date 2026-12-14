import { describe, expect, test } from "bun:test";
import { fetchLiveFeedObject, inspectR2Report } from "./live_feed_source.ts";
import { buildGsliveTallyRollup } from "./gslive_tally_rollup.ts";

describe("report coverage integrity", () => {
  test("invalid live flags and conflicting completion signals cannot verify a report", () => {
    for (const doc of [
      { games: [], _meta: { complete: true, live: "false" } },
      { games: [{ ticketNumber: "1" }], complete: true, partial: true },
      {
        games: [{ ticketNumber: "1" }],
        complete: true,
        _meta: { totalCount: 2 },
      },
      {
        games: [{ ticketNumber: "1" }],
        complete: true,
        _meta: { complete: false },
      },
    ]) {
      expect(inspectR2Report("live-bets/latest.json", doc)).toMatchObject({
        presence: { status: "UNAVAILABLE" },
        complete: null,
        totalCount: null,
      });
    }
  });

  test("counts only accepted tally legs and rejects an entirely malformed capture", async () => {
    const key = "gslive-tally/day/rollup.json";
    const valid = {
      betGroupId: "2",
      ticketNumber: "7",
      type: "0",
      state: "1",
      bet: "1.00",
    };
    const mixed = await buildGsliveTallyRollup({
      from: 100,
      to: 200,
      bets: [{}, valid],
    });
    expect(inspectR2Report(key, mixed)).toMatchObject({
      presence: { status: "VERIFIED_DATA", recordCount: 1 },
      complete: false,
    });
    const rejected = await buildGsliveTallyRollup({
      from: 100,
      to: 200,
      bets: [{}],
    });
    for (const doc of [
      rejected,
      { ...mixed, _meta: { complete: true } },
      { ...mixed, malformedRowCount: -1 },
      { ...mixed, totals: { ...mixed.totals, legCount: 2 } },
      { ...mixed, totals: { ...mixed.totals, ticketCount: 2 } },
    ])
      expect(inspectR2Report(key, doc).presence.status).toBe("UNAVAILABLE");
  });

  test("state counts allow overlapping and unidentified tickets but reject impossible counts", () => {
    const key = "wagers-by-state/latest.json";
    const report = (wagers: number | null, first: number | null) => ({
      kind: "gslive-wagers",
      totals: { legs: 2, wagers },
      states: [
        { legs: 1, wagers: first },
        { legs: 1, wagers: 1 },
      ],
    });
    for (const doc of [report(1, 1), report(null, null)]) {
      expect(inspectR2Report(key, doc).presence.status).toBe("VERIFIED_DATA");
    }
    for (const doc of [
      report(3, 1),
      report(2, 2),
      report(0, 1),
      report(2, 0),
      {
        kind: "gslive-wagers",
        totals: { legs: 0, wagers: 1 },
        states: [],
        _meta: { complete: true },
      },
    ])
      expect(inspectR2Report(key, doc).presence.status).toBe("UNAVAILABLE");
  });
});

describe("fetchLiveFeedObject", () => {
  test("reads the key, URL, observedAt and byte count", async () => {
    const object = await fetchLiveFeedObject("live-wagers/latest.json", {
      baseUrl: "https://example.test/",
      fetchImpl: async (input) => {
        expect(String(input)).toBe(
          "https://example.test/live-wagers/latest.json",
        );
        return new Response(
          JSON.stringify({
            observedAt: "2026-11-16T22:50:00.000Z",
            LIST: [],
          }),
          { status: 200 },
        );
      },
    });
    expect(object.key).toBe("live-wagers/latest.json");
    expect(object.observedAtIso).toBe("2026-11-16T22:50:00.000Z");
    expect(object.bytes).toBeGreaterThan(0);
  });

  test("a non-2xx response throws with the key, not an empty payload", async () => {
    await expect(
      fetchLiveFeedObject("live-bets/latest.json", {
        fetchImpl: async () => new Response("down", { status: 503 }),
      }),
    ).rejects.toThrow("live-bets/latest.json returned HTTP 503");
  });

  test("a non-JSON body throws instead of returning undefined", async () => {
    await expect(
      fetchLiveFeedObject("live-bets/latest.json", {
        fetchImpl: async () => new Response("<html>", { status: 200 }),
      }),
    ).rejects.toThrow("did not return JSON");
  });
});
