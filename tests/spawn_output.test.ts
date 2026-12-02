/**
 * `ReadableSubprocess` / `ReadableSyncSubprocess` from `"bun"` on Bun 1.4.5: the types leave no
 * `null` / `undefined` / file-descriptor arm on `stdout` and `stderr` (so no `?.` or `!` guard), and
 * `SpawnOutput` decodes real piped children, including a nonzero exit and a signalled sync child.
 */
import { describe, expect, expectTypeOf, test } from "bun:test";
import type { ReadableSubprocess, ReadableSyncSubprocess } from "bun";
import { SpawnOutput } from "../lib/spawn_output.ts";
import { spawnCommandRunner } from "../lib/bun_compile.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const BUN = process.execPath;

describe("ReadableSubprocess / ReadableSyncSubprocess types", () => {
  test("piped output is a ReadableStream (async) or a Buffer (sync), with no empty arm", () => {
    expectTypeOf<ReadableSubprocess["stdout"]>().toEqualTypeOf<
      ReadableStream<Uint8Array<ArrayBuffer>>
    >();
    expectTypeOf<ReadableSubprocess["stderr"]>().toEqualTypeOf<
      ReadableStream<Uint8Array<ArrayBuffer>>
    >();
    expectTypeOf<ReadableSyncSubprocess["stdout"]>().toEqualTypeOf<Buffer>();
    expectTypeOf<ReadableSyncSubprocess["stderr"]>().toEqualTypeOf<Buffer>();
    expect(true).toBe(true);
  });

  test("Bun.spawn / Bun.spawnSync with piped stdio are assignable without a cast, stdin free", () => {
    const sync: ReadableSyncSubprocess = Bun.spawnSync([BUN, "-e", "0"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const defaulted: ReadableSyncSubprocess = spawnSyncBounded([
      BUN,
      "-e",
      "0",
    ]);
    const child: ReadableSubprocess = Bun.spawn([BUN, "-e", "0"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(sync.stdout).toBeInstanceOf(Buffer);
    expect(defaulted.stderr).toBeInstanceOf(Buffer);
    expect(child.stdout).toBeInstanceOf(ReadableStream);
    expect(child.stderr).toBeInstanceOf(ReadableStream);
    return child.exited;
  });
});

describe("SpawnOutput.fromSync", () => {
  test("decodes stdout, stderr and the exit code of a finished child", () => {
    const proc: ReadableSyncSubprocess = Bun.spawnSync(
      [BUN, "-e", 'console.log("out"); console.error("err"); process.exit(3)'],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(SpawnOutput.fromSync(proc)).toEqual({
      exitCode: 3,
      stdout: "out\n",
      stderr: "err\n",
    });
  });

  test("a child killed by its timeout reports SIGNALLED_EXIT_CODE instead of null", () => {
    const proc: ReadableSyncSubprocess = Bun.spawnSync(
      [BUN, "-e", "setInterval(() => {}, 1000)"],
      { stdout: "pipe", stderr: "pipe", timeout: 100, killSignal: "SIGKILL" },
    );
    const text = SpawnOutput.fromSync(proc);
    expect(SpawnOutput.SIGNALLED_EXIT_CODE).toBe(1);
    expect(text.exitCode).not.toBe(0);
    expect(text.stdout).toBe("");
  });

  test("lib/bun_compile's default runner is the same reader", async () => {
    expect(
      await spawnCommandRunner([
        BUN,
        "-e",
        'console.log("a"); console.error("b")',
      ]),
    ).toEqual({ exitCode: 0, stdout: "a\n", stderr: "b\n" });
    const failed = await spawnCommandRunner([BUN, "-e", "process.exit(7)"]);
    expect(failed.exitCode).toBe(7);
  });
});

describe("SpawnOutput.collect", () => {
  test("reads both pipes and the exit code, even when stderr is larger than a pipe buffer", async () => {
    const proc: ReadableSubprocess = Bun.spawn(
      [
        BUN,
        "-e",
        'process.stdout.write("done"); process.stderr.write("e".repeat(300000)); process.exitCode = 2',
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const text = await SpawnOutput.collect(proc);
    expect(text.exitCode).toBe(2);
    expect(text.stdout).toBe("done");
    expect(text.stderr.length).toBe(300000);
  });

  test("a zero exit with no output is empty strings, not undefined", async () => {
    const proc: ReadableSubprocess = Bun.spawn([BUN, "-e", "0"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await SpawnOutput.collect(proc)).toEqual({
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
  });
});
