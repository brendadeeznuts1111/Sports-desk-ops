import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import sourcesToml from "../../../design/linepros.sources.toml" with { type: "toml" };
import {
  canonicalizeDocsHtml,
  decodeHtmlEntitiesBounded,
  discoverLibraryBookExports,
  fetchBookStackHtmlBounded,
  ERR_CF_CAS_CONFLICT,
  ERR_LP_DISCOVERY_DEGRADED,
  ERR_LP_FETCH_FAILED,
  ERR_LP_MANIFEST_INVALID,
  ERR_LP_MISSING_REQUIRED_ANCHOR,
  ERR_LP_OVERSIZE,
  ERR_LP_TIMEOUT,
  ERR_LP_TOML_DRIFT,
  FETCH_DEADLINE_MS,
  htmlFragmentToMarkdown,
  ingestLineProsLibraryToR2,
  MAX_HTML_BYTES,
  REQUIRED_MANAGER_ANCHORS,
  type R2CasTransport,
  validateManifestToml,
} from "../src/catalog/linepros_docs_r2_ingest";

const ALL_ELEVEN_ANCHORS = [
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
] as const;

describe("LinePros full documentation library & 11-anchor R2 ingestion", () => {
  test("ingests library root, all 3 explicit books, discovered books, and all 11 Manager Tools anchors", async () => {
    const managerGuideHtml = ALL_ELEVEN_ANCHORS.map(
      (id) =>
        `<div id="${id}"><h2>Section ${id}</h2><p>Docs for ${id}</p></div>`,
    ).join("\n");

    const routes: Record<string, string> = {
      "https://docs.linepros.com/": `
        <a href="/books/manager-tools-users-guide.html">Manager Tools</a>
        <a href="/books/pam-manual-v2.html">PAM V2</a>
        <a href="/books/create-an-issue.html">Incident Reporting</a>
        <a href="/books/api-webhook-guide.html">API Webhook Guide</a>
      `,
      "https://docs.linepros.com/books/manager-tools-users-guide.html":
        managerGuideHtml,
      "https://docs.linepros.com/books/pam-manual-v2.html":
        '<div id="chapter-1"><h1>PAM V2</h1></div>',
      "https://docs.linepros.com/books/create-an-issue.html":
        '<div id="page-1"><h1>Create an Issue</h1></div>',
      "https://docs.linepros.com/books/api-webhook-guide.html":
        '<div id="page-10"><h1>Webhooks</h1></div>',
    };

    const mockFetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const body = routes[url];
      if (!body) return new Response("Not Found", { status: 404 });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch;

    const uploadedChunks = new Map<string, Uint8Array>();
    const transport: R2CasTransport = {
      headManifest: async () => ({ etag: '"etag-gen-0"', generationU32: 0 }),
      putChunk: async (key, bytes) => {
        uploadedChunks.set(key, new Uint8Array(bytes));
      },
      putManifestCas: async () => ({ etag: '"etag-gen-1"' }),
    };

    const manifest = await ingestLineProsLibraryToR2({
      transport,
      clock: { nowMs: () => 1797218000000 },
      versionTuple: ["sportsdesk-ops", "v1.4.5", "2026-12-13"],
      bunLockSha256: "b".repeat(64),
      actor: "ops-cli",
      minDiscoveredBooks: 1,
      fetchImpl: mockFetch,
    });

    expect(manifest.totalBooks).toBe(4); // 3 explicit + 1 discovered from docs.linepros.com/
    expect(manifest.totalSections).toBe(14);
    expect(manifest.unavailableBooks).toEqual([]);
    expect(uploadedChunks.size).toBe(1);
    const sourceBytes = readFileSync(
      new URL("../../../design/linepros.sources.toml", import.meta.url),
    );
    expect(manifest.sourcesTomlSha256).toBe(
      new Bun.CryptoHasher("sha256").update(sourceBytes).digest("hex"),
    );

    const roles = new Map<string, string | null>(
      manifest.sections
        .filter((s) => s.bookSlug === "manager-tools-users-guide")
        .map((s): [string, string | null] => [
          s.anchorId as string,
          s.profileDomainRole,
        ]),
    );
    expect(roles.get("page-157")).toBe("sub_agent_configuration");
    expect(roles.get("page-311")).toBe("last_bets_dashboard");
    expect(roles.get("page-453")).toBe("player_reports");
    expect(roles.get("page-454")).toBe("bot_detection_reports");
    expect(roles.get("page-455")).toBe("bettor_reports");
    expect(roles.get("page-456")).toBe("weekly_player_reports");
  });

  test("fails closed when any of the 11 configured Manager Tools anchors is missing", async () => {
    const routes: Record<string, string> = {
      "https://docs.linepros.com/": "",
      "https://docs.linepros.com/books/manager-tools-users-guide.html":
        '<div id="chapter-33"><h1>Only one section</h1></div>',
      "https://docs.linepros.com/books/pam-manual-v2.html":
        '<div id="chapter-1"><h1>PAM V2</h1></div>',
      "https://docs.linepros.com/books/create-an-issue.html":
        '<div id="page-1"><h1>Create an Issue</h1></div>',
    };

    const mockFetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      return new Response(routes[url] ?? "", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch;

    const transport: R2CasTransport = {
      headManifest: async () => ({ etag: null, generationU32: 0 }),
      putChunk: async () => {},
      putManifestCas: async () => ({ etag: '"etag-1"' }),
    };

    await expect(
      ingestLineProsLibraryToR2({
        transport,
        clock: { nowMs: () => 1797218000000 },
        versionTuple: ["sportsdesk-ops", "v1.4.5", "2026-12-13"],
        bunLockSha256: "b".repeat(64),
        actor: "ops-cli",
        minDiscoveredBooks: 0,
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(ERR_LP_MISSING_REQUIRED_ANCHOR);
  });
});

const MANAGER_BOOK_URL =
  "https://docs.linepros.com/books/manager-tools-users-guide.html";
const PAM_BOOK_URL = "https://docs.linepros.com/books/pam-manual-v2.html";
const ISSUE_BOOK_URL = "https://docs.linepros.com/books/create-an-issue.html";

function fullConfig(discover: boolean) {
  return {
    meta: { ...sourcesToml.meta, discover_additional_books: discover },
    book: [...sourcesToml.book],
    anchor: [...sourcesToml.anchor],
  };
}

function managerHtml(bodySize = 40): string {
  return REQUIRED_MANAGER_ANCHORS.map(
    (id) =>
      `<div id="${id}"><h2>Section ${id}</h2><p>${"x".repeat(bodySize)}</p></div>`,
  ).join("\n");
}

function routesFor(
  config: ReturnType<typeof fullConfig>,
  managerMarkup = managerHtml(),
): Record<string, string | { status: number }> {
  const routes: Record<string, string | { status: number }> = {
    [MANAGER_BOOK_URL]: managerMarkup,
    [PAM_BOOK_URL]: '<div id="page-464"><h1>PAM V2</h1></div>',
    [ISSUE_BOOK_URL]: '<div id="page-1"><h1>Create an Issue</h1></div>',
  };
  if (config.meta.discover_additional_books)
    routes["https://docs.linepros.com/"] = "";
  return routes;
}

function mockFetchFor(routes: Record<string, string | { status: number }>) {
  return (async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const route = routes[url];
    if (route === undefined) {
      return new Response("Not Found", {
        status: 404,
        headers: { "content-type": "text/html" },
      });
    }
    if (typeof route !== "string") {
      return new Response("error", {
        status: route.status,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response(route, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as unknown as typeof fetch;
}

function transportHarness(overrides: Partial<R2CasTransport> = {}) {
  const uploadedChunks = new Map<string, Uint8Array>();
  const transport: R2CasTransport = {
    headManifest: async () => ({ etag: '"etag-gen-0"', generationU32: 0 }),
    putChunk: async (key, bytes) => {
      uploadedChunks.set(key, new Uint8Array(bytes));
    },
    putManifestCas: async () => ({ etag: '"etag-gen-1"' }),
  };
  if (overrides.headManifest !== undefined)
    transport.headManifest = overrides.headManifest;
  if (overrides.putChunk !== undefined) transport.putChunk = overrides.putChunk;
  if (overrides.putManifestCas !== undefined)
    transport.putManifestCas = overrides.putManifestCas;
  return { transport, uploadedChunks };
}

const BASE_OPTS = {
  clock: { nowMs: () => 1797218000000 },
  versionTuple: ["sportsdesk-ops", "v1.4.5", "2026-12-13"] as const,
  bunLockSha256: "b".repeat(64),
  actor: "ops-cli",
};

describe("LinePros manifest contract", () => {
  test("validates the bundled manifest and all 11 required anchors", () => {
    const config = fullConfig(false);
    expect(validateManifestToml(config).anchor).toHaveLength(11);
    expect(() => validateManifestToml(config)).not.toThrow();
    expect(REQUIRED_MANAGER_ANCHORS).toHaveLength(11);

    const missing = {
      ...config,
      anchor: config.anchor.filter((a) => a.anchor_id !== "page-454"),
    };
    expect(() => validateManifestToml(missing)).toThrow(
      ERR_LP_MISSING_REQUIRED_ANCHOR,
    );

    const badDomain = {
      ...config,
      book: config.book.map((book, index) =>
        index === 0 ? { ...book, domain: "POKER" } : book,
      ),
    };
    expect(() => validateManifestToml(badDomain)).toThrow(
      ERR_LP_MANIFEST_INVALID,
    );

    const orphanAnchor = {
      ...config,
      anchor: [
        { ...config.anchor[0], book_slug: "unknown-book" },
        ...config.anchor.slice(1),
      ],
    };
    expect(() => validateManifestToml(orphanAnchor)).toThrow(
      ERR_LP_MANIFEST_INVALID,
    );
  });

  test("fails closed before fetching when the manifest loses a required anchor", async () => {
    const config = fullConfig(false);
    const missing = {
      ...config,
      anchor: config.anchor.filter((a) => a.anchor_id !== "page-454"),
    };
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      throw new Error("fetch should not be called");
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    await expect(
      ingestLineProsLibraryToR2({
        ...BASE_OPTS,
        transport,
        manifestConfig: missing,
        fetchImpl,
      }),
    ).rejects.toThrow(ERR_LP_MISSING_REQUIRED_ANCHOR);
    expect(fetchCalls).toBe(0);
  });

  test("rejects TOML loader/text drift when raw text is supplied", async () => {
    const config = fullConfig(false);
    const rawManifestText = [
      "[meta]",
      "schema_version = 1",
      'library_root_url = "https://docs.linepros.com/"',
      "discover_additional_books = false",
      "max_discovered_books = 32",
      "",
    ].join("\n");
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      throw new Error("fetch should not be called");
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    await expect(
      ingestLineProsLibraryToR2({
        ...BASE_OPTS,
        transport,
        manifestConfig: config,
        rawManifestText,
        fetchImpl,
      }),
    ).rejects.toThrow(ERR_LP_TOML_DRIFT);
    expect(fetchCalls).toBe(0);
  });
});

describe("LinePros ingestion resilience", () => {
  test("tolerates broken optional discovered books and records them", async () => {
    const config = fullConfig(true);
    const routes: Record<string, string | { status: number }> = {
      "https://docs.linepros.com/":
        '<a href="/books/broken-book.html">Broken</a>' +
        '<a href="/books/manager-tools-users-guide.html">Manager</a>',
      [MANAGER_BOOK_URL]: managerHtml(),
      [PAM_BOOK_URL]: '<div id="page-464"><h1>PAM V2</h1></div>',
      [ISSUE_BOOK_URL]: '<div id="page-1"><h1>Create an Issue</h1></div>',
      "https://docs.linepros.com/books/broken-book.html": { status: 500 },
    };
    const { transport } = transportHarness();
    const manifest = await ingestLineProsLibraryToR2({
      ...BASE_OPTS,
      transport,
      manifestConfig: config,
      minDiscoveredBooks: 1,
      fetchImpl: mockFetchFor(routes),
    });
    expect(manifest.totalBooks).toBe(3);
    expect(manifest.totalSections).toBe(13);
    expect(manifest.unavailableBooks).toHaveLength(1);
    expect(manifest.unavailableBooks[0]).toMatchObject({
      slug: "broken-book",
      url: "https://docs.linepros.com/books/broken-book.html",
    });
  });

  test("fails the run when a required book is unavailable", async () => {
    const config = fullConfig(false);
    const routes = routesFor(config);
    routes[MANAGER_BOOK_URL] = { status: 500 };
    const { transport } = transportHarness();
    await expect(
      ingestLineProsLibraryToR2({
        ...BASE_OPTS,
        transport,
        manifestConfig: config,
        fetchImpl: mockFetchFor(routes),
      }),
    ).rejects.toThrow(ERR_LP_FETCH_FAILED);
  });

  test("chunks payloads larger than 64 KiB", async () => {
    const config = fullConfig(false);
    const routes = routesFor(config, managerHtml(8_000));
    const { transport, uploadedChunks } = transportHarness();
    const manifest = await ingestLineProsLibraryToR2({
      ...BASE_OPTS,
      transport,
      manifestConfig: config,
      fetchImpl: mockFetchFor(routes),
    });
    expect(manifest.chunkKeys.length).toBeGreaterThan(1);
    expect(uploadedChunks.size).toBe(manifest.chunkKeys.length);
    for (const bytes of uploadedChunks.values()) {
      expect(bytes.byteLength).toBeLessThanOrEqual(65_536);
    }
    expect(manifest.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("retries CAS conflicts before promoting the manifest", async () => {
    const config = fullConfig(false);
    let casCalls = 0;
    const { transport } = transportHarness({
      putManifestCas: async () => {
        casCalls += 1;
        if (casCalls === 1) throw new Error("412 Precondition Failed");
        return { etag: '"etag-gen-1"' };
      },
    });
    const manifest = await ingestLineProsLibraryToR2({
      ...BASE_OPTS,
      transport,
      manifestConfig: config,
      fetchImpl: mockFetchFor(routesFor(config)),
    });
    expect(casCalls).toBe(2);
    expect(manifest.generationU32).toBe(1);
  });
});

describe("LinePros parsing helpers", () => {
  test("converts fragments to markdown and decodes entities", () => {
    const markdown = htmlFragmentToMarkdown(
      "<h2>Title</h2><p>Hello &amp; bye</p><pre>code line</pre>" +
        "<code>inline</code><table><tr><th>A</th><td>B</td></tr></table>",
    );
    expect(markdown).toContain("## Title");
    expect(markdown).toContain("Hello & bye");
    expect(markdown).toContain("```\ncode line\n```");
    expect(markdown).toContain("`inline`");
    expect(markdown).toContain("| A | B |");
    expect(decodeHtmlEntitiesBounded("&amp;lt;")).toBe("<");
    expect(decodeHtmlEntitiesBounded("&#189;")).toBe("0.5");
    expect(decodeHtmlEntitiesBounded("&nbsp;x").trim()).toBe("x");
  });

  test("discovers book exports from the library root and honors the cap", () => {
    const html =
      '<a href="/books/alpha.html">Alpha</a>' +
      '<a href="books/beta.html">Beta &amp; Co</a>' +
      '<a href="https://evil.example/books/gamma.html">Gamma</a>' +
      '<a href="/books/alpha.html">Duplicate Alpha</a>' +
      '<a href="/books/delta">Delta</a>' +
      '<a href="/other/page.html">Other</a>';
    const discovered = discoverLibraryBookExports(
      "https://docs.linepros.com/",
      html,
      10,
    );
    expect(discovered.map((book) => book.slug)).toEqual([
      "alpha",
      "beta",
      "delta",
    ]);
    expect(discovered[1]?.title).toBe("Beta & Co");
    expect(
      discoverLibraryBookExports("https://docs.linepros.com/", html, 1).map(
        (book) => book.slug,
      ),
    ).toEqual(["alpha"]);
  });

  test("keeps headroom above the largest live book", () => {
    expect(MAX_HTML_BYTES).toBeGreaterThan(12_000_000);
    expect(FETCH_DEADLINE_MS).toBeGreaterThanOrEqual(10_000);
  });
});

describe("Cloudflare email-token normalization", () => {
  test("normalizes volatile cfemail tokens and stabilizes fetch hashes", async () => {
    const page = (token: string) =>
      '<p><a class="__cf_email__" data-cfemail="' +
      token +
      '" href="/cdn-cgi/l/email-protection#' +
      token +
      '">[email protected]</a></p>';
    expect(canonicalizeDocsHtml(page("a8c5c7"))).toBe(
      canonicalizeDocsHtml(page("610c0e")),
    );

    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(calls === 1 ? page("a8c5c7") : page("610c0e"), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch;
    const url = "https://docs.linepros.com/books/example.html";
    const first = await fetchBookStackHtmlBounded(url, fetchImpl);
    const second = await fetchBookStackHtmlBounded(url, fetchImpl);
    expect(first.sha256).toBe(second.sha256);
    expect(first.html).toBe(second.html);
    expect(first.html).not.toContain("a8c5c7");
  });
});

describe("transient docs responses", () => {
  test("retries a required book once after an empty challenge page", async () => {
    const config = fullConfig(false);
    const routes = routesFor(config);
    const baseFetch = mockFetchFor(routes);
    let managerCalls = 0;
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url === MANAGER_BOOK_URL) managerCalls += 1;
      if (url === MANAGER_BOOK_URL && managerCalls === 1) {
        return new Response(
          "<html><body>Checking your browser…</body></html>",
          {
            status: 200,
            headers: { "content-type": "text/html" },
          },
        );
      }
      return baseFetch(input as never, init as never);
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    const manifest = await ingestLineProsLibraryToR2({
      ...BASE_OPTS,
      transport,
      manifestConfig: config,
      fetchImpl,
    });
    expect(managerCalls).toBe(2);
    expect(manifest.totalSections).toBe(13);
    expect(manifest.unavailableBooks).toEqual([]);
  });
});

describe("degraded library index", () => {
  const ROOT_URL = "https://docs.linepros.com/";
  const EXTRA_SLUGS = [
    "api-error-codes",
    "gs-wrapper",
    "rollover",
    "loyalty-program",
    "pams-manual",
    "pam-cash-bonus-and-freebets",
    "web-pam-integration-espanol",
    "android-pam-integration-english",
  ];
  const fullRoot =
    '<a href="/books/manager-tools-users-guide.html">M</a>' +
    '<a href="/books/pam-manual-v2.html">P</a>' +
    '<a href="/books/create-an-issue.html">I</a>' +
    EXTRA_SLUGS.map((slug) => `<a href="/books/${slug}.html">${slug}</a>`).join(
      "",
    );

  test("retries once when the index page comes back reduced, then publishes the full set", async () => {
    const config = fullConfig(true);
    const routes: Record<string, string> = {
      [ROOT_URL]: fullRoot,
      [MANAGER_BOOK_URL]: managerHtml(),
      [PAM_BOOK_URL]: '<div id="page-464"><h1>PAM</h1></div>',
      [ISSUE_BOOK_URL]: '<div id="page-1"><h1>Issue</h1></div>',
    };
    for (const slug of EXTRA_SLUGS) {
      routes["https://docs.linepros.com/books/" + slug + ".html"] =
        '<div id="page-1"><h1>' + slug + "</h1></div>";
    }
    let rootCalls = 0;
    const base = mockFetchFor(routes);
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url === ROOT_URL) {
        rootCalls += 1;
        if (rootCalls === 1) {
          return new Response(
            '<a href="/books/manager-tools-users-guide.html">M</a>',
            {
              status: 200,
              headers: { "content-type": "text/html" },
            },
          );
        }
      }
      return base(input as never, init as never);
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    const manifest = await ingestLineProsLibraryToR2({
      ...BASE_OPTS,
      transport,
      manifestConfig: config,
      fetchImpl,
    });
    expect(rootCalls).toBe(2);
    expect(manifest.totalBooks).toBe(11);
    expect(manifest.totalSections).toBe(21);
    expect(manifest.unavailableBooks).toEqual([]);
  });

  test("fails closed when the index page stays reduced", async () => {
    const config = fullConfig(true);
    let rootCalls = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url === ROOT_URL) {
        rootCalls += 1;
        return new Response(
          '<a href="/books/manager-tools-users-guide.html">M</a>',
          {
            status: 200,
            headers: { "content-type": "text/html" },
          },
        );
      }
      throw new Error("unexpected fetch " + url);
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    await expect(
      ingestLineProsLibraryToR2({
        ...BASE_OPTS,
        transport,
        manifestConfig: config,
        fetchImpl,
      }),
    ).rejects.toThrow(ERR_LP_DISCOVERY_DEGRADED);
    expect(rootCalls).toBe(2);
  });
});

describe("bounded HTML fetch", () => {
  test("enforces the byte cap while streaming and does not await a stuck cancel", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 50) controller.close();
        else controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        return new Promise<void>(() => {});
      },
    });
    const fetchImpl = (async () =>
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;
    await expect(
      fetchBookStackHtmlBounded(
        "https://docs.linepros.com/books/big.html",
        fetchImpl,
        5000,
        100,
      ),
    ).rejects.toThrow(ERR_LP_OVERSIZE);
    expect(pulls).toBeLessThan(20);
  });

  test("the deadline covers a body that stalls after the headers", async () => {
    let aborted = false;
    let cancelled = false;
    const fetchImpl = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const signal = init?.signal ?? undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('<div id="page-1"><h1>Slow</h1></div>'),
          );
          signal?.addEventListener("abort", () => {
            aborted = true;
            controller.error(new DOMException("aborted", "AbortError"));
          });
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch;
    const started = performance.now();
    await expect(
      fetchBookStackHtmlBounded(
        "https://docs.linepros.com/books/slow.html",
        fetchImpl,
        40,
      ),
    ).rejects.toThrow(ERR_LP_TIMEOUT);
    expect(aborted).toBe(true);
    expect(cancelled).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("streams a normal page to the same hash as its raw bytes", async () => {
    const html = '<div id="page-1"><h1>Hello</h1><p>World</p></div>';
    const fetchImpl = (async () =>
      new Response(new Blob([html]).stream(), {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;
    const res = await fetchBookStackHtmlBounded(
      "https://docs.linepros.com/books/ok.html",
      fetchImpl,
    );
    expect(res.html).toBe(html);
    expect(res.sha256).toBe(
      new Bun.CryptoHasher("sha256").update(html).digest("hex"),
    );
  });
});

describe("manifest write failure classification", () => {
  test("a non-412 manifest write error is not retried or relabeled as a CAS conflict", async () => {
    const config = fullConfig(false);
    let casCalls = 0;
    const { transport } = transportHarness({
      putManifestCas: async () => {
        casCalls += 1;
        throw new Error("manifest upload failed: socket hang up");
      },
    });
    let caught: unknown;
    try {
      await ingestLineProsLibraryToR2({
        ...BASE_OPTS,
        transport,
        manifestConfig: config,
        fetchImpl: mockFetchFor(routesFor(config)),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("socket hang up");
    expect((caught as Error).message).not.toContain(ERR_CF_CAS_CONFLICT);
    expect(casCalls).toBe(1);
  });
});

describe("library root retry and transient policy", () => {
  const ROOT_URL = "https://docs.linepros.com/";
  const FLAKY_URL = "https://docs.linepros.com/books/flaky-book.html";
  const EXTRA_URL = "https://docs.linepros.com/books/extra-book.html";
  const rootWithFourLinks =
    '<a href="/books/manager-tools-users-guide.html">M</a>' +
    '<a href="/books/pam-manual-v2.html">P</a>' +
    '<a href="/books/create-an-issue.html">I</a>' +
    '<a href="/books/extra-book.html">Extra</a>';
  const [config, routes] = (() => {
    const cfg = fullConfig(true);
    return [
      cfg,
      {
        [ROOT_URL]: rootWithFourLinks,
        [MANAGER_BOOK_URL]: managerHtml(),
        [PAM_BOOK_URL]: '<div id="page-464"><h1>PAM</h1></div>',
        [ISSUE_BOOK_URL]: '<div id="page-1"><h1>Issue</h1></div>',
        [EXTRA_URL]: '<div id="page-1"><h1>Extra</h1></div>',
      } as Record<string, string | { status: number }>,
    ] as const;
  })();

  function urlOf(input: string | URL | Request): string {
    return typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  }

  test("retries a transient library root failure, then publishes", async () => {
    let rootCalls = 0;
    const base = mockFetchFor(routes);
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (urlOf(input) === ROOT_URL) {
        rootCalls += 1;
        if (rootCalls === 1)
          throw new Error("simulated transient root failure");
      }
      return base(input as never, init as never);
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    const manifest = await ingestLineProsLibraryToR2({
      ...BASE_OPTS,
      transport,
      manifestConfig: config,
      minDiscoveredBooks: 1,
      fetchImpl,
    });
    expect(rootCalls).toBe(2);
    expect(manifest.totalBooks).toBe(4);
    expect(manifest.unavailableBooks).toEqual([]);
  });

  test("retries a persistent library root failure once, then throws the original error", async () => {
    let rootCalls = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      if (urlOf(input) === ROOT_URL) {
        rootCalls += 1;
        throw new Error("root unavailable");
      }
      throw new Error("unexpected fetch " + urlOf(input));
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    await expect(
      ingestLineProsLibraryToR2({
        ...BASE_OPTS,
        transport,
        manifestConfig: config,
        fetchImpl,
      }),
    ).rejects.toThrow("root unavailable");
    expect(rootCalls).toBe(2);
  });

  test("retries a transient optional book failure and recovers", async () => {
    const flakyRoutes: Record<string, string | { status: number }> = {
      ...routes,
      [ROOT_URL]: rootWithFourLinks.replace(
        '<a href="/books/extra-book.html">Extra</a>',
        '<a href="/books/flaky-book.html">Flaky</a>',
      ),
    };
    delete flakyRoutes[EXTRA_URL];
    let flakyCalls = 0;
    const base = mockFetchFor(flakyRoutes);
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (urlOf(input) === FLAKY_URL) {
        flakyCalls += 1;
        if (flakyCalls === 1) {
          return new Response("error", {
            status: 503,
            headers: { "content-type": "text/html" },
          });
        }
        return new Response('<div id="page-1"><h1>Flaky</h1></div>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return base(input as never, init as never);
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    const manifest = await ingestLineProsLibraryToR2({
      ...BASE_OPTS,
      transport,
      manifestConfig: config,
      minDiscoveredBooks: 1,
      fetchImpl,
    });
    expect(flakyCalls).toBe(2);
    expect(manifest.totalBooks).toBe(4);
    expect(manifest.unavailableBooks).toEqual([]);
  });

  test("does not retry a deterministic 404 on an optional book", async () => {
    const missingUrl = "https://docs.linepros.com/books/gone-book.html";
    let missingCalls = 0;
    const base = mockFetchFor({
      ...routes,
      [ROOT_URL]: rootWithFourLinks.replace(
        '<a href="/books/extra-book.html">Extra</a>',
        '<a href="/books/gone-book.html">Gone</a>',
      ),
    });
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (urlOf(input) === missingUrl) {
        missingCalls += 1;
        return new Response("Not Found", {
          status: 404,
          headers: { "content-type": "text/html" },
        });
      }
      return base(input as never, init as never);
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    const manifest = await ingestLineProsLibraryToR2({
      ...BASE_OPTS,
      transport,
      manifestConfig: config,
      minDiscoveredBooks: 1,
      fetchImpl,
    });
    expect(missingCalls).toBe(1);
    expect(manifest.totalBooks).toBe(3);
    expect(manifest.unavailableBooks).toHaveLength(1);
  });
});

describe("allowDiscoveryFailure policy", () => {
  const ROOT_URL = "https://docs.linepros.com/";

  function urlOf(input: string | URL | Request): string {
    return typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  }

  test("continues with the explicit books when the root fetch keeps failing", async () => {
    const config = fullConfig(true);
    const base = mockFetchFor(routesFor(config));
    let rootCalls = 0;
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (urlOf(input) === ROOT_URL) {
        rootCalls += 1;
        throw new Error("root down");
      }
      return base(input as never, init as never);
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    const manifest = await ingestLineProsLibraryToR2({
      ...BASE_OPTS,
      transport,
      manifestConfig: config,
      allowDiscoveryFailure: true,
      fetchImpl,
    });
    expect(rootCalls).toBe(2);
    expect(manifest.totalBooks).toBe(3);
    expect(manifest.totalSections).toBe(13);
    expect(manifest.libraryRootSha256).toBeNull();
    expect(manifest.unavailableBooks).toEqual([]);
  });

  test("the same root failure still fails closed without the opt-in", async () => {
    const config = fullConfig(true);
    const fetchImpl = (async (input: string | URL | Request) => {
      if (urlOf(input) === ROOT_URL) throw new Error("root down");
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;
    const { transport } = transportHarness();
    await expect(
      ingestLineProsLibraryToR2({
        ...BASE_OPTS,
        transport,
        manifestConfig: config,
        fetchImpl,
      }),
    ).rejects.toThrow("root down");
  });

  test("continues with the explicit books when the index is persistently reduced", async () => {
    const config = fullConfig(true);
    const routes = routesFor(config);
    routes[ROOT_URL] =
      '<a href="/books/manager-tools-users-guide.html">Manager</a>';
    const { transport } = transportHarness();
    const manifest = await ingestLineProsLibraryToR2({
      ...BASE_OPTS,
      transport,
      manifestConfig: config,
      allowDiscoveryFailure: true,
      fetchImpl: mockFetchFor(routes),
    });
    expect(manifest.totalBooks).toBe(3);
    expect(manifest.totalSections).toBe(13);
    expect(manifest.libraryRootSha256).toBeNull();
  });
});
