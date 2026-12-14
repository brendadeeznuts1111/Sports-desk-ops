/** Explicit local export only. The web renderer never writes ledger data to disk. */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { listAlerts } from "../lib/alerts.ts";
import { incidentSnapshot } from "../lib/incident_snapshot.ts";
import { IncidentCharts } from "../lib/incident_charts.ts";

export async function exportIncident(
  id: string,
  rows: readonly unknown[],
  dir: string,
) {
  const snapshot = incidentSnapshot(rows, id);
  if (!snapshot) throw new Error("ERR_INCIDENT_MISSING");
  const bytes = await new IncidentCharts(snapshot)
    .card()
    .png({ compressionLevel: 6 })
    .bytes();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // The snapshot schema restricts delivery ids to one safe path component.
  const target = resolve(dir, id + ".png");
  await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
  return target;
}

if (import.meta.main) {
  const id = Bun.argv[2];
  if (
    id === "--help" ||
    !id ||
    !/^[A-Za-z0-9_-]{1,96}$/.test(id) ||
    Bun.argv.length !== 3
  ) {
    console.log(
      "Usage: bun --no-env-file scripts/export_incident.ts <delivery-id>\nWrites a new private PNG under audit/incidents. Existing exports are preserved.",
    );
    process.exitCode = id === "--help" ? 0 : 2;
  } else {
    try {
      await exportIncident(
        id,
        listAlerts("all"),
        resolve(import.meta.dir, "../audit/incidents"),
      );
      console.log("Incident card saved under audit/incidents.");
    } catch (error) {
      console.error(
        error instanceof Error && "code" in error && error.code === "EEXIST"
          ? "Incident export already exists."
          : "Incident export failed. Check the delivery ID and retained alert ledger.",
      );
      process.exitCode = 1;
    }
  }
}
