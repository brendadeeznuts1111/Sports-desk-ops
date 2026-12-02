/**
 * @file lib/macos_codesign.ts
 * @description Read-only, fail-closed verification of a compiled macOS executable's code signature.
 *
 * `bun build --compile` on macOS emits an ad-hoc signed Mach-O; a release build may be re-signed
 * with a Developer ID and the hardened runtime. This module only *verifies* - it never signs,
 * never selects an identity and never reads a keychain or certificate. It runs `codesign`
 * through an injectable {@link CommandRunner}, so every parse and policy path is unit-tested on
 * Linux CI with recorded output and no macOS binary.
 *
 * Checks, in order (the first failure throws {@link MacosSignatureError}):
 *   1. platform is darwin (`codesign` exists nowhere else)            ERR_CODESIGN_UNSUPPORTED_PLATFORM
 *   2. `codesign --verify --strict` exits 0                            ERR_CODESIGN_UNSIGNED / ERR_CODESIGN_VERIFY_FAILED
 *   3. `codesign --display --verbose=4` parses                         ERR_CODESIGN_PARSE
 *   4. ad-hoc signatures only when the policy allows them              ERR_CODESIGN_ADHOC_REJECTED
 *   5. hardened runtime flag when the policy requires it               ERR_CODESIGN_HARDENED_RUNTIME_MISSING
 *   6. identifier / team identifier match the policy                   ERR_CODESIGN_IDENTIFIER_MISMATCH / ERR_CODESIGN_TEAM_MISMATCH
 *   7. entitlements are a subset of the allow-list, each `true`        ERR_CODESIGN_ENTITLEMENTS_READ_FAILED / ERR_CODESIGN_ENTITLEMENT_FORBIDDEN
 */

import { type CommandRunner, spawnCommandRunner } from "./bun_compile.ts";
import { parsePlistDict, type PlistDict } from "./launchd_plist.ts";

export const CODESIGN_BIN = "/usr/bin/codesign";

/**
 * Entitlements a hardened-runtime Bun executable may carry: JavaScriptCore's JIT needs the first
 * three, and the last two let a compiled binary load the runtime's own dylibs. Anything else
 * (camera, network server, apple-events, ...) is not something a compiled CLI here should hold.
 */
export const BUN_RUNTIME_ENTITLEMENTS = [
  "com.apple.security.cs.allow-jit",
  "com.apple.security.cs.allow-unsigned-executable-memory",
  "com.apple.security.cs.disable-executable-page-protection",
  "com.apple.security.cs.allow-dyld-environment-variables",
  "com.apple.security.cs.disable-library-validation",
] as const;

export type MacosSignatureErrorCode =
  | "ERR_CODESIGN_UNSUPPORTED_PLATFORM"
  | "ERR_CODESIGN_PATH_INVALID"
  | "ERR_CODESIGN_UNSIGNED"
  | "ERR_CODESIGN_VERIFY_FAILED"
  | "ERR_CODESIGN_DISPLAY_FAILED"
  | "ERR_CODESIGN_PARSE"
  | "ERR_CODESIGN_ADHOC_REJECTED"
  | "ERR_CODESIGN_HARDENED_RUNTIME_MISSING"
  | "ERR_CODESIGN_IDENTIFIER_MISMATCH"
  | "ERR_CODESIGN_TEAM_MISMATCH"
  | "ERR_CODESIGN_ENTITLEMENTS_READ_FAILED"
  | "ERR_CODESIGN_ENTITLEMENT_FORBIDDEN";

export class MacosSignatureError extends Error {
  override readonly name = "MacosSignatureError";
  constructor(
    readonly code: MacosSignatureErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

function assertBinaryPath(binaryPath: string): void {
  if (
    typeof binaryPath !== "string" ||
    binaryPath.trim() === "" ||
    binaryPath.startsWith("-")
  ) {
    throw new MacosSignatureError(
      "ERR_CODESIGN_PATH_INVALID",
      `binaryPath=${JSON.stringify(binaryPath)}`,
    );
  }
}

/** `codesign --verify --strict --verbose=2 <path>`: exit 0 only for an intact signature. */
export function codesignVerifyArgv(binaryPath: string): string[] {
  assertBinaryPath(binaryPath);
  return [CODESIGN_BIN, "--verify", "--strict", "--verbose=2", binaryPath];
}

/** `codesign --display --verbose=4 <path>`: signature metadata (written to stderr). */
export function codesignDisplayArgv(binaryPath: string): string[] {
  assertBinaryPath(binaryPath);
  return [CODESIGN_BIN, "--display", "--verbose=4", binaryPath];
}

/** `codesign --display --entitlements - --xml <path>`: entitlements plist on stdout. */
export function codesignEntitlementsArgv(binaryPath: string): string[] {
  assertBinaryPath(binaryPath);
  return [
    CODESIGN_BIN,
    "--display",
    "--entitlements",
    "-",
    "--xml",
    binaryPath,
  ];
}

export interface CodesignDisplayInfo {
  readonly identifier: string;
  readonly format: string | null;
  /** `CodeDirectory ... flags=0x10000(runtime)` as hex and names. */
  readonly flagsHex: string;
  readonly flags: readonly string[];
  readonly adhoc: boolean;
  readonly hardenedRuntime: boolean;
  /** Certificate chain, leaf first; empty for ad-hoc. */
  readonly authorities: readonly string[];
  /** `null` when codesign prints `TeamIdentifier=not set`. */
  readonly teamIdentifier: string | null;
}

/** CS_RUNTIME (hardened runtime) and CS_ADHOC bits of the CodeDirectory flags word. */
const CS_ADHOC = 0x2;
const CS_RUNTIME = 0x10000;

/** Parse `codesign --display --verbose=4` output; missing core lines throw `ERR_CODESIGN_PARSE`. */
export function parseCodesignDisplay(raw: string): CodesignDisplayInfo {
  const lines = raw.split(/\r?\n/).map((l) => l.trim());
  const field = (key: string): string | null => {
    const line = lines.find((l) => l.startsWith(`${key}=`));
    return line === undefined ? null : line.slice(key.length + 1);
  };
  const identifier = field("Identifier");
  if (identifier === null || identifier === "") {
    throw new MacosSignatureError(
      "ERR_CODESIGN_PARSE",
      "no Identifier= line in codesign --display output",
    );
  }
  const cdLine = lines.find((l) => l.startsWith("CodeDirectory "));
  const flagsMatch =
    cdLine === undefined
      ? null
      : /\bflags=(0x[0-9a-fA-F]+)(?:\(([^)]*)\))?/.exec(cdLine);
  if (flagsMatch === null || flagsMatch[1] === undefined) {
    throw new MacosSignatureError(
      "ERR_CODESIGN_PARSE",
      "no CodeDirectory flags=0x... in codesign --display output",
    );
  }
  const flagsHex = flagsMatch[1].toLowerCase();
  const bits = Number.parseInt(flagsHex, 16);
  const flags = (flagsMatch[2] ?? "")
    .split(",")
    .map((f) => f.trim())
    .filter((f) => f !== "" && f !== "none");
  const signature = field("Signature");
  const team = field("TeamIdentifier");
  return {
    identifier,
    format: field("Format"),
    flagsHex,
    flags,
    adhoc: (bits & CS_ADHOC) !== 0 || signature === "adhoc",
    hardenedRuntime: (bits & CS_RUNTIME) !== 0,
    authorities: lines
      .filter((l) => l.startsWith("Authority="))
      .map((l) => l.slice("Authority=".length)),
    teamIdentifier: team === null || team === "not set" ? null : team,
  };
}

/** Entitlements XML -> dict; empty output means the binary carries none. */
export function parseEntitlementsXml(raw: string): PlistDict {
  const xml = raw.trim();
  if (xml === "") return {};
  try {
    return parsePlistDict(xml);
  } catch (err) {
    throw new MacosSignatureError(
      "ERR_CODESIGN_ENTITLEMENTS_READ_FAILED",
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** Every entitlement must be allow-listed and granted as boolean `true`. */
export function assertEntitlementsAllowed(
  entitlements: PlistDict,
  allowed: readonly string[] = BUN_RUNTIME_ENTITLEMENTS,
): void {
  const allow = new Set(allowed);
  for (const [key, value] of Object.entries(entitlements)) {
    if (!allow.has(key)) {
      throw new MacosSignatureError(
        "ERR_CODESIGN_ENTITLEMENT_FORBIDDEN",
        `${key} is not in the allowed entitlement set`,
      );
    }
    if (value !== true) {
      throw new MacosSignatureError(
        "ERR_CODESIGN_ENTITLEMENT_FORBIDDEN",
        `${key} must be <true/>, got ${JSON.stringify(value)}`,
      );
    }
  }
}

export interface MacosSignaturePolicy {
  /** Accept the ad-hoc signature `bun build --compile` writes (local/dev binaries). */
  readonly allowAdhoc: boolean;
  /** Require the hardened runtime flag (release / notarizable binaries). */
  readonly requireHardenedRuntime: boolean;
  readonly expectedIdentifier?: string;
  readonly expectedTeamIdentifier?: string;
  readonly allowedEntitlements?: readonly string[];
}

/** Local compiled binaries: ad-hoc OK, hardened runtime not required, entitlements allow-listed. */
export const LOCAL_COMPILE_SIGNATURE_POLICY: MacosSignaturePolicy =
  Object.freeze({
    allowAdhoc: true,
    requireHardenedRuntime: false,
  });

/** Release binaries: a real identity with the hardened runtime. */
export const RELEASE_SIGNATURE_POLICY: MacosSignaturePolicy = Object.freeze({
  allowAdhoc: false,
  requireHardenedRuntime: true,
});

export interface MacosSignatureReport {
  readonly binaryPath: string;
  readonly display: CodesignDisplayInfo;
  readonly entitlements: readonly string[];
}

function failureText(result: { stdout: string; stderr: string }): string {
  return (result.stderr || result.stdout).trim() || "no output";
}

/** Verify a compiled binary's signature against `policy`; any deviation throws. */
export async function verifyMacosSignature(
  binaryPath: string,
  policy: MacosSignaturePolicy,
  options: {
    readonly run?: CommandRunner;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<MacosSignatureReport> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new MacosSignatureError(
      "ERR_CODESIGN_UNSUPPORTED_PLATFORM",
      `codesign verification needs macOS; host is ${platform}`,
    );
  }
  const run = options.run ?? spawnCommandRunner;

  const verify = await run(codesignVerifyArgv(binaryPath));
  if (verify.exitCode !== 0) {
    const text = failureText(verify);
    throw new MacosSignatureError(
      /not signed at all/i.test(text)
        ? "ERR_CODESIGN_UNSIGNED"
        : "ERR_CODESIGN_VERIFY_FAILED",
      `${binaryPath}: ${text}`,
    );
  }

  const shown = await run(codesignDisplayArgv(binaryPath));
  if (shown.exitCode !== 0) {
    throw new MacosSignatureError(
      "ERR_CODESIGN_DISPLAY_FAILED",
      `${binaryPath}: ${failureText(shown)}`,
    );
  }
  const display = parseCodesignDisplay(`${shown.stderr}\n${shown.stdout}`);

  if (display.adhoc && !policy.allowAdhoc) {
    throw new MacosSignatureError(
      "ERR_CODESIGN_ADHOC_REJECTED",
      `${binaryPath} is ad-hoc signed; policy requires a signing identity`,
    );
  }
  if (policy.requireHardenedRuntime && !display.hardenedRuntime) {
    throw new MacosSignatureError(
      "ERR_CODESIGN_HARDENED_RUNTIME_MISSING",
      `${binaryPath} flags=${display.flagsHex} lacks the hardened runtime (0x10000)`,
    );
  }
  if (
    policy.expectedIdentifier !== undefined &&
    display.identifier !== policy.expectedIdentifier
  ) {
    throw new MacosSignatureError(
      "ERR_CODESIGN_IDENTIFIER_MISMATCH",
      `expected ${policy.expectedIdentifier}, got ${display.identifier}`,
    );
  }
  if (
    policy.expectedTeamIdentifier !== undefined &&
    display.teamIdentifier !== policy.expectedTeamIdentifier
  ) {
    throw new MacosSignatureError(
      "ERR_CODESIGN_TEAM_MISMATCH",
      `expected ${policy.expectedTeamIdentifier}, got ${display.teamIdentifier ?? "not set"}`,
    );
  }

  const ents = await run(codesignEntitlementsArgv(binaryPath));
  if (ents.exitCode !== 0) {
    throw new MacosSignatureError(
      "ERR_CODESIGN_ENTITLEMENTS_READ_FAILED",
      `${binaryPath}: ${failureText(ents)}`,
    );
  }
  const entitlements = parseEntitlementsXml(ents.stdout);
  assertEntitlementsAllowed(entitlements, policy.allowedEntitlements);

  return {
    binaryPath,
    display,
    entitlements: Object.keys(entitlements).sort(),
  };
}
