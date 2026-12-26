#!/usr/bin/env bun
/**
 * @file scripts/capture/preflight.ts
 * @description Resolve and handshake the capture target before a run.
 *
 *   bun run capture:preflight
 *   bun run capture:preflight --host www.fantasy402.com --json
 *   bun run capture:preflight --live
 *
 * Egress: the default run is fail-closed offline (zero DNS/TLS/network hits)
 * and reports `offline_egress_disabled`. Pass `--live` to opt into real DNS
 * and TLS through `EffectBunDns.makePlatformLayer(..., { mode: "live" })`.
 * The program runs under `BunRuntime.runMain` only when this file is the
 * entry point, so tests can import the parser and runner directly.
 */

import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  hasFlag,
  flagValue,
  parseCliArgs,
  printHelp,
  wantsHelp,
} from "../../lib/cli_args.ts";
import {
  EffectBunDns,
  type PlatformLayerMode,
  ResolverTag,
} from "../../lib/effect_bun_dns.ts";
import { formatPreflight, preflight } from "../../lib/preflight.ts";

const HELP = `
capture:preflight — DNS and TLS check for a capture target

Options:
  --host <name>      Target host (default: fantasy402.com)
  --port <n>         Port (default: 443)
  --timeout-ms <ms>  Handshake timeout (default: 10000)
  --json             Print the full result
  --live             Opt into real DNS and TLS egress (default: offline)
  -h, --help         This text

Examples:
  bun run capture:preflight
  bun run capture:preflight --host www.fantasy402.com
  bun run capture:preflight --json
  bun run capture:preflight --live

Exit codes: 0 reachable, 1 DNS or TLS failure (including offline mode), 2 usage.
`.trim();

/** Parsed `capture:preflight` arguments. */
export interface CapturePreflightArgs {
  readonly help: boolean;
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly json: boolean;
  /** `"live"` only when `--live` is present; otherwise `"offline"`. */
  readonly mode: PlatformLayerMode;
}

/** Optional injection and output hooks for {@link CapturePreflightCli.run}. */
export interface CapturePreflightRunOptions {
  /**
   * Hermetic resolver layer created by `TestResolver(...)`. Any other layer
   * is ignored by `lib/preflight.ts` unless `--live` selected live mode.
   */
  readonly resolver?: Layer.Layer<ResolverTag> | undefined;
  readonly stdout?: ((text: string) => void) | undefined;
  readonly stderr?: ((text: string) => void) | undefined;
  /**
   * Records a nonzero exit code for {@link CapturePreflightCli.program}.
   * Defaults to assigning `process.exitCode`; tests inject a recorder so
   * they never mutate the test runner's `process.exitCode`.
   */
  readonly setExitCode?: ((code: number) => void) | undefined;
}

/** Static helpers for the `capture:preflight` CLI. */
export class CapturePreflightCli {
  /** Parses argv. `--live` is the only way to select `mode: "live"`. */
  static parse(argv: readonly string[]): CapturePreflightArgs {
    const parsed = parseCliArgs(argv, {
      valueFlags: ["--host", "--port", "--timeout-ms"],
    });
    return {
      help: wantsHelp(parsed),
      host: flagValue(parsed, "--host", "fantasy402.com"),
      port: Number(flagValue(parsed, "--port", "443")) || 443,
      timeoutMs: Number(flagValue(parsed, "--timeout-ms", "10000")) || 10_000,
      json: hasFlag(parsed, "--json"),
      mode: hasFlag(parsed, "--live") ? "live" : "offline",
    };
  }

  /**
   * Runs one preflight and returns the process exit code (0 ok, 1 failure).
   * The platform layer comes from `EffectBunDns.makePlatformLayer`, which
   * stays fail-closed offline unless `--live` was passed.
   */
  static async run(
    argv: readonly string[],
    options: CapturePreflightRunOptions = {},
  ): Promise<number> {
    const args = CapturePreflightCli.parse(argv);
    if (args.help) {
      printHelp(HELP);
      return 0;
    }
    const stdout = options.stdout ?? ((text: string) => console.log(text));
    const stderr = options.stderr ?? ((text: string) => console.error(text));

    const platform = EffectBunDns.makePlatformLayer(
      options.resolver ?? Layer.empty,
      { mode: args.mode },
    );

    const result = await Effect.runPromise(
      Effect.promise(() =>
        preflight(args.host, {
          port: args.port,
          timeoutMs: args.timeoutMs,
          mode: args.mode,
          ...(options.resolver !== undefined
            ? { resolver: options.resolver }
            : {}),
        }),
      ).pipe(Effect.provide(platform)),
    );

    if (args.json) {
      stdout(JSON.stringify(result, null, 2));
    } else {
      stdout(formatPreflight(result));
    }

    if (!result.ok) {
      stderr("  bun run capture:preflight --host fantasy402.com");
      return 1;
    }
    return 0;
  }

  /**
   * Effect entry point for `BunRuntime.runMain`. A nonzero exit code is
   * stored on `process.exitCode` so the existing exit-code contract holds.
   */
  static program(
    argv: readonly string[],
    options: CapturePreflightRunOptions = {},
  ): Effect.Effect<void> {
    return Effect.promise(() => CapturePreflightCli.run(argv, options)).pipe(
      Effect.map((code) => {
        if (code === 0) return;
        const setExitCode =
          options.setExitCode ??
          ((next: number) => {
            process.exitCode = next;
          });
        setExitCode(code);
      }),
    );
  }
}

if (import.meta.main) {
  BunRuntime.runMain(CapturePreflightCli.program(process.argv.slice(2)));
}
