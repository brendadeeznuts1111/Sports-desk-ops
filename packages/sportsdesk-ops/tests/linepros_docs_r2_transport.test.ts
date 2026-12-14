import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import sourcesToml from "../../../design/linepros.sources.toml" with { type: "toml" };
import type { LineProsSourcesManifestToml } from "../../../design/linepros.sources.toml";
import { R2PreconditionFailedError } from "../../../lib/r2_s3_client.ts";
import {
  ingestLineProsLibraryToR2,
  LINEPROS_MANIFEST_KEY,
  REQUIRED_MANAGER_ANCHORS,
  type R2CasTransport,
} from "../src/catalog/linepros_docs_r2_ingest.ts";
import {
  createLineProsDocsR2Transport,
  createMemoryR2CasTransport,
  type LineProsS3Client,
} from "../src/catalog/linepros_docs_r2_transport.ts";

class FakeS3 implements LineProsS3Client {
  readonly objects = new Map<
    string,
    { etag: string; body: string | Uint8Array }
  >();
  lastChunkWrite: { key: string; type: string | undefined } | null = null;
  lastManifestWrite: {
    key: string;
    ifMatch: string | undefined;
    ifNoneMatch: string | undefined;
  } | null = null;
  private seq = 0;

  async headEtag(key: string): Promise<string | null> {
    return this.objects.get(key)?.etag ?? null;
  }

  file(key: string): { text(): Promise<string> } {
    return {
      text: async () => {
        const entry = this.objects.get(key);
        if (entry === undefined) throw new Error("missing object " + key);
        return typeof entry.body === "string"
          ? entry.body
          : new TextDecoder().decode(entry.body);
      },
    };
  }

  async write(
    key: string,
    data: Uint8Array | string,
    options?: { readonly type?: string },
  ): Promise<number> {
    const etag = '"obj-' + String(++this.seq) + '"';
    this.objects.set(key, {
      etag,
      body: typeof data === "string" ? data : new Uint8Array(data),
    });
    this.lastChunkWrite = { key, type: options?.type };
    return typeof data === "string" ? data.length : data.byteLength;
  }

  async writeWithMetadata(
    key: string,
    data: Uint8Array | string,
    options?: {
      readonly type?: string;
      readonly ifMatch?: string;
      readonly ifNoneMatch?: string;
    },
  ): Promise<number> {
    this.lastManifestWrite = {
      key,
      ifMatch: options?.ifMatch,
      ifNoneMatch: options?.ifNoneMatch,
    };
    const existing = this.objects.get(key);
    if (options?.ifNoneMatch === "*" && existing !== undefined) {
      throw new R2PreconditionFailedError(key);
    }
    if (options?.ifMatch !== undefined) {
      if (existing === undefined || existing.etag !== options.ifMatch) {
        throw new R2PreconditionFailedError(key);
      }
    }
    return this.write(key, data, options);
  }
}

function manifestBody(generationU32: number): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ generationU32 }));
}

describe("LinePros R2 transport adapter", () => {
  test("headManifest reads ETag and generation; unreadable bodies reject", async () => {
    const s3 = new FakeS3();
    const transport = createLineProsDocsR2Transport(s3);
    expect(await transport.headManifest(LINEPROS_MANIFEST_KEY)).toEqual({
      etag: null,
      generationU32: 0,
    });
    s3.objects.set(LINEPROS_MANIFEST_KEY, {
      etag: '"gen-7"',
      body: JSON.stringify({ generationU32: 7 }),
    });
    expect(await transport.headManifest(LINEPROS_MANIFEST_KEY)).toEqual({
      etag: '"gen-7"',
      generationU32: 7,
    });
    s3.objects.set(LINEPROS_MANIFEST_KEY, { etag: '"bad"', body: "not json" });
    await expect(transport.headManifest(LINEPROS_MANIFEST_KEY)).rejects.toThrow(
      /no readable generationU32/,
    );
    s3.objects.set(LINEPROS_MANIFEST_KEY, {
      etag: '"gen-7"',
      body: JSON.stringify({ generationU32: 7 }),
    });
    const realFile = s3.file.bind(s3);
    s3.file = () => ({
      text: async () => {
        throw new Error("transient GET failed");
      },
    });
    await expect(transport.headManifest(LINEPROS_MANIFEST_KEY)).rejects.toThrow(
      "transient GET failed",
    );
    s3.file = realFile;
    expect(await transport.headManifest(LINEPROS_MANIFEST_KEY)).toEqual({
      etag: '"gen-7"',
      generationU32: 7,
    });
  });

  test("first publish uses If-None-Match, updates use If-Match", async () => {
    const s3 = new FakeS3();
    const transport = createLineProsDocsR2Transport(s3);
    await transport.putChunk(
      "chunks/abc.bin",
      Uint8Array.of(1, 2, 3),
      "write-1",
    );
    expect(s3.lastChunkWrite).toEqual({
      key: "chunks/abc.bin",
      type: "application/octet-stream",
    });

    const first = await transport.putManifestCas(
      LINEPROS_MANIFEST_KEY,
      manifestBody(1),
      null,
      "idem-1",
      "write-1",
    );
    expect(s3.lastManifestWrite).toEqual({
      key: LINEPROS_MANIFEST_KEY,
      ifMatch: undefined,
      ifNoneMatch: "*",
    });
    expect(first.etag).toBe('"obj-2"');

    const second = await transport.putManifestCas(
      LINEPROS_MANIFEST_KEY,
      manifestBody(2),
      first.etag,
      "idem-2",
      "write-2",
    );
    expect(s3.lastManifestWrite?.ifMatch).toBe(first.etag);
    expect(second.etag).not.toBe(first.etag);
  });

  test("non-precondition errors containing 412 are not relabeled as CAS conflicts", async () => {
    const s3 = new FakeS3();
    const transport = createLineProsDocsR2Transport(s3);
    s3.writeWithMetadata = async () => {
      throw new Error("upload rejected: 4120 bytes over quota");
    };
    await expect(
      transport.putManifestCas(
        LINEPROS_MANIFEST_KEY,
        manifestBody(1),
        null,
        "i",
        "w",
      ),
    ).rejects.toThrow("4120 bytes over quota");
  });

  test("precondition failures surface as 412 errors the ingest retry loop recognizes", async () => {
    const s3 = new FakeS3();
    const transport = createLineProsDocsR2Transport(s3);
    s3.objects.set(LINEPROS_MANIFEST_KEY, {
      etag: '"gen-1"',
      body: manifestBody(1),
    });
    await expect(
      transport.putManifestCas(
        LINEPROS_MANIFEST_KEY,
        manifestBody(2),
        null,
        "idem",
        "w",
      ),
    ).rejects.toThrow(/412|PreconditionFailed/);
    await expect(
      transport.putManifestCas(
        LINEPROS_MANIFEST_KEY,
        manifestBody(2),
        '"stale"',
        "idem",
        "w",
      ),
    ).rejects.toThrow(/412|PreconditionFailed/);
  });
});

describe("LinePros memory transport and dry run", () => {
  test("mirrors CAS semantics and record chunks", async () => {
    const { transport, state } = createMemoryR2CasTransport();
    expect(await transport.headManifest(LINEPROS_MANIFEST_KEY)).toEqual({
      etag: null,
      generationU32: 0,
    });
    const first = await transport.putManifestCas(
      LINEPROS_MANIFEST_KEY,
      manifestBody(1),
      null,
      "idem-1",
      "w",
    );
    expect(state.generationU32).toBe(1);
    expect(await transport.headManifest(LINEPROS_MANIFEST_KEY)).toEqual({
      etag: first.etag,
      generationU32: 1,
    });
    await expect(
      transport.putManifestCas(
        LINEPROS_MANIFEST_KEY,
        manifestBody(2),
        null,
        "i",
        "w",
      ),
    ).rejects.toThrow(/412/);
    const second = await transport.putManifestCas(
      LINEPROS_MANIFEST_KEY,
      manifestBody(2),
      first.etag,
      "i",
      "w",
    );
    expect(state.generationU32).toBe(2);
    expect(second.etag).toBe('"mem-2"');
    await transport.putChunk("chunks/x.bin", Uint8Array.of(9), "write-2");
    expect(state.chunks.size).toBe(1);
  });

  test("ingests end-to-end against the memory transport", async () => {
    const manager = REQUIRED_MANAGER_ANCHORS.map(
      (id) => `<div id="${id}"><h2>${id}</h2><p>body ${id}</p></div>`,
    ).join("");
    const routes: Record<string, string> = {
      "https://docs.linepros.com/books/manager-tools-users-guide.html": manager,
      "https://docs.linepros.com/books/pam-manual-v2.html":
        '<div id="page-464"><h1>PAM</h1></div>',
      "https://docs.linepros.com/books/create-an-issue.html":
        '<div id="page-1"><h1>Issue</h1></div>',
    };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const body = routes[url];
      return new Response(body ?? "", {
        status: body === undefined ? 404 : 200,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch;
    const { transport, state } = createMemoryR2CasTransport();
    const manifest = await ingestLineProsLibraryToR2({
      transport,
      clock: { nowMs: () => 1797218000000 },
      versionTuple: ["sportsdesk-ops", "test", "2026-12-14"],
      bunLockSha256: "a".repeat(64),
      actor: "test",
      manifestConfig: {
        meta: { ...sourcesToml.meta, discover_additional_books: false },
        book: [...sourcesToml.book],
        anchor: [...sourcesToml.anchor],
      },
      fetchImpl,
    });
    expect(manifest.totalBooks).toBe(3);
    expect(manifest.totalSections).toBe(13);
    expect(manifest.generationU32).toBe(1);
    expect(state.chunks.size).toBe(manifest.chunkKeys.length);
    expect(state.manifestBytes).not.toBeNull();
    const stored = JSON.parse(
      new TextDecoder().decode(state.manifestBytes ?? new Uint8Array()),
    );
    expect(stored.payloadSha256).toBe(manifest.payloadSha256);
    expect(stored.unavailableBooks).toEqual([]);
  });
});

describe("LinePros ingest CLI", () => {
  const ROOT = resolve(import.meta.dir, "../../..");

  test("prints usage and rejects unknown flags without touching the network", () => {
    const help = Bun.spawnSync(
      ["bun", "run", "scripts/linepros_docs_ingest_cli.ts", "--help"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("linepros-docs");
    expect(help.stdout.toString()).toContain("linepros:docs:ingest");
    const bad = Bun.spawnSync(
      ["bun", "run", "scripts/linepros_docs_ingest_cli.ts", "--nope"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(bad.exitCode).toBe(2);
  });

  test("status without R2 credentials exits with the credential error", () => {
    const env = {
      ...Bun.env,
      R2_ACCESS_KEY_ID: "",
      R2_SECRET_ACCESS_KEY: "",
      CLOUDFLARE_ACCOUNT_ID: "",
      R2_ENDPOINT: "",
      CLOUDFLARE_R2_API_TOKEN: "",
      CLOUDFLARE_API_TOKEN: "",
    };
    const res = Bun.spawnSync(
      ["bun", "run", "scripts/linepros_docs_ingest_cli.ts", "status"],
      { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" },
    );
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("ERR_CF_R2_CREDENTIALS_MISSING");
  });
});

describe("skip-if-unchanged", () => {
  const manager = REQUIRED_MANAGER_ANCHORS.map(
    (id) => `<div id="${id}"><h2>${id}</h2><p>body</p></div>`,
  ).join("");

  test("adapter readManifest returns null for a missing key and the body when present", async () => {
    const s3 = new FakeS3();
    const transport = createLineProsDocsR2Transport(s3);
    const readManifest = transport.readManifest;
    if (readManifest === undefined)
      throw new Error("transport has no readManifest");
    expect(await readManifest(LINEPROS_MANIFEST_KEY)).toBeNull();
    s3.objects.set(LINEPROS_MANIFEST_KEY, {
      etag: '"e"',
      body: '{"payloadSha256":"abc"}',
    });
    expect(await readManifest(LINEPROS_MANIFEST_KEY)).toBe(
      '{"payloadSha256":"abc"}',
    );
  });

  test("a second identical ingest is a no-op; without the flag it publishes a new generation", async () => {
    const routes: Record<string, string> = {
      "https://docs.linepros.com/books/manager-tools-users-guide.html": manager,
      "https://docs.linepros.com/books/pam-manual-v2.html":
        '<div id="page-464"><h1>PAM</h1></div>',
      "https://docs.linepros.com/books/create-an-issue.html":
        '<div id="page-1"><h1>Issue</h1></div>',
    };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const body = routes[url];
      return new Response(body ?? "", {
        status: body === undefined ? 404 : 200,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch;
    const { transport, state } = createMemoryR2CasTransport();
    const base = {
      transport,
      clock: { nowMs: () => 1797218000000 },
      versionTuple: ["sportsdesk-ops", "test", "2026-12-14"] as const,
      bunLockSha256: "a".repeat(64),
      actor: "test",
      manifestConfig: {
        meta: { ...sourcesToml.meta, discover_additional_books: false },
        book: [...sourcesToml.book],
        anchor: [...sourcesToml.anchor],
      },
      fetchImpl,
    };
    const first = await ingestLineProsLibraryToR2({
      ...base,
      skipIfUnchanged: true,
    });
    expect(first.unchanged).toBeUndefined();
    expect(first.generationU32).toBe(1);
    const chunksAfterFirst = state.chunks.size;
    const bytesAfterFirst = state.manifestBytes;

    const second = await ingestLineProsLibraryToR2({
      ...base,
      skipIfUnchanged: true,
    });
    expect(second.unchanged).toBe(true);
    expect(second.generationU32).toBe(1);
    expect(state.chunks.size).toBe(chunksAfterFirst);
    expect(state.manifestBytes).toBe(bytesAfterFirst);

    const third = await ingestLineProsLibraryToR2(base);
    expect(third.unchanged).toBeUndefined();
    expect(third.generationU32).toBe(2);
  });
});

describe("skip identity covers provenance and manifest shape", () => {
  const RAW_TOML = readFileSync(
    resolve(import.meta.dir, "../../../design/linepros.sources.toml"),
    "utf8",
  );
  const manager = REQUIRED_MANAGER_ANCHORS.map(
    (id) => `<div id="${id}"><h2>${id}</h2><p>body</p></div>`,
  ).join("");
  const routes: Record<string, string> = {
    "https://docs.linepros.com/": "",
    "https://docs.linepros.com/books/manager-tools-users-guide.html": manager,
    "https://docs.linepros.com/books/pam-manual-v2.html":
      '<div id="page-464"><h1>PAM</h1></div>',
    "https://docs.linepros.com/books/create-an-issue.html":
      '<div id="page-1"><h1>Issue</h1></div>',
  };
  const fetchImpl = (async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const body = routes[url];
    return new Response(body ?? "", {
      status: body === undefined ? 404 : 200,
      headers: { "content-type": "text/html" },
    });
  }) as unknown as typeof fetch;
  const sha256 = (text: string) =>
    new Bun.CryptoHasher("sha256").update(text).digest("hex");

  function countingTransport(transport: R2CasTransport): {
    wrapped: R2CasTransport;
    chunkPuts: () => number;
    reset: () => void;
  } {
    let puts = 0;
    return {
      wrapped: {
        ...transport,
        async putChunk(key, bytes, writeId) {
          puts += 1;
          await transport.putChunk(key, bytes, writeId);
        },
      },
      chunkPuts: () => puts,
      reset: () => {
        puts = 0;
      },
    };
  }

  test("a TOML-only label change republishes provenance without re-uploading chunks", async () => {
    const rawB = RAW_TOML.replace(
      'label = "Weekly player reports"',
      'label = "Weekly player reports (v2)"',
    );
    expect(rawB).not.toBe(RAW_TOML);
    const configA = Bun.TOML.parse(RAW_TOML) as LineProsSourcesManifestToml;
    const configB = Bun.TOML.parse(rawB) as LineProsSourcesManifestToml;
    const { transport, state } = createMemoryR2CasTransport();
    const counter = countingTransport(transport);
    const base = {
      transport: counter.wrapped,
      clock: { nowMs: () => 1797218000000 },
      versionTuple: ["sportsdesk-ops", "commit-a", "2026-12-14"] as const,
      bunLockSha256: "a".repeat(64),
      actor: "test",
      fetchImpl,
      minDiscoveredBooks: 0,
      skipIfUnchanged: true,
    };

    const first = await ingestLineProsLibraryToR2({
      ...base,
      manifestConfig: configA,
      rawManifestText: RAW_TOML,
    });
    expect(first.unchanged).toBeUndefined();
    expect(first.generationU32).toBe(1);
    expect(first.sourcesTomlSha256).toBe(sha256(RAW_TOML));
    const chunksAfterFirst = state.chunks.size;
    expect(chunksAfterFirst).toBe(first.chunkKeys.length);

    counter.reset();
    const second = await ingestLineProsLibraryToR2({
      ...base,
      manifestConfig: configB,
      rawManifestText: rawB,
    });
    expect(second.unchanged).toBeUndefined();
    expect(second.generationU32).toBe(2);
    expect(second.payloadSha256).toBe(first.payloadSha256);
    expect(second.chunkKeys).toEqual(first.chunkKeys);
    expect(second.sourcesTomlSha256).toBe(sha256(rawB));
    expect(second.sourcesTomlSha256).not.toBe(first.sourcesTomlSha256);
    expect(counter.chunkPuts()).toBe(0);
    expect(state.chunks.size).toBe(chunksAfterFirst);

    counter.reset();
    const third = await ingestLineProsLibraryToR2({
      ...base,
      manifestConfig: configB,
      rawManifestText: rawB,
    });
    expect(third.unchanged).toBe(true);
    expect(third.generationU32).toBe(2);

    // A new commit changes manifest identity too, but the unchanged payload still reuses chunks.
    counter.reset();
    const fourth = await ingestLineProsLibraryToR2({
      ...base,
      versionTuple: ["sportsdesk-ops", "commit-b", "2026-12-14"],
      manifestConfig: configB,
      rawManifestText: rawB,
    });
    expect(fourth.unchanged).toBeUndefined();
    expect(fourth.generationU32).toBe(3);
    expect(fourth.chunkKeys).toEqual(first.chunkKeys);
    expect(counter.chunkPuts()).toBe(0);

    // A run date change alone does not force a republish.
    const fifth = await ingestLineProsLibraryToR2({
      ...base,
      versionTuple: ["sportsdesk-ops", "commit-b", "2026-12-15"],
      manifestConfig: configB,
      rawManifestText: rawB,
    });
    expect(fifth.unchanged).toBe(true);
    expect(fifth.generationU32).toBe(3);
  });

  test("a corrupt or partial existing manifest is republished instead of skipped", async () => {
    const config = Bun.TOML.parse(RAW_TOML) as LineProsSourcesManifestToml;
    const { transport, state } = createMemoryR2CasTransport();
    const base = {
      transport,
      clock: { nowMs: () => 1797218000000 },
      versionTuple: ["sportsdesk-ops", "commit-a", "2026-12-14"] as const,
      bunLockSha256: "a".repeat(64),
      actor: "test",
      fetchImpl,
      minDiscoveredBooks: 0,
      skipIfUnchanged: true,
    };
    const first = await ingestLineProsLibraryToR2({
      ...base,
      manifestConfig: config,
      rawManifestText: RAW_TOML,
    });
    expect(first.generationU32).toBe(1);
    const parsed = JSON.parse(
      new TextDecoder().decode(state.manifestBytes ?? new Uint8Array()),
    ) as Record<string, unknown>;
    delete parsed.chunkKeys;
    delete parsed.sections;
    state.manifestBytes = new TextEncoder().encode(JSON.stringify(parsed));

    const second = await ingestLineProsLibraryToR2({
      ...base,
      manifestConfig: config,
      rawManifestText: RAW_TOML,
    });
    expect(second.unchanged).toBeUndefined();
    expect(second.generationU32).toBe(2);
    expect(second.chunkKeys.length).toBeGreaterThan(0);
    expect(second.sections.length).toBeGreaterThan(0);
    expect(second.payloadSha256).toBe(first.payloadSha256);
  });
});

describe("LinePros ingest CLI flags", () => {
  const ROOT = resolve(import.meta.dir, "../../..");
  const runCli = (args: readonly string[]) =>
    Bun.spawnSync(
      ["bun", "run", "scripts/linepros_docs_ingest_cli.ts", ...args],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );

  test("help lists the policy flags", () => {
    const help = runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    const text = help.stdout.toString();
    expect(text).toContain("--force");
    expect(text).toContain("--min-discovered-books");
    expect(text).toContain("--allow-discovery-failure");
  });

  test("rejects invalid --min-discovered-books values and ingest-only flags on status", () => {
    for (const args of [
      ["--min-discovered-books"],
      ["--min-discovered-books", "abc"],
      ["--min-discovered-books", "-1"],
      ["--min-discovered-books", "1.5"],
    ]) {
      const res = runCli(args);
      expect(res.exitCode).toBe(2);
      expect(res.stderr.toString()).toContain("--min-discovered-books");
    }
    const status = runCli(["status", "--force"]);
    expect(status.exitCode).toBe(2);
    expect(status.stderr.toString()).toContain("only apply to ingest");
  });
});
