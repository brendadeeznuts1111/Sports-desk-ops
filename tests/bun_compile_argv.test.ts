/**
 * `lib/bun_compile.ts` owns every `bun build --compile` argv and `scripts/compile_binary.ts` is its
 * one CLI (`bun run build:compile`, incl. the token-watch preset). Pure argv/parse tests plus a
 * mocked runner: nothing here needs macOS.
 */
import { describe, expect, test } from "bun:test";

import {
  BUN_COMPILE_IMPLICIT_DEFINES,
  BUN_COMPILE_TARGETS,
  bunAdhocSignsOutput,
  COMPILE_LOCKDOWN_ARGV,
  COMPILE_NO_AUTOLOAD_ARGV,
  compileArgv,
  CompileArgvError,
  compileBinary,
  CompileFailedError,
  compilesForDarwin,
  STRING_CODEGEN_LOCKDOWN,
} from "../lib/bun_compile.ts";
import {
  LOCAL_COMPILE_SIGNATURE_POLICY,
  RELEASE_SIGNATURE_POLICY,
} from "../lib/macos_codesign.ts";
import { BUILD_CONSTANTS } from "../lib/build_constants.ts";
import {
  parseCompileBinaryCli,
  tokenWatchBuildArgs,
} from "../scripts/compile_binary.ts";

const LOCKDOWN = `--compile-exec-argv=${STRING_CODEGEN_LOCKDOWN}`;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CompileArgvError);
    return (err as CompileArgvError).code;
  }
  throw new Error("expected a CompileArgvError");
}

describe("compileArgv", () => {
  test("fixed order: build, entry, --compile, lockdown, no-autoload, target, defines, extra, --outfile", () => {
    expect(COMPILE_LOCKDOWN_ARGV).toEqual([LOCKDOWN]);
    expect(COMPILE_NO_AUTOLOAD_ARGV).toEqual([
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
    ]);
    expect(
      compileArgv({
        entrypoint: "scripts/x.ts",
        outfile: "dist/x",
        constants: "prod",
        compileTarget: "bun-darwin-arm64",
        extraArgs: ["--minify", "--sourcemap=external"],
      }),
    ).toEqual([
      "build",
      "scripts/x.ts",
      "--compile",
      LOCKDOWN,
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--target=bun-darwin-arm64",
      '--define=process.env.NODE_ENV:"production"',
      "--minify",
      "--sourcemap=external",
      "--outfile",
      "dist/x",
    ]);
  });

  test("each target inlines its own NODE_ENV; constants:null inlines nothing", () => {
    const base = { entrypoint: "a.ts", outfile: "a" } as const;
    expect(compileArgv({ ...base, constants: "dev" })).toContain(
      '--define=process.env.NODE_ENV:"development"',
    );
    expect(compileArgv({ ...base, constants: "test" })).toContain(
      '--define=process.env.NODE_ENV:"test"',
    );
    const none = compileArgv({ ...base, constants: null });
    expect(none.some((a) => a.startsWith("--define"))).toBe(false);
    expect(none).toContain(LOCKDOWN);
    for (const flag of COMPILE_NO_AUTOLOAD_ARGV) expect(none).toContain(flag);
    // Every constants mode keeps autoload off, and never emits the positive spelling.
    for (const argv of [none, compileArgv({ ...base, constants: "prod" })]) {
      expect(argv.some((a) => a.startsWith("--compile-autoload"))).toBe(false);
    }
  });

  test("extra registered defines merge, sorted, and duplicates conflict", () => {
    const argv = compileArgv({
      entrypoint: "a.ts",
      outfile: "a",
      constants: "prod",
      extraDefines: { SCHEMA_STRICT: "true" },
    });
    expect(argv.filter((a) => a.startsWith("--define="))).toEqual([
      "--define=SCHEMA_STRICT:true",
      '--define=process.env.NODE_ENV:"production"',
    ]);
    expect(() =>
      compileArgv({
        entrypoint: "a.ts",
        outfile: "a",
        constants: "prod",
        extraDefines: { "process.env.NODE_ENV": '"development"' },
      }),
    ).toThrow("ERR_BUILD_CONSTANT_DUPLICATE");
  });

  test("is deterministic", () => {
    const opts = {
      entrypoint: "a.ts",
      outfile: "b",
      constants: "prod",
    } as const;
    expect(compileArgv(opts)).toEqual(compileArgv(opts));
  });

  test("refuses reserved flags in extraArgs (cannot undo the lockdown or bypass the registry)", () => {
    for (const arg of [
      "--compile",
      "--compile-exec-argv=--allow-code-generation",
      "--compile-autoload-dotenv",
      "--no-compile-autoload-dotenv",
      "--compile-autoload-bunfig",
      "--no-compile-autoload-bunfig",
      "--define=X:1",
      "--define",
      "--outfile=other",
      "--outdir",
      "--target=bun-linux-x64",
    ]) {
      expect(
        codeOf(() =>
          compileArgv({
            entrypoint: "a.ts",
            outfile: "a",
            constants: null,
            extraArgs: [arg],
          }),
        ),
      ).toBe("ERR_COMPILE_ARG_RESERVED");
    }
  });

  test("refuses empty or flag-shaped paths and unknown targets", () => {
    expect(
      codeOf(() =>
        compileArgv({ entrypoint: "", outfile: "a", constants: null }),
      ),
    ).toBe("ERR_COMPILE_ENTRY_INVALID");
    expect(
      codeOf(() =>
        compileArgv({ entrypoint: "--help", outfile: "a", constants: null }),
      ),
    ).toBe("ERR_COMPILE_ENTRY_INVALID");
    expect(
      codeOf(() =>
        compileArgv({ entrypoint: "a.ts", outfile: " ", constants: null }),
      ),
    ).toBe("ERR_COMPILE_OUTFILE_INVALID");
    expect(
      codeOf(() =>
        compileArgv({
          entrypoint: "a.ts",
          outfile: "a",
          constants: null,
          compileTarget: "bun-darwin-universal" as never,
        }),
      ),
    ).toBe("ERR_COMPILE_TARGET_INVALID");
    expect(() =>
      compileArgv({
        entrypoint: "a.ts",
        outfile: "a",
        constants: "staging" as never,
      }),
    ).toThrow("ERR_BUILD_TARGET_INVALID");
  });

  test("token-watch builds are the shared contract with no constants (argv unchanged)", () => {
    expect(tokenWatchBuildArgs({ entrypoint: "e.ts", outfile: "o" })).toEqual(
      compileArgv({ entrypoint: "e.ts", outfile: "o", constants: null }),
    );
    expect(() =>
      tokenWatchBuildArgs({
        entrypoint: "e.ts",
        outfile: "o",
        extraArgs: ["--compile-exec-argv=x"],
      }),
    ).toThrow("ERR_COMPILE_ARG_RESERVED");
  });

  test("compilesForDarwin follows the target, else the host", () => {
    expect(compilesForDarwin("bun-darwin-x64", "linux")).toBe(true);
    expect(compilesForDarwin("bun-linux-x64", "darwin")).toBe(false);
    expect(compilesForDarwin(undefined, "darwin")).toBe(true);
    expect(compilesForDarwin(undefined, "linux")).toBe(false);
    expect(
      BUN_COMPILE_TARGETS.filter((t) => compilesForDarwin(t, "linux")),
    ).toEqual(["bun-darwin-x64", "bun-darwin-arm64"]);
  });
});

describe("tip-of-Bun compile contract", () => {
  test("every contract flag is a flag Bun's own CLI declares (docs/snippets/cli/build.mdx)", async () => {
    const help = Bun.spawnSync([process.execPath, "build", "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const text = `${help.stdout}${help.stderr}`;
    for (const flag of [
      "--compile",
      "--compile-exec-argv",
      ...COMPILE_NO_AUTOLOAD_ARGV,
    ]) {
      expect(text).toContain(flag);
    }
  });

  test("targets are exactly Bun.Build.CompileTarget (docs/compiler/executables.mdx)", () => {
    expect<string[]>([...BUN_COMPILE_TARGETS].sort()).toEqual(
      [
        "bun-darwin-x64",
        "bun-darwin-arm64",
        "bun-linux-x64",
        "bun-linux-arm64",
        "bun-linux-x64-musl",
        "bun-linux-x64-baseline-musl",
        "bun-linux-arm64-musl",
        "bun-windows-x64",
        "bun-windows-arm64",
      ].sort(),
    );
  });

  test("identifiers --compile defines itself are never registry constants", () => {
    for (const name of BUN_COMPILE_IMPLICIT_DEFINES) {
      expect(Object.hasOwn(BUILD_CONSTANTS, name)).toBe(false);
      expect(() =>
        compileArgv({
          entrypoint: "a.ts",
          outfile: "a",
          constants: null,
          extraDefines: { [name]: '"x"' },
        }),
      ).toThrow("ERR_BUILD_CONSTANT_UNKNOWN");
    }
  });

  test("Bun ad-hoc signs only arm64 Mach-O output", () => {
    const arm = { platform: "darwin", arch: "arm64", env: {} } as const;
    const x64 = { platform: "darwin", arch: "x64", env: {} } as const;
    expect(bunAdhocSignsOutput(undefined, arm)).toBe(true);
    expect(bunAdhocSignsOutput(undefined, x64)).toBe(false);
    expect(bunAdhocSignsOutput("bun-darwin-arm64", x64)).toBe(true);
    expect(bunAdhocSignsOutput("bun-darwin-x64", arm)).toBe(false);
    expect(bunAdhocSignsOutput("bun-linux-arm64", arm)).toBe(false);
    expect(
      bunAdhocSignsOutput(undefined, {
        ...arm,
        env: { BUN_NO_CODESIGN_MACHO_BINARY: "1" },
      }),
    ).toBe(false);
  });
});

describe("compileBinary (mocked runner)", () => {
  test("runs the bun executable with the contract argv", async () => {
    const seen: (readonly string[])[] = [];
    const out = await compileBinary(
      { entrypoint: "a.ts", outfile: "dist/a", constants: "prod" },
      (argv) => {
        seen.push(argv);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      "/opt/bun",
    );
    expect(seen).toEqual([
      [
        "/opt/bun",
        ...compileArgv({
          entrypoint: "a.ts",
          outfile: "dist/a",
          constants: "prod",
        }),
      ],
    ]);
    expect(out.outfile).toBe("dist/a");
  });

  test("a failed build throws CompileFailedError with its exit code and stderr", async () => {
    const err = await compileBinary(
      { entrypoint: "a.ts", outfile: "a", constants: null },
      async () => ({
        exitCode: 3,
        stdout: "",
        stderr: "error: Could not resolve\n",
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CompileFailedError);
    expect((err as CompileFailedError).code).toBe("ERR_COMPILE_FAILED");
    expect((err as CompileFailedError).exitCode).toBe(3);
    expect((err as CompileFailedError).message).toContain("Could not resolve");
  });
});

describe("scripts/compile_binary.ts argument parsing", () => {
  test("defaults to prod constants and no signature check", () => {
    expect(
      parseCompileBinaryCli(["--entry", "a.ts", "--out", "dist/a"], "linux"),
    ).toEqual({
      compile: { entrypoint: "a.ts", outfile: "dist/a", constants: "prod" },
      engine: "cli",
      signaturePolicy: null,
    });
  });

  test("--constants none, --compile-target and pass-through args", () => {
    expect(
      parseCompileBinaryCli(
        [
          "--entry=a.ts",
          "--out=a",
          "--constants=none",
          "--compile-target",
          "bun-linux-x64",
          "--",
          "--minify",
        ],
        "linux",
      ),
    ).toEqual({
      compile: {
        entrypoint: "a.ts",
        outfile: "a",
        constants: null,
        compileTarget: "bun-linux-x64",
        extraArgs: ["--minify"],
      },
      engine: "cli",
      signaturePolicy: null,
    });
  });

  test("--engine build selects the typed compileBuild() path with the same options", () => {
    expect(
      parseCompileBinaryCli(
        [
          "--entry",
          "a.ts",
          "--out",
          "dist/a",
          "--engine",
          "build",
          "--compile-target=bun-linux-arm64",
        ],
        "linux",
      ),
    ).toEqual({
      compile: {
        entrypoint: "a.ts",
        outfile: "dist/a",
        constants: "prod",
        compileTarget: "bun-linux-arm64",
      },
      engine: "build",
      signaturePolicy: null,
    });
  });

  test("the token-watch preset (--constants none) parses to tokenWatchBuildArgs' exact argv", () => {
    const parsed = parseCompileBinaryCli(
      [
        "--entry",
        "e.ts",
        "--out",
        "o",
        "--constants",
        "none",
        "--",
        "--minify",
      ],
      "linux",
    );
    if (typeof parsed === "string") throw new Error(parsed);
    expect(compileArgv(parsed.compile)).toEqual(
      tokenWatchBuildArgs({
        entrypoint: "e.ts",
        outfile: "o",
        extraArgs: ["--minify"],
      }),
    );
  });

  test("signature policies on a darwin host", () => {
    const local = parseCompileBinaryCli(
      ["--entry", "a.ts", "--out", "a", "--verify-signature", "local"],
      "darwin",
      { arch: "arm64", env: {} },
    );
    expect(typeof local === "object" && local.signaturePolicy).toBe(
      LOCAL_COMPILE_SIGNATURE_POLICY,
    );
    const release = parseCompileBinaryCli(
      ["--entry", "a.ts", "--out", "a", "--verify-signature=release"],
      "darwin",
    );
    expect(typeof release === "object" && release.signaturePolicy).toBe(
      RELEASE_SIGNATURE_POLICY,
    );
  });

  test("usage errors are strings, never a fallback", () => {
    const cases: [string[], NodeJS.Platform, RegExp][] = [
      [["--out", "a"], "linux", /--entry/],
      [["--entry", "a.ts"], "linux", /--out/],
      [
        ["--entry", "a.ts", "--out", "a", "--constants", "staging"],
        "linux",
        /ERR_BUILD_TARGET_INVALID/,
      ],
      [
        [
          "--entry",
          "a.ts",
          "--out",
          "a",
          "--compile-target",
          "bun-darwin-universal",
        ],
        "linux",
        /compile-target/,
      ],
      [
        ["--entry", "a.ts", "--out", "a", "--verify-signature", "strict"],
        "darwin",
        /local \| release/,
      ],
      [
        ["--entry", "a.ts", "--out", "a", "--verify-signature", "local"],
        "linux",
        /needs a macOS host/,
      ],
      [
        [
          "--entry",
          "a.ts",
          "--out",
          "a",
          "--compile-target",
          "bun-linux-x64",
          "--verify-signature",
          "local",
        ],
        "darwin",
        /needs a darwin binary/,
      ],
      [["--entry", "a.ts", "--out", "a", "--bogus"], "linux", /bogus/],
      [
        ["--entry", "a.ts", "--out", "a", "--engine", "spawn"],
        "linux",
        /--engine=spawn \(expected cli \| build\)/,
      ],
      [
        ["--entry", "a.ts", "--out", "a", "--engine=build", "--", "--minify"],
        "linux",
        /--engine build takes typed options only/,
      ],
      [
        [
          "--entry",
          "a.ts",
          "--out",
          "a",
          "--compile-target",
          "bun-darwin-x64",
          "--verify-signature",
          "local",
        ],
        "darwin",
        /ad-hoc signs/,
      ],
    ];
    for (const [argv, host, re] of cases) {
      const res = parseCompileBinaryCli(argv, host);
      expect(typeof res).toBe("string");
      expect(res as string).toMatch(re);
    }
  });
});
