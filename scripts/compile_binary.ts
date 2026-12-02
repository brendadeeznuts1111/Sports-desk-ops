#!/usr/bin/env bun
/**
 * @file scripts/compile_binary.ts
 * @description Compile one standalone executable through the shared `lib/bun_compile.ts` argv
 * contract (string-codegen lockdown + registered `--define` constants), then optionally verify
 * its macOS code signature with `lib/macos_codesign.ts`.
 *
 *   bun run scripts/compile_binary.ts --entry <path> --out <path>
 *     [--constants prod|dev|test|none] [--compile-target bun-darwin-arm64|...]
 *     [--verify-signature local|release] [-- <extra bun build args>]
 *
 * `--verify-signature` on a host that is not macOS, or for a non-darwin `--compile-target`, is an
 * error rather than a skipped check. Exit 2 = usage/contract error, otherwise the failing step's
 * exit code (1 for signature failures).
 */

import { parseArgs } from "node:util";
import { assertBuildTarget, type BuildTarget } from "../lib/build_constants.ts";
import {
  BUN_COMPILE_TARGETS,
  bunAdhocSignsOutput,
  type CompileBinaryOptions,
  compileBinary,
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

export interface CompileBinaryCli {
  readonly compile: CompileBinaryOptions;
  readonly signaturePolicy: MacosSignaturePolicy | null;
}

const USAGE =
  "usage: bun run scripts/compile_binary.ts --entry <path> --out <path> [--constants prod|dev|test|none] [--compile-target <bun-os-arch>] [--verify-signature local|release] [-- <extra bun build args>]";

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
    const { outfile } = await compileBinary(parsed.compile);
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
    if (err instanceof MacosSignatureError) {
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
