/**
 * `lib/macos_codesign.ts` verifies (never signs) a compiled Mach-O. Every path runs against
 * recorded `codesign` output through a mocked runner, so this suite passes on Linux CI.
 */
import { describe, expect, test } from "bun:test";

import {
  BUN_ADHOC_SIGNATURE_IDENTIFIER,
  type CommandRunResult,
} from "../lib/bun_compile.ts";
import {
  assertEntitlementsAllowed,
  BUN_RUNTIME_ENTITLEMENTS,
  CODESIGN_BIN,
  codesignDisplayArgv,
  codesignEntitlementsArgv,
  codesignVerifyArgv,
  LOCAL_COMPILE_SIGNATURE_POLICY,
  MacosSignatureError,
  type MacosSignaturePolicy,
  parseCodesignDisplay,
  parseEntitlementsXml,
  RELEASE_SIGNATURE_POLICY,
  verifyMacosSignature,
} from "../lib/macos_codesign.ts";

const BIN = "/Users/operator/out/example-cli";

/**
 * What `bun build --compile` leaves on macOS arm64: Bun's own signer writes identifier `a.out`
 * and CodeDirectory flags `0x20002` (adhoc|linker-signed), no hardened runtime
 * (`oven-sh/bun` `src/exe_format/macho.rs`).
 */
const ADHOC_DISPLAY = `Executable=${BIN}
Identifier=a.out
Format=Mach-O thin (arm64)
CodeDirectory v=20400 size=403410 flags=0x20002(adhoc,linker-signed) hashes=12603+0 location=embedded
Hash type=sha256 size=32
CDHash=0f4f4c1c1c3f1b9f2b7f8e8e1d8b6a1f2b7d6c5e
Signature=adhoc
Info.plist=not bound
TeamIdentifier=not set
Sealed Resources=none
Internal requirements count=0 size=12
`;

/** A Developer ID release signature with the hardened runtime (synthetic identity). */
const RELEASE_DISPLAY = `Executable=${BIN}
Identifier=example-cli
Format=Mach-O thin (arm64)
CodeDirectory v=20500 size=403602 flags=0x10000(runtime) hashes=12603+7 location=embedded
Hash type=sha256 size=32
Signature size=9050
Authority=Developer ID Application: Example Org (EXAMPLE123)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
Timestamp=Dec 2, 2026 at 10:30:00 AM
Info.plist=not bound
TeamIdentifier=EXAMPLE123
Runtime Version=14.0.0
Sealed Resources=none
`;

const JIT_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.cs.allow-jit</key><true/>
<key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
<key>com.apple.security.cs.disable-library-validation</key><true/>
</dict></plist>
`;

const ok = (stdout = "", stderr = ""): CommandRunResult => ({
  exitCode: 0,
  stdout,
  stderr,
});

function mockCodesign(responses: {
  verify?: CommandRunResult;
  display?: CommandRunResult;
  entitlements?: CommandRunResult;
}) {
  const calls: (readonly string[])[] = [];
  const run = (argv: readonly string[]): CommandRunResult => {
    calls.push(argv);
    expect(argv[0]).toBe(CODESIGN_BIN);
    if (argv[1] === "--verify") return responses.verify ?? ok();
    if (argv.includes("--entitlements")) return responses.entitlements ?? ok();
    return responses.display ?? ok("", ADHOC_DISPLAY);
  };
  return { run, calls };
}

async function errorCode(
  policy: MacosSignaturePolicy,
  responses: Parameters<typeof mockCodesign>[0],
  platform: NodeJS.Platform = "darwin",
): Promise<string> {
  const { run } = mockCodesign(responses);
  const err = await verifyMacosSignature(BIN, policy, { run, platform }).catch(
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(MacosSignatureError);
  return (err as MacosSignatureError).code;
}

describe("codesign argv", () => {
  test("verify / display / entitlements argv are fixed arrays", () => {
    expect(codesignVerifyArgv(BIN)).toEqual([
      CODESIGN_BIN,
      "--verify",
      "--strict",
      "--verbose=2",
      BIN,
    ]);
    expect(codesignDisplayArgv(BIN)).toEqual([
      CODESIGN_BIN,
      "--display",
      "--verbose=4",
      BIN,
    ]);
    expect(codesignEntitlementsArgv(BIN)).toEqual([
      CODESIGN_BIN,
      "--display",
      "--entitlements",
      "-",
      "--xml",
      BIN,
    ]);
  });

  test("flag-shaped or empty paths are refused", () => {
    for (const bad of ["", "  ", "--force"]) {
      expect(() => codesignVerifyArgv(bad)).toThrow(
        "ERR_CODESIGN_PATH_INVALID",
      );
    }
  });
});

describe("parseCodesignDisplay", () => {
  test("ad-hoc compile output", () => {
    expect(parseCodesignDisplay(ADHOC_DISPLAY)).toEqual({
      identifier: BUN_ADHOC_SIGNATURE_IDENTIFIER,
      format: "Mach-O thin (arm64)",
      flagsHex: "0x20002",
      flags: ["adhoc", "linker-signed"],
      adhoc: true,
      hardenedRuntime: false,
      authorities: [],
      teamIdentifier: null,
    });
  });

  test("release output with hardened runtime", () => {
    const info = parseCodesignDisplay(RELEASE_DISPLAY);
    expect(info.adhoc).toBe(false);
    expect(info.hardenedRuntime).toBe(true);
    expect(info.flags).toEqual(["runtime"]);
    expect(info.teamIdentifier).toBe("EXAMPLE123");
    expect(info.authorities).toHaveLength(3);
  });

  test("hardened runtime is read from the flag bits, not only the name list", () => {
    const info = parseCodesignDisplay(
      "Identifier=x\nCodeDirectory v=20500 size=1 flags=0x10002 hashes=1+0\n",
    );
    expect(info.hardenedRuntime).toBe(true);
    expect(info.adhoc).toBe(true);
    expect(info.flags).toEqual([]);
  });

  test("missing Identifier or CodeDirectory flags is a parse error", () => {
    expect(() => parseCodesignDisplay("Format=Mach-O\n")).toThrow(
      "ERR_CODESIGN_PARSE",
    );
    expect(() =>
      parseCodesignDisplay("Identifier=x\nSignature=adhoc\n"),
    ).toThrow("ERR_CODESIGN_PARSE");
  });
});

describe("entitlements", () => {
  test("empty output means none; XML parses through Bun.XML.parse", () => {
    expect(parseEntitlementsXml("")).toEqual({});
    expect(Object.keys(parseEntitlementsXml(JIT_ENTITLEMENTS)).sort()).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.cs.disable-library-validation",
    ]);
    expect(() =>
      parseEntitlementsXml("<plist><dict><key>a</key></dict></plist>"),
    ).toThrow("ERR_CODESIGN_ENTITLEMENTS_READ_FAILED");
  });

  test("only allow-listed entitlements, each <true/>", () => {
    expect(() =>
      assertEntitlementsAllowed(parseEntitlementsXml(JIT_ENTITLEMENTS)),
    ).not.toThrow();
    expect(BUN_RUNTIME_ENTITLEMENTS).toContain(
      "com.apple.security.cs.allow-jit",
    );
    expect(() =>
      assertEntitlementsAllowed({ "com.apple.security.device.camera": true }),
    ).toThrow("ERR_CODESIGN_ENTITLEMENT_FORBIDDEN");
    expect(() =>
      assertEntitlementsAllowed({ "com.apple.security.cs.allow-jit": false }),
    ).toThrow("ERR_CODESIGN_ENTITLEMENT_FORBIDDEN");
    expect(() =>
      assertEntitlementsAllowed(
        { "com.apple.security.cs.allow-jit": true },
        [],
      ),
    ).toThrow("ERR_CODESIGN_ENTITLEMENT_FORBIDDEN");
  });
});

describe("verifyMacosSignature (mocked codesign)", () => {
  test("ad-hoc compile passes the local policy; runs verify, display, entitlements in order", async () => {
    const { run, calls } = mockCodesign({});
    const report = await verifyMacosSignature(
      BIN,
      LOCAL_COMPILE_SIGNATURE_POLICY,
      { run, platform: "darwin" },
    );
    expect(report.display.identifier).toBe(BUN_ADHOC_SIGNATURE_IDENTIFIER);
    expect(report.entitlements).toEqual([]);
    expect(calls).toEqual([
      codesignVerifyArgv(BIN),
      codesignDisplayArgv(BIN),
      codesignEntitlementsArgv(BIN),
    ]);
  });

  test("release signature with JIT entitlements passes the release policy", async () => {
    const { run } = mockCodesign({
      display: ok("", RELEASE_DISPLAY),
      entitlements: ok(JIT_ENTITLEMENTS),
    });
    const report = await verifyMacosSignature(
      BIN,
      {
        ...RELEASE_SIGNATURE_POLICY,
        expectedIdentifier: "example-cli",
        expectedTeamIdentifier: "EXAMPLE123",
      },
      { run, platform: "darwin" },
    );
    expect(report.display.hardenedRuntime).toBe(true);
    expect(report.entitlements).toHaveLength(3);
  });

  test("non-darwin hosts fail closed without running anything", async () => {
    const { run, calls } = mockCodesign({});
    const err = await verifyMacosSignature(
      BIN,
      LOCAL_COMPILE_SIGNATURE_POLICY,
      { run, platform: "linux" },
    ).catch((e: unknown) => e);
    expect((err as MacosSignatureError).code).toBe(
      "ERR_CODESIGN_UNSUPPORTED_PLATFORM",
    );
    expect(calls).toEqual([]);
  });

  test("every failure has its own code", async () => {
    const L = LOCAL_COMPILE_SIGNATURE_POLICY;
    const R = RELEASE_SIGNATURE_POLICY;
    expect(
      await errorCode(L, {
        verify: {
          exitCode: 1,
          stdout: "",
          stderr: `${BIN}: code object is not signed at all\n`,
        },
      }),
    ).toBe("ERR_CODESIGN_UNSIGNED");
    expect(
      await errorCode(L, {
        verify: {
          exitCode: 1,
          stdout: "",
          // What an un-re-signed darwin-x64 compile gets: Bun's own release signature over
          // the rewritten __BUN segment.
          stderr: `${BIN}: invalid signature (code or signature have been modified)\n`,
        },
      }),
    ).toBe("ERR_CODESIGN_VERIFY_FAILED");
    expect(
      await errorCode(L, {
        display: { exitCode: 1, stdout: "", stderr: "boom" },
      }),
    ).toBe("ERR_CODESIGN_DISPLAY_FAILED");
    expect(await errorCode(L, { display: ok("", "Executable=x\n") })).toBe(
      "ERR_CODESIGN_PARSE",
    );
    expect(await errorCode(R, {})).toBe("ERR_CODESIGN_ADHOC_REJECTED");
    expect(
      await errorCode(
        { allowAdhoc: false, requireHardenedRuntime: true },
        {
          display: ok(
            "",
            RELEASE_DISPLAY.replace(
              "flags=0x10000(runtime)",
              "flags=0x0(none)",
            ),
          ),
        },
      ),
    ).toBe("ERR_CODESIGN_HARDENED_RUNTIME_MISSING");
    expect(await errorCode({ ...L, expectedIdentifier: "other" }, {})).toBe(
      "ERR_CODESIGN_IDENTIFIER_MISMATCH",
    );
    expect(
      await errorCode({ ...L, expectedTeamIdentifier: "EXAMPLE123" }, {}),
    ).toBe("ERR_CODESIGN_TEAM_MISMATCH");
    expect(
      await errorCode(L, {
        entitlements: { exitCode: 1, stdout: "", stderr: "nope" },
      }),
    ).toBe("ERR_CODESIGN_ENTITLEMENTS_READ_FAILED");
    expect(
      await errorCode(L, {
        entitlements: ok(
          '<plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>',
        ),
      }),
    ).toBe("ERR_CODESIGN_ENTITLEMENT_FORBIDDEN");
  });
});
