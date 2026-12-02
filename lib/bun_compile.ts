/**
 * @file lib/bun_compile.ts
 * @description The single argv contract for `bun build --compile` standalone executables.
 *
 * Every compiled binary in this repo (the token-watch build, `points:shadow-price:build`, ad-hoc
 * `scripts/compile_binary.ts` runs) is assembled here, so:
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
 */

import type { ReadableSyncSubprocess } from "bun";
import {
  type BuildTarget,
  buildConstantDefines,
  type DefineMap,
  defineFlags,
  mergeDefineMaps,
} from "./build_constants.ts";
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

/** Result of one injectable command run (`Bun.spawnSync` by default). */
export interface CommandRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (
  argv: readonly string[],
) => CommandRunResult | Promise<CommandRunResult>;

export const spawnCommandRunner: CommandRunner = (argv) => {
  const proc: ReadableSyncSubprocess = Bun.spawnSync([...argv], {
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
