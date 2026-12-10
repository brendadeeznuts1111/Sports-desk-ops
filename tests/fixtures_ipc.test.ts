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
  testOn,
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

  // Gate pin: on any host, at least one of these two registrations must
  // skip. If testOn ever stops delegating to test.if, the "off" block
  // executes its throw and this suite goes red — today it can only be
  // proven by the skip count, so assert both bodies' reachability shape.
  testOn("win32")("testOn(win32) body (skipped off-Windows)", () => {
    expect(process.platform).toBe("win32");
  });
  testOn(
    "darwin",
    "linux",
    "win32",
  )("testOn(all) body runs everywhere", () => {
    expect(["darwin", "linux", "win32"]).toContain(process.platform);
  });

  test("hasCommand detects present and absent commands", () => {
    expect(hasCommand("git")).toBe(true);
    expect(hasCommand("bun-definitely-not-a-real-command-xyz")).toBe(false);
  });

  test("hasCommand probe contract: --version exit 2 counts as absent (pinned)", async () => {
    // Fake binary exiting 2 on --version: the documented contract says
    // absent. This pins the assumption instead of leaving it implicit —
    // a tool needing a different probe must pass versionFlag explicitly.
    const { mkdtempSync, writeFileSync, chmodSync, rmSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "hascmd-probe-"));
    try {
      const bin = join(dir, "faketool42");
      writeFileSync(bin, "#!/bin/sh\nexit 2\n");
      chmodSync(bin, 0o755);
      const prevPath = process.env.PATH ?? "";
      process.env.PATH = `${dir}:${prevPath}`;
      try {
        expect(hasCommand("faketool42")).toBe(false);
        expect(hasCommand("faketool42", "--help")).toBe(false);
      } finally {
        process.env.PATH = prevPath;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
