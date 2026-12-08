/**
 * @file lib/venue_cold_registry.ts
 * @description Cold Array-of-Structures (AoS) venue & vendor metadata registry joined OFF the
 * hot SoA path via uint16 `vendorId` / `venueId` keys.
 *
 * Maps the four existing tradeable venues in `VENUE_REGISTRY` (`f402`, `gslive_partner118`,
 * `kalshi`, `polymarket`) to their numeric SoA identifiers.
 *
 * `NOVIG` (code 12) is exported strictly as a reserved uint16 constant with NO live registry
 * entry and NO adapter.
 *
 * HARD RULE (TYPE / DATA ONLY):
 * `circuitState`, `maxUnhedgedCents`, `thinBookRejects`, and `THIN_BOOK_REJECT_TRIP_THRESHOLD`
 * are declarative metadata only. No placement, hedge, staging, cap, or execution module may
 * import this file or read/enforce those fields. Enforced by `tests/venue_type_guard.test.ts`.
 */

import {
  VENUE_REGISTRY,
  type TradeableVenueId,
} from "./domain_venue_registry.ts";
import {
  EXPOSURE_VENDOR_ID,
  EXPOSURE_VENDOR_TYPE,
  LIQUIDITY_VENDOR_ID,
  LIQUIDITY_VENDOR_TYPE,
  SOA_VENUE_ID,
  SOA_VENUE_TYPE,
} from "./venue_book_soa.ts";

/**
 * Reserved numeric venue ID constant for Novig (`12`).
 * Intentionally NOT present in `COLD_VENUE_REGISTRY` or `VENUE_REGISTRY`.
 */
export const RESERVED_VENUE_ID_NOVIG = SOA_VENUE_ID.NOVIG;

/** Data-only circuit-breaker trip threshold constant for thin-book rejects (never enforced). */
export const THIN_BOOK_REJECT_TRIP_THRESHOLD = 3 as const;

/** Data-only circuit state enum (not wired to placement, staging, hedging, or kill switches). */
export type CircuitState = "OPEN" | "MAKER_ONLY" | "HALTED";

export type ExposureVendorTypeLabel =
  "PPH_PLATFORM" | "ODDS_FEED" | "BROKER_CLEARING" | "RISK_SURVEILLANCE";

export type LiquidityVendorTypeLabel =
  "DIRECT_EXCHANGE_API" | "ODDS_FEED" | "BROKER_CLEARING";

export type ColdVendorTypeLabel =
  ExposureVendorTypeLabel | LiquidityVendorTypeLabel;

export type ColdVenueTypeLabel =
  "HOUSE_SPORTSBOOK" | "PREDICTION_CLOB" | "P2P_EXCHANGE" | "AGGREGATOR";

export const EXPOSURE_VENDOR_TYPE_NAMES: Readonly<
  Record<number, ExposureVendorTypeLabel>
> = Object.freeze({
  [EXPOSURE_VENDOR_TYPE.PPH_PLATFORM]: "PPH_PLATFORM",
  [EXPOSURE_VENDOR_TYPE.ODDS_FEED]: "ODDS_FEED",
  [EXPOSURE_VENDOR_TYPE.BROKER_CLEARING]: "BROKER_CLEARING",
  [EXPOSURE_VENDOR_TYPE.RISK_SURVEILLANCE]: "RISK_SURVEILLANCE",
});

export const LIQUIDITY_VENDOR_TYPE_NAMES: Readonly<
  Record<number, LiquidityVendorTypeLabel>
> = Object.freeze({
  [LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API]: "DIRECT_EXCHANGE_API",
  [LIQUIDITY_VENDOR_TYPE.ODDS_FEED]: "ODDS_FEED",
  [LIQUIDITY_VENDOR_TYPE.BROKER_CLEARING]: "BROKER_CLEARING",
});

export const SOA_VENUE_TYPE_NAMES: Readonly<
  Record<number, ColdVenueTypeLabel>
> = Object.freeze({
  [SOA_VENUE_TYPE.HOUSE_SPORTSBOOK]: "HOUSE_SPORTSBOOK",
  [SOA_VENUE_TYPE.PREDICTION_CLOB]: "PREDICTION_CLOB",
  [SOA_VENUE_TYPE.P2P_EXCHANGE]: "P2P_EXCHANGE",
  [SOA_VENUE_TYPE.AGGREGATOR]: "AGGREGATOR",
});

export interface ColdVenueRecord {
  readonly domainVenueId: TradeableVenueId;
  readonly vendorId: number;
  readonly venueId: number;
  readonly vendorTypeCode: number;
  readonly vendorType: ColdVendorTypeLabel;
  readonly venueTypeCode: number;
  readonly venueType: ColdVenueTypeLabel;
  readonly label: string;
  /** Public read-only API / asset path prefix (empty string when no unauthenticated public path exists). */
  readonly publicPath: string;
  /** DATA/TYPE ONLY — never read or enforced in placement, hedge, staging, or execution paths. */
  readonly circuitState: CircuitState;
  /** DATA/TYPE ONLY — never read or enforced in placement, hedge, staging, or execution paths. */
  readonly maxUnhedgedCents: bigint;
  /** DATA/TYPE ONLY — never read or enforced in placement, hedge, staging, or execution paths. */
  readonly thinBookRejects: number;
}

export const COLD_VENUE_REGISTRY: readonly ColdVenueRecord[] = Object.freeze([
  Object.freeze({
    domainVenueId: "f402",
    vendorId: EXPOSURE_VENDOR_ID.FANTASY_402,
    venueId: SOA_VENUE_ID.FANTASY_402,
    vendorTypeCode: EXPOSURE_VENDOR_TYPE.PPH_PLATFORM,
    vendorType: "PPH_PLATFORM",
    venueTypeCode: SOA_VENUE_TYPE.HOUSE_SPORTSBOOK,
    venueType: "HOUSE_SPORTSBOOK",
    label: VENUE_REGISTRY.f402.displayLabel,
    publicPath: "/cloud/api/Manager/getBetTicker",
    circuitState: "OPEN",
    maxUnhedgedCents: 0n,
    thinBookRejects: 0,
  }),
  Object.freeze({
    domainVenueId: "gslive_partner118",
    vendorId: EXPOSURE_VENDOR_ID.PARTNER_118,
    venueId: SOA_VENUE_ID.PARTNER_118,
    vendorTypeCode: EXPOSURE_VENDOR_TYPE.PPH_PLATFORM,
    vendorType: "PPH_PLATFORM",
    venueTypeCode: SOA_VENUE_TYPE.HOUSE_SPORTSBOOK,
    venueType: "HOUSE_SPORTSBOOK",
    label: VENUE_REGISTRY.gslive_partner118.displayLabel,
    publicPath: "",
    circuitState: "OPEN",
    maxUnhedgedCents: 0n,
    thinBookRejects: 0,
  }),
  Object.freeze({
    domainVenueId: "kalshi",
    vendorId: LIQUIDITY_VENDOR_ID.KALSHI_DIRECT,
    venueId: SOA_VENUE_ID.KALSHI,
    vendorTypeCode: LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
    vendorType: "DIRECT_EXCHANGE_API",
    venueTypeCode: SOA_VENUE_TYPE.PREDICTION_CLOB,
    venueType: "PREDICTION_CLOB",
    label: VENUE_REGISTRY.kalshi.displayLabel,
    publicPath: "/trade-api/v2",
    circuitState: "OPEN",
    maxUnhedgedCents: 0n,
    thinBookRejects: 0,
  }),
  Object.freeze({
    domainVenueId: "polymarket",
    vendorId: LIQUIDITY_VENDOR_ID.POLYMARKET_US_DIRECT,
    venueId: SOA_VENUE_ID.POLYMARKET_US,
    vendorTypeCode: LIQUIDITY_VENDOR_TYPE.DIRECT_EXCHANGE_API,
    vendorType: "DIRECT_EXCHANGE_API",
    venueTypeCode: SOA_VENUE_TYPE.PREDICTION_CLOB,
    venueType: "PREDICTION_CLOB",
    label: VENUE_REGISTRY.polymarket.displayLabel,
    publicPath: "/book",
    circuitState: "OPEN",
    maxUnhedgedCents: 0n,
    thinBookRejects: 0,
  }),
]);

export function coldVenueByNumericId(venueId: number): ColdVenueRecord | null {
  for (let i = 0; i < COLD_VENUE_REGISTRY.length; i++) {
    const entry = COLD_VENUE_REGISTRY[i]!;
    if (entry.venueId === venueId) return entry;
  }
  return null;
}

export function coldVenueByDomainId(
  domainVenueId: TradeableVenueId,
): ColdVenueRecord | null {
  for (let i = 0; i < COLD_VENUE_REGISTRY.length; i++) {
    const entry = COLD_VENUE_REGISTRY[i]!;
    if (entry.domainVenueId === domainVenueId) return entry;
  }
  return null;
}
