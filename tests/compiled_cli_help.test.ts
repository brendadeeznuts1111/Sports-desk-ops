/**
 * Regression: a `bun build --compile` sdo-cli must answer `--help` without re-spawning itself.
 * `process.execPath` is the compiled binary there, so the live `bun run --help` read must resolve
 * a separate `bun` via `Bun.which` (or skip the live surface) instead of recursing forever.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BunRuntimeUnavailableError,
  requireBunExecutable,
  resolveBunExecutable,
} from "../lib/bun_cli_flags.ts";

const ROOT = path.join(import.meta.dir, "..");
const CLI = path.join(ROOT, "cli/sportsdesk_cli.ts");
const HELP_BUDGET_MS = 5_000;

describe("resolveBunExecutable", () => {
  test("from source it is process.execPath (the pinned runtime)", () => {
    expect(resolveBunExecutable()).toBe(process.execPath);
    expect(
      resolveBunExecutable({
        isStandaloneExecutable: false,
        execPath: "/x/bun",
      }),
    ).toBe("/x/bun");
  });

  test("from a compiled executable it is Bun.which('bun'), never the executable itself", () => {
    expect(
      resolveBunExecutable({
        isStandaloneExecutable: true,
        execPath: "/opt/sdo-cli",
        which: () => "/usr/bin/bun",
      }),
    ).toBe("/usr/bin/bun");
    expect(
      resolveBunExecutable({
        isStandaloneExecutable: true,
        execPath: "/opt/sdo-cli",
        which: () => "/opt/sdo-cli",
      }),
    ).toBeNull();
    expect(
      resolveBunExecutable({
        isStandaloneExecutable: true,
        execPath: "/opt/sdo-cli",
        which: () => null,
      }),
    ).toBeNull();
  });

  test("requireBunExecutable fails loudly with a named error", () => {
    let caught: unknown;
    try {
      requireBunExecutable({
        isStandaloneExecutable: true,
        execPath: "/opt/sdo-cli",
        which: () => null,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BunRuntimeUnavailableError);
    expect((caught as Error).name).toBe("BunRuntimeUnavailableError");
    expect((caught as Error).message).toContain("/opt/sdo-cli");
  });
});

describe("compiled sdo-cli --help", () => {
  let dir = "";
  let binary = "";

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sdo-cli-help-"));
    binary = path.join(dir, "sdo-cli");
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        CLI,
        "--compile",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        "--outfile",
        binary,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: 120_000 },
    );
    if (build.exitCode !== 0) {
      throw new Error(
        `compile failed (${build.exitCode}): ${build.stderr.toString().slice(0, 400)}`,
      );
    }
  }, 120_000);

  afterAll(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  function runHelp(pathEnv: string) {
    const started = performance.now();
    const result = Bun.spawnSync([binary, "--help"], {
      cwd: dir,
      env: { PATH: pathEnv, HOME: dir, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: HELP_BUDGET_MS,
      killSignal: "SIGKILL",
    });
    return { result, elapsedMs: performance.now() - started };
  }

  test(
    "with a real bun on PATH: exits 0 within 5 s and prints the live bun run surface",
    () => {
      const { result, elapsedMs } = runHelp(path.dirname(process.execPath));
      expect(result.signalCode ?? null).toBeNull();
      expect(result.exitedDueToTimeout ?? false).toBe(false);
      expect(result.exitCode).toBe(0);
      expect(elapsedMs).toBeLessThan(HELP_BUDGET_MS);
      expect(result.stdout.toString()).toContain("--profile-cpu");
      expect(result.stderr.toString()).not.toContain(
        "BunRuntimeUnavailableError",
      );
    },
    HELP_BUDGET_MS * 2,
  );

  test(
    "with no bun on PATH: exits 0 within 5 s and skips the live surface by name",
    () => {
      const { result, elapsedMs } = runHelp(path.join(dir, "no-bun-here"));
      expect(result.signalCode ?? null).toBeNull();
      expect(result.exitedDueToTimeout ?? false).toBe(false);
      expect(result.exitCode).toBe(0);
      expect(elapsedMs).toBeLessThan(HELP_BUDGET_MS);
      expect(result.stderr.toString()).toContain("BunRuntimeUnavailableError");
    },
    HELP_BUDGET_MS * 2,
  );
});
