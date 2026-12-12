import { expect, test } from "bun:test";
import { normalizeGradingReport } from "../lib/ledger_grading.ts";

const wager = {
  TicketNumber: "123",
  WagerNumber: "1",
  CustomerID: "ACCOUNT",
  WagerStatus: "W",
  Amount: "500.00",
  AmountWagered: "1000.000",
  FreePlayFlag: "N",
  WagerType: "P",
  Description: "Basketball / Example",
  AcceptedDateTime: "2026-12-10 12:30:00.000",
  GradeDateTime: "2026-12-11 03:00:00.000",
};

test("projects signed cents once per distinct wager, retaining ticket suffixes", () => {
  const result = normalizeGradingReport([
    { ...wager, ItemNumber: "1", Login: "private", Password: "private" },
    { ...wager, ItemNumber: "2", LegDescription: "second leg" },
    { ...wager, WagerNumber: "2", WagerStatus: "L", Amount: "-1000" },
    {
      ...wager,
      TicketNumber: "124",
      CustomerID: "other",
      WagerStatus: "X",
      Amount: "0",
    },
  ]);
  expect(result.rows).toHaveLength(3);
  expect(result.accountCount).toBe(2);
  expect(result.latestAcceptedDate).toBe("2026-12-10");
  expect(result.latestGradeTime).toBe(wager.GradeDateTime);
  expect(result.rows[0]).toMatchObject({
    AmountWon: 500,
    AmountLost: 0,
    AmountWagered: 1000,
  });
  expect(result.rows[1]).toMatchObject({ AmountWon: 0, AmountLost: 1000 });
  expect(result.rows[0]).not.toHaveProperty("Password");
  expect(result.rows[0]).not.toHaveProperty("Login");
  expect(result.rows[0]).not.toHaveProperty("ItemNumber");
});

test("normalizes fractional portal seconds to the ledger receipt format", () => {
  const result = normalizeGradingReport([
    { ...wager, GradeDateTime: "2026-12-11 03:00:00.1" },
  ]);
  expect(result.latestGradeTime).toBe("2026-12-11 03:00:00.100");
});

test("rejects conflicting duplicate amounts and account collisions across suffixes", () => {
  for (const change of [
    { Amount: "600" },
    { AmountWagered: "2000" },
    { WagerStatus: "L", Amount: "-1000" },
    { CustomerID: "OTHER", WagerNumber: "2" },
  ]) {
    expect(() =>
      normalizeGradingReport([wager, { ...wager, ...change }]),
    ).toThrow("conflict");
  }
});

test("rejects missing, unsafe and malformed money without leaking values", () => {
  for (const amount of [
    undefined,
    null,
    "",
    "secret-value",
    "9007199254740993",
    "1e3",
    500,
  ]) {
    expect(() =>
      normalizeGradingReport([{ ...wager, Amount: amount }]),
    ).toThrow("ERR_LEDGER_GRADING_INVALID: Amount");
  }
});

test("preserves fractional cents and first description across repeated legs", () => {
  const row = { ...wager, Amount: "500.125", AmountWagered: "1000.375" };
  const result = normalizeGradingReport([
    row,
    { ...row, Description: "other leg" },
  ]);
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]).toMatchObject({
    AmountWon: 500.125,
    AmountWagered: 1000.375,
    Description: wager.Description,
  });
});

test("accepts free-play loss and push without inventing a pending outcome", () => {
  expect(
    normalizeGradingReport([
      { ...wager, FreePlayFlag: "Y", WagerStatus: "L", Amount: "0" },
    ]).rows[0]?.AmountLost,
  ).toBe(0);
  expect(
    normalizeGradingReport([{ ...wager, WagerStatus: "P", Amount: "0" }])
      .rows[0]?.WagerStatus,
  ).toBe("P");
  for (const change of [
    { WagerStatus: "PENDING" },
    { WagerStatus: "L", Amount: "0" },
    { Amount: "-1" },
    { AmountWagered: "0" },
  ])
    expect(() => normalizeGradingReport([{ ...wager, ...change }])).toThrow(
      "ERR_LEDGER_GRADING_INVALID",
    );
});

test("requires real wall-clock dates and reports empty captures honestly", () => {
  expect(normalizeGradingReport([])).toEqual({
    rows: [],
    accountCount: 0,
    latestAcceptedDate: null,
    latestGradeTime: null,
  });
  for (const time of [
    undefined,
    "2026-02-30 00:00:00",
    "2026-12-11T03:00:00Z",
    "2026-12-11 25:00:00",
  ])
    expect(() =>
      normalizeGradingReport([{ ...wager, GradeDateTime: time }]),
    ).toThrow("GradeDateTime");
  expect(() => normalizeGradingReport({ LIST: [wager] })).toThrow("report");
});

test("deduplicates a large repeated-leg batch with bounded index storage", () => {
  const batch = Array.from({ length: 12_000 }, (_, index) => ({
    ...wager,
    TicketNumber: String(Math.floor(index / 3) + 1),
    CustomerID: `ACCOUNT${Math.floor(index / 3) % 2}`,
  }));
  const result = normalizeGradingReport(batch);
  expect(result.rows).toHaveLength(4000);
  expect(result.accountCount).toBe(2);
});
