import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WebpCaptureViewFactory } from "../../lib/webview_screenshot.ts";
import {
  expandVariants,
  runWebpVariantsCli,
  variantSlug,
  verifyVariantsDir,
  VARIANTS_MANIFEST_SCHEMA,
} from "./webview_webp_variants.ts";

/**
 * CLI coverage with a fake `WebpCaptureView`: no browser. The fake echoes back whatever `data-*`
 * attributes the probe expression sets, so variant read-back is exercised end to end.
 */

const CHROME_64X48 = readFileSync(
  join(import.meta.dir, "../../tests/fixtures/webp/chrome_webview_64x48.webp"),
);
const FIXTURE = join(import.meta.dir, "fixtures/design_variants.html");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "webp-variants-"));
  dirs.push(dir);
  return dir;
}

function echoFactory(
  urls: string[] = [],
  screenshot: () => unknown = () => Buffer.from(CHROME_64X48),
): WebpCaptureViewFactory {
  return () => ({
    navigate: async (url) => {
      urls.push(url);
    },
    resize: async () => undefined,
    evaluate: async (expression) => {
      const read = (key: string) =>
        new RegExp(`setAttribute\\("data-${key}", "([^"]+)"\\)`).exec(
          expression,
        )?.[1] ?? null;
      return JSON.stringify({
        width: 64,
        height: 48,
        devicePixelRatio: 1,
        theme: read("theme"),
        density: read("density"),
        size: read("size"),
      });
    },
    screenshot: async () => screenshot(),
    close: () => undefined,
  });
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => err.push(l),
    },
  };
}

describe("expandVariants", () => {
  test("cartesian product in stable order, deduped", () => {
    const variants = expandVariants({
      theme: "dark,light,dark",
      density: "comfortable,compact",
    });
    expect(variants.map(variantSlug)).toEqual([
      "dark_comfortable_default",
      "dark_compact_default",
      "light_comfortable_default",
      "light_compact_default",
    ]);
    expect(expandVariants({})).toEqual([{}]);
  });

  test("rejects empty items, bad values, and more than 64 combinations", () => {
    expect(() => expandVariants({ theme: "dark,,light" })).toThrow(
      /ERR_WEBVIEW_SHOT_INVALID_OPTIONS/,
    );
    expect(() => expandVariants({ theme: "Dark" })).toThrow(
      /ERR_WEBVIEW_SHOT_INVALID_OPTIONS/,
    );
    const many = Array.from({ length: 9 }, (_, i) => `t${i}`).join(",");
    expect(() => expandVariants({ theme: many, density: many })).toThrow(
      /exceeds the cap/,
    );
  });
});

describe("runWebpVariantsCli", () => {
  test("fixture capture writes webp + json + sorted manifest, then verifies", async () => {
    const out = tempDir();
    const urls: string[] = [];
    const t = io();
    const code = await runWebpVariantsCli(
      [
        "--fixture",
        FIXTURE,
        "--theme",
        "light,dark",
        "--size",
        "lg,sm",
        "--width",
        "64",
        "--height",
        "48",
        "--out",
        out,
        "--format",
        "webp",
      ],
      {
        factory: echoFactory(urls),
        now: () => new Date("2026-12-02T18:00:00.000Z"),
        io: t.io,
      },
    );
    expect(t.err).toEqual([]);
    expect(code).toBe(0);
    expect(urls.every((u) => /^http:\/\/127\.0\.0\.1:\d+\/$/.test(u))).toBe(
      true,
    );
    expect(readdirSync(out).sort()).toEqual([
      "dark_default_lg.json",
      "dark_default_lg.webp",
      "dark_default_sm.json",
      "dark_default_sm.webp",
      "light_default_lg.json",
      "light_default_lg.webp",
      "light_default_sm.json",
      "light_default_sm.webp",
      "manifest.json",
    ]);
    const manifest = JSON.parse(
      readFileSync(join(out, "manifest.json"), "utf8"),
    );
    expect(manifest.schema).toBe(VARIANTS_MANIFEST_SCHEMA);
    expect(manifest.url).toBe("fixture:design_variants.html");
    expect(manifest.entries.map((e: { slug: string }) => e.slug)).toEqual([
      "dark_default_lg",
      "dark_default_sm",
      "light_default_lg",
      "light_default_sm",
    ]);
    const record = JSON.parse(
      readFileSync(join(out, "light_default_sm.json"), "utf8"),
    );
    expect(record).toMatchObject({
      url: "fixture:design_variants.html",
      variant: { theme: "light", density: null, size: "sm" },
      capturedAt: "2026-12-02T18:00:00.000Z",
    });
    expect(t.out.at(-1)).toContain("captured + verified 4 variant(s)");
    expect((await verifyVariantsDir(out)).entries).toHaveLength(4);
  });

  test("--verify detects a tampered or swapped file", async () => {
    const out = tempDir();
    expect(
      await runWebpVariantsCli(
        [
          "--fixture",
          FIXTURE,
          "--theme",
          "dark",
          "--width",
          "64",
          "--height",
          "48",
          "--out",
          out,
        ],
        { factory: echoFactory(), io: io().io },
      ),
    ).toBe(0);
    const t = io();
    expect(await runWebpVariantsCli(["--verify", out], { io: t.io })).toBe(0);
    const file = join(out, "dark_default_default.webp");
    const bytes = readFileSync(file);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    writeFileSync(file, bytes);
    const bad = io();
    expect(await runWebpVariantsCli(["--verify", out], { io: bad.io })).toBe(1);
    expect(bad.err.join("\n")).toContain("ERR_WEBVIEW_SHOT_DIMENSION_MISMATCH");
    writeFileSync(file, bytes.subarray(0, 50));
    const truncated = io();
    expect(
      await runWebpVariantsCli(["--verify", out], { io: truncated.io }),
    ).toBe(1);
    expect(truncated.err.join("\n")).toContain("ERR_WEBP_RIFF_SIZE_MISMATCH");
  });

  test("--verify refuses path traversal in manifest entries", async () => {
    const out = tempDir();
    writeFileSync(
      join(out, "manifest.json"),
      JSON.stringify({
        schema: VARIANTS_MANIFEST_SCHEMA,
        url: "x",
        entries: [
          {
            slug: "a",
            file: "../a.webp",
            sha256: "",
            byteLength: 0,
            width: 1,
            height: 1,
            variant: {},
          },
        ],
      }),
    );
    const t = io();
    expect(await runWebpVariantsCli(["--verify", out], { io: t.io })).toBe(2);
    expect(t.err.join("\n")).toContain("bare .webp name");
  });

  test("a non-WebP capture fails the run with exit 1 and writes nothing for it", async () => {
    const out = tempDir();
    const t = io();
    const png = Buffer.from(
      Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0),
    );
    expect(
      await runWebpVariantsCli(
        ["--fixture", FIXTURE, "--width", "64", "--height", "48", "--out", out],
        { factory: echoFactory([], () => png), io: t.io },
      ),
    ).toBe(1);
    expect(t.err.join("\n")).toContain("ERR_WEBVIEW_SHOT_NOT_WEBP");
    expect(readdirSync(out)).toEqual([]);
  });

  test("usage errors exit 2", async () => {
    for (const argv of [
      ["--fixture", FIXTURE, "--format", "png"],
      ["--fixture", FIXTURE, "--format", "jpeg"],
      [],
      ["--fixture", FIXTURE, "--url", "https://example.com/"],
      ["--url", "http://example.com/"],
      ["--fixture", FIXTURE, "--quality", "7.5"],
      ["--fixture", FIXTURE, "--quality", "101"],
      ["--fixture", FIXTURE, "--theme", "BAD"],
      ["--bogus"],
    ]) {
      const t = io();
      expect(
        await runWebpVariantsCli(argv, { factory: echoFactory(), io: t.io }),
      ).toBe(2);
      expect(t.err.length).toBeGreaterThan(0);
    }
  });

  test("--help exits 0", async () => {
    const t = io();
    expect(await runWebpVariantsCli(["--help"], { io: t.io })).toBe(0);
    expect(t.out.join("\n")).toContain("--format webp");
  });
});
