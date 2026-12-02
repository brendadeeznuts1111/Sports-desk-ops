import { describe, expect, test } from "bun:test";
import {
  enrichWagerRecord,
  FigureDateAmountError,
  type FigureDateWager,
  type LiveTickerWager,
} from "../lib/f402_figure_date_enricher.ts";

const ticker: LiveTickerWager = {
  WagerNumber: 900000001,
  AgentID: "TESTAGENT",
  CustomerID: "TESTCUST01",
  WagerType: "S",
  AmountWagered: 2300,
  ToWinAmount: 2000,
  VolumeAmount: 2000,
  InsertDateTime: "2026-11-06 20:09:35.080",
  TicketWriter: "Internet",
  ShortDesc: "S.Basketball #546 Team +1 -115 - For 1st Quarter",
};

const figure: FigureDateWager = {
  TicketNumber: 1000000001,
  WagerNumber: 1,
  AmountWagered: 230000,
  ToWinAmount: 200000,
  WagerType: "S",
  AmountWon: 0,
  AmountLost: 230000,
  WagerStatus: "L",
  Description: "Basketball #546 Team +1 -115 - For 1st Quarter",
  AcceptedDateTime: "2026-11-06 20:09:35.077",
  CustomerID: "TESTCUST01",
  TicketWriter: "Internet",
  GameDateTime: "2026-11-06 20:10:00.000",
  SportType: "Basketball",
  SportSubType: "NBA",
};

const withFigure = (patch: Record<string, unknown>): FigureDateWager =>
  ({ ...figure, ...patch }) as FigureDateWager;

describe("figure-date settlement money", () => {
  test("reads stake and to-win from the figure row as cents", () => {
    const { settlement } = enrichWagerRecord(ticker, figure);
    expect(Number(settlement.amountWageredCents)).toBe(230000);
    expect(Number(settlement.toWinCents)).toBe(200000);
    expect(Number(settlement.amountLostCents)).toBe(230000);
    expect(Number(settlement.netPnlCents)).toBe(-230000);
  });

  test("keeps an explicit figure 0 instead of falling through to the ticker", () => {
    const { settlement } = enrichWagerRecord(
      ticker,
      withFigure({ AmountWagered: 0, ToWinAmount: 0, AmountLost: 0 }),
    );
    expect(Number(settlement.amountWageredCents)).toBe(0);
    expect(Number(settlement.toWinCents)).toBe(0);
    expect(Number(settlement.netPnlCents)).toBe(0);
  });

  test("never mixes ticker amounts of an unverified unit into figure cents", () => {
    for (const field of ["AmountWagered", "ToWinAmount"] as const) {
      for (const missing of [undefined, null, ""]) {
        const run = () =>
          enrichWagerRecord(ticker, withFigure({ [field]: missing }));
        expect(run).toThrow(FigureDateAmountError);
        try {
          run();
        } catch (error) {
          expect(error).toBeInstanceOf(FigureDateAmountError);
          const named = error as FigureDateAmountError;
          expect(named.name).toBe("FigureDateAmountError");
          expect(named.code).toBe("ERR_F402_FIGURE_DATE_AMOUNT");
          expect(named.field).toBe(field);
          expect(named.wagerNumber).toBe(1);
        }
      }
    }
  });

  test("rejects a non-finite figure amount", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "abc"]) {
      expect(() =>
        enrichWagerRecord(ticker, withFigure({ AmountWagered: bad })),
      ).toThrow(FigureDateAmountError);
      expect(() =>
        enrichWagerRecord(ticker, withFigure({ AmountLost: bad })),
      ).toThrow(FigureDateAmountError);
    }
  });

  test("reads numeric-string figure amounts and an ungraded leg as 0 won/lost", () => {
    const { settlement } = enrichWagerRecord(
      ticker,
      withFigure({
        AmountWagered: "5000",
        ToWinAmount: "4500",
        AmountWon: undefined,
        AmountLost: null,
      }),
    );
    expect(Number(settlement.amountWageredCents)).toBe(5000);
    expect(Number(settlement.toWinCents)).toBe(4500);
    expect(Number(settlement.amountWonCents)).toBe(0);
    expect(Number(settlement.amountLostCents)).toBe(0);
  });
});
