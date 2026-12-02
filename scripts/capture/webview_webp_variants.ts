#!/usr/bin/env bun
/**
 * @file scripts/capture/webview_webp_variants.ts
 * @description Capture and verify strict WebP screenshots of design variants with `Bun.WebView`.
 *
 * Usage:
 *   bun scripts/capture/webview_webp_variants.ts --fixture scripts/capture/fixtures/design_variants.html \
 *     --theme dark,light,high-contrast --density comfortable,compact --size sm,md,lg --format webp
 *   bun scripts/capture/webview_webp_variants.ts --url https://design-preview.example.com/ --theme dark,light
 *   bun scripts/capture/webview_webp_variants.ts --verify scratch/design-variants
 *
 * Every capture requests native WebP from the Chrome backend, parses the bytes with
 * `lib/webp_metadata.ts`, and requires the exact viewport size. Output: `<slug>.webp`, `<slug>.json`
 * and a sorted `manifest.json`. `--verify` re-parses every manifest entry and fails on any drift.
 * A local `--fixture` is served from 127.0.0.1 only; remote pages must be https.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { parseWebpMetadata } from "../../lib/webp_metadata.ts";
import {
  captureWebpScreenshot,
  validateVariant,
  webpCaptureRecordJson,
  WebviewShotError,
  type CaptureVariant,
  type WebpCaptureDeps,
  type WebpCaptureRecord,
} from "../../lib/webview_screenshot.ts";

export const VARIANTS_MANIFEST_SCHEMA = "webview-webp-variants/v1";
const DEFAULT_OUT = "scratch/design-variants";
const MAX_VARIANTS = 64;

export interface VariantsCliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

export interface VariantsManifestEntry {
  readonly slug: string;
  readonly file: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly variant: WebpCaptureRecord["variant"];
}

export interface VariantsManifest {
  readonly schema: typeof VARIANTS_MANIFEST_SCHEMA;
  readonly url: string;
  readonly entries: readonly VariantsManifestEntry[];
}

const HELP = `Capture/verify strict WebP design-variant screenshots (Bun.WebView, Chrome backend)

  --url <https url>     Page to capture (http only for loopback)
  --fixture <file.html> Serve a local HTML file from 127.0.0.1 and capture it
  --theme <a,b>         data-theme values      --density <a,b>  data-density values
  --size <a,b>          data-size values       --format webp    (only webp is accepted)
  --width <px>          default 1280           --height <px>    default 800
  --quality <0-100>     integer, default 80    --dpr <n>        expected devicePixelRatio, default 1
  --timeout-ms <ms>     per capture, default 30000
  --out <dir>           default ${DEFAULT_OUT}
  --verify <dir>        Re-verify an existing manifest.json + .webp files (no browser)
`;

function splitList(value: string | undefined): (string | undefined)[] {
  if (value === undefined) return [undefined];
  const items = value.split(",").map((item) => item.trim());
  if (items.some((item) => item.length === 0))
    throw new WebviewShotError(
      "ERR_WEBVIEW_SHOT_INVALID_OPTIONS",
      `empty item in list ${JSON.stringify(value)}`,
    );
  return [...new Set(items)];
}

/** Cartesian product of the variant axes, validated, in a stable order. */
export function expandVariants(axes: {
  theme?: string;
  density?: string;
  size?: string;
}): CaptureVariant[] {
  const out: CaptureVariant[] = [];
  for (const theme of splitList(axes.theme)) {
    for (const density of splitList(axes.density)) {
      for (const size of splitList(axes.size)) {
        const variant: { theme?: string; density?: string; size?: string } = {};
        if (theme !== undefined) variant.theme = theme;
        if (density !== undefined) variant.density = density;
        if (size !== undefined) variant.size = size;
        validateVariant(variant);
        out.push(variant);
      }
    }
  }
  if (out.length > MAX_VARIANTS)
    throw new WebviewShotError(
      "ERR_WEBVIEW_SHOT_INVALID_OPTIONS",
      `${out.length} variants exceeds the cap of ${MAX_VARIANTS}`,
    );
  return out;
}

export function variantSlug(variant: CaptureVariant): string {
  const parts = [
    variant.theme ?? "default",
    variant.density ?? "default",
    variant.size ?? "default",
  ];
  return parts.join("_");
}

function parseIntFlag(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value))
    throw new WebviewShotError(
      "ERR_WEBVIEW_SHOT_INVALID_OPTIONS",
      `--${name} must be a non-negative integer`,
    );
  return Number(value);
}

/** Re-verify a capture directory: every entry must re-parse with the recorded sha256 and size. */
export async function verifyVariantsDir(
  dir: string,
): Promise<VariantsManifest> {
  const manifest = JSON.parse(
    await readFile(join(dir, "manifest.json"), "utf8"),
  ) as VariantsManifest;
  if (
    manifest.schema !== VARIANTS_MANIFEST_SCHEMA ||
    !Array.isArray(manifest.entries) ||
    manifest.entries.length === 0
  ) {
    throw new WebviewShotError(
      "ERR_WEBVIEW_SHOT_INVALID_OPTIONS",
      `${dir}/manifest.json is not a non-empty ${VARIANTS_MANIFEST_SCHEMA} manifest`,
    );
  }
  for (const entry of manifest.entries) {
    if (basename(entry.file) !== entry.file || !entry.file.endsWith(".webp")) {
      throw new WebviewShotError(
        "ERR_WEBVIEW_SHOT_INVALID_OPTIONS",
        `manifest entry file ${JSON.stringify(entry.file)} must be a bare .webp name`,
      );
    }
    const bytes = new Uint8Array(await readFile(join(dir, entry.file)));
    let meta;
    try {
      meta = parseWebpMetadata(bytes);
    } catch (error) {
      throw new WebviewShotError(
        "ERR_WEBVIEW_SHOT_NOT_WEBP",
        `${entry.file}: ${(error as Error).message}`,
        { cause: error },
      );
    }
    if (
      meta.sha256 !== entry.sha256 ||
      meta.byteLength !== entry.byteLength ||
      meta.width !== entry.width ||
      meta.height !== entry.height
    ) {
      throw new WebviewShotError(
        "ERR_WEBVIEW_SHOT_DIMENSION_MISMATCH",
        `${entry.file}: on-disk ${meta.width}x${meta.height}/${meta.byteLength}B/${meta.sha256.slice(0, 12)} != manifest ${entry.width}x${entry.height}/${entry.byteLength}B/${entry.sha256.slice(0, 12)}`,
      );
    }
  }
  return manifest;
}

export interface VariantsCliDeps extends WebpCaptureDeps {
  readonly io?: VariantsCliIo;
}

/** CLI entry point; returns the exit code (0 ok, 1 capture/verify failure, 2 usage). */
export async function runWebpVariantsCli(
  argv: readonly string[],
  deps: VariantsCliDeps = {},
): Promise<number> {
  const io = deps.io ?? {
    stdout: (line: string) => console.log(line),
    stderr: (line: string) => console.error(line),
  };
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        url: { type: "string" },
        fixture: { type: "string" },
        theme: { type: "string" },
        density: { type: "string" },
        size: { type: "string" },
        format: { type: "string" },
        width: { type: "string" },
        height: { type: "string" },
        quality: { type: "string" },
        dpr: { type: "string" },
        "timeout-ms": { type: "string" },
        out: { type: "string" },
        verify: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (error) {
    io.stderr(`usage: ${(error as Error).message}\n${HELP}`);
    return 2;
  }
  if (values.help === true) {
    io.stdout(HELP);
    return 0;
  }
  try {
    if (values.verify !== undefined) {
      const manifest = await verifyVariantsDir(resolve(values.verify));
      io.stdout(
        `verified ${manifest.entries.length} WebP capture(s) in ${values.verify}`,
      );
      return 0;
    }
    if ((values.format ?? "webp") !== "webp") {
      io.stderr(
        `usage: --format ${values.format} rejected; this tool captures strict WebP only`,
      );
      return 2;
    }
    if ((values.url === undefined) === (values.fixture === undefined)) {
      io.stderr(`usage: pass exactly one of --url or --fixture\n${HELP}`);
      return 2;
    }
    const width = parseIntFlag(values.width, 1280, "width");
    const height = parseIntFlag(values.height, 800, "height");
    const quality = parseIntFlag(values.quality, 80, "quality");
    const timeoutMs = parseIntFlag(values["timeout-ms"], 30_000, "timeout-ms");
    const dpr = values.dpr === undefined ? 1 : Number(values.dpr);
    const axes: { theme?: string; density?: string; size?: string } = {};
    if (values.theme !== undefined) axes.theme = values.theme;
    if (values.density !== undefined) axes.density = values.density;
    if (values.size !== undefined) axes.size = values.size;
    const variants = expandVariants(axes);
    const outDir = resolve(values.out ?? DEFAULT_OUT);

    let server: ReturnType<typeof Bun.serve> | null = null;
    let url = values.url ?? "";
    if (values.fixture !== undefined) {
      const html = await readFile(resolve(values.fixture), "utf8");
      server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) =>
          new URL(request.url).pathname === "/"
            ? new Response(html, {
                headers: {
                  "content-type": "text/html; charset=utf-8",
                  "cache-control": "no-store",
                },
              })
            : new Response("not found", { status: 404 }),
      });
      url = `http://127.0.0.1:${server.port}/`;
    }
    try {
      await mkdir(outDir, { recursive: true });
      const entries: VariantsManifestEntry[] = [];
      let recordUrl = "";
      for (const variant of variants) {
        const slug = variantSlug(variant);
        const { bytes, record } = await captureWebpScreenshot(
          {
            url,
            width,
            height,
            quality,
            variant,
            devicePixelRatio: dpr,
            timeoutMs,
          },
          deps,
        );
        recordUrl =
          values.fixture === undefined
            ? record.url
            : `fixture:${basename(values.fixture)}`;
        const stored: WebpCaptureRecord = { ...record, url: recordUrl };
        await writeFile(join(outDir, `${slug}.webp`), bytes);
        await writeFile(
          join(outDir, `${slug}.json`),
          webpCaptureRecordJson(stored),
        );
        entries.push({
          slug,
          file: `${slug}.webp`,
          sha256: record.sha256,
          byteLength: record.byteLength,
          width: record.webp.width,
          height: record.webp.height,
          variant: record.variant,
        });
        io.stdout(
          `ok ${slug}.webp ${record.webp.width}x${record.webp.height} ${record.byteLength}B sha256:${record.sha256.slice(0, 12)}`,
        );
      }
      entries.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
      const manifest: VariantsManifest = {
        schema: VARIANTS_MANIFEST_SCHEMA,
        url: recordUrl,
        entries,
      };
      await writeFile(
        join(outDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );
      await verifyVariantsDir(outDir);
      io.stdout(
        `captured + verified ${entries.length} variant(s) -> ${outDir}`,
      );
      return 0;
    } finally {
      await server?.stop(true);
    }
  } catch (error) {
    if (error instanceof WebviewShotError) {
      io.stderr(error.message);
      return error.code === "ERR_WEBVIEW_SHOT_INVALID_OPTIONS" ? 2 : 1;
    }
    throw error;
  }
}

if (import.meta.main) {
  process.exitCode = await runWebpVariantsCli(Bun.argv.slice(2));
}
