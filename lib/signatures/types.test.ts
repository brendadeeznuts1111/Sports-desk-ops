import { describe, expect, test } from "bun:test";
import { wagerKeyOf, type NormalizedObservationTicket } from "./types.ts";

const ticket = (
  fields: Pick<NormalizedObservationTicket, "ticketNumber" | "wagerGroupKey">,
): NormalizedObservationTicket =>
  fields as unknown as NormalizedObservationTicket;

describe("wagerKeyOf", () => {
  test("prefers the trimmed wager-group key", () => {
    expect(
      wagerKeyOf(ticket({ ticketNumber: "9", wagerGroupKey: " F402:9:1 " }), 0),
    ).toBe("F402:9:1");
  });

  test("falls back to the trimmed ticket number when the group key is absent or blank", () => {
    expect(wagerKeyOf(ticket({ ticketNumber: " 42 " }), 3)).toBe("TICKET:42");
    expect(
      wagerKeyOf(ticket({ ticketNumber: "42", wagerGroupKey: "  " }), 3),
    ).toBe("TICKET:42");
  });

  test("keys ungrouped, unnumbered legs by their index so they never merge", () => {
    expect(wagerKeyOf(ticket({ ticketNumber: "  " }), 7)).toBe("LEG:7");
    expect(wagerKeyOf(ticket({ ticketNumber: "" }), 8)).toBe("LEG:8");
  });
});
