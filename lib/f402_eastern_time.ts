/**
 * @file lib/f402_eastern_time.ts
 * @description Fantasy402 server timestamps (`InsertDateTime`, `AccessDateTime`, `AcceptedDateTime`,
 * `GameDateTime`, `POSTEDDATETIME`, `TranDateTime`) are `YYYY-MM-DD HH:MM:SS[.fff]` wall clock with no
 * zone. `docs/evidence/capture-requests.md` places them in the portal zone, America/New_York, so reading
 * them as UTC shifts every row by four or five hours. One parser for every reader, DST-aware.
 *
 * The EST/EDT conclusion rests on one EST sample; the EDT branch follows the IANA zone, not a capture.
 */

export const F402_SERVER_TIME_ZONE = "America/New_York";

const EXPLICIT_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const WALL_CLOCK =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

// Built once: an `Intl.DateTimeFormat` per row costs ~25 µs (measured in `lib/bet_flags.ts`).
const SERVER_ZONE_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: F402_SERVER_TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const SERVER_ZONE_YMD = new Intl.DateTimeFormat("en-CA", {
  timeZone: F402_SERVER_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Epoch ms -> the portal's calendar date (`YYYY-MM-DD`, America/New_York). `NaN` input throws `RangeError`. */
export function f402ServerDateYmd(epochMs: number): string {
  return SERVER_ZONE_YMD.format(new Date(epochMs));
}

function serverZoneOffsetMsAt(epochMs: number): number {
  // One pass over the parts, no per-field lookup. A missing part stays `NaN`, as before.
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  let hour = Number.NaN;
  let minute = Number.NaN;
  let second = Number.NaN;
  for (const part of SERVER_ZONE_PARTS.formatToParts(new Date(epochMs))) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }
  return Date.UTC(year, month - 1, day, hour, minute, second) - epochMs;
}

/**
 * Server wall clock (encoded as if UTC) -> epoch ms. Two passes resolve the offset at the real
 * instant, so a stamp just after a DST switch takes the new offset. The offset formatter has second
 * precision, so it runs on the whole second and the fraction is added back unchanged.
 */
export function f402ServerWallClockToEpochMs(wallMs: number): number {
  const fractionMs = ((wallMs % 1000) + 1000) % 1000;
  const wholeSecondMs = wallMs - fractionMs;
  const offset = serverZoneOffsetMsAt(
    wholeSecondMs - serverZoneOffsetMsAt(wholeSecondMs),
  );
  return wholeSecondMs - offset + fractionMs;
}

/**
 * An F402 server timestamp -> epoch ms. A stamp with an explicit `Z` or UTC offset is already an
 * instant and is taken as written; a bare wall clock is read in America/New_York. `NaN` for anything
 * else, the same contract as `Date.parse`, so callers keep their `Number.isFinite` guards.
 */
export function parseF402ServerTimestampMs(value: unknown): number {
  if (typeof value !== "string") return Number.NaN;
  const text = value.trim();
  if (text === "") return Number.NaN;
  if (EXPLICIT_ZONE.test(text)) return Date.parse(text.replace(" ", "T"));
  const wall = WALL_CLOCK.exec(text);
  if (wall === null) return Number.NaN;
  const [, year, month, day, hour, minute, second = "00", fraction = "0"] =
    wall;
  const [mo, d, h, mi, s] = [month, day, hour, minute, second].map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59)
    return Number.NaN;
  const wallMs = Date.UTC(
    Number(year),
    mo - 1,
    d,
    h,
    mi,
    s,
    Number(fraction.slice(0, 3).padEnd(3, "0")),
  );
  const check = new Date(wallMs);
  if (check.getUTCDate() !== d || check.getUTCMonth() !== mo - 1)
    return Number.NaN;
  return f402ServerWallClockToEpochMs(wallMs);
}
