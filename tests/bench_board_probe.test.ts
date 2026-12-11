import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "bench_board_probe.ts");

function bench(args: readonly string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 60_000,
  });
}

describe("bench:board-probe", () => {
  test("reports every probe it timed and a load factor at or below 0.5", () => {
    const result = bench(["3000"]);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as {
      rows: number;
      keys: number;
      alternate_line_rows: number;
      load_factor: number;
      probes_checked: { hits: number; misses: number; expected_each: number };
      diff_entries: number;
      sidecar_bytes: number;
      probe_hit_ns_p50: number;
    };
    expect(report.rows).toBe(3000);
    expect(report.keys + report.alternate_line_rows).toBe(3000);
    expect(report.alternate_line_rows).toBe(1000);
    expect(report.load_factor).toBeLessThanOrEqual(0.5);
    expect(report.probes_checked.hits).toBe(
      report.probes_checked.expected_each,
    );
    expect(report.probes_checked.misses).toBe(
      report.probes_checked.expected_each,
    );
    expect(report.diff_entries).toBeGreaterThan(0);
    expect(report.sidecar_bytes).toBeGreaterThan(32);
    expect(report.probe_hit_ns_p50).toBeGreaterThan(0);
  });

  test("a non-positive row count is a usage error", () => {
    const result = bench(["0"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage: bun run bench:board-probe");
  });
});
