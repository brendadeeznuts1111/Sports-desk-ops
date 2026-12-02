/**
 * Tab ↔ URL mapping for the React dashboard.
 *
 * The dev:api host (`scripts/dev_dashboard.ts` `uiRoutes`) mounts the app at `/`, `/app`,
 * `/app/*`, and one top-level path per tab, so tab links are relative (`?tab=…`) and the path
 * resolver only looks at the last segment. That makes `/app/live-bets` and `/wagers` both open the
 * wagers tab, while an explicit `?tab=` still wins. (`/live-bets` itself is the daemon's static
 * page, not this app; tests/site_manifest_dead_paths.test.ts pins each tab's mount.)
 */
import { DASHBOARD_DEFAULT_TAB } from "./config/dashboard.ts";
import type { DashboardTabId } from "./types.ts";

/** Every tab id, in nav order. */
export const TAB_IDS: readonly DashboardTabId[] = [
  "surveillance",
  "customers",
  "terminal",
  "rankings",
  "wagers",
  "bet-ticker",
  "r2",
  "alerts",
  "shadow",
];

const PATH_TABS: Readonly<Record<string, DashboardTabId>> = {
  "live-bets": "wagers",
  wagers: "wagers",
  "bet-ticker": "bet-ticker",
  customers: "customers",
  "risk-overview": "surveillance",
  telemetry: "surveillance",
  surveillance: "surveillance",
  shadow: "shadow",
  terminal: "terminal",
  rankings: "rankings",
  alerts: "alerts",
  r2: "r2",
};

export function isDashboardTab(value: string | null): value is DashboardTabId {
  return value !== null && (TAB_IDS as readonly string[]).includes(value);
}

/**
 * Resolve the initial tab: explicit `?tab=`, then the last path segment, then the configured
 * `[panels].default_tab` (Risk Overview / surveillance unless `dashboard.toml` says otherwise).
 */
export function resolveInitialTab(
  search: string,
  pathname: string,
): DashboardTabId {
  const fromQuery = new URLSearchParams(search).get("tab");
  if (isDashboardTab(fromQuery)) return fromQuery;
  const segment = pathname.split("/").filter(Boolean).pop() ?? "";
  return PATH_TABS[segment] ?? DASHBOARD_DEFAULT_TAB;
}

/** A relative link that carries the tab; resolves under both `/` and `/app/`. */
export function tabHref(tab: DashboardTabId): string {
  return `?tab=${tab}`;
}
