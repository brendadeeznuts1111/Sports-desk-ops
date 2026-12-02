/**
 * @file lib/manager_tools_config.ts
 * @description Manager Tools configuration that must not be a silent library default.
 * The partner id comes from an explicit option or `GSLIVE_PARTNER_ID` in the environment;
 * a missing or malformed value throws `ManagerPartnerIdMissingError` at the point of use.
 */

export const MANAGER_PARTNER_ID_ENV = "GSLIVE_PARTNER_ID" as const;

export class ManagerPartnerIdMissingError extends Error {
  override readonly name = "ManagerPartnerIdMissingError";
  constructor(detail: string) {
    super(
      `Manager Tools partner id is not configured: ${detail} — pass partnerId explicitly or set ${MANAGER_PARTNER_ID_ENV}`,
    );
  }
}

function parsePartnerId(raw: string | number, label: string): number {
  const text = String(raw).trim();
  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new ManagerPartnerIdMissingError(
      `${label} is not a positive integer`,
    );
  }
  return Number(text);
}

/** Resolve the partner id: explicit option first, then the environment; never a constant. */
export function resolveManagerPartnerId(
  options: {
    readonly partnerId?: string | number | undefined;
    readonly read?: (name: string) => string | undefined;
  } = {},
): number {
  if (options.partnerId !== undefined) {
    return parsePartnerId(options.partnerId, "partnerId option");
  }
  const read = options.read ?? ((name: string) => Bun.env[name]);
  const fromEnv = read(MANAGER_PARTNER_ID_ENV);
  if (fromEnv === undefined || fromEnv.trim() === "") {
    throw new ManagerPartnerIdMissingError(
      `${MANAGER_PARTNER_ID_ENV} is unset`,
    );
  }
  return parsePartnerId(fromEnv, MANAGER_PARTNER_ID_ENV);
}
