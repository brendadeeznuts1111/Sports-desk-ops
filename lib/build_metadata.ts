/**
 * @file lib/build_metadata.ts
 * @description Release metadata a compiled executable reports from `--version` and
 * `--version --json`.
 *
 * `scripts/build_signed.ts` inlines the four `__BUILD_*__` identifiers with
 * `--define=NAME:JSON` tokens built by `BuildMetadataDefines` in `lib/build_constants.ts` (the one
 * registry; `tests/build_constants_registry.test.ts` keeps both sides in sync). In an unbundled
 * `bun run` the identifiers are undeclared, so every read is behind a `typeof` guard and the
 * metadata falls back to an explicit development stamp instead of throwing.
 *
 * Only the 8-char prefix of the signing thumbprint is ever compiled in; the full SHA-1 stays in
 * the keychain of the machine that signed the build.
 */

import { canonicalJsonStringify } from "./canonical_json.ts";

declare const __BUILD_VERSION__: string;
declare const __BUILD_GIT_SHA__: string;
declare const __BUILD_TIME_ISO__: string;
declare const __BUILD_SIGNED_ID__: string;

export interface BuildMetadataInfo {
  readonly version: string;
  /** Full 40-hex commit, or `unknown` in an unbundled run. */
  readonly gitSha: string;
  /** ISO-8601 build instant, or `null` in an unbundled run. */
  readonly builtAt: string | null;
  /** True when the executable was compiled by the signed build pipeline. */
  readonly signed: boolean;
  /** 8 uppercase hex chars of the signing thumbprint, or `null` when unsigned. */
  readonly signingThumbprintPrefix: string | null;
  readonly bunVersion: string;
  readonly platform: string;
}

/** Raw identifier values; `undefined` where the bundler did not inline one. */
export interface BuildMetadataSource {
  readonly version?: string;
  readonly gitSha?: string;
  readonly builtAt?: string;
  readonly signedId?: string;
}

export class BuildMetadata {
  static readonly DEV_VERSION = "0.0.0-dev";
  static readonly UNKNOWN_SHA = "unknown";
  static readonly THUMBPRINT_PREFIX_LENGTH = 8;

  /** The identifiers as inlined by the bundler (each guarded: undeclared in `bun run`). */
  static compiledSource(): BuildMetadataSource {
    return {
      ...(typeof __BUILD_VERSION__ === "undefined"
        ? {}
        : { version: __BUILD_VERSION__ }),
      ...(typeof __BUILD_GIT_SHA__ === "undefined"
        ? {}
        : { gitSha: __BUILD_GIT_SHA__ }),
      ...(typeof __BUILD_TIME_ISO__ === "undefined"
        ? {}
        : { builtAt: __BUILD_TIME_ISO__ }),
      ...(typeof __BUILD_SIGNED_ID__ === "undefined"
        ? {}
        : { signedId: __BUILD_SIGNED_ID__ }),
    };
  }

  /** Normalize a source into the reported shape; anything malformed reads as unsigned. */
  static from(
    source: BuildMetadataSource,
    runtime: { readonly bunVersion: string; readonly platform: string } = {
      bunVersion: Bun.version,
      platform: `${process.platform}/${process.arch}`,
    },
  ): BuildMetadataInfo {
    const prefix =
      source.signedId !== undefined && /^[0-9A-F]{8}$/.test(source.signedId)
        ? source.signedId
        : null;
    return {
      version: source.version ?? BuildMetadata.DEV_VERSION,
      gitSha: source.gitSha ?? BuildMetadata.UNKNOWN_SHA,
      builtAt: source.builtAt ?? null,
      signed: prefix !== null,
      signingThumbprintPrefix: prefix,
      bunVersion: runtime.bunVersion,
      platform: runtime.platform,
    };
  }

  static get(): BuildMetadataInfo {
    return BuildMetadata.from(BuildMetadata.compiledSource());
  }

  /** One line: `<version> (git <sha7>, built <iso|unknown>, signed <prefix>|unsigned)`. */
  static formatText(meta: BuildMetadataInfo): string {
    const sha =
      meta.gitSha === BuildMetadata.UNKNOWN_SHA
        ? meta.gitSha
        : meta.gitSha.slice(0, 7);
    const signing =
      meta.signingThumbprintPrefix === null
        ? "unsigned"
        : `signed ${meta.signingThumbprintPrefix}`;
    return `${meta.version} (git ${sha}, built ${meta.builtAt ?? "unknown"}, ${signing})`;
  }

  /** Single-line JSON with keys in ASCII order, so `--version --json` is byte-stable. */
  static formatJson(meta: BuildMetadataInfo): string {
    return canonicalJsonStringify(meta);
  }

  /**
   * The `--version` output for `argv` (`process.argv.slice(2)`), or `null` when argv is not a
   * version request. Only `--version` and `--version --json` (either order) qualify, so no
   * existing subcommand or flag changes meaning.
   */
  static versionOutput(
    argv: readonly string[],
    meta: BuildMetadataInfo = BuildMetadata.get(),
  ): string | null {
    if (!argv.includes("--version")) return null;
    if (argv.length === 1) return BuildMetadata.formatText(meta);
    if (argv.length === 2 && argv.includes("--json"))
      return BuildMetadata.formatJson(meta);
    return null;
  }
}

/** Metadata compiled into this executable (development stamp in an unbundled run). */
export function getBuildMetadata(): BuildMetadataInfo {
  return BuildMetadata.get();
}
