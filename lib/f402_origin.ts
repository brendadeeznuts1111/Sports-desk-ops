/**
 * @file lib/f402_origin.ts
 * @description The one portal origin the desk talks to when nothing overrides it.
 *
 * The `.com` host answers HTTP 403 for a session minted against `.net`, and the
 * ticker daemon turned that into a silent unauthorized loop on 2026-12-13. Every
 * defaulting entry point names this constant, so the copies cannot drift back to
 * a host that only looks plausible.
 */

export const DEFAULT_F402_ORIGIN = "https://www.fantasy402.net";

/** `F402_BASE_URL` when set (and non-blank), else the live origin; a trailing slash is dropped. */
export function resolveF402Origin(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  return (env["F402_BASE_URL"]?.trim() || DEFAULT_F402_ORIGIN).replace(
    /\/$/,
    "",
  );
}
