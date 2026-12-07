/**
 * `lib/build_constants.ts` is the single registry of compile-time constants. These tests pin the
 * registry, its fail-closed validation, the `Bun.build` define map / `--define` flag pairing, the
 * readers that declare the same identifiers, every `--define` in `package.json`, and dead-branch
 * elimination through both the API and the CLI form (including a compiled executable).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertBuildTarget,
  assertDashboardBuildStamp,
  BUILD_CONSTANTS,
  BUILD_TARGETS,
  buildConstantDefines,
  BuildConstantsError,
  buildTargetFeatures,
  currentDashboardBuildStamp,
  type DashboardBuildStamp,
  dashboardBuildDefines,
  defineFlags,
  defineMap,
  mergeDefineMaps,
  NODE_ENV_BY_TARGET,
  parseDefineFlags,
} from "../lib/build_constants.ts";
import { compileArgv, compileBinary } from "../lib/bun_compile.ts";
import * as buildScript from "../scripts/build.ts";
import { parseCompileBinaryCli } from "../scripts/compile_binary.ts";
import { BUILD_FEATURES } from "../types/features.ts";

const ROOT = join(import.meta.dir, "..");
const BUN = process.execPath;
const dir = mkdtempSync(join(tmpdir(), "sd-build-registry-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(BuildConstantsError);
    return (err as BuildConstantsError).code;
  }
  throw new Error("expected a BuildConstantsError");
}

const STAMP: DashboardBuildStamp = {
  target: "prod",
  builtAt: "2026-12-02T16:30:00.000Z",
  commit: "5059dca",
  bunVersion: "1.4.5",
  bunRevision: "a7733435c",
  platform: "darwin/arm64",
};

describe("registry", () => {
  test("targets and NODE_ENV mapping", () => {
    expect(BUILD_TARGETS).toEqual(["prod", "dev", "test"]);
    expect(NODE_ENV_BY_TARGET).toEqual({
      prod: "production",
      dev: "development",
      test: "test",
    });
    for (const t of BUILD_TARGETS) {
      expect(buildTargetFeatures(t)).toEqual([...BUILD_FEATURES[t]]);
      // A copy: mutating it cannot change the registry.
      buildTargetFeatures(t).push("DEBUG" as never);
      expect(buildTargetFeatures(t)).toEqual([...BUILD_FEATURES[t]]);
    }
  });

  test("scripts/build.ts re-exports the registry, not a second copy", () => {
    expect(buildScript.buildConstantDefines).toBe(buildConstantDefines);
    expect(buildScript.NODE_ENV_BY_TARGET).toBe(NODE_ENV_BY_TARGET);
  });

  test("every reader's `declare const` identifiers are registered with the right kind", async () => {
    const readers: Record<string, "string" | "boolean" | "object"> = {
      "packages/ui/src/build_info.ts": "string",
      "lib/schema_runtime_flags.ts": "boolean",
      "lib/build_metadata.ts": "string",
      "lib/build_public_config.ts": "object",
    };
    const declared = new Set<string>();
    for (const [file, kind] of Object.entries(readers)) {
      const src = await Bun.file(join(ROOT, file)).text();
      const names = [...src.matchAll(/declare const (\w+):/g)].map(
        (m) => m[1]!,
      );
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        declared.add(name);
        expect(Object.hasOwn(BUILD_CONSTANTS, name)).toBe(true);
        expect(BUILD_CONSTANTS[name as keyof typeof BUILD_CONSTANTS].kind).toBe(
          kind,
        );
      }
    }
    // ...and every registered non-target constant has a reader.
    for (const [name, spec] of Object.entries(BUILD_CONSTANTS)) {
      if (spec.scope !== "target") expect(declared.has(name)).toBe(true);
    }
  });

  test("dashboard stamp defines cover exactly the build_info identifiers", async () => {
    const src = await Bun.file(
      join(ROOT, "packages/ui/src/build_info.ts"),
    ).text();
    const names = [...src.matchAll(/declare const (__DASHBOARD_\w+__)/g)].map(
      (m) => m[1],
    );
    const stampKeys = Object.keys(dashboardBuildDefines(STAMP)).filter((k) =>
      k.startsWith("__DASHBOARD_"),
    );
    expect(stampKeys.sort()).toEqual(names.sort() as string[]);
  });
});

describe("define map validation (fail closed)", () => {
  test("target defines are JSON literals", () => {
    for (const t of BUILD_TARGETS) {
      expect(buildConstantDefines(t)).toEqual({
        "process.env.NODE_ENV": JSON.stringify(NODE_ENV_BY_TARGET[t]),
      });
      expect(Object.isFrozen(buildConstantDefines(t))).toBe(true);
    }
  });

  test("invalid targets throw instead of defaulting", () => {
    for (const bad of ["production", "", "PROD", undefined, null, 1]) {
      expect(codeOf(() => assertBuildTarget(bad))).toBe(
        "ERR_BUILD_TARGET_INVALID",
      );
    }
    expect(codeOf(() => buildConstantDefines("staging" as never))).toBe(
      "ERR_BUILD_TARGET_INVALID",
    );
  });

  test("unknown names, wrong kinds and empty strings are refused", () => {
    expect(codeOf(() => defineMap({ NOT_REGISTERED: "x" } as never))).toBe(
      "ERR_BUILD_CONSTANT_UNKNOWN",
    );
    expect(codeOf(() => defineMap({ SCHEMA_STRICT: "true" } as never))).toBe(
      "ERR_BUILD_CONSTANT_KIND",
    );
    expect(
      codeOf(() => defineMap({ __DASHBOARD_BUILD_TARGET__: true } as never)),
    ).toBe("ERR_BUILD_CONSTANT_KIND");
    expect(codeOf(() => defineMap({ __DASHBOARD_BUILD_COMMIT__: "  " }))).toBe(
      "ERR_BUILD_CONSTANT_EMPTY",
    );
  });

  test("keys are sorted and duplicates across maps conflict", () => {
    const map = defineMap({
      SCHEMA_STRICT: true,
      SCHEMA_BINARY_MANIFEST: false,
    });
    expect(Object.keys(map)).toEqual([
      "SCHEMA_BINARY_MANIFEST",
      "SCHEMA_STRICT",
    ]);
    expect(map).toEqual({
      SCHEMA_BINARY_MANIFEST: "false",
      SCHEMA_STRICT: "true",
    });
    expect(
      codeOf(() =>
        mergeDefineMaps(
          buildConstantDefines("prod"),
          buildConstantDefines("dev"),
        ),
      ),
    ).toBe("ERR_BUILD_CONSTANT_DUPLICATE");
  });

  test("dashboard stamp: valid stamp maps 1:1, malformed fields throw", () => {
    const map = dashboardBuildDefines(STAMP);
    expect(map["process.env.NODE_ENV"]).toBe('"production"');
    expect(map["__DASHBOARD_BUILD_TIME__"]).toBe(JSON.stringify(STAMP.builtAt));
    expect(map["__DASHBOARD_BUILD_PLATFORM__"]).toBe('"darwin/arm64"');
    expect(
      dashboardBuildDefines({ ...STAMP, commit: "unknown" })[
        "__DASHBOARD_BUILD_COMMIT__"
      ],
    ).toBe('"unknown"');
    for (const bad of [
      { builtAt: "yesterday" },
      { commit: "HEAD" },
      { commit: "" },
      { platform: "darwin" },
      { bunVersion: "" },
      { bunRevision: " " },
    ]) {
      expect(
        codeOf(() => assertDashboardBuildStamp({ ...STAMP, ...bad })),
      ).toBe("ERR_BUILD_STAMP_INVALID");
    }
    expect(
      codeOf(() => dashboardBuildDefines({ ...STAMP, target: "qa" as never })),
    ).toBe("ERR_BUILD_TARGET_INVALID");
  });

  test("currentDashboardBuildStamp reads this runtime", () => {
    const stamp = currentDashboardBuildStamp({
      target: "dev",
      builtAt: new Date(0).toISOString(),
      commit: "unknown",
    });
    expect(stamp.bunVersion).toBe(Bun.version);
    expect(stamp.bunRevision).toBe(Bun.revision);
    expect(stamp.platform).toBe(`${process.platform}/${process.arch}`);
  });
});

describe("--define CLI flags", () => {
  test("defineFlags emits one sorted --define=NAME:JSON token per constant", () => {
    expect(defineFlags(buildConstantDefines("prod"))).toEqual([
      '--define=process.env.NODE_ENV:"production"',
    ]);
    const flags = defineFlags(dashboardBuildDefines(STAMP));
    expect(flags).toHaveLength(7);
    expect(flags.every((f) => f.startsWith("--define="))).toBe(true);
    expect([...flags].sort()).toEqual(flags);
    expect(codeOf(() => defineFlags({ ROGUE: '"x"' }))).toBe(
      "ERR_BUILD_CONSTANT_UNKNOWN",
    );
  });

  test("parseDefineFlags round-trips defineFlags and accepts both CLI spellings", () => {
    const map = dashboardBuildDefines(STAMP);
    const parsed = parseDefineFlags(defineFlags(map));
    expect(Object.fromEntries(parsed.map((p) => [p.name, p.literal]))).toEqual({
      ...map,
    });
    expect(parseDefineFlags(["--define", "SCHEMA_STRICT:true"])).toEqual([
      { name: "SCHEMA_STRICT", literal: "true", value: true },
    ]);
    expect(parseDefineFlags(["--define=SCHEMA_STRICT=false"])[0]?.value).toBe(
      false,
    );
  });

  test("parseDefineFlags refuses malformed, unknown and wrongly-typed flags", () => {
    expect(codeOf(() => parseDefineFlags(["--define"]))).toBe(
      "ERR_BUILD_DEFINE_FLAG_MALFORMED",
    );
    expect(codeOf(() => parseDefineFlags(["--define=SCHEMA_STRICT"]))).toBe(
      "ERR_BUILD_DEFINE_FLAG_MALFORMED",
    );
    expect(codeOf(() => parseDefineFlags(["--define=SCHEMA_STRICT:"]))).toBe(
      "ERR_BUILD_DEFINE_FLAG_MALFORMED",
    );
    expect(codeOf(() => parseDefineFlags(["--define=SCHEMA_STRICT:yes"]))).toBe(
      "ERR_BUILD_DEFINE_FLAG_MALFORMED",
    );
    expect(codeOf(() => parseDefineFlags(["--define=SCHEMA_STRCT:true"]))).toBe(
      "ERR_BUILD_CONSTANT_UNKNOWN",
    );
    expect(
      codeOf(() => parseDefineFlags(['--define=SCHEMA_STRICT:"true"'])),
    ).toBe("ERR_BUILD_CONSTANT_KIND");
  });
});

/** Minimal POSIX-ish word splitter for package.json scripts (single/double quotes). */
function shellWords(script: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | null = null;
  for (const ch of script) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur !== "") out.push(cur);
      cur = "";
      has = false;
    } else cur += ch;
  }
  expect(quote).toBeNull();
  if (has || cur !== "") out.push(cur);
  return out;
}

const COMPILE_ENTRY = "scripts/compile_binary.ts";

/**
 * The effective `bun build --compile` argv of a package.json script that routes through the one
 * compile entrypoint (`bun run scripts/compile_binary.ts ...`), or null for any other script and
 * for the bare `build:compile` alias (its options come from the caller).
 */
function compileEntryArgv(script: string): string[] | null {
  const words = shellWords(script);
  const at = words.indexOf(COMPILE_ENTRY);
  if (at < 0 || at === words.length - 1) return null;
  expect(words.slice(0, at)).toEqual(["bun", "run"]);
  const parsed = parseCompileBinaryCli(words.slice(at + 1), "linux");
  if (typeof parsed === "string") throw new Error(`${script}: ${parsed}`);
  expect(parsed.engine).toBe("cli");
  expect(parsed.signaturePolicy).toBeNull();
  return ["bun", ...compileArgv(parsed.compile)];
}

describe("package.json scripts", () => {
  const pkgP = Bun.file(join(ROOT, "package.json")).json() as Promise<{
    scripts: Record<string, string>;
  }>;

  test("every --define in a script names a registered constant with a valid literal", async () => {
    const { scripts } = await pkgP;
    let seen = 0;
    for (const [name, script] of Object.entries(scripts)) {
      // Scripts on the compile entrypoint get their defines from lib/build_constants.ts; check the
      // argv they actually run, not the (define-free) script text.
      const argv = compileEntryArgv(script) ?? shellWords(script);
      if (!argv.some((word) => word.startsWith("--define"))) continue;
      const parsed = parseDefineFlags(argv);
      if (parsed.length === 0)
        throw new Error(`${name}: --define without a parsed flag`);
      seen += parsed.length;
    }
    expect(seen).toBeGreaterThanOrEqual(4);
  });

  test("shadow-price compile scripts are exactly the lib/bun_compile.ts argv for a prod CLI", async () => {
    const { scripts } = await pkgP;
    const base = {
      entrypoint: "scripts/shadow_price.ts",
      outfile: "dist/dx-shadow-price",
      constants: "prod",
    } as const;
    expect(compileEntryArgv(scripts["points:shadow-price:build"]!)).toEqual([
      "bun",
      ...compileArgv(base),
    ]);
    expect(compileEntryArgv(scripts["points:shadow-price:analyze"]!)).toEqual([
      "bun",
      ...compileArgv({
        ...base,
        extraArgs: ["--metafile-md=dist/shadow-price-meta.md"],
      }),
    ]);
  });

  test("the contracts library build inlines no constants (NODE_ENV stays the consumer's)", async () => {
    const src = await Bun.file(
      join(ROOT, "packages/contracts/scripts/build.ts"),
    ).text();
    expect(src).not.toMatch(/^\s*define\s*:/m);
    const registry = await Bun.file(
      join(ROOT, "packages/contracts/src/slice_registry.ts"),
    ).text();
    expect(registry).toContain("process.env.NODE_ENV");
  });
});

const ENTRY = join(dir, "entry.ts");
writeFileSync(
  ENTRY,
  `if (process.env.NODE_ENV !== "production") console.log("BRANCH_NOT_PRODUCTION");
if (process.env.NODE_ENV === "production") console.log("BRANCH_PRODUCTION");
if (process.env.NODE_ENV === "test") console.log("BRANCH_TEST_ENV");
console.log("BRANCH_ALWAYS");
`,
);

describe("CLI --define dead-branch elimination matches the Bun.build define map", () => {
  for (const target of BUILD_TARGETS) {
    test(`bun build ${target}`, async () => {
      const cli = Bun.spawnSync(
        [
          BUN,
          "build",
          ENTRY,
          "--minify",
          ...defineFlags(buildConstantDefines(target)),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(cli.exitCode).toBe(0);
      const cliCode = cli.stdout.toString();
      const api = await Bun.build({
        entrypoints: [ENTRY],
        minify: true,
        define: buildConstantDefines(target),
      });
      expect(api.success).toBe(true);
      const apiCode = await api.outputs[0]!.text();
      for (const code of [cliCode, apiCode]) {
        expect(code).toContain("BRANCH_ALWAYS");
        expect(code).not.toContain("process.env.NODE_ENV");
        expect(code.includes("BRANCH_PRODUCTION")).toBe(target === "prod");
        expect(code.includes("BRANCH_NOT_PRODUCTION")).toBe(target !== "prod");
        expect(code.includes("BRANCH_TEST_ENV")).toBe(target === "test");
      }
    });
  }
});

describe("compiled CLI ignores cwd config", () => {
  test("a contract build ignores .env and bunfig.toml; a bare --compile loads both", async () => {
    const work = join(dir, "autoload");
    mkdirSync(work, { recursive: true });
    writeFileSync(
      join(work, "probe.ts"),
      `console.log(JSON.stringify({ secret: process.env.PROBE_DOTENV ?? null }));
`,
    );
    writeFileSync(join(work, "pre.ts"), 'console.log("PRELOAD_RAN");\n');
    // The run directory carries a `.env` and a bunfig that preloads code.
    const runDir = join(dir, "autoload-run");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, ".env"), "PROBE_DOTENV=from-dotenv\n");
    writeFileSync(join(runDir, "pre.ts"), 'console.log("PRELOAD_RAN");\n');
    writeFileSync(join(runDir, "bunfig.toml"), 'preload = ["./pre.ts"]\n');

    const bare = join(dir, "autoload-bare");
    const hardened = join(dir, "autoload-hardened");
    const entry = join(work, "probe.ts");
    for (const [outfile, argv] of [
      [bare, [BUN, "build", entry, "--compile", "--outfile", bare]],
      [
        hardened,
        [
          BUN,
          ...compileArgv({
            entrypoint: entry,
            outfile: hardened,
            constants: null,
          }),
        ],
      ],
    ] as const) {
      const built = Bun.spawnSync([...argv], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(built.exitCode).toBe(0);
      expect(outfile).toBeTruthy();
    }
    const runIn = (bin: string) =>
      Bun.spawnSync([bin], {
        cwd: runDir,
        stdout: "pipe",
        stderr: "pipe",
      }).stdout.toString();

    // Control: without the contract the binary silently picks up cwd config.
    const bareOut = runIn(bare);
    expect(bareOut).toContain("PRELOAD_RAN");
    expect(bareOut).toContain('"secret":"from-dotenv"');
    // With the contract neither is read.
    const hardenedOut = runIn(hardened);
    expect(hardenedOut).not.toContain("PRELOAD_RAN");
    expect(hardenedOut.trim()).toBe('{"secret":null}');
  }, 120_000);

  test("Bun itself rejects re-enabling autoload next to the contract flag", () => {
    const entry = join(dir, "entry.ts");
    const res = Bun.spawnSync(
      [
        BUN,
        "build",
        entry,
        "--compile",
        "--no-compile-autoload-dotenv",
        "--compile-autoload-dotenv",
        "--outfile",
        join(dir, "never"),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("Cannot use both");
  });
});

describe("compiled CLI", () => {
  test("a prod compile inlines NODE_ENV and keeps the codegen lockdown", async () => {
    const probe = join(dir, "probe.ts");
    writeFileSync(
      probe,
      `const env = process.env.NODE_ENV;
let codegen = "allowed";
try { new Function("return 1")(); } catch (e) { codegen = (e as Error).name; }
console.log(JSON.stringify({ env, codegen }));
`,
    );
    const outfile = join(dir, "probe-bin");
    await compileBinary({ entrypoint: probe, outfile, constants: "prod" });
    const run = Bun.spawnSync([outfile], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NODE_ENV: "development" },
    });
    expect(run.exitCode).toBe(0);
    // The runtime NODE_ENV is ignored: the constant was compiled in.
    expect(JSON.parse(run.stdout.toString())).toEqual({
      env: "production",
      codegen: "EvalError",
    });

    // Contrast, measured on Bun 1.4.5: `--compile` alone ("implies --production" in
    // `bun build --help`) bakes in whatever NODE_ENV the *building* process has, so the
    // binary depends on the build host's environment. With the registry define it does not.
    const leakyRunner = (argv: readonly string[]) => {
      const proc = Bun.spawnSync([...argv], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, NODE_ENV: "leaked-build-env" },
      });
      return {
        exitCode: proc.exitCode ?? 1,
        stdout: proc.stdout.toString(),
        stderr: proc.stderr.toString(),
      };
    };
    const runEnv = (bin: string): unknown =>
      JSON.parse(
        Bun.spawnSync([bin], {
          stdout: "pipe",
          env: { ...process.env, NODE_ENV: "development" },
        }).stdout.toString(),
      ).env;
    const bare = join(dir, "probe-bare");
    await compileBinary(
      { entrypoint: probe, outfile: bare, constants: null },
      leakyRunner,
    );
    expect(runEnv(bare)).toBe("leaked-build-env");
    const pinned = join(dir, "probe-pinned");
    await compileBinary(
      { entrypoint: probe, outfile: pinned, constants: "prod" },
      leakyRunner,
    );
    expect(runEnv(pinned)).toBe("production");
  }, 120_000);
});
