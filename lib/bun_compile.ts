/**
 * @file lib/bun_compile.ts
 * @description The single argv contract for `bun build --compile` standalone executables.
 *
 * Every compiled binary in this repo is assembled here and built through one entrypoint,
 * `scripts/compile_binary.ts` (`bun run build:compile`; the token-watch preset and
 * `points:shadow-price:build` / `:analyze` route through it), so:
 *   - the string-codegen lockdown (`--compile-exec-argv=--disallow-code-generation-from-strings=strict`)
 *     is always baked in. A compiled binary ignores that flag at runtime and forwards it to the
 *     app as an argument, so only the build-time form hardens the executable;
 *   - `.env` and `bunfig.toml` autoload are always disabled ({@link COMPILE_NO_AUTOLOAD_ARGV});
 *   - compile-time constants come from `lib/build_constants.ts` as `--define=NAME:JSON` tokens
 *     (never hand-written), so the compiled CLI inlines the same `NODE_ENV` a `prod` bundle does.
 *     `--compile` "implies --production" per `bun build --help`, but measured on Bun
 *     1.4.5+a7733435c a compiled binary without the define bakes in the *building* process's
 *     NODE_ENV (or reads it at runtime when the builder has none), so the output depends on the
 *     build host; the explicit define makes it deterministic
 *     (see `tests/build_constants_registry.test.ts`);
 *   - `--target` is an allow-listed `bun-<os>-<arch>` triple, never free text;
 *   - argv is an array in a fixed order and no shell string is ever built.
 *
 * Anything that would undo one of those (a second `--compile-exec-argv`, a raw `--define`, a
 * second `--outfile`) is refused with {@link CompileArgvError} instead of being passed through.
 *
 * {@link compileBuild} is the typed programmatic path over `Bun.build({ compile })` with the same
 * contract; {@link compileBuildArgv} is its CLI mirror. `tests/bun_compile_build.test.ts` proves
 * both give byte-identical executables on the pinned Bun for the same options, with two measured
 * Bun 1.4.5 exceptions it pins: the `bun build --compile` CLI folds `import.meta.main` in the entry
 * and re-emits `@__PURE__` comment annotations, while `Bun.build({ compile })` does neither
 * (`emitDCEAnnotations` does not change that). Runtime behavior is the same; the bytes differ.
 */

import { resolve } from "node:path";

import type { BunPlugin, ReadableSyncSubprocess } from "bun";
import { spawnSyncBounded } from "./spawn_sync_bounded.ts";
import {
  type BuildTarget,
  buildConstantDefines,
  type DefineMap,
  defineFlags,
  mergeDefineMaps,
} from "./build_constants.ts";
import { compareAscii, sortObjectKeys } from "./canonical_json.ts";
import { SpawnOutput } from "./spawn_output.ts";

/** Runtime flag the compiled executable must always run with. */
export const STRING_CODEGEN_LOCKDOWN =
  "--disallow-code-generation-from-strings=strict";

/**
 * Build-time flags that stop a compiled executable from loading `.env` and `bunfig.toml` from
 * whatever directory it is run in (both default to ON in Bun; `src/runtime/cli/Arguments.rs`,
 * `docs/compiler/executables.mdx` "Disabling config loading at runtime"). Matches the
 * LaunchAgents' `--no-env-file`. `bunfig.toml` matters as much as `.env`: measured on Bun 1.4.5,
 * a `preload = [...]` in the cwd's bunfig runs inside a compiled binary unless this is set.
 * `tsconfig.json` / `package.json` autoload already default to off and are left alone.
 */
export const COMPILE_NO_AUTOLOAD_ARGV: readonly string[] = Object.freeze([
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
]);

/** The build-time flag that bakes {@link STRING_CODEGEN_LOCKDOWN} into the executable. */
export const COMPILE_LOCKDOWN_ARGV: readonly string[] = Object.freeze([
  `--compile-exec-argv=${STRING_CODEGEN_LOCKDOWN}`,
]);

/**
 * `Bun.Build.CompileTarget` exactly as documented at the tip of Bun
 * (`oven-sh/bun` `docs/compiler/executables.mdx`, "Supported targets"). The CLI also accepts
 * the segments in any order and the legacy `-baseline` / `-modern` x64 suffixes; this repo only
 * emits the canonical spellings.
 */
export const BUN_COMPILE_TARGETS = [
  "bun-darwin-x64",
  "bun-darwin-arm64",
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-linux-x64-musl",
  "bun-linux-x64-baseline-musl",
  "bun-linux-arm64-musl",
  "bun-windows-x64",
  "bun-windows-arm64",
] as const;
export type BunCompileTarget = (typeof BUN_COMPILE_TARGETS)[number];

export type CompileArgvErrorCode =
  | "ERR_COMPILE_ENTRY_INVALID"
  | "ERR_COMPILE_OUTFILE_INVALID"
  | "ERR_COMPILE_TARGET_INVALID"
  | "ERR_COMPILE_ARG_RESERVED";

export class CompileArgvError extends Error {
  override readonly name = "CompileArgvError";
  constructor(
    readonly code: CompileArgvErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

export interface CompileBinaryOptions {
  readonly entrypoint: string;
  readonly outfile: string;
  /**
   * Which target's constants to inline (`prod` for a shipped CLI). `null` compiles without any
   * `--define` - only for builds that must stay byte-identical to an older contract.
   */
  readonly constants: BuildTarget | null;
  /** Extra registered constants merged over the target's (a duplicate name is refused). */
  readonly extraDefines?: DefineMap;
  readonly compileTarget?: BunCompileTarget;
  /** Passed through between the defines and `--outfile`; reserved flags are refused. */
  readonly extraArgs?: readonly string[];
}

/** Flags owned by {@link compileArgv}; passing them via `extraArgs` would override the contract. */
const RESERVED_FLAGS = [
  "--compile",
  "--compile-exec-argv",
  // Bun itself rejects the positive and negative spelling together; refusing both here keeps the
  // contract's own flag from being duplicated or re-enabled through extraArgs.
  "--compile-autoload-dotenv",
  "--no-compile-autoload-dotenv",
  "--compile-autoload-bunfig",
  "--no-compile-autoload-bunfig",
  "--define",
  "--outfile",
  "--outdir",
  "--target",
] as const;

function reservedFlagOf(arg: string): string | undefined {
  return RESERVED_FLAGS.find((f) => arg === f || arg.startsWith(`${f}=`));
}

function assertPathArg(
  code: "ERR_COMPILE_ENTRY_INVALID" | "ERR_COMPILE_OUTFILE_INVALID",
  label: string,
  value: string,
): void {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.startsWith("-")
  ) {
    throw new CompileArgvError(code, `${label}=${JSON.stringify(value)}`);
  }
}

export function isBunCompileTarget(raw: unknown): raw is BunCompileTarget {
  return (
    typeof raw === "string" &&
    (BUN_COMPILE_TARGETS as readonly string[]).includes(raw)
  );
}

/** True when a compile target (or, without one, the host) produces a macOS Mach-O binary. */
export function compilesForDarwin(
  compileTarget: BunCompileTarget | undefined,
  hostPlatform: NodeJS.Platform = process.platform,
): boolean {
  return compileTarget === undefined
    ? hostPlatform === "darwin"
    : compileTarget.startsWith("bun-darwin-");
}

/**
 * Identifiers `bun build --compile` defines itself from the compile target
 * (`src/options_types/compile_target.rs` `define_keys`). They are deliberately not in the
 * `lib/build_constants.ts` registry, so no build here can override them.
 */
export const BUN_COMPILE_IMPLICIT_DEFINES = [
  "process.platform",
  "process.arch",
  "process.versions.bun",
] as const;

/**
 * Whether `bun build --compile` itself ad-hoc signs the output: Bun re-signs only arm64 Mach-O
 * (`src/exe_format/macho.rs` `should_sign`: `cputype == CPU_TYPE_ARM64` and
 * `BUN_NO_CODESIGN_MACHO_BINARY` unset), writing identifier `a.out` and CodeDirectory flags
 * `0x20002` (adhoc|linker-signed) with no entitlements blob. Measured on a Bun 1.4.5
 * `--target=bun-darwin-x64` build: the output keeps the Bun release binary's own signature
 * (identifier `bun`, flags `0x10000` runtime, entitlements + CMS blobs) over a modified
 * `__BUN` segment, so `codesign --verify` rejects it until it is re-signed.
 */
export function bunAdhocSignsOutput(
  compileTarget: BunCompileTarget | undefined,
  host: {
    readonly platform: NodeJS.Platform;
    readonly arch: NodeJS.Architecture;
    readonly env?: Record<string, string | undefined>;
  } = { platform: process.platform, arch: process.arch, env: Bun.env },
): boolean {
  const optOut = host.env?.["BUN_NO_CODESIGN_MACHO_BINARY"];
  if (
    optOut !== undefined &&
    optOut !== "" &&
    optOut !== "0" &&
    optOut !== "false"
  ) {
    return false;
  }
  return compileTarget === undefined
    ? host.platform === "darwin" && host.arch === "arm64"
    : compileTarget === "bun-darwin-arm64";
}

/** The identifier Bun's built-in ad-hoc signer writes into the CodeDirectory. */
export const BUN_ADHOC_SIGNATURE_IDENTIFIER = "a.out";

/** The define map a compile inlines (empty for `constants: null`). */
export function compileDefines(options: CompileBinaryOptions): DefineMap {
  const base =
    options.constants === null ? {} : buildConstantDefines(options.constants);
  return mergeDefineMaps(base, options.extraDefines ?? {});
}

/**
 * The exact `bun build` argv (without the `bun` executable itself):
 * `build <entry> --compile <lockdown> <no-autoload> [--target=T] [--define=...] [extra...] --outfile <out>`.
 */
export function compileArgv(options: CompileBinaryOptions): string[] {
  assertPathArg("ERR_COMPILE_ENTRY_INVALID", "entrypoint", options.entrypoint);
  assertPathArg("ERR_COMPILE_OUTFILE_INVALID", "outfile", options.outfile);
  if (
    options.compileTarget !== undefined &&
    !isBunCompileTarget(options.compileTarget)
  ) {
    throw new CompileArgvError(
      "ERR_COMPILE_TARGET_INVALID",
      `compileTarget=${JSON.stringify(options.compileTarget)} (expected ${BUN_COMPILE_TARGETS.join(" | ")})`,
    );
  }
  const extra = options.extraArgs ?? [];
  for (const arg of extra) {
    const reserved = reservedFlagOf(arg);
    if (reserved !== undefined) {
      throw new CompileArgvError(
        "ERR_COMPILE_ARG_RESERVED",
        `${reserved} is set by lib/bun_compile.ts and cannot be passed through extraArgs`,
      );
    }
  }
  return [
    "build",
    options.entrypoint,
    "--compile",
    ...COMPILE_LOCKDOWN_ARGV,
    ...COMPILE_NO_AUTOLOAD_ARGV,
    ...(options.compileTarget === undefined
      ? []
      : [`--target=${options.compileTarget}`]),
    ...defineFlags(compileDefines(options)),
    ...extra,
    "--outfile",
    options.outfile,
  ];
}

/** Result of one injectable command run (`spawnSyncBounded` by default). */
export interface CommandRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (
  argv: readonly string[],
) => CommandRunResult | Promise<CommandRunResult>;

export const spawnCommandRunner: CommandRunner = (argv) => {
  const proc: ReadableSyncSubprocess = spawnSyncBounded([...argv], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return SpawnOutput.fromSync(proc);
};

export class CompileFailedError extends Error {
  override readonly name = "CompileFailedError";
  readonly code = "ERR_COMPILE_FAILED" as const;
  constructor(
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(
      `ERR_COMPILE_FAILED: bun build --compile exited ${exitCode}: ${stderr.trim() || "no stderr"}`,
    );
  }
}

/** Run `bun build --compile` through `run`; a non-zero exit throws {@link CompileFailedError}. */
export async function compileBinary(
  options: CompileBinaryOptions,
  run: CommandRunner = spawnCommandRunner,
  bunExecutable: string = process.execPath,
): Promise<{ readonly argv: readonly string[]; readonly outfile: string }> {
  const argv = [bunExecutable, ...compileArgv(options)];
  const result = await run(argv);
  if (result.exitCode !== 0) {
    throw new CompileFailedError(result.exitCode, result.stderr);
  }
  return { argv, outfile: options.outfile };
}

// ---------------------------------------------------------------------------------------------
// compileBuild(): typed `Bun.build({ compile })` over the same contract as compileArgv().
// ---------------------------------------------------------------------------------------------

/** Oldest Bun whose `Bun.build({ compile })` surface this module is written against. */
export const COMPILE_BUILD_MIN_BUN = "1.4.5";

/**
 * Every key {@link compileBuild} accepts, in ASCII order. Anything else is refused with
 * {@link UnsupportedCompileOptionError} instead of being silently ignored by `Bun.build`.
 */
export const COMPILE_BUILD_OPTION_KEYS = [
  "bytecode",
  "compileTarget",
  "constants",
  "drop",
  "entrypoint",
  "extraDefines",
  "features",
  "format",
  "metafile",
  "minify",
  "outfile",
  "plugins",
  "sourcemap",
] as const;
export type CompileBuildOptionKey = (typeof COMPILE_BUILD_OPTION_KEYS)[number];

/**
 * `bun compile` AOT keys that exist only on Bun canary / upstream `main`, not in a stable release
 * (stable 1.4.5 has no `--aot`). Refused by name so a canary-only build cannot be requested by
 * accident; adopt them only once a stable release ships them. AOT != canary.
 */
export const UPSTREAM_ONLY_COMPILE_KEYS = [
  "aot",
  "aotAllowCodeFromDisk",
  "aotExplain",
  "aotHarden",
  "aotHugeHeap",
  "aotOrder",
  "aotRecordOrder",
  "compileInPlace",
  "compileInspector",
  "disallowCodeGenerationFromStrings",
  "explain",
  "obfuscate",
  "trim",
  "trimLocales",
] as const;

export const COMPILE_BUILD_FORMATS = ["cjs", "esm"] as const;
export type CompileBuildFormat = (typeof COMPILE_BUILD_FORMATS)[number];

export const COMPILE_BUILD_SOURCEMAPS = [
  "external",
  "inline",
  "linked",
  "none",
] as const;
export type CompileBuildSourcemap = (typeof COMPILE_BUILD_SOURCEMAPS)[number];

/** Input to {@link compileBuild}: {@link CompileBinaryOptions} minus raw argv, plus typed knobs. */
export interface CompileBuildRequest {
  readonly entrypoint: string;
  readonly outfile: string;
  readonly constants: BuildTarget | null;
  readonly extraDefines?: DefineMap;
  readonly compileTarget?: BunCompileTarget;
  /** Opt-in; `--minify`. */
  readonly minify?: boolean;
  /** Opt-in; `--bytecode`. Pair with `format: "esm"` when the entry uses top-level await. */
  readonly bytecode?: boolean;
  /** `--format`; omitted means Bun's default (esm, or cjs with bytecode). */
  readonly format?: CompileBuildFormat;
  /** `--sourcemap`; `external` writes `<outfile>.map` next to the binary. */
  readonly sourcemap?: CompileBuildSourcemap;
  /** Return the bundler metafile (summarized, sorted) in the report. Does not change the binary. */
  readonly metafile?: boolean;
  /** `bun:bundle` `feature()` flags to enable (`--feature`); emitted in ASCII order. */
  readonly features?: readonly string[];
  /** Call expressions to drop (`--drop`); emitted in ASCII order. */
  readonly drop?: readonly string[];
  /** Bundler plugins; programmatic-only (no CLI mirror). */
  readonly plugins?: readonly BunPlugin[];
}

export type UnsupportedCompileOptionCode =
  | "ERR_COMPILE_OPTION_UNKNOWN"
  | "ERR_COMPILE_OPTION_UPSTREAM_ONLY"
  | "ERR_COMPILE_OPTION_INVALID"
  | "ERR_COMPILE_OPTION_NO_CLI_MIRROR"
  | "ERR_COMPILE_RUNTIME_UNSUPPORTED";

/** A {@link CompileBuildRequest} key or value the pinned stable Bun cannot honor as asked. */
export class UnsupportedCompileOptionError extends Error {
  override readonly name = "UnsupportedCompileOptionError";
  constructor(
    readonly code: UnsupportedCompileOptionCode,
    readonly option: string,
    message: string,
  ) {
    super(`${code}: ${option}: ${message}`);
  }
}

/** `Bun.build({ compile })` reported failure (`success: false`) or wrote no executable. */
export class CompileBuildFailedError extends Error {
  override readonly name = "CompileBuildFailedError";
  readonly code = "ERR_COMPILE_BUILD_FAILED" as const;
  constructor(readonly logs: readonly string[]) {
    super(
      `ERR_COMPILE_BUILD_FAILED: Bun.build({ compile }) failed: ${logs.join("; ") || "no logs"}`,
    );
  }
}

const FEATURE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DROP_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

const FULL_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Throws unless `version` orders at or above {@link COMPILE_BUILD_MIN_BUN}. A range would reject
 * later canaries (`1.4.6-canary.1` fails `>=1.4.5`), and `Bun.semver.order` accepts a partial
 * `1.4` as newer, so the shape is validated first.
 */
export function assertCompileBuildRuntime(version: string = Bun.version): void {
  if (
    !FULL_SEMVER.test(version) ||
    Bun.semver.order(version, COMPILE_BUILD_MIN_BUN) < 0
  ) {
    throw new UnsupportedCompileOptionError(
      "ERR_COMPILE_RUNTIME_UNSUPPORTED",
      "Bun.version",
      `${version} does not satisfy >=${COMPILE_BUILD_MIN_BUN}`,
    );
  }
}

function sortedUniqueNames(
  option: "drop" | "features",
  values: readonly string[] | undefined,
  pattern: RegExp,
): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values)) {
    throw new UnsupportedCompileOptionError(
      "ERR_COMPILE_OPTION_INVALID",
      option,
      "expected an array of names",
    );
  }
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || !pattern.test(value)) {
      throw new UnsupportedCompileOptionError(
        "ERR_COMPILE_OPTION_INVALID",
        option,
        `${JSON.stringify(value)} is not a valid name`,
      );
    }
    if (seen.has(value)) {
      throw new UnsupportedCompileOptionError(
        "ERR_COMPILE_OPTION_INVALID",
        option,
        `${JSON.stringify(value)} is listed more than once`,
      );
    }
    seen.add(value);
  }
  return [...seen].sort(compareAscii);
}

function assertOneOf(
  option: string,
  value: unknown,
  allowed: readonly string[],
): void {
  if (value !== undefined && !allowed.includes(value as string)) {
    throw new UnsupportedCompileOptionError(
      "ERR_COMPILE_OPTION_INVALID",
      option,
      `${JSON.stringify(value)} (expected ${allowed.join(" | ")})`,
    );
  }
}

function assertBooleanOption(option: string, value: unknown): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new UnsupportedCompileOptionError(
      "ERR_COMPILE_OPTION_INVALID",
      option,
      `expected a boolean, got ${typeof value}`,
    );
  }
}

/** A validated request with `features` / `drop` normalized to sorted unique arrays. */
export interface NormalizedCompileBuildRequest extends CompileBuildRequest {
  readonly features: readonly string[];
  readonly drop: readonly string[];
}

/**
 * Validate a request against the stable allow-list. Unknown and canary-only keys, bad targets,
 * formats, sourcemaps and names all fail loudly; nothing is dropped silently.
 */
export function normalizeCompileBuildRequest(
  request: CompileBuildRequest,
): NormalizedCompileBuildRequest {
  if (request === null || typeof request !== "object") {
    throw new UnsupportedCompileOptionError(
      "ERR_COMPILE_OPTION_INVALID",
      "request",
      "expected an options object",
    );
  }
  for (const key of Object.keys(request).sort(compareAscii)) {
    if ((UPSTREAM_ONLY_COMPILE_KEYS as readonly string[]).includes(key)) {
      throw new UnsupportedCompileOptionError(
        "ERR_COMPILE_OPTION_UPSTREAM_ONLY",
        key,
        `canary/upstream-only \`bun compile\` AOT option; not supported by stable Bun ${Bun.version}`,
      );
    }
    if (!(COMPILE_BUILD_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new UnsupportedCompileOptionError(
        "ERR_COMPILE_OPTION_UNKNOWN",
        key,
        `not in the compileBuild() allow-list (${COMPILE_BUILD_OPTION_KEYS.join(", ")})`,
      );
    }
  }
  assertPathArg("ERR_COMPILE_ENTRY_INVALID", "entrypoint", request.entrypoint);
  assertPathArg("ERR_COMPILE_OUTFILE_INVALID", "outfile", request.outfile);
  if (
    request.compileTarget !== undefined &&
    !isBunCompileTarget(request.compileTarget)
  ) {
    throw new CompileArgvError(
      "ERR_COMPILE_TARGET_INVALID",
      `compileTarget=${JSON.stringify(request.compileTarget)} (expected ${BUN_COMPILE_TARGETS.join(" | ")})`,
    );
  }
  assertBooleanOption("minify", request.minify);
  assertBooleanOption("bytecode", request.bytecode);
  assertBooleanOption("metafile", request.metafile);
  assertOneOf("format", request.format, COMPILE_BUILD_FORMATS);
  assertOneOf("sourcemap", request.sourcemap, COMPILE_BUILD_SOURCEMAPS);
  if (request.plugins !== undefined && !Array.isArray(request.plugins)) {
    throw new UnsupportedCompileOptionError(
      "ERR_COMPILE_OPTION_INVALID",
      "plugins",
      "expected an array of BunPlugin",
    );
  }
  return {
    ...request,
    features: sortedUniqueNames("features", request.features, FEATURE_NAME),
    drop: sortedUniqueNames("drop", request.drop, DROP_NAME),
  };
}

/**
 * The exact `Bun.BuildConfig` {@link compileBuild} runs: lockdown `execArgv`, `.env` / bunfig
 * autoload off, registry defines, sorted `features` / `drop`, `throw: false` (failures surface as
 * {@link CompileBuildFailedError}).
 */
export function compileBuildConfig(
  request: CompileBuildRequest,
): Bun.BuildConfig {
  const req = normalizeCompileBuildRequest(request);
  const compile: Bun.CompileBuildOptions = {
    outfile: req.outfile,
    execArgv: [STRING_CODEGEN_LOCKDOWN],
    autoloadDotenv: false,
    autoloadBunfig: false,
    ...(req.compileTarget === undefined ? {} : { target: req.compileTarget }),
  };
  return {
    entrypoints: [req.entrypoint],
    compile,
    define: { ...compileDefines(req) },
    throw: false,
    ...(req.minify === undefined ? {} : { minify: req.minify }),
    ...(req.bytecode === undefined ? {} : { bytecode: req.bytecode }),
    ...(req.format === undefined ? {} : { format: req.format }),
    ...(req.sourcemap === undefined ? {} : { sourcemap: req.sourcemap }),
    ...(req.metafile === undefined ? {} : { metafile: req.metafile }),
    ...(req.features.length === 0 ? {} : { features: [...req.features] }),
    ...(req.drop.length === 0 ? {} : { drop: [...req.drop] }),
    ...(req.plugins === undefined ? {} : { plugins: [...req.plugins] }),
  };
}

/** The `bun build` flags (beyond {@link compileArgv}'s contract) a request mirrors to, in order. */
export function compileBuildExtraArgs(request: CompileBuildRequest): string[] {
  const req = normalizeCompileBuildRequest(request);
  if (req.plugins !== undefined && req.plugins.length > 0) {
    throw new UnsupportedCompileOptionError(
      "ERR_COMPILE_OPTION_NO_CLI_MIRROR",
      "plugins",
      "bun build has no CLI flag for plugins; use compileBuild()",
    );
  }
  return [
    ...(req.minify === true ? ["--minify"] : []),
    ...(req.bytecode === true ? ["--bytecode"] : []),
    ...(req.format === undefined ? [] : [`--format=${req.format}`]),
    ...(req.sourcemap === undefined || req.sourcemap === "none"
      ? []
      : [`--sourcemap=${req.sourcemap}`]),
    ...req.features.map((f) => `--feature=${f}`),
    ...req.drop.map((d) => `--drop=${d}`),
  ];
}

/** {@link compileArgv} for the same request: the CLI mirror of {@link compileBuild}. */
export function compileBuildArgv(request: CompileBuildRequest): string[] {
  const req = normalizeCompileBuildRequest(request);
  return compileArgv({
    entrypoint: req.entrypoint,
    outfile: req.outfile,
    constants: req.constants,
    ...(req.extraDefines === undefined
      ? {}
      : { extraDefines: req.extraDefines }),
    ...(req.compileTarget === undefined
      ? {}
      : { compileTarget: req.compileTarget }),
    extraArgs: compileBuildExtraArgs(req),
  });
}

/** One metafile row: a path and its byte count. */
export interface CompileMetafileEntry {
  readonly bytes: number;
  readonly path: string;
}

/** `metafile` reduced to sorted `{ path, bytes }` rows and totals (stable across runs). */
export interface CompileMetafileSummary {
  readonly inputBytes: number;
  readonly inputs: readonly CompileMetafileEntry[];
  readonly outputBytes: number;
  readonly outputs: readonly CompileMetafileEntry[];
}

/** Sort `metafile.inputs` / `outputs` by path (ASCII) and total their bytes. */
export function summarizeMetafile(
  metafile: Bun.BuildMetafile,
): CompileMetafileSummary {
  const rows = (record: Record<string, { bytes: number }>) =>
    Object.keys(record)
      .sort(compareAscii)
      .map((path) => ({ bytes: record[path]!.bytes, path }));
  const inputs = rows(metafile.inputs);
  const outputs = rows(metafile.outputs);
  const total = (list: readonly CompileMetafileEntry[]) =>
    list.reduce((sum, row) => sum + row.bytes, 0);
  return {
    inputBytes: total(inputs),
    inputs,
    outputBytes: total(outputs),
    outputs,
  };
}

/** Plain data behind a {@link CompileBuildReport}. */
export interface CompileBuildReportData {
  /** `bun build` argv mirror (without the executable), or `null` when plugins have no mirror. */
  readonly argv: readonly string[] | null;
  readonly binaryBytes: number;
  readonly bunVersion: string;
  /** Explicit compile target, or `host:<platform>-<arch>` when none was requested. */
  readonly compileTarget: string;
  readonly durationMs: number;
  readonly entrypoint: string;
  /** Flags in effect (contract + request), in ASCII order. */
  readonly flags: readonly string[];
  /** JS payload bytes embedded in the executable (entry-point artifact), not the file size. */
  readonly jsPayloadBytes: number;
  readonly metafile: CompileMetafileSummary | null;
  readonly outfile: string;
  readonly sha256: string;
}

/** Options for {@link formatCompileBuildReport}; `colors` defaults to `Bun.enableANSIColors`. */
export interface CompileBuildReportFormatOptions {
  readonly colors?: boolean;
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${bytes} B (${(bytes / (1024 * 1024)).toFixed(1)} MiB)`
    : `${bytes} B`;
}

/** Human-readable summary; zero ANSI escapes unless colors are on. */
export function formatCompileBuildReport(
  report: CompileBuildReportData,
  opts: CompileBuildReportFormatOptions = {},
): string {
  const colors = opts.colors ?? Bun.enableANSIColors;
  const paint = (hex: string, text: string): string => {
    if (!colors) return text;
    const open = Bun.color(hex, "ansi-16m");
    return open === null ? text : `${open}${text}\x1b[0m`;
  };
  const label = (name: string) => paint("#8a8f98", name.padEnd(9));
  const rows: string[] = [
    `${paint("#4fb3ff", "CompileBuildReport")} ${report.entrypoint} -> ${report.outfile}`,
    `  ${label("target")} ${report.compileTarget} (bun ${report.bunVersion})`,
    `  ${label("binary")} ${formatBytes(report.binaryBytes)}`,
    `  ${label("js")} ${formatBytes(report.jsPayloadBytes)}`,
    `  ${label("sha256")} ${paint("#7ee787", report.sha256)}`,
    `  ${label("duration")} ${report.durationMs.toFixed(1)} ms`,
    `  ${label("flags")} ${[...report.flags].sort(compareAscii).join(" ") || "(none)"}`,
  ];
  if (report.metafile !== null) {
    rows.push(
      `  ${label("metafile")} ${report.metafile.inputs.length} input(s), ${report.metafile.inputBytes} B in, ${report.metafile.outputBytes} B out`,
    );
  }
  return rows.join("\n");
}

/** Result of {@link compileBuild}; `console.log` / `Bun.inspect` print the readable summary. */
export class CompileBuildReport implements CompileBuildReportData {
  readonly argv: readonly string[] | null;
  readonly binaryBytes: number;
  readonly bunVersion: string;
  readonly compileTarget: string;
  readonly durationMs: number;
  readonly entrypoint: string;
  readonly flags: readonly string[];
  readonly jsPayloadBytes: number;
  readonly metafile: CompileMetafileSummary | null;
  readonly outfile: string;
  readonly sha256: string;

  constructor(data: CompileBuildReportData) {
    this.argv = data.argv === null ? null : Object.freeze([...data.argv]);
    this.binaryBytes = data.binaryBytes;
    this.bunVersion = data.bunVersion;
    this.compileTarget = data.compileTarget;
    this.durationMs = data.durationMs;
    this.entrypoint = data.entrypoint;
    this.flags = Object.freeze([...data.flags].sort(compareAscii));
    this.jsPayloadBytes = data.jsPayloadBytes;
    this.metafile = data.metafile;
    this.outfile = data.outfile;
    this.sha256 = data.sha256;
  }

  /** Plain data with keys in ASCII order at every depth. */
  toJSON(): CompileBuildReportData {
    return sortObjectKeys({
      argv: this.argv,
      binaryBytes: this.binaryBytes,
      bunVersion: this.bunVersion,
      compileTarget: this.compileTarget,
      durationMs: this.durationMs,
      entrypoint: this.entrypoint,
      flags: this.flags,
      jsPayloadBytes: this.jsPayloadBytes,
      metafile: this.metafile,
      outfile: this.outfile,
      sha256: this.sha256,
    });
  }

  [Bun.inspect.custom](
    _depth: number,
    options: { readonly colors?: boolean } | undefined,
  ): string {
    return formatCompileBuildReport(this, {
      colors: options?.colors ?? Bun.enableANSIColors,
    });
  }
}

/** sha256 (hex) of a file on disk. */
export async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(await Bun.file(path).arrayBuffer());
  return hasher.digest("hex");
}

/**
 * Compile `request` with `Bun.build({ compile })` under the {@link compileArgv} contract and
 * report what was produced. Fails loudly: {@link UnsupportedCompileOptionError} before building,
 * {@link CompileBuildFailedError} when Bun reports failure or no executable is written.
 */
export async function compileBuild(
  request: CompileBuildRequest,
): Promise<CompileBuildReport> {
  assertCompileBuildRuntime();
  const req = normalizeCompileBuildRequest(request);
  const config = compileBuildConfig(req);
  const hasPlugins = req.plugins !== undefined && req.plugins.length > 0;
  const started = Bun.nanoseconds();
  const output = await Bun.build(config);
  const durationMs = (Bun.nanoseconds() - started) / 1e6;
  if (!output.success) {
    throw new CompileBuildFailedError(output.logs.map((log) => log.message));
  }
  const outPath = resolve(req.outfile);
  const binary = Bun.file(outPath);
  if (!(await binary.exists()) || binary.size === 0) {
    throw new CompileBuildFailedError([`no executable written at ${outPath}`]);
  }
  const entry = output.outputs.find((a) => a.kind === "entry-point");
  return new CompileBuildReport({
    argv: hasPlugins ? null : compileBuildArgv(req),
    binaryBytes: binary.size,
    bunVersion: Bun.version,
    compileTarget:
      req.compileTarget ?? `host:${process.platform}-${process.arch}`,
    durationMs,
    entrypoint: req.entrypoint,
    flags: [
      ...COMPILE_LOCKDOWN_ARGV,
      ...COMPILE_NO_AUTOLOAD_ARGV,
      ...(hasPlugins ? [] : compileBuildExtraArgs(req)),
      ...(hasPlugins
        ? [`plugins:${req.plugins!.map((p) => p.name).join(",")}`]
        : []),
    ],
    jsPayloadBytes: entry?.size ?? 0,
    metafile:
      output.metafile === undefined ? null : summarizeMetafile(output.metafile),
    outfile: outPath,
    sha256: await sha256File(outPath),
  });
}
