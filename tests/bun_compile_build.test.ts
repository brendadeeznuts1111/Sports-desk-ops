/**
 * `compileBuild()` (typed `Bun.build({ compile })`) vs its CLI mirror `compileBuildArgv()`: strict
 * stable allow-list, the shared compile contract, byte-for-byte parity of the two paths on the
 * pinned Bun, double-build determinism, sorted metadata, and the `[Bun.inspect.custom]` reporter.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { BunPlugin } from "bun";

import {
  COMPILE_BUILD_OPTION_KEYS,
  compileBuild,
  compileBuildArgv,
  compileBuildConfig,
  CompileBuildReport,
  type CompileBuildReportData,
  type CompileBuildRequest,
  CompileArgvError,
  COMPILE_LOCKDOWN_ARGV,
  COMPILE_NO_AUTOLOAD_ARGV,
  assertCompileBuildRuntime,
  formatCompileBuildReport,
  sha256File,
  STRING_CODEGEN_LOCKDOWN,
  summarizeMetafile,
  UnsupportedCompileOptionError,
  UPSTREAM_ONLY_COMPILE_KEYS,
} from "../lib/bun_compile.ts";
import { BuildMetadataDefines } from "../lib/build_constants.ts";
import {
  canonicalJsonString,
  canonicalJsonStringify,
  compareAscii,
  sortObjectKeys,
} from "../lib/canonical_json.ts";

const ROOT = path.join(import.meta.dir, "..");

/** True when `text` contains ANSI escapes. Avoids a control-character regex (lint --deny-warnings). */
function hasAnsi(text: string): boolean {
  return Bun.stripANSI(text) !== text;
}

function errorOf(fn: () => unknown): UnsupportedCompileOptionError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UnsupportedCompileOptionError);
    return err as UnsupportedCompileOptionError;
  }
  throw new Error("expected an UnsupportedCompileOptionError");
}

const BASE: CompileBuildRequest = {
  entrypoint: "scripts/x.ts",
  outfile: "dist/x",
  constants: "prod",
};

describe("canonical JSON helpers", () => {
  test("ASCII order at every depth, arrays untouched", () => {
    expect(["b", "B", "a", "_", "A"].sort(compareAscii)).toEqual([
      "A",
      "B",
      "_",
      "a",
      "b",
    ]);
    const value = { z: 1, a: { y: [3, 1, { d: 1, c: 2 }], b: null } };
    expect(canonicalJsonStringify(value)).toBe(
      '{"a":{"b":null,"y":[3,1,{"c":2,"d":1}]},"z":1}',
    );
    expect(Object.keys(sortObjectKeys(value))).toEqual(["a", "z"]);
    // The pre-existing helper keeps its exact output.
    expect(canonicalJsonString(value)).toBe(canonicalJsonStringify(value));
  });
});

describe("compileBuild() allow-list (stable Bun only)", () => {
  test("the allow-list is ASCII-sorted and the runtime satisfies the minimum via Bun.semver", () => {
    expect([...COMPILE_BUILD_OPTION_KEYS]).toEqual(
      [...COMPILE_BUILD_OPTION_KEYS].sort(compareAscii),
    );
    expect([...UPSTREAM_ONLY_COMPILE_KEYS]).toEqual(
      [...UPSTREAM_ONLY_COMPILE_KEYS].sort(compareAscii),
    );
    expect(() => assertCompileBuildRuntime()).not.toThrow();
    expect(errorOf(() => assertCompileBuildRuntime("1.4.4")).code).toBe(
      "ERR_COMPILE_RUNTIME_UNSUPPORTED",
    );
    for (const newer of ["1.4.6-canary.3", "1.4.5+a7733435c", "1.5.0"]) {
      expect(() => assertCompileBuildRuntime(newer)).not.toThrow();
    }
    for (const rejected of ["1.4.5-canary.1", "1.4", "garbage"]) {
      expect(errorOf(() => assertCompileBuildRuntime(rejected)).code).toBe(
        "ERR_COMPILE_RUNTIME_UNSUPPORTED",
      );
    }
  });

  test("every canary/upstream-only AOT key is refused by name", () => {
    for (const key of UPSTREAM_ONLY_COMPILE_KEYS) {
      const err = errorOf(() =>
        compileBuildConfig({ ...BASE, [key]: true } as CompileBuildRequest),
      );
      expect(err.code).toBe("ERR_COMPILE_OPTION_UPSTREAM_ONLY");
      expect(err.option).toBe(key);
      expect(err.name).toBe("UnsupportedCompileOptionError");
      expect(err.message).toContain(Bun.version);
    }
  });

  test("unknown keys and raw Bun.build keys are refused", () => {
    for (const key of ["execArgv", "compile", "define", "target", "bogus"]) {
      const err = errorOf(() =>
        compileBuildConfig({ ...BASE, [key]: 1 } as CompileBuildRequest),
      );
      expect(err.code).toBe("ERR_COMPILE_OPTION_UNKNOWN");
      expect(err.option).toBe(key);
    }
  });

  test("bad values fail loudly instead of defaulting", () => {
    const bad: [Partial<Record<string, unknown>>, string][] = [
      [{ format: "iife" }, "format"],
      [{ sourcemap: "hidden" }, "sourcemap"],
      [{ minify: "yes" }, "minify"],
      [{ features: ["OK", "has-dash"] }, "features"],
      [{ features: ["A", "A"] }, "features"],
      [{ drop: ["console..debug"] }, "drop"],
    ];
    for (const [patch, option] of bad) {
      const err = errorOf(() =>
        compileBuildConfig({ ...BASE, ...patch } as CompileBuildRequest),
      );
      expect(err.code).toBe("ERR_COMPILE_OPTION_INVALID");
      expect(err.option).toBe(option);
    }
    expect(() =>
      compileBuildConfig({
        ...BASE,
        compileTarget: "linux-x64",
      } as unknown as CompileBuildRequest),
    ).toThrow(CompileArgvError);
    expect(() => compileBuildConfig({ ...BASE, outfile: "--x" })).toThrow(
      CompileArgvError,
    );
  });
});

describe("compileBuildConfig() / compileBuildArgv() contract", () => {
  const req: CompileBuildRequest = {
    ...BASE,
    compileTarget: "bun-linux-x64",
    minify: true,
    bytecode: true,
    format: "esm",
    sourcemap: "external",
    features: ["Z_FLAG", "A_FLAG"],
    drop: ["console.log", "console.debug"],
    extraDefines: { SCHEMA_STRICT: "true" },
  };

  test("programmatic config keeps lockdown, autoload off, sorted defines/features/drop", () => {
    const config: Bun.BuildConfig = compileBuildConfig(req);
    const compile = config.compile as Bun.CompileBuildOptions;
    expect(compile.execArgv).toEqual([STRING_CODEGEN_LOCKDOWN]);
    expect(config.compile).toEqual({
      outfile: "dist/x",
      execArgv: [STRING_CODEGEN_LOCKDOWN],
      autoloadDotenv: false,
      autoloadBunfig: false,
      target: "bun-linux-x64",
    });
    expect(Object.keys(config.define ?? {})).toEqual([
      "SCHEMA_STRICT",
      "process.env.NODE_ENV",
    ]);
    expect(config.features).toEqual(["A_FLAG", "Z_FLAG"]);
    expect(config.drop).toEqual(["console.debug", "console.log"]);
    expect(config.throw).toBe(false);
    expect(compileBuildConfig(req)).toEqual(config);
  });

  test("CLI mirror is compileArgv() plus the same flags in the same sorted order", () => {
    expect(compileBuildArgv(req)).toEqual([
      "build",
      "scripts/x.ts",
      "--compile",
      ...COMPILE_LOCKDOWN_ARGV,
      ...COMPILE_NO_AUTOLOAD_ARGV,
      "--target=bun-linux-x64",
      "--define=SCHEMA_STRICT:true",
      '--define=process.env.NODE_ENV:"production"',
      "--minify",
      "--bytecode",
      "--format=esm",
      "--sourcemap=external",
      "--feature=A_FLAG",
      "--feature=Z_FLAG",
      "--drop=console.debug",
      "--drop=console.log",
      "--outfile",
      "dist/x",
    ]);
  });

  test("plugins are programmatic-only and refuse a CLI mirror by name", () => {
    const plugin: BunPlugin = { name: "noop", setup() {} };
    expect(compileBuildConfig({ ...BASE, plugins: [plugin] }).plugins).toEqual([
      plugin,
    ]);
    expect(
      errorOf(() => compileBuildArgv({ ...BASE, plugins: [plugin] })).code,
    ).toBe("ERR_COMPILE_OPTION_NO_CLI_MIRROR");
  });

  test("metafile summaries sort inputs and outputs by path", () => {
    const summary = summarizeMetafile({
      inputs: {
        "src/z.ts": { bytes: 2, imports: [] },
        "src/a.ts": { bytes: 3, imports: [] },
      },
      outputs: {
        "out/b.js": { bytes: 7, inputs: {}, imports: [], exports: [] },
        "out/a.js": { bytes: 1, inputs: {}, imports: [], exports: [] },
      },
    } as unknown as Bun.BuildMetafile);
    expect(summary).toEqual({
      inputBytes: 5,
      inputs: [
        { bytes: 3, path: "src/a.ts" },
        { bytes: 2, path: "src/z.ts" },
      ],
      outputBytes: 8,
      outputs: [
        { bytes: 1, path: "out/a.js" },
        { bytes: 7, path: "out/b.js" },
      ],
    });
  });
});

const REPORT_DATA: CompileBuildReportData = {
  argv: ["build", "e.ts", "--compile"],
  binaryBytes: 110_000_000,
  bunVersion: "1.4.5",
  compileTarget: "bun-linux-x64",
  durationMs: 212.5,
  entrypoint: "e.ts",
  flags: ["--minify", "--bytecode"],
  jsPayloadBytes: 674,
  metafile: null,
  outfile: path.join(tmpdir(), "x"),
  sha256: "a".repeat(64),
};

describe("CompileBuildReport [Bun.inspect.custom]", () => {
  test("toJSON is ASCII key-sorted and flags are sorted", () => {
    const report = new CompileBuildReport(REPORT_DATA);
    const json = JSON.stringify(report);
    expect(Object.keys(JSON.parse(json))).toEqual(
      Object.keys(JSON.parse(json)).sort(compareAscii),
    );
    expect(report.flags).toEqual(["--bytecode", "--minify"]);
  });

  test("colors on emits ANSI; colors off emits none", () => {
    const report = new CompileBuildReport(REPORT_DATA);
    const plain = Bun.inspect(report, { colors: false });
    expect(hasAnsi(plain)).toBe(false);
    for (const needle of [
      "CompileBuildReport",
      "bun-linux-x64",
      "110000000 B (104.9 MiB)",
      "674 B",
      "a".repeat(64),
      "212.5 ms",
      "--bytecode --minify",
    ]) {
      expect(plain).toContain(needle);
    }
    expect(hasAnsi(Bun.inspect(report, { colors: true }))).toBe(true);
    expect(formatCompileBuildReport(REPORT_DATA, { colors: false })).toBe(
      plain,
    );
  });

  test("console.log under NO_COLOR=1 prints zero ANSI escapes", () => {
    const script = `import { CompileBuildReport } from ${JSON.stringify(path.join(ROOT, "lib/bun_compile.ts"))};
console.log(new CompileBuildReport(${JSON.stringify(REPORT_DATA)}));
console.log(String(Bun.enableANSIColors));`;
    const proc = Bun.spawnSync(
      [process.execPath, "--no-env-file", "-e", script],
      {
        cwd: ROOT,
        env: { ...Bun.env, NO_COLOR: "1", FORCE_COLOR: undefined },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString();
    expect(out).toContain("CompileBuildReport");
    expect(hasAnsi(out)).toBe(false);
    expect(out.trim().endsWith("false")).toBe(true);
  });
});

describe("compileBuild() live on the pinned Bun", () => {
  let dir = "";
  const entry = () => path.join(dir, "entry.ts");
  const req = (outfile: string): CompileBuildRequest => ({
    entrypoint: entry(),
    outfile,
    constants: "prod",
    minify: true,
    bytecode: true,
    format: "esm",
    metafile: true,
    features: ["FAST_PATH"],
    drop: ["console.debug"],
  });

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "compile-build-"));
    for (const sub of ["api", "cli", "api2"]) mkdirSync(path.join(dir, sub));
    writeFileSync(
      entry(),
      `import { feature } from "bun:bundle";
const ready = await Promise.resolve("ready");
console.debug("DEBUG_MARKER_DROPPED");
let codegen = "allowed";
try { new Function("return 1")(); } catch (err) { codegen = (err as Error).name; }
console.log(JSON.stringify({ codegen, env: process.env.NODE_ENV, fast: feature("FAST_PATH") ? "on" : "off", ready }));
`,
    );
  });

  afterAll(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  test("Bun.build({ compile }) and the bun build CLI give byte-identical binaries; rebuilds are reproducible", async () => {
    const api = await compileBuild(req(path.join(dir, "api", "app")));
    const cliOut = path.join(dir, "cli", "app");
    const cli = Bun.spawnSync(
      [process.execPath, ...compileBuildArgv(req(cliOut))],
      {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
      },
    );
    expect(cli.exitCode).toBe(0);
    const cliSha = await sha256File(cliOut);
    expect(api.sha256).toBe(cliSha);

    const again = await compileBuild(req(path.join(dir, "api2", "app")));
    expect(again.sha256).toBe(api.sha256);
    expect(again.binaryBytes).toBe(api.binaryBytes);

    expect(api.binaryBytes).toBeGreaterThan(api.jsPayloadBytes);
    expect(api.jsPayloadBytes).toBeGreaterThan(0);
    expect(api.metafile?.inputs.map((r) => r.path)).toEqual(
      [...(api.metafile?.inputs.map((r) => r.path) ?? [])].sort(compareAscii),
    );
    expect(api.argv).toEqual(
      compileBuildArgv(req(path.join(dir, "api", "app"))),
    );

    const run = Bun.spawnSync([api.outfile], {
      cwd: dir,
      env: { PATH: "/usr/bin:/bin", NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.toString().trim())).toEqual({
      codegen: "EvalError",
      env: "production",
      fast: "on",
      ready: "ready",
    });
    expect(run.stdout.toString() + run.stderr.toString()).not.toContain(
      "DEBUG_MARKER_DROPPED",
    );
    expect(hasAnsi(Bun.inspect(api, { colors: false }))).toBe(false);
  }, 180_000);

  test("pinned Bun 1.4.5 divergence: import.meta.main / @__PURE__ entries differ in bytes, not behavior", async () => {
    const mainEntry = path.join(dir, "main_entry.ts");
    writeFileSync(
      path.join(dir, "main_dep.ts"),
      `function make() { return { n: 1 }; }
export const kept = /* @__PURE__ */ make();
export function side() { return import.meta.main ? "dep-main" : "dep-not-main"; }
`,
    );
    writeFileSync(
      mainEntry,
      `import { side } from "./main_dep.ts";\nif (import.meta.main) console.log("main", side());\n`,
    );
    const request = (outfile: string): CompileBuildRequest => ({
      entrypoint: mainEntry,
      outfile,
      constants: "prod",
    });
    const api = await compileBuild(request(path.join(dir, "api", "main_app")));
    const cliOut = path.join(dir, "cli", "main_app");
    const cli = Bun.spawnSync(
      [process.execPath, ...compileBuildArgv(request(cliOut))],
      { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 120_000 },
    );
    expect(cli.exitCode).toBe(0);
    const runOf = (bin: string) =>
      Bun.spawnSync([bin], { cwd: dir, stdout: "pipe", timeout: 10_000 })
        .stdout.toString()
        .trim();
    expect(runOf(api.outfile)).toBe("main dep-not-main");
    expect(runOf(cliOut)).toBe(runOf(api.outfile));
    // If this flips on a Bun upgrade, parity became total: update lib/bun_compile.ts's header.
    expect(api.sha256 === (await sha256File(cliOut))).toBe(false);
  }, 180_000);

  test("plugins run on the programmatic path and the report has no CLI argv", async () => {
    const pluginEntry = path.join(dir, "plugin_entry.ts");
    writeFileSync(
      pluginEntry,
      `import greeting from "virtual:greeting";\nconsole.log(greeting);\n`,
    );
    const plugin: BunPlugin = {
      name: "virtual-greeting",
      setup(build) {
        build.onResolve({ filter: /^virtual:greeting$/ }, () => ({
          path: "greeting",
          namespace: "virtual",
        }));
        build.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({
          contents: `export default "hello from plugin";`,
          loader: "js",
        }));
      },
    };
    const report = await compileBuild({
      entrypoint: pluginEntry,
      outfile: path.join(dir, "api", "plugged"),
      constants: "prod",
      plugins: [plugin],
    });
    expect(report.argv).toBeNull();
    expect(report.flags).toContain("plugins:virtual-greeting");
    const run = Bun.spawnSync([report.outfile], {
      cwd: dir,
      stdout: "pipe",
      timeout: 10_000,
    });
    expect(run.stdout.toString().trim()).toBe("hello from plugin");
  }, 120_000);

  test("a compiled sdo-cli prints --version --json with ASCII-sorted keys", async () => {
    const report = await compileBuild({
      entrypoint: path.join(ROOT, "cli/sportsdesk_cli.ts"),
      outfile: path.join(dir, "api", "sdo-cli"),
      constants: "prod",
      extraDefines: BuildMetadataDefines.defines({
        version: "1.2.3",
        gitSha: "0123456789abcdef0123456789abcdef01234567",
        builtAt: "2026-12-02T00:00:00.000Z",
        signedId: "unsigned",
      }),
    });
    const run = Bun.spawnSync([report.outfile, "--version", "--json"], {
      cwd: dir,
      env: { PATH: "/usr/bin:/bin", NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(run.exitCode).toBe(0);
    const raw = run.stdout.toString().trim();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(Object.keys(parsed).sort(compareAscii));
    expect(raw).toBe(canonicalJsonStringify(parsed));
    expect(parsed["version"]).toBe("1.2.3");
    expect(parsed["gitSha"]).toBe("0123456789abcdef0123456789abcdef01234567");
  }, 120_000);
});
