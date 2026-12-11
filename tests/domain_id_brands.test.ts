import { describe, expect, expectTypeOf, test } from "bun:test";
import {
  agentIdentifier,
  customerIdentifier,
  eventId,
  isEventId,
  isTraceId,
  isWagerId,
  ticketIdentifier,
  traceId,
  wagerId,
  type AgentId,
  type CustomerId,
  type EventId,
  type TicketId,
  type TraceId,
  type WagerId,
} from "../design/domain-branded-types.ts";
import type {
  AgentId as PassAgentId,
  CustomerId as PassCustomerId,
} from "../services/agent_onepass_plugin.ts";
import type {
  AgentId as SimAgentId,
  CustomerId as SimCustomerId,
  TicketId as SimTicketId,
} from "../services/simulate_bettor_churn_suite.ts";

/**
 * The six identifier brands are pairwise non-assignable. `bun run typecheck` compiles this
 * file, so a brand that collapses into another (or into its primitive) fails the build; the
 * runtime assertions only pin the constructors.
 */

const SAMPLE_UUID = "0190a6e4-3c5b-7d2e-9f10-123456789abc";

describe("identifier brands are pairwise non-assignable", () => {
  test("each brand rejects every other brand", () => {
    expectTypeOf<CustomerId>().not.toExtend<AgentId>();
    expectTypeOf<CustomerId>().not.toExtend<TicketId>();
    expectTypeOf<CustomerId>().not.toExtend<WagerId>();
    expectTypeOf<CustomerId>().not.toExtend<EventId>();
    expectTypeOf<CustomerId>().not.toExtend<TraceId>();

    expectTypeOf<AgentId>().not.toExtend<CustomerId>();
    expectTypeOf<AgentId>().not.toExtend<TicketId>();
    expectTypeOf<AgentId>().not.toExtend<WagerId>();
    expectTypeOf<AgentId>().not.toExtend<EventId>();
    expectTypeOf<AgentId>().not.toExtend<TraceId>();

    expectTypeOf<TicketId>().not.toExtend<CustomerId>();
    expectTypeOf<TicketId>().not.toExtend<AgentId>();
    expectTypeOf<TicketId>().not.toExtend<WagerId>();
    expectTypeOf<TicketId>().not.toExtend<EventId>();
    expectTypeOf<TicketId>().not.toExtend<TraceId>();

    expectTypeOf<WagerId>().not.toExtend<CustomerId>();
    expectTypeOf<WagerId>().not.toExtend<AgentId>();
    expectTypeOf<WagerId>().not.toExtend<TicketId>();
    expectTypeOf<WagerId>().not.toExtend<EventId>();
    expectTypeOf<WagerId>().not.toExtend<TraceId>();

    expectTypeOf<EventId>().not.toExtend<CustomerId>();
    expectTypeOf<EventId>().not.toExtend<AgentId>();
    expectTypeOf<EventId>().not.toExtend<TicketId>();
    expectTypeOf<EventId>().not.toExtend<WagerId>();
    expectTypeOf<EventId>().not.toExtend<TraceId>();

    expectTypeOf<TraceId>().not.toExtend<CustomerId>();
    expectTypeOf<TraceId>().not.toExtend<AgentId>();
    expectTypeOf<TraceId>().not.toExtend<TicketId>();
    expectTypeOf<TraceId>().not.toExtend<WagerId>();
    expectTypeOf<TraceId>().not.toExtend<EventId>();
  });

  test("a bare primitive is not any brand, and each brand is still its primitive", () => {
    expectTypeOf<string>().not.toExtend<CustomerId>();
    expectTypeOf<string>().not.toExtend<AgentId>();
    expectTypeOf<string>().not.toExtend<TicketId>();
    expectTypeOf<string>().not.toExtend<WagerId>();
    expectTypeOf<number>().not.toExtend<EventId>();
    expectTypeOf<string>().not.toExtend<TraceId>();

    expectTypeOf<WagerId>().toExtend<string>();
    expectTypeOf<EventId>().toExtend<number>();
    expectTypeOf<TraceId>().toExtend<string>();
  });

  test("a cross-brand assignment is a compile error", () => {
    const wager = wagerId("123");
    const trace = traceId(SAMPLE_UUID);
    const customer = customerIdentifier("rf2003");
    // @ts-expect-error a WagerId is not a TicketId
    const asTicket: TicketId = wager;
    // @ts-expect-error a TraceId is not a CustomerId
    const asCustomer: CustomerId = trace;
    // @ts-expect-error a CustomerId is not an AgentId
    const asAgent: AgentId = customer;
    // @ts-expect-error a plain number is not an EventId
    const asEvent: EventId = 7;
    expect([asTicket, asCustomer, asAgent, asEvent].length).toBe(4);
  });

  test("the services re-export the design identifiers instead of redeclaring them", () => {
    expectTypeOf<PassCustomerId>().toEqualTypeOf<CustomerId>();
    expectTypeOf<PassAgentId>().toEqualTypeOf<AgentId>();
    expectTypeOf<SimCustomerId>().toEqualTypeOf<CustomerId>();
    expectTypeOf<SimAgentId>().toEqualTypeOf<AgentId>();
    expectTypeOf<SimTicketId>().toEqualTypeOf<TicketId>();
    const fromDesign: SimTicketId = ticketIdentifier("rf2003", 42);
    const asPassAgent: PassAgentId = agentIdentifier("cub22hr");
    expect(String(fromDesign)).toBe("RF2003|42");
    expect(String(asPassAgent)).toBe("CUB22HR");
  });
});

describe("new identifier constructors", () => {
  test("wagerId accepts digit strings and integers, trimmed", () => {
    expect(String(wagerId(" 00981 "))).toBe("00981");
    expect(String(wagerId(42))).toBe("42");
    expect(isWagerId("12")).toBe(true);
    for (const bad of ["", "  ", "12a", "-1", "1.5"]) {
      expect(() => wagerId(bad)).toThrow(TypeError);
      expect(isWagerId(bad)).toBe(false);
    }
    expect(isWagerId(12)).toBe(false);
  });

  test("eventId accepts the full unsigned 32-bit range and nothing else", () => {
    expect(Number(eventId(0))).toBe(0);
    expect(Number(eventId(0xffff_ffff))).toBe(0xffff_ffff);
    for (const bad of [-1, 0x1_0000_0000, 1.5, Number.NaN]) {
      expect(() => eventId(bad)).toThrow(RangeError);
      expect(isEventId(bad)).toBe(false);
    }
    expect(isEventId("7")).toBe(false);
  });

  test("traceId accepts a canonical UUID and lower-cases it", () => {
    expect(String(traceId(` ${SAMPLE_UUID.toUpperCase()} `))).toBe(SAMPLE_UUID);
    expect(isTraceId(SAMPLE_UUID)).toBe(true);
    expect(isTraceId(SAMPLE_UUID.toUpperCase())).toBe(false);
    for (const bad of ["", "not-a-uuid", SAMPLE_UUID.slice(1)]) {
      expect(() => traceId(bad)).toThrow(TypeError);
    }
  });
});
