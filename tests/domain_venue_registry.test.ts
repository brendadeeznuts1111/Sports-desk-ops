import { describe, expect, test } from "bun:test";

import {
  ORIGIN_DOMAIN_REGISTRY,
  SENTINEL_CHANNEL_REGISTRY,
  VENUE_REGISTRY,
  WRITER_LANES_BY_ORIGIN,
  WRITER_LANE_REGISTRY,
  describeVenueEntryType,
  isOriginDomainId,
  isSentinelChannelId,
  isTradeableVenue,
  isVenueId,
  isWriterLaneId,
  parseVenueId,
  resolveVenueIdForOrigin,
  resolveVenueIdForWriter,
  resolveWriterChannel,
  resolveWriterLaneId,
  sentinelChannelEntryFor,
  venueEntry,
  venueKindForType,
  writerLaneEntryForChannel,
  type BrokerAggregatorEntry,
  type ClobVenueId,
  type OriginDomainId,
  type P2pExchangeEntry,
  type SentinelChannelId,
  type SportsbookVenueId,
  type VenueEntry,
  type VenueId,
  type VenueType,
  type WriterLaneId,
} from "../lib/domain_venue_registry.ts";
import {
  SENTINEL_CHANNEL_BY_WIRE_ID,
  SENTINEL_CHANNEL_WIRE_ID,
  WRITER_LANE_BY_WIRE_ID,
  WRITER_LANE_WIRE_ID,
  sentinelChannelWireIdOf,
  writerLaneIdOfWireId,
  writerLaneWireIdOf,
} from "../lib/domain-enums.ts";

describe("venue registry", () => {
  test("every venue id has an entry whose id matches its key", () => {
    for (const [id, entry] of Object.entries(VENUE_REGISTRY)) {
      expect(entry.venueId).toBe(id as VenueId);
      expect(entry.displayLabel.length).toBeGreaterThan(0);
      expect(entry.brandColorHex).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  test("every venue has exactly one origin, and every origin one venue", () => {
    for (const venueId of Object.keys(VENUE_REGISTRY) as VenueId[]) {
      expect(VENUE_REGISTRY[venueId].originDomainIds).toHaveLength(1);
    }
    const seen = new Set<string>();
    for (const origin of Object.keys(
      ORIGIN_DOMAIN_REGISTRY,
    ) as OriginDomainId[]) {
      const venueId = ORIGIN_DOMAIN_REGISTRY[origin].venueId;
      expect(VENUE_REGISTRY[venueId].originDomainIds).toContain(origin);
      expect(seen.has(origin)).toBe(false);
      seen.add(origin);
    }
  });

  test("a venue's origins and colour are derived from the origin table", () => {
    for (const venueId of Object.keys(VENUE_REGISTRY) as VenueId[]) {
      const derived = (
        Object.keys(ORIGIN_DOMAIN_REGISTRY) as OriginDomainId[]
      ).filter((origin) => ORIGIN_DOMAIN_REGISTRY[origin].venueId === venueId);
      expect(VENUE_REGISTRY[venueId].originDomainIds).toEqual(derived);
      expect(VENUE_REGISTRY[venueId].brandColorHex).toBe(
        ORIGIN_DOMAIN_REGISTRY[derived[0]!].brandColorHex,
      );
    }
  });

  test("the split venues are desk and lakehouse, and neither settles", () => {
    expect(VENUE_REGISTRY.desk.kind).toBe("internal");
    expect(VENUE_REGISTRY.lakehouse.kind).toBe("internal");
    for (const id of ["desk", "lakehouse"] as const) {
      expect("settlement" in VENUE_REGISTRY[id]).toBe(false);
      expect(isTradeableVenue(VENUE_REGISTRY[id])).toBe(false);
    }
    expect(VENUE_REGISTRY.f402.settlement).toBe("cash_stake");
    expect(VENUE_REGISTRY.polymarket.settlement).toBe("token_position");
    expect(isTradeableVenue(VENUE_REGISTRY.f402)).toBe(true);
  });

  test("kinds are stated per venue and derived from finer venueType", () => {
    expect(VENUE_REGISTRY.f402.kind).toBe("sportsbook");
    expect(VENUE_REGISTRY.f402.venueType).toBe("house_banked_sportsbook");
    expect(VENUE_REGISTRY.f402.bookModel).toBe("ticket_driven");

    expect(VENUE_REGISTRY.gslive_partner118.kind).toBe("sportsbook");
    expect(VENUE_REGISTRY.gslive_partner118.venueType).toBe(
      "house_banked_sportsbook",
    );
    expect(VENUE_REGISTRY.gslive_partner118.bookModel).toBe("ticket_driven");

    expect(VENUE_REGISTRY.polymarket.kind).toBe("exchange");
    expect(VENUE_REGISTRY.polymarket.venueType).toBe("clob_prediction_market");
    expect(VENUE_REGISTRY.polymarket.tickSizeCents).toBe(1);
    expect(VENUE_REGISTRY.polymarket.feeModel.kind).toBe("bps");

    expect(VENUE_REGISTRY.kalshi.kind).toBe("exchange");
    expect(VENUE_REGISTRY.kalshi.venueType).toBe("clob_prediction_market");
    expect(VENUE_REGISTRY.kalshi.tickSizeCents).toBe(1);
    expect(VENUE_REGISTRY.kalshi.feeModel.kind).toBe("parabolic");

    expect(VENUE_REGISTRY.desk.venueType).toBe("internal");
    expect(VENUE_REGISTRY.lakehouse.venueType).toBe("internal");

    for (const id of Object.keys(VENUE_REGISTRY) as VenueId[]) {
      const entry = VENUE_REGISTRY[id];
      expect(venueKindForType(entry.venueType)).toBe(entry.kind);
    }
  });

  test("discriminated VenueEntry union covers all four tradeable types plus internal exhaustively", () => {
    const p2pSample: P2pExchangeEntry = {
      venueId: "polymarket",
      displayLabel: "Synthetic P2P Sample",
      brandColorHex: "#38bdf8",
      originDomainIds: ["ORIGIN_EXCHANGE_POLYMARKET_CTF"],
      kind: "exchange",
      venueType: "p2p_exchange",
      settlement: "token_position",
      ladderSides: ["back", "lay"],
      commissionOnNetWinningsBps: 200,
    };
    const brokerSample: BrokerAggregatorEntry = {
      venueId: "kalshi",
      displayLabel: "Synthetic Broker Sample",
      brandColorHex: "#10b981",
      originDomainIds: ["ORIGIN_EXCHANGE_KALSHI_REGULATED"],
      kind: "exchange",
      venueType: "broker_aggregator",
      settlement: "token_position",
      supportsSmartOrderRouting: true,
      supportsSplitFills: true,
      subVenues: ["kalshi", "polymarket"],
    };

    const allVariants: readonly VenueEntry[] = [
      VENUE_REGISTRY.f402,
      VENUE_REGISTRY.polymarket,
      p2pSample,
      brokerSample,
      VENUE_REGISTRY.desk,
    ];
    const seenTypes: VenueType[] = allVariants.map((v) => v.venueType);
    expect(seenTypes).toEqual([
      "house_banked_sportsbook",
      "clob_prediction_market",
      "p2p_exchange",
      "broker_aggregator",
      "internal",
    ]);

    expect(describeVenueEntryType(VENUE_REGISTRY.f402)).toBe(
      "house_banked_sportsbook(ticket_driven)",
    );
    expect(describeVenueEntryType(VENUE_REGISTRY.polymarket)).toBe(
      "clob_prediction_market(tick=1c,fee=bps)",
    );
    expect(describeVenueEntryType(VENUE_REGISTRY.kalshi)).toBe(
      "clob_prediction_market(tick=1c,fee=parabolic)",
    );
    expect(describeVenueEntryType(p2pSample)).toBe(
      "p2p_exchange(commission=200bps)",
    );
    expect(describeVenueEntryType(brokerSample)).toBe(
      "broker_aggregator(subVenues=2,sor=true,split=true)",
    );
    expect(describeVenueEntryType(VENUE_REGISTRY.desk)).toBe(
      "internal(non_settling)",
    );

    // Derived narrowed venue ID subtypes agree with the registry entries.
    const clobIds: readonly ClobVenueId[] = ["polymarket", "kalshi"];
    const sportsbookIds: readonly SportsbookVenueId[] = [
      "f402",
      "gslive_partner118",
    ];
    expect(clobIds).toHaveLength(2);
    expect(sportsbookIds).toHaveLength(2);
  });
});

describe("writer lanes are feeds, sentinels are row states", () => {
  test("lane id, provenance label and signal channel code agree", () => {
    for (const lane of Object.keys(WRITER_LANE_REGISTRY) as WriterLaneId[]) {
      const entry = WRITER_LANE_REGISTRY[lane];
      expect(entry.writerLaneId).toBe(lane);
      expect(entry.provenanceLabel).toBe(lane.toUpperCase());
      expect(resolveVenueIdForOrigin(entry.originDomainId)).toBe(entry.venueId);
    }
  });

  test("no lane is a sentinel class, and sentinels are not lanes", () => {
    for (const lane of Object.keys(WRITER_LANE_REGISTRY) as WriterLaneId[]) {
      expect(isSentinelChannelId(lane)).toBe(false);
    }
    for (const sentinel of Object.keys(
      SENTINEL_CHANNEL_REGISTRY,
    ) as SentinelChannelId[]) {
      expect(isWriterLaneId(sentinel)).toBe(false);
      expect(SENTINEL_CHANNEL_REGISTRY[sentinel].isMoneyExcluded).toBe(true);
    }
  });

  test("ALERT is the mirror lane, not a Kalshi lane", () => {
    expect(resolveWriterChannel("ALERT")).toBe("inet_mirror");
    expect(resolveWriterChannel("Internet")).toBe("internet");
    expect(resolveWriterLaneId("ALERT")).toBe("inet_mirror");
    expect(resolveVenueIdForWriter("ALERT")).toBe("f402");
    expect(SENTINEL_CHANNEL_REGISTRY.alert.laneId).toBe("inet_mirror");
    expect(SENTINEL_CHANNEL_REGISTRY.alert.signalChannelCode).toBe("ALERT");
    expect(writerLaneEntryForChannel("alert")?.writerLaneId).toBe(
      "inet_mirror",
    );
    expect(sentinelChannelEntryFor("alert")?.sentinelId).toBe("alert");
    expect(sentinelChannelEntryFor("internet")).toBeNull();
  });

  test("an unparseable writer is a sentinel, and asking for a lane throws", () => {
    expect(resolveWriterChannel("mystery-writer")).toBe("unknown");
    expect(resolveVenueIdForWriter("mystery-writer")).toBe("desk");
    expect(SENTINEL_CHANNEL_REGISTRY.unknown.provenanceLabel).toBe(
      "UNRESOLVED",
    );
    expect(() => resolveWriterLaneId("mystery-writer")).toThrow(/GATE-04/);
    expect(() => resolveWriterLaneId("BLOCKED")).toThrow(/GATE-04/);
    expect(writerLaneEntryForChannel("unknown")).toBeNull();
  });

  test("every origin's writer lanes are derived, and Kalshi claims none", () => {
    for (const origin of Object.keys(
      ORIGIN_DOMAIN_REGISTRY,
    ) as OriginDomainId[]) {
      const derived = (
        Object.keys(WRITER_LANE_REGISTRY) as WriterLaneId[]
      ).filter((lane) => WRITER_LANE_REGISTRY[lane].originDomainId === origin);
      expect(WRITER_LANES_BY_ORIGIN[origin]).toEqual(derived);
    }
    expect(WRITER_LANES_BY_ORIGIN.ORIGIN_EXCHANGE_KALSHI_REGULATED).toEqual([]);
  });
});

describe("wire ids stay frozen while the ids are renamed", () => {
  test("lanes keep their bytes and sentinels keep theirs", () => {
    expect(writerLaneWireIdOf("internet")).toBe(3);
    expect(writerLaneWireIdOf("gslive")).toBe(2);
    expect(writerLaneWireIdOf("gsbuilder")).toBe(4);
    expect(writerLaneWireIdOf("cslevel2")).toBe(5);
    expect(writerLaneWireIdOf("gateway")).toBe(6);
    expect(writerLaneWireIdOf("inet_mirror")).toBe(1);
    expect(sentinelChannelWireIdOf("alert")).toBe(1);
    expect(sentinelChannelWireIdOf("blocked")).toBe(7);
    expect(sentinelChannelWireIdOf("unknown")).toBe(0);
    expect(sentinelChannelWireIdOf("non_sports_drop")).toBe(8);
  });

  test("decoding prefers the lane and falls back to the sentinel class", () => {
    expect(writerLaneIdOfWireId(1)).toBe("inet_mirror");
    expect(writerLaneIdOfWireId(3)).toBe("internet");
    expect(writerLaneIdOfWireId(0)).toBe("unknown");
    expect(writerLaneIdOfWireId(7)).toBe("blocked");
    expect(writerLaneIdOfWireId(8)).toBe("non_sports_drop");
    expect(writerLaneIdOfWireId(99)).toBeNull();
    expect(Object.keys(WRITER_LANE_BY_WIRE_ID).sort()).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ]);
    expect(Object.keys(SENTINEL_CHANNEL_BY_WIRE_ID).sort()).toEqual([
      "0",
      "7",
      "8",
    ]);
    expect(Object.keys(WRITER_LANE_WIRE_ID).sort()).toEqual([
      "cslevel2",
      "gateway",
      "gsbuilder",
      "gslive",
      "inet_mirror",
      "internet",
    ]);
    expect(Object.keys(SENTINEL_CHANNEL_WIRE_ID).sort()).toEqual([
      "alert",
      "blocked",
      "non_sports_drop",
      "unknown",
    ]);
  });
});

describe("boundary parsing", () => {
  test("parses canonical ids and external spellings, and refuses the rest", () => {
    expect(parseVenueId("polymarket")).toBe("polymarket");
    expect(parseVenueId("  F402 ")).toBe("f402");
    expect(parseVenueId("Fantasy402")).toBe("f402");
    expect(parseVenueId("GS-LIVE")).toBe("gslive_partner118");
    expect(parseVenueId("ctf")).toBe("polymarket");
    expect(parseVenueId("r2")).toBe("lakehouse");
    expect(parseVenueId("internal")).toBe("desk");
    expect(parseVenueId("coinbase")).toBeNull();
    expect(parseVenueId("")).toBeNull();
    expect(parseVenueId(null)).toBeNull();
    expect(parseVenueId(42)).toBeNull();
  });

  test("type guards agree with the registries and reject lookalikes", () => {
    expect(isVenueId("f402")).toBe(true);
    expect(isVenueId("internal")).toBe(false);
    expect(isVenueId("f402 ")).toBe(false);
    expect(isOriginDomainId("ORIGIN_EXCHANGE_KALSHI_REGULATED")).toBe(true);
    expect(isOriginDomainId("f402")).toBe(false);
    expect(isWriterLaneId("cslevel2")).toBe(true);
    expect(isWriterLaneId("alert")).toBe(false);
    expect(isSentinelChannelId("alert")).toBe(true);
  });

  test("venueEntry is total for every declared VenueId", () => {
    for (const id of Object.keys(VENUE_REGISTRY) as VenueId[]) {
      expect(venueEntry(id).venueId).toBe(id);
    }
  });
});
