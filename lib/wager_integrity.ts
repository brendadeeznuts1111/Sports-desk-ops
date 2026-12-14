/** Shared checks for a normalized leg and the two live position feeds. */
export const ERR_SD_WAGER_STATE_INVALID = "ERR_SD_WAGER_STATE_INVALID";
export const ERR_SD_RESULT_SIGN_MISMATCH = "ERR_SD_RESULT_SIGN_MISMATCH";
export const ERR_SD_R2_REPORT_UNAVAILABLE = "ERR_SD_R2_REPORT_UNAVAILABLE";
export const ERR_SD_JOIN_CUSTOMER_CONFLICT = "ERR_SD_JOIN_CUSTOMER_CONFLICT";

type WagerFaultCode =
  | typeof ERR_SD_WAGER_STATE_INVALID
  | typeof ERR_SD_RESULT_SIGN_MISMATCH
  | typeof ERR_SD_R2_REPORT_UNAVAILABLE
  | typeof ERR_SD_JOIN_CUSTOMER_CONFLICT;

/** Callers can record the code without logging a customer's identity or ticket. */
export class WagerIntegrityError extends Error {
  constructor(
    readonly code: WagerFaultCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "WagerIntegrityError";
  }
}

export type WagerLifecycleState = "PENDING" | "WON" | "LOST" | "PUSH" | "VOID";

export interface NormalizedWagerLeg {
  readonly ticketNumber: number;
  readonly customerId: number;
  readonly state: WagerLifecycleState;
  readonly riskCents: number;
  readonly toWinCents: number;
  readonly netResultCents: number;
}

const aliases = new Map<string, WagerLifecycleState>([
  ["P", "PENDING"],
  ["PENDING", "PENDING"],
  ["OPEN", "PENDING"],
  ["W", "WON"],
  ["WIN", "WON"],
  ["WON", "WON"],
  ["L", "LOST"],
  ["LOSS", "LOST"],
  ["LOSE", "LOST"],
  ["LOST", "LOST"],
  ["X", "PUSH"],
  ["PUSH", "PUSH"],
  ["TIE", "PUSH"],
  ["V", "VOID"],
  ["VOID", "VOID"],
  ["CANCEL", "VOID"],
  ["CANCELED", "VOID"],
  ["CANCELLED", "VOID"],
]);

/** Only compare labels and net amounts measured at the same scope. */
export function verifyWagerResult(
  rawStatus: string,
  netResultCents: number,
): WagerLifecycleState {
  const state =
    typeof rawStatus === "string"
      ? aliases.get(rawStatus.trim().toUpperCase())
      : undefined;
  if (!state)
    throw new WagerIntegrityError(
      ERR_SD_WAGER_STATE_INVALID,
      "Unknown wager status",
    );
  const expectedSign = state === "WON" ? 1 : state === "LOST" ? -1 : 0;
  if (
    !Number.isSafeInteger(netResultCents) ||
    Math.sign(netResultCents) !== expectedSign
  ) {
    throw new WagerIntegrityError(
      ERR_SD_RESULT_SIGN_MISMATCH,
      `Invalid signed net cents for ${state}`,
    );
  }
  return state;
}

export function classifyAndVerifyWagerLeg(
  raw: Omit<NormalizedWagerLeg, "state"> & { readonly rawStatus: string },
): NormalizedWagerLeg {
  const { ticketNumber, customerId, riskCents, toWinCents, netResultCents } =
    raw;
  if (
    !positiveId(ticketNumber) ||
    !positiveId(customerId) ||
    !Number.isSafeInteger(riskCents) ||
    riskCents < 0 ||
    !Number.isSafeInteger(toWinCents) ||
    toWinCents < 0
  ) {
    throw new WagerIntegrityError(
      ERR_SD_WAGER_STATE_INVALID,
      "Invalid identifier or unsigned cents",
    );
  }
  const state = verifyWagerResult(raw.rawStatus, netResultCents);
  return {
    ticketNumber,
    customerId,
    state,
    riskCents,
    toWinCents,
    netResultCents,
  };
}

function positiveId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Preserve opaque identifiers (including leading zeroes) without numeric coercion. */
export function liveIdentifier(value: unknown): string | null {
  if (typeof value === "number")
    return positiveId(value) ? String(value) : null;
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id && !/^0+$/.test(id) ? id : null;
}

type LiveId = string | number;

export function joinPendingToGSLiveTicker<
  TPending extends {
    readonly ticketNumber: LiveId;
    readonly customerId: LiveId;
  },
  TTicker extends { readonly WagerNumber: LiveId; readonly customerId: LiveId },
>(
  pending: TPending,
  ticker: TTicker,
): { readonly pending: TPending; readonly ticker: TTicker } {
  const ticket = liveIdentifier(pending.ticketNumber);
  if (!ticket || ticket !== liveIdentifier(ticker.WagerNumber)) {
    throw new WagerIntegrityError(
      ERR_SD_JOIN_CUSTOMER_CONFLICT,
      "Missing or conflicting ticket identity",
    );
  }
  const customer = liveIdentifier(pending.customerId)?.toUpperCase();
  if (
    !customer ||
    customer !== liveIdentifier(ticker.customerId)?.toUpperCase()
  ) {
    throw new WagerIntegrityError(
      ERR_SD_JOIN_CUSTOMER_CONFLICT,
      "Missing or conflicting customer identity",
    );
  }
  return { pending, ticker };
}
