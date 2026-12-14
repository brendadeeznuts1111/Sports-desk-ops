import { describe, expect, test } from "bun:test";
import {
  americanOddsImpliedProbability,
  alertsForWager,
  findAlertForWager,
  buildBookdeskopsWeblogTraceHref,
  buildShadowSliceHrefFromWager,
  buildTicketInspectorPageUrl,
  capUtilizationPct,
  findWagerByTicketParam,
  formatOperatorBrief,
  mapWagerToShadowTaxonomy,
  payoutMultiple,
  ticketQuotedHoldPct,
  wagerMatchesTicketParam,
} from "../packages/ui/src/ticket_inspector.ts";
import { FIXTURE_LIVE_WAGERS } from "./fixtures/dashboard_ui_fixtures.ts";

describe("ticket inspector helpers", () => {
  const nfl = FIXTURE_LIVE_WAGERS[0]!;

  test("matches deliveries by ticket and exact customer, keeping replays separate", () => {
    const alert = {
      deliveryId: "current",
      wagerId: "#" + nfl.ticketId,
      tier: nfl.alertTier,
      status: "queued" as const,
      payload: { customerId: nfl.customerId },
      createdAt: nfl.timestamp,
      updatedAt: nfl.timestamp,
    };
    const wrong = {
      ...alert,
      deliveryId: "wrong",
      payload: { customerId: "OTHER" },
    };
    const replay = { ...alert, deliveryId: "retry", retriedFrom: "current" };
    const shadow = {
      ...alert,
      deliveryId: "shadow-0123456789",
      status: "shadow" as const,
    };
    const pool = [
      shadow,
      { ...shadow, payload: wrong.payload },
      wrong,
      replay,
      alert,
      { ...alert, wagerId: nfl.ticketId + "1" },
    ];
    expect(findAlertForWager(pool, nfl)).toBe(replay);
    expect(alertsForWager(pool, nfl)).toEqual([replay, alert, shadow]);
    expect(findAlertForWager([shadow], nfl)).toBe(shadow);
    expect(alertsForWager(pool, { ...nfl, displayOnlyIdentity: true })).toEqual(
      [],
    );
    expect(
      findWagerByTicketParam(
        [nfl, { ...nfl, customerId: "OTHER" }],
        nfl.ticketId,
      ),
    ).toBeNull();
    expect(
      findWagerByTicketParam(
        [{ ...nfl, displayOnlyIdentity: true }],
        nfl.ticketId,
      ),
    ).toBeNull();
    expect(findAlertForWager([wrong], nfl)).toBeNull();
    for (const customerId of ["", "UNKNOWN", "  "]) {
      expect(
        findAlertForWager([{ ...alert, payload: { customerId } }], {
          ...nfl,
          customerId,
        }),
      ).toBeNull();
    }
    expect(
      findAlertForWager([{ ...alert, wagerId: "#" }], { ...nfl, ticketId: "" }),
    ).toBeNull();
  });

  test("maps NFL wager to Football / NFL shadow taxonomy", () => {
    const tax = mapWagerToShadowTaxonomy(nfl);
    expect(tax?.sport).toBe("Football");
    expect(tax?.subSport).toBe("NFL");
    expect(tax?.regime).toBe("live_in_play");
  });

  test("buildShadowSliceHrefFromWager deep links shadow tab", () => {
    const href = buildShadowSliceHrefFromWager(nfl);
    expect(href).toContain("tab=shadow");
    expect(href).toContain("subSport=NFL");
    expect(href).toContain("sport=Football");
    expect(href).toContain("market=");
  });

  test("wager ticket param normalization and lookup", () => {
    expect(wagerMatchesTicketParam(nfl, "W-109281")).toBe(true);
    expect(wagerMatchesTicketParam(nfl, "#W-109281")).toBe(true);
    expect(
      findWagerByTicketParam(FIXTURE_LIVE_WAGERS, "W-109281")?.ticketId,
    ).toBe("W-109281");
  });

  test("buildTicketInspectorPageUrl and bookdeskops trace", () => {
    expect(buildTicketInspectorPageUrl("#W-109281")).toContain("tab=wagers");
    expect(buildTicketInspectorPageUrl("#W-109281")).toContain(
      "ticket=W-109281",
    );
    const trace = buildBookdeskopsWeblogTraceHref(nfl);
    expect(trace).toContain("customer-weblogs");
    expect(trace).toContain("traceTicket=W-109281");
    expect(trace).toContain("login=GP301");
  });

  test("cap utilization, payout multiple, operator brief", () => {
    expect(
      capUtilizationPct(nfl.riskUsd, nfl.maxRecommendedStake),
    ).toBeGreaterThan(0);
    expect(payoutMultiple(nfl.riskUsd, nfl.toWinUsd)).toBeCloseTo(0.91, 2);
    expect(formatOperatorBrief(nfl)).toContain("autoExecute: false");
    expect(formatOperatorBrief(nfl)).toContain("GP301");
  });

  test("american odds implied probability for -110", () => {
    const p = americanOddsImpliedProbability("-110");
    expect(p).not.toBeNull();
    expect(p!).toBeCloseTo(0.5238, 3);
  });

  test("ticketQuotedHoldPct from risk and to-win", () => {
    expect(ticketQuotedHoldPct(5500, 5000)).toBeCloseTo(52.38, 1);
  });
});
