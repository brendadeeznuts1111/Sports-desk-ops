/**
 * @file lib/partner_gateway/validate_wager_against_board.ts
 * @description Pure Tier-1 check of one wager against a read-only board view.
 *
 * Bet-Path-Audit: lib/partner_gateway/ is a standalone read-only board check.
 * It is unwired from bet execution and must not be imported by bet-path modules.
 * This module performs no I/O and imports no bet-path module.
 *
 * Reasons accumulate in check order. A stale board can also have an unmapped
 * event and a line that moved. The default policy is fail-closed: a price the
 * board cannot price is rejected, and `maxBoardAgeMs` cannot exceed the
 * xml-ingest sink SLA.
 */

import type {
  Cents,
  EventId,
  LineHundredths,
  TraceId,
  WagerId,
} from "../../design/domain-branded-types.ts";
import { XML_INGEST_SINK } from "../../src/lib/xml_ingest_r2_publish.ts";
import type { BoardView } from "./board_view.ts";

export const DEFAULT_GATEWAY_TOLERANCE_POLICY = {
  maxBoardAgeMs: 60_000,
  maxLineMoveHundredths: 50,
  onPriceNotEvaluable: "reject",
} as const satisfies GatewayTolerancePolicy;

export type GatewayPricePolicy = "reject" | "allow";

export interface GatewayTolerancePolicy {
  readonly maxBoardAgeMs: number;
  readonly maxLineMoveHundredths: number;
  readonly onPriceNotEvaluable: GatewayPricePolicy;
}

export const GATEWAY_REJECT_CODES = [
  "BOARD_UNAVAILABLE",
  "BOARD_STALE",
  "EVENT_UNMAPPED",
  "EVENT_ID_MISSING",
  "MARKET_NOT_ON_BOARD",
  "MARKET_AMBIGUOUS",
  "LINE_UNKNOWN_ON_BOARD",
  "LINE_MOVED_BEYOND_TOLERANCE",
  "PRICE_NOT_EVALUABLE",
  "PRICE_MOVED_BEYOND_TOLERANCE",
] as const;

export type GatewayRejectCode = (typeof GATEWAY_REJECT_CODES)[number];

export interface GatewayRejectReason {
  readonly code: GatewayRejectCode;
  readonly detail: string;
}

export interface WagerBoardCheckInput {
  readonly traceId: TraceId;
  readonly wagerId: WagerId;
  /** Null, or `eventId(0)`, when the ticket has no usable event id. */
  readonly eventId: EventId | null;
  /** False when the event did not map onto the board's taxonomy. */
  readonly eventMapped: boolean;
  readonly marketKey15: number | null;
  /**
   * Zero-based alternate-line ordinal from the Tier-0 CSR range.
   * Null when the wager does not name an alt.
   */
  readonly altOrdinal8: number | null;
  readonly lineHundredths: LineHundredths | null;
  readonly priceCents: Cents | null;
  readonly nowEpochMs: number;
}

export interface WagerBoardVerdict {
  readonly ok: boolean;
  readonly traceId: TraceId;
  readonly wagerId: WagerId;
  readonly reasons: readonly GatewayRejectReason[];
  readonly generationU32: number | null;
  readonly resolvedOrdinal: number | null;
}

function reason(code: GatewayRejectCode, detail: string): GatewayRejectReason {
  return { code, detail };
}

function invalid(detail: string): never {
  throw new Error(`ERR_GATEWAY_POLICY_INVALID: ${detail}`);
}

/** Fail closed on a policy that would accept a board older than the sink SLA. */
export function assertGatewayTolerancePolicy(
  policy: GatewayTolerancePolicy,
): void {
  if (
    !Number.isInteger(policy.maxBoardAgeMs) ||
    policy.maxBoardAgeMs < 0 ||
    policy.maxBoardAgeMs > XML_INGEST_SINK.slaMs
  ) {
    invalid(
      `maxBoardAgeMs ${policy.maxBoardAgeMs} is outside 0..XML_INGEST_SINK.slaMs ${XML_INGEST_SINK.slaMs}`,
    );
  }
  if (
    !Number.isInteger(policy.maxLineMoveHundredths) ||
    policy.maxLineMoveHundredths < 0
  ) {
    invalid(
      `maxLineMoveHundredths ${policy.maxLineMoveHundredths} must be an integer >= 0`,
    );
  }
  if (
    policy.onPriceNotEvaluable !== "reject" &&
    policy.onPriceNotEvaluable !== "allow"
  ) {
    invalid(
      `onPriceNotEvaluable ${String(policy.onPriceNotEvaluable)} must be reject or allow`,
    );
  }
}

function movedBeyond(delta: number, tolerance: number): boolean {
  return delta > tolerance || -delta > tolerance;
}

function ordinalResolves(ordinal: number | null, rowCount: number): boolean {
  return (
    ordinal !== null &&
    Number.isInteger(ordinal) &&
    ordinal >= 0 &&
    ordinal <= 255 &&
    ordinal < rowCount
  );
}

export class WagerBoardCheck {
  static validate(
    input: WagerBoardCheckInput,
    board: BoardView | null,
    policy: GatewayTolerancePolicy = DEFAULT_GATEWAY_TOLERANCE_POLICY,
  ): WagerBoardVerdict {
    assertGatewayTolerancePolicy(policy);
    const reasons: GatewayRejectReason[] = [];
    if (board === null) {
      reasons.push(reason("BOARD_UNAVAILABLE", "no board snapshot is loaded"));
    } else {
      const age = input.nowEpochMs - board.dataWindowMaxEpochMs;
      if (!Number.isFinite(age) || age < 0 || age > policy.maxBoardAgeMs) {
        reasons.push(
          reason(
            "BOARD_STALE",
            `board age ${age}ms exceeds maxBoardAgeMs ${policy.maxBoardAgeMs}`,
          ),
        );
      }
    }
    if (input.eventId === null || input.eventId === 0) {
      reasons.push(
        reason("EVENT_ID_MISSING", "wager has no event id in 1..4294967295"),
      );
    }
    if (!input.eventMapped) {
      reasons.push(reason("EVENT_UNMAPPED", "wager event is not mapped"));
    }

    let resolved: { readonly key: number; readonly ordinal: number } | null =
      null;
    if (board !== null && input.eventId !== null && input.eventId !== 0) {
      const eventId = input.eventId;
      if (input.marketKey15 === null) {
        reasons.push(reason("MARKET_NOT_ON_BOARD", "wager has no market key"));
      } else {
        const key = board.probeKey(eventId, input.marketKey15);
        const count = board.rowCount(key);
        if (key < 0 || count < 1) {
          reasons.push(
            reason(
              "MARKET_NOT_ON_BOARD",
              `event ${eventId} market ${input.marketKey15} is not on generation ${board.generationU32}`,
            ),
          );
        } else if (count > 1 && !ordinalResolves(input.altOrdinal8, count)) {
          reasons.push(
            reason(
              "MARKET_AMBIGUOUS",
              `event ${eventId} market ${input.marketKey15} has ${count} lines and no alt ordinal`,
            ),
          );
        } else if (
          count === 1 &&
          input.altOrdinal8 !== null &&
          input.altOrdinal8 !== 0
        ) {
          reasons.push(
            reason(
              "MARKET_NOT_ON_BOARD",
              `alt ordinal ${input.altOrdinal8} is outside the single line`,
            ),
          );
        } else {
          const ordinal = count === 1 ? 0 : input.altOrdinal8;
          if (ordinal === null) {
            reasons.push(
              reason(
                "MARKET_AMBIGUOUS",
                `event ${eventId} market ${input.marketKey15} has ${count} lines and no alt ordinal`,
              ),
            );
          } else {
            resolved = { key, ordinal };
          }
        }
      }
    }

    if (board !== null && resolved !== null) {
      if (board.isLineUnknownAt(resolved.key, resolved.ordinal)) {
        reasons.push(
          reason(
            "LINE_UNKNOWN_ON_BOARD",
            `generation ${board.generationU32} ordinal ${resolved.ordinal} has no priced line`,
          ),
        );
      } else if (input.lineHundredths !== null) {
        const boardLine = board.lineAt(resolved.key, resolved.ordinal);
        const delta = boardLine - input.lineHundredths;
        if (movedBeyond(delta, policy.maxLineMoveHundredths)) {
          reasons.push(
            reason(
              "LINE_MOVED_BEYOND_TOLERANCE",
              `line moved ${delta} hundredths, tolerance ${policy.maxLineMoveHundredths}`,
            ),
          );
        }
      }
    }

    const boardPrice =
      board !== null && resolved !== null
        ? board.priceCentsAt(resolved.key, resolved.ordinal)
        : null;
    if (boardPrice === null || input.priceCents === null) {
      if (policy.onPriceNotEvaluable === "reject") {
        reasons.push(
          reason("PRICE_NOT_EVALUABLE", "board price or wager price is absent"),
        );
      }
    } else {
      const delta = boardPrice - input.priceCents;
      if (movedBeyond(delta, policy.maxLineMoveHundredths)) {
        reasons.push(
          reason(
            "PRICE_MOVED_BEYOND_TOLERANCE",
            `price moved ${delta} cents, tolerance ${policy.maxLineMoveHundredths}`,
          ),
        );
      }
    }

    return {
      ok: reasons.length === 0,
      traceId: input.traceId,
      wagerId: input.wagerId,
      reasons,
      generationU32: board === null ? null : board.generationU32,
      resolvedOrdinal: resolved === null ? null : resolved.ordinal,
    };
  }
}

export function validateWagerAgainstBoard(
  input: WagerBoardCheckInput,
  board: BoardView | null,
  policy: GatewayTolerancePolicy = DEFAULT_GATEWAY_TOLERANCE_POLICY,
): WagerBoardVerdict {
  return WagerBoardCheck.validate(input, board, policy);
}
