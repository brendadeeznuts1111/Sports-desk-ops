/**
 * @file lib/bun_compile.ts
 * @description The single argv contract for `bun build --compile` standalone executables.
 *
 * Every compiled binary in this repo (the token-watch build, `points:shadow-price:build`, ad-hoc
 * `scripts/compile_binary.ts` runs) is assembled here, so:
 *   - the string-codegen lockdown (`--compile-exec-argv=--disallow-code-generation-from-strings=strict`)
 *     is always baked in. A compiled binary ignores that flag at runtime and forwards it to the
 *     app as an argument, so only the build-time form hardens the executable;
 *   - compile-time constants come from `lib/build_constants.ts` as `--define=NAME:JSON` tokens
 *     (never hand-written), so the compiled CLI inlines the same `NODE_ENV` a `prod` bundle does;
 *   - `--target` is an allow-listed `bun-<os>-<arch>` triple, never free text;
 *   - argv is an array in a fixed order and no shell string is ever built.
 *
 * Anything that would undo one of those (a second `--compile-exec-argv`, a raw `--define`, a
 * second `--outfile`) is refused with {@link CompileArgvError} instead of being passed through.
 */

import {
  type BuildTarget,
  buildConstantDefines,
  type DefineMap,
  defineFlags,
  mergeDefineMaps,
} from "./build_constants.ts";

/** Runtime flag the compiled executable must always run with. */
export const STRING_CODEGEN_LOCKDOWN =
  "--disallow-code-generation-from-strings=strict";

/** The build-time flag that bakes {@link STRING_CODEGEN_LOCKDOWN} into the executable. */
export const COMPILE_LOCKDOWN_ARGV: readonly string[] = Object.freeze([
  `--compile-exec-argv=${STRING_CODEGEN_LOCKDOWN}`,
]);

/** Cross-compile targets `bun build --compile --target` accepts and this repo ships. */
export const BUN_COMPILE_TARGETS = [
  "bun-darwin-arm64",
  "bun-darwin-x64",
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-linux-x64-musl",
  "bun-linux-arm64-musl",
  "bun-windows-x64",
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
  "--define",
  "-d",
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

/** The define map a compile inlines (empty for `constants: null`). */
export function compileDefines(options: CompileBinaryOptions): DefineMap {
  const base =
    options.constants === null ? {} : buildConstantDefines(options.constants);
  return mergeDefineMaps(base, options.extraDefines ?? {});
}

/**
 * The exact `bun build` argv (without the `bun` executable itself):
 * `build <entry> --compile <lockdown> [--target=T] [--define=...] [extra...] --outfile <out>`.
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
  const proc = Bun.spawnSync([...argv], { stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout?.toString() ?? "",
    stderr: proc.stderr?.toString() ?? "",
  };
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
