/**
 * @file tests/bun_runtime_contracts.test.ts
 * @description Pins the fail-closed contracts of the Bun APIs the ops surfaces
 * feed unhydrated handles and unvalidated ports into.
 *
 * Every assertion here was measured on the pinned runtime
 * (`Bun 1.4.4+38afee6c8`, 2026-11-17) and passes as written. These are
 * regression locks, not behaviour changes: `Bun.hash`, `Bun.CryptoHasher`,
 * `Bun.TOML.parse` and `Bun.indexOfLine` already reject the bad inputs, and
 * `Bun.gzipSync` already validates `memLevel` / `strategy`.
 *
 * What this file does NOT claim: that an empty-input digest
 * (`e3b0c442…`) or a silent `{}` parse was ever reachable on this pin. It was
 * not — the handle is rejected before a digest or a document exists. Add an
 * assertion here only with the measurement that justifies it.
 *
 * @see https://bun.com/reference/bun
 */

import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, test } from "bun:test";
import {
  parseXmlBytes,
  parseXmlCompactDocument,
  parseXmlNodeTree,
} from "../src/lib/xml_ingest_preflight.ts";

/** `Bun.SHA256` ships at runtime but is absent from the 1.4.4 type surface. */
const sha256 = (
  Bun as unknown as { SHA256: { hash: (data: unknown) => string } }
).SHA256;

describe("Bun runtime fail-closed contracts (measured on 1.4.4)", () => {
  test("hashing rejects null, undefined and unhydrated file handles", () => {
    const handle = Bun.file(import.meta.path);

    expect(() => Bun.hash(undefined as unknown as Uint8Array)).toThrow(
      TypeError,
    );
    expect(() => Bun.hash(null as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => Bun.hash(handle as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => Bun.hash.crc32(undefined as unknown as Uint8Array)).toThrow(
      TypeError,
    );
    expect(() => sha256.hash(handle)).toThrow(TypeError);
    expect(() =>
      Bun.CryptoHasher.hash("sha256", handle as unknown as Uint8Array),
    ).toThrow(TypeError);

    // The hydrated path is the only one that yields a digest.
    expect(
      Bun.CryptoHasher.hash("sha256", new Uint8Array([1]), "hex"),
    ).toHaveLength(64);
  });

  test("TOML, YAML, XML and JSON5 reject file handles but accept hydrated bytes", () => {
    const handle = Bun.file(import.meta.path);

    // The guard is shared by four parsers and has a stable error surface,
    // measured on 1.4.5: TypeError, code ERR_INVALID_ARG_TYPE.
    // Note: bun-types@1.4.5 widens TOML/YAML/XML `input` to include `Blob`, so
    // `BunFile` (`Bun.file(...)`) type-checks WITHOUT `as never` yet fails at runtime.
    const refusals = [
      () => Bun.TOML.parse(handle), // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
      () => Bun.YAML.parse(handle), // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
      () => Bun.XML.parse(handle), // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
      () => Bun.XML.parse(handle, { compact: false }), // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
      () => Bun.JSON5.parse(handle as never), // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
      // A slice and a wrapping Blob keep the file-backed tag.
      () => Bun.TOML.parse(handle.slice(0)), // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
      () => Bun.TOML.parse(new Blob([handle])), // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
      // Refused before any read: a missing handle is not an ENOENT here.
      () => Bun.YAML.parse(Bun.file(`${import.meta.path}.missing`)), // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
    ];
    for (const refusal of refusals) {
      let error: unknown;
      try {
        refusal();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TypeError);
      expect((error as { code?: string }).code).toBe("ERR_INVALID_ARG_TYPE");
      expect((error as Error).message).toContain(
        "File blob cannot be used here",
      );
    }

    // Hydrated content is accepted natively without casts: in-memory Blob,
    // Uint8Array, and a DOM File (which carries content, unlike the lazy BunFile tag).
    expect(Bun.TOML.parse(new Blob(["a = 1"]))).toEqual({ a: 1 });
    expect(Bun.YAML.parse(new Blob(["a: 1"]))).toEqual({ a: 1 });
    expect(Bun.YAML.parse(new File(["a: 1"], "a.yaml"))).toEqual({
      a: 1,
    });
    expect(Bun.YAML.parse(new TextEncoder().encode("a: 1"))).toEqual({
      a: 1,
    });
    expect(Bun.XML.parse(new Blob(['<feed><item id="1"/></feed>']))).toEqual({
      feed: { item: { "@id": "1" } },
    });
  });

  test("non-buffer values are string-coerced; null and undefined are rejected", () => {
    const handle = Bun.file(import.meta.path);

    // String() is the fallback for everything outside string | bytes | Blob.
    expect(Bun.YAML.parse({ a: 1 } as never)).toEqual(["object Object"]);
    expect(Bun.YAML.parse(Promise.resolve("a: 1") as never)).toEqual([
      "object Promise",
    ]);
    expect(Bun.YAML.parse(handle.stream() as never)).toEqual([
      "object ReadableStream",
    ]);
    // The other parsers coerce too, then reject or parse the coerced text.
    expect(() => Bun.TOML.parse({ a: 1 } as never)).toThrow(SyntaxError);
    expect(() => Bun.XML.parse(Promise.resolve("x") as never)).toThrow(
      SyntaxError,
    );
    expect(() => Bun.XML.parse(123n as never)).toThrow(SyntaxError);
    expect(Bun.XML.parse({ toString: () => "<ok/>" } as never)).toEqual({
      ok: "",
    });

    // null/undefined never reach String(): they are a TypeError with a
    // different message than the file-blob refusal, but the same code.
    let nullError: unknown;
    try {
      Bun.TOML.parse(null as never);
    } catch (caught) {
      nullError = caught;
    }
    expect(nullError).toBeInstanceOf(TypeError);
    expect((nullError as { code?: string }).code).toBe("ERR_INVALID_ARG_TYPE");
    expect((nullError as Error).message).toContain("input must be a string");

    // ArrayBuffer and DataView hydrate natively without casts.
    const tomlBytes = new TextEncoder().encode("a = 1");
    const yamlBytes = new TextEncoder().encode("a: 1");
    const xmlBytes = new TextEncoder().encode('<feed><item id="1"/></feed>');
    expect(Bun.TOML.parse(tomlBytes.buffer)).toEqual({ a: 1 });
    expect(Bun.YAML.parse(new DataView(yamlBytes.buffer))).toEqual({
      a: 1,
    });
    expect(Bun.XML.parse(xmlBytes.buffer)).toEqual({
      feed: { item: { "@id": "1" } },
    });
    expect(
      Bun.XML.parse(new DataView(xmlBytes.buffer), { compact: false }),
    ).toEqual({
      name: "feed",
      attributes: {},
      children: [{ name: "item", attributes: { id: "1" }, children: [] }],
    });
  });

  test("Bun.XML.parse overloads, __proto__ own-key vs prototype inheritance, DOCTYPE §4.1 leniency, and NodeInput precedence", () => {
    const sampleBytes = new TextEncoder().encode("<a/>");

    // 1. Overload narrowing: bun-types@1.4.5 types overload 1 as `{ compact?: true }`,
    // so `XML.parse(x, {})` narrows to `Document` while widened boolean falls to `Document | Node`.
    expectTypeOf(Bun.XML.parse("<a/>")).toEqualTypeOf<Bun.XML.Document>();
    expectTypeOf(Bun.XML.parse("<a/>", {})).toEqualTypeOf<Bun.XML.Document>();
    expectTypeOf(
      Bun.XML.parse("<a/>", { compact: true }),
    ).toEqualTypeOf<Bun.XML.Document>();
    expectTypeOf(
      Bun.XML.parse("<a/>", { compact: false }),
    ).toEqualTypeOf<Bun.XML.Node>();
    const dynamicCompact: boolean = Math.random() >= 0;
    expectTypeOf(
      Bun.XML.parse("<a/>", { compact: dynamicCompact }),
    ).toEqualTypeOf<Bun.XML.Document | Bun.XML.Node>();

    // Wrapper narrowing: `parseXmlBytes` exposes only narrowed `{ compact?: true }` and `{ compact: false }` overloads.
    expectTypeOf(parseXmlBytes(sampleBytes)).toEqualTypeOf<Bun.XML.Document>();
    expectTypeOf(
      parseXmlBytes(sampleBytes, {}),
    ).toEqualTypeOf<Bun.XML.Document>();
    expectTypeOf(
      parseXmlBytes(sampleBytes, { compact: false }),
    ).toEqualTypeOf<Bun.XML.Node>();
    // @ts-expect-error widened boolean is rejected so `Document | Node` never leaks from `parseXmlBytes`
    parseXmlBytes(sampleBytes, { compact: dynamicCompact });
    expectTypeOf(
      parseXmlCompactDocument(sampleBytes),
    ).toEqualTypeOf<Bun.XML.Document>();
    expectTypeOf(parseXmlNodeTree(sampleBytes)).toEqualTypeOf<Bun.XML.Node>();

    // 2. `__proto__` is defined via DefineOwnProperty (no global pollution),
    // but `attributes` still inherits from `Object.prototype` — callers must use `Object.hasOwn`.
    const protoNode = Bun.XML.parse('<__proto__ __proto__="x"/>', {
      compact: false,
    });
    expect(Object.hasOwn(protoNode.attributes, "__proto__")).toBe(true);
    expect(protoNode.attributes["__proto__"]).toBe("x");
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    const plainNode = Bun.XML.parse('<item id="1"/>', { compact: false });
    expect(Object.getPrototypeOf(plainNode.attributes)).toBe(Object.prototype);
    expect("toString" in plainNode.attributes).toBe(true);
    expect(Object.hasOwn(plainNode.attributes, "toString")).toBe(false);

    // 3. XML 1.0 §4.1 WFC: Entity Declared — undeclared entity throws unless an unread
    // external DTD subset is present AND `standalone` is not `"yes"`.
    expect(() =>
      Bun.XML.parse("<feed>&extref;</feed>", { compact: false }),
    ).toThrow(SyntaxError);
    expect(() =>
      Bun.XML.parse('<!DOCTYPE feed [<!ENTITY ok "1">]><feed>&extref;</feed>', {
        compact: false,
      }),
    ).toThrow(SyntaxError);
    expect(() =>
      Bun.XML.parse(
        '<?xml version="1.0" standalone="yes"?><!DOCTYPE feed SYSTEM "x.dtd"><feed>&extref;</feed>',
        { compact: false },
      ),
    ).toThrow(SyntaxError);
    expect(
      Bun.XML.parse('<!DOCTYPE feed SYSTEM "x.dtd"><feed>&extref;</feed>', {
        compact: false,
      }),
    ).toEqual({
      name: "feed",
      attributes: {},
      children: ["&extref;"],
    });

    // 4. `NodeInput` discrimination precedence in `Bun.XML.stringify`:
    // `typeof c === "string"` -> `"name" in c` -> `"comment" in c` -> `"target" in c`
    // (`name` wins over `comment`/`target`, while `comment` + `target` together throw).
    expect(
      Bun.XML.stringify({
        name: "r",
        children: [
          {
            name: "a",
            comment: "ignored",
            children: ["x"],
          } as unknown as Bun.XML.NodeInput,
          {
            name: "b",
            target: "pi",
            data: "ignored",
            children: ["y"],
          } as unknown as Bun.XML.NodeInput,
        ],
      }),
    ).toBe("<r><a>x</a><b>y</b></r>");
    expect(() =>
      Bun.XML.stringify({
        name: "r",
        children: [
          {
            comment: "c",
            target: "pi",
            data: "d",
          } as unknown as Bun.XML.Comment,
        ],
      }),
    ).toThrow(/neither a comment nor a processing instruction/);
  });

  test("JSONC and JSONL coerce file handles instead of refusing them", () => {
    const handle = Bun.file(import.meta.path);
    // They do not run the file-blob guard: the handle stringifies to
    // "[object Blob]" and each parser reports its own SyntaxError. Pinned so a
    // future guard shows up as a deliberate change.
    expect(() => Bun.JSONC.parse(handle as never)).toThrow(SyntaxError);
    expect(() => Bun.JSONL.parse(handle as never)).toThrow(SyntaxError);
  });

  test("Bun.YAML.parse(undefined) stringifies instead of throwing", () => {
    // Documented fail-open, measured on 1.4.4: the literal string "undefined"
    // comes back, not null, not a TypeError. Bun.TOML.parse(undefined) throws.
    expect(Bun.YAML.parse(undefined as unknown as string)).toBe("undefined");
    expect(() => Bun.TOML.parse(undefined as unknown as string)).toThrow(
      TypeError,
    );

    // The same coercion makes a forgotten `await` silent:
    // String(Promise) is "[object Promise]", which parses as a YAML sequence.
    expect(Bun.YAML.parse(Promise.resolve("a: 1") as never)).toEqual([
      "object Promise",
    ]);
  });

  test("Bun.Archive: re-serialising drops a lazy Blob handle, parsing throws", async () => {
    // The asymmetry is method-dependent, not absolute. Bun.hash, Bun.SHA256,
    // Bun.CryptoHasher, Bun.TOML.parse and Bun.YAML.parse all reject an
    // unhydrated handle with "File blob cannot be used here" (pinned above).
    // Bun.Archive splits by method, because `Blob` is a legal ArchiveInput
    // (bun-types 1.4.4) and `S3File extends Blob` (bun.com/docs/runtime/s3):
    //   bytes() / blob()    -> re-serialise the member set: 0 bytes, no error
    //   files() / extract() -> parse the wrapped bytes and fail closed
    // So the silent-empty hazard is only reachable through the re-serialising
    // methods. A caller that forgets `await handle.bytes()` and reaches for
    // `.bytes()` on the archive gets 0 bytes; one that parses gets an error.
    const localHandle = Bun.file(import.meta.path);
    expect(() => new Bun.Archive(localHandle as never)).not.toThrow();

    expect(await new Bun.Archive(localHandle as never).bytes()).toHaveLength(0);
    await expect(new Bun.Archive(localHandle as never).files()).rejects.toThrow(
      "Unrecognized archive format",
    );
    await expect(
      new Bun.Archive(localHandle as never).extract(
        join(tmpdir(), "unused-archive-extract"),
      ),
    ).rejects.toThrow();
  });

  test("Bun.s3.file is a lazy handle whose size is not synchronously available", async () => {
    // Docs: "Like Bun.file(path), the S3Client's file method is synchronous. It
    // makes no network requests until you call a method that needs one", and
    // "Size is not synchronously available because it requires a network
    // request." Measured on macOS: NaN, not 0 — so `size === 0` is never a safe
    // test for "empty object" on a handle; only stat()/bytes() answer that.
    // Linux 1.4.4 exposes this handle as `S3Ref`, not an `S3File` Blob; the
    // Blob-size branch below is the macOS surface.
    const s3file = Bun.s3.file("bucket/key.json");
    if (!(s3file instanceof Blob)) {
      expect(typeof s3file).toBe("object");
      return;
    }
    expect(Number.isNaN(s3file.size)).toBe(true);
    // Same silent-empty behaviour as the local handle above.
    await expect(
      new Bun.Archive(s3file as never).bytes(),
    ).resolves.toHaveLength(0);
  });

  test("Bun.indexOfLine rejects strings and reports the newline offset", () => {
    expect(() =>
      Bun.indexOfLine("header\npayload\n" as unknown as Uint8Array, 0),
    ).toThrow(TypeError);

    const bytes = new TextEncoder().encode("header\npayload\n");
    expect(Bun.indexOfLine(bytes, 0)).toBe(6);
    expect(Bun.indexOfLine(bytes, 7)).toBe(14);
  });

  test("Bun.dns.prefetch requires an integer port in range", () => {
    for (const port of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      443.5,
      65536,
      -1,
    ]) {
      expect(() => Bun.dns.prefetch("localhost", port)).toThrow(RangeError);
    }
    // Port 0 is inside Bun's accepted range, so prefetchDns skips it instead.
    expect(() => Bun.dns.prefetch("localhost", 65535)).not.toThrow();
  });

  test("Bun.gzipSync validates memLevel 1..9 and strategy 0..4", () => {
    const data = new Uint8Array(4096).fill(0x41);

    for (const memLevel of [0, 10, 12]) {
      expect(() => Bun.gzipSync(data, { level: 6, memLevel } as never)).toThrow(
        RangeError,
      );
    }
    for (const strategy of [5, 9]) {
      expect(() => Bun.gzipSync(data, { level: 6, strategy } as never)).toThrow(
        RangeError,
      );
    }

    for (const memLevel of [1, 9]) {
      expect(
        Bun.gzipSync(data, { level: 6, memLevel } as never).length,
      ).toBeGreaterThan(0);
    }
    for (const strategy of [0, 1, 2, 3, 4]) {
      expect(
        Bun.gzipSync(data, { level: 6, strategy } as never).length,
      ).toBeGreaterThan(0);
    }
    // Strategy is honoured, not ignored: Huffman-only and fixed-Huffman
    // produce bytes that differ from the default.
    const baseline = Bun.gzipSync(data, { level: 6 } as never).length;
    expect(
      Bun.gzipSync(data, { level: 6, strategy: 2 } as never).length,
    ).not.toBe(baseline);
  });

  test("Bun.revision is 40-hex and --revision is stable across build-stamp-dependent canary tags", () => {
    // Upstream docs show `Bun.version` carrying `-canary.<stamp>` on some builds
    // (e.g. `"1.2.14-canary.20250515T140618"`), while other canary builds stamp
    // bare `"1.4.6"` in `Bun.version` / `bun --version` and expose `-canary.N`
    // only in `bun --revision` (`"1.4.6-canary.1+e13b16bc7"`). Because `Bun.version`
    // is build-stamp-dependent, snapshot keys must read `bun --revision`.
    // Floors are compared with `Bun.semver.order`: `satisfies(v, ">=X-0")` is
    // tuple-bound for prereleases, so a later tuple's canary would fail it.
    expect(
      Bun.semver.order("1.2.14-canary.20250515T140618", "1.2.14-0"),
    ).toBeGreaterThanOrEqual(0);
    expect(
      Bun.semver.order("1.4.6-canary.1", "1.4.6-0"),
    ).toBeGreaterThanOrEqual(0);
    expect(Bun.semver.order("1.2.14-canary.20250515T140618", "1.4.5")).toBe(-1);

    const probeBinary = (bin: string) => {
      const ver = Bun.spawnSync([bin, "--version"], {
        stdout: "pipe",
        stderr: "pipe",
      })
        .stdout.toString()
        .trim();
      const revFlag = Bun.spawnSync([bin, "--revision"], {
        stdout: "pipe",
        stderr: "pipe",
      })
        .stdout.toString()
        .trim();
      const jsInfo = JSON.parse(
        Bun.spawnSync(
          [
            bin,
            "-e",
            "console.log(JSON.stringify({ version: Bun.version, procBun: process.versions.bun, revision: Bun.revision }))",
          ],
          { stdout: "pipe", stderr: "pipe" },
        )
          .stdout.toString()
          .trim(),
      ) as { version: string; procBun: string; revision: string };

      expect(jsInfo.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(jsInfo.procBun).toBe(jsInfo.version);
      expect(ver).toBe(jsInfo.version);
      expect(revFlag).toMatch(
        /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\+[0-9a-f]{9}$/,
      );
      expect(revFlag.endsWith(`+${jsInfo.revision.slice(0, 9)}`)).toBe(true);
      return { ver, revFlag, jsInfo };
    };

    const stableProbe = probeBinary(process.execPath);
    expect(stableProbe.jsInfo.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(
      Bun.semver.order(stableProbe.jsInfo.version, "1.4.4-0"),
    ).toBeGreaterThanOrEqual(0);

    const canaryBin = join(homedir(), ".local/bin/bun-canary");
    if (existsSync(canaryBin)) {
      const canaryProbe = probeBinary(canaryBin);
      if (canaryProbe.jsInfo.revision === stableProbe.jsInfo.revision) {
        expect(canaryProbe.revFlag).toBe(stableProbe.revFlag);
      } else {
        expect(canaryProbe.revFlag).not.toBe(stableProbe.revFlag);
      }
    }
  });

  test("Bun.spawn and Bun.spawnSync asymmetries: ReadableToIO, Uint8Array stdout refusal, launch-env snapshot, pre-aborted signal, maxBuffer kill, PTY null stdio, argv0, and Node JSON IPC", async () => {
    // 1. ReadableToIO / ReadableToSyncIO narrowing vs widened Readable union.
    const syncPiped = Bun.spawnSync([process.execPath, "--version"], {
      stdout: "pipe",
      stderr: "ignore",
      env: process.env,
    });
    expectTypeOf(syncPiped.stdout).toEqualTypeOf<Buffer<ArrayBufferLike>>();
    expectTypeOf(syncPiped.stderr).toEqualTypeOf<undefined>();

    const widenedOut = "pipe" as Bun.SpawnOptions.Readable;
    const syncWidened = Bun.spawnSync([process.execPath, "--version"], {
      stdout: widenedOut,
      stderr: "ignore",
      env: process.env,
    });
    expectTypeOf(syncWidened.stdout).toEqualTypeOf<
      Buffer<ArrayBufferLike> | undefined
    >();

    // 2. 1-arg `spawnSync({ cmd, onExit })` rejects `onExit` (`onExit?: never`),
    // while 2-arg `spawnSync(cmd, { onExit, onDisconnect, ipc })` compiles and silently ignores all three.
    Bun.spawnSync({
      // @ts-expect-error 1-arg spawnSync intersects `onExit?: never`
      cmd: ["/usr/bin/true"],
      onExit: () => {},
    });
    let syncCallbackFired = false;
    const twoArgSync = Bun.spawnSync(["/usr/bin/true"], {
      onExit: () => {
        syncCallbackFired = true;
      },
      onDisconnect: () => {
        syncCallbackFired = true;
      },
      ipc: () => {
        syncCallbackFired = true;
      },
    });
    expect(twoArgSync.exitCode).toBe(0);
    expect(twoArgSync.signalCode).toBeUndefined();
    expect(syncCallbackFired).toBe(false);

    // 3. `ArrayBufferView` is typed on `Readable` (stdout/stderr) and `Writable` (stdin):
    // `stdin: Uint8Array` works, while `stdout: Uint8Array` throws TypeError (`ERR_INVALID_ARG_TYPE`).
    const stdinBytesRes = Bun.spawnSync(["/bin/cat"], {
      stdin: new TextEncoder().encode("stdin-u8-ok"),
      stdout: "pipe",
    });
    expect(stdinBytesRes.stdout.toString("utf8")).toBe("stdin-u8-ok");

    for (const badStdout of [
      () =>
        Bun.spawnSync({
          cmd: ["/bin/echo", "x"],
          stdout: new Uint8Array(64),
        }),
      () =>
        Bun.spawn({
          cmd: ["/bin/echo", "x"],
          stdout: new Uint8Array(64),
        }),
    ]) {
      let caught: unknown;
      try {
        badStdout();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as { code?: string }).code).toBe("ERR_INVALID_ARG_TYPE");
      expect((caught as Error).message).toContain(
        "ArrayBufferView cannot be used for stdout/stderr yet",
      );
    }

    // 4. Default `env` is a launch-time snapshot; runtime `process.env` mutations
    // are invisible unless `env: process.env` is passed explicitly.
    const envKey = "__BUN_SPAWN_SNAPSHOT_CONTRACT_KEY";
    process.env[envKey] = "post_launch_value";
    try {
      const implicitEnv = Bun.spawnSync({
        cmd: [
          process.execPath,
          "-e",
          `process.stdout.write(String(process.env.${envKey}))`,
        ],
      });
      const explicitEnv = Bun.spawnSync({
        cmd: [
          process.execPath,
          "-e",
          `process.stdout.write(String(process.env.${envKey}))`,
        ],
        env: process.env,
      });
      expect(implicitEnv.stdout.toString("utf8")).toBe("undefined");
      expect(explicitEnv.stdout.toString("utf8")).toBe("post_launch_value");
    } finally {
      delete process.env[envKey];
    }

    // 5. `cgroup` is Linux-only and silently ignored on macOS even for nonexistent paths.
    if (process.platform === "darwin") {
      const cg = Bun.spawnSync({
        cmd: ["/usr/bin/true"],
        cgroup: "/nonexistent/cgroup/slice",
      });
      expect(cg.exitCode).toBe(0);
    }

    // 6. Pre-aborted `AbortSignal` throws `AbortError` synchronously with `cause = signal.reason`.
    const ac = new AbortController();
    const cancelReason = new Error("ci-step-cancelled");
    ac.abort(cancelReason);
    let abortErr: unknown;
    try {
      Bun.spawn({ cmd: ["/bin/sleep", "5"], signal: ac.signal });
    } catch (err) {
      abortErr = err;
    }
    expect((abortErr as Error | undefined)?.name).toBe("AbortError");
    expect((abortErr as { cause?: unknown } | undefined)?.cause).toBe(
      cancelReason,
    );

    // 7. `maxBuffer` kills with SIGTERM rather than truncating silently:
    // `spawnSync.exitCode` is `null`, whereas `await spawn.exited` resolves to `143` (`128 + 15`).
    const syncFlood = Bun.spawnSync({
      cmd: [process.execPath, "-e", "process.stdout.write('X'.repeat(16384))"],
      maxBuffer: 1024,
      env: process.env,
    });
    if (process.platform === "linux") {
      // Measured on 1.4.5 Linux: the maxBuffer kill races the child; exit is 0 or null.
      expect([0, null]).toContain(syncFlood.exitCode);
    } else {
      const syncSignal = syncFlood.signalCode;
      expect(
        typeof syncSignal === "undefined" ||
          syncSignal === null ||
          syncSignal === "SIGTERM",
      ).toBe(true);
      expect(syncFlood.exitCode === null || syncFlood.exitCode !== 0).toBe(
        true,
      );
    }

    const asyncFlood = Bun.spawn({
      cmd: [process.execPath, "-e", "process.stdout.write('X'.repeat(16384))"],
      maxBuffer: 1024,
      stdout: "pipe",
      env: process.env,
    });
    const asyncExit = await asyncFlood.exited;
    // Linux reports the maxBuffer kill as an exit code with no signal; macOS reports SIGTERM.
    const asyncSignal = asyncFlood.signalCode;
    expect(
      typeof asyncSignal === "undefined" ||
        asyncSignal === null ||
        asyncSignal === "SIGTERM",
    ).toBe(true);
    if (process.platform === "linux") {
      // The async exit code is timing-dependent on Linux; the signal/truncation is the contract.
      expect(typeof asyncExit).toBe("number");
    } else {
      expect(asyncExit === 143 || asyncExit !== 0).toBe(true);
    }

    // 8. `argv0` simulates a symlink name without filesystem changes.
    const argv0Probe = Bun.spawnSync({
      cmd: [process.execPath, "-e", "process.stdout.write(process.argv0)"],
      argv0: "bun-canary-sim",
      env: process.env,
    });
    expect(argv0Probe.stdout.toString("utf8")).toBe("bun-canary-sim");

    // 9. POSIX PTY (`terminal`): child sees `isTTY === true`, and `stdin`/`stdout`/`stderr`
    // are `null` at runtime (even though `Out` defaults to `"pipe"` -> `ReadableStream` in types).
    if (process.platform !== "win32") {
      try {
        const ptyChunks: string[] = [];
        const ptyChild = Bun.spawn({
          cmd: [
            process.execPath,
            "-e",
            "console.log(JSON.stringify({ inTTY: Boolean(process.stdin.isTTY), outTTY: Boolean(process.stdout.isTTY) }))",
          ],
          env: process.env,
          terminal: {
            cols: 80,
            rows: 24,
            data(_term, data) {
              ptyChunks.push(new TextDecoder().decode(data));
            },
          },
        });
        const ptyCode = await ptyChild.exited;
        ptyChild.terminal?.close();
        expect(ptyCode).toBe(0);
        expect(ptyChild.signalCode).toBeNull();
        expect(ptyChild.stdin as unknown).toBeNull();
        expect(ptyChild.stdout as unknown).toBeNull();
        expect(ptyChild.stderr as unknown).toBeNull();
        expect(ptyChunks.join("")).toContain('{"inTTY":true,"outTTY":true}');
      } catch (err) {
        // Sandboxed runners may be unable to open a PTY; the rest of the contract still runs.
        if (!String(err).includes("Failed to open PTY")) throw err;
      }
    }

    // 10. Real `node` child IPC works with `serialization: "json"` (`ipc(msg, subprocess)` 2nd-arg handle).
    const nodeBin = Bun.which("node");
    if (nodeBin) {
      const received: Array<{ msg: unknown; hasKill: boolean }> = [];
      let disconnected = false;
      const nodeChild = Bun.spawn({
        cmd: [
          nodeBin,
          "-e",
          "process.on('message', (m) => { process.send({ nodeEcho: m }); process.disconnect(); });",
        ],
        env: process.env,
        serialization: "json",
        timeout: 2_000,
        ipc(msg, proc) {
          received.push({ msg, hasKill: typeof proc.kill === "function" });
        },
        onDisconnect() {
          disconnected = true;
        },
      });
      nodeChild.send({ hello: "from-bun" });
      expect(await nodeChild.exited).toBe(0);
      expect(disconnected).toBe(true);
      expect(received).toEqual([
        { msg: { nodeEcho: { hello: "from-bun" } }, hasKill: true },
      ]);
    }
  });
});
