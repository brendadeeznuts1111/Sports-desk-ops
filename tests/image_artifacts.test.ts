import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  artifactResponse,
  encodeImageArtifact,
  normalizeUploadImage,
  rasterizeDepthBars,
  rasterizeHeatmap,
  rasterizeSparkline,
  renderDepthBars,
  renderHeatmap,
  renderSparkline,
} from "../lib/image_artifacts.ts";
import { IncidentRaster } from "../lib/incident_raster.ts";

async function errorCodeOf(
  promise: Promise<unknown>,
): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

function pngSignature(bytes: Uint8Array): number[] {
  return Array.from(bytes.slice(0, 8));
}

function riffWebp(bytes: Uint8Array): string {
  return (
    new TextDecoder().decode(bytes.slice(0, 4)) +
    ":" +
    new TextDecoder().decode(bytes.slice(8, 12))
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a).equals(Buffer.from(b));
}

describe("sparkline artifacts", () => {
  test("rasterizes at the requested size on the shared IncidentRaster", async () => {
    const raster = rasterizeSparkline([0, 10], {
      width: 40,
      height: 16,
      padding: 2,
    });
    expect(raster.width).toBe(40);
    expect(raster.height).toBe(16);
    expect(await raster.image().metadata()).toEqual({
      width: 40,
      height: 16,
      format: "bmp",
    });

    const defaults = rasterizeSparkline([1, 2, 3]);
    expect([defaults.width, defaults.height]).toEqual([240, 64]);
  });

  test("handles flat and clamped series and changes bytes with the data", async () => {
    const flat = await renderSparkline([5, 5, 5], {
      width: 30,
      height: 12,
      padding: 1,
      format: "png",
    });
    expect(flat.width).toBe(30);
    expect(flat.height).toBe(12);

    const clamped = rasterizeSparkline([100, -100], {
      width: 30,
      height: 12,
      padding: 2,
      minimum: 0,
      maximum: 10,
    });
    expect([clamped.width, clamped.height]).toEqual([30, 12]);

    const rising = await renderSparkline([0, 10], {
      width: 40,
      height: 16,
      format: "png",
    });
    const falling = await renderSparkline([10, 0], {
      width: 40,
      height: 16,
      format: "png",
    });
    expect(sameBytes(rising.bytes, falling.bytes)).toBe(false);

    const filled = await renderSparkline([0, 10], {
      width: 40,
      height: 16,
      fill: [12, 74, 110],
      format: "png",
    });
    expect(sameBytes(rising.bytes, filled.bytes)).toBe(false);
  });

  test("encodes PNG with metadata and a ThumbHash placeholder", async () => {
    const artifact = await renderSparkline([1, 2, 4, 3]);
    expect(artifact.format).toBe("png");
    expect(artifact.contentType).toBe("image/png");
    expect(artifact.width).toBe(240);
    expect(artifact.height).toBe(64);
    expect(pngSignature(artifact.bytes)).toEqual([
      137, 80, 78, 71, 13, 10, 26, 10,
    ]);
    expect(await new Bun.Image(artifact.bytes).metadata()).toEqual({
      width: 240,
      height: 64,
      format: "png",
    });
    expect(artifact.placeholder.startsWith("data:image/png;base64,")).toBe(
      true,
    );
    expect(artifact.placeholder.length).toBeGreaterThan(100);
  });

  test("encodes WebP with the requested quality and dimensions", async () => {
    const spark = await renderSparkline([1, 2, 4], {
      format: "webp",
      quality: 70,
      width: 120,
      height: 32,
    });
    expect(spark.contentType).toBe("image/webp");
    expect(riffWebp(spark.bytes)).toBe("RIFF:WEBP");
    expect(await new Bun.Image(spark.bytes).metadata()).toEqual({
      width: 120,
      height: 32,
      format: "webp",
    });
    const lower = await renderSparkline([1, 2, 4], {
      format: "webp",
      quality: 20,
      width: 120,
      height: 32,
    });
    expect(sameBytes(spark.bytes, lower.bytes)).toBe(false);
  });

  test("handles a series larger than the spread-argument limit", () => {
    const series = Array.from({ length: 756_000 }, (_, index) => index % 7);
    const raster = rasterizeSparkline(series, { width: 1200, height: 64 });
    expect([raster.width, raster.height]).toEqual([1200, 64]);
  });

  test("rejects malformed series and options", () => {
    expect(() => rasterizeSparkline([])).toThrow("at least 2");
    expect(() => rasterizeSparkline([1])).toThrow("at least 2");
    expect(() => rasterizeSparkline([1, Number.NaN])).toThrow("series[1]");
    expect(() => rasterizeSparkline([1, 2], { width: 4 })).toThrow(
      "sparkline width",
    );
    expect(() => rasterizeSparkline([1, 2], { height: 4 })).toThrow(
      "sparkline height",
    );
    expect(() => rasterizeSparkline([1, 2], { width: 1201 })).toThrow(
      "sparkline width",
    );
    expect(() => rasterizeSparkline([1, 2], { padding: 40 })).toThrow(
      "sparkline padding",
    );
    expect(() =>
      rasterizeSparkline([1, 2], { minimum: 10, maximum: 0 }),
    ).toThrow("maximum must be >= minimum");
    expect(() => rasterizeSparkline([1, 2], { line: [300, 0, 0] })).toThrow(
      "channel 0",
    );
    expect(() => rasterizeSparkline([1, 2], { fill: [0, 0, 300] })).toThrow(
      "channel 2",
    );
  });
});

describe("heatmap artifacts", () => {
  const matrix: (number | null)[][] = [
    [0, 10],
    [null, 5],
  ];

  test("sizes cells and gaps on the shared raster", async () => {
    const raster = rasterizeHeatmap(matrix, { cellSize: 4, gap: 1 });
    expect(raster.width).toBe(9);
    expect(raster.height).toBe(9);
    expect(await raster.image().metadata()).toMatchObject({
      width: 9,
      height: 9,
    });
  });

  test("honours explicit bounds and custom colours", async () => {
    const mid = await renderHeatmap([[5]], {
      cellSize: 2,
      gap: 0,
      minimum: 0,
      maximum: 10,
      low: [0, 0, 0],
      high: [200, 100, 50],
      format: "png",
    });
    const end = await renderHeatmap([[10]], {
      cellSize: 2,
      gap: 0,
      minimum: 0,
      maximum: 10,
      low: [0, 0, 0],
      high: [200, 100, 50],
      format: "png",
    });
    expect([mid.width, mid.height]).toEqual([2, 2]);
    expect(sameBytes(mid.bytes, end.bytes)).toBe(false);
  });

  test("renders missing cells and produces a default-sized artifact", async () => {
    const artifact = await renderHeatmap(matrix, { format: "webp" });
    expect([artifact.width, artifact.height]).toEqual([34, 34]);
    expect(riffWebp(artifact.bytes)).toBe("RIFF:WEBP");
    const withGap = await renderHeatmap(matrix, {
      cellSize: 16,
      gap: 2,
      background: [1, 2, 3],
    });
    expect([withGap.width, withGap.height]).toEqual([34, 34]);
  });

  test("rejects empty, ragged and all-missing matrices", () => {
    expect(() => rasterizeHeatmap([])).toThrow("at least one row");
    expect(() => rasterizeHeatmap([[]])).toThrow("must not be empty");
    expect(() => rasterizeHeatmap([[1, 2], [3]])).toThrow(
      "must have 2 columns",
    );
    expect(() => rasterizeHeatmap([[null, null]])).toThrow(
      "at least one finite value",
    );
    expect(() => rasterizeHeatmap([[1, Number.POSITIVE_INFINITY]])).toThrow(
      "heatmap[0][1]",
    );
    expect(() => rasterizeHeatmap([[1]], { cellSize: 0 })).toThrow(
      "heatmap cellSize",
    );
    expect(() => rasterizeHeatmap([[1]], { minimum: 5, maximum: 1 })).toThrow(
      "maximum must be >= minimum",
    );
  });

  test("rejects a matrix that would exceed the chart canvas", () => {
    const rows = Array.from({ length: 50 }, () => Array<number>(50).fill(1));
    expect(() => rasterizeHeatmap(rows, { cellSize: 30, gap: 2 })).toThrow(
      "width must be an integer in 1..1200",
    );
  });

  test("renders the full 1200x630 canvas without spreading extrema", () => {
    const rows = Array.from({ length: 630 }, () => Array<number>(1200).fill(1));
    const raster = rasterizeHeatmap(rows, { cellSize: 1, gap: 0 });
    expect([raster.width, raster.height]).toEqual([1200, 630]);
  });
});

describe("depth-bar artifacts", () => {
  test("sizes bars and gaps on the shared raster", async () => {
    const raster = rasterizeDepthBars(
      [{ label: "Internal", valueMs: 10 }, { valueMs: 0 }, { valueMs: 5 }],
      { width: 100, barHeight: 4, gap: 2 },
    );
    expect(raster.width).toBe(100);
    expect(raster.height).toBe(20);
    expect(await raster.image().metadata()).toMatchObject({
      width: 100,
      height: 20,
    });
  });

  test("labels are not painted; value scaling changes the bytes", async () => {
    const labelled = await renderDepthBars(
      [
        { label: "Internal", valueMs: 5 },
        { label: "Kalshi", valueMs: 10 },
      ],
      { width: 100, barHeight: 4, gap: 0, format: "png" },
    );
    const unlabelled = await renderDepthBars(
      [{ valueMs: 5 }, { valueMs: 10 }],
      { width: 100, barHeight: 4, gap: 0, format: "png" },
    );
    expect(sameBytes(labelled.bytes, unlabelled.bytes)).toBe(true);

    const capped = await renderDepthBars([{ valueMs: 5 }], {
      width: 100,
      barHeight: 4,
      gap: 0,
      maximumMs: 10,
      format: "png",
    });
    const full = await renderDepthBars([{ valueMs: 5 }], {
      width: 100,
      barHeight: 4,
      gap: 0,
      format: "png",
    });
    expect(sameBytes(capped.bytes, full.bytes)).toBe(false);
  });

  test("renders an all-zero series and the default size", async () => {
    const zeros = rasterizeDepthBars([{ valueMs: 0 }, { valueMs: 0 }], {
      width: 20,
      barHeight: 2,
      gap: 1,
    });
    expect([zeros.width, zeros.height]).toEqual([20, 7]);
    const artifact = await renderDepthBars([{ valueMs: 3 }, { valueMs: 1 }]);
    expect([artifact.width, artifact.height]).toEqual([200, 28]);
    expect(artifact.format).toBe("png");
    expect(artifact.placeholder.startsWith("data:image/png;base64,")).toBe(
      true,
    );
  });

  test("rejects malformed items and options", () => {
    expect(() => rasterizeDepthBars([])).toThrow("at least one item");
    expect(() => rasterizeDepthBars([{ valueMs: -1 }])).toThrow("valueMs");
    expect(() => rasterizeDepthBars([{ valueMs: Number.NaN }])).toThrow(
      "valueMs",
    );
    expect(() => rasterizeDepthBars([{ valueMs: 1 }], { colors: [] })).toThrow(
      "colors must not be empty",
    );
    expect(() => rasterizeDepthBars([{ valueMs: 1 }], { width: 4 })).toThrow(
      "depth-bars width",
    );
    expect(() =>
      rasterizeDepthBars(
        Array.from({ length: 100 }, () => ({ valueMs: 1 })),
        { barHeight: 8, gap: 4 },
      ),
    ).toThrow("height must be an integer in 1..630");
  });
});

describe("encoding and response helpers", () => {
  test("artifactResponse carries bytes, status and Content-Type", async () => {
    const artifact = await renderSparkline([1, 2, 3], {
      width: 40,
      height: 16,
    });
    const response = artifactResponse(artifact, {
      status: 201,
      headers: { "x-test": "1" },
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-test")).toBe("1");
    expect(response.headers.get("cache-control")).toBe(
      "private, max-age=0, must-revalidate",
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      artifact.bytes,
    );

    const webp = await renderSparkline([1, 2, 3], { format: "webp" });
    const webpResponse = artifactResponse(webp);
    expect(webpResponse.headers.get("content-type")).toBe("image/webp");

    const overridden = artifactResponse(artifact, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "public, max-age=60",
        "X-Other": "kept",
      },
    });
    expect(overridden.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(overridden.headers.get("cache-control")).toBe("public, max-age=60");
    expect(overridden.headers.get("x-other")).toBe("kept");
  });

  test("encodes a caller-built IncidentRaster directly", async () => {
    const raster = new IncidentRaster(10, 10, 0x112233);
    raster.rect(2, 2, 4, 4, 0xff0000);
    const artifact = await encodeImageArtifact(raster, {
      format: "webp",
      quality: 60,
    });
    expect(artifact.contentType).toBe("image/webp");
    expect([artifact.width, artifact.height]).toEqual([10, 10]);
    expect(await new Bun.Image(artifact.bytes).metadata()).toMatchObject({
      width: 10,
      height: 10,
      format: "webp",
    });
  });

  test("rejects an unsupported artifact format or quality", async () => {
    await expect(
      renderSparkline([1, 2], { format: "gif" as "png" }),
    ).rejects.toThrow("png or webp");
    await expect(renderSparkline([1, 2], { quality: 0 })).rejects.toThrow(
      "quality",
    );
    await expect(renderSparkline([1, 2], { quality: 101 })).rejects.toThrow(
      "quality",
    );
  });
});

describe("normalizeUploadImage", () => {
  async function sourceArtifact(): Promise<Uint8Array<ArrayBuffer>> {
    return (await renderSparkline([1, 2, 4, 3], { width: 400, height: 200 }))
      .bytes;
  }

  test("downscales inside maxEdge and re-encodes to WebP with placeholder", async () => {
    const source = await sourceArtifact();
    const out = await normalizeUploadImage(source, {
      maxEdge: 100,
      format: "webp",
    });
    expect(out).toMatchObject({
      format: "webp",
      contentType: "image/webp",
      width: 100,
      height: 50,
      sourceWidth: 400,
      sourceHeight: 200,
    });
    expect(out.placeholder.startsWith("data:image/png;base64,")).toBe(true);
    expect(await new Bun.Image(out.bytes).metadata()).toEqual({
      width: 100,
      height: 50,
      format: "webp",
    });
  });

  test("supports PNG and JPEG output and Blob inputs", async () => {
    const source = await sourceArtifact();
    const png = await normalizeUploadImage(source, {
      maxEdge: 100,
      format: "png",
    });
    expect(png.contentType).toBe("image/png");
    expect(await new Bun.Image(png.bytes).metadata()).toEqual({
      width: 100,
      height: 50,
      format: "png",
    });
    const jpeg = await normalizeUploadImage(
      new Blob([source], { type: "image/png" }),
      { maxEdge: 100, format: "jpeg", quality: 60 },
    );
    expect(jpeg.contentType).toBe("image/jpeg");
    expect((await new Bun.Image(jpeg.bytes).metadata()).format).toBe("jpeg");
  });

  test("does not enlarge by default and can upscale when asked", async () => {
    const source = await sourceArtifact();
    const small = await normalizeUploadImage(source, {
      maxEdge: 1000,
      format: "png",
    });
    expect([small.width, small.height]).toEqual([400, 200]);
    const enlarged = await normalizeUploadImage(source, {
      maxEdge: 800,
      format: "png",
      withoutEnlargement: false,
    });
    expect([enlarged.width, enlarged.height]).toEqual([800, 400]);
  });

  test("validates the generated output separately from the input maxPixels", async () => {
    const source = await sourceArtifact();
    const out = await normalizeUploadImage(source, {
      maxPixels: 80_000,
      maxEdge: 800,
      withoutEnlargement: false,
      format: "webp",
    });
    expect([out.width, out.height]).toEqual([800, 400]);
    expect(out.placeholder.startsWith("data:image/png;base64,")).toBe(true);
    expect(
      await errorCodeOf(normalizeUploadImage(source, { maxPixels: 79_999 })),
    ).toBe("ERR_IMAGE_TOO_MANY_PIXELS");
  });

  test("guards maxPixels and garbage input with Bun.Image error codes", async () => {
    const source = await sourceArtifact();
    expect(
      await errorCodeOf(normalizeUploadImage(source, { maxPixels: 1000 })),
    ).toBe("ERR_IMAGE_TOO_MANY_PIXELS");
    expect(
      await errorCodeOf(
        normalizeUploadImage(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])),
      ),
    ).toBe("ERR_IMAGE_UNKNOWN_FORMAT");
  });

  test("validates option ranges before decoding", async () => {
    const source = await sourceArtifact();
    await expect(normalizeUploadImage(source, { maxEdge: 0 })).rejects.toThrow(
      "maxEdge",
    );
    await expect(
      normalizeUploadImage(source, { format: "gif" as never }),
    ).rejects.toThrow("normalize format");
  });
});

describe("image artifacts CLI", () => {
  const ROOT = resolve(import.meta.dir, "..");
  const runCli = (args: readonly string[]) =>
    Bun.spawnSync(["bun", "run", "scripts/image_artifacts_cli.ts", ...args], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });

  test("prints usage and rejects bad commands without writing files", () => {
    const help = runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    const text = help.stdout.toString();
    expect(text).toContain("sparkline");
    expect(text).toContain("depth-bars");
    expect(text).toContain("normalize");
    const bad = runCli(["nope"]);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr.toString()).toContain("unknown command");
  });

  test("renders a sparkline from JSON and reports the artifact summary", () => {
    const dir = mkdtempSync(join(tmpdir(), "image-artifacts-cli-"));
    try {
      const input = join(dir, "series.json");
      const output = join(dir, "spark.webp");
      writeFileSync(input, JSON.stringify([1, 4, 2, 8, 3]));
      const result = runCli([
        "sparkline",
        "--input",
        input,
        "--out",
        output,
        "--format",
        "webp",
        "--width",
        "80",
        "--height",
        "24",
      ]);
      expect(result.exitCode).toBe(0);
      const summary = JSON.parse(result.stdout.toString()) as Record<
        string,
        unknown
      >;
      expect(summary["command"]).toBe("sparkline");
      expect(summary["format"]).toBe("webp");
      expect(summary["contentType"]).toBe("image/webp");
      expect(summary["width"]).toBe(80);
      expect(summary["height"]).toBe(24);
      expect(summary["bytes"]).toBeGreaterThan(0);
      expect(
        String(summary["placeholder"]).startsWith("data:image/png;base64,"),
      ).toBe(true);
      expect(existsSync(output)).toBe(true);
      expect(riffWebp(new Uint8Array(readFileSync(output)))).toBe("RIFF:WEBP");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("normalizes an upload via CLI and reports source dimensions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "image-artifacts-cli-"));
    try {
      const source = await renderSparkline([1, 2, 3], {
        width: 400,
        height: 200,
      });
      const input = join(dir, "upload.png");
      const output = join(dir, "normalized.png");
      writeFileSync(input, source.bytes);
      const result = runCli([
        "normalize",
        "--input",
        input,
        "--out",
        output,
        "--format",
        "png",
        "--max-edge",
        "100",
      ]);
      expect(result.exitCode).toBe(0);
      const summary = JSON.parse(result.stdout.toString()) as Record<
        string,
        unknown
      >;
      expect(summary["sourceWidth"]).toBe(400);
      expect(summary["sourceHeight"]).toBe(200);
      expect(summary["width"]).toBe(100);
      expect(summary["height"]).toBe(50);
      expect(existsSync(output)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects an unknown flag with a nonzero exit", () => {
    const result = runCli(["sparkline", "--bogus", "1"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("image:artifacts:");
  });
});
