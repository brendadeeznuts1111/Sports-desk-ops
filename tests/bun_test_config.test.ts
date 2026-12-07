/**
 * @file tests/bun_test_config.test.ts
 * @description Measured `[test]` bunfig.toml options on the pinned runtime.
 *
 * Each case writes a throwaway project with its own bunfig.toml and spawns `bun test` there, so
 * the assertions cover discovery, preloads, ignore patterns, retry/repeat defaults, randomized
 * order with a seed, the JUnit reporter path, and `.env.test` loading. CLI overrides are measured
 * where the docs claim they replace (not merge with) the config value.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveNativeBunLintBin } from "../scripts/lint_native.ts";

// @bun-behavior: bun-test-config

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>, bunfig?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-test-config-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  if (bunfig !== undefined) {
    writeFileSync(join(dir, "bunfig.toml"), bunfig);
  }
  return dir;
}

function run(
  dir: string,
  args: readonly string[] = [],
  env: Record<string, string> = {},
): { exitCode: number | null; output: string } {
  const result = Bun.spawnSync([process.execPath, "test", ...args], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1", ...env },
  });
  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

function logLine(name: string): string {
  return [
    'import { appendFileSync } from "node:fs";',
    'import { test } from "bun:test";',
    `appendFileSync(process.env.RUN_LOG as string, "${name}\\n");`,
    `test("${name}", () => {});`,
  ].join("\n");
}

function lines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean);
}

describe("test discovery", () => {
  test("root limits scanning to the configured directory", () => {
    const log = join(mkdtempSync(join(tmpdir(), "bun-test-log-")), "root.log");
    const dir = project(
      {
        "src/in.test.ts": logLine("in"),
        "out.test.ts": logLine("out"),
      },
      '[test]\nroot = "src"\n',
    );
    const result = run(dir, [], { RUN_LOG: log });
    expect(result.exitCode).toBe(0);
    expect(lines(log)).toEqual(["in"]);
  });

  test("preload runs before the test file", () => {
    const log = join(
      mkdtempSync(join(tmpdir(), "bun-test-log-")),
      "preload.log",
    );
    const dir = project(
      {
        "preload.ts": [
          'import { appendFileSync } from "node:fs";',
          'appendFileSync(process.env.RUN_LOG as string, "preload\\n");',
          'process.env.PRELOADED = "1";',
        ].join("\n"),
        "test/preloaded.test.ts": [
          'import { expect, test } from "bun:test";',
          'test("sees preload", () => {',
          '  expect(process.env.PRELOADED).toBe("1");',
          "});",
        ].join("\n"),
      },
      '[test]\npreload = ["./preload.ts"]\n',
    );
    const result = run(dir, [], { RUN_LOG: log });
    expect(result.exitCode).toBe(0);
    expect(lines(log)).toEqual(["preload"]);
  });

  test("pathIgnorePatterns prunes matching files, and the CLI replaces the list", () => {
    const log = join(
      mkdtempSync(join(tmpdir(), "bun-test-log-")),
      "ignored.log",
    );
    const dir = project(
      {
        "ignored/ignored.test.ts": logLine("ignored"),
        "kept/kept.test.ts": logLine("kept"),
      },
      '[test]\npathIgnorePatterns = ["ignored/**"]\n',
    );
    const config = run(dir, [], { RUN_LOG: log });
    expect(config.exitCode).toBe(0);
    expect(lines(log)).toEqual(["kept"]);

    const cliLog = join(dir, "cli.log");
    const cli = run(dir, ["--path-ignore-patterns", "kept/**"], {
      RUN_LOG: cliLog,
    });
    expect(cli.exitCode).toBe(0);
    expect(lines(cliLog)).toEqual(["ignored"]);
  });
});

describe("test execution defaults", () => {
  test("retry in bunfig.toml retries a flaky test; --retry=0 does not disable it", () => {
    const dir = project(
      {
        "flaky.test.ts": [
          'import { expect, test } from "bun:test";',
          'import { existsSync, writeFileSync } from "node:fs";',
          'test("flaky", () => {',
          "  const marker = process.env.RETRY_MARKER as string;",
          "  if (!existsSync(marker)) {",
          '    writeFileSync(marker, "1");',
          '    throw new Error("first attempt");',
          "  }",
          "  expect(1).toBe(1);",
          "});",
        ].join("\n"),
      },
      "[test]\nretry = 1\n",
    );
    const passed = run(dir, [], { RETRY_MARKER: join(dir, "pass-marker") });
    expect(passed.exitCode).toBe(0);
    expect(passed.output).toContain("attempt 2");

    // Measured nuance: --retry=0 does not turn the bunfig retry off on 1.4.4.
    const zero = run(dir, ["--retry=0"], {
      RETRY_MARKER: join(dir, "zero-marker"),
    });
    expect(zero.exitCode).toBe(0);
  });

  test("rerunEach in bunfig.toml evaluates each file twice", () => {
    const log = join(mkdtempSync(join(tmpdir(), "bun-test-log-")), "rerun.log");
    const dir = project(
      {
        "rerun.test.ts": [
          'import { appendFileSync } from "node:fs";',
          'import { test } from "bun:test";',
          'appendFileSync(process.env.RUN_LOG as string, "run\\n");',
          'test("reruns", () => {});',
        ].join("\n"),
      },
      "[test]\nrerunEach = 2\n",
    );
    const result = run(dir, [], { RUN_LOG: log });
    expect(result.exitCode).toBe(0);
    expect(lines(log).length).toBe(2);
  });

  test("randomize with a seed produces the same order on a rerun", () => {
    const files = Object.fromEntries(
      ["a", "b", "c"].map((name) => [`${name}.test.ts`, logLine(name)]),
    );
    const dir = project(files, "[test]\nrandomize = true\nseed = 42\n");
    const firstLog = join(dir, "first.log");
    const secondLog = join(dir, "second.log");
    const first = run(dir, [], { RUN_LOG: firstLog });
    const second = run(dir, [], { RUN_LOG: secondLog });
    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(lines(secondLog)).toEqual(lines(firstLog));
  });

  test("randomize without a seed changes the order across runs", () => {
    const files = Object.fromEntries(
      ["a", "b", "c", "d", "e", "f", "g", "h"].map((name) => [
        `${name}.test.ts`,
        logLine(name),
      ]),
    );
    const dir = project(files, "[test]\nrandomize = true\n");
    const first = run(dir, [], { RUN_LOG: join(dir, "first.log") });
    const second = run(dir, [], { RUN_LOG: join(dir, "second.log") });
    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(lines(join(dir, "second.log"))).not.toEqual(
      lines(join(dir, "first.log")),
    );
  });

  test("seed without randomize is rejected", () => {
    const dir = project(
      { "a.test.ts": logLine("a") },
      "[test]\nseed = 2444615283\n",
    );
    const result = run(dir, [], { RUN_LOG: join(dir, "order.log") });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(
      '"seed" can only be used when "randomize" is true',
    );
  });

  test("a per-test retry overrides bunfig retry = 0", () => {
    const dir = project(
      {
        "flaky.test.ts": [
          'import { expect, test } from "bun:test";',
          'import { existsSync, writeFileSync } from "node:fs";',
          'test("flaky", () => {',
          "  const marker = process.env.RETRY_MARKER as string;",
          "  if (!existsSync(marker)) {",
          '    writeFileSync(marker, "1");',
          '    throw new Error("first");',
          "  }",
          "  expect(1).toBe(1);",
          "}, { retry: 1 });",
        ].join("\n"),
      },
      "[test]\nretry = 0\n",
    );
    const result = run(dir, [], { RETRY_MARKER: join(dir, "marker") });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("attempt 2");
  });

  test("--retry=1 does not override bunfig retry = 0", () => {
    const dir = project(
      {
        "flaky.test.ts": [
          'import { expect, test } from "bun:test";',
          'import { existsSync, writeFileSync } from "node:fs";',
          'test("flaky", () => {',
          "  const marker = process.env.RETRY_MARKER as string;",
          "  if (!existsSync(marker)) {",
          '    writeFileSync(marker, "1");',
          '    throw new Error("first");',
          "  }",
          "  expect(1).toBe(1);",
          "});",
        ].join("\n"),
      },
      "[test]\nretry = 0\n",
    );
    const result = run(dir, ["--retry=1"], {
      RETRY_MARKER: join(dir, "marker"),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("(fail) flaky");
    expect(result.output).not.toContain("attempt 2");
  });

  test("mockReset and restoreMocks leave a spy implementation and its calls", () => {
    const source = [
      'import { expect, spyOn, test } from "bun:test";',
      'const obj = { greet() { return "real"; } };',
      'const spy = spyOn(obj, "greet").mockImplementation(() => "mock");',
      'test("first", () => { expect(obj.greet()).toBe("mock"); });',
      'test("second", () => {',
      '  console.log("VALUE:" + obj.greet());',
      '  console.log("CALLS:" + spy.mock.calls.length);',
      "});",
    ].join("\n");
    for (const option of ["mockReset", "restoreMocks"]) {
      const dir = project(
        { "spy.test.ts": source },
        `[test]\n${option} = true\n`,
      );
      const result = run(dir);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("VALUE:mock");
      expect(result.output).toContain("CALLS:2");
    }
  });
});

describe("reporting and environment files", () => {
  test("[test.reporter] junit writes the configured XML path", () => {
    const dir = project(
      {
        "report.test.ts":
          'import { test } from "bun:test";\ntest("reported", () => {});',
      },
      '[test.reporter]\njunit = "junit.xml"\n',
    );
    const result = run(dir);
    expect(result.exitCode).toBe(0);
    const xml = readFileSync(join(dir, "junit.xml"), "utf8");
    expect(xml).toContain("<testsuites");
    expect(xml).toContain("reported");
  });

  test("a missing JUnit directory does not fail the tests", () => {
    const dir = project(
      {
        "report.test.ts":
          'import { test } from "bun:test";\ntest("reported", () => {});',
      },
      '[test.reporter]\njunit = "reports/junit.xml"\n',
    );
    const result = run(dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("(pass) reported");
    expect(result.output).toContain("JUnitReportFailed");
    expect(existsSync(join(dir, "reports/junit.xml"))).toBe(false);
  });

  test("the CLI JUnit flags write the file and keep the pass line", () => {
    const dir = project({
      "report.test.ts":
        'import { test } from "bun:test";\ntest("reported", () => {});',
    });
    const result = run(dir, [
      "--reporter=junit",
      "--reporter-outfile=./junit.xml",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("(pass) reported");
    const xml = readFileSync(join(dir, "junit.xml"), "utf8");
    expect(xml).toContain("<testsuites");
    expect(xml).toContain("reported");
  });

  test("a CLI JUnit outfile does not replace the bunfig path", () => {
    const dir = project(
      {
        "report.test.ts":
          'import { test } from "bun:test";\ntest("reported", () => {});',
      },
      '[test.reporter]\njunit = "from-config.xml"\n',
    );
    const result = run(dir, [
      "--reporter=junit",
      "--reporter-outfile=./from-cli.xml",
    ]);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(dir, "from-config.xml"))).toBe(true);
    expect(existsSync(join(dir, "from-cli.xml"))).toBe(false);
  });

  test("junit and coverage reporters run together", () => {
    const dir = project(
      {
        "lib.ts": "export function covered() { return 1; }\n",
        "report.test.ts": [
          'import { expect, test } from "bun:test";',
          'import { covered } from "./lib.ts";',
          'test("reported", () => { expect(covered()).toBe(1); });',
        ].join("\n"),
      },
      [
        "[test.reporter]",
        'junit = "./reports/junit.xml"',
        "",
        "[test]",
        "coverage = true",
        'coverageReporter = ["text", "lcov"]',
        "",
      ].join("\n"),
    );
    mkdirSync(join(dir, "reports"));
    const result = run(dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("% Lines");
    expect(readFileSync(join(dir, "reports/junit.xml"), "utf8")).toContain(
      "reported",
    );
    expect(readFileSync(join(dir, "coverage/lcov.info"), "utf8")).toContain(
      "SF:lib.ts",
    );
  });

  test(".env.test is loaded automatically", () => {
    const dir = project({
      ".env.test": "TEST_ENV_VAR=from-dotenv-test\n",
      "env.test.ts": [
        'import { expect, test } from "bun:test";',
        'test("reads .env.test", () => {',
        '  expect(process.env.TEST_ENV_VAR).toBe("from-dotenv-test");',
        "});",
      ].join("\n"),
    });
    const result = run(dir);
    expect(result.exitCode).toBe(0);
  });

  test(".env.test overrides .env, and NODE_ENV stays test", () => {
    const dir = project({
      ".env": "BUNFIG_FROM_ENV=from-env\nBUNFIG_SHARED=from-env\n",
      ".env.test":
        "BUNFIG_FROM_TEST=from-test\nBUNFIG_SHARED=from-test\nNODE_ENV=from-file\n",
      "env.test.ts": [
        'import { expect, test } from "bun:test";',
        'test("reads env files", () => {',
        '  expect(process.env.BUNFIG_FROM_ENV).toBe("from-env");',
        '  expect(process.env.BUNFIG_FROM_TEST).toBe("from-test");',
        '  expect(process.env.BUNFIG_SHARED).toBe("from-test");',
        '  expect(process.env.NODE_ENV).toBe("test");',
        "});",
      ].join("\n"),
    });
    const result = run(dir);
    expect(result.exitCode).toBe(0);
  });
});

describe("runtime, env, and newer [test] bunfig options", () => {
  test("[console].depth in bunfig.toml wins over --console-depth", () => {
    const dir = project(
      {
        "show.ts": "console.log({ a: { b: { c: { d: 1 } } } });\n",
      },
      "[console]\ndepth = 4\n",
    );
    const res = Bun.spawnSync(
      [process.execPath, "--console-depth=1", "run", "show.ts"],
      {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, NO_COLOR: "1" },
      },
    );
    expect(res.exitCode, res.stderr.toString()).toBe(0);
    expect(res.stdout.toString()).toContain("d: 1");
  });

  test("env = false and [env] file = false suppress automatic .env loading", () => {
    for (const bunfig of ["env = false\n", "[env]\nfile = false\n"]) {
      const dir = project(
        {
          ".env": "BUNFIG_ENV_PROBE=from-dotenv\n",
        },
        bunfig,
      );
      const env: Record<string, string | undefined> = {
        ...process.env,
        NO_COLOR: "1",
      };
      delete env.BUNFIG_ENV_PROBE;
      const res = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          'console.log(process.env.BUNFIG_ENV_PROBE ?? "unset")',
        ],
        {
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
          env,
        },
      );
      expect(res.exitCode, res.stderr.toString()).toBe(0);
      expect(res.stdout.toString().trim()).toBe("unset");
    }
  });

  test("[test] onlyFailures = true suppresses passing test lines", () => {
    const dir = project(
      {
        "only.test.ts": [
          'import { expect, test } from "bun:test";',
          'test("alpha", () => { expect(1).toBe(1); });',
          'test("beta", () => { expect(2).toBe(2); });',
        ].join("\n"),
      },
      "[test]\nonlyFailures = true\n",
    );
    const res = run(dir, ["./only.test.ts"]);
    expect(res.exitCode, res.output).toBe(0);
    expect(res.output).toContain("2 pass");
    expect(res.output).not.toContain("(pass) alpha");
    expect(res.output).not.toContain("(pass) beta");
  });

  test("[test] clearMocks = true is ignored on stable 1.4.4/1.4.5 and clears mock calls on canary", () => {
    const dir = project(
      {
        "clear.test.ts": [
          'import { expect, mock, test } from "bun:test";',
          "const fn = mock(() => 1);",
          'test("first", () => { fn(); expect(fn).toHaveBeenCalledTimes(1); });',
          'test("second", () => { expect(fn).toHaveBeenCalledTimes(0); });',
        ].join("\n"),
      },
      "[test]\nclearMocks = true\n",
    );
    const stableRes = run(dir, ["./clear.test.ts"]);
    expect(stableRes.exitCode).not.toBe(0);
    expect(stableRes.output).toContain("Received number of calls: 1");

    const canaryBin = resolveNativeBunLintBin();
    if (canaryBin !== null) {
      const canaryProc = Bun.spawnSync([canaryBin, "test", "./clear.test.ts"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, NO_COLOR: "1" },
      });
      const canaryOut =
        canaryProc.stdout.toString() + canaryProc.stderr.toString();
      expect(canaryProc.exitCode, canaryOut).toBe(0);
      expect(canaryOut).toContain("2 pass");
    }
  });
});

describe("install settings during bun test", () => {
  test("a missing import does not use the bunfig registry", () => {
    const dir = project(
      {
        "t.test.ts": [
          'import "definitely-not-a-real-pkg-xyz";',
          'import { test } from "bun:test";',
          'test("t", () => {});',
        ].join("\n"),
      },
      '[install]\nregistry = "http://127.0.0.1:9/"\n',
    );
    const result = run(dir);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(
      "Cannot find package 'definitely-not-a-real-pkg-xyz'",
    );
    expect(result.output).not.toContain("127.0.0.1");
  });

  test("a missing cafile does not fail a passing test", () => {
    const dir = project(
      {
        "t.test.ts": 'import { test } from "bun:test"; test("t", () => {});',
      },
      '[install]\ncafile = "/no/such/ca.pem"\n',
    );
    const result = run(dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("(pass) t");
  });
});

describe("options the configuration page adds", () => {
  test("a root array does not limit discovery", () => {
    const dir = project(
      {
        "src/a.test.ts": logLine("src"),
        "lib/b.test.ts": logLine("lib"),
        "top.test.ts": logLine("top"),
      },
      '[test]\nroot = ["src", "lib"]\n',
    );
    const result = run(dir, [], { RUN_LOG: join(dir, "root.log") });
    expect(result.exitCode).toBe(0);
    expect(lines(join(dir, "root.log")).sort()).toEqual(["lib", "src", "top"]);
  });

  test("concurrentTestGlob is per file and --concurrent covers the rest", () => {
    const body = (tag: string) =>
      [
        'import { appendFileSync } from "node:fs";',
        'import { test } from "bun:test";',
        'test("slow", async () => {',
        `  appendFileSync(process.env.RUN_LOG as string, "${tag}:slow-start\\n");`,
        "  await new Promise((resolve) => setTimeout(resolve, 30));",
        `  appendFileSync(process.env.RUN_LOG as string, "${tag}:slow-end\\n");`,
        "});",
        'test("fast", () => {',
        `  appendFileSync(process.env.RUN_LOG as string, "${tag}:fast\\n");`,
        "});",
      ].join("\n");
    const dir = project(
      {
        "concurrent-a.test.ts": body("c"),
        "plain.test.ts": body("p"),
      },
      '[test]\nconcurrentTestGlob = "**/concurrent-*.test.ts"\n',
    );
    const globLog = join(dir, "glob.log");
    const flagLog = join(dir, "flag.log");
    const glob = run(dir, [], { RUN_LOG: globLog });
    const flagged = run(dir, ["--concurrent"], { RUN_LOG: flagLog });
    expect(glob.exitCode).toBe(0);
    expect(flagged.exitCode).toBe(0);
    const tagged = (path: string, tag: string) =>
      lines(path)
        .filter((line) => line.startsWith(`${tag}:`))
        .map((line) => line.slice(2));
    expect(tagged(globLog, "c")).toEqual(["slow-start", "fast", "slow-end"]);
    expect(tagged(globLog, "p")).toEqual(["slow-start", "slow-end", "fast"]);
    expect(tagged(flagLog, "p")).toEqual(["slow-start", "fast", "slow-end"]);
  });

  test("a numeric coverage threshold fails a half-covered file", () => {
    const dir = project(
      {
        "lib.ts":
          "export function covered() { return 1; }\nexport function uncovered() { return 2; }\n",
        "cover.test.ts": [
          'import { expect, test } from "bun:test";',
          'import { covered } from "./lib.ts";',
          'test("covers one", () => { expect(covered()).toBe(1); });',
        ].join("\n"),
      },
      "[test]\ncoverage = true\ncoverageThreshold = 0.9\n",
    );
    const result = run(dir);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("1 pass");
    expect(result.output).toContain("% Lines");
    expect(result.output).toContain("50.00");
  });

  test("a statements-only threshold does not fail a fully covered file", () => {
    const dir = project(
      {
        "lib.ts": "export function covered() { return 1; }\n",
        "cover.test.ts": [
          'import { expect, test } from "bun:test";',
          'import { covered } from "./lib.ts";',
          'test("covers one", () => { expect(covered()).toBe(1); });',
        ].join("\n"),
      },
      "[test]\ncoverage = true\ncoverageThreshold = { statements = 0.99 }\n",
    );
    const result = run(dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("100.00");
  });

  test("coverage = false keeps --coverage from printing the table", () => {
    const files = {
      "lib.ts": "export function covered() { return 1; }\n",
      "cover.test.ts": [
        'import { expect, test } from "bun:test";',
        'import { covered } from "./lib.ts";',
        'test("covers one", () => { expect(covered()).toBe(1); });',
      ].join("\n"),
    };
    const disabled = project(files, "[test]\ncoverage = false\n");
    const overridden = run(disabled, ["--coverage"]);
    expect(overridden.exitCode).toBe(0);
    expect(overridden.output).not.toContain("% Lines");
    expect(existsSync(join(disabled, "coverage/lcov.info"))).toBe(false);

    const reporter = run(disabled, ["--coverage-reporter=text"]);
    expect(reporter.exitCode).toBe(0);
    expect(reporter.output).not.toContain("% Lines");

    const bare = project(files);
    const enabled = run(bare, ["--coverage"]);
    expect(enabled.exitCode).toBe(0);
    expect(enabled.output).toContain("% Lines");
  });

  test("happy-dom without the package still runs the file", () => {
    const dir = project(
      {
        "ok.test.ts": 'import { test } from "bun:test"; test("ok", () => {});',
      },
      '[test]\nenvironment = "happy-dom"\n',
    );
    const result = run(dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("(pass) ok");
  });

  test("preload scripts run in order, and a CLI --preload is added after them", () => {
    const files = {
      "a.ts":
        'import { appendFileSync } from "node:fs"; appendFileSync(process.env.RUN_LOG as string, "a\\n");',
      "b.ts":
        'import { appendFileSync } from "node:fs"; appendFileSync(process.env.RUN_LOG as string, "b\\n");',
      "t.test.ts": 'import { test } from "bun:test"; test("t", () => {});',
    };
    const configured = project(
      files,
      '[test]\npreload = ["./a.ts", "./b.ts"]\n',
    );
    const fromConfig = run(configured, [], {
      RUN_LOG: join(configured, "config.log"),
    });
    const fromCli = run(
      configured,
      ["--preload", "./a.ts", "--preload", "./b.ts"],
      {
        RUN_LOG: join(configured, "cli.log"),
      },
    );
    expect(fromConfig.exitCode).toBe(0);
    expect(fromCli.exitCode).toBe(0);
    expect(lines(join(configured, "config.log"))).toEqual(["a", "b"]);
    expect(lines(join(configured, "cli.log"))).toEqual(["a", "b"]);

    const onlyA = project(files, '[test]\npreload = ["./a.ts"]\n');
    const added = run(onlyA, ["--preload", "./b.ts"], {
      RUN_LOG: join(onlyA, "added.log"),
    });
    expect(added.exitCode).toBe(0);
    expect(lines(join(onlyA, "added.log"))).toEqual(["a", "b"]);
  });

  test("a preload can register beforeAll and afterAll", () => {
    const dir = project(
      {
        "setup.ts": [
          'import { appendFileSync } from "node:fs";',
          'import { afterAll, beforeAll } from "bun:test";',
          'beforeAll(() => appendFileSync(process.env.RUN_LOG as string, "before\\n"));',
          'afterAll(() => appendFileSync(process.env.RUN_LOG as string, "after\\n"));',
        ].join("\n"),
        "t.test.ts": [
          'import { appendFileSync } from "node:fs";',
          'import { test } from "bun:test";',
          'test("mid", () => appendFileSync(process.env.RUN_LOG as string, "test\\n"));',
        ].join("\n"),
      },
      '[test]\npreload = ["./setup.ts"]\n',
    );
    const result = run(dir, [], { RUN_LOG: join(dir, "hooks.log") });
    expect(result.exitCode).toBe(0);
    expect(lines(join(dir, "hooks.log"))).toEqual(["before", "test", "after"]);
  });

  test("a preload can mock.module a dependency", () => {
    const dir = project(
      {
        "dep.ts": 'export const value = "real";\n',
        "setup.ts": [
          'import { mock } from "bun:test";',
          'mock.module("./dep.ts", () => ({ value: "mocked" }));',
        ].join("\n"),
        "t.test.ts": [
          'import { expect, test } from "bun:test";',
          'import { value } from "./dep.ts";',
          'test("mocked", () => { expect(value).toBe("mocked"); });',
        ].join("\n"),
      },
      '[test]\npreload = ["./setup.ts"]\n',
    );
    const result = run(dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("(pass) mocked");
  });

  test("a string pathIgnorePatterns prunes a nested directory", () => {
    const dir = project(
      {
        "vendor/deep/a.test.ts": logLine("deep"),
        "kept/a.test.ts": logLine("kept"),
      },
      '[test]\npathIgnorePatterns = "vendor/**"\n',
    );
    const result = run(dir, [], { RUN_LOG: join(dir, "ignore.log") });
    expect(result.exitCode).toBe(0);
    expect(lines(join(dir, "ignore.log"))).toEqual(["kept"]);
  });

  test("smol reports the same heapStats after the same allocation", () => {
    const files = {
      "mem.test.ts": [
        'import { heapStats } from "bun:jsc";',
        'import { test } from "bun:test";',
        'test("mem", () => {',
        "  const chunks: Uint8Array[] = [];",
        "  for (let i = 0; i < 200; i++) chunks.push(new Uint8Array(64 * 1024));",
        "  Bun.gc(true);",
        "  const heap = heapStats();",
        "  console.log(JSON.stringify({",
        "    heapSize: heap.heapSize,",
        "    heapCapacity: heap.heapCapacity,",
        "    objectCount: heap.objectCount,",
        "  }));",
        "  if (chunks.length < 0) console.log(chunks);",
        "});",
      ].join("\n"),
    };
    const readHeap = (output: string) => {
      const match = output.match(
        /\{"heapSize":\d+,"heapCapacity":\d+,"objectCount":\d+\}/,
      );
      expect(match?.[0]).toBeDefined();
      return JSON.parse(match?.[0] ?? "{}") as {
        heapSize: number;
        heapCapacity: number;
        objectCount: number;
      };
    };
    const plain = run(project(files));
    const flagged = run(project(files), ["--smol"]);
    const configured = run(project(files, "[test]\nsmol = true\n"));
    expect(plain.exitCode).toBe(0);
    expect(flagged.exitCode).toBe(0);
    expect(configured.exitCode).toBe(0);
    const baseline = readHeap(plain.output);
    expect(readHeap(flagged.output)).toEqual(baseline);
    expect(readHeap(configured.output)).toEqual(baseline);
  });
});

describe("coverage settings", () => {
  const halfCovered = {
    "lib.ts":
      "export function covered() { return 1; }\nexport function uncovered() { return 2; }\n",
    "cover.test.ts": [
      'import { expect, test } from "bun:test";',
      'import { covered } from "./lib.ts";',
      'test("covers one", () => { expect(covered()).toBe(1); });',
    ].join("\n"),
  };

  test("coverageDir receives the lcov report", () => {
    const dir = project(
      halfCovered,
      [
        "[test]",
        "coverage = true",
        'coverageReporter = ["text", "lcov"]',
        'coverageDir = "./reports/cov"',
        "",
      ].join("\n"),
    );
    const result = run(dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("% Lines");
    expect(readFileSync(join(dir, "reports/cov/lcov.info"), "utf8")).toContain(
      "SF:lib.ts",
    );
    expect(existsSync(join(dir, "coverage/lcov.info"))).toBe(false);
  });

  test("coverageSkipTestFiles drops the test file from the table", () => {
    const included = run(
      project(
        halfCovered,
        "[test]\ncoverage = true\ncoverageSkipTestFiles = false\n",
      ),
    );
    const skipped = run(
      project(
        halfCovered,
        "[test]\ncoverage = true\ncoverageSkipTestFiles = true\n",
      ),
    );
    expect(included.exitCode).toBe(0);
    expect(skipped.exitCode).toBe(0);
    expect(included.output).toContain("cover.test.ts |");
    expect(skipped.output).not.toContain("cover.test.ts |");
    expect(skipped.output).toContain("lib.ts");
  });

  test("line and function thresholds are separate, and statements are not", () => {
    const at = (threshold: string) =>
      run(
        project(
          halfCovered,
          `[test]\ncoverage = true\ncoverageThreshold = ${threshold}\n`,
        ),
      );
    expect(at("{ lines = 0.4, functions = 0.4 }").exitCode).toBe(0);
    expect(at("{ lines = 0.9, functions = 0.4 }").exitCode).toBe(1);
    expect(at("{ lines = 0.4, functions = 0.9 }").exitCode).toBe(1);
    expect(
      at("{ lines = 0.4, functions = 0.4, statements = 0.99 }").exitCode,
    ).toBe(0);
  });

  test("coveragePathIgnorePatterns removes the file from the table and the threshold", () => {
    const dir = project(
      halfCovered,
      [
        "[test]",
        "coverage = true",
        "coverageThreshold = 0.9",
        'coveragePathIgnorePatterns = ["lib.ts"]',
        "",
      ].join("\n"),
    );
    const result = run(dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).not.toContain("lib.ts");
    expect(result.output).toContain("0.00");
  });

  test("coverageIgnoreSourcemaps changes the uncovered line range", () => {
    const files = {
      "lib.ts": [
        "export function covered() {",
        "  const x = 1;",
        "  return x;",
        "}",
        "",
        "export function uncovered() {",
        "  const y = 2;",
        "  return y;",
        "}",
        "",
      ].join("\n"),
      "cover.test.ts": halfCovered["cover.test.ts"],
    };
    const mapped = run(
      project(
        files,
        "[test]\ncoverage = true\ncoverageIgnoreSourcemaps = false\n",
      ),
    );
    const ignored = run(
      project(
        files,
        "[test]\ncoverage = true\ncoverageIgnoreSourcemaps = true\n",
      ),
    );
    expect(mapped.exitCode).toBe(0);
    expect(ignored.exitCode).toBe(0);
    expect(mapped.output).toContain("6-8");
    expect(mapped.output).toContain("50.00");
    expect(ignored.output).toContain("6-7");
    expect(ignored.output).toContain("66.67");
  });
});
