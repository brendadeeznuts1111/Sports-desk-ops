/**
 * Synthetic watchlist source for tests (issue #304). The roster no longer lives in source, so
 * tests that read the registry point it at `tests/fixtures/watchlist/synthetic_watchlist.json`
 * (synthetic `SYNTH_*` ids only). Setting the env var too lets spawned CLIs inherit the source.
 */
// ast-grep-ignore: node-fs-read-write-file -- sync read inside the synchronous watchlist loader.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  WATCHLIST_PATH_ENV,
  configureWatchlistSource,
} from "../../lib/gslive_manager_watchlist.ts";

export const SYNTHETIC_WATCHLIST_PATH = join(
  import.meta.dir,
  "..",
  "fixtures",
  "watchlist",
  "synthetic_watchlist.json",
);

export const SYNTHETIC_DOWNLINE_PATH = join(
  import.meta.dir,
  "..",
  "fixtures",
  "watchlist",
  "synthetic_downline.json",
);

/** Point this test process (and any CLI it spawns) at the synthetic roster. */
export function useSyntheticWatchlist(): void {
  process.env[WATCHLIST_PATH_ENV] = SYNTHETIC_WATCHLIST_PATH;
  configureWatchlistSource({ path: SYNTHETIC_WATCHLIST_PATH });
}

/**
 * Env for a spawned CLI: Bun's spawn does not see `process.env` writes made at runtime, so
 * pass the synthetic source explicitly.
 */
export function syntheticWatchlistEnv(): Record<string, string | undefined> {
  return { ...Bun.env, [WATCHLIST_PATH_ENV]: SYNTHETIC_WATCHLIST_PATH };
}

/**
 * For server tests that derive signals from the checkout's committed `docs/graph-live-feed.json`:
 * watch the accounts that feed already names, read at runtime through an injected loader. No
 * login is copied into source or fixtures; the roster is whatever the committed artifact holds.
 */
export function useWatchlistFromCheckoutFeed(
  feedPath: string = join(
    import.meta.dir,
    "..",
    "..",
    "docs",
    "graph-live-feed.json",
  ),
): void {
  configureWatchlistSource({
    label: "checkout docs/graph-live-feed.json",
    loader: () => {
      const feed = JSON.parse(readFileSync(feedPath, "utf8")) as {
        pendingBets?: ReadonlyArray<Record<string, unknown>>;
      };
      const rows = new Map<string, Record<string, unknown>>();
      for (const bet of feed.pendingBets ?? []) {
        const login = bet["f402CustomerId"];
        if (typeof login !== "string" || login.trim() === "") continue;
        if (rows.has(login.toUpperCase())) continue;
        const agent = bet["agentOwner"];
        const wallet = bet["proxyWallet"];
        rows.set(login.toUpperCase(), {
          rank: rows.size + 1,
          customerLogin: login,
          agentId:
            typeof agent === "string" && agent !== "" ? agent : "UNKNOWN",
          proxyWallet:
            typeof wallet === "string" && /^0x[0-9a-fA-F]{40}$/.test(wallet)
              ? wallet
              : null,
          category: "INTERNAL_F402_SHARP",
        });
      }
      return [...rows.values()];
    },
  });
}
