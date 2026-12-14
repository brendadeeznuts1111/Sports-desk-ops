import { describe, expect, test } from "bun:test";

import {
  customerRowFromHarvestedProfile,
  customerRowFromLiveWagers,
  liveChannelEvidence,
  liveWagerCustomerId,
  liveWagerRows,
  customerRowFromLiveBets,
  customerRowsFromLiveCaptures,
  liveBetsRows,
  mergeCustomerPositions,
} from "../lib/customer_source_rows.ts";
import {
  buildCustomerProfile,
  summarizeTickets,
} from "../lib/customer_profile.ts";
import { ERR_SD_JOIN_CUSTOMER_CONFLICT } from "../lib/wager_integrity.ts";

// Shape of the open-wager capture written tonight: a `LIST` envelope, untrimmed logins, wire
// cents and a ticket writer, no lifetime aggregates.
const CAPTURE = {
  schemaVersion: 1,
  source: "gslive",
  observedAt: "2026-11-15T06:00:00.000Z",
  partial: false,
  LIST: [
    {
      WagerNumber: 700001,
      AgentID: "AG1",
      CustomerID: "WC8036  ",
      Login: "WC8036",
      AmountWagered: 25000,
      ToWinAmount: 20000,
      TicketWriter: "Internet",
      ShortDesc: "LAL -4.5",
      InsertDateTime: "2026-11-15T05:59:00.000Z",
    },
    {
      WagerNumber: 700002,
      AgentID: "AG1",
      CustomerID: "WC8036  ",
      AmountWagered: 10000,
      ToWinAmount: 9000,
      TicketWriter: "Phone",
      ShortDesc: "BOS/LAL o221.5",
      InsertDateTime: "2026-11-15T05:58:00.000Z",
    },
    {
      WagerNumber: 700003,
      AgentID: "AG2",
      CustomerID: "FREDOVIP",
      AmountWagered: 5000,
      ToWinAmount: 4500,
      ShortDesc: "NYJ +6.5",
    },
  ],
};

// Shape of reports/harvested-live-profiles.json: model-derived fields flagged as such, a null CLV
// when nothing was measured, and sample wagers with a stake and a net but no win amount.
const HARVESTED = {
  id: "ABC700_0",
  canonicalId: "ABC700",
  agentId: "BIGDAD",
  masterAgent: "MASTER1",
  score: 88.4,
  dodSharpScore: 91.2,
  dodClvBps: null,
  holdPct: -3.2,
  ltvUsd: 84738,
  recommendedLimitUsd: 12000,
  sampleWagers: [
    {
      sport: "NBA",
      market: "SPREAD",
      line: "LAL -4.5",
      stakeUsd: 500,
      netUsd: 450,
      time: "2026-11-14T02:00:00.000Z",
    },
    {
      sport: "NFL",
      market: "TOTAL",
      line: "o44.5",
      stakeUsd: 300,
      netUsd: -300,
      time: null,
    },
  ],
  positions: [
    {
      wagerNumber: "9001",
      sport: "Basketball",
      wagerType: "S",
      description: "LAL -4.5",
      riskUsd: 500,
      toWinUsd: 450,
      placedAtIso: "2026-11-14T02:00:00.000Z",
      writer: "gslive",
      vip: false,
      status: "open",
      source: "live-bets",
    },
  ],
};

describe("liveWagerRows", () => {
  test("reads the capture's LIST envelope", () => {
    expect(liveWagerRows(CAPTURE)).toHaveLength(3);
  });

  test("reads a bare array and the older wagers envelope", () => {
    expect(liveWagerRows([{ CustomerID: "A" }])).toHaveLength(1);
    expect(liveWagerRows({ wagers: [{ CustomerID: "A" }] })).toHaveLength(1);
  });

  test("an unrecognized document is empty, not a guessed shape", () => {
    expect(liveWagerRows({ rows: [{ CustomerID: "A" }] })).toEqual([]);
    expect(liveWagerRows(null)).toEqual([]);
  });

  test("matches a login after trimming the capture's padding and ignoring case", () => {
    const [first] = liveWagerRows(CAPTURE);
    expect(liveWagerCustomerId(first!)).toBe("WC8036");
  });
});

describe("customerRowFromLiveWagers", () => {
  test("maps identity and the pending sample without inventing lifetime aggregates", () => {
    const row = customerRowFromLiveWagers(" wc8036 ", liveWagerRows(CAPTURE));
    expect(row).not.toBeNull();
    if (row === null) return;
    expect(row.customer_id).toBe("WC8036");
    expect(row.provenance).toBe("live-wagers");
    expect(row.agent_id).toBe("AG1");
    expect(row).not.toHaveProperty("lifetime_volume_usd");
    expect(row).not.toHaveProperty("lifetime_net_usd");
    expect(row.recent_tickets).toHaveLength(2);
    expect(row.recent_tickets?.[0]).toEqual({
      wager_number: 700001,
      risk_usd: 250,
      win_usd: 200,
      selection: "LAL -4.5",
      channel: "Internet",
      placed_at: "2026-11-15T05:59:00.000Z",
    });
    expect(row.open_positions).toHaveLength(2);
    expect(row.open_positions?.[0]).toMatchObject({
      wager_number: "700001",
      risk_usd: 250,
      to_win_usd: 200,
      selection: "LAL -4.5",
      writer: "Internet",
      status: "open",
      source: "live-wagers",
    });
  });

  test("an idle capture is not a customer record", () => {
    expect(
      customerRowFromLiveWagers("NOPE", liveWagerRows(CAPTURE)),
    ).toBeNull();
    expect(customerRowFromLiveWagers("  ", liveWagerRows(CAPTURE))).toBeNull();
  });
});

describe("customerRowFromHarvestedProfile", () => {
  test("carries measured fields and omits an unmeasured CLV", () => {
    const row = customerRowFromHarvestedProfile(HARVESTED);
    expect(row).not.toBeNull();
    if (row === null) return;
    expect(row.customer_id).toBe("ABC700_0");
    expect(row.provenance).toBe("harvested-live-profiles");
    expect(row.agent_id).toBe("BIGDAD");
    expect(row.master_agent).toBe("MASTER1");
    expect(row.lifetime_net_usd).toBe(84738);
    expect(row.hold_pct).toBe(-3.2);
    // dodClvBps is null (never measured) and must not become 0.
    expect(row).not.toHaveProperty("clv_bps");
    expect(row.sharp_score).toBe(91.2);
    // The harvester publishes no lifetime volume, so the 10x-of-net guess is gone.
    expect(row).not.toHaveProperty("lifetime_volume_usd");
    expect(row.open_positions).toHaveLength(1);
    expect(row.open_positions?.[0]).toMatchObject({
      wager_number: "9001",
      sport: "Basketball",
      market: "S",
      selection: "LAL -4.5",
      risk_usd: 500,
      to_win_usd: 450,
      writer: "gslive",
      status: "open",
      source: "live-bets",
    });
  });

  test("labels sample wagers from their net instead of a fixed result", () => {
    const row = customerRowFromHarvestedProfile(HARVESTED);
    expect(row?.recent_tickets?.[0]).toEqual({
      league: "NBA",
      market: "SPREAD",
      selection: "LAL -4.5",
      risk_usd: 500,
      net_usd: 450,
      result: "WIN",
      placed_at: "2026-11-14T02:00:00.000Z",
    });
    expect(row?.recent_tickets?.[1]?.result).toBe("LOSS");
    // No ticket id and no win amount exist in the source: they stay absent.
    expect(row?.recent_tickets?.[0]).not.toHaveProperty("wager_number");
    expect(row?.recent_tickets?.[0]).not.toHaveProperty("win_usd");
  });

  test("a measured CLV is carried through", () => {
    const row = customerRowFromHarvestedProfile({
      ...HARVESTED,
      dodClvBps: 999,
    });
    expect(row?.clv_bps).toBe(999);
  });

  test("a profile without an id is not a customer record", () => {
    expect(customerRowFromHarvestedProfile({ ltvUsd: 1 })).toBeNull();
  });
});

describe("summarizeTickets with open tickets", () => {
  test("an unsettled ticket does not count as a settled non-win", () => {
    const summary = summarizeTickets([
      { risk_usd: 100, win_usd: 90, result: "WIN", net_usd: 90 },
      { risk_usd: 50, result: "LOSS", net_usd: -50 },
      { risk_usd: 25, result: "PENDING", net_usd: 0 },
    ]);
    expect(summary.n).toBe(3);
    expect(summary.voids).toBe(0);
    // Two settled outcomes — the open ticket is not counted as a settled non-win.
    expect(summary.winRate).toBe(0.5);
  });
});

// Shape of the pending-ticket capture (`data/live-bets.json`): wire cents, explicit sport and a
// wagerNumber string; the agent is an object, not a flat AgentID.
const BETS = {
  games: [
    {
      customerID: "WC8036",
      agent: { id: "AG1" },
      wagered: 5000,
      toWin: 9000,
      wagerNumber: "1",
      ticketNumber: "T-8001",
      sport: "Basketball",
      subSport: "PREGAME",
      wagerType: "M",
      description: "NBA LAL -4.5",
      acceptedAt: "2026-11-16T12:00:00.000Z",
    },
    {
      customerID: "WC8036",
      agent: { id: "AG1" },
      wagered: 2500,
      toWin: 5000,
      wagerNumber: "1",
      ticketNumber: "T-8002",
      sport: "Basketball",
      subSport: "PREGAME",
      wagerType: "S",
      description: "NBA BOS +2.5",
      acceptedAt: "2026-11-16T12:05:00.000Z",
    },
    {
      customerID: "LP1",
      agent: { id: "AG9" },
      wagered: 1000,
      toWin: 2500,
      wagerNumber: "1",
      ticketNumber: "T-9001",
      sport: "Tennis",
      wagerType: "M",
      description: "Tennis Final",
      acceptedAt: "2026-11-16T13:00:00.000Z",
    },
  ],
};

describe("customerRowFromLiveBets", () => {
  test("maps every pending wager to an open position in dollars", () => {
    const rows = liveBetsRows(BETS);
    const row = customerRowFromLiveBets(" wc8036 ", rows);
    expect(row).not.toBeNull();
    if (row === null) return;
    expect(row.provenance).toBe("live-bets");
    expect(row.open_positions).toHaveLength(2);
    expect(row.open_positions?.[0]).toMatchObject({
      ticket_number: "T-8001",
      wager_number: "1",
      sport: "Basketball",
      risk_usd: 50,
      to_win_usd: 90,
      status: "open",
      source: "live-bets",
    });
  });

  test("unions ticker and pending captures without duplicating a wager", () => {
    const rows = customerRowsFromLiveCaptures(CAPTURE, BETS);
    const wc = rows.find((row) => row.customer_id === "WC8036");
    const lp = rows.find((row) => row.customer_id === "LP1");
    // WC8036 and FREDOVIP come from the ticker capture; LP1 exists only in the pending one.
    expect(rows).toHaveLength(3);
    // The pending rows all carry wagerNumber "1"; ticketNumber is their identity, so both
    // pending tickets survive next to the two ticker wagers instead of collapsing to one.
    expect(wc?.open_positions).toHaveLength(4);
    expect(lp?.open_positions).toHaveLength(1);
    expect(lp?.open_positions?.[0]?.risk_usd).toBe(10);
  });
});

describe("live ticket aliases", () => {
  const ticker = {
    WagerNumber: "0042",
    CustomerID: "ONE",
    TicketWriter: "GSLIVE",
  };
  const pending = { ticketNumber: "0042", customerID: "ONE", wagerNumber: "1" };

  test("a shared position keeps ticker evidence and fills missing pending terms once", () => {
    const [row] = customerRowsFromLiveCaptures(
      [{ ...ticker, AmountWagered: 0, VIP: 1 }],
      [{ ...pending, sport: "Soccer", wagered: 1500, toWin: 2250, picks: 3 }],
    );
    const profile = buildCustomerProfile(row!, { nodes: {} });
    expect(profile.positions).toHaveLength(1);
    expect(profile.positions[0]).toMatchObject({
      wager_number: "0042",
      writer: "GSLIVE",
      source: "live-wagers",
      risk_usd: 0,
      to_win_usd: 22.5,
      sport: "Soccer",
      legs: 3,
      vip: true,
    });
  });

  test("wire cents in decimal strings agree across channels, samples and positions", () => {
    const wager = { ...ticker, AmountWagered: " 5000.0 ", ToWinAmount: "2500" };
    const customer = customerRowFromLiveWagers("ONE", [wager]);
    expect(
      liveChannelEvidence([wager]).channelEvidence.get("ONE")?.GSLIVE?.riskUsd,
    ).toBe(50);
    expect(customer?.recent_tickets?.[0]).toMatchObject({
      risk_usd: 50,
      win_usd: 25,
    });
    expect(customer?.open_positions?.[0]).toMatchObject({
      risk_usd: 50,
      to_win_usd: 25,
    });
    expect(
      customerRowFromLiveBets("ONE", [
        { ...pending, wagered: "5000", toWin: "2500.00" },
      ])?.open_positions?.[0],
    ).toMatchObject({ risk_usd: 50, to_win_usd: 25 });
  });

  test("book overlays keep the original identity and enrich only missing terms", () => {
    const book = { ticket_number: "0042", source: "live-bets", risk_usd: 25 };
    const positions = mergeCustomerPositions(
      [book],
      [
        {
          wager_number: "0042",
          source: "live-wagers",
          risk_usd: 56,
          writer: "Phone",
          to_win_usd: 31,
        },
        {
          ticket_number: "0042",
          source: "live-bets",
          wager_number: "1",
          sport: "Soccer",
        },
        { ticket_number: "42", source: "live-bets", wager_number: "1" },
      ],
    );
    expect(positions).toHaveLength(2);
    expect(positions[0]).toEqual({
      ...book,
      writer: "Phone",
      to_win_usd: 31,
      sport: "Soccer",
    });
    expect(book).not.toHaveProperty("writer");
  });

  test("the profile builder refuses unkeyed positions even for a new customer", () => {
    const refusals = { nullTicket: 0, nullWager: 0 };
    const positions = mergeCustomerPositions(
      [],
      [
        { source: "live-bets", wager_number: "1" },
        { source: "live-wagers" },
        { source: "live-bets", ticket_number: "0042", wager_number: "1" },
      ],
      refusals,
    );
    expect(refusals).toEqual({ nullTicket: 1, nullWager: 1 });
    expect(positions).toHaveLength(1);
    expect(positions[0]?.ticket_number).toBe("0042");
  });

  test("pending USD amounts and equivalent wire cents convert exactly once", () => {
    for (const money of [
      { riskUsd: 50.25, toWinUsd: 72.25 },
      { AmountWagered: 5025, ToWinAmount: 7225 },
      { wagered: 5025, toWin: 7225 },
    ]) {
      const customer = customerRowFromLiveBets("ONE", [
        { ...pending, ...money },
      ]);
      expect(customer?.open_positions?.[0]).toMatchObject({
        risk_usd: 50.25,
        to_win_usd: 72.25,
      });
      expect(customer?.recent_tickets?.[0]).toMatchObject({
        risk_usd: 50.25,
        win_usd: 72.25,
      });
    }
  });

  test("channel risk excludes alert and blocked aliases exactly like positions", () => {
    const { channelEvidence, writerExclusions } = liveChannelEvidence({
      LIST: [
        { ...ticker, AmountWagered: 1000 },
        {
          ...ticker,
          TicketWriter: "",
          ticketWriter: " ALERT ",
          AmountWagered: 12000,
        },
        { customerId: "one", ticketWriter: "blocked", amountWagered: 9000 },
      ],
    });
    expect(writerExclusions).toEqual({ alert: 1, blocked: 1 });
    expect(channelEvidence.get("ONE")).toEqual({
      GSLIVE: { n: 1, riskUsd: 10 },
    });
  });

  test("blank primary fields and raw pending keys cannot hide conflicting owners", () => {
    for (const [wager, bet] of [
      [
        { ...ticker, TicketWriter: " ", ticketWriter: "gslive" },
        { ...pending, customerID: "TWO" },
      ],
      [
        { ...ticker, WagerNumber: "", wagerNumber: "0042" },
        { ...pending, customerID: "TWO" },
      ],
      [
        ticker,
        {
          ...pending,
          ticketNumber: " ",
          ticket_number: "0042",
          customerID: "TWO",
        },
      ],
      [ticker, { TicketNumber: "0042", CustomerID: "TWO" }],
    ]) {
      expect(() => customerRowsFromLiveCaptures([wager], [bet])).toThrow(
        ERR_SD_JOIN_CUSTOMER_CONFLICT,
      );
    }
  });

  test("contradictory duplicate fields fail closed without disclosing identifiers", () => {
    for (const [wager, bet] of [
      [{ ...ticker, customerId: "TWO" }, pending],
      [ticker, { ...pending, customerId: "TWO" }],
      [{ ...ticker, wagerNumber: 42 }, pending],
      [ticker, { ...pending, ticket_number: 42 }],
      [{ ...ticker, TicketWriter: "Phone", ticketWriter: "GSLIVE" }, pending],
    ]) {
      expect(() => customerRowsFromLiveCaptures([wager], [bet])).toThrow(
        new RegExp(`^${ERR_SD_JOIN_CUSTOMER_CONFLICT}: (?!.*(?:ONE|TWO|0042))`),
      );
    }
  });

  test("matching aliases deduplicate once and preserve opaque identifiers", () => {
    const rows = customerRowsFromLiveCaptures(
      [
        {
          ...ticker,
          CustomerID: "",
          customerID: " one ",
          ticketWriter: " gslive ",
        },
      ],
      [
        { TicketNumber: "0042", CustomerID: "ONE" },
        { ...pending, ticketNumber: 42 },
      ],
    );
    expect(rows.map((r) => r.customer_id)).toEqual(["ONE"]);
    expect(
      rows[0]?.open_positions?.map((p) => p.ticket_number ?? p.wager_number),
    ).toEqual(["0042", "42"]);
    expect(
      customerRowFromLiveWagers("ONE", [ticker])?.recent_tickets?.[0]
        ?.wager_number,
    ).toBe("0042");
  });

  test("non-GSLIVE tickets remain independent and padded writer aliases respect exclusions", () => {
    const rows = customerRowsFromLiveCaptures(
      [
        { ...ticker, TicketWriter: "Phone" },
        { ...ticker, TicketWriter: " ", ticketWriter: "alert" },
        { ...ticker, TicketWriter: "", ticketWriter: "BLOCKED" },
      ],
      [{ ...pending, customerID: "TWO" }],
    );
    expect(rows.map((r) => r.customer_id)).toEqual(["ONE", "TWO"]);
    expect(rows[0]?.open_positions).toHaveLength(1);
    expect(rows[0]?.open_positions?.[0]?.writer).toBe("Phone");
  });
});

describe("null-ticket positions", () => {
  test("two pending rows with wagerNumber 1 and no ticket do not collapse", () => {
    const rows = customerRowsFromLiveCaptures(
      {},
      {
        games: [
          {
            customerID: "NT1",
            wagerNumber: "1",
            wagered: 100,
            toWin: 200,
            sport: "Basketball",
            description: "a",
          },
          {
            customerID: "NT1",
            wagerNumber: "1",
            wagered: 100,
            toWin: 200,
            sport: "Basketball",
            description: "b",
          },
        ],
      },
    );
    // The union cannot dedupe an identity it does not have; both rows survive, and the
    // builder refuses/counts them rather than silently collapsing one.
    expect(rows[0]?.open_positions).toHaveLength(2);
  });
});

describe("ticket writer policy in the capture merge", () => {
  test("alert and blocked ticker rows never become positions", () => {
    const rows = customerRowsFromLiveCaptures(
      {
        LIST: [
          {
            CustomerID: "AL1",
            TicketWriter: "ALERT     ",
            AmountWagered: 10000,
            ToWinAmount: 20000,
            WagerNumber: 1,
            ShortDesc: "S:Football #286",
          },
          {
            CustomerID: "AL1",
            TicketWriter: "blocked",
            AmountWagered: 10000,
            ToWinAmount: 20000,
            WagerNumber: 2,
            ShortDesc: "S:Football #287",
          },
          {
            CustomerID: "AL1",
            TicketWriter: "Internet   ",
            AmountWagered: 10000,
            ToWinAmount: 20000,
            WagerNumber: 3,
            ShortDesc: "S:Football #288",
          },
        ],
      },
      {},
    );
    const al = rows.find((row) => row.customer_id === "AL1");
    expect(al?.open_positions).toHaveLength(1);
    expect(al?.open_positions?.[0]?.writer).toBe("Internet");
    expect(al?.recent_tickets).toHaveLength(1);
  });
});

describe("live bet ticker enrichment", () => {
  test("carries market, VIP, canonical rotation and leg count", () => {
    const rows = customerRowsFromLiveCaptures(
      {
        LIST: [
          {
            CustomerID: "TK1",
            TicketWriter: "Internet",
            WagerType: "P",
            VIP: "1   ",
            AmountWagered: 10000,
            ToWinAmount: 50000,
            WagerNumber: 9,
            ShortDesc:
              "P.Hockey #286 Mammoth -335 - For Game Basketball #870 Tulsa -260 - For Game",
          },
        ],
      },
      {},
    );
    const position = rows[0]?.open_positions?.[0];
    expect(position?.market).toBe("P");
    expect(position?.vip).toBe(true);
    expect(position?.rotation).toBe("ROT 286");
    expect(position?.legs).toBe(2);
  });
});
