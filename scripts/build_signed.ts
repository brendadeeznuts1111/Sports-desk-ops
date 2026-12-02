#!/usr/bin/env bun
/**
 * @file scripts/build_signed.ts
 * @description Developer ID signed macOS build: pin the signing identity's SHA-1 thumbprint in the
 * OS keychain, compile through `lib/bun_compile.ts`, sign with the hardened runtime and the
 * minimal `scripts/entitlements.plist`, verify through `lib/macos_codesign.ts`, then smoke-check
 * the signed binary's own `--version --json`.
 *
 *   bun run codesign:pin [-- --sha1 <40-hex>]        pick + store the identity (Bun.secrets)
 *   bun run build:signed [-- --entry ... --out ...]  release build (Apple timestamp)
 *   bun run build:signed:local                       same pipeline, `--timestamp=none` (offline)
 *
 * Every step fails closed with a {@link SignedBuildError} code:
 *   ERR_CODESIGN_IDENTITY   no / ambiguous / unpinned / revoked identity, keychain or sign failure
 *   ERR_DIRTY_TREE          uncommitted changes (the stamped git SHA would lie)
 *   ERR_BUILD_COMPILE       `bun build --compile` refused or failed
 *   ERR_OPS_BINARY_MISSING  compile reported success but wrote no executable
 *   ERR_CODESIGN_VERIFY     signature, entitlements or post-sign `--version --json` mismatch
 *   ERR_SIGNED_BUILD_USAGE  bad flags, non-macOS host, invalid entitlements file
 *
 * The keychain, `security`, `codesign`, `git`, compile and smoke-check runners are all injected
 * ({@link SignedBuildDeps}), so the whole pipeline is unit-tested on Linux with fakes and never
 * touches a real keychain, certificate or signing identity.
 */

import { parseArgs } from "node:util";
import {
  BuildMetadataDefines,
  type BuildMetadataStamp,
} from "../lib/build_constants.ts";
import {
  type BunCompileTarget,
  type CommandRunner,
  CompileArgvError,
  compileBinary,
  CompileFailedError,
  spawnCommandRunner,
} from "../lib/bun_compile.ts";
import {
  assertEntitlementsAllowed,
  CODESIGN_BIN,
  MacosSignatureError,
  parseEntitlementsXml,
  RELEASE_SIGNATURE_POLICY,
  verifyMacosSignature,
} from "../lib/macos_codesign.ts";
import { getSecretBounded, setSecretBounded } from "../lib/secrets.ts";

export type SignedBuildErrorCode =
  | "ERR_CODESIGN_IDENTITY"
  | "ERR_DIRTY_TREE"
  | "ERR_BUILD_COMPILE"
  | "ERR_OPS_BINARY_MISSING"
  | "ERR_CODESIGN_VERIFY"
  | "ERR_SIGNED_BUILD_USAGE";

export class SignedBuildError extends Error {
  override readonly name = "SignedBuildError";
  constructor(
    readonly code: SignedBuildErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
  }
}

/** The keychain surface used here, shaped like `Bun.secrets` (injectable in tests). */
export interface SigningKeychain {
  get(options: {
    readonly service: string;
    readonly name: string;
  }): Promise<string | null>;
  set(options: {
    readonly service: string;
    readonly name: string;
    readonly value: string;
  }): Promise<void>;
}

export interface SignedBuildDeps {
  readonly keychain: SigningKeychain;
  /** `/usr/bin/security find-identity ...` */
  readonly runSecurity: CommandRunner;
  /** `/usr/bin/codesign` sign + verify/display/entitlements reads. */
  readonly runCodesign: CommandRunner;
  readonly runGit: CommandRunner;
  /** `bun build --compile` (argv assembled by `lib/bun_compile.ts`). */
  readonly runCompile: CommandRunner;
  /** `[outBinary, "--version", "--json"]` */
  readonly runSmoke: CommandRunner;
  readonly fileExists: (path: string) => Promise<boolean>;
  readonly readText: (path: string) => Promise<string>;
  readonly platform: NodeJS.Platform;
  readonly now: () => Date;
  readonly bunExecutable: string;
}

/** The thumbprint pinned in the keychain and one identity listed by `security find-identity`. */
export interface CodesignIdentityEntry {
  readonly thumbprint: string;
  readonly label: string;
}

export class CodesignIdentity {
  static readonly SECURITY_BIN = "/usr/bin/security";
  static readonly KEYCHAIN_SERVICE = "com.sportsdesk.codesign";
  static readonly KEYCHAIN_NAME = "developer-id-application-sha1";
  static readonly LABEL_PREFIX = "Developer ID Application:";
  static readonly THUMBPRINT = /^[0-9A-F]{40}$/;
  /** Interactive keychain prompts can take a while; a hang still fails closed. */
  static readonly KEYCHAIN_TIMEOUT_MS = 30_000;

  static findIdentityArgv(): string[] {
    return [
      CodesignIdentity.SECURITY_BIN,
      "find-identity",
      "-v",
      "-p",
      "codesigning",
    ];
  }

  /** Parse `  1) <40-HEX> "<label>"` lines; the trailing `N valid identities found` is ignored. */
  static parseFindIdentity(stdout: string): CodesignIdentityEntry[] {
    const out: CodesignIdentityEntry[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"\s*$/.exec(line);
      if (m !== null)
        out.push({ thumbprint: m[1]!.toUpperCase(), label: m[2]! });
    }
    return out;
  }

  static normalizeThumbprint(raw: string): string {
    const value = raw
      .trim()
      .replaceAll(":", "")
      .replaceAll(" ", "")
      .toUpperCase();
    if (!CodesignIdentity.THUMBPRINT.test(value)) {
      throw new SignedBuildError(
        "ERR_CODESIGN_IDENTITY",
        "thumbprint must be 40 hex characters (SHA-1)",
      );
    }
    return value;
  }

  static prefix(thumbprint: string): string {
    return thumbprint.slice(0, 8);
  }

  static async listValid(
    deps: Pick<SignedBuildDeps, "runSecurity">,
  ): Promise<CodesignIdentityEntry[]> {
    const res = await deps.runSecurity(CodesignIdentity.findIdentityArgv());
    if (res.exitCode !== 0) {
      throw new SignedBuildError(
        "ERR_CODESIGN_IDENTITY",
        `security find-identity exited ${res.exitCode}: ${res.stderr.trim() || "no stderr"}`,
      );
    }
    return CodesignIdentity.parseFindIdentity(res.stdout).filter((e) =>
      e.label.startsWith(CodesignIdentity.LABEL_PREFIX),
    );
  }

  static keychainKey(): { readonly service: string; readonly name: string } {
    return {
      service: CodesignIdentity.KEYCHAIN_SERVICE,
      name: CodesignIdentity.KEYCHAIN_NAME,
    };
  }
}

export interface SignedBuildOptions {
  readonly entrypoint: string;
  readonly outfile: string;
  readonly entitlementsPath: string;
  /** `--timestamp=none` instead of an Apple timestamp (offline local builds). */
  readonly local: boolean;
  readonly compileTarget?: BunCompileTarget;
}

export interface SignedBuildResult {
  readonly outfile: string;
  readonly stamp: BuildMetadataStamp;
  readonly compileArgv: readonly string[];
  readonly signArgv: readonly string[];
  readonly entitlements: readonly string[];
}

export const DARWIN_COMPILE_TARGETS = [
  "bun-darwin-arm64",
  "bun-darwin-x64",
] as const satisfies readonly BunCompileTarget[];

export const SIGNED_BUILD_DEFAULTS = {
  entrypoint: "cli/sportsdesk_cli.ts",
  outfile: "dist/sportsdesk-ops",
  entitlementsPath: "scripts/entitlements.plist",
} as const;

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class SignedBuildPipeline {
  static defaultDeps(): SignedBuildDeps {
    return {
      keychain: {
        get: (o) =>
          getSecretBounded(
            Bun.secrets,
            o,
            CodesignIdentity.KEYCHAIN_TIMEOUT_MS,
          ),
        set: (o) =>
          setSecretBounded(
            Bun.secrets,
            o,
            CodesignIdentity.KEYCHAIN_TIMEOUT_MS,
          ),
      },
      runSecurity: spawnCommandRunner,
      runCodesign: spawnCommandRunner,
      runGit: spawnCommandRunner,
      runCompile: spawnCommandRunner,
      runSmoke: spawnCommandRunner,
      fileExists: (p) => Bun.file(p).exists(),
      readText: (p) => Bun.file(p).text(),
      platform: process.platform,
      now: () => new Date(),
      bunExecutable: process.execPath,
    };
  }

  static assertDarwin(deps: Pick<SignedBuildDeps, "platform">): void {
    if (deps.platform !== "darwin") {
      throw new SignedBuildError(
        "ERR_SIGNED_BUILD_USAGE",
        `signed builds need a macOS host (security, codesign); host is ${deps.platform}`,
      );
    }
  }

  /**
   * `codesign:pin`: choose the Developer ID Application identity (the one given, or the only one
   * installed) and store its thumbprint in the keychain. Returns the pinned identity.
   */
  static async pin(
    deps: SignedBuildDeps,
    requested?: string,
  ): Promise<CodesignIdentityEntry> {
    SignedBuildPipeline.assertDarwin(deps);
    const valid = await CodesignIdentity.listValid(deps);
    let chosen: CodesignIdentityEntry | undefined;
    if (requested !== undefined) {
      const want = CodesignIdentity.normalizeThumbprint(requested);
      chosen = valid.find((e) => e.thumbprint === want);
      if (chosen === undefined) {
        throw new SignedBuildError(
          "ERR_CODESIGN_IDENTITY",
          `no valid Developer ID Application identity ${CodesignIdentity.prefix(want)}... in the keychain`,
        );
      }
    } else if (valid.length === 1) {
      chosen = valid[0]!;
    } else {
      throw new SignedBuildError(
        "ERR_CODESIGN_IDENTITY",
        valid.length === 0
          ? "no valid Developer ID Application identity found"
          : `${valid.length} Developer ID Application identities found; pass --sha1 <40-hex>`,
      );
    }
    try {
      await deps.keychain.set({
        ...CodesignIdentity.keychainKey(),
        value: chosen.thumbprint,
      });
    } catch (err) {
      throw new SignedBuildError(
        "ERR_CODESIGN_IDENTITY",
        `keychain write failed: ${errText(err)}`,
        { cause: err },
      );
    }
    return chosen;
  }

  /** Read the pinned thumbprint and require it to still be a valid installed identity. */
  static async resolveIdentity(
    deps: SignedBuildDeps,
  ): Promise<CodesignIdentityEntry> {
    let stored: string | null;
    try {
      stored = await deps.keychain.get(CodesignIdentity.keychainKey());
    } catch (err) {
      throw new SignedBuildError(
        "ERR_CODESIGN_IDENTITY",
        `keychain read failed: ${errText(err)}`,
        { cause: err },
      );
    }
    if (stored === null || stored.trim() === "") {
      throw new SignedBuildError(
        "ERR_CODESIGN_IDENTITY",
        "no pinned signing identity; run `bun run codesign:pin`",
      );
    }
    const thumbprint = CodesignIdentity.normalizeThumbprint(stored);
    const entry = (await CodesignIdentity.listValid(deps)).find(
      (e) => e.thumbprint === thumbprint,
    );
    if (entry === undefined) {
      throw new SignedBuildError(
        "ERR_CODESIGN_IDENTITY",
        `pinned identity ${CodesignIdentity.prefix(thumbprint)}... is not a valid installed Developer ID Application identity`,
      );
    }
    return entry;
  }

  /** Refuse uncommitted changes and return the full HEAD SHA the build will stamp. */
  static async assertCleanTree(
    deps: Pick<SignedBuildDeps, "runGit">,
  ): Promise<string> {
    const status = await deps.runGit([
      "git",
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
    ]);
    if (status.exitCode !== 0) {
      throw new SignedBuildError(
        "ERR_DIRTY_TREE",
        `git status exited ${status.exitCode}: ${status.stderr.trim() || "no stderr"}`,
      );
    }
    if (status.stdout.trim() !== "") {
      const n = status.stdout.trim().split(/\r?\n/).length;
      throw new SignedBuildError(
        "ERR_DIRTY_TREE",
        `${n} uncommitted path(s); commit or stash before a signed build`,
      );
    }
    const head = await deps.runGit(["git", "rev-parse", "HEAD"]);
    const sha = head.stdout.trim();
    if (head.exitCode !== 0 || !BuildMetadataDefines.GIT_SHA.test(sha)) {
      throw new SignedBuildError(
        "ERR_DIRTY_TREE",
        `git rev-parse HEAD did not return a 40-hex commit`,
      );
    }
    return sha;
  }

  /** Parse + allow-list the entitlements file; returns its sorted keys. */
  static async readEntitlements(
    deps: Pick<SignedBuildDeps, "readText">,
    path: string,
  ): Promise<string[]> {
    try {
      const dict = parseEntitlementsXml(await deps.readText(path));
      assertEntitlementsAllowed(dict);
      const keys = Object.keys(dict).sort();
      if (keys.length === 0) throw new Error("no entitlements declared");
      return keys;
    } catch (err) {
      throw new SignedBuildError(
        "ERR_SIGNED_BUILD_USAGE",
        `entitlements ${path}: ${errText(err)}`,
        { cause: err },
      );
    }
  }

  static async readVersion(
    deps: Pick<SignedBuildDeps, "readText">,
  ): Promise<string> {
    let version: unknown;
    try {
      version = (
        JSON.parse(await deps.readText("package.json")) as {
          version?: unknown;
        }
      ).version;
    } catch (err) {
      throw new SignedBuildError(
        "ERR_SIGNED_BUILD_USAGE",
        `package.json: ${errText(err)}`,
        { cause: err },
      );
    }
    if (
      typeof version !== "string" ||
      !BuildMetadataDefines.VERSION.test(version)
    ) {
      throw new SignedBuildError(
        "ERR_SIGNED_BUILD_USAGE",
        `package.json version=${JSON.stringify(version)} is not semver`,
      );
    }
    return version;
  }

  /** `/usr/bin/codesign --force --options runtime --timestamp ... --sign <sha1> <binary>` */
  static signArgv(
    outfile: string,
    entitlementsPath: string,
    thumbprint: string,
    local: boolean,
  ): string[] {
    return [
      CODESIGN_BIN,
      "--force",
      "--options",
      "runtime",
      local ? "--timestamp=none" : "--timestamp",
      "--entitlements",
      entitlementsPath,
      "--sign",
      CodesignIdentity.normalizeThumbprint(thumbprint),
      outfile,
    ];
  }

  /** Run the signed binary's `--version --json` and require it to report this exact build. */
  static async smokeCheck(
    deps: Pick<SignedBuildDeps, "runSmoke">,
    outfile: string,
    stamp: BuildMetadataStamp,
  ): Promise<void> {
    const res = await deps.runSmoke([outfile, "--version", "--json"]);
    if (res.exitCode !== 0) {
      throw new SignedBuildError(
        "ERR_CODESIGN_VERIFY",
        `smoke check: ${outfile} --version --json exited ${res.exitCode}`,
      );
    }
    let reported: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(res.stdout.trim());
      if (parsed === null || typeof parsed !== "object")
        throw new Error("not an object");
      reported = parsed as Record<string, unknown>;
    } catch (err) {
      throw new SignedBuildError(
        "ERR_CODESIGN_VERIFY",
        `smoke check: --version --json is not a JSON object (${errText(err)})`,
      );
    }
    const required: Record<string, unknown> = {
      version: stamp.version,
      gitSha: stamp.gitSha,
      signingThumbprintPrefix: stamp.signedId,
      signed: true,
    };
    for (const [key, want] of Object.entries(required)) {
      if (reported[key] !== want) {
        throw new SignedBuildError(
          "ERR_CODESIGN_VERIFY",
          `smoke check: ${key}=${JSON.stringify(reported[key])}, expected ${JSON.stringify(want)}`,
        );
      }
    }
  }

  /** `build:signed` / `build:signed:local`: the full fail-closed pipeline. */
  static async build(
    deps: SignedBuildDeps,
    options: SignedBuildOptions,
  ): Promise<SignedBuildResult> {
    SignedBuildPipeline.assertDarwin(deps);
    const entitlements = await SignedBuildPipeline.readEntitlements(
      deps,
      options.entitlementsPath,
    );
    const gitSha = await SignedBuildPipeline.assertCleanTree(deps);
    const identity = await SignedBuildPipeline.resolveIdentity(deps);
    const stamp = BuildMetadataDefines.assert({
      version: await SignedBuildPipeline.readVersion(deps),
      gitSha,
      builtAt: deps.now().toISOString(),
      signedId: CodesignIdentity.prefix(identity.thumbprint),
    });

    const compileOptions = {
      entrypoint: options.entrypoint,
      outfile: options.outfile,
      constants: "prod" as const,
      extraDefines: BuildMetadataDefines.defines(stamp),
      ...(options.compileTarget === undefined
        ? {}
        : { compileTarget: options.compileTarget }),
    };
    let argv: readonly string[];
    try {
      argv = (
        await compileBinary(compileOptions, deps.runCompile, deps.bunExecutable)
      ).argv;
    } catch (err) {
      if (
        err instanceof CompileFailedError ||
        err instanceof CompileArgvError
      ) {
        throw new SignedBuildError("ERR_BUILD_COMPILE", err.message, {
          cause: err,
        });
      }
      throw err;
    }
    if (!(await deps.fileExists(options.outfile))) {
      throw new SignedBuildError(
        "ERR_OPS_BINARY_MISSING",
        `compile exited 0 but ${options.outfile} does not exist`,
      );
    }

    const signArgv = SignedBuildPipeline.signArgv(
      options.outfile,
      options.entitlementsPath,
      identity.thumbprint,
      options.local,
    );
    const signed = await deps.runCodesign(signArgv);
    if (signed.exitCode !== 0) {
      throw new SignedBuildError(
        "ERR_CODESIGN_IDENTITY",
        `codesign --sign exited ${signed.exitCode}: ${signed.stderr.trim() || "no stderr"}`,
      );
    }

    try {
      const report = await verifyMacosSignature(
        options.outfile,
        { ...RELEASE_SIGNATURE_POLICY, allowedEntitlements: entitlements },
        { run: deps.runCodesign, platform: deps.platform },
      );
      if (report.entitlements.join("\n") !== entitlements.join("\n")) {
        throw new SignedBuildError(
          "ERR_CODESIGN_VERIFY",
          `signed entitlements [${report.entitlements.join(", ")}] != ${options.entitlementsPath} [${entitlements.join(", ")}]`,
        );
      }
    } catch (err) {
      if (err instanceof MacosSignatureError) {
        throw new SignedBuildError("ERR_CODESIGN_VERIFY", err.message, {
          cause: err,
        });
      }
      throw err;
    }

    await SignedBuildPipeline.smokeCheck(deps, options.outfile, stamp);
    return {
      outfile: options.outfile,
      stamp,
      compileArgv: argv,
      signArgv,
      entitlements,
    };
  }
}

export type SignedBuildCommand =
  | { readonly kind: "pin"; readonly sha1?: string }
  | { readonly kind: "build"; readonly options: SignedBuildOptions };

const USAGE = [
  "usage: bun run scripts/build_signed.ts pin [--sha1 <40-hex>]",
  "       bun run scripts/build_signed.ts build [--local] [--entry <path>] [--out <path>] [--entitlements <path>] [--compile-target bun-darwin-arm64|bun-darwin-x64]",
].join("\n");

export class SignedBuildCli {
  static readonly USAGE = USAGE;

  /** Parse argv (`process.argv.slice(2)`); usage problems throw `ERR_SIGNED_BUILD_USAGE`. */
  static parse(argv: readonly string[]): SignedBuildCommand {
    const [sub, ...rest] = argv;
    const usage = (msg: string) =>
      new SignedBuildError("ERR_SIGNED_BUILD_USAGE", msg);
    let values: Record<string, string | boolean | undefined>;
    try {
      ({ values } = parseArgs({
        args: [...rest],
        options:
          sub === "pin"
            ? { sha1: { type: "string" } }
            : {
                local: { type: "boolean", default: false },
                entry: {
                  type: "string",
                  default: SIGNED_BUILD_DEFAULTS.entrypoint,
                },
                out: { type: "string", default: SIGNED_BUILD_DEFAULTS.outfile },
                entitlements: {
                  type: "string",
                  default: SIGNED_BUILD_DEFAULTS.entitlementsPath,
                },
                "compile-target": { type: "string" },
              },
        strict: true,
        allowPositionals: false,
      }));
    } catch (err) {
      throw usage(errText(err));
    }
    if (sub === "pin") {
      const sha1 = values["sha1"];
      return typeof sha1 === "string" ? { kind: "pin", sha1 } : { kind: "pin" };
    }
    if (sub !== "build") throw usage(`unknown command ${JSON.stringify(sub)}`);
    const target = values["compile-target"];
    if (
      target !== undefined &&
      !(DARWIN_COMPILE_TARGETS as readonly unknown[]).includes(target)
    ) {
      throw usage(
        `--compile-target=${String(target)} (expected ${DARWIN_COMPILE_TARGETS.join(" | ")})`,
      );
    }
    return {
      kind: "build",
      options: {
        entrypoint: values["entry"] as string,
        outfile: values["out"] as string,
        entitlementsPath: values["entitlements"] as string,
        local: values["local"] === true,
        ...(target === undefined
          ? {}
          : { compileTarget: target as BunCompileTarget }),
      },
    };
  }

  /** Run a command; returns the process exit code (0 ok, 1 pipeline failure, 2 usage). */
  static async run(
    argv: readonly string[],
    deps: SignedBuildDeps = SignedBuildPipeline.defaultDeps(),
    log: (line: string) => void = (l) => console.error(l),
  ): Promise<number> {
    try {
      const cmd = SignedBuildCli.parse(argv);
      if (cmd.kind === "pin") {
        const id = await SignedBuildPipeline.pin(deps, cmd.sha1);
        log(
          `codesign:pin: pinned ${CodesignIdentity.prefix(id.thumbprint)}... (${id.label})`,
        );
        return 0;
      }
      const result = await SignedBuildPipeline.build(deps, cmd.options);
      log(
        `build:signed: ${result.outfile} ${result.stamp.version} (${result.stamp.gitSha.slice(0, 7)}) signed ${result.stamp.signedId} [${result.entitlements.join(", ")}]`,
      );
      return 0;
    } catch (err) {
      if (err instanceof SignedBuildError) {
        log(`build_signed: ${err.message}`);
        if (err.code === "ERR_SIGNED_BUILD_USAGE") {
          log(USAGE);
          return 2;
        }
        return 1;
      }
      throw err;
    }
  }
}

if (import.meta.main) {
  process.exit(await SignedBuildCli.run(process.argv.slice(2)));
}
