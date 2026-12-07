import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  KEYCHAIN_GUARD_BASELINE,
  KEYCHAIN_GUARD_ERROR,
  KEYCHAIN_GUARD_STRICT_ENV,
  KeychainGuard,
  KeychainGuardError,
} from "../lib/keychain_guard.ts";
import { readSecretOrNull } from "../lib/secrets.ts";

const ROOT = path.join(import.meta.dir, "..");
const SCRATCH = mkdtempSync(path.join(tmpdir(), "keychain-guard-"));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

/** Run the guard's own denial, then clear it so this test's afterEach stays green. */
function expectDenied(run: () => unknown, detail: RegExp): void {
  expect(run).toThrow(KeychainGuardError);
  const recorded = KeychainGuard.drain();
  expect(recorded.length).toBeGreaterThan(0);
  expect(recorded.join("\n")).toMatch(detail);
}

describe("KeychainGuard.classifySpawn", () => {
  test("refuses the keychain CLIs and shell wrappers around them", () => {
    for (const argv of [
      ["security", "find-generic-password", "-a", "R2_SECRET_ACCESS_KEY", "-w"],
      ["/usr/bin/security", "find-identity", "-v", "-p", "codesigning"],
      ["op", "read", "op://Private/f402/password"],
      ["/opt/homebrew/bin/op", "run", "--env-file=.env.op", "--", "bun"],
      ["sh", "-c", "security find-generic-password -w -a X"],
      ["/bin/bash", "-lc", "x=$(op read op://v/i/f) && echo ok"],
    ]) {
      expect(KeychainGuard.classifySpawn(argv, {}, ROOT)).not.toBeNull();
    }
  });

  test("lets ordinary commands, op --version and fakes under tmp through", () => {
    const fake = path.join(SCRATCH, "bin", "security");
    execFileSync("mkdir", ["-p", path.dirname(fake)]);
    writeFileSync(fake, "#!/bin/sh\necho fake\n");
    chmodSync(fake, 0o755);
    for (const argv of [
      ["git", "status"],
      ["op", "--version"],
      ["sh", "-c", "echo security is a word"],
      [fake, "find-generic-password"],
    ]) {
      expect(KeychainGuard.classifySpawn(argv, {}, ROOT)).toBeNull();
    }
    expect(
      KeychainGuard.classifySpawn(
        ["security", "find-generic-password"],
        { env: { PATH: path.dirname(fake) } },
        ROOT,
      ),
    ).toBeNull();
  });
});

describe("installed guard (bunfig [test] preload)", () => {
  test("Bun.secrets is the deny-all stand-in", () => {
    expectDenied(
      () =>
        Bun.secrets.get({
          service: "com.bookdeskops.sportsdesk",
          name: "F402_PASSWORD",
        }),
      /Bun\.secrets\.get\(com\.bookdeskops\.sportsdesk\/F402_PASSWORD\)/,
    );
    expectDenied(
      () =>
        Bun.secrets.set({ service: "sportsdesk-ops", name: "X", value: "v" }),
      /Bun\.secrets\.set/,
    );
  });

  test("the repo keychain module's default provider is refused even when it swallows the error", async () => {
    expect(
      await readSecretOrNull("com.bookdeskops.sportsdesk", "GSID"),
    ).toBeNull();
    expect(KeychainGuard.drain()).toEqual([
      expect.stringMatching(
        /^Bun\.secrets\.get\(com\.bookdeskops\.sportsdesk\/GSID\)( via .+)?$/,
      ),
    ]);
  });

  test("Bun.spawn, Bun.spawnSync and node:child_process refuse security / op", () => {
    expectDenied(
      () =>
        Bun.spawnSync(["security", "find-generic-password", "-w", "-a", "X"]),
      /spawn security find-generic-password/,
    );
    expectDenied(
      () => Bun.spawn(["op", "read", "op://Private/github/token"]),
      /spawn op read/,
    );
    expectDenied(
      () => execFileSync("security", ["find-generic-password", "-w"]),
      /spawn security/,
    );
  });

  test("children inherit the guard through BUN_OPTIONS", () => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'try { await Bun.secrets.get({ service: "com.bookdeskops.sportsdesk", name: "X" }); console.log("READ"); } catch (e) { console.log(e.code); }',
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(child.stdout.toString().trim()).toBe(KEYCHAIN_GUARD_ERROR);
    expect(KeychainGuard.drain()).toEqual([
      expect.stringMatching(
        /^child \d+: Bun\.secrets\.get\(com\.bookdeskops\.sportsdesk\/X\)( via .+)?$/,
      ),
    ]);
  });
});

describe("mutation proof: a test that reaches the real keychain fails", () => {
  const mutants: Record<string, string> = {
    "direct.test.ts": `import { test } from "bun:test";
test("direct Bun.secrets read", async () => {
  await Bun.secrets.get({ service: "com.bookdeskops.sportsdesk", name: "F402_PASSWORD" });
});`,
    "swallowed.test.ts": `import { test, expect } from "bun:test";
import { readSecretOrNull } from ${JSON.stringify(path.join(ROOT, "lib/secrets.ts"))};
test("default provider, error swallowed", async () => {
  expect(await readSecretOrNull("com.bookdeskops.sportsdesk", "GSID")).toBeNull();
});`,
    "security_cli.test.ts": `import { test } from "bun:test";
test("security CLI", () => {
  try { Bun.spawnSync(["security", "find-generic-password", "-w", "-a", "R2_SECRET_ACCESS_KEY"]); } catch {}
});`,
    "dx_exec.test.ts": `import { test, expect } from "bun:test";
test("dx exec --with r2 without the names in env", async () => {
  const child = Bun.spawn([${JSON.stringify(path.join(ROOT, "bin/dx"))}, "exec", "--with", "r2", "--", "true"], {
    cwd: ${JSON.stringify(ROOT)},
    env: { PATH: process.env.PATH ?? "", HOME: ${JSON.stringify(SCRATCH)}, DX_STATUS_OFFLINE: "1" },
    stdout: "ignore", stderr: "ignore",
  });
  await child.exited;
});`,
  };
  const control = `import { test, expect } from "bun:test";
import { getSecretBounded } from ${JSON.stringify(path.join(ROOT, "lib/secrets.ts"))};
test("fake provider", async () => {
  const fake = { get: async () => "from-fake" };
  expect(await getSecretBounded(fake, { service: "com.bookdeskops.sportsdesk", name: "GSID" })).toBe("from-fake");
});`;

  function runNested(file: string, body: string) {
    const target = path.join(SCRATCH, file);
    writeFileSync(target, body);
    const proc = Bun.spawnSync([process.execPath, "test", target], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CI: "" },
    });
    return {
      code: proc.exitCode,
      out: `${proc.stdout.toString()}\n${proc.stderr.toString()}`,
    };
  }

  for (const [file, body] of Object.entries(mutants)) {
    test(`${file} fails with ${KEYCHAIN_GUARD_ERROR}`, () => {
      const result = runNested(file, body);
      expect(result.out).toContain(KEYCHAIN_GUARD_ERROR);
      expect(result.out).toMatch(/\b1 fail\b/);
      expect(result.code).toBe(1);
    }, 30_000);
  }

  test("the same suite with a fake provider passes", () => {
    const result = runNested("control.test.ts", control);
    expect(result.out).toMatch(/\b1 pass\b/);
    expect(result.out).not.toContain(KEYCHAIN_GUARD_ERROR);
    expect(result.code).toBe(0);
  }, 30_000);
});

describe("KEYCHAIN_GUARD_BASELINE is debt that can only shrink", () => {
  test("every entry is a unique, existing test file", () => {
    const paths = KEYCHAIN_GUARD_BASELINE.map((entry) => entry.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const entry of KEYCHAIN_GUARD_BASELINE) {
      expect(entry.path).toMatch(/^tests\/.+\.test\.ts$/);
      expect(existsSync(path.join(ROOT, entry.path))).toBe(true);
      expect(entry.via).not.toBe("");
    }
  });

  // One process per file: a server-side read happens once per process, so a shared run would
  // credit it to whichever file booted the server first.
  test(`every entry still reaches the keychain under ${KEYCHAIN_GUARD_STRICT_ENV}=1`, async () => {
    const queue = KEYCHAIN_GUARD_BASELINE.map((entry) => entry.path);
    const stale: string[] = [];
    const worker = async (): Promise<void> => {
      for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
        const child = Bun.spawn([process.execPath, "test", file], {
          cwd: ROOT,
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, [KEYCHAIN_GUARD_STRICT_ENV]: "1" },
        });
        const [out, err] = await Promise.all([
          child.stdout.text(),
          child.stderr.text(),
          child.exited,
        ]);
        if (!`${out}${err}`.includes("this test reached the real keychain")) {
          stale.push(file);
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    expect(stale.sort()).toEqual([]);
  }, 180_000);
});
