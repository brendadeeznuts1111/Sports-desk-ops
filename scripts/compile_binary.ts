#!/usr/bin/env bun
/**
 * @file scripts/compile_binary.ts
 * @description The one compile entrypoint (`bun run build:compile`). Every standalone executable
 * in this repo is built here, through the shared `lib/bun_compile.ts` contract (string-codegen
 * lockdown, autoload off, allow-listed `--target`, registered `--define` constants), then
 * optionally signature-checked with `lib/macos_codesign.ts`.
 *
 *   bun run build:compile --entry <path> --out <path>
 *     [--constants prod|dev|test|none] [--compile-target bun-darwin-arm64|...]
 *     [--engine cli|build] [--verify-signature local|release] [-- <extra bun build args>]
 *
 * Engines:
 *   - `cli` (default): spawns `bun build --compile` with {@link compileArgv}'s exact argv
 *     (pass-through args after `--` allowed, e.g. `--metafile-md=...`).
 *   - `build`: the typed `compileBuild()` over `Bun.build({ compile })`; prints the sorted
 *     `CompileBuildReport` to stderr. Typed options only, so args after `--` are refused.
 *
 * Presets that used to be separate CLIs:
 *   - token-watch (formerly its own build CLI): `--constants none`, which keeps the argv
 *     byte-identical to the measured token-watch contract ({@link tokenWatchBuildArgs}).
 *     Measured 2026-11-18 on Bun 1.4.4+38afee6c8: a compiled binary ignores a runtime
 *     `--disallow-code-generation-from-strings=strict` and forwards it to the app as an argument,
 *     so only the build-time `--compile-exec-argv` lockdown hardens the executable (the binary
 *     then throws `EvalError` for string code generation).
 *   - shadow-price (`points:shadow-price:build` / `:analyze` in package.json): prod constants,
 *     plus `-- --metafile-md=<path>` for the analyze variant.
 *
 * `--verify-signature` on a host that is not macOS, or for a non-darwin `--compile-target`, is an
 * error rather than a skipped check. Exit 2 = usage/contract error, otherwise the failing step's
 * exit code (1 for signature failures).
 */

import { parseArgs } from "node:util";
import type { ReadableSyncSubprocess } from "bun";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { assertBuildTarget, type BuildTarget } from "../lib/build_constants.ts";
import {
  BUN_COMPILE_TARGETS,
  bunAdhocSignsOutput,
  COMPILE_LOCKDOWN_ARGV,
  compileArgv,
  type CompileBinaryOptions,
  compileBinary,
  compileBuild,
  CompileBuildFailedError,
  CompileFailedError,
  compilesForDarwin,
  isBunCompileTarget,
} from "../lib/bun_compile.ts";
import {
  LOCAL_COMPILE_SIGNATURE_POLICY,
  MacosSignatureError,
  type MacosSignaturePolicy,
  RELEASE_SIGNATURE_POLICY,
  verifyMacosSignature,
} from "../lib/macos_codesign.ts";
import { SpawnOutput } from "../lib/spawn_output.ts";

// ---------------------------------------------------------------------------------------------
// Token-watch preset (folded in from the former standalone token-watch build CLI).
// ---------------------------------------------------------------------------------------------

/**
 * The build-time flag that hardens the standalone executable against string codegen (owned by
 * `lib/bun_compile.ts`, the shared compile argv contract).
 */
export const TOKEN_WATCH_LOCKDOWN_ARGV: readonly string[] =
  COMPILE_LOCKDOWN_ARGV;

export interface TokenWatchBuildOptions {
  readonly entrypoint: string;
  readonly outfile: string;
  readonly extraArgs?: readonly string[];
}

/** The exact `bun build` argv for a hardened token-watch binary (arrays only, no shell string). */
export function tokenWatchBuildArgs(options: TokenWatchBuildOptions): string[] {
  // `constants: null` keeps this argv byte-identical to the measured token-watch contract;
  // reserved flags in `extraArgs` (a second lockdown, `--define`, `--outfile`) throw.
  return compileArgv({
    entrypoint: options.entrypoint,
    outfile: options.outfile,
    constants: null,
    ...(options.extraArgs === undefined
      ? {}
      : { extraArgs: options.extraArgs }),
  });
}

/** Injectable build step result; the default runner is `spawnSyncBounded`. */
export interface TokenWatchRunResult {
  readonly exitCode: number;
  readonly stderr: string;
}

export type TokenWatchBuildResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly exitCode: number; readonly stderr: string };

type TokenWatchRunner = (argv: readonly string[]) => TokenWatchRunResult;

const defaultTokenWatchRun: TokenWatchRunner = (argv) => {
  const proc: ReadableSyncSubprocess = spawnSyncBounded(
    [process.execPath, ...argv],
    { stdout: "pipe", stderr: "pipe" },
  );
  const { exitCode, stderr } = SpawnOutput.fromSync(proc);
  return { exitCode, stderr };
};

/**
 * Build one hardened token-watch binary. `run` is injectable so the failure path is testable
 * without a real build.
 */
export function buildTokenWatch(
  options: TokenWatchBuildOptions,
  run: TokenWatchRunner = defaultTokenWatchRun,
): TokenWatchBuildResult {
  const result = run(tokenWatchBuildArgs(options));
  if (result.exitCode === 0) return { ok: true };
  return {
    ok: false,
    exitCode: result.exitCode,
    stderr: result.stderr,
  };
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

/** `cli` spawns `bun build --compile`; `build` runs the typed `compileBuild()`. */
export const COMPILE_ENGINES = ["cli", "build"] as const;
export type CompileEngine = (typeof COMPILE_ENGINES)[number];

export interface CompileBinaryCli {
  readonly compile: CompileBinaryOptions;
  readonly engine: CompileEngine;
  readonly signaturePolicy: MacosSignaturePolicy | null;
}

const USAGE =
  "usage: bun run build:compile --entry <path> --out <path> [--constants prod|dev|test|none] [--compile-target <bun-os-arch>] [--engine cli|build] [--verify-signature local|release] [-- <extra bun build args>]";

/** Parse CLI argv into compile options; returns an error string for any usage problem. */
export function parseCompileBinaryCli(
  argv: readonly string[],
  hostPlatform: NodeJS.Platform = process.platform,
  host: {
    readonly arch: NodeJS.Architecture;
    readonly env?: Record<string, string | undefined>;
  } = { arch: process.arch, env: Bun.env },
): CompileBinaryCli | string {
  const dashDash = argv.indexOf("--");
  const own = dashDash < 0 ? argv : argv.slice(0, dashDash);
  const extraArgs = dashDash < 0 ? [] : argv.slice(dashDash + 1);
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...own],
      options: {
        entry: { type: "string" },
        out: { type: "string" },
        constants: { type: "string", default: "prod" },
        "compile-target": { type: "string" },
        engine: { type: "string", default: "cli" },
        "verify-signature": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  const entry = values["entry"];
  const out = values["out"];
  if (typeof entry !== "string") return "missing required --entry <path>";
  if (typeof out !== "string") return "missing required --out <path>";

  const rawConstants = values["constants"];
  let constants: BuildTarget | null;
  if (rawConstants === "none") constants = null;
  else {
    try {
      constants = assertBuildTarget(rawConstants, "--constants");
    } catch (err) {
      return (err as Error).message;
    }
  }

  const rawTarget = values["compile-target"];
  if (rawTarget !== undefined && !isBunCompileTarget(rawTarget)) {
    return `--compile-target=${String(rawTarget)} (expected ${BUN_COMPILE_TARGETS.join(" | ")})`;
  }

  const rawEngine = values["engine"];
  if (rawEngine !== "cli" && rawEngine !== "build") {
    return `--engine=${String(rawEngine)} (expected ${COMPILE_ENGINES.join(" | ")})`;
  }
  if (rawEngine === "build" && extraArgs.length > 0) {
    return "--engine build takes typed options only; drop the args after -- (or use --engine cli)";
  }

  const rawPolicy = values["verify-signature"];
  let signaturePolicy: MacosSignaturePolicy | null = null;
  if (rawPolicy !== undefined) {
    if (rawPolicy === "local") signaturePolicy = LOCAL_COMPILE_SIGNATURE_POLICY;
    else if (rawPolicy === "release")
      signaturePolicy = RELEASE_SIGNATURE_POLICY;
    else
      return `--verify-signature=${String(rawPolicy)} (expected local | release)`;
    if (hostPlatform !== "darwin") {
      return `--verify-signature needs a macOS host (codesign); host is ${hostPlatform}`;
    }
    if (!compilesForDarwin(rawTarget, hostPlatform)) {
      return `--verify-signature needs a darwin binary; --compile-target=${String(rawTarget)}`;
    }
    if (
      rawPolicy === "local" &&
      !bunAdhocSignsOutput(rawTarget, { platform: hostPlatform, ...host })
    ) {
      // Bun ad-hoc signs only arm64 Mach-O; x64 output keeps the Bun release binary's stale
      // signature (and an opted-out build none), so `codesign --verify` would always fail.
      // Re-sign it first and verify with `release`.
      return "--verify-signature local needs an output Bun ad-hoc signs (darwin arm64, BUN_NO_CODESIGN_MACHO_BINARY unset)";
    }
  }

  return {
    compile: {
      entrypoint: entry,
      outfile: out,
      constants,
      ...(rawTarget === undefined ? {} : { compileTarget: rawTarget }),
      ...(extraArgs.length === 0 ? {} : { extraArgs }),
    },
    engine: rawEngine,
    signaturePolicy,
  };
}

if (import.meta.main) {
  const parsed = parseCompileBinaryCli(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(`compile: ${parsed}`);
    console.error(USAGE);
    process.exit(2);
  }
  try {
    let outfile: string;
    if (parsed.engine === "build") {
      const { entrypoint, constants, compileTarget } = parsed.compile;
      const report = await compileBuild({
        entrypoint,
        outfile: parsed.compile.outfile,
        constants,
        ...(compileTarget === undefined ? {} : { compileTarget }),
      });
      console.error(report);
      outfile = report.outfile;
    } else {
      ({ outfile } = await compileBinary(parsed.compile));
    }
    if (parsed.signaturePolicy !== null) {
      const report = await verifyMacosSignature(
        outfile,
        parsed.signaturePolicy,
      );
      console.error(
        `compile: signature ok (${report.display.identifier}, flags=${report.display.flagsHex}, ${report.display.adhoc ? "ad-hoc" : (report.display.teamIdentifier ?? "no team")})`,
      );
    }
    console.log(outfile);
  } catch (err) {
    if (err instanceof CompileFailedError) {
      console.error(`compile: ${err.message}`);
      process.exit(err.exitCode);
    }
    if (
      err instanceof CompileBuildFailedError ||
      err instanceof MacosSignatureError
    ) {
      console.error(`compile: ${err.message}`);
      process.exit(1);
    }
    console.error(
      `compile: ${err instanceof Error ? err.message : String(err)}`,
    );
    console.error(USAGE);
    process.exit(2);
  }
}
