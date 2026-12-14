import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportIncident } from "../scripts/export_incident.ts";
import { sha256Hex } from "./shared_primitives.ts";
import { IncidentArtifacts } from "./incident_artifacts.ts";
import { incidentSnapshot } from "./incident_snapshot.ts";
import { IncidentRaster } from "./incident_raster.ts";

const stamp = "2026-12-14T14:15:00.000Z";
const record = {
  deliveryId: "demo-1",
  wagerId: "0042",
  tier: "CRITICAL",
  status: "queued",
  createdAt: stamp,
  updatedAt: stamp,
  payload: {
    customerId: "NEVER-IN-ARTIFACT",
    notes: "SECRET-ANNOTATION",
    amountUsd: 0,
  },
};
const rich = {
  ...record,
  payload: {
    ...record.payload,
    telemetry: {
      liabilityCents: 10000,
      gapCents: 0,
      rotation: "040",
      whatIfBps: -45,
      tcaBps: 2,
      hedge: "OPEN",
      rail: ["P1", "P0", "P1"],
      liabilitySeriesCents: [-200, 100, 0, 0],
      venueShareBps: [{ venue: "A", values: Array(12).fill(0) }],
      depth: [
        { venue: "A", size: 0 },
        { venue: "B", size: 2 },
      ],
    },
  },
};
const service = new IncidentArtifacts(() => [rich]);
const get = (path: string) =>
  service.handle(new Request("http://dashboard.local" + path));
const post = (path: string, bytes: Uint8Array) =>
  service.handle(
    new Request("http://dashboard.local" + path, {
      method: "POST",
      body: bytes,
    }),
  );
const base = "/api/incident/demo-1/";

describe("incident artifact evidence", () => {
  test("report scope, interval boundaries, nulls, zero and opaque references", () => {
    const sample = incidentSnapshot(
      [
        record,
        { ...record, deliveryId: "prior", createdAt: "2026-12-14T14:10:00Z" },
        { ...record, deliveryId: "late", createdAt: "2026-12-14T14:15:01Z" },
        { ...record, deliveryId: "expired", createdAt: "2026-12-14T13:15:00Z" },
      ],
      record.deliveryId,
    )!;
    expect(sample.series).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1]);
    expect(sample).toMatchObject({
      stakeUsd: 0,
      ticket: "0042",
      gapCents: null,
      rail: null,
      depth: null,
      heatmapUnit: "recorded-alerts-per-5m",
    });
    expect(
      incidentSnapshot([{ ...record, wagerId: "USER-PRIVATE" }], "demo-1")
        ?.ticket,
    ).toBeNull();
    expect(() => incidentSnapshot([record, record], "demo-1")).toThrow(
      "ERR_INCIDENT_INVALID",
    );
    expect(() =>
      incidentSnapshot(
        [{ ...rich, payload: { telemetry: { gapCents: 1.2 } } }],
        "demo-1",
      ),
    ).toThrow("ERR_INCIDENT_INVALID");
    expect(incidentSnapshot([rich], "demo-1")).toMatchObject({
      rail: { p0: 1, p1: 2 },
      rotation: "040",
      gapCents: 0,
      seriesUnit: "liability-cents",
      heatmapUnit: "venue-share-bps",
    });
  });
  test("correct file signatures, dimensions, routing and revisions", async () => {
    const info = (await (await get(base + "manifest.json")).json()) as {
      placeholder: string;
      files: string[];
      revision: string;
    };
    expect(info.placeholder).toMatch(/^data:image\/png;base64,/);
    expect(info.files).toContain("depth.webp");
    for (const [url, format, width, height] of [
      ["/incident/demo-1/card.png", "png", 1200, 630],
      ["/heatmap/demo-1.png", "png", 720, 278],
      [base + "preview.webp", "webp", 800, 420],
      [base + "sparkline.webp", "webp", 600, 204],
      [base + "depth.webp", "webp", 720, 148],
    ] as const) {
      const res = await get(url + "?revision=" + info.revision);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/" + format);
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(await new Bun.Image(await res.bytes()).metadata()).toMatchObject({
        format,
        width,
        height,
      });
    }
    expect((await get(base + "card.png?revision=old")).status).toBe(409);
    expect((await get("/incident/missing/card.png")).status).toBe(404);
    expect((await get("/incident/demo%2F1/card.png")).status).toBe(404);
    expect((await post(base + "card.png", new Uint8Array())).status).toBe(405);
    const duplicate = new IncidentArtifacts(() => [record, record]);
    const invalid = await duplicate.handle(
      new Request("http://dashboard.local" + base + "manifest.json"),
    );
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toEqual({ error: "ERR_INCIDENT_INVALID" });
    const thin = new IncidentArtifacts(() => [record]);
    expect(
      (
        await thin.handle(
          new Request("http://dashboard.local" + base + "depth.webp"),
        )
      ).status,
    ).toBe(404);
  });
  test("a change to the evidence invalidates preview links and screenshot exports", async () => {
    let attempts = 0;
    const live = new IncidentArtifacts(() => [
      { ...record, attempts, retriedFrom: "original-delivery" },
    ]);
    const url = "http://dashboard.local" + base;
    const info = (await (
      await live.handle(new Request(url + "manifest.json"))
    ).json()) as { revision: string };
    expect(info).toMatchObject({
      telemetryStatus: "unreported",
      failedAttempts: 0,
      retriedFrom: sha256Hex("original-delivery").slice(0, 12),
    });
    expect(JSON.stringify(info)).not.toContain("original-delivery");
    attempts++;
    const stale = await live.handle(
      new Request(url + "bundle.tar.zst?revision=" + info.revision, {
        method: "POST",
        body: "unreadable-image",
      }),
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "ERR_INCIDENT_CHANGED" });
  });
  test("bundle round-trips, omits raw customer data and binds checksums to bytes", async () => {
    const preview = (await (await get(base + "manifest.json")).json()) as {
      revision: string;
      reference: string;
    };
    const screenshot = await (await get(base + "card.png")).bytes();
    const response = await post(base + "bundle.tar.zst", screenshot);
    expect(response.headers.get("content-type")).toBe("application/zstd");
    const files = await new Bun.Archive(
      await Bun.zstdDecompress(await response.bytes()),
    ).files();
    const text = await files.get("manifest.json")!.text();
    expect(text).not.toContain(record.payload.customerId);
    expect(text).not.toContain(record.payload.notes);
    const manifest = JSON.parse(text);
    expect(manifest.revision).toBe(preview.revision);
    expect(manifest.revision).toBe(
      sha256Hex(JSON.stringify(manifest.snapshot)),
    );
    expect(manifest.snapshot.telemetryStatus).toBe("recorded");
    expect(response.headers.get("content-disposition")).toContain(
      preview.reference,
    );
    expect(manifest.snapshot.ticket).toBe("0042");
    expect(manifest.snapshot.deliverySha256).toBe(sha256Hex(record.deliveryId));
    expect(text).not.toContain(record.deliveryId);
    expect(files.size).toBe(7);
    for (const entry of manifest.files) {
      const bytes = await files.get(entry.name)!.bytes();
      expect(sha256Hex(bytes)).toBe(entry.sha256);
      expect(bytes.length).toBe(entry.bytes);
    }
    expect(
      await new Bun.Image(files.get("screenshot.webp")!).metadata(),
    ).toMatchObject({ format: "webp", width: 1200, height: 630 });
  });
  test("normalization applies EXIF rotation and drops the original metadata", async () => {
    const jpeg = await new IncidentRaster(32, 16, 0x123456)
      .image()
      .jpeg()
      .bytes();
    // JPEG APP1 with a single little-endian EXIF orientation tag (6 = 90 degrees).
    const orientation = Buffer.from(
      "ffe1002245786966000049492a0008000000010012010300010000000600000000000000",
      "hex",
    );
    const upload = Buffer.concat([
      jpeg.subarray(0, 2),
      orientation,
      jpeg.subarray(2),
    ]);
    const response = await post("/api/incident/normalize/avatar", upload);
    const webp = await response.bytes();
    expect(response.status).toBe(200);
    expect(await new Bun.Image(webp).metadata()).toMatchObject({
      format: "webp",
      width: 16,
      height: 32,
    });
    expect(Buffer.from(webp).includes("EXIF")).toBe(false);
  });
  test("bounded normalization rejects malformed bytes, caps pixels, preserves aspect ratio and never enlarges", async () => {
    const path = "/api/incident/normalize/";
    const small = await new IncidentRaster(50, 20, 0x223344)
      .image()
      .jpeg()
      .bytes();
    const card = await (await get(base + "card.png")).bytes();
    for (const [kind, bytes, width, height] of [
      ["avatar", small, 50, 20],
      ["logo", card, 256, 134],
      ["feed", card, 1200, 630],
    ] as const) {
      const res = await post(path + kind, bytes);
      expect(res.status).toBe(200);
      expect(await new Bun.Image(await res.bytes()).metadata()).toMatchObject({
        width,
        height,
        format: "webp",
      });
    }
    const bad = await post(
      path + "feed",
      new TextEncoder().encode("this is not an image"),
    );
    expect([415, 422]).toContain(bad.status);
    expect(await bad.json()).toMatchObject({
      error: expect.stringMatching(/^ERR_IMAGE_/),
    });
    expect((await post(path + "logo", new Uint8Array(0))).status).toBe(400);
    expect(
      (await post(path + "logo", new Uint8Array(8 * 1024 * 1024 + 1))).status,
    ).toBe(413);
    const huge = card.slice();
    new DataView(huge.buffer, huge.byteOffset).setUint32(16, 50000);
    expect((await post(path + "avatar", huge)).status).toBe(413);
  });
  test("chunked uploads enforce the byte cap even without a length header", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(8 * 1024 * 1024));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    });
    const req = new Request(
      "http://dashboard.local/api/incident/normalize/feed",
      {
        method: "POST",
        body: stream,
      },
    );
    expect(req.headers.has("content-length")).toBe(false);
    const res = await service.handle(req);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "ERR_IMAGE_BYTE_LIMIT" });
  });
  test("a never-settling stream cancel cannot hold the byte-cap response", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8 * 1024 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        return new Promise<void>(() => {});
      },
    });
    const req = new Request(
      "http://dashboard.local/api/incident/normalize/feed",
      { method: "POST", body: stream },
    );
    const res = await service.handle(req);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "ERR_IMAGE_BYTE_LIMIT" });
  });
  test("method, route and fallback guards return their documented responses", async () => {
    const noMethod = await get("/api/incident/normalize/avatar");
    expect(noMethod.status).toBe(405);
    expect(noMethod.headers.get("allow")).toBe("POST");
    expect(
      (
        await service.handle(
          new Request("http://dashboard.local" + base + "bundle.tar.zst", {
            method: "DELETE",
          }),
        )
      ).status,
    ).toBe(405);
    expect((await get("/api/incident/normalize/bogus")).status).toBe(404);
    expect(await (await get("/api/incident/normalize/bogus")).json()).toEqual({
      error: "ERR_ARTIFACT_ROUTE",
    });
    expect((await get("/api/incident/unknown/card.png")).status).toBe(404);
    const head = await service.handle(
      new Request("http://dashboard.local" + base + "card.png", {
        method: "HEAD",
      }),
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("image/png");
    expect(head.headers.get("x-content-type-options")).toBe("nosniff");
    const thin = new IncidentArtifacts(() => [record]);
    const manifest = (await (
      await thin.handle(
        new Request("http://dashboard.local" + base + "manifest.json"),
      )
    ).json()) as { files: string[]; source: string };
    expect(manifest.source).toBe("alert-ledger");
    expect(manifest.files).not.toContain("depth.webp");
    expect(manifest.files).toContain("manifest.json");
    const noDepth = await thin.handle(
      new Request("http://dashboard.local" + base + "depth.webp"),
    );
    expect(noDepth.status).toBe(404);
    expect(await noDepth.json()).toEqual({ error: "ERR_DEPTH_UNAVAILABLE" });
  });
  test("a third concurrent request gets 503 and the adapter recovers", async () => {
    const png = await new IncidentRaster(8, 8, 0x123456).image().png().bytes();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = () => {
      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (sent) return;
          sent = true;
          await gate;
          controller.enqueue(png);
          controller.close();
        },
      });
      return service.handle(
        new Request("http://dashboard.local/api/incident/normalize/avatar", {
          method: "POST",
          body: stream,
        }),
      );
    };
    const first = slow();
    const second = slow();
    const busy = await service.handle(
      new Request("http://dashboard.local" + base + "card.png"),
    );
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("1");
    expect(await busy.json()).toEqual({ error: "ERR_ARTIFACT_BUSY" });
    release?.();
    const [a, b] = await Promise.all([first, second]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await get(base + "card.png")).status).toBe(200);
  });
  test("raster bounds are enforced and clipped drawing stays inside the canvas", async () => {
    expect(() => new IncidentRaster(0, 10, 0)).toThrow("ERR_ARTIFACT_SIZE");
    expect(() => new IncidentRaster(1201, 10, 0)).toThrow("ERR_ARTIFACT_SIZE");
    expect(() => new IncidentRaster(10, 631, 0)).toThrow("ERR_ARTIFACT_SIZE");
    const raster = new IncidentRaster(20, 10, 0xffffff);
    raster.rect(-5, -5, 100, 100, 0x000000);
    raster.line(-4, 20, 20, -4, 0xff0000);
    raster.text(-2, -2, "A?~", 1, 0x00ff00);
    raster.text(15, 5, "LONG", 2, 0x0000ff);
    expect(await raster.image().metadata()).toMatchObject({
      width: 20,
      height: 10,
    });
  });
  test("explicit audit write never overwrites a previous card", async () => {
    const dir = await mkdtemp(join(tmpdir(), "incident-artifacts-"));
    try {
      const target = await exportIncident("demo-1", [rich], dir);
      expect(await Bun.file(target).image().metadata()).toMatchObject({
        format: "png",
        width: 1200,
      });
      await expect(exportIncident("demo-1", [rich], dir)).rejects.toThrow();
      await expect(
        exportIncident(
          "../escape",
          [{ ...record, deliveryId: "../escape" }],
          dir,
        ),
      ).rejects.toThrow("ERR_INCIDENT_INVALID");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
