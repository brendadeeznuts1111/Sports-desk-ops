import { runDashboardSession } from "./run_dashboard_session.ts";

process.exitCode = await runDashboardSession("logout", Bun.argv.slice(2));
