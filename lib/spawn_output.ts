/**
 * @file lib/spawn_output.ts
 * @description Reads the piped output of `Bun.spawn` / `Bun.spawnSync` children.
 *
 * `ReadableSubprocess` and `ReadableSyncSubprocess` from `"bun"` are the child types whose stdout and
 * stderr are both `"pipe"` (`@types/bun@1.4.5`, `bun.d.ts`): `stdout` / `stderr` are a
 * `ReadableStream` (async) or a `Buffer` (sync), never `null`, `undefined` or a file descriptor. A
 * wrapper that declares its child with one of them needs no `proc.stdout?.` guard and no `!`
 * assertion, and a wrapper that is handed a child without piped output stops compiling instead of
 * returning an empty string at runtime.
 */
import type { ReadableSubprocess, ReadableSyncSubprocess } from "bun";

/** Exit code and decoded output of one finished child. */
export interface SpawnText {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class SpawnOutput {
  /** Exit code reported for a sync child that was killed by a signal (no numeric code). */
  static readonly SIGNALLED_EXIT_CODE = 1;

  /** Decode a finished sync child; a missing exit code (signal, timeout) becomes `SIGNALLED_EXIT_CODE`. */
  static fromSync(proc: ReadableSyncSubprocess): SpawnText {
    return {
      exitCode: proc.exitCode ?? SpawnOutput.SIGNALLED_EXIT_CODE,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    };
  }

  /** Read stdout and stderr to the end while the child exits, so neither pipe can fill and stall it. */
  static async collect(proc: ReadableSubprocess): Promise<SpawnText> {
    const [stdout, stderr, exitCode] = await Promise.all([
      proc.stdout.text(),
      proc.stderr.text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  }
}
