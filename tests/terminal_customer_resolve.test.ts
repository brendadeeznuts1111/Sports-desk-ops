import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `resolveTerminalCustomer` reads book corpora relative to `process.cwd()`, so each case runs in
 * a subprocess whose cwd holds a synthetic `enriched_customers_full.json` and whose rankings
 * corpus points at a missing file. Nothing from the real book is read.
 */

const MODULE = join(
  import.meta.dir,
  "..",
  "lib",
  "terminal_customer_resolve.ts",
);
const dir = mkdtempSync(join(tmpdir(), "terminal-customer-resolve-"));

writeFileSync(
  join(dir, "enriched_customers_full.json"),
  JSON.stringify([
    {
      customer_id: "TESTCUST1",
      name: "  Padded Name  ",
      agent_id: "  AGENTX  ",
      master_agent: "   ",
      tier: "  TIER_X  ",
      ip_subnet: "192.0.2.0/24",
      recent_tickets: [
        {
          league: "  NFL  ",
          market: "",
          selection: "  Over 41.5  ",
          risk_usd: 10,
          net_usd: 5,
          placed_at: "  2026-01-01T00:00:00Z  ",
        },
      ],
    },
  ]),
);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function resolveInSandbox(id: string): unknown {
  const script = `
    const { resolveTerminalCustomer } = await import(${JSON.stringify(MODULE)});
    console.log(JSON.stringify(await resolveTerminalCustomer(${JSON.stringify(id)})));
  `;
  const proc = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...Bun.env, F402_BETS_JSONL: join(dir, "missing-bets.jsonl") },
  });
  expect(proc.exitCode).toBe(0);
  const lines = proc.stdout.toString().trim().split("\n");
  return JSON.parse(lines.at(-1) ?? "null");
}

describe("resolveTerminalCustomer on a book row", () => {
  test("trims text fields and falls back when a field is blank", () => {
    const record = resolveInSandbox("  testcust1 ") as Record<string, unknown>;
    expect(record.id).toBe("TESTCUST1");
    expect(record.name).toBe("Padded Name");
    expect(record.agentId).toBe("AGENTX");
    expect(record.masterAgent).toBe("AGENTX");
    expect(record.tier).toBe("TIER_X");
    expect(record.ipAddress).toBe("192.0.2.0");
    expect(record.sampleWagers).toEqual([
      {
        sport: "NFL",
        market: "—",
        line: "Over 41.5",
        clvBps: 0,
        stakeUsd: 10,
        netUsd: 5,
        time: "2026-01-01T00:00:00Z",
      },
    ]);
  });

  test("returns null for a blank or unknown id", () => {
    expect(resolveInSandbox("   ")).toBeNull();
    expect(resolveInSandbox("NOSUCHCUSTOMER")).toBeNull();
  });
});
