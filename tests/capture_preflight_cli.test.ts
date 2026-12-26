import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CapturePreflightCli } from "../scripts/capture/preflight.ts";
import {
  EffectBunDns,
  LiveResolver,
  TestResolver,
} from "../lib/effect_bun_dns.ts";

const restores: Array<() => void> = [];

afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

function spyEgress(): Record<
  string,
  { readonly mock: { readonly calls: unknown[][] } }
> {
  const spies = {
    lookup: spyOn(Bun.dns, "lookup"),
    prefetch: spyOn(Bun.dns, "prefetch"),
    preconnect: spyOn(fetch, "preconnect"),
    connect: spyOn(Bun, "connect"),
  };
  for (const spy of Object.values(spies)) {
    restores.push(() => spy.mockRestore());
  }
  return spies;
}

function counts(
  spies: Record<string, { readonly mock: { readonly calls: unknown[][] } }>,
): Record<string, number> {
  return {
    lookup: spies.lookup!.mock.calls.length,
    prefetch: spies.prefetch!.mock.calls.length,
    preconnect: spies.preconnect!.mock.calls.length,
    connect: spies.connect!.mock.calls.length,
  };
}

const ZERO = { lookup: 0, prefetch: 0, preconnect: 0, connect: 0 };

describe("capture:preflight CLI args", () => {
  test("default args stay offline and preserve existing defaults", () => {
    expect(CapturePreflightCli.parse([])).toEqual({
      help: false,
      host: "fantasy402.com",
      port: 443,
      timeoutMs: 10_000,
      json: false,
      mode: "offline",
    });
  });

  test("existing flags still parse", () => {
    expect(
      CapturePreflightCli.parse([
        "--host",
        "www.fantasy402.com",
        "--port",
        "8443",
        "--timeout-ms",
        "2500",
        "--json",
      ]),
    ).toEqual({
      help: false,
      host: "www.fantasy402.com",
      port: 8443,
      timeoutMs: 2500,
      json: true,
      mode: "offline",
    });
    expect(CapturePreflightCli.parse(["--help"]).help).toBe(true);
  });

  test("--live selects mode live without running a lookup", () => {
    const spies = spyEgress();
    expect(CapturePreflightCli.parse(["--live"]).mode).toBe("live");
    expect(
      CapturePreflightCli.parse(["--host", "localhost", "--live"]).mode,
    ).toBe("live");
    expect(counts(spies)).toEqual(ZERO);
  });
});

describe("capture:preflight CLI run", () => {
  test("default run fails closed offline with zero DNS/TLS egress", async () => {
    const spies = spyEgress();
    const out: string[] = [];
    const err: string[] = [];
    const code = await CapturePreflightCli.run(["--json"], {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    });
    expect(code).toBe(1);
    const result = JSON.parse(out.join("\n")) as {
      ok: boolean;
      error: string | null;
      tls: unknown;
    };
    expect(result.ok).toBe(false);
    expect(result.tls).toBeNull();
    expect(result.error).toContain("offline_egress_disabled");
    expect(err.join("\n")).toContain("bun run capture:preflight");
    expect(counts(spies)).toEqual(ZERO);
  });

  test("program effect records the offline failure exit code", async () => {
    const spies = spyEgress();
    const recorded: number[] = [];
    const before = process.exitCode;
    await Effect.runPromise(
      CapturePreflightCli.program(["--host", "localhost"], {
        stdout: () => {},
        stderr: () => {},
        setExitCode: (code) => {
          recorded.push(code);
        },
      }),
    );
    expect(recorded).toEqual([1]);
    expect(process.exitCode).toBe(before);
    expect(counts(spies)).toEqual(ZERO);
  });

  test("hermetic TestResolver injection answers without external egress", async () => {
    const spies = spyEgress();
    const resolver = TestResolver({
      lookup: () =>
        Effect.succeed([{ address: "192.0.2.44", family: 4, ttl: 15 }]),
    });
    const out: string[] = [];
    const code = await CapturePreflightCli.run(
      ["--host", "desk.test", "--json"],
      {
        resolver,
        stdout: (text) => out.push(text),
        stderr: () => {},
      },
    );
    expect(code).toBe(0);
    const result = JSON.parse(out.join("\n")) as {
      ok: boolean;
      dns: ReadonlyArray<{ address: string; family: number; ttl: number }>;
      tls: unknown;
    };
    expect(result.ok).toBe(true);
    expect(result.dns).toEqual([{ address: "192.0.2.44", family: 4, ttl: 15 }]);
    expect(result.tls).toBeNull();
    expect(counts(spies)).toEqual(ZERO);
  });

  test("wrapped live resolver injection without --live stays offline", async () => {
    const spies = spyEgress();
    const out: string[] = [];
    const code = await CapturePreflightCli.run(
      ["--host", "localhost", "--json"],
      {
        resolver: Layer.merge(
          EffectBunDns.livePlatformLayer,
          Layer.merge(LiveResolver, Layer.empty),
        ) as Layer.Layer<import("../lib/effect_bun_dns.ts").ResolverTag>,
        stdout: (text) => out.push(text),
        stderr: () => {},
      },
    );
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("offline_egress_disabled");
    expect(counts(spies)).toEqual(ZERO);
  });

  test("importing the CLI module does not run main", async () => {
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        'await import("./scripts/capture/preflight.ts"); console.log("imported");',
      ],
      { cwd: import.meta.dir + "/..", stdout: "pipe", stderr: "pipe" },
    );
    const stdout = await new Response(proc.stdout).text();
    const exit = await proc.exited;
    expect(exit).toBe(0);
    expect(stdout.trim()).toBe("imported");
  });

  test("entry point default run exits 1 offline", async () => {
    const proc = Bun.spawn(
      [process.execPath, "scripts/capture/preflight.ts", "--json"],
      { cwd: import.meta.dir + "/..", stdout: "pipe", stderr: "pipe" },
    );
    const stdout = await new Response(proc.stdout).text();
    const exit = await proc.exited;
    expect(exit).toBe(1);
    expect(stdout).toContain("offline_egress_disabled");
  });
});
