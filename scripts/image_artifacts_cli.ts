#!/usr/bin/env bun
/**
 * @file scripts/image_artifacts_cli.ts
 * @description Render Bun.Image raster artifacts for exports/alerts, or normalize an image upload.
 *
 *   bun run image:artifacts sparkline --input series.json --out spark.png [--format png|webp]
 *   bun run image:artifacts heatmap --input matrix.json --out heat.png [--format png|webp]
 *   bun run image:artifacts depth-bars --input bars.json --out bars.webp [--format png|webp]
 *   bun run image:artifacts normalize --input upload.jpg --out upload.webp [--max-edge 1280]
 *
 * See --help for every flag and the JSON input shapes. Writes the image and prints one
 * JSON summary line (width, height, format, bytes, placeholder). Exit 0 success, 1
 * runtime/input error, 2 usage error.
 */

import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  normalizeUploadImage,
  renderDepthBars,
  renderHeatmap,
  renderSparkline,
  type DepthBarItem,
  type ImageArtifact,
  type NormalizedImage,
} from "../lib/image_artifacts.ts";

const USAGE = [
  "image:artifacts - Bun.Image raster artifact CLI",
  "",
  "Usage:",
  "  bun run image:artifacts sparkline --input series.json --out spark.png",
  "      [--format png|webp] [--width 240] [--height 64] [--padding 4] [--quality 80]",
  "  bun run image:artifacts heatmap --input matrix.json --out heat.png",
  "      [--format png|webp] [--cell-size 16] [--gap 2] [--quality 80]",
  "  bun run image:artifacts depth-bars --input bars.json --out bars.webp",
  "      [--format png|webp] [--width 200] [--bar-height 8] [--gap 4] [--quality 80]",
  "  bun run image:artifacts normalize --input upload.jpg --out upload.webp",
  "      [--max-edge 1280] [--quality 80] [--format webp|png|jpeg] [--max-pixels N]",
  "",
  "Input JSON:",
  '  sparkline   number[] or {"series": number[]}            (at least 2 finite points)',
  '  heatmap     (number|null)[][] or {"rows": ...}            (rectangular; null = missing cell)',
  '  depth-bars  {label?: string, valueMs: number}[] or {"items": ...}',
  "  normalize   an image file (JPEG, PNG, WebP, GIF, BMP, TIFF, HEIC, AVIF)",
  "",
  "Output: writes the image to --out, then prints one JSON summary line:",
  "  {command, output, format, contentType, width, height, bytes, placeholder}",
  "",
  "Charts are label-free rasters; labels/series stay in the caller's data.",
].join("\n");

type Command = "sparkline" | "heatmap" | "depth-bars" | "normalize";
const COMMANDS: readonly Command[] = [
  "sparkline",
  "heatmap",
  "depth-bars",
  "normalize",
];

const ALLOWED_FLAGS: Readonly<Record<Command, ReadonlySet<string>>> = {
  sparkline: new Set([
    "--input",
    "--out",
    "--format",
    "--quality",
    "--width",
    "--height",
    "--padding",
  ]),
  heatmap: new Set([
    "--input",
    "--out",
    "--format",
    "--quality",
    "--cell-size",
    "--gap",
  ]),
  "depth-bars": new Set([
    "--input",
    "--out",
    "--format",
    "--quality",
    "--width",
    "--bar-height",
    "--gap",
  ]),
  normalize: new Set([
    "--input",
    "--out",
    "--format",
    "--quality",
    "--max-edge",
    "--max-pixels",
  ]),
};

interface ParsedArgs {
  readonly command: Command;
  readonly flags: ReadonlyMap<string, string>;
}

function fail(message: string): never {
  throw new Error(message);
}

function parseCommandLine(argv: readonly string[]): ParsedArgs | null {
  if (argv.length === 0) return null;
  if (argv.includes("--help") || argv.includes("-h")) return null;
  const command = argv[0];
  if (
    command === undefined ||
    !(COMMANDS as readonly string[]).includes(command)
  ) {
    fail(
      "unknown command: " +
        String(command) +
        " (expected sparkline, heatmap, depth-bars or normalize)",
    );
  }
  const resolved = command as Command;
  const flags = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) break;
    if (!arg.startsWith("--")) fail("unexpected argument: " + arg);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      fail(arg + " needs a value");
    }
    flags.set(arg, value);
    index += 1;
  }
  const allowed = ALLOWED_FLAGS[resolved];
  for (const flag of flags.keys()) {
    if (!allowed.has(flag)) fail("unknown flag for " + resolved + ": " + flag);
  }
  return { command: resolved, flags };
}

function requireFlag(flags: ReadonlyMap<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined || value === "") fail(name + " is required");
  return value;
}

function integerFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
  minimum: number,
  maximum: number,
): number | undefined {
  const raw = flags.get(name);
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw)) fail(name + " must be an integer, got: " + raw);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail(name + " must be in " + minimum + ".." + maximum + ", got " + raw);
  }
  return value;
}

function formatFlag<T extends string>(
  flags: ReadonlyMap<string, string>,
  allowed: readonly T[],
  fallback: T,
): T {
  const raw = flags.get("--format");
  if (raw === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(raw)) {
    fail("--format must be one of " + allowed.join("|") + ", got: " + raw);
  }
  return raw as T;
}

function objectOrNull(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readJsonFile(path: string): unknown {
  const text = readFileSync(resolve(path), "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    fail(
      "input is not valid JSON: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
}

async function writeArtifact(
  outPath: string,
  bytes: Uint8Array,
): Promise<string> {
  const target = resolve(outPath);
  mkdirSync(dirname(target), { recursive: true });
  const written = await Bun.write(target, bytes);
  if (written !== bytes.byteLength) {
    fail(
      "wrote " +
        written +
        " bytes to " +
        target +
        ", expected " +
        bytes.byteLength,
    );
  }
  return target;
}

function summaryFor(
  command: Command,
  output: string,
  artifact: ImageArtifact,
): Record<string, unknown> {
  return {
    command,
    output,
    format: artifact.format,
    contentType: artifact.contentType,
    width: artifact.width,
    height: artifact.height,
    bytes: artifact.bytes.byteLength,
    placeholder: artifact.placeholder,
  };
}

async function run(parsed: ParsedArgs): Promise<Record<string, unknown>> {
  const { command, flags } = parsed;
  const input = requireFlag(flags, "--input");
  const out = requireFlag(flags, "--out");
  const quality = integerFlag(flags, "--quality", 1, 100);

  if (command === "normalize") {
    const format = formatFlag(flags, ["webp", "png", "jpeg"] as const, "webp");
    const maxEdge = integerFlag(flags, "--max-edge", 1, 16_384);
    const maxPixels = integerFlag(flags, "--max-pixels", 1, 268_402_689);
    const bytes = new Uint8Array(await Bun.file(resolve(input)).arrayBuffer());
    const result: NormalizedImage = await normalizeUploadImage(bytes, {
      format,
      ...(quality === undefined ? {} : { quality }),
      ...(maxEdge === undefined ? {} : { maxEdge }),
      ...(maxPixels === undefined ? {} : { maxPixels }),
    });
    const output = await writeArtifact(out, result.bytes);
    return {
      command,
      output,
      format: result.format,
      contentType: result.contentType,
      width: result.width,
      height: result.height,
      sourceWidth: result.sourceWidth,
      sourceHeight: result.sourceHeight,
      bytes: result.bytes.byteLength,
      placeholder: result.placeholder,
    };
  }

  const format = formatFlag(flags, ["png", "webp"] as const, "png");
  const raw = readJsonFile(input);
  if (command === "sparkline") {
    const candidate = Array.isArray(raw) ? raw : objectOrNull(raw)?.["series"];
    if (!Array.isArray(candidate)) {
      fail('sparkline input must be number[] or {"series": number[]}');
    }
    const width = integerFlag(flags, "--width", 8, 1_200);
    const height = integerFlag(flags, "--height", 8, 630);
    const padding = integerFlag(flags, "--padding", 0, 315);
    const artifact = await renderSparkline(candidate as number[], {
      format,
      ...(quality === undefined ? {} : { quality }),
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      ...(padding === undefined ? {} : { padding }),
    });
    return summaryFor(
      command,
      await writeArtifact(out, artifact.bytes),
      artifact,
    );
  }

  if (command === "heatmap") {
    const candidate = Array.isArray(raw) ? raw : objectOrNull(raw)?.["rows"];
    if (!Array.isArray(candidate)) {
      fail('heatmap input must be (number|null)[][] or {"rows": ...}');
    }
    const cellSize = integerFlag(flags, "--cell-size", 1, 512);
    const gap = integerFlag(flags, "--gap", 0, 64);
    const artifact = await renderHeatmap(candidate as (number | null)[][], {
      format,
      ...(quality === undefined ? {} : { quality }),
      ...(cellSize === undefined ? {} : { cellSize }),
      ...(gap === undefined ? {} : { gap }),
    });
    return summaryFor(
      command,
      await writeArtifact(out, artifact.bytes),
      artifact,
    );
  }

  const candidate = Array.isArray(raw) ? raw : objectOrNull(raw)?.["items"];
  if (!Array.isArray(candidate)) {
    fail(
      'depth-bars input must be {label?: string, valueMs: number}[] or {"items": ...}',
    );
  }
  const width = integerFlag(flags, "--width", 8, 4_096);
  const barHeight = integerFlag(flags, "--bar-height", 1, 128);
  const gap = integerFlag(flags, "--gap", 0, 64);
  const artifact = await renderDepthBars(candidate as DepthBarItem[], {
    format,
    ...(quality === undefined ? {} : { quality }),
    ...(width === undefined ? {} : { width }),
    ...(barHeight === undefined ? {} : { barHeight }),
    ...(gap === undefined ? {} : { gap }),
  });
  return summaryFor(
    command,
    await writeArtifact(out, artifact.bytes),
    artifact,
  );
}

async function main(): Promise<number> {
  try {
    const parsed = parseCommandLine(process.argv.slice(2));
    if (parsed === null) {
      console.log(USAGE);
      return process.argv.length <= 2 ? 2 : 0;
    }
    const summary = await run(parsed);
    console.log(JSON.stringify(summary));
    return 0;
  } catch (error) {
    console.error(
      "image:artifacts: " +
        (error instanceof Error ? error.message : String(error)),
    );
    return 1;
  }
}

process.exit(await main());
