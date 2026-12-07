/**
 * @file tests/verify_lint_surface.test.ts
 * @description Unit and mock-runner contract tests for scripts/verify_lint_surface.ts.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_DOMAIN_TARGETS,
  ERROR_CODES,
  EXIT_DATAERR,
  EXIT_OK,
  EXIT_TEMPFAIL,
  EXIT_UNAVAILABLE,
  REQUIRED_ACTIVE_RULES,
  buildSanitizedEnv,
  extractCatalogRuleNames,
  inspectDoctorOutput,
  isRuleActive,
  normalizeRuleName,
  parsePrintConfigJson,
  verifyLintSurface,
  type CmdResult,
} from "../scripts/verify_lint_surface.ts";

const ROOT = resolve(import.meta.dir, "..");

const okResult = (stdout = "", stderr = ""): CmdResult => ({
  code: 0,
  signalCode: null,
  stdout,
  stderr,
});

/** Every rule named by the merged oxlint configs must exist in the printed catalog. */
function configuredRuleNames(): string[] {
  const names = new Set<string>();
  for (const file of [
    "config/oxlintrc.json",
    "config/oxlintrc.type-aware.json",
  ]) {
    const parsed = JSON.parse(readFileSync(resolve(ROOT, file), "utf8")) as {
      rules?: Record<string, unknown>;
      overrides?: Array<{ rules?: Record<string, unknown> }>;
    };
    for (const rule of Object.keys(parsed.rules ?? {})) names.add(rule);
    for (const override of parsed.overrides ?? []) {
      for (const rule of Object.keys(override.rules ?? {})) names.add(rule);
    }
  }
  return [...names];
}

describe("verify_lint_surface pure parsers", () => {
  test("normalizeRuleName maps @typescript-eslint/*, eslint/*, and bun-test/*", () => {
    expect(normalizeRuleName("@typescript-eslint/no-explicit-any")).toBe(
      "typescript/no-explicit-any",
    );
    expect(normalizeRuleName("eslint/eqeqeq")).toBe("eqeqeq");
    expect(normalizeRuleName("bun-test/prefer-snapshot-hint")).toBe(
      "bun:test/prefer-snapshot-hint",
    );
    expect(normalizeRuleName("bun/no-literal-temp-dir")).toBe(
      "bun/no-literal-temp-dir",
    );
  });

  test("extractCatalogRuleNames handles string, name/rule/id+aliases, and oxlint scope/value objects", () => {
    const names = extractCatalogRuleNames([
      "preserve-caught-error",
      { name: "bun/no-literal-temp-dir" },
      { rule: "@typescript-eslint/no-require-imports" },
      { id: "unicorn/no-null", aliases: ["u/no-null"] },
      { scope: "eslint", value: "eqeqeq" },
      { scope: "typescript", value: "no-explicit-any" },
      { scope: "bun-test", value: "prefer-snapshot-hint" },
    ]);
    expect(names.has("preserve-caught-error")).toBe(true);
    expect(names.has("bun/no-literal-temp-dir")).toBe(true);
    expect(names.has("typescript/no-require-imports")).toBe(true);
    expect(names.has("unicorn/no-null")).toBe(true);
    expect(names.has("u/no-null")).toBe(true);
    expect(names.has("eqeqeq")).toBe(true);
    expect(names.has("typescript/no-explicit-any")).toBe(true);
    expect(names.has("bun:test/prefer-snapshot-hint")).toBe(true);
    expect(extractCatalogRuleNames("not json").size).toBe(0);
    expect(extractCatalogRuleNames({ rules: {} }).size).toBe(0);
  });

  test("isRuleActive recognizes Bun deny/warn/error/1/2 and rejects off/allow/0", () => {
    expect(isRuleActive("deny")).toBe(true);
    expect(isRuleActive("error")).toBe(true);
    expect(isRuleActive("warn")).toBe(true);
    expect(isRuleActive(2)).toBe(true);
    expect(isRuleActive(1)).toBe(true);
    expect(isRuleActive(["deny", "smart"])).toBe(true);
    expect(isRuleActive(["warn", { ignore: [0] }])).toBe(true);

    expect(isRuleActive("allow")).toBe(false);
    expect(isRuleActive("off")).toBe(false);
    expect(isRuleActive(0)).toBe(false);
    expect(isRuleActive(["off"])).toBe(false);
    expect(isRuleActive(undefined)).toBe(false);
  });

  test("parsePrintConfigJson strips trailing note lines (oven-sh/bun#47174)", () => {
    const raw = [
      "{",
      '  "rules": {',
      '    "eqeqeq": "deny"',
      "  }",
      "}",
      "note: some rules are controlled by categories",
    ].join("\n");
    const parsed = parsePrintConfigJson(raw);
    expect(parsed).toEqual({ rules: { eqeqeq: "deny" } });
    expect(parsePrintConfigJson("not json at all")).toBeNull();
  });

  test("inspectDoctorOutput flags unsupported rules and legacy ESLint bleed", () => {
    expect(inspectDoctorOutput("All 10 rules native.\n", "")).toEqual([]);
    const findings = inspectDoctorOutput(
      "Warning: 1 unsupported rule in config\nFound legacy .eslintrc.json\n",
      "",
    );
    expect(findings).toHaveLength(2);
    expect(findings[0]).toContain("unsupported rule");
    expect(findings[1]).toContain("legacy ESLint");
  });

  test("buildSanitizedEnv strips unrelated secrets and keeps minimal POSIX keys", () => {
    const env = buildSanitizedEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/someone",
      CLOUDFLARE_API_TOKEN: "secret-should-not-leak",
    });
    expect(Object.keys(env).sort()).toEqual([
      "HOME",
      "LANG",
      "NODE_ENV",
      "PATH",
      "TMPDIR",
    ]);
    expect("CLOUDFLARE_API_TOKEN" in env).toBe(false);
  });

  test("the merged repo config still carries every required active rule and domain target", async () => {
    for (const target of DEFAULT_DOMAIN_TARGETS) {
      expect(existsSync(resolve(ROOT, target)), target).toBe(true);
    }
    // Lint policy moved out of bunfig.toml `[lint.rules]` into config/oxlintrc.json,
    // which bunfig `[lint].config` points native lint at.
    const bunfig = await Bun.file(resolve(ROOT, "bunfig.toml")).text();
    expect(bunfig).toContain("[lint]");
    expect(bunfig).toContain('config = "./config/oxlintrc.json"');
    expect(bunfig).not.toContain("[lint.rules]");

    const oxlint = JSON.parse(
      readFileSync(resolve(ROOT, "config/oxlintrc.json"), "utf8"),
    ) as { rules?: Record<string, unknown> };
    for (const rule of REQUIRED_ACTIVE_RULES) {
      expect(isRuleActive(oxlint.rules?.[rule]), rule).toBe(true);
    }
  });

  test("package.json exposes the canary preflight entrypoint the CI job runs", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(ROOT, "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["verify:lint-surface"]).toBe(
      "bun run scripts/verify_lint_surface.ts",
    );
    expect(pkg.scripts?.["lint:verify-surface"]).toContain(
      "scripts/verify_lint_surface.ts",
    );
  });
});

describe("verifyLintSurface orchestration", () => {
  test("fails closed with ERR_OPS_BINARY_MISSING (69) when no native lint binary exists", async () => {
    const report = await verifyLintSurface({ bin: null });
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(report.failures[0]?.code).toBe("ERR_OPS_BINARY_MISSING");
  });

  test("passes all 4 stages on real repo config with mock canary runner", async () => {
    // The mock catalog is the union of what the merged configs declare plus the
    // required policy rules, so a config edit does not silently go unverified.
    const allRepoRules = [
      ...new Set([...configuredRuleNames(), ...REQUIRED_ACTIVE_RULES]),
    ];
    const activeMap = Object.fromEntries(
      REQUIRED_ACTIVE_RULES.map((rule) => [
        rule,
        rule === "preserve-caught-error" ? "warn" : "deny",
      ]),
    );
    const seenArgs: string[][] = [];
    const report = await verifyLintSurface({
      bin: "/mock/bun-canary",
      runCmd: async (_bin, args) => {
        seenArgs.push([...args]);
        if (args.includes("--rules")) {
          return okResult(
            JSON.stringify(allRepoRules.map((name) => ({ name }))),
          );
        }
        if (args.includes("--explain")) {
          return okResult(`Rule documentation for ${args.at(-1)}`);
        }
        if (args.includes("--print-config")) {
          return okResult(
            `${JSON.stringify({ rules: activeMap })}\nnote: trailing note line`,
          );
        }
        if (args.includes("--doctor")) {
          return okResult("bun lint doctor: ok");
        }
        return okResult();
      },
    });

    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(EXIT_OK);
    expect(report.failures).toEqual([]);
    expect(report.configChecks).toHaveLength(DEFAULT_DOMAIN_TARGETS.length);
    // Every single command must pass `--no-script` immediately after `lint`.
    for (const args of seenArgs) {
      expect(args[0]).toBe("lint");
      expect(args[1]).toBe("--no-script");
    }
  });

  test("fails closed on missing domain target, inactive rule, unknown override rule, timeout, and doctor findings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-lint-surface-"));
    try {
      writeFileSync(
        join(dir, "bunfig.toml"),
        [
          "[lint.rules]",
          '"eqeqeq" = "error"',
          '"no-restricted-imports" = "error"',
          "[[lint.overrides]]",
          'files = ["a.ts"]',
          "[lint.overrides.rules]",
          '"no-restricted-imports" = "error"',
          '"made-up/unknown-rule" = "error"',
        ].join("\n"),
      );
      writeFileSync(join(dir, "present.ts"), "export const x = 1;\n");

      const report = await verifyLintSurface({
        cwd: dir,
        bin: "/mock/bun-canary",
        targets: ["present.ts", "missing.ts"],
        requiredRules: ["eqeqeq"],
        runCmd: async (_bin, args) => {
          if (args.includes("--rules")) {
            return okResult(
              JSON.stringify(["eqeqeq", "no-restricted-imports"]),
            );
          }
          if (args.includes("--explain")) {
            return { code: 1, signalCode: "SIGTERM", stdout: "", stderr: "" };
          }
          if (args.includes("--print-config")) {
            // eqeqeq disabled ("off") -> drift
            return okResult(JSON.stringify({ rules: { eqeqeq: "off" } }));
          }
          if (args.includes("--doctor")) {
            return okResult("Warning: unsupported rule found");
          }
          return okResult();
        },
      });

      expect(report.ok).toBe(false);
      expect(report.exitCode).toBe(EXIT_DATAERR);
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings[0]).toContain("WARN_LINT_OVERRIDE_SHADOW");
      const codes = new Set(report.failures.map((f) => f.code));
      expect(codes.has("ERR_LINT_UNKNOWN_RULE")).toBe(true);
      expect(codes.has("ERR_SPAWN_TIMEOUT_KILLED")).toBe(true);
      expect(codes.has("ERR_LINT_CONFIG_DRIFT")).toBe(true);
      expect(codes.has("ERR_LINT_DOCTOR_UNSUPPORTED")).toBe(true);
      expect(ERROR_CODES.ERR_SPAWN_TIMEOUT_KILLED).toBe(EXIT_TEMPFAIL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("verify_lint_surface CLI preflight", () => {
  function makeFakeCanary(catalog: string): {
    readonly dir: string;
    readonly bin: string;
  } {
    const dir = mkdtempSync(join(tmpdir(), "fake-bun-canary-"));
    const bin = join(dir, "bun");
    const script = `#!/bin/sh
DIR="@D@(dirname "@D@0")"
case "@D@*" in
  *"lint --help"*) echo "Usage: bun lint";;
  *"--rules -f json"*) cat "@D@DIR/catalog.json";;
  *"--explain"*) echo "rule docs";;
  *"--print-config"*) cat "@D@DIR/print-config.json";;
  *"--doctor"*) echo "bun lint doctor: clean";;
  *) echo "ok";;
esac
exit 0
`.replaceAll("@D@", "$");
    writeFileSync(bin, script);
    chmodSync(bin, 0o755);
    writeFileSync(join(dir, "catalog.json"), catalog);
    writeFileSync(
      join(dir, "print-config.json"),
      JSON.stringify({
        rules: Object.fromEntries(
          REQUIRED_ACTIVE_RULES.map((rule) => [rule, "deny"]),
        ),
      }),
    );
    return { dir, bin };
  }

  function runFakePreflight(
    catalog: string,
    args: readonly string[] = [],
  ): {
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
  } {
    const fake = makeFakeCanary(catalog);
    try {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "scripts/verify_lint_surface.ts",
          ...args,
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            BUN_LINT_BIN: fake.bin,
            NO_COLOR: "1",
            FORCE_COLOR: "0",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      return {
        code: result.exitCode,
        stdout: result.stdout.toString("utf8"),
        stderr: result.stderr.toString("utf8"),
      };
    } finally {
      rmSync(fake.dir, { recursive: true, force: true });
    }
  }

  test("four-stage preflight passes against a deterministic fake canary", () => {
    const catalog = JSON.stringify(
      configuredRuleNames().map((name) => ({ name })),
    );
    const result = runFakePreflight(catalog);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("lint:verify-surface: PASS");
  });

  test("preflight returns EXIT_DATAERR (65) when a merged-config rule is missing from the catalog", () => {
    const names = configuredRuleNames();
    const missing = names[0]!;
    const catalog = JSON.stringify(
      names.filter((name) => name !== missing).map((name) => ({ name })),
    );
    const result = runFakePreflight(catalog);
    expect(result.code).toBe(65);
    expect(result.stderr).toContain("ERR_LINT_UNKNOWN_RULE");
    expect(result.stderr).toContain(missing);
  });

  test("preflight returns EXIT_SOFTWARE (70) for malformed catalog output", () => {
    const result = runFakePreflight("not json");
    expect(result.code).toBe(70);
    expect(result.stderr).toContain("ERR_LINT_CATALOG_FAILED");
  });

  test("CLI fails closed with EXIT_UNAVAILABLE (69) when no native bun lint binary is present", () => {
    const res = Bun.spawnSync(
      [process.execPath, "--no-env-file", "scripts/verify_lint_surface.ts"],
      {
        cwd: ROOT,
        env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent-home-no-canary" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(res.stderr.toString("utf8")).toContain("ERR_OPS_BINARY_MISSING");
  });
});
