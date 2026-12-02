/**
 * `lib/build_metadata.ts` + the `__BUILD_*__` constants in `lib/build_constants.ts`: registry
 * entries, fail-closed stamp validation, `--define` inlining through a real bundle, and the
 * `--version` / `--version --json` output of the main CLI.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BUILD_CONSTANTS,
  BuildConstantsError,
  BuildMetadataDefines,
  type BuildMetadataStamp,
  defineFlags,
  parseDefineFlags,
} from "../lib/build_constants.ts";
import { compileArgv } from "../lib/bun_compile.ts";
import {
  BuildMetadata,
  type BuildMetadataInfo,
  getBuildMetadata,
} from "../lib/build_metadata.ts";

const ROOT = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "sd-build-metadata-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const STAMP: BuildMetadataStamp = {
  version: "1.0.0",
  gitSha: "0123456789abcdef0123456789abcdef01234567",
  builtAt: "2026-12-02T18:30:00.000Z",
  signedId: "ABCDEF12",
};
const RUNTIME = { bunVersion: "1.4.5", platform: "darwin/arm64" };
const NAMES = [
  "__BUILD_GIT_SHA__",
  "__BUILD_SIGNED_ID__",
  "__BUILD_TIME_ISO__",
  "__BUILD_VERSION__",
] as const;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(BuildConstantsError);
    return (err as BuildConstantsError).code;
  }
  throw new Error("expected a BuildConstantsError");
}

describe("registry: __BUILD_*__ constants", () => {
  test("all four are registered as build-metadata strings", () => {
    for (const name of NAMES) {
      expect(BUILD_CONSTANTS[name].kind).toBe("string");
      expect(BUILD_CONSTANTS[name].scope).toBe("build-metadata");
    }
  });

  test("defines map 1:1 to JSON literals and round-trip through --define flags", () => {
    const map = BuildMetadataDefines.defines(STAMP);
    expect(Object.keys(map)).toEqual([...NAMES]);
    expect(map["__BUILD_VERSION__"]).toBe('"1.0.0"');
    expect(map["__BUILD_SIGNED_ID__"]).toBe('"ABCDEF12"');
    const flags = defineFlags(map);
    expect(flags).toContain(
      '--define=__BUILD_TIME_ISO__:"2026-12-02T18:30:00.000Z"',
    );
    expect(
      Object.fromEntries(parseDefineFlags(flags).map((f) => [f.name, f.value])),
    ).toEqual({
      __BUILD_GIT_SHA__: STAMP.gitSha,
      __BUILD_SIGNED_ID__: STAMP.signedId,
      __BUILD_TIME_ISO__: STAMP.builtAt,
      __BUILD_VERSION__: STAMP.version,
    });
  });

  test("the compile argv carries them next to the prod NODE_ENV and the lockdown", () => {
    const argv = compileArgv({
      entrypoint: "cli/sportsdesk_cli.ts",
      outfile: "dist/out",
      constants: "prod",
      extraDefines: BuildMetadataDefines.defines(STAMP),
    });
    expect(argv).toContain(
      "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
    );
    expect(argv).not.toContain(
      "--disallow-code-generation-from-strings=strict",
    );
    expect(argv).toContain("--no-compile-autoload-dotenv");
    expect(argv).toContain("--no-compile-autoload-bunfig");
    expect(argv).toContain('--define=process.env.NODE_ENV:"production"');
    expect(argv).toContain('--define=__BUILD_SIGNED_ID__:"ABCDEF12"');
  });

  test("malformed stamps fail closed", () => {
    for (const bad of [
      { version: "v1" },
      { version: "" },
      { gitSha: "0123456" },
      { gitSha: "unknown" },
      { gitSha: STAMP.gitSha.toUpperCase() },
      { builtAt: "today" },
      { signedId: "abcdef12" },
      { signedId: "ABCDEF1" },
      { signedId: "ABCDEF12ABCDEF12ABCDEF12ABCDEF12ABCDEF12" },
      { signedId: "" },
    ]) {
      expect(
        codeOf(() => BuildMetadataDefines.defines({ ...STAMP, ...bad })),
      ).toBe("ERR_BUILD_STAMP_INVALID");
    }
    expect(
      BuildMetadataDefines.assert({ ...STAMP, version: "1.2.3-rc.1+b5" })
        .version,
    ).toBe("1.2.3-rc.1+b5");
    expect(
      BuildMetadataDefines.assert({ ...STAMP, signedId: "unsigned" }).signedId,
    ).toBe("unsigned");
  });
});

describe("BuildMetadata", () => {
  test("unbundled run reports the explicit development stamp", () => {
    const meta = getBuildMetadata();
    expect(meta.version).toBe(BuildMetadata.DEV_VERSION);
    expect(meta.gitSha).toBe("unknown");
    expect(meta.builtAt).toBeNull();
    expect(meta.signed).toBe(false);
    expect(meta.signingThumbprintPrefix).toBeNull();
    expect(meta.bunVersion).toBe(Bun.version);
  });

  test("from(): signed stamp, unsigned and malformed signed ids", () => {
    const signed = BuildMetadata.from(STAMP, RUNTIME);
    expect(signed).toEqual({
      version: "1.0.0",
      gitSha: STAMP.gitSha,
      builtAt: STAMP.builtAt,
      signed: true,
      signingThumbprintPrefix: "ABCDEF12",
      bunVersion: "1.4.5",
      platform: "darwin/arm64",
    });
    for (const signedId of ["unsigned", "abc", "abcdef12", "ABCDEF123"]) {
      const m = BuildMetadata.from({ ...STAMP, signedId }, RUNTIME);
      expect(m.signed).toBe(false);
      expect(m.signingThumbprintPrefix).toBeNull();
    }
  });

  test("text and JSON formatting", () => {
    const meta = BuildMetadata.from(STAMP, RUNTIME);
    expect(BuildMetadata.formatText(meta)).toBe(
      "1.0.0 (git 0123456, built 2026-12-02T18:30:00.000Z, signed ABCDEF12)",
    );
    const dev = BuildMetadata.from({}, RUNTIME);
    expect(BuildMetadata.formatText(dev)).toBe(
      "0.0.0-dev (git unknown, built unknown, unsigned)",
    );
    expect(JSON.parse(BuildMetadata.formatJson(meta))).toEqual(meta);
  });

  test("versionOutput only answers --version and --version --json", () => {
    const meta: BuildMetadataInfo = BuildMetadata.from(STAMP, RUNTIME);
    expect(BuildMetadata.versionOutput(["--version"], meta)).toBe(
      BuildMetadata.formatText(meta),
    );
    expect(BuildMetadata.versionOutput(["--version", "--json"], meta)).toBe(
      BuildMetadata.formatJson(meta),
    );
    expect(BuildMetadata.versionOutput(["--json", "--version"], meta)).toBe(
      BuildMetadata.formatJson(meta),
    );
    for (const argv of [
      [],
      ["--json"],
      ["health"],
      ["--version", "--version"],
      ["--version", "health"],
      ["--version", "--json", "x"],
      ["health", "--version"],
    ]) {
      expect(BuildMetadata.versionOutput(argv, meta)).toBeNull();
    }
  });

  test("a bundle built with the defines reports exactly the stamp", async () => {
    const entry = join(dir, "entry.ts");
    writeFileSync(
      entry,
      `import { BuildMetadata } from ${JSON.stringify(join(ROOT, "lib/build_metadata.ts"))};\nconsole.log(BuildMetadata.versionOutput(["--version", "--json"]));\n`,
    );
    const out = await Bun.build({
      entrypoints: [entry],
      outdir: join(dir, "out"),
      target: "bun",
      define: { ...BuildMetadataDefines.defines(STAMP) },
    });
    expect(out.success).toBe(true);
    const bundle = out.outputs[0]!.path;
    const src = await Bun.file(bundle).text();
    expect(src).not.toContain("__BUILD_SIGNED_ID__");
    const proc = Bun.spawnSync([process.execPath, bundle]);
    expect(proc.exitCode).toBe(0);
    const reported = JSON.parse(proc.stdout.toString());
    expect(reported.version).toBe(STAMP.version);
    expect(reported.gitSha).toBe(STAMP.gitSha);
    expect(reported.builtAt).toBe(STAMP.builtAt);
    expect(reported.signed).toBe(true);
    expect(reported.signingThumbprintPrefix).toBe("ABCDEF12");
  });

  test("the main CLI answers --version / --version --json", () => {
    const cli = join(ROOT, "cli/sportsdesk_cli.ts");
    const json = Bun.spawnSync(
      [process.execPath, "--no-env-file", cli, "--version", "--json"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(json.exitCode).toBe(0);
    const reported = JSON.parse(json.stdout.toString().trim());
    expect(reported.version).toBe(BuildMetadata.DEV_VERSION);
    expect(reported.signed).toBe(false);
    const text = Bun.spawnSync(
      [process.execPath, "--no-env-file", cli, "--version"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(text.exitCode).toBe(0);
    expect(text.stdout.toString().trim()).toBe(
      `${BuildMetadata.DEV_VERSION} (git unknown, built unknown, unsigned)`,
    );
  }, 30_000);
});
