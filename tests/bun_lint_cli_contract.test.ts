/**
 * Contract for the repo's `bun lint` plumbing.
 *
 * Stable Bun 1.4.5 has no native `bun lint`: the command dispatches to the project's `lint` script
 * and forwards every flag verbatim. Native lint exists in canary builds, which is why CI runs
 * `lint:native` in a separate job pinned to one verified canary build and `scripts/lint_native.ts` resolves a
 * canary binary locally. These tests pin that split down:
 *
 * - always: the pin's dispatch behavior, the resolver's precedence, and the repo wiring
 *   (package scripts, bunfig `[lint]`, oxlint configs, CI canary job);
 * - when a native-lint binary is available: the documented flag surface and semantics, so the
 *   canary job's behavior cannot silently drift from the docs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { countLines } from "../lib/text_count.ts";
import {
  bunLintDoctorJson,
  candidateBunLintBins,
  ensureNshDeskTypes,
  formatBunLintDoctor,
  hasNativeBunLint,
  missingNshDeskTypes,
  NSH_DESK_GENERATED_TYPES,
  probeBunLintBin,
  resolveNativeBunLintBin,
} from "../scripts/lint_native.ts";

const ROOT = join(import.meta.dir, "..");
const nativeBin = resolveNativeBunLintBin();
const tempDirs: string[] = [];
const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const run = (bin: string, args: readonly string[], cwd: string) =>
  Bun.spawnSync([bin, ...args], {
    cwd,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
const runWithEnv = (
  bin: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
) =>
  Bun.spawnSync([bin, ...args], {
    cwd,
    env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
const output = (result: ReturnType<typeof run>) =>
  `${result.stdout.toString()}${result.stderr.toString()}`;
const nativeTest = (name: string, fn: () => void | Promise<void>) => {
  if (nativeBin === null) test.skip(name, fn);
  else test(name, fn);
};

function writeCanaryStub(
  root: string,
  options: { readonly stderrHelp?: boolean; readonly payload?: string } = {},
): string {
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, "bun");
  const help = options.stderrHelp
    ? 'echo "Usage: bun lint" >&2'
    : 'echo "Usage: bun lint"';
  const payload = options.payload ?? '["rule.a","rule.b"]';
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "lint" ] && [ "$2" = "--help" ]; then ${help}; exit 0; fi
if [ "$1" = "lint" ]; then printf '%s' '${payload}'; exit 0; fi
exit 0
`,
    { mode: 0o755 },
  );
  chmodSync(bin, 0o755);
  return bin;
}

const probeDir = makeTemp("bun-lint-probe-");
const pinHasNativeLint = hasNativeBunLint(process.execPath, probeDir);

describe("pin channel: bun lint is a project-script alias", () => {
  test.skipIf(pinHasNativeLint)("stable Bun has no native lint command", () => {
    const dir = makeTemp("bun-lint-no-script-");
    const result = run(process.execPath, ["lint", "--help"], dir);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain('Script not found "lint"');
  });

  test.skipIf(pinHasNativeLint)(
    "documented flags are forwarded verbatim to the project lint script",
    () => {
      const dir = makeTemp("bun-lint-dispatch-");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "dispatch",
          scripts: { lint: "bun ./capture.ts" },
        }),
      );
      writeFileSync(
        join(dir, "capture.ts"),
        "console.log(JSON.stringify({ argv: Bun.argv.slice(2) }));\n",
      );
      const flags = [
        "--rules",
        "--no-script",
        "--changed=HEAD",
        "--max-warnings",
        "3",
      ];
      const result = run(process.execPath, ["lint", ...flags], dir);
      expect(result.exitCode).toBe(0);
      const forwarded = (
        JSON.parse(result.stdout.toString()) as { argv: string[] }
      ).argv;
      expect(forwarded).toEqual(flags);
      // The pin must not interpret them natively.
      expect(output(result)).not.toContain("Usage: bun lint");
    },
  );
});

describe("native-lint resolver", () => {
  test("explicit BUN_LINT_BIN wins, then the current binary", () => {
    const candidates = candidateBunLintBins({
      BUN_LINT_BIN: "/custom/bun-lint",
      PATH: "/nonexistent",
      HOME: "/nonexistent",
    });
    expect(candidates[0]).toBe("/custom/bun-lint");
    expect(candidates).toContain(process.execPath);
  });

  test("the pinned stable 1.4.5 binary is not native-lint capable", () => {
    // The pin under test in CI is stable 1.4.5; canary runtimes are gated by nativeBin.
    expect(hasNativeBunLint(process.execPath, probeDir)).toBe(false);
  });

  test("resolved binary (when present) is executable and reports a version", () => {
    if (nativeBin === null) return;
    const version = run(nativeBin, ["--version"], probeDir)
      .stdout.toString()
      .trim();
    expect(version.length).toBeGreaterThan(0);
  });

  test("includes isolated BUN_INSTALL and ~/.bun-canary paths", () => {
    const candidates = candidateBunLintBins({
      HOME: "/home/example",
      BUN_INSTALL: "/opt/bun",
      PATH: "/nonexistent",
    });
    expect(candidates).toContain("/opt/bun/bin/bun");
    expect(candidates).toContain("/home/example/.bun-canary/bin/bun");
  });

  test.skipIf(process.platform === "win32")(
    "auto-detects an isolated ~/.bun-canary/bun without BUN_LINT_BIN",
    () => {
      const home = makeTemp("bun-lint-isolated-home-");
      const binDir = join(home, ".bun-canary", "bin");
      mkdirSync(binDir, { recursive: true });
      const bin = join(binDir, "bun");
      writeFileSync(
        bin,
        '#!/bin/sh\nif [ "$1" = "lint" ] && [ "$2" = "--help" ]; then echo "Usage: bun lint"; exit 0; fi\nexit 0\n',
        { mode: 0o755 },
      );
      chmodSync(bin, 0o755);
      expect(
        resolveNativeBunLintBin({
          HOME: home,
          PATH: "/nonexistent",
          BUN_LINT_BIN: undefined,
          BUN_INSTALL: undefined,
        }),
      ).toBe(bin);
    },
  );

  test.skipIf(process.platform === "win32")(
    "auto-detects BUN_INSTALL/bin/bun without BUN_LINT_BIN",
    () => {
      const install = makeTemp("bun-lint-isolated-install-");
      const binDir = join(install, "bin");
      mkdirSync(binDir, { recursive: true });
      const bin = join(binDir, "bun");
      writeFileSync(
        bin,
        '#!/bin/sh\nif [ "$1" = "lint" ] && [ "$2" = "--help" ]; then echo "Usage: bun lint"; exit 0; fi\nexit 0\n',
        { mode: 0o755 },
      );
      chmodSync(bin, 0o755);
      expect(
        resolveNativeBunLintBin({
          HOME: "/nonexistent",
          PATH: "/nonexistent",
          BUN_LINT_BIN: undefined,
          BUN_INSTALL: install,
        }),
      ).toBe(bin);
    },
  );

  test.skipIf(process.platform === "win32")(
    "BUN_LINT_BIN wins over BUN_INSTALL and ~/.bun-canary",
    () => {
      const explicit = writeCanaryStub(makeTemp("bun-lint-explicit-"));
      const installRoot = makeTemp("bun-lint-install-");
      writeCanaryStub(installRoot);
      const home = makeTemp("bun-lint-home-");
      writeCanaryStub(join(home, ".bun-canary"));
      expect(
        resolveNativeBunLintBin({
          BUN_LINT_BIN: explicit,
          BUN_INSTALL: installRoot,
          HOME: home,
          PATH: "/nonexistent",
        }),
      ).toBe(explicit);
    },
  );

  test.skipIf(process.platform === "win32")(
    "BUN_INSTALL wins over ~/.bun-canary when no explicit bin is set",
    () => {
      const installRoot = makeTemp("bun-lint-install-");
      const install = writeCanaryStub(installRoot);
      const home = makeTemp("bun-lint-home-");
      writeCanaryStub(join(home, ".bun-canary"));
      expect(
        resolveNativeBunLintBin({
          BUN_LINT_BIN: undefined,
          BUN_INSTALL: installRoot,
          HOME: home,
          PATH: "/nonexistent",
        }),
      ).toBe(install);
    },
  );

  test.skipIf(process.platform === "win32")(
    "accepts native help printed on stderr",
    () => {
      const bin = writeCanaryStub(makeTemp("bun-lint-stderr-"), {
        stderrHelp: true,
      });
      expect(hasNativeBunLint(bin, probeDir)).toBe(true);
    },
  );

  test.skipIf(process.platform === "win32")(
    "wrapper forwards --rules -f json through an isolated canary",
    () => {
      const home = makeTemp("bun-lint-forward-home-");
      writeCanaryStub(join(home, ".bun-canary"), {
        payload: '["rule.a","rule.b","rule.c"]',
      });
      const env: Record<string, string | undefined> = {
        ...Bun.env,
        HOME: home,
        PATH: "/nonexistent",
      };
      delete env.BUN_LINT_BIN;
      delete env.BUN_INSTALL;
      const result = runWithEnv(
        process.execPath,
        ["scripts/lint_native.ts", "--rules", "-f", "json"],
        ROOT,
        env,
      );
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual([
        "rule.a",
        "rule.b",
        "rule.c",
      ]);
    },
  );
});

describe("native-lint diagnostics", () => {
  test("classifies missing, stable, and native candidates", () => {
    expect(
      probeBunLintBin(join(makeTemp("bun-lint-missing-"), "missing-bun")),
    ).toBe("missing");
    expect(probeBunLintBin(process.execPath)).toBe("not-native");
  });

  test.skipIf(process.platform === "win32")(
    "doctor and JSON report an isolated canary as available",
    () => {
      const home = makeTemp("bun-lint-doctor-home-");
      const bin = writeCanaryStub(join(home, ".bun-canary"));
      const env: Record<string, string | undefined> = {
        HOME: home,
        PATH: "/nonexistent",
        BUN_LINT_BIN: undefined,
        BUN_INSTALL: undefined,
      };
      const report = formatBunLintDoctor(env);
      expect(report).toContain("native lint: available");
      expect(report).toContain(`[native] ${bin}`);
      const json = bunLintDoctorJson(env);
      expect(json.native).toBe(true);
      expect(json.resolved).toBe(bin);
      expect(json.candidates.some((candidate) => candidate.bin === bin)).toBe(
        true,
      );
    },
  );

  test.skipIf(process.platform === "win32")(
    "CLI --doctor and --print-resolved use the isolated canary",
    () => {
      const home = makeTemp("bun-lint-doctor-cli-");
      const bin = writeCanaryStub(join(home, ".bun-canary"));
      const env: Record<string, string | undefined> = {
        ...Bun.env,
        HOME: home,
        PATH: "/nonexistent",
      };
      delete env.BUN_LINT_BIN;
      delete env.BUN_INSTALL;
      const doctor = runWithEnv(
        process.execPath,
        ["scripts/lint_native.ts", "--doctor"],
        ROOT,
        env,
      );
      expect(doctor.exitCode).toBe(0);
      expect(doctor.stdout.toString()).toContain("native lint: available");
      const resolved = runWithEnv(
        process.execPath,
        ["scripts/lint_native.ts", "--print-resolved"],
        ROOT,
        env,
      );
      expect(resolved.exitCode).toBe(0);
      expect(resolved.stdout.toString().trim()).toBe(bin);
    },
  );
});

describe("type-aware lint: generated nsh-desk declarations", () => {
  const nshTsconfig = JSON.parse(
    readFileSync(join(ROOT, "packages/nsh-desk/.nsh/tsconfig.json"), "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n"),
  ) as { files?: string[] };

  test("the guard covers every file the generated tsconfig requires", () => {
    const required = (nshTsconfig.files ?? []).map((f) =>
      join("packages/nsh-desk/.nsh", f),
    );
    expect(required.length).toBeGreaterThan(0);
    for (const rel of required) expect(NSH_DESK_GENERATED_TYPES).toContain(rel);
  });

  test("a checkout without .nsh/types reports every declaration missing", () => {
    const dir = makeTemp("nsh-desk-types-");
    mkdirSync(join(dir, "packages/nsh-desk"), { recursive: true });
    writeFileSync(join(dir, "packages/nsh-desk/tsconfig.json"), "{}");
    expect(missingNshDeskTypes(dir)).toEqual([...NSH_DESK_GENERATED_TYPES]);
    for (const rel of NSH_DESK_GENERATED_TYPES) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), "");
    }
    expect(missingNshDeskTypes(dir)).toEqual([]);
  });

  test("no nsh-desk package means nothing to generate", async () => {
    const dir = makeTemp("nsh-desk-absent-");
    expect(missingNshDeskTypes(dir)).toEqual([]);
    expect(await ensureNshDeskTypes(dir)).toBeNull();
  });

  test("missing declarations without an nsh binary fail closed with the fix", async () => {
    const dir = makeTemp("nsh-desk-nobin-");
    mkdirSync(join(dir, "packages/nsh-desk"), { recursive: true });
    writeFileSync(join(dir, "packages/nsh-desk/tsconfig.json"), "{}");
    const saved = {
      PATH: Bun.env.PATH,
      NSH_BIN: Bun.env.NSH_BIN,
      HOME: Bun.env.HOME,
    };
    Bun.env.PATH = "";
    delete Bun.env.NSH_BIN;
    Bun.env.HOME = dir;
    try {
      const problem = await ensureNshDeskTypes(dir);
      expect(problem).toContain("install-nsh.sh");
    } finally {
      Bun.env.PATH = saved.PATH;
      Bun.env.HOME = saved.HOME;
      if (saved.NSH_BIN !== undefined) Bun.env.NSH_BIN = saved.NSH_BIN;
    }
  });
});

describe("repo lint wiring", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };

  test("native lint scripts use the documented flags", () => {
    expect(pkg.scripts["lint:native"]).toContain("bun lint --no-script");
    expect(pkg.scripts["lint:native"]).toContain("--deny-warnings");
    expect(pkg.scripts["lint:native:type-aware"]).toContain("--type-aware");
    expect(pkg.scripts["lint:native:type-aware"]).toContain(
      "-c config/oxlintrc.type-aware.json",
    );
    expect(pkg.scripts["lint:check"]).toContain("lint_native.ts");
  });

  test("bunfig [lint] delegates to config/oxlintrc.json and type-aware config is present", () => {
    const bunfig = readFileSync(join(ROOT, "bunfig.toml"), "utf8");
    expect(bunfig).toContain("[lint]");
    expect(bunfig).toContain('config = "./config/oxlintrc.json"');
    expect(bunfig).toContain("ignorePatterns");
    expect(bunfig).not.toContain("[lint.rules]");
    expect(existsSync(join(ROOT, "config/oxlintrc.json"))).toBe(true);
    expect(existsSync(join(ROOT, "config/oxlintrc.type-aware.json"))).toBe(
      true,
    );
    const oxlint = JSON.parse(
      readFileSync(join(ROOT, "config/oxlintrc.json"), "utf8"),
    ) as { rules?: Record<string, unknown> };
    for (const rule of [
      "unicorn/require-module-attributes",
      "bun:test/prefer-snapshot-hint",
      "bun:test/no-large-snapshots",
      "bun:test/no-interpolation-in-snapshots",
      "bun/no-literal-temp-dir",
    ]) {
      expect(oxlint.rules?.[rule]).toBe("error");
    }
  });

  test("CI isolates native lint in a job pinned to one verified canary build", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const job =
      /lint-native:[\s\S]{0,4000}?(?=\n  [a-z-]+:\n)/.exec(ci)?.[0] ?? "";
    expect(job).not.toContain("bun-version: canary");
    expect(job).toContain("bun-version-file: .bun-version");
    expect(job).toMatch(
      /BUN_CANARY_NPM_VERSION: \d+\.\d+\.\d+-canary\.\d{8}\.\d+/,
    );
    expect(job).toMatch(/BUN_CANARY_INTEGRITY: sha512-[A-Za-z0-9+/=]+/);
    expect(job).toMatch(
      /BUN_CANARY_REVISION: \d+\.\d+\.\d+-canary\.\d+\+[0-9a-f]+/,
    );
    expect(job).toContain('openssl dgst -sha512 -binary "$tgz"');
    expect(job).toContain("run: bun run verify:lint-surface");
    expect(job).toContain("run: bun run lint:native");
    expect(job).toContain("run: bun run lint:native:type-aware");
  });

  test("type-aware lint enforces the native suppressions file", () => {
    for (const script of ["lint:native:type-aware", "lint:canary:type-aware"]) {
      expect(pkg.scripts[script]).toContain(
        "--suppressions-location config/lint-suppressions.json",
      );
    }
    expect(pkg.scripts["lint:suppressions:prune"]).toContain(
      "--prune-suppressions",
    );
    const suppressions = JSON.parse(
      readFileSync(join(ROOT, "config/lint-suppressions.json"), "utf8"),
    ) as Record<string, Record<string, { count: number }>>;
    const rules = new Set(
      Object.values(suppressions).flatMap((byRule) => Object.keys(byRule)),
    );
    expect([...rules].sort()).toEqual([
      "bun/no-cast-to-brand",
      "typescript/no-floating-promises",
    ]);
  });
});

describe("native lint (canary only)", () => {
  const docsFlags = [
    "--rule",
    "--type-aware",
    "--rules",
    "--explain",
    "--init",
    "--fix",
    "--fix-suggestions",
    "--fix-dry-run",
    "--staged",
    "--changed",
    "--ignore-pattern",
    "--no-ignore",
    "--format",
    "--output-file",
    "--quiet",
    "--max-warnings",
    "--all",
    "--doctor",
    "--print-config",
    "--no-script",
  ];

  nativeTest("help exposes every documented flag", () => {
    const help = run(
      nativeBin!,
      ["lint", "--help", "--all"],
      probeDir,
    ).stdout.toString();
    for (const flag of docsFlags) expect(help).toContain(flag);
    expect(
      run(nativeBin!, ["lint", "--help"], probeDir).stdout.toString(),
    ).toContain("Usage: bun lint");
  });

  nativeTest("--rules -f json is machine-readable", () => {
    const dir = makeTemp("bun-lint-rules-");
    const result = run(nativeBin!, ["lint", "--rules", "-f", "json"], dir);
    expect(result.exitCode).toBe(0);
    const rules = JSON.parse(result.stdout.toString()) as Array<
      Record<string, unknown>
    >;
    expect(Array.isArray(rules)).toBe(true);
    expect(rules.length).toBeGreaterThan(500);
    expect(rules[0]).toHaveProperty("fix");
    expect(rules[0]).toHaveProperty("type_aware");
  });

  nativeTest("--explain prints rule documentation", () => {
    const dir = makeTemp("bun-lint-explain-");
    const text = run(
      nativeBin!,
      ["lint", "--explain", "eqeqeq"],
      dir,
    ).stdout.toString();
    expect(text).toContain("Require === and !==");
  });

  nativeTest("--init writes a [lint] section", () => {
    const dir = makeTemp("bun-lint-init-");
    expect(run(nativeBin!, ["lint", "--init"], dir).exitCode).toBe(0);
    expect(readFileSync(join(dir, "bunfig.toml"), "utf8")).toContain("[lint]");
  });

  nativeTest("fixing: --fix, --fix-dry-run, --fix-suggestions", () => {
    const dir = makeTemp("bun-lint-fix-");
    writeFileSync(
      join(dir, "var.ts"),
      "export function f(): number {\n  var x = 1;\n  return x;\n}\n",
    );
    writeFileSync(
      join(dir, "dry.ts"),
      "export function g(): number {\n  var y = 2;\n  return y;\n}\n",
    );
    writeFileSync(
      join(dir, "suggest.ts"),
      "export function h(x: number): boolean {\n  return x == 1;\n}\n",
    );

    expect(
      run(
        nativeBin!,
        ["lint", "--rule", "no-var: error", "--fix", "var.ts"],
        dir,
      ).exitCode,
    ).toBe(0);
    expect(readFileSync(join(dir, "var.ts"), "utf8")).toContain("const x");

    const dry = run(
      nativeBin!,
      [
        "lint",
        "--rule",
        "no-var: error",
        "--fix-dry-run",
        "-f",
        "json",
        "dry.ts",
      ],
      dir,
    );
    expect(dry.exitCode).toBe(0);
    const record = (
      JSON.parse(dry.stdout.toString().split("\n")[0]!) as Array<{
        output?: string;
      }>
    )[0]!;
    expect(record.output).toContain("const y");
    expect(readFileSync(join(dir, "dry.ts"), "utf8")).toContain("var y");

    expect(
      run(
        nativeBin!,
        ["lint", "--rule", "eqeqeq: error", "--fix-suggestions", "suggest.ts"],
        dir,
      ).exitCode,
    ).toBe(0);
    expect(readFileSync(join(dir, "suggest.ts"), "utf8")).toContain("x === 1");

    const conflict = run(
      nativeBin!,
      ["lint", "--fix-suggestions", "--fix-dry-run", "suggest.ts"],
      dir,
    );
    expect(conflict.exitCode).toBe(2);
    expect(output(conflict)).toContain("cannot be used together");
  });

  nativeTest("warnings: --quiet, --max-warnings, --deny-warnings", () => {
    const dir = makeTemp("bun-lint-warn-");
    writeFileSync(join(dir, "warn.ts"), "console.log(1);\n");
    const base = ["lint", "--rule", "no-console: warn", "warn.ts"];
    expect(run(nativeBin!, base, dir).exitCode).toBe(0);
    const quiet = run(nativeBin!, [...base, "--quiet"], dir);
    expect(quiet.exitCode).toBe(0);
    expect(quiet.stdout.toString()).toBe("");
    expect(
      run(nativeBin!, [...base, "--max-warnings", "0"], dir).exitCode,
    ).toBe(1);
    expect(
      run(nativeBin!, [...base, "--max-warnings", "5"], dir).exitCode,
    ).toBe(0);
    expect(run(nativeBin!, [...base, "--deny-warnings"], dir).exitCode).toBe(1);
  });

  nativeTest("formats, output files, and --all grouping", () => {
    const dir = makeTemp("bun-lint-output-");
    writeFileSync(join(dir, "warn.ts"), "console.log(1);\n");
    writeFileSync(
      join(dir, "many.ts"),
      Array.from({ length: 60 }, (_, i) => `console.log(${i});`).join("\n") +
        "\n",
    );
    const formats = [
      "pretty",
      "stylish",
      "json",
      "unix",
      "github",
      "junit",
      "checkstyle",
      "gitlab",
      "sarif",
      "agent",
    ];
    for (const format of formats) {
      const result = run(
        nativeBin!,
        ["lint", "--rule", "no-console: warn", "-f", format, "warn.ts"],
        dir,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().length).toBeGreaterThan(0);
    }
    const reportPath = join(dir, "report.json");
    expect(
      run(
        nativeBin!,
        [
          "lint",
          "--rule",
          "no-console: warn",
          "-f",
          "json",
          "-o",
          reportPath,
          "warn.ts",
        ],
        dir,
      ).exitCode,
    ).toBe(0);
    expect(Array.isArray(JSON.parse(readFileSync(reportPath, "utf8")))).toBe(
      true,
    );

    const grouped = countLines(
      run(
        nativeBin!,
        ["lint", "--rule", "no-console: warn", "many.ts"],
        dir,
      ).stdout.toString(),
    );
    const ungrouped = countLines(
      run(
        nativeBin!,
        ["lint", "--rule", "no-console: warn", "--all", "many.ts"],
        dir,
      ).stdout.toString(),
    );
    expect(ungrouped).toBeGreaterThan(grouped * 5);
  });

  nativeTest("files: --staged and --changed", () => {
    if (Bun.which("git") === null) return;
    const dir = makeTemp("bun-lint-git-");
    const git = (script: string) =>
      Bun.spawnSync(["bash", "-c", script], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
    git("git init -q && git config user.email t@t && git config user.name t");
    writeFileSync(join(dir, "staged.ts"), "console.log(1);\n");
    writeFileSync(join(dir, "modified.ts"), "console.log(0);\n");
    git("git add staged.ts modified.ts && git commit -qm base --no-verify");
    writeFileSync(join(dir, "staged.ts"), "console.log(2);\n");
    git("git add staged.ts");
    writeFileSync(join(dir, "modified.ts"), "console.log(3);\n");
    const staged = run(
      nativeBin!,
      ["lint", "--rule", "no-console: warn", "--staged", "-f", "unix"],
      dir,
    ).stdout.toString();
    expect(staged).toContain("staged.ts");
    expect(staged).not.toContain("modified.ts");
    const changed = run(
      nativeBin!,
      ["lint", "--rule", "no-console: warn", "--changed=HEAD", "-f", "unix"],
      dir,
    ).stdout.toString();
    expect(changed).toContain("staged.ts");
    expect(changed).toContain("modified.ts");
  });

  nativeTest(
    "ignore: bunfig ignorePatterns, --no-ignore, repeated --ignore-pattern",
    () => {
      const dir = makeTemp("bun-lint-ignore-");
      mkdirSync(join(dir, "ignored"), { recursive: true });
      writeFileSync(join(dir, "ignored/x.ts"), "console.log(1);\n");
      writeFileSync(
        join(dir, "bunfig.toml"),
        '[lint]\nignorePatterns = ["ignored/**"]\n',
      );
      const skipped = run(
        nativeBin!,
        ["lint", "--rule", "no-console: warn", "-f", "unix", "ignored/x.ts"],
        dir,
      ).stdout.toString();
      const forced = run(
        nativeBin!,
        [
          "lint",
          "--rule",
          "no-console: warn",
          "--no-ignore",
          "-f",
          "unix",
          "ignored/x.ts",
        ],
        dir,
      ).stdout.toString();
      expect(skipped).toMatch(/ignored because of a matching ignore pattern/i);
      expect(forced).toContain("no-console");
      rmSync(join(dir, "bunfig.toml"));
      writeFileSync(join(dir, "warn.ts"), "console.log(1);\n");
      const ignored = run(
        nativeBin!,
        [
          "lint",
          "--rule",
          "no-console: warn",
          "--ignore-pattern",
          "warn.ts",
          "warn.ts",
        ],
        dir,
      );
      expect(ignored.exitCode).toBe(0);
      expect(output(ignored)).toContain(
        "ignored because of a matching ignore pattern",
      );
    },
  );

  nativeTest(
    "tools: --doctor, --print-config, --no-script, --type-aware, -c",
    () => {
      const dir = makeTemp("bun-lint-tools-");
      writeFileSync(join(dir, "warn.ts"), "console.log(1);\n");
      const doctor = run(nativeBin!, ["lint", "--doctor"], dir);
      expect(doctor.exitCode).toBe(0);
      expect(output(doctor).toLowerCase()).toContain("rules");
      const printed = run(
        nativeBin!,
        ["lint", "--print-config", "warn.ts"],
        dir,
      );
      const config = JSON.parse(printed.stdout.toString()) as Record<
        string,
        unknown
      >;
      expect(config).toHaveProperty("rules");

      writeFileSync(join(dir, "x.ts"), "console.log(1);\n");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "tools",
          scripts: {
            lint: `bun -e "require('node:fs').writeFileSync('${join(dir, "ran")}','1')"`,
          },
        }),
      );
      expect(
        run(
          nativeBin!,
          ["lint", "--no-script", "--rule", "no-console: warn", "x.ts"],
          dir,
        ).exitCode,
      ).toBe(0);
      expect(existsSync(join(dir, "ran"))).toBe(false);
      expect(
        run(nativeBin!, ["lint", "--rule", "no-console: warn", "x.ts"], dir)
          .exitCode,
      ).toBe(0);
      expect(existsSync(join(dir, "ran"))).toBe(true);

      const typeAware = run(
        nativeBin!,
        ["lint", "--type-aware", "-f", "unix", "warn.ts"],
        dir,
      );
      expect([0, 1]).toContain(typeAware.exitCode);
      expect(output(typeAware)).not.toMatch(/unknown|unrecognized/i);
      const cfg = run(
        nativeBin!,
        [
          "lint",
          "-c",
          join(ROOT, "config/oxlintrc.json"),
          "-f",
          "unix",
          "warn.ts",
        ],
        dir,
      );
      expect(output(cfg)).not.toMatch(/unknown|unrecognized/i);
    },
  );

  nativeTest(
    "enforces bun:test snapshot rules (prefer-snapshot-hint, no-large-snapshots, no-interpolation-in-snapshots)",
    () => {
      const dir = makeTemp("bun-lint-snapshots-");
      const longLines = Array.from(
        { length: 55 },
        (_, i) => `    line ${i}`,
      ).join("\n");
      writeFileSync(
        join(dir, "bad.test.ts"),
        [
          'import { expect, test } from "bun:test";',
          'test("snaps", () => {',
          "  expect(1).toMatchSnapshot();",
          "  expect(2).toMatchSnapshot();",
          "  const x = 1;",
          '  expect("a").toMatchInlineSnapshot(`a ${x}`);',
          '  expect("big").toMatchInlineSnapshot(`',
          longLines,
          "  `);",
          "});",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "good.test.ts"),
        [
          'import { expect, test } from "bun:test";',
          'test("snaps", () => {',
          '  expect(1).toMatchSnapshot("first");',
          '  expect(2).toMatchSnapshot("second");',
          '  expect("ok").toMatchInlineSnapshot(`"ok"`);',
          "});",
        ].join("\n"),
      );

      const bad = run(
        nativeBin!,
        [
          "lint",
          "--no-script",
          "-c",
          join(ROOT, "config/oxlintrc.json"),
          "bad.test.ts",
        ],
        dir,
      );
      expect(bad.exitCode).toBe(1);
      const badOut = output(bad);
      expect(badOut).toMatch(/bun:test[/(]prefer-snapshot-hint/);
      expect(badOut).toMatch(/bun:test[/(]no-interpolation-in-snapshots/);
      expect(badOut).toMatch(/bun:test[/(]no-large-snapshots/);

      const good = run(
        nativeBin!,
        [
          "lint",
          "--no-script",
          "-c",
          join(ROOT, "config/oxlintrc.json"),
          "good.test.ts",
        ],
        dir,
      );
      expect(good.exitCode, output(good)).toBe(0);
    },
  );

  nativeTest(
    "loads bunfig.toml [lint].config for both linting and --print-config",
    () => {
      const dir = makeTemp("bun-lint-config-ref-");
      mkdirSync(join(dir, "config"), { recursive: true });
      writeFileSync(
        join(dir, "config/oxlintrc.json"),
        JSON.stringify({
          rules: {
            eqeqeq: "error",
            "unicorn/require-module-attributes": "error",
          },
        }),
      );
      writeFileSync(
        join(dir, "bunfig.toml"),
        '[lint]\nconfig = "./config/oxlintrc.json"\n',
      );
      // Assemble empty attribute syntax at runtime so tests/module_attributes.test.ts does not flag this file.
      writeFileSync(
        join(dir, "sample.ts"),
        `import x from "./data.json" ${"with"} ${"{}"};\nexport const y = x == 1;\n`,
      );

      const lintRes = run(
        nativeBin!,
        ["lint", "--no-script", "sample.ts"],
        dir,
      );
      expect(lintRes.exitCode).toBe(1);
      const lintOut = output(lintRes);
      expect(lintOut).toContain("eqeqeq");
      expect(lintOut).toMatch(/unicorn[/(]require-module-attributes/);

      const printRes = run(
        nativeBin!,
        ["lint", "--no-script", "--print-config", "sample.ts"],
        dir,
      );
      expect(printRes.exitCode, output(printRes)).toBe(0);
      const printed = JSON.parse(printRes.stdout.toString()) as {
        rules?: Record<string, unknown>;
      };
      expect(printed.rules?.["eqeqeq"]).toBe("deny");
      expect(printed.rules?.["unicorn/require-module-attributes"]).toBe("deny");
    },
  );
});
