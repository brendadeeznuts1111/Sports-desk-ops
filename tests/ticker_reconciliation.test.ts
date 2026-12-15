import { describe, expect, test } from "bun:test";
import { DEFAULT_F402_ORIGIN } from "../lib/f402_origin.ts";
import { F402_TICKER_URL } from "../lib/f402_live_ticker.ts";
import { tickerProofEndpoints } from "../scripts/verify_ticker_pending.ts";
import {
  verifyTickerPending,
  type TickerProofReaders,
} from "../lib/ticker_reconciliation.ts";
import {
  fetchLivePending,
  LIVE_PENDING_DEFAULT_TICKER_CUSTOMER_CAP,
  REPORT_PENDING_URL,
} from "../lib/f402_live_pending.ts";

const start = Date.parse("2026-12-14T16:00:00Z");
const description = (group = "00501") =>
  "G" + group + " FOOTBALL - 2 Teams / Game / Spread / Home +3½";
const tick = {
  WagerNumber: "001122",
  CustomerID: "alpha",
  Login: "other",
  TicketWriter: "GSLIVE",
  AmountWagered: 10501,
  ToWinAmount: 5500,
  ShortDesc: "  M." + description().replace(" FOOTBALL", "\nFOOTBALL"),
  InsertDateTime: "2026-12-14 10:59:00",
};
const bet = {
  partnerID: 118,
  partnerUserID: " ALPHA ",
  betGroupId: "00501",
  ticketNumber: "03344",
  currency: "USD",
  exchangeRate: "1.00",
  bet: "105.0100",
  betGroupToWin: "55.00",
  state: 1,
  calcTime: "0",
  resultTime: "0",
  logTime: String(start / 1000 - 60),
};
const pending = {
  TicketNumber: "03344",
  WagerNumber: 1,
  WagerType: "G",
  PlacedOn: "GSLIVE",
  Description: description(),
  customerID: "Alpha",
  WagerStatus: "P",
  Outcome: "",
  AmountWagered: 10501,
  ToWinAmount: 5500,
  AmountRefunded: null,
  AmountLost: null,
  AmountWon: 0,
};
const scoped = { ...pending, customerID: "" };
function verify(
  overrides: Partial<TickerProofReaders> = {},
  clock = () => start,
) {
  return verifyTickerPending(
    {
      ticker: async () => [tick],
      bets: async () => [bet],
      manager: async () => [pending],
      report: async () => [scoped],
      ...overrides,
    },
    clock,
  );
}

describe("independent pending confirmation", () => {
  test("uses the same session origin for each allowed read and refuses other operations", () => {
    for (const base of [DEFAULT_F402_ORIGIN, "https://desk.example.invalid"]) {
      const portal = tickerProofEndpoints(
        base === DEFAULT_F402_ORIGIN ? {} : { F402_BASE_URL: base + "/" },
      );
      expect(portal.baseUrl).toBe(base);
      for (const url of [
        F402_TICKER_URL,
        REPORT_PENDING_URL,
        base + "/cloud/api/Manager/getPending",
      ]) {
        expect(portal.endpoint(url)).toBe(base + new URL(url).pathname);
      }
      expect(() => portal.endpoint(base + "/cloud/api/Manager/other")).toThrow(
        "ERR_TICKER_ENDPOINT",
      );
    }
    expect(() =>
      tickerProofEndpoints({ F402_BASE_URL: "http://example.invalid" }),
    ).toThrow();
  });
  test("preserves both ticket namespaces, counts one ticket across legs and emits only aggregates", async () => {
    let calls = 0;
    const result = await verify({
      ticker: async () => [tick, tick],
      bets: async () => [bet, { ...bet, sequenceNumber: 2 }],
      manager: async () => [pending, { ...pending, WagerNumber: 2 }],
      report: async (customer) => {
        expect(customer).toBe("ALPHA");
        calls++;
        return [scoped, { ...scoped, WagerNumber: 2 }];
      },
    });
    expect(calls).toBe(1);
    expect(result).toMatchObject({
      ok: true,
      exactPairs: 1,
      managerMatched: 1,
      checked: 1,
      unchecked: 0,
      pendingConfirmed: 1,
      internalBlob: { matched: 1, unavailable: 0, conflicts: 0 },
      verified: 1,
      directTicketMatches: 0,
    });
    expect(JSON.stringify(result)).not.toMatch(
      /alpha|001122|00501|03344|other|Teams|football|spread|Home|[a-f0-9]{32}/i,
    );
  });
  test("normalizes wire whitespace and half-point entities without changing prices", async () => {
    const equivalent = description()
      .replace("½", "&#189;")
      .replace(" / Game", "\r\n /   Game");
    expect(
      await verify({
        manager: async () => [{ ...pending, Description: equivalent }],
        report: async () => [
          { ...scoped, Description: description().replace("½", "&frac12;") },
        ],
      }),
    ).toMatchObject({ verified: 1, internalBlob: { matched: 1 } });
  });
  test("requires full internal agreement even when ticket, customer and money match", async () => {
    for (const Description of [
      description("501"),
      description("00502"),
      description().replace("Home", "Away"),
      description().replace("+3½", "+3"),
    ]) {
      for (const overrides of [
        { report: async () => [{ ...scoped, Description }] },
        {
          manager: async () => [{ ...pending, Description }],
          report: async () => [{ ...scoped, Description }],
        },
      ]) {
        expect(await verify(overrides)).toMatchObject({
          pendingConfirmed: 1,
          verified: 0,
          internalBlob: { matched: 0, conflicts: 1, unavailable: 0 },
        });
      }
    }
  });
  test("missing, malformed, oversized and ambiguous evidence cannot verify a ticket", async () => {
    for (const fields of [
      { Description: null },
      { Description: "" },
      { Description: "G00501 FOOTBALL - partial" },
      { Description: description() + "\n" + description("00502") },
      { Description: description() + "\nSoccer - Side A / Game / Win / A" },
      { Description: description() + "\0hidden" },
      { Description: description() + "é".repeat(3000) },
      { Description: description() + "\ud800" },
      { Description: "PRIVATE " + description() },
      { WagerNumber: 0 },
      { PlacedOn: "GSBUILDER" },
      { WagerType: "C" },
      { TicketWriter: "GSBUILDER" },
    ]) {
      expect(
        await verify({ manager: async () => [{ ...pending, ...fields }] }),
      ).toMatchObject({
        pendingConfirmed: 1,
        verified: 0,
        internalBlob: { matched: 0, unavailable: 1 },
      });
    }
    expect(
      await verify({
        ticker: async () => [{ ...tick, ShortDesc: "M.G00501" }],
      }),
    ).toMatchObject({ verified: 0, internalBlob: { unavailable: 1 } });
  });
  test("compares the complete leg set and vetoes a conflicting duplicate in either report", async () => {
    const changed = description().replace("+3½", "+4");
    for (const overrides of [
      { ticker: async () => [tick, { ...tick, ShortDesc: "M." + changed }] },
      { report: async () => [{ ...scoped, WagerNumber: "01" }] },
      { report: async () => [scoped, { ...scoped, WagerNumber: 2 }] },
      { manager: async () => [{ ...pending, WagerNumber: 2 }, pending] },
      { manager: async () => [pending, { ...pending, Description: changed }] },
      { report: async () => [{ ...scoped, Description: changed }, scoped] },
    ])
      expect(await verify(overrides)).toMatchObject({
        verified: 0,
        internalBlob: { conflicts: 1 },
      });
    expect(
      await verify({ manager: async () => [pending, pending] }),
    ).toMatchObject({ verified: 1, internalBlob: { matched: 1 } });
  });
  test("never infers an owner using a blank, Login or a scoped customer alone", async () => {
    let calls = 0;
    for (const customerID of ["", "UNKNOWN", "other", "0"]) {
      expect(
        await verify({
          manager: async () => [{ ...pending, customerID, Login: "alpha" }],
          report: async () => {
            calls++;
            return [scoped];
          },
        }),
      ).toMatchObject({ managerMatched: 0, verified: 0 });
    }
    expect(calls).toBe(0);
    expect(
      await verify({
        report: async () => [{ ...scoped, customerID: "other" }],
      }),
    ).toMatchObject({ verified: 0 });
    expect(
      await verify({
        manager: async () => [{ ...pending, CustomerID: "other" }],
      }),
    ).toMatchObject({ verified: 0 });
  });
  test("holds malformed group tokens, cross-channel aliases and stale ticks", async () => {
    for (const fields of [
      { ShortDesc: "x M.G00501" },
      { ShortDesc: "M.G00501.2" },
      { ShortDesc: "M.G00501 M.G9" },
      { ShortDesc: "M.G501" },
      { WagerNumber: "0" },
      { TicketWriter: "ALERT" },
      { CustomerID: "other" },
      { customerId: "other" },
      { AmountWagered: 105.01 },
      { ToWinAmount: 5500.1 },
      { InsertDateTime: "2026-12-13 15:59:00" },
    ])
      expect(
        await verify({ ticker: async () => [{ ...tick, ...fields }] }),
      ).toMatchObject({ verified: 0, exactPairs: 0 });
  });
  test("excludes settled groups, non-USD, sub-cent discrepancies and imprecise identifiers", async () => {
    for (const fields of [
      { state: 2 },
      { betGroupResult: 0 },
      { resultTime: 5 },
      { gradeTime: "now" },
      { partnerID: 9 },
      { currency: "EUR" },
      { exchangeRate: "1.000000000000001" },
      { bet: "105.01001" },
      { betGroupToWin: "55.001" },
      { bet: "105" },
      { betGroupToWin: "54" },
      { betGroupId: 501 },
      { partnerUserID: "someone" },
      { logTime: start / 1000 + 1 },
      { logTime: start / 1000 - 21601 },
      { ticketNumber: 9007199254740992 },
    ])
      expect(
        await verify({ bets: async () => [{ ...bet, ...fields }] }),
      ).toMatchObject({ verified: 0, exactPairs: 0 });
  });
  test("multiple mappings or a single conflicting leg invalidate the group in either direction", async () => {
    for (const fields of [
      { ticketNumber: "0999" },
      { partnerUserID: "other" },
      { state: 2 },
      { betGroupId: "501" },
      { bet: "105.011" },
    ])
      expect(
        await verify({ bets: async () => [bet, { ...bet, ...fields }] }),
      ).toMatchObject({ verified: 0, exactPairs: 0 });
    for (const fields of [
      { CustomerID: "other" },
      { WagerNumber: 1122 },
      { ShortDesc: "M.G700" },
    ])
      expect(
        await verify({ ticker: async () => [tick, { ...tick, ...fields }] }),
      ).toMatchObject({ verified: 0, exactPairs: 0 });
  });
  test("identifies the difference between invalid money and a different valid price", async () => {
    for (const [betGroupToWin, invalidAmounts] of [
      ["55.001", 1],
      ["55.01", 0],
    ] as const) {
      expect(
        await verify({ bets: async () => [{ ...bet, betGroupToWin }] }),
      ).toMatchObject({
        openLinks: 1,
        invalidAmounts,
        exactPairs: 0,
        customersChecked: 0,
        verified: 0,
      });
    }
  });
  test("a nonpending or financially ambiguous leg in either report vetoes confirmation", async () => {
    for (const fields of [
      { DeleteDateTime: "today" },
      { DeletedBy: "desk" },
      { AmountRefunded: 1 },
      { AmountLost: "0.1" },
      { AmountWon: 5 },
      { netResultCents: 1 },
      { WagerStatus: "W" },
      { Outcome: "L" },
      { AmountWagered: 999 },
      { ToWinAmount: 55 },
      { customerID: "other" },
    ]) {
      expect(
        await verify({
          manager: async () => [pending, { ...pending, ...fields }],
        }),
      ).toMatchObject({ verified: 0 });
      expect(
        await verify({
          report: async () => [{ ...scoped, ...fields }, scoped],
        }),
      ).toMatchObject({ verified: 0 });
    }
    expect(
      await verify({
        report: async () => [{ ...scoped, TicketNumber: "3344" }],
      }),
    ).toMatchObject({ verified: 0 });
    expect(await verify({ report: async () => [] })).toMatchObject({
      ok: true,
      verified: 0,
      checked: 1,
    });
  });
  test("source errors and stale reads stay unavailable with no leaked body", async () => {
    const fail = async () => {
      throw new Error("private record");
    };
    for (const stage of ["ticker", "bets", "manager", "report"]) {
      const result = await verify({ [stage]: fail });
      expect(result).toMatchObject({
        ok: false,
        stage,
        verified: null,
        internalBlob: null,
      });
      expect(JSON.stringify(result)).not.toContain("private record");
    }
    let at = start;
    expect(
      await verify(
        {
          report: async () => {
            at += 60_001;
            return [scoped];
          },
        },
        () => at,
      ),
    ).toMatchObject({ ok: false, reason: "stale", verified: null });
  });
  test("bounded scope keeps unchecked tickets distinct from observed zero", async () => {
    const cap = LIVE_PENDING_DEFAULT_TICKER_CUSTOMER_CAP;
    const ids = Array.from({ length: cap + 1 }, (_, i) => String(i + 1));
    const result = await verify({
      ticker: async () =>
        ids.map((n) => ({
          ...tick,
          WagerNumber: n,
          CustomerID: "A" + n,
          ShortDesc: "M." + description(n),
        })),
      bets: async () =>
        ids.map((n) => ({
          ...bet,
          ticketNumber: n,
          partnerUserID: "A" + n,
          betGroupId: n,
        })),
      manager: async () =>
        ids.map((n) => ({
          ...pending,
          customerID: "A" + n,
          TicketNumber: n,
          Description: description(n),
        })),
      report: async (c) => [
        {
          ...scoped,
          TicketNumber: c.slice(1),
          Description: description(c.slice(1)),
        },
      ],
    });
    expect(result).toMatchObject({
      ok: true,
      verified: cap,
      customersChecked: cap,
      unchecked: 1,
      checked: cap,
    });
  });
  test("strict customer reads refuse truncated, mixed and malformed pending reports", async () => {
    for (const payload of [
      { Pending: [pending], dataSource: "replay" },
      { Pending: [pending, null] },
      [pending],
      { Pending: [{}] },
      { INFO: { LIST: [pending] } },
      { error: true },
      { Pending: [pending], operation: "PendingDelete" },
    ]) {
      const result = await fetchLivePending({
        customers: ["alpha"],
        session: null,
        env: {},
        requireRawReport: true,
        fetchImpl: async () => Response.json(payload),
      });
      expect(result).toMatchObject({
        ok: false,
        diagnostic: { code: "parse_error" },
      });
    }
  });
  test("a replay proxy cannot present a historical sample as live", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "scripts/verify_ticker_pending.ts",
        "--live",
      ],
      {
        env: {
          PATH: process.env.PATH,
          F402_REPLAY_PROXY_URL: "https://example.invalid",
        },
      },
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      ok: false,
      reason: "replay_proxy",
      verified: null,
    });
  });
  test("no CLI invocation reads provider sessions without explicit live mode", () => {
    for (const args of [[], ["--live", "--out"], ["--help"]]) {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "scripts/verify_ticker_pending.ts",
          ...args,
        ],
        { env: { PATH: process.env.PATH } },
      );
      expect(result.exitCode).toBe(args[0] === "--help" ? 0 : 2);
      expect(result.stdout.toString()).toContain("Usage:");
    }
  });
});
