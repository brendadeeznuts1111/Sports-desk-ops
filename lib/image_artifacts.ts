/**
 * @file lib/image_artifacts.ts
 * @description Generic Bun.Image raster artifacts (sparkline, exposure heatmap,
 * depth bars) for exports and alerts, plus a guarded upload normalizer and
 * artifactResponse.
 *
 * Drawing is delegated to the shared IncidentRaster (24-bit BMP + fixed-grid
 * font) so there is one rasterizer in the repo; Bun.Image turns the raster into
 * PNG/WebP and the ThumbHash placeholder. Charts are label-free: the caller
 * already holds the series/items and their labels. See
 * docs/design/bun-image-artifacts.md for the verified Bun 1.4.5 facts and CLI.
 */

import { IncidentRaster } from "./incident_raster.ts";
import { DEFAULT_MAX_PIXELS, MAX_IMAGE_EDGE } from "./image_limits.ts";

export type ImageColor = readonly [red: number, green: number, blue: number];
export type ImageArtifactFormat = "png" | "webp";
export type NormalizedImageFormat = "webp" | "png" | "jpeg";

export interface ImageArtifact {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly format: ImageArtifactFormat;
  readonly contentType: "image/png" | "image/webp";
  readonly width: number;
  readonly height: number;
  /** ThumbHash-rendered <=32px PNG data URL from Bun.Image.placeholder(). */
  readonly placeholder: string;
}

export interface EncodeArtifactOptions {
  /** Output encoding. Default "png". */
  readonly format?: ImageArtifactFormat | undefined;
  /** WebP quality 1..100 (ignored for PNG). Default 80. */
  readonly quality?: number | undefined;
}

export interface SparklineOptions extends EncodeArtifactOptions {
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly padding?: number | undefined;
  readonly background?: ImageColor | undefined;
  readonly line?: ImageColor | undefined;
  /** Area under the line. Default null (no fill). */
  readonly fill?: ImageColor | null | undefined;
  /** Explicit y-range. Values outside are clamped to the plot band. */
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
}

export interface HeatmapOptions extends EncodeArtifactOptions {
  readonly cellSize?: number | undefined;
  readonly gap?: number | undefined;
  readonly background?: ImageColor | undefined;
  readonly low?: ImageColor | undefined;
  readonly high?: ImageColor | undefined;
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
}

export interface DepthBarItem {
  readonly label?: string | undefined;
  readonly valueMs: number;
}

export interface DepthBarsOptions extends EncodeArtifactOptions {
  readonly width?: number | undefined;
  readonly barHeight?: number | undefined;
  readonly gap?: number | undefined;
  readonly background?: ImageColor | undefined;
  /** Cycled across bars. Defaults to the chart palette. */
  readonly colors?: readonly ImageColor[] | undefined;
  readonly maximumMs?: number | undefined;
}

export interface NormalizeImageOptions {
  /** Longest output edge. Default 1280. */
  readonly maxEdge?: number | undefined;
  /** Reject inputs above this pixel count before decoding. Default 16384^2. */
  readonly maxPixels?: number | undefined;
  /** Output encoding. Default "webp". */
  readonly format?: NormalizedImageFormat | undefined;
  /** WebP/JPEG quality 1..100. Default 80. */
  readonly quality?: number | undefined;
  /** Apply EXIF orientation before resizing. Default true. */
  readonly autoOrient?: boolean | undefined;
  /** Keep sources smaller than maxEdge at their own size. Default true. */
  readonly withoutEnlargement?: boolean | undefined;
}

export interface NormalizedImage {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly format: NormalizedImageFormat;
  readonly contentType: string;
  readonly width: number;
  readonly height: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly placeholder: string;
}

const MAX_CHART_WIDTH = 1200;
const MAX_CHART_HEIGHT = 630;

const DEFAULT_BACKGROUND: ImageColor = [15, 23, 42];
const DEFAULT_SPARKLINE_LINE: ImageColor = [56, 189, 248];
const DEFAULT_HEATMAP_LOW: ImageColor = [30, 58, 138];
const DEFAULT_HEATMAP_HIGH: ImageColor = [248, 113, 113];
const DEFAULT_BAR_COLORS: readonly ImageColor[] = [
  [56, 189, 248],
  [250, 204, 21],
  [248, 113, 113],
  [74, 222, 128],
  [167, 139, 250],
];

export const DEFAULT_SPARKLINE_WIDTH = 240;
export const DEFAULT_SPARKLINE_HEIGHT = 64;
export const DEFAULT_HEATMAP_CELL_SIZE = 16;
export const DEFAULT_HEATMAP_GAP = 2;
export const DEFAULT_DEPTH_BAR_WIDTH = 200;
export const DEFAULT_DEPTH_BAR_HEIGHT = 8;
export const DEFAULT_DEPTH_BAR_GAP = 4;
export const DEFAULT_NORMALIZE_MAX_EDGE = 1280;

const CONTENT_TYPE_BY_FORMAT: Readonly<Record<NormalizedImageFormat, string>> =
  {
    webp: "image/webp",
    png: "image/png",
    jpeg: "image/jpeg",
  };

function assertInteger(
  name: string,
  value: number,
  minimum: number,
  maximum: number,
): void {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(
      name +
        " must be an integer in " +
        minimum +
        ".." +
        maximum +
        ", got " +
        value,
    );
  }
}

function assertFinite(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new Error(name + " must be a finite number, got " + String(value));
  }
}

function assertColor(name: string, color: ImageColor): void {
  for (let index = 0; index < 3; index += 1) {
    const channel = color[index];
    if (
      channel === undefined ||
      !Number.isInteger(channel) ||
      channel < 0 ||
      channel > 255
    ) {
      throw new Error(
        name + " channel " + index + " must be an integer in 0..255",
      );
    }
  }
}

/** [r, g, b] to the 0xAARRGGBB integer IncidentRaster paints with. */
function packColor(color: ImageColor): number {
  return (0xff000000 | (color[0] << 16) | (color[1] << 8) | color[2]) >>> 0;
}

/** Iterative extrema: Math.min(...values) overflows the call stack on a full 1200x630 canvas. */
function seriesExtrema(values: readonly number[]): {
  readonly minimum: number;
  readonly maximum: number;
} {
  let minimum = Number.POSITIVE_INFINITY;
  let maximum = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value < minimum) minimum = value;
    if (value > maximum) maximum = value;
  }
  return { minimum, maximum };
}

function mixColor(
  low: ImageColor,
  high: ImageColor,
  ratio: number,
): ImageColor {
  const t = Math.min(1, Math.max(0, ratio));
  return [
    Math.round(low[0] + (high[0] - low[0]) * t),
    Math.round(low[1] + (high[1] - low[1]) * t),
    Math.round(low[2] + (high[2] - low[2]) * t),
  ];
}

function createRaster(
  width: number,
  height: number,
  background: ImageColor,
): IncidentRaster {
  assertInteger("width", width, 1, MAX_CHART_WIDTH);
  assertInteger("height", height, 1, MAX_CHART_HEIGHT);
  assertColor("background", background);
  return new IncidentRaster(width, height, packColor(background));
}

/**
 * Rasterize a sparkline onto the shared IncidentRaster. The caller may paint
 * labels on it with IncidentRaster.text() before calling image().
 */
export function rasterizeSparkline(
  series: readonly number[],
  options: SparklineOptions = {},
): IncidentRaster {
  if (!Array.isArray(series) || series.length < 2) {
    throw new Error("sparkline series needs at least 2 points");
  }
  for (let index = 0; index < series.length; index += 1) {
    const value = series[index];
    if (value === undefined || !Number.isFinite(value)) {
      throw new Error(
        "sparkline series[" +
          index +
          "] must be a finite number, got " +
          String(value),
      );
    }
  }
  const width = options.width ?? DEFAULT_SPARKLINE_WIDTH;
  const height = options.height ?? DEFAULT_SPARKLINE_HEIGHT;
  const padding = options.padding ?? 4;
  assertInteger("sparkline width", width, 8, MAX_CHART_WIDTH);
  assertInteger("sparkline height", height, 8, MAX_CHART_HEIGHT);
  assertInteger(
    "sparkline padding",
    padding,
    0,
    Math.floor((Math.min(width, height) - 2) / 2),
  );
  const background = options.background ?? DEFAULT_BACKGROUND;
  const line = options.line ?? DEFAULT_SPARKLINE_LINE;
  const fill = options.fill === undefined ? null : options.fill;
  assertColor("sparkline background", background);
  assertColor("sparkline line", line);
  if (fill !== null) assertColor("sparkline fill", fill);

  const extrema = seriesExtrema(series);
  const low = options.minimum ?? extrema.minimum;
  const high = options.maximum ?? extrema.maximum;
  assertFinite("sparkline minimum", low);
  assertFinite("sparkline maximum", high);
  if (high < low) throw new Error("sparkline maximum must be >= minimum");

  const raster = createRaster(width, height, background);
  const plotWidth = width - padding * 2;
  const plotHeight = height - padding * 2;
  const xs: number[] = [];
  const ys: number[] = [];
  const lastIndex = series.length - 1;
  for (let index = 0; index < series.length; index += 1) {
    const value = series[index] ?? low;
    const ratio = high === low ? 0.5 : (value - low) / (high - low);
    const clamped = Math.min(1, Math.max(0, ratio));
    xs.push(padding + Math.round((index * (plotWidth - 1)) / lastIndex));
    ys.push(padding + Math.round((1 - clamped) * (plotHeight - 1)));
  }

  if (fill !== null) {
    const bottom = height - padding;
    for (let index = 0; index < xs.length - 1; index += 1) {
      const x0 = xs[index] ?? padding;
      const x1 = xs[index + 1] ?? x0;
      const y0 = ys[index] ?? padding;
      const y1 = ys[index + 1] ?? y0;
      if (x1 <= x0) continue;
      for (let x = x0; x <= x1; x += 1) {
        const t = x1 === x0 ? 0 : (x - x0) / (x1 - x0);
        const y = Math.round(y0 + (y1 - y0) * t);
        raster.rect(x, y, 1, bottom - y, packColor(fill));
      }
    }
  }

  for (let index = 0; index < xs.length - 1; index += 1) {
    raster.line(
      xs[index] ?? padding,
      ys[index] ?? padding,
      xs[index + 1] ?? padding,
      ys[index + 1] ?? padding,
      packColor(line),
    );
  }
  return raster;
}

export async function renderSparkline(
  series: readonly number[],
  options: SparklineOptions = {},
): Promise<ImageArtifact> {
  return encodeImageArtifact(rasterizeSparkline(series, options), options);
}

export function rasterizeHeatmap(
  rows: readonly (readonly (number | null)[])[],
  options: HeatmapOptions = {},
): IncidentRaster {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("heatmap needs at least one row");
  }
  const columns = rows[0]?.length ?? 0;
  if (columns === 0) throw new Error("heatmap rows must not be empty");
  const values: number[] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (row === undefined || row.length !== columns) {
      throw new Error(
        "heatmap row " + rowIndex + " must have " + columns + " columns",
      );
    }
    for (let columnIndex = 0; columnIndex < row.length; columnIndex += 1) {
      const value = row[columnIndex];
      if (value === null) continue;
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(
          "heatmap[" +
            rowIndex +
            "][" +
            columnIndex +
            "] must be a finite number or null",
        );
      }
      values.push(value);
    }
  }
  if (values.length === 0) {
    throw new Error("heatmap needs at least one finite value");
  }
  const cellSize = options.cellSize ?? DEFAULT_HEATMAP_CELL_SIZE;
  const gap = options.gap ?? DEFAULT_HEATMAP_GAP;
  assertInteger("heatmap cellSize", cellSize, 1, 512);
  assertInteger("heatmap gap", gap, 0, 64);
  const background = options.background ?? DEFAULT_BACKGROUND;
  const lowColor = options.low ?? DEFAULT_HEATMAP_LOW;
  const highColor = options.high ?? DEFAULT_HEATMAP_HIGH;
  assertColor("heatmap background", background);
  assertColor("heatmap low", lowColor);
  assertColor("heatmap high", highColor);
  const extrema = seriesExtrema(values);
  const low = options.minimum ?? extrema.minimum;
  const high = options.maximum ?? extrema.maximum;
  assertFinite("heatmap minimum", low);
  assertFinite("heatmap maximum", high);
  if (high < low) throw new Error("heatmap maximum must be >= minimum");

  const width = columns * cellSize + (columns - 1) * gap;
  const height = rows.length * cellSize + (rows.length - 1) * gap;
  const raster = createRaster(width, height, background);
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (row === undefined) continue;
    for (let columnIndex = 0; columnIndex < row.length; columnIndex += 1) {
      const value = row[columnIndex];
      if (value === null || value === undefined) continue;
      const ratio = high === low ? 0.5 : (value - low) / (high - low);
      raster.rect(
        columnIndex * (cellSize + gap),
        rowIndex * (cellSize + gap),
        cellSize,
        cellSize,
        packColor(mixColor(lowColor, highColor, ratio)),
      );
    }
  }
  return raster;
}

export async function renderHeatmap(
  rows: readonly (readonly (number | null)[])[],
  options: HeatmapOptions = {},
): Promise<ImageArtifact> {
  return encodeImageArtifact(rasterizeHeatmap(rows, options), options);
}

export function rasterizeDepthBars(
  items: readonly DepthBarItem[],
  options: DepthBarsOptions = {},
): IncidentRaster {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("depth-bars needs at least one item");
  }
  const width = options.width ?? DEFAULT_DEPTH_BAR_WIDTH;
  const barHeight = options.barHeight ?? DEFAULT_DEPTH_BAR_HEIGHT;
  const gap = options.gap ?? DEFAULT_DEPTH_BAR_GAP;
  assertInteger("depth-bars width", width, 8, MAX_CHART_WIDTH);
  assertInteger("depth-bars barHeight", barHeight, 1, 128);
  assertInteger("depth-bars gap", gap, 0, 64);
  const background = options.background ?? DEFAULT_BACKGROUND;
  const colors = options.colors ?? DEFAULT_BAR_COLORS;
  if (colors.length === 0) {
    throw new Error("depth-bars colors must not be empty");
  }
  for (let index = 0; index < colors.length; index += 1) {
    const color = colors[index];
    if (color !== undefined) {
      assertColor("depth-bars colors[" + index + "]", color);
    }
  }
  const values: number[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined) continue;
    if (
      typeof item.valueMs !== "number" ||
      !Number.isFinite(item.valueMs) ||
      item.valueMs < 0
    ) {
      throw new Error(
        "depth-bars item[" + index + "].valueMs must be a finite number >= 0",
      );
    }
    values.push(item.valueMs);
  }
  const maximum = options.maximumMs ?? seriesExtrema(values).maximum;
  assertFinite("depth-bars maximumMs", maximum);
  if (maximum < 0) throw new Error("depth-bars maximumMs must be >= 0");
  const scale = maximum === 0 ? 1 : maximum;
  const height = gap + items.length * (barHeight + gap);
  const raster = createRaster(width, height, background);
  for (let index = 0; index < items.length; index += 1) {
    const value = values[index] ?? 0;
    const color = colors[index % colors.length];
    if (color === undefined || value <= 0) continue;
    const barWidth = Math.min(
      width,
      Math.max(1, Math.round(Math.min(1, value / scale) * width)),
    );
    raster.rect(
      0,
      gap + index * (barHeight + gap),
      barWidth,
      barHeight,
      packColor(color),
    );
  }
  return raster;
}

export async function renderDepthBars(
  items: readonly DepthBarItem[],
  options: DepthBarsOptions = {},
): Promise<ImageArtifact> {
  return encodeImageArtifact(rasterizeDepthBars(items, options), options);
}

/** Encode an IncidentRaster through Bun.Image (PNG/WebP) and its ThumbHash LQIP. */
export async function encodeImageArtifact(
  raster: IncidentRaster,
  options: EncodeArtifactOptions = {},
): Promise<ImageArtifact> {
  const format = options.format ?? "png";
  if (format !== "png" && format !== "webp") {
    throw new Error(
      "artifact format must be png or webp, got " + String(format),
    );
  }
  const quality = options.quality ?? 80;
  assertInteger("quality", quality, 1, 100);
  const image = raster.image();
  const encoded =
    format === "webp"
      ? await image.webp({ quality }).bytes()
      : await image.png({ compressionLevel: 6 }).bytes();
  const bytes = new Uint8Array(encoded);
  const output = new Bun.Image(bytes);
  const metadata = await output.metadata();
  if (metadata.width !== raster.width || metadata.height !== raster.height) {
    throw new Error(
      "encoded artifact is " +
        metadata.width +
        "x" +
        metadata.height +
        ", expected " +
        raster.width +
        "x" +
        raster.height,
    );
  }
  const placeholder = await output.placeholder();
  return Object.freeze({
    bytes,
    format,
    contentType: format === "png" ? "image/png" : "image/webp",
    width: metadata.width,
    height: metadata.height,
    placeholder,
  });
}

/** Response with the artifact's Content-Type; the bytes go straight out as the body. */
export function artifactResponse(
  artifact: ImageArtifact,
  init: {
    readonly status?: number;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): Response {
  const headers = new Headers({
    "content-type": artifact.contentType,
    "cache-control": "private, max-age=0, must-revalidate",
  });
  if (init.headers !== undefined) {
    // Headers.set is case-insensitive, so a caller's "Content-Type"/"Cache-Control" replaces
    // the default instead of being combined with it by the Response constructor.
    for (const [name, value] of Object.entries(init.headers)) {
      headers.set(name, value);
    }
  }
  return new Response(
    artifact.bytes,
    init.status === undefined ? { headers } : { headers, status: init.status },
  );
}

/**
 * Normalize an untrusted image upload: maxPixels guard, EXIF auto-orient,
 * inside-fit resize, then re-encode (which strips metadata). Errors are
 * Bun.Image errors; branch on error.code (ERR_IMAGE_TOO_MANY_PIXELS,
 * ERR_IMAGE_UNKNOWN_FORMAT, ...). Pin Bun.Image.backend = "bun" before calling
 * when byte-identical output across platforms matters.
 */
export async function normalizeUploadImage(
  input: Uint8Array<ArrayBuffer> | ArrayBuffer | Blob,
  options: NormalizeImageOptions = {},
): Promise<NormalizedImage> {
  const maxEdge = options.maxEdge ?? DEFAULT_NORMALIZE_MAX_EDGE;
  assertInteger("maxEdge", maxEdge, 1, MAX_IMAGE_EDGE);
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_PIXELS;
  assertInteger("maxPixels", maxPixels, 1, DEFAULT_MAX_PIXELS);
  const format = options.format ?? "webp";
  if (format !== "webp" && format !== "png" && format !== "jpeg") {
    throw new Error(
      "normalize format must be webp, png or jpeg, got " + String(format),
    );
  }
  const quality = options.quality ?? 80;
  assertInteger("quality", quality, 1, 100);
  const autoOrient = options.autoOrient ?? true;
  const withoutEnlargement = options.withoutEnlargement ?? true;
  const sourceMeta = await new Bun.Image(input, {
    maxPixels,
    autoOrient,
  }).metadata();
  // Bun.Image also checks maxPixels against the resize OUTPUT: a source-sized cap would
  // reject a legitimately enlarged result. Guard the input as requested, then allow the
  // largest output this maxEdge can produce.
  const pipelineLimit = Math.max(maxPixels, maxEdge * maxEdge);
  const pipeline = new Bun.Image(input, {
    maxPixels: pipelineLimit,
    autoOrient,
  }).resize(maxEdge, maxEdge, { fit: "inside", withoutEnlargement });
  const encoded =
    format === "webp"
      ? await pipeline.webp({ quality }).bytes()
      : format === "jpeg"
        ? await pipeline.jpeg({ quality }).bytes()
        : await pipeline.png({ compressionLevel: 6 }).bytes();
  const bytes = new Uint8Array(encoded);
  // maxPixels guards the *input*; with enlargement allowed the generated output can be
  // larger than that cap, so validate the output bytes against Bun's own default limit.
  const output = new Bun.Image(bytes);
  const metadata = await output.metadata();
  const placeholder = await output.placeholder();
  return {
    bytes,
    format,
    contentType: CONTENT_TYPE_BY_FORMAT[format],
    width: metadata.width,
    height: metadata.height,
    sourceWidth: sourceMeta.width,
    sourceHeight: sourceMeta.height,
    placeholder,
  };
}
