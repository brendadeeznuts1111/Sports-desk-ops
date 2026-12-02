/**
 * `runNshSignVerify` (`nsh:sign:verify`) with an injected `nsh` runner: argv per step, the happy
 * path and every fail-closed branch, without an `nsh` binary or real keys.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type NshCapturedRun,
  NSH_SIGN_VERIFY_CERT_DAYS,
  nshSignVerifyArgv,
  nshSignVerifyPaths,
  parseNshCliOutput,
  runNshSignVerify,
} from "../scripts/nsh_desk_cli.ts";

const APP_ID = "app.example.signing";
const SHA = "a".repeat(64);
const dir = mkdtempSync(path.join(tmpdir(), "nsh-sign-pipeline-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function appDir(manifest: Record<string, unknown>): string {
  const d = mkdtempSync(path.join(dir, "app-"));
  writeFileSync(path.join(d, "nsh.json"), JSON.stringify(manifest));
  return d;
}
const APP = appDir({ id: APP_ID, version: "1.0.0", build: 3 });

const res = (exitCode: number, stdout = "", stderr = ""): NshCapturedRun => ({
  exitCode,
  durationMs: 1,
  stdout,
  stderr,
  parsed: parseNshCliOutput(`${stdout}\n${stderr}`),
});

type Step =
  "keygen" | "certify" | "publish" | "verify" | "revoke" | "verify-revoked";

function fakeNsh(overrides: Partial<Record<Step, NshCapturedRun>> = {}) {
  const calls: (readonly string[])[] = [];
  let keygens = 0;
  const run = async (args: readonly string[]): Promise<NshCapturedRun> => {
    calls.push(args);
    const step: Step =
      args[0] === "verify" && args.includes("--revocations")
        ? "verify-revoked"
        : (args[0] as Step);
    if (overrides[step]) return overrides[step]!;
    switch (step) {
      case "keygen":
        keygens += 1;
        return res(
          0,
          `key ${keygens === 1 ? "1111111111111111" : "2222222222222222"}: ${args[1]}.secret (keep it secret), ${args[1]}.pub\n`,
        );
      case "verify":
        return res(
          0,
          `valid: ${APP_ID} 1.0.0 (build 3), release key 2222222222222222, sha256 ${SHA}, 0 assets\n`,
        );
      case "verify-revoked":
        return res(1, "", "error: package revoked\n");
      default:
        return res(0, "✓ done\n");
    }
  };
  return { run, calls };
}

const quiet = { quiet: true, packageSize: async () => 42_000 } as const;

describe("nshSignVerifyArgv", () => {
  test("every step's argv is fixed and scoped to the scratch directory", () => {
    const paths = nshSignVerifyPaths("/scratch", APP_ID);
    expect(paths.pkgPath).toBe(`/scratch/${APP_ID}.nshpkg`);
    const argv = nshSignVerifyArgv("/app", APP_ID, paths);
    expect(argv.keygenRoot).toEqual(["keygen", "/scratch/root"]);
    expect(argv.keygenRelease).toEqual(["keygen", "/scratch/release"]);
    expect(argv.certify).toEqual([
      "certify",
      "--root",
      "/scratch/root.secret",
      "--key",
      "/scratch/release.pub",
      "--apps",
      APP_ID,
      "--days",
      String(NSH_SIGN_VERIFY_CERT_DAYS),
      "-o",
      "/scratch/release.cert",
    ]);
    expect(argv.publish).toEqual([
      "publish",
      "/app",
      "--key",
      "/scratch/release.secret",
      "--cert",
      "/scratch/release.cert",
      "-o",
      paths.pkgPath,
    ]);
    expect(argv.verify).toEqual([
      "verify",
      "--root",
      "/scratch/root.pub",
      paths.pkgPath,
    ]);
    expect(argv.revoke(SHA)).toEqual([
      "revoke",
      "--root",
      "/scratch/root.secret",
      "--sequence",
      "1",
      "--package",
      SHA,
      "-o",
      "/scratch/revocations.bin",
    ]);
    expect(argv.verifyRevoked).toEqual([
      "verify",
      "--root",
      "/scratch/root.pub",
      "--revocations",
      "/scratch/revocations.bin",
      paths.pkgPath,
    ]);
    expect(() => argv.revoke("not-a-digest")).toThrow("64-hex");
  });
});

describe("runNshSignVerify (mocked nsh)", () => {
  test("happy path runs all seven steps and reports ok", async () => {
    const { run, calls } = fakeNsh();
    const report = await runNshSignVerify(dir, APP, { ...quiet, run });
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report).toMatchObject({
      appId: APP_ID,
      version: "1.0.0",
      build: 3,
      rootKeyId: "1111111111111111",
      releaseKeyId: "2222222222222222",
      packageBytes: 42_000,
      packageSha256: SHA,
      verifiedValid: true,
      revocationRejected: true,
    });
    expect(calls.map((c) => c[0])).toEqual([
      "keygen",
      "keygen",
      "certify",
      "publish",
      "verify",
      "revoke",
      "verify",
    ]);
  });

  test("a manifest without an id fails instead of signing a default id", async () => {
    const { run, calls } = fakeNsh();
    const report = await runNshSignVerify(dir, appDir({ version: "1.0.0" }), {
      ...quiet,
      run,
    });
    expect(report.ok).toBe(false);
    expect(report.errors[0]).toContain('no string "id"');
    expect(calls).toEqual([]);
  });

  const failures: [
    string,
    Partial<Record<Step, NshCapturedRun>>,
    RegExp,
    number,
  ][] = [
    [
      "keygen",
      { keygen: res(2, "", "keygen boom") },
      /keygen root failed \(2\)/,
      2,
    ],
    [
      "certify",
      { certify: res(1, "", "bad root") },
      /certify failed \(1\): bad root/,
      3,
    ],
    ["publish", { publish: res(1, "", "no bytecode") }, /publish failed/, 4],
    [
      "verify invalid",
      { verify: res(1, "invalid: signature mismatch") },
      /verify failed \(1\)/,
      5,
    ],
    [
      "verify wrong app",
      {
        verify: res(
          0,
          `valid: other.app 1.0.0 (build 3), release key 22, sha256 ${SHA}\n`,
        ),
      },
      /appId mismatch/,
      5,
    ],
    ["revoke", { revoke: res(1, "", "revoke boom") }, /revoke failed/, 6],
    [
      "revoked package still verifies",
      {
        "verify-revoked": res(
          0,
          `valid: ${APP_ID} 1.0.0 (build 3), release key 22, sha256 ${SHA}\n`,
        ),
      },
      /expected revoked package to be rejected/,
      7,
    ],
    [
      "rejected for another reason",
      { "verify-revoked": res(1, "", "error: io") },
      /expected revoked package/,
      7,
    ],
  ];
  for (const [name, overrides, re, steps] of failures) {
    test(`fails closed: ${name}`, async () => {
      const { run, calls } = fakeNsh(overrides);
      const report = await runNshSignVerify(dir, APP, { ...quiet, run });
      expect(report.ok).toBe(false);
      expect(report.errors.join("\n")).toMatch(re);
      expect(calls).toHaveLength(steps);
    });
  }

  test("fails closed when publish leaves no or an empty package", async () => {
    for (const [size, re] of [
      [null, /missing output/],
      [0, /is empty/],
    ] as const) {
      const { run, calls } = fakeNsh();
      const report = await runNshSignVerify(dir, APP, {
        quiet: true,
        run,
        packageSize: async () => size,
      });
      expect(report.ok).toBe(false);
      expect(report.errors.join("\n")).toMatch(re);
      expect(calls).toHaveLength(4);
    }
  });

  test("a valid verify without a digest cannot pass (revocation unprovable)", async () => {
    const { run, calls } = fakeNsh({
      verify: res(0, `valid: ${APP_ID} 1.0.0 (build 3), release key 22\n`),
    });
    const report = await runNshSignVerify(dir, APP, { ...quiet, run });
    expect(report.ok).toBe(false);
    expect(report.verifiedValid).toBe(false);
    expect(calls).toHaveLength(5);
  });
});
