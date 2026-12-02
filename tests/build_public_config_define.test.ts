/**
 * Object-style `--define` (`__BUILD_PUBLIC_CONFIG__: JSON.stringify(config)`) in
 * `lib/build_constants.ts`: `Bun.build({ define })` and CLI `--define` round-trips, dead-branch
 * elimination of a false flag, and the fail-closed recursive secret guard.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BUILD_CONSTANTS,
  BuildConstantsError,
  BuildMetadataDefines,
  defineFlags,
  defineMap,
  isDefineKey,
  mergeDefineMaps,
  parseDefineFlags,
  type PublicConfigObject,
  PublicDefineGuard,
} from "../lib/build_constants.ts";
import { compileArgv } from "../lib/bun_compile.ts";
import { BuildPublicConfig } from "../lib/build_public_config.ts";

const ROOT = join(import.meta.dir, "..");
const BUN = process.execPath;
const dir = mkdtempSync(join(tmpdir(), "sd-public-config-define-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CONFIG = {
  feedUrl: "https://feed.example.test/v1",
  timeoutMs: 2500,
  retries: 3,
  features: { beta: false, metrics: true },
  regions: [{ id: "us", weight: 1 }],
  label: null,
} as const satisfies PublicConfigObject;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(BuildConstantsError);
    return (err as BuildConstantsError).code;
  }
  throw new Error("expected a BuildConstantsError");
}

const ENTRY_SRC = (
  reader: string,
) => `import { BuildPublicConfig } from ${JSON.stringify(reader)};
const cfg = BuildPublicConfig.get();
declare const __BUILD_PUBLIC_CONFIG__: { features: { beta: boolean } };
if (__BUILD_PUBLIC_CONFIG__.features.beta) console.log("BETA_ONLY_BRANCH");
else console.log("STABLE_BRANCH");
console.log(JSON.stringify(cfg));
`;
const entry = join(dir, "entry.ts");
writeFileSync(entry, ENTRY_SRC(join(ROOT, "lib/build_public_config.ts")));

describe("registry + define map", () => {
  test("__BUILD_PUBLIC_CONFIG__ is a registered object constant next to the __BUILD_*__ strings", () => {
    expect(BUILD_CONSTANTS.__BUILD_PUBLIC_CONFIG__.kind).toBe("object");
    expect(BUILD_CONSTANTS.__BUILD_PUBLIC_CONFIG__.scope).toBe(
      "build-metadata",
    );
    expect(BUILD_CONSTANTS.__BUILD_VERSION__.kind).toBe("string");
  });

  test("serializes with JSON.stringify (sorted keys) and emits one dotted define per scalar leaf", () => {
    const map = defineMap({ __BUILD_PUBLIC_CONFIG__: CONFIG });
    expect(JSON.parse(map["__BUILD_PUBLIC_CONFIG__"]!)).toEqual(CONFIG);
    expect(map["__BUILD_PUBLIC_CONFIG__"]).toBe(
      PublicDefineGuard.canonicalJson(CONFIG),
    );
    expect(map["__BUILD_PUBLIC_CONFIG__.features.beta"]).toBe("false");
    expect(map["__BUILD_PUBLIC_CONFIG__.timeoutMs"]).toBe("2500");
    expect(map["__BUILD_PUBLIC_CONFIG__.feedUrl"]).toBe(
      JSON.stringify(CONFIG.feedUrl),
    );
    expect(map["__BUILD_PUBLIC_CONFIG__.label"]).toBe("null");
    // Arrays are inlined only through the root literal.
    expect(
      Object.keys(map).some((k) =>
        k.startsWith("__BUILD_PUBLIC_CONFIG__.regions"),
      ),
    ).toBe(false);
    expect(Object.keys(map)).toEqual(Object.keys(map).toSorted());
    // Same config in a different key order -> identical map.
    const reordered = { ...CONFIG, features: { metrics: true, beta: false } };
    expect(defineMap({ __BUILD_PUBLIC_CONFIG__: reordered })).toEqual(map);
  });

  test("merges cleanly with the build metadata defines and rides the compile argv", () => {
    const merged = mergeDefineMaps(
      BuildMetadataDefines.defines({
        version: "1.0.0",
        gitSha: "0123456789abcdef0123456789abcdef01234567",
        builtAt: "2026-12-02T18:30:00.000Z",
        signedId: "unsigned",
      }),
      defineMap({ __BUILD_PUBLIC_CONFIG__: CONFIG }),
    );
    const argv = compileArgv({
      entrypoint: "cli/sportsdesk_cli.ts",
      outfile: "dist/out",
      constants: "prod",
      extraDefines: merged,
    });
    expect(argv).toContain(
      "--define=__BUILD_PUBLIC_CONFIG__.features.beta:false",
    );
    expect(argv).toContain('--define=__BUILD_VERSION__:"1.0.0"');
  });

  test("dotted keys are define keys only under an object constant, with identifier segments", () => {
    expect(isDefineKey("__BUILD_PUBLIC_CONFIG__.features.beta")).toBe(true);
    expect(isDefineKey("__BUILD_VERSION__.x")).toBe(false);
    expect(isDefineKey("SCHEMA_STRICT.x")).toBe(false);
    expect(isDefineKey("__BUILD_PUBLIC_CONFIG__.")).toBe(false);
    expect(isDefineKey("__BUILD_PUBLIC_CONFIG__.a-b")).toBe(false);
    expect(isDefineKey("NOPE.a")).toBe(false);
  });

  test("CLI --define round-trip: defineFlags -> parseDefineFlags restores the object and leaves", () => {
    const map = defineMap({ __BUILD_PUBLIC_CONFIG__: CONFIG });
    const parsed = parseDefineFlags(defineFlags(map));
    const byName = Object.fromEntries(parsed.map((p) => [p.name, p.value]));
    expect(byName["__BUILD_PUBLIC_CONFIG__"]).toEqual(CONFIG);
    expect(byName["__BUILD_PUBLIC_CONFIG__.features.beta"]).toBe(false);
    expect(
      parseDefineFlags([
        "--define",
        `__BUILD_PUBLIC_CONFIG__:${JSON.stringify({ retries: 2 })}`,
      ])[0]?.value,
    ).toEqual({ retries: 2 });
  });

  test("non-object or non-JSON values fail closed", () => {
    for (const bad of [
      "x",
      true,
      null,
      [1],
      new Date(0),
      new Map(),
      { n: Number.NaN },
      { n: Number.POSITIVE_INFINITY },
      { f: () => 1 },
      { u: undefined },
      { b: 1n },
    ]) {
      expect(
        codeOf(() => defineMap({ __BUILD_PUBLIC_CONFIG__: bad as never })),
      ).toBe("ERR_BUILD_CONSTANT_KIND");
    }
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 20; i++) deep = { next: deep };
    expect(
      codeOf(() => defineMap({ __BUILD_PUBLIC_CONFIG__: deep as never })),
    ).toBe("ERR_BUILD_CONSTANT_KIND");
    expect(
      codeOf(() =>
        parseDefineFlags(['--define=__BUILD_PUBLIC_CONFIG__.features:{"a":1}']),
      ),
    ).toBe("ERR_BUILD_CONSTANT_KIND");
    expect(
      codeOf(() => parseDefineFlags(["--define=__BUILD_PUBLIC_CONFIG__:[1]"])),
    ).toBe("ERR_BUILD_CONSTANT_KIND");
  });
});

describe("recursive secret guard (ERR_BUILD_CONSTANT_SECRET)", () => {
  const SECRET_KEYS = [
    "secret",
    "clientSecret",
    "TOKEN",
    "accessToken",
    "refresh_token",
    "password",
    "Passwd",
    "apiKey",
    "api_key",
    "API-KEY",
    "privateKey",
    "private_key",
    "auth",
    "Authorization",
    "basicAuth",
    "cookie",
    "SessionCookie",
    "credential",
    "awsCredentials",
  ];

  test("each secret-shaped key is refused at the top level", () => {
    for (const key of SECRET_KEYS) {
      expect(PublicDefineGuard.isSecretKey(key)).toBe(true);
      expect(
        codeOf(() => defineMap({ __BUILD_PUBLIC_CONFIG__: { [key]: "x" } })),
      ).toBe("ERR_BUILD_CONSTANT_SECRET");
    }
  });

  test("nested objects, arrays of objects and case variations are refused", () => {
    for (const bad of [
      { upstream: { headers: { Authorization: "x" } } },
      { a: { b: { c: { d: { privateKey: "x" } } } } },
      { regions: [{ id: "us" }, { id: "eu", ApiKey: "x" }] },
      { matrix: [[{ SECRET: "x" }]] },
      { features: { beta: false }, db: { PASSWORD: "x" } },
      // A secret-shaped key is refused even when its value is empty or not a string.
      { token: "" },
      { cookie: { enabled: true } },
    ]) {
      expect(
        codeOf(() => defineMap({ __BUILD_PUBLIC_CONFIG__: bad as never })),
      ).toBe("ERR_BUILD_CONSTANT_SECRET");
    }
  });

  test("URL userinfo in any string value is refused, at any depth", () => {
    for (const url of [
      "https://user:pass@feed.example.test/v1",
      "HTTPS://user@feed.example.test",
      "postgres://svc:pw@db.internal:5432/app",
      "see wss://a:b@host/ws for details",
    ]) {
      expect(PublicDefineGuard.hasUrlUserinfo(url)).toBe(true);
      expect(
        codeOf(() => defineMap({ __BUILD_PUBLIC_CONFIG__: { url } })),
      ).toBe("ERR_BUILD_CONSTANT_SECRET");
      expect(
        codeOf(() =>
          defineMap({ __BUILD_PUBLIC_CONFIG__: { mirrors: [{ url }] } }),
        ),
      ).toBe("ERR_BUILD_CONSTANT_SECRET");
    }
    for (const ok of [
      "https://feed.example.test/v1?x=1",
      "https://feed.example.test/@scope/pkg",
      "ops@example.test",
      "mailto:ops@example.test",
    ]) {
      expect(PublicDefineGuard.hasUrlUserinfo(ok)).toBe(false);
    }
  });

  test("the error names the key path, never the value", () => {
    try {
      defineMap({
        __BUILD_PUBLIC_CONFIG__: { db: { password: "v4lue" } },
      });
      throw new Error("expected a throw");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain("__BUILD_PUBLIC_CONFIG__.db.password");
      expect(msg).not.toContain("v4lue");
    }
  });

  test("CLI --define and hand-built define maps hit the same guard", () => {
    expect(
      codeOf(() =>
        parseDefineFlags([
          `--define=__BUILD_PUBLIC_CONFIG__:${JSON.stringify({ nested: [{ apiKey: "x" }] })}`,
        ]),
      ),
    ).toBe("ERR_BUILD_CONSTANT_SECRET");
    expect(
      codeOf(() =>
        parseDefineFlags(['--define=__BUILD_PUBLIC_CONFIG__.auth.mode:"x"']),
      ),
    ).toBe("ERR_BUILD_CONSTANT_SECRET");
    expect(
      codeOf(() =>
        parseDefineFlags([
          '--define=__BUILD_PUBLIC_CONFIG__.mirror:"https://u:p@h.example.test"',
        ]),
      ),
    ).toBe("ERR_BUILD_CONSTANT_SECRET");
    expect(
      codeOf(() => defineFlags({ "__BUILD_PUBLIC_CONFIG__.cookie": '"x"' })),
    ).toBe("ERR_BUILD_CONSTANT_SECRET");
    expect(
      codeOf(() =>
        defineFlags({ __BUILD_PUBLIC_CONFIG__: '{"a":{"Token":"x"}}' }),
      ),
    ).toBe("ERR_BUILD_CONSTANT_SECRET");
  });

  test("public config (URLs, timeouts, retries, flags) passes", () => {
    expect(() => defineMap({ __BUILD_PUBLIC_CONFIG__: CONFIG })).not.toThrow();
  });
});

describe("inlining + dead-branch elimination", () => {
  test("unbundled reader returns null", () => {
    expect(BuildPublicConfig.get()).toBeNull();
  });

  test("Bun.build({ define }) inlines the object and drops the false-flag branch", async () => {
    const out = await Bun.build({
      entrypoints: [entry],
      outdir: join(dir, "api"),
      target: "bun",
      minify: true,
      define: { ...defineMap({ __BUILD_PUBLIC_CONFIG__: CONFIG }) },
    });
    expect(out.success).toBe(true);
    const bundle = out.outputs[0]!.path;
    const src = await Bun.file(bundle).text();
    expect(src).not.toContain("BETA_ONLY_BRANCH");
    expect(src).not.toContain("__BUILD_PUBLIC_CONFIG__");
    const run = Bun.spawnSync([BUN, bundle]);
    expect(run.exitCode).toBe(0);
    const [branch, json] = run.stdout.toString().trim().split("\n");
    expect(branch).toBe("STABLE_BRANCH");
    expect(JSON.parse(json!)).toEqual(CONFIG);
  });

  test("a true flag keeps its branch (the define, not the code, decides)", async () => {
    const on = { ...CONFIG, features: { beta: true, metrics: true } };
    const out = await Bun.build({
      entrypoints: [entry],
      outdir: join(dir, "api-on"),
      target: "bun",
      minify: true,
      define: { ...defineMap({ __BUILD_PUBLIC_CONFIG__: on }) },
    });
    const src = await out.outputs[0]!.text();
    expect(src).toContain("BETA_ONLY_BRANCH");
    expect(src).not.toContain("STABLE_BRANCH");
  });

  test("CLI `bun build --define` with the same flags matches the API bundle", async () => {
    const outfile = join(dir, "cli.js");
    const proc = Bun.spawnSync(
      [
        BUN,
        "build",
        entry,
        "--target=bun",
        "--minify",
        ...defineFlags(defineMap({ __BUILD_PUBLIC_CONFIG__: CONFIG })),
        "--outfile",
        outfile,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const src = await Bun.file(outfile).text();
    expect(src).not.toContain("BETA_ONLY_BRANCH");
    const run = Bun.spawnSync([BUN, outfile]);
    const [branch, json] = run.stdout.toString().trim().split("\n");
    expect(branch).toBe("STABLE_BRANCH");
    expect(JSON.parse(json!)).toEqual(CONFIG);
  });
});
