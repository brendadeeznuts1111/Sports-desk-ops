# Bun.Image raster artifacts (sparkline, heatmap, depth bars)

Status: implemented on Bun 1.4.5 (macOS), verified against the live binary on 2026-12-14.

This is the generic artifact layer on top of Bun.Image. It reuses the shared
`IncidentRaster` (the BMP + fixed-grid font rasterizer introduced with the incident
export) instead of carrying a second rasterizer, and adds sparkline / exposure-heatmap
/ L2 depth-bar renderers, a guarded upload normalizer and a Response helper.
`scripts/image_artifacts_cli.ts` (`image:artifacts`) writes those images from JSON input,
so an audit bundle or alert can get a chart without a browser, Sharp or ImageMagick.

## Files

| File                             | Role                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `lib/image_artifacts.ts`         | Chart geometry on `IncidentRaster`, `Bun.Image` PNG/WebP encode + placeholder, `normalizeUploadImage`, `artifactResponse` |
| `scripts/image_artifacts_cli.ts` | `image:artifacts` CLI (`sparkline`, `heatmap`, `depth-bars`, `normalize`)                                                 |
| `tests/image_artifacts.test.ts`  | 26 tests: chart geometry/validation, PNG/WebP/placeholder, normalization error codes, CLI                                 |
| `lib/incident_raster.ts`         | Shared rasterizer: 24-bit top-down BMP, `rect`/`line`/`text`, `image(): Bun.Image`                                        |

## Verified Bun 1.4.5 facts (and corrections to the proposal)

Measured with the repo binary (`bun --revision` = `1.4.5+a7733435c`) on macOS:

- `Bun.Image` exists; its prototype has `resize`, `rotate`, `flip`, `flop`, `modulate`,
  `jpeg`, `png`, `webp`, `avif`, `heic`, `bytes`, `buffer`, `toBuffer`, `blob`, `toBase64`,
  `dataurl`, `placeholder`, `metadata`, `write`, plus `width`/`height` after the first terminal.
  `avif()`/`heic()` encoders exist (the proposal omitted them); there is still no
  `.gif()`/`.bmp()`/`.tiff()` encoder.
- **Sources**: constructor accepts a path string, a `data:` URL string, `ArrayBuffer`,
  typed arrays and `Blob`; a `URL` object and a `Response` are rejected with
  `ERR_INVALID_ARG_TYPE`. The proposal's "URL, Response" sources are not accepted by the
  constructor. `Bun.file(...).image()` covers files.
- **Codec availability depends on `Bun.Image.backend`**: with the default `"system"` backend on
  macOS, `.avif()`/`.heic()` work (a 32 px encode gave 513 / 649 bytes). Setting
  `Bun.Image.backend = "bun"` (as `lib/logo_image.ts` and `lib/bun_thumbnail.ts` do for
  deterministic geometry) makes HEIC/AVIF decode and encode reject with
  `ERR_IMAGE_FORMAT_UNSUPPORTED` — even on macOS.
- `.placeholder()` is a ThumbHash-rendered low-quality placeholder of the _source_ image
  returned as a `data:image/png;base64,...` URL (<=32 px). Measured: a 1600x920 PNG gave a
  32x18 PNG data URL (99 PNG bytes, 154 data-URL chars).
- `.metadata()` reads only the header (cheap, does not prove the body decodes); `maxPixels`
  (default 16384^2) is checked from the header before pixels allocate. Transform order is
  fixed: autoOrient -> rotate -> flip/flop -> resize -> modulate; `autoOrient` defaults true;
  resize filters include `nearest`, `box`, `bilinear`, `cubic`, `mitchell`, `lanczos2`,
  `lanczos3`, `mks2013`, `mks2021`.
- **No raw-pixel or SVG input**: `new Bun.Image(svgBytes)` rejects with
  `ERR_IMAGE_UNKNOWN_FORMAT`; there is no RGBA-buffer constructor or drawing API. Charts are
  therefore painted by `IncidentRaster` (RGB -> 24-bit BMP -> `Bun.Image` PNG/WebP).
- Error codes in the 1.4.5 typings: `ERR_IMAGE_FORMAT_UNSUPPORTED`,
  `ERR_IMAGE_TOO_MANY_PIXELS`, `ERR_IMAGE_DECODE_FAILED`, `ERR_IMAGE_ENCODE_FAILED`,
  `ERR_IMAGE_UNKNOWN_FORMAT`, `ERR_INVALID_STATE`. `ERR_OUT_OF_MEMORY` is in the online
  reference and in `lib/image_errors.ts` but not in the 1.4.5 `ErrorCode` union.
- `new Response(image)` sets Content-Type from the encoder; `artifactResponse()` sets
  `content-type` and a private no-cache header explicitly on the encoded bytes.

## Existing Bun.Image code this complements (does not replace)

- `lib/incident_raster.ts`, `lib/incident_charts.ts`, `lib/incident_artifacts.ts` — incident
  card / bundle renderer and upload routes built on this rasterizer.
- `lib/logo_image.ts` — team-logo validation / resize / LQIP; `lib/screenshot_encode.ts` +
  `scripts/capture/webview.ts` — screenshot encode; `lib/bun_thumbnail.ts` +
  `scripts/image_asset_diagnostics.ts` — asset WebP thumbnails; `bin/image-meta.ts` — metadata
  / LQIP inspector; `services/blob_and_live_bets_server.ts` — upload normalization.
- Still absent on main: a generic "artifact bundle" view beyond the incident export, and any
  persisted exposure heatmap feed. `docs/runbooks/incident_artifacts.md` covers the incident
  bundle path; this module is the reusable chart/CLI layer for other exports.

## API

```ts
import {
  renderSparkline,
  renderHeatmap,
  renderDepthBars,
  artifactResponse,
} from "../lib/image_artifacts.ts";

const spark = await renderSparkline([12, 14, 13, 18, 21], {
  format: "webp",
  quality: 80,
});
const heat = await renderHeatmap(
  [
    [1, 4],
    [8, 2],
  ],
  { cellSize: 16, gap: 2 },
);
const bars = await renderDepthBars([
  { label: "Internal", valueMs: 0.4 },
  { label: "Kalshi", valueMs: 6.0 },
]);
return artifactResponse(spark); // image/webp, cache-control private
```

- `rasterizeSparkline(series, options)` / `rasterizeHeatmap(rows, options)` /
  `rasterizeDepthBars(items, options)` return the shared `IncidentRaster` (so a caller can
  call `.text(...)` / `.rect(...)` before `encodeImageArtifact`); `render*` encode it via
  `Bun.Image` to an `ImageArtifact` (`bytes`, `format`, `contentType`, `width`, `height`,
  `placeholder`). `encodeImageArtifact` accepts any `IncidentRaster`.
- Chart rasters are label-free: labels stay in the caller's items; PNG/WebP carries only
  bars/lines/cells. Canvas limits come from IncidentRaster: max 1200x630 px. Chart option
  ranges/colours are validated before drawing (`ImageColor` channels 0..255).
- `normalizeUploadImage(input, { maxEdge = 1280, maxPixels, format = "webp", quality = 80,
autoOrient = true, withoutEnlargement = true })` returns re-encoded bytes plus source and
  output dimensions; Bun.Image error codes propagate (`err.code`), including
  `ERR_IMAGE_TOO_MANY_PIXELS` and `ERR_IMAGE_UNKNOWN_FORMAT`.
- `artifactResponse(artifact, { status?, headers? })` returns a `Response` with
  `content-type: image/png|image/webp` and a private no-cache default.

## CLI

```sh
bun run image:artifacts sparkline --input series.json --out spark.webp --format webp --width 80 --height 24
bun run image:artifacts heatmap --input matrix.json --out heat.png --cell-size 16 --gap 2
bun run image:artifacts depth-bars --input bars.json --out bars.webp
bun run image:artifacts normalize --input upload.jpg --out upload.webp --max-edge 1280 --quality 80
```

Inputs: sparkline = `number[]` or `{ "series": number[] }`; heatmap =
`(number|null)[][]` or `{ "rows": ... }` (`null` = missing cell); depth-bars =
`{ label?: string, valueMs: number }[]` or `{ "items": ... }`; normalize = an image file.
`--help` lists every flag; output is the image at `--out` plus one JSON summary line
(width, height, format, contentType, bytes, placeholder, and sourceWidth/sourceHeight for
normalize). Exit codes: 0 ok, 1 runtime/input error, 2 usage.

## Verification

```sh
bun test tests/image_artifacts.test.ts          # 26 pass / 111 expect()
bun run typecheck                               # clean
bun run image:artifacts --help
```

Tests cover chart sizes/bounds, validation errors, PNG/WebP signatures + metadata +
ThumbHash prefix, byte changes from data/colour/quality, `artifactResponse`, direct
`IncidentRaster` encoding, `normalizeUploadImage` (resize/no-enlarge/upscale, WebP/PNG/JPEG,
Blob input, `ERR_IMAGE_TOO_MANY_PIXELS`, `ERR_IMAGE_UNKNOWN_FORMAT`), and the CLI (help,
end-to-end sparkline + normalize, bad flag). CLI test outputs go to a temp directory and are
removed; no tracked files change.

## Deliberately not in this change

- Generic incident-card / handoff-bundle routes: the incident export already owns those
  (`lib/incident_artifacts.ts`, `/api/incident/...`).
- Text labels inside these generic charts: `IncidentCharts` renders labelled card charts;
  this module's charts stay label-free (callers may paint via the returned raster).
- SVG output: not supported by Bun.Image; charts are raster only.
