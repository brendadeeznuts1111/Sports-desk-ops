import { IncidentCharts } from "./incident_charts.ts";
import {
  incidentSnapshot,
  InvalidIncident,
  type IncidentSource,
} from "./incident_snapshot.ts";
import { imageErrorCode } from "./image_errors.ts";
import { normalizeUploadImage } from "./image_artifacts.ts";
import { sha256Hex } from "./shared_primitives.ts";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
const guard = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const sizes = { avatar: 128, logo: 256, feed: 1600, screenshot: 1600 } as const;
const failure = (
  status: number,
  error: string,
  extra: Record<string, string> = {},
) => Response.json({ error }, { status, headers: { ...guard, ...extra } });
const image = (bytes: Uint8Array, type: string) =>
  new Response(bytes, { headers: { ...guard, "Content-Type": type } });

async function normalized(req: Request, edge: number) {
  const length = req.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES))
    return failure(413, "ERR_IMAGE_BYTE_LIMIT");
  if (!req.body) return failure(400, "ERR_IMAGE_EMPTY");
  const reader = req.body.getReader();
  // Bound memory even for a stream split into many tiny chunks.
  const bytes = new Uint8Array(length === null ? MAX_BYTES : Number(length));
  let count = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (count + value.byteLength > bytes.length) {
        // Best-effort: never await an unbounded stream cancel; a stalled cancel must not
        // turn the 413 into a hung request.
        void reader.cancel().catch(() => {});
        return failure(413, "ERR_IMAGE_BYTE_LIMIT");
      }
      bytes.set(value, count);
      count += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore: the best-effort cancel above may still be settling; the lock releases then
    }
  }
  if (!count) return failure(400, "ERR_IMAGE_EMPTY");
  const output = await normalizeUploadImage(bytes.subarray(0, count), {
    maxEdge: edge,
    maxPixels: MAX_PIXELS,
    quality: 86,
  });
  return output.bytes;
}

async function handoff(
  charts: IncidentCharts,
  revision: string,
  shot?: Uint8Array,
) {
  const files: Record<string, Uint8Array> = {
    "card.png": await charts.card().png({ compressionLevel: 6 }).bytes(),
    "heatmap.png": await charts.heatmap().png().bytes(),
    "sparkline.webp": await charts.sparkline().webp({ quality: 94 }).bytes(),
    "preview.webp": await preview(charts).bytes(),
  };
  const depth = charts.depth();
  if (depth) files["depth.webp"] = await depth.webp({ quality: 94 }).bytes();
  if (shot) files["screenshot.webp"] = shot;
  const manifest = {
    schemaVersion: 1,
    revision,
    snapshot: charts.snapshot,
    files: Object.entries(files).map(([name, bytes]) => ({
      name,
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
    })),
  };
  files["manifest.json"] = new TextEncoder().encode(
    JSON.stringify(manifest, null, 2),
  );
  const tar = await new Bun.Archive(files).bytes();
  return new Response(await Bun.zstdCompress(tar), {
    headers: {
      ...guard,
      "Content-Type": "application/zstd",
      "Content-Disposition": `attachment; filename="incident-${charts.snapshot.deliverySha256.slice(0, 12)}.tar.zst"`,
    },
  });
}

function preview(charts: IncidentCharts) {
  return charts
    .card()
    .resize(800, 420, { fit: "inside" })
    .webp({ quality: 90 });
}

/** Private dashboard adapter. The route owner authenticates before this function runs. */
export class IncidentArtifacts {
  #active = 0;
  constructor(
    private readonly list: () => readonly unknown[],
    private readonly source: IncidentSource = "alert-ledger",
  ) {}
  async handle(req: Request): Promise<Response> {
    if (this.#active >= 2)
      return failure(503, "ERR_ARTIFACT_BUSY", { "Retry-After": "1" });
    this.#active++;
    try {
      return await this.render(req);
    } catch (error) {
      const code = imageErrorCode(error);
      if (code === "ERR_IMAGE_TOO_MANY_PIXELS") return failure(413, code);
      if (code === "ERR_OUT_OF_MEMORY") return failure(503, code);
      if (
        code === "ERR_IMAGE_FORMAT_UNSUPPORTED" ||
        code === "ERR_IMAGE_UNKNOWN_FORMAT"
      )
        return failure(415, code);
      if (code === "ERR_IMAGE_DECODE_FAILED") return failure(422, code);
      if (error instanceof InvalidIncident) return failure(422, error.code);
      return failure(500, code ?? "ERR_ARTIFACT_RENDER");
    } finally {
      this.#active--;
    }
  }
  private async render(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const route = url.pathname.replace(/^\/api\//, "/");
    const kind = /^\/incident\/normalize\/(avatar|feed|logo|screenshot)$/.exec(
      route,
    )?.[1];
    if (kind) {
      if (req.method !== "POST")
        return failure(405, "ERR_METHOD", { Allow: "POST" });
      const result = await normalized(req, sizes[kind as keyof typeof sizes]);
      return result instanceof Response ? result : image(result, "image/webp");
    }
    const match =
      /^\/incident\/([A-Za-z0-9_-]{1,96})\/(card\.png|heatmap\.png|sparkline\.webp|depth\.webp|preview\.webp|manifest\.json|bundle\.tar\.zst)$/.exec(
        route,
      );
    const alias = /^\/heatmap\/([A-Za-z0-9_-]{1,96})\.png$/.exec(route);
    const id = match?.[1] ?? alias?.[1],
      file = match?.[2] ?? "heatmap.png";
    if (!id) return failure(404, "ERR_ARTIFACT_ROUTE");
    const bundle = file === "bundle.tar.zst";
    if (
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      !(bundle && req.method === "POST")
    ) {
      return failure(405, "ERR_METHOD", {
        Allow: bundle ? "GET, HEAD, POST" : "GET, HEAD",
      });
    }
    const snapshot = incidentSnapshot(this.list(), id, this.source);
    if (!snapshot) return failure(404, "ERR_INCIDENT_MISSING");
    const charts = new IncidentCharts(snapshot);
    // Pin a preview and its downloads to the same redacted evidence.
    const revision = sha256Hex(JSON.stringify(snapshot));
    if (
      url.searchParams.has("revision") &&
      url.searchParams.get("revision") !== revision
    )
      return failure(409, "ERR_INCIDENT_CHANGED");
    switch (file) {
      case "card.png":
        return image(
          await charts.card().png({ compressionLevel: 6 }).bytes(),
          "image/png",
        );
      case "heatmap.png":
        return image(await charts.heatmap().png().bytes(), "image/png");
      case "sparkline.webp":
        return image(
          await charts.sparkline().webp({ quality: 94 }).bytes(),
          "image/webp",
        );
      case "depth.webp": {
        const depth = charts.depth();
        return depth
          ? image(await depth.webp({ quality: 94 }).bytes(), "image/webp")
          : failure(404, "ERR_DEPTH_UNAVAILABLE");
      }
      case "preview.webp":
        return image(await preview(charts).bytes(), "image/webp");
      case "manifest.json":
        return Response.json(
          {
            revision,
            source: snapshot.source,
            reference: snapshot.deliverySha256.slice(0, 12),
            telemetryStatus: snapshot.telemetryStatus,
            updatedAt: snapshot.updatedAt,
            failedAttempts: snapshot.failedAttempts,
            retriedFrom: snapshot.retriedFromSha256?.slice(0, 12) ?? null,
            observedAt: snapshot.observedAt,
            heatmapUnit: snapshot.heatmapUnit,
            seriesUnit: snapshot.seriesUnit,
            files: [
              "card.png",
              "heatmap.png",
              "sparkline.webp",
              "preview.webp",
              ...(snapshot.depth ? ["depth.webp"] : []),
              "manifest.json",
            ],
            placeholder: await charts.card().placeholder(),
          },
          { headers: guard },
        );
      default: {
        const shot =
          req.method === "POST"
            ? await normalized(req, sizes.screenshot)
            : undefined;
        return shot instanceof Response
          ? shot
          : handoff(charts, revision, shot);
      }
    }
  }
}
