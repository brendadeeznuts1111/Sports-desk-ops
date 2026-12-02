/**
 * `scripts/build_signed.ts` (`codesign:pin`, `build:signed`, `build:signed:local`) with every
 * keychain / `security` / `codesign` / `git` / compile / smoke-check runner injected: the happy
 * path end to end and each fail-closed branch, without a macOS host, keychain or certificate.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { BUILD_CONSTANTS } from "../lib/build_constants.ts";
import type { CommandRunResult } from "../lib/bun_compile.ts";
import { BuildMetadata } from "../lib/build_metadata.ts";
import {
  assertEntitlementsAllowed,
  BUN_RUNTIME_ENTITLEMENTS,
  parseEntitlementsXml,
} from "../lib/macos_codesign.ts";
import {
  CodesignIdentity,
  SignedBuildCli,
  type SignedBuildDeps,
  SignedBuildError,
  type SignedBuildErrorCode,
  type SignedBuildOptions,
  SignedBuildPipeline,
} from "../scripts/build_signed.ts";

const ROOT = join(import.meta.dir, "..");
const ENTITLEMENTS_PATH = join(ROOT, "scripts/entitlements.plist");
const ENTITLEMENTS_XML = await Bun.file(ENTITLEMENTS_PATH).text();
const MINIMAL = [
  "com.apple.security.cs.allow-jit",
  "com.apple.security.cs.allow-unsigned-executable-memory",
];

// Fake identities: repeated hex, not real thumbprints.
const SHA_A = "AB".repeat(20);
const SHA_B = "CD".repeat(20);
const GIT_SHA = "0123456789abcdef0123456789abcdef01234567";
const NOW = new Date("2026-12-02T18:30:00.000Z");
const LABEL_A = "Developer ID Application: Example Org (TEAMAAAAAA)";
const LABEL_B = "Developer ID Application: Example Org (TEAMBBBBBB)";

const ok = (stdout = "", stderr = ""): CommandRunResult => ({
  exitCode: 0,
  stdout,
  stderr,
});
const fail = (exitCode: number, stderr = "boom"): CommandRunResult => ({
  exitCode,
  stdout: "",
  stderr,
});

function findIdentityOutput(
  ids: readonly (readonly [string, string])[],
): string {
  return `${ids.map(([sha, label], i) => `  ${i + 1}) ${sha} "${label}"`).join("\n")}\n     ${ids.length} valid identities found\n`;
}

const DISPLAY = [
  "Executable=/tmp/out",
  "Identifier=sportsdesk-ops",
  "Format=Mach-O thin (arm64)",
  "CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1+7 location=embedded",
  `Authority=${LABEL_A}`,
  "Authority=Developer ID Certification Authority",
  "Authority=Apple Root CA",
  "TeamIdentifier=TEAMAAAAAA",
].join("\n");

interface FakeOptions {
  pinned?: string | null;
  identities?: readonly (readonly [string, string])[];
  security?: CommandRunResult;
  gitStatus?: CommandRunResult;
  gitHead?: CommandRunResult;
  compile?: CommandRunResult;
  exists?: boolean;
  sign?: CommandRunResult;
  verify?: CommandRunResult;
  display?: CommandRunResult;
  entitlementsOut?: CommandRunResult;
  smoke?: CommandRunResult | ((version: string) => CommandRunResult);
  keychainGetThrows?: boolean;
  keychainSetThrows?: boolean;
  platform?: NodeJS.Platform;
  files?: Record<string, string>;
}

function smokeJson(over: Record<string, unknown> = {}): CommandRunResult {
  return ok(
    JSON.stringify({
      version: "1.0.0",
      gitSha: GIT_SHA,
      builtAt: NOW.toISOString(),
      signed: true,
      signingThumbprintPrefix: SHA_A.slice(0, 8),
      bunVersion: "1.4.5",
      platform: "darwin/arm64",
      ...over,
    }),
  );
}

function fakes(o: FakeOptions = {}) {
  const calls: { kind: string; argv: readonly string[] }[] = [];
  const keychain = new Map<string, string>();
  const key = `${CodesignIdentity.KEYCHAIN_SERVICE}/${CodesignIdentity.KEYCHAIN_NAME}`;
  const pinned = o.pinned === undefined ? SHA_A : o.pinned;
  if (pinned !== null) keychain.set(key, pinned);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "x", version: "1.0.0" }),
    "scripts/entitlements.plist": ENTITLEMENTS_XML,
    ...o.files,
  };
  const rec =
    (kind: string, pick: (argv: readonly string[]) => CommandRunResult) =>
    (argv: readonly string[]) => {
      calls.push({ kind, argv });
      return pick(argv);
    };
  const deps: SignedBuildDeps = {
    keychain: {
      get: async (k) => {
        calls.push({ kind: "keychain.get", argv: [k.service, k.name] });
        if (o.keychainGetThrows) throw new Error("locked");
        return keychain.get(`${k.service}/${k.name}`) ?? null;
      },
      set: async (k) => {
        calls.push({ kind: "keychain.set", argv: [k.service, k.name] });
        if (o.keychainSetThrows) throw new Error("denied");
        keychain.set(`${k.service}/${k.name}`, k.value);
      },
    },
    runSecurity: rec(
      "security",
      () =>
        o.security ??
        ok(findIdentityOutput(o.identities ?? [[SHA_A, LABEL_A]])),
    ),
    runCodesign: rec("codesign", (argv) => {
      if (argv.includes("--sign")) return o.sign ?? ok();
      if (argv.includes("--verify")) return o.verify ?? ok();
      if (argv.includes("--entitlements") && argv.includes("--xml"))
        return o.entitlementsOut ?? ok(ENTITLEMENTS_XML);
      if (argv.includes("--display")) return o.display ?? ok("", DISPLAY);
      return fail(64, "unexpected codesign argv");
    }),
    runGit: rec("git", (argv) =>
      argv[1] === "status"
        ? (o.gitStatus ?? ok(""))
        : (o.gitHead ?? ok(`${GIT_SHA}\n`)),
    ),
    runCompile: rec("compile", () => o.compile ?? ok()),
    runSmoke: rec("smoke", () => {
      const s = o.smoke ?? smokeJson();
      return typeof s === "function" ? s("1.0.0") : s;
    }),
    fileExists: async () => o.exists ?? true,
    readText: async (p) => {
      const v = files[p];
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    platform: o.platform ?? "darwin",
    now: () => NOW,
    bunExecutable: "/opt/bun",
  };
  return { deps, calls, keychain, key };
}

const BUILD: SignedBuildOptions = {
  entrypoint: "cli/sportsdesk_cli.ts",
  outfile: "dist/sportsdesk-ops",
  entitlementsPath: "scripts/entitlements.plist",
  local: false,
};

async function codeOf(p: Promise<unknown>): Promise<SignedBuildErrorCode> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SignedBuildError);
    return (err as SignedBuildError).code;
  }
  throw new Error("expected a SignedBuildError");
}

describe("scripts/entitlements.plist", () => {
  test("parses with Bun.XML.parse as a <plist> with one <dict>", () => {
    const doc = Bun.XML.parse(ENTITLEMENTS_XML, { compact: false }) as {
      name: string;
      children: unknown[];
    };
    expect(doc.name).toBe("plist");
    const dicts = doc.children.filter(
      (c) => typeof c === "object" && (c as { name: string }).name === "dict",
    );
    expect(dicts.length).toBe(1);
  });

  test("holds exactly the two JIT entitlements, each <true/>, inside the 5-entry allow-list", () => {
    const dict = parseEntitlementsXml(ENTITLEMENTS_XML);
    expect(Object.keys(dict).sort()).toEqual(MINIMAL);
    expect(Object.values(dict).every((v) => v === true)).toBe(true);
    expect(() => assertEntitlementsAllowed(dict)).not.toThrow();
    expect(BUN_RUNTIME_ENTITLEMENTS.length).toBe(5);
    for (const k of MINIMAL)
      expect(BUN_RUNTIME_ENTITLEMENTS as readonly string[]).toContain(k);
  });
});

describe("CodesignIdentity", () => {
  test("keychain coordinates and find-identity argv", () => {
    expect(CodesignIdentity.keychainKey()).toEqual({
      service: "com.sportsdesk.codesign",
      name: "developer-id-application-sha1",
    });
    expect(CodesignIdentity.findIdentityArgv()).toEqual([
      "/usr/bin/security",
      "find-identity",
      "-v",
      "-p",
      "codesigning",
    ]);
  });

  test("parses find-identity output (case-normalized, footer ignored)", () => {
    const out = findIdentityOutput([
      [SHA_A.toLowerCase(), LABEL_A],
      [SHA_B, "Apple Development: someone (X)"],
    ]);
    expect(CodesignIdentity.parseFindIdentity(out)).toEqual([
      { thumbprint: SHA_A, label: LABEL_A },
      { thumbprint: SHA_B, label: "Apple Development: someone (X)" },
    ]);
    expect(
      CodesignIdentity.parseFindIdentity("0 valid identities found"),
    ).toEqual([]);
  });

  test("thumbprints must be 40 hex", () => {
    expect(
      CodesignIdentity.normalizeThumbprint(` ${SHA_A.toLowerCase()} `),
    ).toBe(SHA_A);
    for (const bad of ["", "AB", `${SHA_A}00`, "ZZ".repeat(20)]) {
      expect(() => CodesignIdentity.normalizeThumbprint(bad)).toThrow(
        "ERR_CODESIGN_IDENTITY",
      );
    }
  });
});

describe("codesign:pin", () => {
  test("stores the only Developer ID Application identity", async () => {
    const f = fakes({
      pinned: null,
      identities: [
        [SHA_A, LABEL_A],
        [SHA_B, "Apple Development: someone (X)"],
      ],
    });
    const id = await SignedBuildPipeline.pin(f.deps);
    expect(id).toEqual({ thumbprint: SHA_A, label: LABEL_A });
    expect(f.keychain.get(f.key)).toBe(SHA_A);
  });

  test("--sha1 picks one of several", async () => {
    const f = fakes({
      pinned: null,
      identities: [
        [SHA_A, LABEL_A],
        [SHA_B, LABEL_B],
      ],
    });
    expect(
      (await SignedBuildPipeline.pin(f.deps, SHA_B.toLowerCase())).label,
    ).toBe(LABEL_B);
    expect(f.keychain.get(f.key)).toBe(SHA_B);
  });

  test("fails closed: none, ambiguous, unknown --sha1, security failure, keychain denied, non-mac", async () => {
    const none = fakes({ pinned: null, identities: [] });
    expect(await codeOf(SignedBuildPipeline.pin(none.deps))).toBe(
      "ERR_CODESIGN_IDENTITY",
    );
    const two = fakes({
      pinned: null,
      identities: [
        [SHA_A, LABEL_A],
        [SHA_B, LABEL_B],
      ],
    });
    expect(await codeOf(SignedBuildPipeline.pin(two.deps))).toBe(
      "ERR_CODESIGN_IDENTITY",
    );
    expect(await codeOf(SignedBuildPipeline.pin(fakes().deps, SHA_B))).toBe(
      "ERR_CODESIGN_IDENTITY",
    );
    expect(
      await codeOf(SignedBuildPipeline.pin(fakes({ security: fail(44) }).deps)),
    ).toBe("ERR_CODESIGN_IDENTITY");
    const denied = fakes({ pinned: null, keychainSetThrows: true });
    expect(await codeOf(SignedBuildPipeline.pin(denied.deps))).toBe(
      "ERR_CODESIGN_IDENTITY",
    );
    const linux = fakes({ platform: "linux" });
    expect(await codeOf(SignedBuildPipeline.pin(linux.deps))).toBe(
      "ERR_SIGNED_BUILD_USAGE",
    );
    expect(linux.calls).toEqual([]);
  });
});

describe("build:signed happy path", () => {
  test("pin -> clean tree -> compile via lib/bun_compile.ts -> sign -> verify -> smoke", async () => {
    const f = fakes();
    const result = await SignedBuildPipeline.build(f.deps, BUILD);
    expect(result.stamp).toEqual({
      version: "1.0.0",
      gitSha: GIT_SHA,
      builtAt: NOW.toISOString(),
      signedId: SHA_A.slice(0, 8),
    });
    expect(result.entitlements).toEqual(MINIMAL);
    expect(f.calls.map((c) => c.kind)).toEqual([
      "git",
      "git",
      "keychain.get",
      "security",
      "compile",
      "codesign",
      "codesign",
      "codesign",
      "codesign",
      "smoke",
    ]);

    const compile = f.calls.find((c) => c.kind === "compile")!.argv;
    expect(compile.slice(0, 4)).toEqual([
      "/opt/bun",
      "build",
      "cli/sportsdesk_cli.ts",
      "--compile",
    ]);
    expect(compile).toContain(
      "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
    );
    expect(compile).not.toContain(
      "--disallow-code-generation-from-strings=strict",
    );
    expect(compile).toContain("--no-compile-autoload-dotenv");
    expect(compile).toContain("--no-compile-autoload-bunfig");
    expect(compile).toContain('--define=process.env.NODE_ENV:"production"');
    expect(compile).toContain('--define=__BUILD_VERSION__:"1.0.0"');
    expect(compile).toContain(`--define=__BUILD_GIT_SHA__:"${GIT_SHA}"`);
    expect(compile).toContain(
      `--define=__BUILD_TIME_ISO__:"${NOW.toISOString()}"`,
    );
    expect(compile).toContain(
      `--define=__BUILD_SIGNED_ID__:"${SHA_A.slice(0, 8)}"`,
    );
    // The full thumbprint is never compiled in.
    expect(compile.join(" ")).not.toContain(SHA_A);
    expect(compile.slice(-2)).toEqual(["--outfile", "dist/sportsdesk-ops"]);

    const codesign = f.calls.filter((c) => c.kind === "codesign");
    expect(codesign[0]!.argv).toEqual([
      "/usr/bin/codesign",
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--entitlements",
      "scripts/entitlements.plist",
      "--sign",
      SHA_A,
      "dist/sportsdesk-ops",
    ]);
    expect(codesign[1]!.argv.slice(0, 3)).toEqual([
      "/usr/bin/codesign",
      "--verify",
      "--strict",
    ]);
    expect(f.calls.at(-1)!.argv).toEqual([
      "dist/sportsdesk-ops",
      "--version",
      "--json",
    ]);
  });

  test("build:signed:local signs with --timestamp=none, same verification", async () => {
    const f = fakes();
    const result = await SignedBuildPipeline.build(f.deps, {
      ...BUILD,
      local: true,
      compileTarget: "bun-darwin-arm64",
    });
    expect(result.signArgv).toContain("--timestamp=none");
    expect(result.signArgv).not.toContain("--timestamp");
    expect(result.compileArgv).toContain("--target=bun-darwin-arm64");
    expect(f.calls.at(-1)!.kind).toBe("smoke");
  });

  test("the smoke check's expected JSON matches what BuildMetadata really prints", async () => {
    const f = fakes({
      smoke: () =>
        ok(
          BuildMetadata.formatJson(
            BuildMetadata.from(
              {
                version: "1.0.0",
                gitSha: GIT_SHA,
                builtAt: NOW.toISOString(),
                signedId: SHA_A.slice(0, 8),
              },
              { bunVersion: "1.4.5", platform: "darwin/arm64" },
            ),
          ),
        ),
    });
    await SignedBuildPipeline.build(f.deps, BUILD);
  });
});

describe("build:signed fail-closed paths", () => {
  const cases: [
    string,
    FakeOptions,
    Partial<SignedBuildOptions>,
    SignedBuildErrorCode,
    string,
  ][] = [
    ["non-macOS host", { platform: "linux" }, {}, "ERR_SIGNED_BUILD_USAGE", ""],
    [
      "entitlement outside the allow-list",
      {
        files: {
          "scripts/entitlements.plist": ENTITLEMENTS_XML.replace(
            "com.apple.security.cs.allow-jit",
            "com.apple.security.device.camera",
          ),
        },
      },
      {},
      "ERR_SIGNED_BUILD_USAGE",
      "",
    ],
    [
      "missing entitlements file",
      {},
      { entitlementsPath: "nope.plist" },
      "ERR_SIGNED_BUILD_USAGE",
      "",
    ],
    [
      "dirty tree",
      { gitStatus: ok(" M lib/x.ts\n?? new.ts\n") },
      {},
      "ERR_DIRTY_TREE",
      "2 uncommitted",
    ],
    ["git status fails", { gitStatus: fail(128) }, {}, "ERR_DIRTY_TREE", ""],
    ["HEAD not a commit", { gitHead: ok("HEAD\n") }, {}, "ERR_DIRTY_TREE", ""],
    [
      "nothing pinned",
      { pinned: null },
      {},
      "ERR_CODESIGN_IDENTITY",
      "codesign:pin",
    ],
    [
      "pinned value malformed",
      { pinned: "not-a-sha" },
      {},
      "ERR_CODESIGN_IDENTITY",
      "",
    ],
    [
      "pinned identity no longer installed",
      { identities: [[SHA_B, LABEL_B]] },
      {},
      "ERR_CODESIGN_IDENTITY",
      "",
    ],
    [
      "keychain read throws",
      { keychainGetThrows: true },
      {},
      "ERR_CODESIGN_IDENTITY",
      "keychain read",
    ],
    [
      "bad package.json version",
      { files: { "package.json": '{"version":"one"}' } },
      {},
      "ERR_SIGNED_BUILD_USAGE",
      "",
    ],
    [
      "compile exits non-zero",
      { compile: fail(1, "syntax error") },
      {},
      "ERR_BUILD_COMPILE",
      "syntax error",
    ],
    [
      "compile argv refused",
      {},
      { entrypoint: "--evil" },
      "ERR_BUILD_COMPILE",
      "ERR_COMPILE_ENTRY_INVALID",
    ],
    [
      "compile wrote nothing",
      { exists: false },
      {},
      "ERR_OPS_BINARY_MISSING",
      "",
    ],
    [
      "codesign --sign fails",
      { sign: fail(1, "no identity found") },
      {},
      "ERR_CODESIGN_IDENTITY",
      "--sign",
    ],
    [
      "codesign --verify fails",
      { verify: fail(3, "invalid signature") },
      {},
      "ERR_CODESIGN_VERIFY",
      "ERR_CODESIGN_VERIFY_FAILED",
    ],
    [
      "signature is ad-hoc",
      {
        display: ok(
          "",
          DISPLAY.replace(
            "flags=0x10000(runtime)",
            "flags=0x20002(adhoc,linker-signed)",
          ),
        ),
      },
      {},
      "ERR_CODESIGN_VERIFY",
      "ERR_CODESIGN_ADHOC_REJECTED",
    ],
    [
      "hardened runtime missing",
      {
        display: ok(
          "",
          DISPLAY.replace("flags=0x10000(runtime)", "flags=0x0(none)"),
        ),
      },
      {},
      "ERR_CODESIGN_VERIFY",
      "HARDENED_RUNTIME_MISSING",
    ],
    [
      "signed with an extra entitlement",
      {
        entitlementsOut: ok(
          ENTITLEMENTS_XML.replace(
            "</dict>",
            "  <key>com.apple.security.cs.disable-library-validation</key>\n  <true/>\n</dict>",
          ),
        ),
      },
      {},
      "ERR_CODESIGN_VERIFY",
      "ENTITLEMENT_FORBIDDEN",
    ],
    [
      "signed with fewer entitlements than the file",
      {
        entitlementsOut: ok(
          ENTITLEMENTS_XML.replace(
            "<key>com.apple.security.cs.allow-jit</key>\n  <true/>",
            "",
          ),
        ),
      },
      {},
      "ERR_CODESIGN_VERIFY",
      "signed entitlements",
    ],
    [
      "smoke exits non-zero",
      { smoke: fail(1) },
      {},
      "ERR_CODESIGN_VERIFY",
      "smoke check",
    ],
    [
      "smoke prints non-JSON",
      { smoke: ok("1.0.0 (git x)") },
      {},
      "ERR_CODESIGN_VERIFY",
      "not a JSON object",
    ],
    [
      "smoke version mismatch",
      { smoke: smokeJson({ version: "0.9.9" }) },
      {},
      "ERR_CODESIGN_VERIFY",
      "version=",
    ],
    [
      "smoke thumbprint prefix mismatch",
      { smoke: smokeJson({ signingThumbprintPrefix: SHA_B.slice(0, 8) }) },
      {},
      "ERR_CODESIGN_VERIFY",
      "signingThumbprintPrefix=",
    ],
    [
      "smoke reports unsigned",
      { smoke: smokeJson({ signed: false }) },
      {},
      "ERR_CODESIGN_VERIFY",
      "signed=",
    ],
    [
      "smoke git sha mismatch",
      { smoke: smokeJson({ gitSha: "f".repeat(40) }) },
      {},
      "ERR_CODESIGN_VERIFY",
      "gitSha=",
    ],
  ];

  for (const [name, o, opts, code, fragment] of cases) {
    test(name, async () => {
      const f = fakes(o);
      let caught: unknown;
      try {
        await SignedBuildPipeline.build(f.deps, { ...BUILD, ...opts });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SignedBuildError);
      expect((caught as SignedBuildError).code).toBe(code);
      if (fragment !== "")
        expect((caught as SignedBuildError).message).toContain(fragment);
    });
  }

  test("a dirty tree stops before the keychain, compile or codesign is touched", async () => {
    const f = fakes({ gitStatus: ok(" M x\n") });
    await codeOf(SignedBuildPipeline.build(f.deps, BUILD));
    expect(f.calls.map((c) => c.kind)).toEqual(["git"]);
  });

  test("a missing binary is never signed", async () => {
    const f = fakes({ exists: false });
    await codeOf(SignedBuildPipeline.build(f.deps, BUILD));
    expect(f.calls.some((c) => c.kind === "codesign")).toBe(false);
  });
});

describe("CLI + package.json scripts", () => {
  test("package.json wires codesign:pin, build:signed, build:signed:local", async () => {
    const pkg = (await Bun.file(join(ROOT, "package.json")).json()) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["codesign:pin"]).toBe(
      "bun run scripts/build_signed.ts pin",
    );
    expect(pkg.scripts["build:signed"]).toBe(
      "bun run scripts/build_signed.ts build",
    );
    expect(pkg.scripts["build:signed:local"]).toBe(
      "bun run scripts/build_signed.ts build --local",
    );
  });

  test("parse: defaults, flags and usage errors", () => {
    expect(SignedBuildCli.parse(["pin"])).toEqual({ kind: "pin" });
    expect(SignedBuildCli.parse(["pin", "--sha1", SHA_A])).toEqual({
      kind: "pin",
      sha1: SHA_A,
    });
    expect(SignedBuildCli.parse(["build"])).toEqual({
      kind: "build",
      options: BUILD,
    });
    expect(
      SignedBuildCli.parse([
        "build",
        "--local",
        "--compile-target",
        "bun-darwin-x64",
        "--out",
        "dist/o",
      ]),
    ).toEqual({
      kind: "build",
      options: {
        ...BUILD,
        outfile: "dist/o",
        local: true,
        compileTarget: "bun-darwin-x64",
      },
    });
    for (const bad of [
      [],
      ["sign"],
      ["build", "--compile-target", "bun-linux-x64"],
      ["build", "--nope"],
      ["pin", "--local"],
    ]) {
      expect(() => SignedBuildCli.parse(bad)).toThrow("ERR_SIGNED_BUILD_USAGE");
    }
  });

  test("run: exit codes 0 / 1 / 2 and only the thumbprint prefix is logged", async () => {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    expect(
      await SignedBuildCli.run(["pin"], fakes({ pinned: null }).deps, log),
    ).toBe(0);
    expect(await SignedBuildCli.run(["build"], fakes().deps, log)).toBe(0);
    expect(
      await SignedBuildCli.run(["build"], fakes({ exists: false }).deps, log),
    ).toBe(1);
    expect(await SignedBuildCli.run(["bogus"], fakes().deps, log)).toBe(2);
    expect(lines.join("\n")).not.toContain(SHA_A);
    expect(lines.join("\n")).toContain(SHA_A.slice(0, 8));
    expect(lines.join("\n")).toContain("ERR_OPS_BINARY_MISSING");
  });

  test("the signed id compiled in is one registered constant", () => {
    expect(BUILD_CONSTANTS.__BUILD_SIGNED_ID__.scope).toBe("build-metadata");
  });
});
