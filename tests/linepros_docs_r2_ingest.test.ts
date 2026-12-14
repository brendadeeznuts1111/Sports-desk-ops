/**
 * @file tests/linepros_docs_r2_ingest.test.ts
 * @description LinePros docs ingest against a trimmed Manager Tools fixture.
 * Fetch is mocked. No R2 binding and no network.
 */

import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../lib/shared_primitives.ts";
import {
  ERR_CF_CAS_CONFLICT,
  ERR_LP_AUTH_REDIRECT,
  ERR_LP_CHARSET,
  ERR_LP_CONTENT_TYPE,
  ERR_LP_DUPLICATE_ANCHOR,
  ERR_LP_EMPTY_PAYLOAD,
  ERR_LP_EMPTY_TITLE,
  ERR_LP_FETCH_FAILED,
  ERR_LP_GENERATION_RANGE,
  ERR_LP_HTML_STRUCTURE,
  ERR_LP_MANIFEST_CORRUPT,
  ERR_LP_MISSING_REQUIRED_ANCHOR,
  ERR_LP_OPTION_INVALID,
  ERR_LP_OVERSIZE,
  ERR_LP_PARSE_EMPTY,
  ERR_LP_TIMEOUT,
  ERR_LP_TOML_INVALID,
  ERR_LP_WEAK_ETAG,
  LINEPROS_DOCS_CAS_MAX_RETRIES,
  LINEPROS_DOCS_CHUNK_BYTES,
  LINEPROS_DOCS_FETCH_TIMEOUT_MS,
  LINEPROS_DOCS_MANIFEST_KEY,
  LINEPROS_DOCS_MAX_HTML_BYTES,
  LINEPROS_SOURCES,
  LineprosDocsIngest,
  LineprosDocsIngestError,
  LineprosHtmlSections,
  LineprosSourceManifest,
  type LineprosBookSpec,
  type LineprosDocsFetch,
  type LineprosDocsPublishOptions,
  type LineprosDocsR2Transport,
} from "../packages/sportsdesk-ops/src/catalog/linepros_docs_r2_ingest.ts";

const FIXTURE_URL = new URL(
  "./fixtures/linepros/manager-tools-users-guide.required.html",
  import.meta.url,
);
const FIXTURE = await Bun.file(FIXTURE_URL).text();
const NOW = Date.parse("2026-12-14T00:00:00.000Z");

const REQUIRED: readonly (readonly [string, string, string])[] = [
  ["chapter-33", "player_profiles_and_limits", "Player, Profiles and Limits"],
  ["page-146", "global_blocking", "Global Blocking"],
  [
    "page-147",
    "detailed_market_and_event_limits",
    "How to set detailed limits: Show Profile Details",
  ],
  ["page-156", "vigorish_and_pricing", "Vigorish"],
  [
    "page-157",
    "sub_agent_profile_propagation",
    "How to Apply Vigs or Profile Changes to Sub-Agents",
  ],
  ["page-161", "bulk_profile_changes", "How to apply massive profile changes"],
  [
    "page-311",
    "last_bets_wager_profile_lookup",
    "How to View the Profile Used for a Wager in the Last Bets Dashboard",
  ],
  ["page-453", "player_reports", "Player Report"],
  ["page-454", "bot_detection_reports", "Bot Report"],
  ["page-455", "bettor_reports", "Bettor Report"],
  ["page-456", "weekly_player_reports", "Weekly Players Report"],
];

const SORTED_ANCHORS = [
  "chapter-33",
  "page-146",
  "page-147",
  "page-156",
  "page-157",
  "page-161",
  "page-311",
  "page-453",
  "page-454",
  "page-455",
  "page-456",
];

function book(slug: string): LineprosBookSpec {
  const found = LINEPROS_SOURCES.books.find((entry) => entry.slug === slug);
  if (found === undefined) throw new Error(`missing book ${slug}`);
  return found;
}

function htmlResponse(body: string | ReadableStream<Uint8Array>): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

const PAM_HTML =
  '<!doctype html><html><head><title>PAM</title></head><body><h1 id="page-464">PAM overview</h1><p>Synthetic stand-in for the required PAM book.</p></body></html>';
const ISSUE_HTML =
  '<!doctype html><html><head><title>Create an issue</title></head><body><h1 id="page-67">Create an issue</h1><p>Synthetic stand-in for the required issue book.</p></body></html>';

function routesFor(managerHtml: string): Map<string, () => Response> {
  return new Map<string, () => Response>([
    [book("manager-tools-users-guide").url, () => htmlResponse(managerHtml)],
    [book("pam-manual-v2").url, () => htmlResponse(PAM_HTML)],
    [book("create-an-issue").url, () => htmlResponse(ISSUE_HTML)],
  ]);
}

interface ManifestCall {
  readonly key: string;
  readonly body: Uint8Array;
  readonly ifMatchEtag: string | null;
  readonly idempotencyKey: string;
  readonly writeId: string;
}

interface ChunkCall {
  readonly key: string;
  readonly bytes: Uint8Array;
  readonly writeId: string;
}

function preconditionFailed(): Error {
  const error = new Error("R2 PUT manifest precondition failed (412)");
  error.name = "R2PreconditionFailedError";
  return Object.assign(error, { status: 412 });
}

function createTransport(
  fail: "none" | "once" | "always" | "status500" = "none",
): {
  readonly transport: LineprosDocsR2Transport;
  readonly chunks: ChunkCall[];
  readonly manifests: ManifestCall[];
} {
  const chunks: ChunkCall[] = [];
  const manifests: ManifestCall[] = [];
  const transport: LineprosDocsR2Transport = {
    headManifest: async () => ({ etag: null, body: null }),
    putChunk: async (key, bytes, writeId) => {
      chunks.push({ key, bytes: bytes.slice(), writeId });
    },
    putManifestCas: async (key, body, ifMatchEtag, idempotencyKey, writeId) => {
      manifests.push({
        key,
        body: body.slice(),
        ifMatchEtag,
        idempotencyKey,
        writeId,
      });
      if (fail === "status500") {
        const error = new Error(
          "upstream said 412 in a log line but the status is 500",
        );
        throw Object.assign(error, { status: 500 });
      }
      if (fail === "always" || (fail === "once" && manifests.length === 1)) {
        throw preconditionFailed();
      }
      return { etag: '"etag-1"' };
    },
  };
  return { transport, chunks, manifests };
}

function publish(
  managerHtml: string,
  transport: LineprosDocsR2Transport,
  extra?: Omit<LineprosDocsPublishOptions, "transport" | "fetchImpl">,
  routes: Map<string, () => Response> = routesFor(managerHtml),
): ReturnType<typeof LineprosDocsIngest.publish> {
  const fetchImpl: LineprosDocsFetch = async (input) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const handler = routes.get(url);
    if (handler === undefined) {
      throw new Error(`unexpected fetch ${url}`);
    }
    return handler();
  };
  return LineprosDocsIngest.publish({
    transport,
    fetchImpl,
    nowMs: () => NOW,
    casWrite: "write-1",
    ...extra,
  });
}

describe("LinePros source manifest", () => {
  test("pins the three books, the 16 MiB cap, and the file SHA-256", async () => {
    expect(LINEPROS_DOCS_MAX_HTML_BYTES).toBe(16 * 1024 * 1024);
    expect(LINEPROS_DOCS_FETCH_TIMEOUT_MS).toBe(60_000);
    expect(LINEPROS_DOCS_CHUNK_BYTES).toBe(65_536);
    expect(LINEPROS_DOCS_CAS_MAX_RETRIES).toBe(3);
    expect(LINEPROS_DOCS_MANIFEST_KEY).toBe("manifests/linepros-docs/latest");
    expect(LINEPROS_SOURCES.discoverLibrary).toBe(false);
    expect(LINEPROS_SOURCES.fetch.maxHtmlBytes).toBeGreaterThan(7_533_278);
    expect(LINEPROS_SOURCES.books.map((entry) => entry.slug)).toEqual([
      "manager-tools-users-guide",
      "pam-manual-v2",
      "create-an-issue",
    ]);
    expect(LINEPROS_SOURCES.books.map((entry) => entry.group)).toEqual([
      "GSLIVE",
      "GSLIVE",
      "OPS",
    ]);
    const fileBytes = await Bun.file(
      new URL("../design/linepros.sources.toml", import.meta.url),
    ).bytes();
    expect(LINEPROS_SOURCES.sourceManifestSha256).toBe(sha256Hex(fileBytes));
    expect(
      book("manager-tools-users-guide").anchors.map((anchor) => anchor.role),
    ).toEqual(REQUIRED.map((row) => row[1]));
    expect(
      book("manager-tools-users-guide").anchors.every(
        (anchor) => anchor.subsystem === undefined,
      ),
    ).toBe(true);
  });

  test("rejects a subsystem path that is not a file in this repo", () => {
    expect(() =>
      LineprosSourceManifest.parse({
        library_url: "https://docs.linepros.com/",
        discover_library: false,
        fetch: { max_html_bytes: 16 * 1024 * 1024, timeout_ms: 60_000 },
        publish: {
          manifest_key: "manifests/linepros-docs/latest",
          chunk_bytes: 65_536,
          cas_max_retries: 3,
        },
        books: [
          {
            slug: "create-an-issue",
            group: "OPS",
            url: "https://docs.linepros.com/books/create-an-issue.html",
            anchors: [
              {
                id: "page-67",
                role: "issue_intake",
                subsystem: "lib/not-a-real-module.ts",
              },
            ],
          },
        ],
      }),
    ).toThrow(ERR_LP_TOML_INVALID);
  });

  test("accepts a subsystem only when the file exists", () => {
    const parsed = LineprosSourceManifest.parse({
      library_url: "https://docs.linepros.com/",
      discover_library: false,
      fetch: { max_html_bytes: 16 * 1024 * 1024, timeout_ms: 60_000 },
      publish: {
        manifest_key: "manifests/linepros-docs/latest",
        chunk_bytes: 65_536,
        cas_max_retries: 3,
      },
      books: [
        {
          slug: "create-an-issue",
          group: "OPS",
          url: "https://docs.linepros.com/books/create-an-issue.html",
          anchors: [
            {
              id: "page-67",
              role: "issue_intake",
              subsystem: "lib/shared_primitives.ts",
            },
          ],
        },
      ],
    });
    expect(parsed.books[0]?.anchors[0]?.subsystem).toBe(
      "lib/shared_primitives.ts",
    );
  });
});

describe("LinePros section extract", () => {
  test("reads the 11 fixture headings and sorts ids numerically at publish time", () => {
    const extracted = LineprosHtmlSections.extract(
      FIXTURE,
      book("manager-tools-users-guide"),
    );
    expect(extracted.map((section) => section.anchor)).toEqual([
      "chapter-33",
      "page-146",
      "page-147",
      "page-156",
      "page-161",
      "page-157",
      "page-311",
      "page-453",
      "page-454",
      "page-455",
      "page-456",
    ]);
    for (const [anchor, role, title] of REQUIRED) {
      const section = extracted.find((entry) => entry.anchor === anchor);
      expect(section?.title).toBe(title);
      expect(section?.role).toBe(role);
      expect(section?.subsystem).toBeUndefined();
    }
  });

  test("keeps an unlisted anchor and fails closed when a required one is missing", () => {
    const notes: LineprosBookSpec = {
      slug: "notes",
      group: "OPS",
      url: "https://docs.linepros.com/books/notes.html",
      anchors: [{ id: "page-1", role: "needed_role" }],
    };
    const extracted = LineprosHtmlSections.extract(
      '<h1 id="page-2">Extra</h1><p>Extra body</p><h1 id="page-1">Needed</h1><p>Needed body</p>',
      notes,
    );
    expect(extracted.map((section) => section.anchor)).toEqual([
      "page-2",
      "page-1",
    ]);
    expect(extracted[0]?.role).toBeUndefined();
    expect(extracted[1]?.role).toBe("needed_role");

    expect(() =>
      LineprosHtmlSections.extract(
        FIXTURE.replace('id="page-456"', 'id="dropped-456"'),
        book("manager-tools-users-guide"),
      ),
    ).toThrow(ERR_LP_MISSING_REQUIRED_ANCHOR);
  });

  test("a book with no chapter or page anchors is ERR_LP_PARSE_EMPTY", () => {
    const notes: LineprosBookSpec = {
      slug: "notes",
      group: "OPS",
      url: "https://docs.linepros.com/books/notes.html",
      anchors: [],
    };
    const error = (() => {
      try {
        LineprosHtmlSections.extract(
          "<html><head><title>Desk notes</title></head><body><p>Hello</p></body></html>",
          notes,
        );
        return undefined;
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(LineprosDocsIngestError);
    expect(error).toMatchObject({
      code: ERR_LP_PARSE_EMPTY,
      book: "notes",
      url: "https://docs.linepros.com/books/notes.html",
    });
  });
});

describe("LinePros docs publish", () => {
  test("publishes the 11 sections, content-addressed chunks, and generation 1", async () => {
    const harness = createTransport();
    const delays: number[] = [];
    const result = await publish(FIXTURE, harness.transport, {
      chunkBytes: 4_096,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
      randomUnit: () => 0.5,
    });

    const manager = result.sections.filter(
      (section) => section.book === "manager-tools-users-guide",
    );
    expect(manager.map((section) => section.anchor)).toEqual(SORTED_ANCHORS);
    expect(manager.map((section) => section.key)).toEqual(
      SORTED_ANCHORS.map((anchor) => `manager-tools-users-guide:${anchor}`),
    );
    for (const [anchor, role, title] of REQUIRED) {
      const section = manager.find((entry) => entry.anchor === anchor);
      expect(section?.role).toBe(role);
      expect(section?.title).toBe(title);
      expect(section?.subsystem).toBeUndefined();
      expect(section?.markdown.startsWith("---\n")).toBe(true);
      expect(section?.markdown).toContain(`role: "${role}"`);
      expect(section?.markdown).toContain(`title: "${title}"`);
      expect(section?.markdown).toContain(
        `source_url: "https://docs.linepros.com/books/manager-tools-users-guide.html#${anchor}"`,
      );
      if (section === undefined) throw new Error(`missing section ${anchor}`);
      expect(section.markdown).toContain(
        `source_sha256: "${section.sourceSha256}"`,
      );
      expect(section?.markdown).not.toContain("subsystem:");
      expect(section?.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    }
    const blocking = manager.find((section) => section.anchor === "page-146");
    expect(blocking?.markdown).toContain("Blocked Sports");
    expect(blocking?.markdown).toContain("navigate to the Blocked Sports tab");
    const profiles = manager.find((section) => section.anchor === "chapter-33");
    expect(profiles?.markdown).toContain("limits based on sport and market");

    expect(result.generationU32).toBe(1);
    expect(result.etag).toBe('"etag-1"');
    expect(result.manifestKey).toBe(LINEPROS_DOCS_MANIFEST_KEY);
    expect(result.casWrite).toBe("write-1");
    expect(result.discoveredBooks).toEqual([]);
    expect(result.sourceManifestSha256).toBe(
      LINEPROS_SOURCES.sourceManifestSha256,
    );
    expect(delays).toEqual([]);
    expect(harness.manifests).toHaveLength(1);
    expect(harness.manifests[0]?.ifMatchEtag).toBeNull();
    expect(harness.manifests[0]?.key).toBe(LINEPROS_DOCS_MANIFEST_KEY);
    expect(harness.manifests[0]?.idempotencyKey).toBe(
      sha256Hex(harness.manifests[0]?.body ?? new Uint8Array()),
    );

    const manifest = JSON.parse(
      new TextDecoder().decode(harness.manifests[0]?.body),
    ) as {
      generation_u32: number;
      source_manifest_sha256: string;
      written_at: string;
      chunk_bytes: number;
      chunk_keys: readonly string[];
      discovered_books: unknown[];
      books: { slug: string; sections: { anchor: string; role?: string }[] }[];
    };
    expect(manifest.generation_u32).toBe(1);
    expect(manifest.source_manifest_sha256).toBe(result.sourceManifestSha256);
    expect(manifest.written_at).toBe("2026-12-14T00:00:00.000Z");
    expect(manifest.chunk_bytes).toBe(4_096);
    expect(manifest.discovered_books).toEqual([]);
    expect(manifest.chunk_keys).toEqual(result.chunkKeys);
    expect(
      manifest.books
        .find((entry) => entry.slug === "manager-tools-users-guide")
        ?.sections.map((section) => section.anchor),
    ).toEqual(SORTED_ANCHORS);

    expect(harness.chunks.length).toBeGreaterThan(1);
    const byKey = new Map(
      harness.chunks.map((chunk) => [chunk.key, chunk.bytes]),
    );
    const ordered: Uint8Array[] = [];
    let payloadBytes = 0;
    for (const key of result.chunkKeys) {
      const bytes = byKey.get(key);
      expect(bytes).toBeDefined();
      if (bytes === undefined) continue;
      expect(key).toBe(`chunks/${sha256Hex(bytes)}.bin`);
      expect(bytes.byteLength).toBeLessThanOrEqual(4_096);
      expect(bytes.byteLength).toBeGreaterThan(0);
      ordered.push(bytes);
      payloadBytes += bytes.byteLength;
    }
    const joined = new Uint8Array(payloadBytes);
    let offset = 0;
    for (const slice of ordered) {
      joined.set(slice, offset);
      offset += slice.byteLength;
    }
    const expected = new TextEncoder().encode(
      result.sections.map((section) => section.markdown).join(""),
    );
    expect(joined).toEqual(expected);
    expect(result.payloadSha256).toBe(sha256Hex(joined));
    expect(harness.chunks.every((chunk) => chunk.writeId === "write-1")).toBe(
      true,
    );
  });

  test("does not publish when a required anchor is missing", async () => {
    const harness = createTransport();
    const error = await publish(
      FIXTURE.replace('id="page-311"', 'id="dropped-311"'),
      harness.transport,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LineprosDocsIngestError);
    expect(error).toMatchObject({
      code: ERR_LP_MISSING_REQUIRED_ANCHOR,
      anchor: "page-311",
      book: "manager-tools-users-guide",
    });
    expect(harness.chunks).toHaveLength(0);
    expect(harness.manifests).toHaveLength(0);
  });

  test("aborts an oversized body while it is still streaming", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 8) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(100));
      },
    });
    const harness = createTransport();
    const urls: string[] = [];
    const fetchImpl: LineprosDocsFetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      urls.push(url);
      if (url !== book("manager-tools-users-guide").url) {
        throw new Error(`unexpected fetch ${url}`);
      }
      return htmlResponse(stream);
    };
    const error = await LineprosDocsIngest.publish({
      transport: harness.transport,
      fetchImpl,
      maxHtmlBytes: 32,
      nowMs: () => NOW,
      casWrite: "write-1",
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: ERR_LP_OVERSIZE,
      url: book("manager-tools-users-guide").url,
      bytes: 100,
    });
    // The runtime may prefetch one extra chunk while the reader cancels.
    // Buffering the rest of the body would pull all 8 chunks.
    expect(pulls).toBeGreaterThan(0);
    expect(pulls).toBeLessThan(4);
    expect(urls).toEqual([book("manager-tools-users-guide").url]);
    expect(harness.chunks).toHaveLength(0);
    expect(harness.manifests).toHaveLength(0);
  });

  test("the deadline covers the body read, not only the headers", async () => {
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await Bun.sleep(300);
        controller.enqueue(
          new TextEncoder().encode('<h1 id="page-1">Late</h1>'),
        );
        controller.close();
      },
    });
    const harness = createTransport();
    const fetchImpl: LineprosDocsFetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url !== book("manager-tools-users-guide").url) {
        throw new Error(`unexpected fetch ${url}`);
      }
      return htmlResponse(stream);
    };
    const pending = LineprosDocsIngest.publish({
      transport: harness.transport,
      fetchImpl,
      timeoutMs: 40,
      nowMs: () => NOW,
      casWrite: "write-1",
    });
    const raced = await Promise.race([
      pending.then(
        () => "resolved",
        (error: unknown) => error,
      ),
      Bun.sleep(200).then(() => "hung"),
    ]);
    expect(raced).toMatchObject({
      code: ERR_LP_TIMEOUT,
      url: book("manager-tools-users-guide").url,
    });
    expect(harness.manifests).toHaveLength(0);
  });

  test("a non-412 transport error is not retried or relabeled as a CAS conflict", async () => {
    const harness = createTransport("status500");
    const delays: number[] = [];
    const error = await publish(FIXTURE, harness.transport, {
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(LineprosDocsIngestError);
    expect((error as Error).message).toContain("status is 500");
    expect(harness.manifests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  test("a 412 is retried with full jitter and then commits", async () => {
    const harness = createTransport("once");
    const delays: number[] = [];
    const result = await publish(FIXTURE, harness.transport, {
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
      randomUnit: () => 0.5,
    });
    expect(result.generationU32).toBe(1);
    expect(harness.manifests).toHaveLength(2);
    expect(delays).toEqual([LineprosDocsIngest.fullJitterDelayMs(0, 0.5)]);
    expect(harness.manifests[0]?.idempotencyKey).toBe(
      harness.manifests[1]?.idempotencyKey,
    );
    expect(harness.manifests[0]?.ifMatchEtag).toBeNull();
    expect(harness.manifests[1]?.ifMatchEtag).toBeNull();
  });

  test("412 retries stop after the configured maximum", async () => {
    const harness = createTransport("always");
    const units = [0.25, 0.5, 0.75, 1];
    let draw = 0;
    const delays: number[] = [];
    const error = await publish(FIXTURE, harness.transport, {
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
      randomUnit: () => units[draw++] ?? 0,
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: ERR_CF_CAS_CONFLICT, status: 412 });
    expect(harness.manifests).toHaveLength(1 + LINEPROS_DOCS_CAS_MAX_RETRIES);
    expect(delays).toEqual([
      LineprosDocsIngest.fullJitterDelayMs(0, 0.25),
      LineprosDocsIngest.fullJitterDelayMs(1, 0.5),
      LineprosDocsIngest.fullJitterDelayMs(2, 0.75),
    ]);
    expect(draw).toBe(3);
  });

  test("generation is a u32 read from the current manifest", async () => {
    let stored: { etag: string; body: Uint8Array } | null = null;
    const ifMatch: (string | null)[] = [];
    const transport: LineprosDocsR2Transport = {
      headManifest: async () =>
        stored === null
          ? { etag: null, body: null }
          : { etag: stored.etag, body: stored.body },
      putChunk: async () => undefined,
      putManifestCas: async (_key, body, ifMatchEtag) => {
        ifMatch.push(ifMatchEtag);
        const etag = stored === null ? '"etag-1"' : '"etag-2"';
        stored = { etag, body: body.slice() };
        return { etag };
      },
    };
    const first = await publish(FIXTURE, transport, { chunkBytes: 65_536 });
    const second = await publish(FIXTURE, transport, { chunkBytes: 65_536 });
    expect(first.generationU32).toBe(1);
    expect(second.generationU32).toBe(2);
    expect(ifMatch).toEqual([null, '"etag-1"']);

    const overflow: LineprosDocsR2Transport = {
      headManifest: async () => ({
        etag: '"full"',
        body: new TextEncoder().encode(
          `${JSON.stringify({ generation_u32: 4_294_967_295 })}\n`,
        ),
      }),
      putChunk: async () => undefined,
      putManifestCas: async () => {
        throw new Error("must not write");
      },
    };
    const error = await publish(FIXTURE, overflow).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ code: ERR_LP_GENERATION_RANGE });
  });

  test("full jitter stays inside the exponential ceiling and the cap", () => {
    expect(LineprosDocsIngest.fullJitterDelayMs(0, 0)).toBe(0);
    expect(LineprosDocsIngest.fullJitterDelayMs(0, 0.5)).toBe(25);
    expect(LineprosDocsIngest.fullJitterDelayMs(2, 0.5)).toBe(100);
    expect(LineprosDocsIngest.fullJitterDelayMs(8, 0.5)).toBe(500);
    expect(LineprosDocsIngest.CAS_BACKOFF_BASE_MS).toBe(50);
    expect(LineprosDocsIngest.CAS_BACKOFF_CAP_MS).toBe(1_000);
  });

  test("discovery records other books and does not fetch them", async () => {
    const harness = createTransport();
    const urls: string[] = [];
    const routes = routesFor(FIXTURE);
    routes.set(LINEPROS_SOURCES.libraryUrl, () =>
      htmlResponse(
        [
          '<a href="/books/api-error-codes.html" class="grid-card">API</a>',
          '<a href="/manager-tools-users-guide" class="grid-card">Manager</a>',
          '<a href="/no-anchors-handbook" class="grid-card">Handbook</a>',
          '<a href="https://example.com/books/elsewhere.html" class="grid-card">Else</a>',
        ].join(""),
      ),
    );
    const fetchImpl: LineprosDocsFetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      urls.push(url);
      const handler = routes.get(url);
      if (handler === undefined) throw new Error(`unexpected fetch ${url}`);
      return handler();
    };
    const result = await LineprosDocsIngest.publish({
      transport: harness.transport,
      fetchImpl,
      discoverLibrary: true,
      nowMs: () => NOW,
      casWrite: "write-1",
      chunkBytes: 65_536,
    });
    expect(result.discoveredBooks).toEqual([
      {
        slug: "api-error-codes",
        url: "https://docs.linepros.com/books/api-error-codes.html",
      },
      {
        slug: "elsewhere",
        url: "https://example.com/books/elsewhere.html",
      },
      {
        slug: "no-anchors-handbook",
        url: "https://docs.linepros.com/no-anchors-handbook",
      },
    ]);
    expect(urls).toEqual([
      book("manager-tools-users-guide").url,
      book("pam-manual-v2").url,
      book("create-an-issue").url,
      LINEPROS_SOURCES.libraryUrl,
    ]);
    expect(urls).not.toContain("https://docs.linepros.com/no-anchors-handbook");
  });
});

const NOTES_BOOK: LineprosBookSpec = {
  slug: "notes",
  group: "OPS",
  url: "https://docs.linepros.com/books/notes.html",
  anchors: [{ id: "page-1", role: "needed_role" }],
};

function managerFetch(response: Response): LineprosDocsFetch {
  return async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url !== book("manager-tools-users-guide").url) {
      throw new Error(`unexpected fetch ${url}`);
    }
    return response;
  };
}

async function catchError(run: () => unknown): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (caught) {
    return caught;
  }
}

describe("LinePros error codes", () => {
  test("ERR_LP_FETCH_FAILED", async () => {
    const harness = createTransport();
    const error = await catchError(() =>
      LineprosDocsIngest.publish({
        transport: harness.transport,
        fetchImpl: managerFetch(
          new Response("missing", {
            status: 404,
            headers: { "content-type": "text/html" },
          }),
        ),
        nowMs: () => NOW,
        casWrite: "write-1",
      }),
    );
    expect(error).toMatchObject({
      code: ERR_LP_FETCH_FAILED,
      status: 404,
      url: book("manager-tools-users-guide").url,
      book: "manager-tools-users-guide",
    });
  });

  test("ERR_LP_CONTENT_TYPE", async () => {
    const harness = createTransport();
    const error = await catchError(() =>
      LineprosDocsIngest.publish({
        transport: harness.transport,
        fetchImpl: managerFetch(
          new Response('<h1 id="page-1">Nope</h1>', {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
        nowMs: () => NOW,
        casWrite: "write-1",
      }),
    );
    expect(error).toMatchObject({
      code: ERR_LP_CONTENT_TYPE,
      status: 200,
      url: book("manager-tools-users-guide").url,
    });
  });

  test("ERR_LP_AUTH_REDIRECT", async () => {
    const login =
      '<html><body><form action="/login"><input type="password" name="password"></form></body></html>';
    const harness = createTransport();
    const formError = await catchError(() =>
      LineprosDocsIngest.publish({
        transport: harness.transport,
        fetchImpl: managerFetch(
          new Response(login, {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        ),
        nowMs: () => NOW,
        casWrite: "write-1",
      }),
    );
    expect(formError).toMatchObject({
      code: ERR_LP_AUTH_REDIRECT,
      book: "manager-tools-users-guide",
      url: book("manager-tools-users-guide").url,
      bytes: new TextEncoder().encode(login).byteLength,
    });

    const redirectError = await catchError(() =>
      LineprosDocsIngest.publish({
        transport: harness.transport,
        fetchImpl: managerFetch(
          new Response(null, {
            status: 302,
            headers: { location: "https://docs.linepros.com/login" },
          }),
        ),
        nowMs: () => NOW,
        casWrite: "write-1",
      }),
    );
    expect(redirectError).toMatchObject({
      code: ERR_LP_AUTH_REDIRECT,
      status: 302,
      url: book("manager-tools-users-guide").url,
    });
    expect(redirectError).not.toMatchObject({ code: ERR_LP_FETCH_FAILED });
  });

  test("ERR_LP_OVERSIZE", async () => {
    const harness = createTransport();
    const error = await catchError(() =>
      LineprosDocsIngest.publish({
        transport: harness.transport,
        fetchImpl: managerFetch(
          new Response(new Uint8Array(80), {
            status: 200,
            headers: {
              "content-type": "text/html",
              "content-length": "80",
            },
          }),
        ),
        maxHtmlBytes: 32,
        nowMs: () => NOW,
        casWrite: "write-1",
      }),
    );
    expect(error).toMatchObject({
      code: ERR_LP_OVERSIZE,
      bytes: 80,
      url: book("manager-tools-users-guide").url,
    });
  });

  test("ERR_LP_PARSE_EMPTY", () => {
    let error: unknown;
    try {
      LineprosHtmlSections.extract("<p>No headings</p>", {
        ...NOTES_BOOK,
        anchors: [],
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: ERR_LP_PARSE_EMPTY,
      book: "notes",
      url: NOTES_BOOK.url,
    });
  });

  test("ERR_LP_MISSING_REQUIRED_ANCHOR", () => {
    let error: unknown;
    try {
      LineprosHtmlSections.extract('<h1 id="page-9">Other</h1>', NOTES_BOOK);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: ERR_LP_MISSING_REQUIRED_ANCHOR,
      book: "notes",
      anchor: "page-1",
      url: NOTES_BOOK.url,
    });
  });

  test("ERR_CF_CAS_CONFLICT", async () => {
    const harness = createTransport("always");
    const error = await catchError(() =>
      publish(FIXTURE, harness.transport, {
        casMaxRetries: 0,
        sleep: async () => undefined,
      }),
    );
    expect(error).toMatchObject({ code: ERR_CF_CAS_CONFLICT, status: 412 });
    expect(harness.manifests).toHaveLength(1);
  });

  test("ERR_LP_TIMEOUT", async () => {
    const harness = createTransport();
    const error = await catchError(() =>
      LineprosDocsIngest.publish({
        transport: harness.transport,
        fetchImpl: managerFetch(
          new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                await Bun.sleep(300);
                controller.enqueue(new Uint8Array([60]));
                controller.close();
              },
            }),
            { status: 200, headers: { "content-type": "text/html" } },
          ),
        ),
        timeoutMs: 30,
        nowMs: () => NOW,
        casWrite: "write-1",
      }),
    );
    expect(error).toMatchObject({
      code: ERR_LP_TIMEOUT,
      url: book("manager-tools-users-guide").url,
    });
  });

  test("ERR_LP_TOML_INVALID", () => {
    let error: unknown;
    try {
      LineprosSourceManifest.parse({ books: [] });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LineprosDocsIngestError);
    expect(error).toMatchObject({ code: ERR_LP_TOML_INVALID });
  });

  test("ERR_LP_DUPLICATE_ANCHOR", () => {
    let error: unknown;
    try {
      LineprosHtmlSections.extract(
        '<h1 id="page-1">One</h1><h1 id="page-1">Two</h1>',
        NOTES_BOOK,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: ERR_LP_DUPLICATE_ANCHOR,
      book: "notes",
      anchor: "page-1",
    });
  });

  test("ERR_LP_EMPTY_TITLE", () => {
    let error: unknown;
    try {
      LineprosHtmlSections.extract('<h1 id="page-1">   </h1>', NOTES_BOOK);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: ERR_LP_EMPTY_TITLE,
      book: "notes",
      anchor: "page-1",
    });
  });

  test("ERR_LP_HTML_STRUCTURE", () => {
    let error: unknown;
    try {
      LineprosHtmlSections.extract('<h1 id="page-1">No close', NOTES_BOOK);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: ERR_LP_HTML_STRUCTURE,
      anchor: "page-1",
    });
  });

  test("ERR_LP_EMPTY_PAYLOAD", async () => {
    const harness = createTransport();
    const error = await catchError(() =>
      LineprosDocsIngest.publish({
        transport: harness.transport,
        fetchImpl: async () => {
          throw new Error("should not fetch");
        },
        sources: { ...LINEPROS_SOURCES, books: [] },
        nowMs: () => NOW,
        casWrite: "write-1",
      }),
    );
    expect(error).toMatchObject({ code: ERR_LP_EMPTY_PAYLOAD });
    expect(harness.chunks).toHaveLength(0);
  });

  test("ERR_LP_GENERATION_RANGE", async () => {
    const transport: LineprosDocsR2Transport = {
      headManifest: async () => ({
        etag: '"full"',
        body: new TextEncoder().encode(
          `${JSON.stringify({ generation_u32: 4_294_967_295 })}\n`,
        ),
      }),
      putChunk: async () => undefined,
      putManifestCas: async () => {
        throw new Error("must not write");
      },
    };
    const error = await catchError(() => publish(FIXTURE, transport));
    expect(error).toMatchObject({ code: ERR_LP_GENERATION_RANGE });
  });

  test("ERR_LP_MANIFEST_CORRUPT", async () => {
    const transport: LineprosDocsR2Transport = {
      headManifest: async () => ({
        etag: '"present"',
        body: new TextEncoder().encode("{"),
      }),
      putChunk: async () => undefined,
      putManifestCas: async () => {
        throw new Error("must not write");
      },
    };
    const error = await catchError(() => publish(FIXTURE, transport));
    expect(error).toMatchObject({ code: ERR_LP_MANIFEST_CORRUPT });
  });

  test("ERR_LP_WEAK_ETAG", async () => {
    const transport: LineprosDocsR2Transport = {
      headManifest: async () => ({ etag: 'W/"abc"', body: null }),
      putChunk: async () => undefined,
      putManifestCas: async () => {
        throw new Error("must not write");
      },
    };
    const error = await catchError(() => publish(FIXTURE, transport));
    expect(error).toMatchObject({ code: ERR_LP_WEAK_ETAG });
  });

  test("ERR_LP_CHARSET", async () => {
    const harness = createTransport();
    const error = await catchError(() =>
      LineprosDocsIngest.publish({
        transport: harness.transport,
        fetchImpl: managerFetch(
          new Response(new Uint8Array([0xff, 0xfe, 0x00]), {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        ),
        nowMs: () => NOW,
        casWrite: "write-1",
      }),
    );
    expect(error).toMatchObject({
      code: ERR_LP_CHARSET,
      url: book("manager-tools-users-guide").url,
      book: "manager-tools-users-guide",
      bytes: 3,
    });
  });

  test("ERR_LP_OPTION_INVALID", async () => {
    const harness = createTransport();
    const error = await catchError(() =>
      LineprosDocsIngest.publish({
        transport: harness.transport,
        fetchImpl: async () => {
          throw new Error("should not fetch");
        },
        maxHtmlBytes: 0,
        nowMs: () => NOW,
        casWrite: "write-1",
      }),
    );
    expect(error).toMatchObject({ code: ERR_LP_OPTION_INVALID });
  });
});
