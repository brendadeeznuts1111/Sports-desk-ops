/**
 * @file tests/fixtures.ts
 * @description Shared test fixtures for this repo. The IPC endpoint fixture
 * swaps platform-specific transports during setup/teardown (Windows named
 * pipe on win32, Unix domain socket on POSIX) behind one interface, so test
 * bodies stay identical on every OS. Bun 1.4.5 has no `test.extend` fixture
 * API, so lifecycle is explicit `createIpcEndpoint()` / `close()` in
 * `beforeAll`/`afterAll`; when `extend` lands on the pin this becomes a
 * file-scoped fixture with the same test-body surface.
 */

import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface IpcEndpoint {
  /** Unix socket path or Windows named pipe path. */
  readonly address: string;
  /** Platform-agnostic fetch helper targeting the IPC server. */
  readonly request: (path?: string, init?: RequestInit) => Promise<Response>;
  /** Stop the server and remove the socket file (POSIX). Idempotent. */
  readonly close: () => Promise<void>;
}

/** True when the running platform is one of `platforms`. */
export const isPlatform = (...platforms: readonly NodeJS.Platform[]): boolean =>
  platforms.includes(process.platform);

/** `test.if` gated on `isPlatform(...)`. */
export const testOn = (...platforms: readonly NodeJS.Platform[]) =>
  test.if(isPlatform(...platforms));

/** `describe.if` gated on `isPlatform(...)`. */
export const describeOn = (...platforms: readonly NodeJS.Platform[]) =>
  describe.if(isPlatform(...platforms));

/**
 * True when `command` resolves and runs (`--version` exits 0) on PATH.
 * For gating environment-dependent suites (`test.skipIf(!hasCommand("git"))`)
 * instead of failing in tarball/no-tool environments. Spawn failures count
 * as absent.
 *
 * Contract: the probe is exactly `<command> --version` → exit 0. Tools
 * that exit non-zero on `--version` (or need a different probe) are
 * misclassified as absent — pinned by test with a fake binary so the
 * assumption is explicit, not accidental. Pass `versionFlag` only for
 * tools with a genuinely different probe spelling.
 */
export function hasCommand(
  command: string,
  versionFlag = "--version",
): boolean {
  try {
    const probe = Bun.spawnSync([command, versionFlag], {
      stdout: "ignore",
      stderr: "ignore",
    });
    return probe.exitCode === 0;
  } catch {
    // ignore: spawn failure (ENOENT) means the command is absent
    return false;
  }
}

/**
 * Starts a loopback IPC server (Bun.serve `unix:` handles both transports)
 * answering JSON `{ platform, path }`, and returns its endpoint. The caller
 * owns teardown via `close()` — pair with `beforeAll`/`afterAll`.
 */
export async function createIpcEndpoint(): Promise<IpcEndpoint> {
  const id = `bun-ipc-${crypto.randomUUID()}`;
  const isWin = process.platform === "win32";
  const address = isWin ? `\\\\.\\pipe\\${id}` : join(tmpdir(), `${id}.sock`);

  const server = Bun.serve({
    unix: address,
    fetch(req) {
      const url = new URL(req.url);
      return Response.json({
        platform: process.platform,
        path: url.pathname,
      });
    },
  });

  let closed = false;
  return {
    address,
    request: (path = "/", init) =>
      fetch(`http://localhost${path}`, { ...init, unix: address }),
    close: async () => {
      if (closed) return;
      closed = true;
      await server.stop(true);
      if (!isWin) rmSync(address, { force: true });
    },
  };
}

export { describe, expect };
