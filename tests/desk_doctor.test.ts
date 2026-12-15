import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DESK_DOCTOR_HELP,
  deskDoctorExitCode,
  deskHealthIssueRows,
  deskHealthPanelRows,
  parseDeskDoctorArgs,
  printDeskHealthTable,
  renderDeskHealthReport,
  renderDeskHealthToml,
} from "../scripts/desk_doctor.ts";
import { stripNullishForToml } from "../lib/toml_safe.ts";
import {
  DESK_HEALTH_SCHEMA_VERSION,
  type DeskHealth,
  type DeskPanelHealth,
} from "../lib/desk_health.ts";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "desk_doctor.ts");

function mustParse(...argv: readonly string[]) {
  const parsed = parseDeskDoctorArgs(argv);
  if (!parsed.ok) throw new Error(`expected success, got: ${parsed.error}`);
  return parsed.value;
}

function mustFail(...argv: readonly string[]): string {
  const parsed = parseDeskDoctorArgs(argv);
  if (parsed.ok) throw new Error("expected a failure");
  return parsed.error;
}

function panel(overrides: Partial<DeskPanelHealth> = {}): DeskPanelHealth {
  return {
    id: "kpi.pending",
    label: "Open wagers (Pending)",
    endpoint: "/api/kpis",
    httpStatus: 200,
    basis: "capture",
    source: "capture:/cloud/api/Report/Pending@2026-11-04T19:50:00.009Z",
    asOf: "2026-11-04T19:50:00.009Z",
    ageSeconds: 600,
    stale: false,
    partial: false,
    state: "ok",
    issues: [],
    ...overrides,
  };
}

function health(overrides: Partial<DeskHealth> = {}): DeskHealth {
  return {
    schemaVersion: DESK_HEALTH_SCHEMA_VERSION,
    generatedAt: "2026-11-04T20:00:00.000Z",
    baseUrl: "http://127.0.0.1:4020",
    service: {
      reachable: true,
      httpStatus: 200,
      status: "healthy",
      pid: 4_242,
      uptimeSeconds: 1_234,
      runtime: "Bun v1.4.4 (arm64-darwin)",
    },
    panels: [panel()],
    issues: [],
    verdict: "ok",
    nextCommands: [],
    ...overrides,
  };
}

describe("desk:doctor CLI parsing", () => {
  test("defaults are a human report against loopback", () => {
    const invocation = mustParse();
    expect(invocation.baseUrl).toBe("http://127.0.0.1:4020");
    expect(invocation.json).toBe(false);
    expect(invocation.toml).toBe(false);
    expect(invocation.table).toBe(false);
    expect(invocation.check).toBe(false);
    expect(invocation.strict).toBe(false);
    expect(invocation.maxAgeSeconds).toBeNull();
    expect(invocation.timeoutMs).toBe(4_000);
    expect(invocation.help).toBe(false);
  });

  test("--json, --check, --strict, --max-age and --timeout are modifiers", () => {
    const invocation = mustParse(
      "--json",
      "--check",
      "--strict",
      "--max-age",
      "3600",
      "--timeout",
      "1500",
      "--url",
      "http://127.0.0.1:4100/",
    );
    expect(invocation.json).toBe(true);
    expect(invocation.check).toBe(true);
    expect(invocation.strict).toBe(true);
    expect(invocation.maxAgeSeconds).toBe(3_600);
    expect(invocation.timeoutMs).toBe(1_500);
    expect(invocation.baseUrl).toBe("http://127.0.0.1:4100");
  });

  test("--toml selects the TOML document and conflicts with --json", () => {
    expect(mustParse("--toml").toml).toBe(true);
    expect(mustParse("--toml").json).toBe(false);
    expect(mustFail("--json", "--toml")).toContain("mutually exclusive");
  });

  test("--table selects the console.table view and conflicts with --json/--toml", () => {
    expect(mustParse("--table").table).toBe(true);
    expect(mustParse("--table").json).toBe(false);
    expect(mustParse("--table").toml).toBe(false);
    expect(mustFail("--json", "--table")).toContain("mutually exclusive");
    expect(mustFail("--toml", "--table")).toContain("mutually exclusive");
  });

  test("--help is recognised in both spellings", () => {
    expect(mustParse("--help").help).toBe(true);
    expect(mustParse("-h").help).toBe(true);
  });

  test("bad invocations fail with the next command, not a stack trace", () => {
    expect(mustFail("--bogus")).toContain("--bogus");
    expect(mustFail("extra")).toContain("no positional arguments");
    expect(mustFail("--url", "ftp://example.com")).toContain("http or https");
    expect(mustFail("--url", "not a url")).toContain("is not a URL");
    expect(mustFail("--max-age", "0")).toContain(
      "--max-age expects an integer 1..31536000",
    );
    expect(mustFail("--timeout", "10")).toContain(
      "--timeout expects an integer 100..30000",
    );
  });

  test("help documents the exit codes and the basis vocabulary", () => {
    expect(DESK_DOCTOR_HELP).toContain("Exit codes:");
    expect(DESK_DOCTOR_HELP).toContain("capture");
    expect(DESK_DOCTOR_HELP).toContain("fixture");
    expect(DESK_DOCTOR_HELP).toContain(
      `schemaVersion ${DESK_HEALTH_SCHEMA_VERSION}`,
    );
    expect(DESK_DOCTOR_HELP).toContain("bun run dashboard:view");
    expect(DESK_DOCTOR_HELP).toContain("--toml");
    expect(DESK_DOCTOR_HELP).toContain("--table");
  });
});

describe("desk:doctor exit codes", () => {
  test("report mode fails only on FAIL", () => {
    expect(deskDoctorExitCode(health(), { check: false, strict: false })).toBe(
      0,
    );
    expect(
      deskDoctorExitCode(health({ verdict: "warn" }), {
        check: false,
        strict: false,
      }),
    ).toBe(0);
    expect(
      deskDoctorExitCode(health({ verdict: "fail" }), {
        check: false,
        strict: false,
      }),
    ).toBe(1);
  });

  test("--check is strict about errors and --strict about warnings", () => {
    const warn = health({ verdict: "warn" });
    const fail = health({ verdict: "fail" });
    expect(deskDoctorExitCode(warn, { check: true, strict: false })).toBe(0);
    expect(deskDoctorExitCode(warn, { check: true, strict: true })).toBe(1);
    expect(deskDoctorExitCode(fail, { check: true, strict: false })).toBe(1);
  });

  test("an unreachable service is exit 2, distinct from a failed check", () => {
    const unreachable = health({
      verdict: "fail",
      service: {
        reachable: false,
        httpStatus: null,
        status: null,
        pid: null,
        uptimeSeconds: null,
        runtime: null,
      },
    });
    expect(deskDoctorExitCode(unreachable, { check: true, strict: true })).toBe(
      2,
    );
  });
});

describe("desk:doctor human report", () => {
  test("renders the service line, panel table, issues and next commands", () => {
    const doc = health({
      verdict: "warn",
      issues: [
        {
          code: "fixture",
          severity: "warn",
          panel: "kpi.customerBook",
          message:
            "demo fixture, not a measurement: ./enriched_customers_full.json",
          nextCommand: "bun run capture:pending",
        },
      ],
      nextCommands: ["bun run capture:pending"],
    });
    const report = renderDeskHealthReport(doc);
    expect(report).toContain(
      "desk:doctor — data health for http://127.0.0.1:4020",
    );
    expect(report).toContain("pid 4242");
    expect(report).toContain("verdict: WARN");
    expect(report).toContain("PANEL");
    expect(report).toContain("Open wagers (Pending)");
    expect(report).toContain("capture");
    expect(report).toContain("10m");
    expect(report).toContain("fixture");
    expect(report).toContain("issues:");
    expect(report).toContain("warn  kpi.customerBook");
    expect(report).toContain("next commands:");
    expect(report).toContain("bun run capture:pending");
  });

  test("says 'issues: none' for a clean desk", () => {
    expect(renderDeskHealthReport(health())).toContain("issues: none");
    expect(renderDeskHealthReport(health())).toContain("verdict: OK");
  });

  test("an unreachable service renders UNREACHABLE, not a fake table", () => {
    const report = renderDeskHealthReport(
      health({
        panels: [],
        verdict: "fail",
        issues: [
          {
            code: "service-unreachable",
            severity: "error",
            panel: "service",
            message: "no desk service",
            nextCommand: "bun run serve",
          },
        ],
        nextCommands: ["bun run serve"],
        service: {
          reachable: false,
          httpStatus: null,
          status: null,
          pid: null,
          uptimeSeconds: null,
          runtime: null,
        },
      }),
    );
    expect(report).toContain("service: UNREACHABLE");
    expect(report).not.toContain("PANEL");
  });
});

describe("desk:doctor TOML report", () => {
  test("renders a TOML document (header, scalar-first, [[panels]]) that parses back to the null-free doc", () => {
    const doc = health({
      verdict: "warn",
      issues: [
        {
          code: "fixture",
          severity: "warn",
          panel: "kpi.customerBook",
          message: "demo fixture, not a measurement",
          nextCommand: "bun run capture:pending",
        },
      ],
      nextCommands: ["bun run capture:pending"],
      panels: [
        panel({
          httpStatus: null,
          ageSeconds: null,
          stale: null,
          partial: null,
          state: "stale",
        }),
      ],
      service: {
        reachable: false,
        httpStatus: null,
        status: null,
        pid: null,
        uptimeSeconds: null,
        runtime: null,
      },
    });
    const toml = renderDeskHealthToml(doc);
    expect(toml.startsWith("# desk:doctor data health")).toBe(true);
    expect(toml).toContain("[[panels]]");
    expect(toml).toContain("[service]");
    expect(toml).not.toMatch(/ = null/);
    expect(Bun.TOML.parse(toml) as Record<string, unknown>).toEqual(
      stripNullishForToml(doc) as Record<string, unknown>,
    );
  });
});

describe("desk:doctor table report", () => {
  test("panel and issue rows are plain string cells for console.table", () => {
    const doc = health({
      verdict: "warn",
      issues: [
        {
          code: "fixture",
          severity: "warn",
          panel: "kpi.customerBook",
          message: "demo fixture, not a measurement",
          nextCommand: "bun run capture:pending",
        },
      ],
    });
    expect(deskHealthPanelRows(doc)[0]).toEqual({
      panel: "kpi.pending",
      state: "ok",
      basis: "capture",
      age: "10m",
      http: "200",
      source: "capture:/cloud/api/Report/Pending@2026-11-04T19:50:00.009Z",
    });
    expect(deskHealthIssueRows(doc)[0]).toEqual({
      severity: "warn",
      panel: "kpi.customerBook",
      code: "fixture",
      message: "demo fixture, not a measurement",
      next: "bun run capture:pending",
    });

    // Nullable fields become em-dash strings, never object cells (the 1.4.5 Console#table trap).
    const sparse = health({
      panels: [panel({ httpStatus: null, ageSeconds: null, source: null })],
    });
    expect(deskHealthPanelRows(sparse)[0]).toMatchObject({
      http: "—",
      age: "—",
      source: "—",
    });
    for (const row of deskHealthPanelRows(sparse)) {
      expect(Object.values(row).every((cell) => typeof cell === "string")).toBe(
        true,
      );
    }
  });

  test("printDeskHealthTable writes console.table grids, a grouped issues table and next commands", () => {
    const doc = health({
      verdict: "warn",
      issues: [
        {
          code: "fixture",
          severity: "warn",
          panel: "kpi.customerBook",
          message: "demo fixture, not a measurement",
          nextCommand: "bun run capture:pending",
        },
      ],
      nextCommands: ["bun run capture:pending"],
    });
    const code = [
      `const { printDeskHealthTable } = await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});`,
      `printDeskHealthTable(${JSON.stringify(doc)});`,
    ].join("\n");
    const proc = Bun.spawnSync([process.execPath, "-e", code], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(proc.stderr.toString()).toBe("");
    const out = proc.stdout.toString();
    for (const needle of [
      "desk:doctor — data health for http://127.0.0.1:4020",
      "verdict: WARN",
      "kpi.pending",
      "capture",
      "issues (1)",
      "fixture",
      "bun run capture:pending",
      "│",
    ]) {
      expect(out).toContain(needle);
    }
    // Measured 1.4.5: console.group prints its heading line, but console.table bypasses the
    // group indent — the issues grid starts at column 0.
    expect(out).toMatch(/issues \(1\)\n┌/);
  });
});

describe("desk:doctor process contract", () => {
  test("--help exits 0 with usage on stdout", async () => {
    const proc = Bun.spawn({
      cmd: [process.execPath, SCRIPT, "--help"],
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const exit = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    expect(exit).toBe(0);
    expect(stdout).toContain("desk:doctor — data health");
    expect(stdout).toContain("--check");
  }, 15_000);

  test("a bad flag exits 2 and explains the next command on stderr", async () => {
    const proc = Bun.spawn({
      cmd: [process.execPath, SCRIPT, "--bogus"],
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const exit = await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    expect(exit).toBe(2);
    expect(stderr).toContain('unknown flag "--bogus"');
    expect(stderr).toContain("desk:doctor --help");
  }, 15_000);

  test("--json against a closed port exits 2 with a reachable:false document", async () => {
    const proc = Bun.spawn({
      cmd: [process.execPath, SCRIPT, "--json", "--url", "http://127.0.0.1:1"],
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const exit = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    const doc = JSON.parse(stdout) as DeskHealth;
    expect(exit).toBe(2);
    expect(doc.schemaVersion).toBe(DESK_HEALTH_SCHEMA_VERSION);
    expect(doc.service.reachable).toBe(false);
    expect(doc.verdict).toBe("fail");
    expect(doc.issues[0]?.code).toBe("service-unreachable");
  }, 20_000);
});
