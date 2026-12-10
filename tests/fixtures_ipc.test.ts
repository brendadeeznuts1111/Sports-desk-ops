/**
 * @file tests/fixtures_ipc.test.ts
 * @description Pins the platform-swapping IPC fixture in `tests/fixtures.ts`:
 * one `createIpcEndpoint()` whose setup/teardown branch on `process.platform`
 * (Windows named pipe vs POSIX Unix socket) so test bodies stay identical on
 * every OS. Hermetic: loopback IPC only, socket removed on teardown.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  createIpcEndpoint,
  describeOn,
  hasCommand,
  isPlatform,
  type IpcEndpoint,
} from "./fixtures.ts";

let ipc: IpcEndpoint;

describeOn(
  "darwin",
  "linux",
  "win32",
)("ipcEndpoint fixture", () => {
  beforeAll(async () => {
    ipc = await createIpcEndpoint();
  });

  afterAll(async () => {
    await ipc.close();
  });

  test("communicates over local IPC transport", async () => {
    const res = await ipc.request("/health");
    const body = (await res.json()) as { platform: string; path: string };
    expect(res.status).toBe(200);
    expect(body).toEqual({ platform: process.platform, path: "/health" });
  });

  test("uses the platform-native address format", () => {
    if (process.platform === "win32") {
      expect(ipc.address.startsWith("\\\\.\\pipe\\")).toBe(true);
    } else {
      expect(ipc.address.endsWith(".sock")).toBe(true);
    }
  });
});

describe("platform gate helpers", () => {
  test("isPlatform matches the running platform", () => {
    expect(isPlatform(process.platform)).toBe(true);
    expect(isPlatform()).toBe(false);
  });

  test("hasCommand detects present and absent commands", () => {
    expect(hasCommand("git")).toBe(true);
    expect(hasCommand("bun-definitely-not-a-real-command-xyz")).toBe(false);
  });
});
