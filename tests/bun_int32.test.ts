/**
 * Bun's `int32` module type (`import type { int32 } from "bun"`, coerced with `| 0`) on Bun 1.4.5:
 * the `Int32` helper's bounds, the ambient declaration under `bun check`, `bun fmt --check` on the
 * type import, how the binding scanner classifies it, and the hot paths that adopted it
 * (`lib/webp_metadata.ts`, `lib/bun_reference_anchors.ts`, `lib/terminal_format.ts`).
 * Deterministic and offline.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as bunNs from "bun";
import { markdown, type int32 } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { BunModuleBindings } from "../lib/bun_module_bindings.ts";
import { BunReferenceAnchors } from "../lib/bun_reference_anchors.ts";
import { scanBunShapeSource } from "../lib/bun_shapes.ts";
import { Int32 } from "../lib/int32.ts";
import { displayWidth, padDisplay } from "../lib/terminal_format.ts";
import {
  parseWebpMetadata,
  WEBP_MAX_INT32_BYTES,
  WebpMetadataError,
} from "../lib/webp_metadata.ts";
import {
  encodeWebp,
  riffChunk,
  riffWebp,
  synthPng,
  vp8xPayload,
} from "./support/webp_fixtures.ts";

const ROOT = path.join(import.meta.dir, "..");
const BUN = process.execPath;
const MIN = -0x8000_0000;
const MAX = 0x7fff_ffff;

describe("`| 0` narrowing: 32-bit signed truncation and wraparound", () => {
  test("bounds survive, overflow wraps, fractions truncate toward zero", () => {
    expect(MAX | 0).toBe(MAX);
    expect(MIN | 0).toBe(MIN);
    expect((MAX + 1) | 0).toBe(MIN);
    expect((MIN - 1) | 0).toBe(MAX);
    expect(0xffff_ffff | 0).toBe(-1);
    expect(0x1_0000_0000 | 0).toBe(0);
    expect(2.9 | 0).toBe(2);
    expect(-2.9 | 0).toBe(-2);
    expect(Object.is(-0.5 | 0, 0)).toBe(true);
    expect(Number.NaN | 0).toBe(0);
    expect(Infinity | 0).toBe(0);
    expect(-Infinity | 0).toBe(0);
  });

  test("Int32.of is exactly `| 0`", () => {
    for (const value of [
      0,
      1,
      -1,
      MAX,
      MIN,
      MAX + 1,
      MIN - 1,
      2.9,
      -2.9,
      1e20,
      Number.NaN,
      Infinity,
      -Infinity,
      0xffff_ffff,
    ]) {
      expect(Int32.of(value)).toBe(value | 0);
    }
  });

  test("MIN and MAX are the int32 range", () => {
    expect([Int32.MIN, Int32.MAX]).toEqual([MIN, MAX]);
  });

  test("Int32.is accepts whole numbers in range only", () => {
    for (const ok of [0, 1, -1, MAX, MIN]) expect(Int32.is(ok)).toBe(true);
    for (const bad of [
      MAX + 1,
      MIN - 1,
      0.5,
      Number.NaN,
      Infinity,
      -Infinity,
      "1",
      null,
      undefined,
      1n,
    ]) {
      expect(Int32.is(bad)).toBe(false);
    }
  });

  test("Int32.checked fails closed where `| 0` would wrap", () => {
    expect(Int32.checked(MAX)).toBe(MAX);
    expect(Int32.checked(MIN)).toBe(MIN);
    for (const bad of [
      MAX + 1,
      MIN - 1,
      0xffff_ffff,
      1.5,
      Number.NaN,
      Infinity,
    ]) {
      expect(() => Int32.checked(bad, "size")).toThrow(RangeError);
    }
    expect(() => Int32.checked(0xffff_ffff, "size")).toThrow(
      "size 4294967295 is not an int32",
    );
  });

  test("Int32.clamp saturates instead of wrapping", () => {
    expect(Int32.clamp(Infinity)).toBe(MAX);
    expect(Int32.clamp(-Infinity)).toBe(MIN);
    expect(Int32.clamp(0xffff_ffff)).toBe(MAX);
    expect(Int32.clamp(MIN - 5)).toBe(MIN);
    expect(Int32.clamp(Number.NaN)).toBe(0);
    expect(Int32.clamp(7.9)).toBe(7);
    expect(Int32.clamp(-7.9)).toBe(-7);
  });

  test("Int32.add / sub wrap, Int32.product widens to an exact double", () => {
    expect(Int32.add(MAX, 1)).toBe(MIN);
    expect(Int32.sub(MIN, 1)).toBe(MAX);
    expect(Int32.add(2, 3)).toBe(5);
    expect(Int32.product(1 << 24, 1 << 24)).toBe(2 ** 48);
    expect(Int32.product(MAX, 2)).toBe(MAX * 2);
  });
});

describe('import type { int32 } from "bun" under bun check', () => {
  let dir = "";

  beforeAll(async () => {
    // Inside the repo's `node_modules` so `@types/bun` resolves; git-ignored and removed below.
    dir = await mkdtemp(path.join(ROOT, "node_modules", ".int32-check-"));
  });
  afterAll(async () => {
    if (dir !== "") await rm(dir, { recursive: true, force: true });
  });

  async function check(
    name: string,
    files: Record<string, string>,
  ): Promise<{ code: number; out: string }> {
    const sub = path.join(dir, name);
    const shim = path.join(ROOT, "types", "bun-int32.d.ts");
    await Bun.write(
      path.join(sub, "tsconfig.json"),
      JSON.stringify({
        extends: path.join(ROOT, "tsconfig.json"),
        compilerOptions: { types: ["bun"] },
        include: [],
        files: [shim, ...Object.keys(files).map((f) => path.join(sub, f))],
      }),
    );
    for (const [file, text] of Object.entries(files)) {
      await Bun.write(path.join(sub, file), text);
    }
    const proc = Bun.spawnSync(
      [BUN, "check", "--no-script", "-p", path.join(sub, "tsconfig.json")],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    return {
      code: proc.exitCode,
      out: `${proc.stdout.toString()}${proc.stderr.toString()}`,
    };
  }

  const CURSOR = `import type { int32 } from "bun";
class Cursor { line: int32 = 0; column: int32 = 0; }
export function advance(cursor: Cursor, by: int32): void {
  cursor.column = (cursor.column + by) | 0;
}
export const wrapped: int32 = (0x7fffffff + 1) | 0;
export const plain: number = wrapped;
`;

  test("Bun's documented Cursor example type checks with the ambient int32", async () => {
    const result = await check("cursor", { "cursor.ts": CURSOR });
    expect(result.out).toContain("No type errors");
    expect(result.code).toBe(0);
  });

  test("an identical upstream declaration alongside the ambient one is not a conflict", async () => {
    const result = await check("duplicate", {
      "cursor.ts": CURSOR,
      "upstream.d.ts": `declare module "bun" {
  type int32 = number & { readonly "bun.int32"?: true };
}
`,
    });
    expect(result.out).toContain("No type errors");
    expect(result.code).toBe(0);
  });

  test("a non-number is rejected", async () => {
    const result = await check("reject", {
      "bad.ts": `import type { int32 } from "bun";\nexport const nope: int32 = "1";\n`,
    });
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("bad.ts");
  });

  test("the repo's own int32 modules format cleanly with bun fmt --check", () => {
    const files = [
      "lib/int32.ts",
      "lib/webp_metadata.ts",
      "lib/bun_reference_anchors.ts",
      "lib/bun_module_bindings.ts",
      "lib/terminal_format.ts",
      "types/bun-int32.d.ts",
      "tests/bun_int32.test.ts",
    ];
    const proc = Bun.spawnSync(
      [BUN, "fmt", "--no-script", "--check", ...files],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.stderr.toString() + proc.stdout.toString()).not.toContain(
      "would reformat",
    );
    expect(proc.exitCode).toBe(0);
  });
});

describe("lib/bun_module_bindings.ts: type-only imports are types, not runtime reads", () => {
  const types = (text: string) => {
    const set = BunModuleBindings.collect(text);
    return {
      members: [...set.members].sort(),
      types: [...set.types].sort(),
      namespaces: [...set.namespaces].sort(),
    };
  };

  test("import type { int32 } classifies as a type binding", () => {
    expect(types('import type { int32 } from "bun";')).toEqual({
      members: [["int32", "int32"]],
      types: [["int32", "int32"]],
      namespaces: ["Bun"],
    });
  });

  test("inline `type` specifiers and aliases split types from values", () => {
    expect(
      types('import { file, type int32 as i32, YAML } from "bun";'),
    ).toEqual({
      members: [
        ["YAML", "YAML"],
        ["file", "file"],
        ["i32", "int32"],
      ],
      types: [["i32", "int32"]],
      namespaces: ["Bun"],
    });
    const set = BunModuleBindings.collect(
      'import { type int32 as i32, type int32 as n } from "bun";',
    );
    expect(BunModuleBindings.typeAliasesFor(set, "int32")).toEqual([
      "i32",
      "n",
    ]);
    expect(BunModuleBindings.aliasesFor(set, "int32")).toEqual([]);
  });

  test("type-only default and namespace imports keep their existing namespace binding", () => {
    expect(types('import type B from "bun";').namespaces).toEqual(["B", "Bun"]);
    expect(types('import type * as B from "bun";').namespaces).toEqual([
      "B",
      "Bun",
    ]);
    expect(types('import B from "bun";').namespaces).toEqual(["B", "Bun"]);
  });

  test("aliasesFor lists runtime locals only; type-only locals stay in members and types", () => {
    const set = BunModuleBindings.collect(
      'import { env as e, type env as t } from "bun";\nimport type { markdown } from "bun";',
    );
    expect(BunModuleBindings.aliasesFor(set, "env")).toEqual(["e"]);
    expect(BunModuleBindings.aliasesFor(set, "markdown")).toEqual([]);
    expect(set.members.get("t")).toBe("env");
    expect(set.members.get("markdown")).toBe("markdown");
    expect([...set.types].sort()).toEqual([
      ["markdown", "markdown"],
      ["t", "env"],
    ]);
  });

  test("the shape scanner does not count int32 as Bun surface, and still counts real reads", () => {
    expect(BunModuleBindings.SHIM_TYPES.has("int32")).toBe(true);
    const source = [
      'import type { int32 } from "bun";',
      'import { file, type NotABunType } from "bun";',
      "const n: int32 = 1;",
      "let b: Bun.int32 = 2;",
      'file("x");',
      "",
    ].join("\n");
    const { hits, elementAccess } = scanBunShapeSource("a.ts", source);
    expect(Object.fromEntries(hits)).toEqual({ file: 1, NotABunType: 1 });
    expect(elementAccess).toEqual([]);
    // `int32(...)` is not a call on the module: nothing binds it as a value.
    expect(
      scanBunShapeSource("b.ts", 'import type { int32 } from "bun";\nint32(1);')
        .hits.size,
    ).toBe(0);
  });

  test("this repo's int32 helper imports the type, not a runtime export", async () => {
    const set = BunModuleBindings.collect(
      await Bun.file(path.join(ROOT, "lib/int32.ts")).text(),
      "lib/int32.ts",
    );
    expect([...set.types]).toEqual([["int32", "int32"]]);
    expect(BunModuleBindings.aliasesFor(set, "int32")).toEqual([]);
    expect(Object.keys(bunNs)).not.toContain("int32");
  });
});

describe("lib/webp_metadata.ts: int32 offsets, sizes and counts", () => {
  let lossy: Uint8Array;

  beforeAll(async () => {
    lossy = await encodeWebp(synthPng(7, 5, false), { quality: 80 });
  });

  function code(run: () => unknown): string {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(WebpMetadataError);
      return (error as WebpMetadataError).code;
    }
    throw new Error("expected a WebpMetadataError");
  }

  test("every numeric field of a parsed file is an int32", () => {
    const meta = parseWebpMetadata(lossy);
    for (const value of [
      meta.width,
      meta.height,
      meta.frameCount,
      meta.byteLength,
      meta.riffSize,
      ...meta.chunks.flatMap((c) => [c.offset, c.size]),
    ]) {
      expect(Int32.is(value)).toBe(true);
    }
    expect([meta.width, meta.height, meta.byteLength]).toEqual([
      7,
      5,
      lossy.byteLength,
    ]);
    expect(meta.riffSize).toBe(lossy.byteLength - 8);
    expect(meta.chunks[0]?.offset).toBe(12);
  });

  test("a declared uint32 chunk size never wraps past the bounds check", () => {
    for (const declared of [
      0x7fff_ffff, 0x8000_0000, 0xffff_fffe, 0xffff_ffff, 0xffff_fff0,
    ]) {
      const bytes = new Uint8Array(lossy);
      new DataView(bytes.buffer).setUint32(16, declared, true);
      expect({ declared, code: code(() => parseWebpMetadata(bytes)) }).toEqual({
        declared,
        code: "ERR_WEBP_CHUNK_TRUNCATED",
      });
    }
  });

  test("a declared size one past the room rejects", () => {
    const vp8 = lossy.subarray(20, 20 + (lossy.byteLength - 20));
    const exact = riffWebp([riffChunk("VP8 ", vp8.subarray(0, 24))]);
    const over = new Uint8Array(exact);
    new DataView(over.buffer).setUint32(16, 25, true);
    expect(code(() => parseWebpMetadata(over))).toBe(
      "ERR_WEBP_CHUNK_TRUNCATED",
    );
  });

  test("input above the int32 ceiling is rejected even when maxBytes allows it", () => {
    expect(WEBP_MAX_INT32_BYTES).toBe(MAX - 32);
    const sized = (byteLength: number): Uint8Array => {
      const fake = new Uint8Array(16);
      Object.defineProperty(fake, "byteLength", { value: byteLength });
      return fake;
    };
    expect(
      code(() => parseWebpMetadata(sized(MAX), { maxBytes: 2 ** 40 })),
    ).toBe("ERR_WEBP_TOO_LARGE");
    expect(
      code(() =>
        parseWebpMetadata(sized(WEBP_MAX_INT32_BYTES + 1), {
          maxBytes: Infinity,
        }),
      ),
    ).toBe("ERR_WEBP_TOO_LARGE");
    // At the ceiling the size gate passes and the (junk) bytes fail on content instead.
    expect(
      code(() =>
        parseWebpMetadata(sized(WEBP_MAX_INT32_BYTES), { maxBytes: Infinity }),
      ),
    ).not.toBe("ERR_WEBP_TOO_LARGE");
  });

  test("canvas pixel counts stay exact doubles, not int32 products", () => {
    // 2^24 x 2^24 would wrap to 0 as an int32 product; it must hit the pixel-count rejection.
    const canvas = riffWebp([
      riffChunk("VP8X", vp8xPayload({}, 1 << 24, 1 << 24)),
      riffChunk("VP8 ", new Uint8Array(24)),
    ]);
    expect(code(() => parseWebpMetadata(canvas))).toBe("ERR_WEBP_VP8X_INVALID");
  });
});

describe("lib/bun_reference_anchors.ts: heading outline with int32 levels", () => {
  const source = [
    "# One",
    "## Two",
    "### Three",
    "#### Four",
    "##### Five",
    "###### Six",
    "## Two",
    "",
  ].join("\n");

  test("levels 1..6, ids and indices through Bun.markdown and the bun module", () => {
    for (const renderer of [Bun.markdown, markdown, bunNs.markdown]) {
      const outline = BunReferenceAnchors.headingOutline(source, renderer);
      expect(outline.map((h) => h.level)).toEqual([1, 2, 3, 4, 5, 6, 2]);
      expect(outline.map((h) => h.id)).toEqual([
        "one",
        "two",
        "three",
        "four",
        "five",
        "six",
        "two-1",
      ]);
      expect(outline.map((h) => h.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
      for (const h of outline) {
        expect(Int32.is(h.level)).toBe(true);
        expect(Int32.is(h.index)).toBe(true);
      }
    }
  });

  test("agrees with headingAnchors and reads no headings from plain text", () => {
    expect(BunReferenceAnchors.headingOutline(source).map((h) => h.id)).toEqual(
      BunReferenceAnchors.headingAnchors(source),
    );
    expect(BunReferenceAnchors.headingOutline("plain text\n")).toEqual([]);
  });

  test("a level outside 1..6 or not an int32 is a broken renderer contract", () => {
    const fake = (level: number) => ({
      render: (
        _md: string,
        callbacks: {
          heading?: (c: string, m: { level: number; id?: string }) => string;
        },
      ) => callbacks.heading?.("x", { level, id: "x" }) ?? "",
    });
    for (const bad of [0, 7, -1, 1.5, 2 ** 31, Number.NaN]) {
      expect(() =>
        BunReferenceAnchors.headingOutline("# x", fake(bad) as never),
      ).toThrow(RangeError);
    }
  });
});

describe("lib/terminal_format.ts: int32 columns", () => {
  test("displayWidth is an int32 count of columns", () => {
    const width: int32 = displayWidth("\x1b[1mTRACKTHIS\x1b[0m");
    expect(width).toBe(9);
    expect(Int32.is(displayWidth("日本"))).toBe(true);
    expect(displayWidth("日本")).toBe(4);
  });

  test("padDisplay pads by columns and never truncates", () => {
    expect(padDisplay("ab", 5)).toBe("ab   ");
    expect(padDisplay("ab", 5, "right")).toBe("   ab");
    expect(padDisplay("ab", 5, "center")).toBe(" ab  ");
    expect(padDisplay("日本", 6)).toBe("日本  ");
    expect(padDisplay("abcdef", 3)).toBe("abcdef");
  });

  test("fractional, negative and NaN widths behave as before the int32 narrowing", () => {
    expect(padDisplay("ab", 5.9)).toBe("ab   ");
    expect(padDisplay("ab", 4.2, "right")).toBe("  ab");
    expect(padDisplay("ab", -3)).toBe("ab");
    expect(padDisplay("ab", Number.NaN)).toBe("ab");
    expect(padDisplay("ab", 0)).toBe("ab");
  });
});
