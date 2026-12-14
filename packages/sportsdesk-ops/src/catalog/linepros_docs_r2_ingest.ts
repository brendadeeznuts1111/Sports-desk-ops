import { readFileSync } from "node:fs";

import sourcesToml from "../../../../design/linepros.sources.toml" with { type: "toml" };
import type {
  LineProsAnchorRuleToml,
  LineProsBookSourceToml,
  LineProsSourcesManifestToml,
} from "../../../../design/linepros.sources.toml";

/** Raw TOML text for SHA provenance and the loader-vs-text parity check. */
const rawSourcesTomlText = readFileSync(
  new URL("../../../../design/linepros.sources.toml", import.meta.url),
  "utf8",
);

export const ERR_LP_TOML_DRIFT = "ERR_LP_TOML_DRIFT" as const;
export const ERR_LP_FETCH_FAILED = "ERR_LP_FETCH_FAILED" as const;
export const ERR_LP_CONTENT_TYPE = "ERR_LP_CONTENT_TYPE" as const;
export const ERR_LP_AUTH_REDIRECT = "ERR_LP_AUTH_REDIRECT" as const;
export const ERR_LP_OVERSIZE = "ERR_LP_OVERSIZE" as const;
export const ERR_LP_TIMEOUT = "ERR_LP_TIMEOUT" as const;
export const ERR_LP_PARSE_EMPTY = "ERR_LP_PARSE_EMPTY" as const;
export const ERR_LP_MANIFEST_INVALID = "ERR_LP_MANIFEST_INVALID" as const;
export const ERR_LP_MISSING_REQUIRED_ANCHOR =
  "ERR_LP_MISSING_REQUIRED_ANCHOR" as const;
export const ERR_CF_CAS_CONFLICT = "ERR_CF_CAS_CONFLICT" as const;

/** The 11 Manager Tools anchors the registry contract promises; checked before any fetch. */
export const REQUIRED_MANAGER_ANCHORS = [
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

const REQUIRED_BOOK_SLUGS = [
  "manager-tools-users-guide",
  "pam-manual-v2",
  "create-an-issue",
] as const;

export const LINEPROS_LIBRARY_ROOT_URL = "https://docs.linepros.com/" as const;
export const LINEPROS_MANIFEST_KEY = "manifests/linepros-docs/latest" as const;
export const R2_CHUNK_BYTES = 65_536 as const; // 64 KiB content-addressed chunks
export const FETCH_DEADLINE_MS = 20_000 as const;
// The Manager Tools single-page export is ~7.5 MiB today; 8 MiB leaves almost no headroom.
export const MAX_HTML_BYTES = 16_777_216 as const; // 16 MiB hard ceiling
export const MAX_CAS_RETRIES = 3 as const;
export const CAS_JITTER_BASE_MS = 120 as const;
export const MAX_BOOK_ATTEMPTS = 2 as const;
const BOOK_RETRY_DELAY_MS = 300 as const;

/**
 * One retry is worth it for transit failures (network errors, timeouts, 5xx/408/429,
 * challenge pages that parse empty). Oversize/auth/content-type/other 4xx responses are
 * deterministic and fail immediately.
 */
function isTransientBookError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.startsWith(ERR_LP_OVERSIZE) ||
    message.startsWith(ERR_LP_AUTH_REDIRECT) ||
    message.startsWith(ERR_LP_CONTENT_TYPE)
  ) {
    return false;
  }
  const status = /status=(\d+)/.exec(message);
  if (status !== null) {
    const code = Number(status[1]);
    return code >= 500 || code === 408 || code === 429;
  }
  return true;
}
/**
 * A healthy library root links 16 single-page exports today. A reduced index page (observed once
 * live as a transient served variant) would silently publish a smaller manifest; retry once and
 * fail closed below this floor instead.
 */
export const MIN_DISCOVERED_BOOKS = 8 as const;
export const ERR_LP_DISCOVERY_DEGRADED = "ERR_LP_DISCOVERY_DEGRADED" as const;

const HTTP_OK_MIN = 200 as const;
const HTTP_OK_MAX = 299 as const;
const HTTP_PRECONDITION_FAILED = 412 as const;
const MAX_ENTITY_PASSES = 2 as const;
const WRITE_ID_BYTES = 16 as const;
const UINT32_RANGE = 0x1_0000_0000 as const;

export interface WallClock {
  nowMs(): number;
}

function invalidManifest(where: string, detail: string): never {
  throw new Error(`${ERR_LP_MANIFEST_INVALID}:${where}:${detail}`);
}

function expectRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalidManifest(where, "not an object");
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    invalidManifest(where, "not a non-empty string");
  }
  return value;
}

function asBoolean(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") invalidManifest(where, "not a boolean");
  return value;
}

function asInt(
  value: unknown,
  where: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    invalidManifest(where, `not an integer in ${min}..${max}`);
  }
  return value;
}

function asDocsUrl(value: unknown, where: string): string {
  const raw = asString(value, where);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalidManifest(where, "not a URL");
  }
  if (url.protocol !== "https:" || url.hostname !== "docs.linepros.com") {
    invalidManifest(where, "must be an https://docs.linepros.com URL");
  }
  return raw;
}

/**
 * Validates the parsed TOML manifest before any network or R2 work. Fails closed when a required
 * book or one of the 11 Manager Tools anchors disappears from the manifest (the ingress contract
 * must not silently shrink).
 */
export function validateManifestToml(
  raw: unknown,
): LineProsSourcesManifestToml {
  const root = expectRecord(raw, "manifest");
  const meta = expectRecord(root["meta"], "meta");
  const metaOut: LineProsSourcesManifestToml["meta"] = {
    schema_version: asInt(meta["schema_version"], "meta.schema_version", 1, 1),
    library_root_url: asDocsUrl(
      meta["library_root_url"],
      "meta.library_root_url",
    ),
    discover_additional_books: asBoolean(
      meta["discover_additional_books"],
      "meta.discover_additional_books",
    ),
    max_discovered_books: asInt(
      meta["max_discovered_books"],
      "meta.max_discovered_books",
      1,
      64,
    ),
  };

  const booksRaw = root["book"];
  if (!Array.isArray(booksRaw) || booksRaw.length === 0) {
    invalidManifest("book", "not a non-empty array");
  }
  const books: LineProsBookSourceToml[] = [];
  const slugs = new Set<string>();
  for (let index = 0; index < booksRaw.length; index += 1) {
    const entry = expectRecord(booksRaw[index], `book[${index}]`);
    const slug = asString(entry["slug"], `book[${index}].slug`);
    if (!/^[a-z0-9-]+$/.test(slug))
      invalidManifest("book.slug", "not a URL-safe slug");
    if (slugs.has(slug))
      invalidManifest(`book[${index}].slug`, `duplicate ${slug}`);
    slugs.add(slug);
    const domainRaw = asString(entry["domain"], `book[${index}].domain`);
    if (domainRaw !== "GSLIVE" && domainRaw !== "OPS") {
      invalidManifest(`book[${index}].domain`, "not GSLIVE or OPS");
    }
    books.push({
      slug,
      title: asString(entry["title"], `book[${index}].title`),
      url: asDocsUrl(entry["url"], `book[${index}].url`),
      domain: domainRaw,
      required: asBoolean(entry["required"], `book[${index}].required`),
    });
  }
  for (const slug of REQUIRED_BOOK_SLUGS) {
    const book = books.find((candidate) => candidate.slug === slug);
    if (book === undefined)
      invalidManifest("book", `missing required book ${slug}`);
    if (!book.required) invalidManifest("book", `${slug} must be required`);
  }

  const anchorsRaw = root["anchor"];
  if (!Array.isArray(anchorsRaw) || anchorsRaw.length === 0) {
    invalidManifest("anchor", "not a non-empty array");
  }
  const anchors: LineProsAnchorRuleToml[] = [];
  const anchorKeys = new Set<string>();
  for (let index = 0; index < anchorsRaw.length; index += 1) {
    const entry = expectRecord(anchorsRaw[index], `anchor[${index}]`);
    const bookSlug = asString(entry["book_slug"], `anchor[${index}].book_slug`);
    if (!slugs.has(bookSlug)) {
      invalidManifest(`anchor[${index}].book_slug`, `unknown book ${bookSlug}`);
    }
    const anchorId = asString(entry["anchor_id"], `anchor[${index}].anchor_id`);
    if (!/^(chapter|page)-\d+$/.test(anchorId)) {
      invalidManifest(`anchor[${index}].anchor_id`, "not chapter-N or page-N");
    }
    const key = `${bookSlug}:${anchorId}`;
    if (anchorKeys.has(key))
      invalidManifest(`anchor[${index}]`, `duplicate ${key}`);
    anchorKeys.add(key);
    anchors.push({
      book_slug: bookSlug,
      anchor_id: anchorId,
      label: asString(entry["label"], `anchor[${index}].label`),
      role: asString(entry["role"], `anchor[${index}].role`),
      subsystem: asString(entry["subsystem"], `anchor[${index}].subsystem`),
    });
  }

  const managerAnchors = new Set(
    anchors
      .filter((anchor) => anchor.book_slug === "manager-tools-users-guide")
      .map((anchor) => anchor.anchor_id),
  );
  for (const requiredAnchor of REQUIRED_MANAGER_ANCHORS) {
    if (!managerAnchors.has(requiredAnchor)) {
      throw new Error(
        `${ERR_LP_MISSING_REQUIRED_ANCHOR}:manager-tools-users-guide:${requiredAnchor}`,
      );
    }
  }

  return { meta: metaOut, book: books, anchor: anchors };
}

export interface R2CasTransport {
  headManifest(
    key: string,
  ): Promise<{ etag: string | null; generationU32: number }>;
  putChunk(chunkKey: string, bytes: Uint8Array, writeId: string): Promise<void>;
  putManifestCas(
    manifestKey: string,
    bodyBytes: Uint8Array,
    ifMatchEtag: string | null,
    idempotencyKey: string,
    writeId: string,
  ): Promise<{ etag: string }>;
  /** Optional: raw manifest body, used for the skip-if-unchanged short-circuit. */
  readManifest?(manifestKey: string): Promise<string | null>;
}

export interface LineProsBookSummary {
  readonly slug: string;
  readonly title: string;
  readonly url: string;
  readonly domain: string;
  readonly discoveredFromLibrary: boolean;
  readonly sourceSha256: string;
  readonly sectionCount: number;
}

/** Anchor id (`page-N` / `chapter-N`), branded so a raw string cannot pose as a section id. */
export type LineProsAnchorId = string & {
  readonly __brand: "LineProsAnchorId";
};

export interface LineProsDocSection {
  readonly bookSlug: string;
  readonly anchorId: LineProsAnchorId;
  readonly kind: "chapter" | "page";
  readonly numericId: number;
  readonly profileDomainRole: string | null;
  readonly subsystem: string | null;
  readonly title: string;
  readonly sourceUrl: string;
  readonly markdownSha256: string;
  readonly markdownBytes: number;
  readonly entityIds: readonly number[];
  readonly zcacheKeys: readonly string[];
  readonly markdown: string;
}

export interface LineProsDocsManifest {
  readonly schemaVersion: 2;
  readonly versionTuple: readonly [
    name: string,
    commitOrTag: string,
    dateIso: string,
  ];
  readonly bunVersion: string;
  readonly bunRevision: string;
  readonly bunLockSha256: string;
  readonly sourcesTomlSha256: string;
  readonly libraryRootSha256: string | null;
  readonly actor: string;
  readonly generationU32: number;
  readonly publishedAtMs: number;
  readonly totalBooks: number;
  readonly totalSections: number;
  readonly books: readonly LineProsBookSummary[];
  readonly zcacheKeys: readonly string[];
  readonly entityIds: readonly number[];
  readonly chunkKeys: readonly string[];
  readonly payloadSha256: string;
  readonly sections: readonly Omit<LineProsDocSection, "markdown">[];
  /** Optional discovered books that failed and were skipped (required books fail the run). */
  readonly unavailableBooks: readonly {
    readonly slug: string;
    readonly url: string;
    readonly error: string;
  }[];
  /** Present only on a skip-if-unchanged return: no R2 write happened, the published manifest is unchanged. */
  readonly unchanged?: boolean;
}

/** Everything a manifest records except the per-publish generation/timestamp and the skip flag. */
export type LineProsDocsManifestContent = Omit<
  LineProsDocsManifest,
  "generationU32" | "publishedAtMs" | "unchanged"
>;

/**
 * Identity of a manifest for skip-if-unchanged: everything it records except the per-publish
 * generation/timestamp and the version tuple's run date. The date changes daily and must not
 * force a republish on its own; a new commit, TOML hash, lockfile, Bun build, library root page,
 * book list, or payload all change this identity and trigger a new generation.
 */
function manifestIdentity(manifest: LineProsDocsManifest): unknown {
  const {
    generationU32: _generation,
    publishedAtMs: _publishedAt,
    unchanged: _unchanged,
    versionTuple,
    ...rest
  } = manifest;
  const tuple: readonly unknown[] = Array.isArray(versionTuple)
    ? versionTuple
    : [];
  return {
    ...rest,
    versionName: tuple[0] ?? null,
    versionCommit: tuple[1] ?? null,
  };
}

function manifestContentIdentity(
  content: LineProsDocsManifestContent,
): unknown {
  const { versionTuple, ...rest } = content;
  return {
    ...rest,
    versionName: versionTuple[0],
    versionCommit: versionTuple[1],
  };
}

let csprngScratch: Uint32Array | null = null;

function generateWriteIdHex(): string {
  const bytes = new Uint8Array(WRITE_ID_BYTES);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("hex");
}

function computeFullJitterBackoffMs(attempt: number): number {
  if (csprngScratch === null) {
    csprngScratch = new Uint32Array(1);
  }
  crypto.getRandomValues(csprngScratch);
  const capMs = CAS_JITTER_BASE_MS * (1 << attempt);
  return Math.floor((csprngScratch[0]! / UINT32_RANGE) * capMs);
}

export function decodeHtmlEntitiesBounded(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < MAX_ENTITY_PASSES; pass++) {
    const next = current
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&#189;|&frac12;/gi, "0.5")
      .replace(/&#(\d+);/g, (_, dec: string) => {
        const code = Number.parseInt(dec, 10);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : _;
      })
      .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
        const code = Number.parseInt(hex, 16);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : _;
      });
    if (next === current) break;
    current = next;
  }
  return current;
}

export function htmlFragmentToMarkdown(html: string): string {
  return decodeHtmlEntitiesBounded(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(
        /<pre[^>]*>([\s\S]*?)<\/pre>/gi,
        (_, c: string) =>
          `\n\`\`\`\n${c.replace(/<[^>]+>/g, "").trim()}\n\`\`\`\n`,
      )
      .replace(
        /<code[^>]*>([\s\S]*?)<\/code>/gi,
        (_, c: string) => `\`${c.replace(/<[^>]+>/g, "").trim()}\``,
      )
      .replace(
        /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,
        (_, lvl: string, t: string) =>
          `\n${"#".repeat(Number(lvl))} ${t.replace(/<[^>]+>/g, "").trim()}\n`,
      )
      .replace(
        /<li[^>]*>([\s\S]*?)<\/li>/gi,
        (_, t: string) => `\n- ${t.replace(/<[^>]+>/g, "").trim()}`,
      )
      .replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, row: string) => {
        const cols = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(
          (m) =>
            m[1]!
              .replace(/<[^>]+>/g, "")
              .replace(/\|/g, "\\|")
              .trim(),
        );
        return cols.length > 0 ? `\n| ${cols.join(" | ")} |` : "";
      })
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Cloudflare's email obfuscation re-encodes the same address with a fresh token on every request
 * (\`data-cfemail\` / \`/cdn-cgi/l/email-protection#…\`). Normalize those tokens so the source hash and the
 * markdown payload are stable across runs; otherwise every scheduled ingestion would mint new
 * content-addressed chunks even when the documentation did not change.
 */
export function canonicalizeDocsHtml(html: string): string {
  return html
    .replace(/(data-cfemail=")[0-9a-f]+(")/gi, "$1$2")
    .replace(/(\/cdn-cgi\/l\/email-protection#)[0-9a-f]+/gi, "$1");
}

/**
 * Fetch a docs page with the byte cap enforced while the body streams and one deadline covering
 * both the headers and the whole body read. Cleanup never awaits an unbounded stream cancel.
 */
export async function fetchBookStackHtmlBounded(
  url: string,
  fetchImpl: typeof fetch = fetch,
  deadlineMs: number = FETCH_DEADLINE_MS,
  maxBytes: number = MAX_HTML_BYTES,
): Promise<{ html: string; sha256: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, deadlineMs);

  try {
    const timedOutError = (cause?: unknown) =>
      new Error(`${ERR_LP_TIMEOUT}:url=${url}:deadlineMs=${deadlineMs}`, {
        cause,
      });
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "GET",
        headers: { Accept: "text/html" },
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut || controller.signal.aborted) throw timedOutError(error);
      throw error;
    }

    if (res.status < HTTP_OK_MIN || res.status > HTTP_OK_MAX) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`${ERR_LP_FETCH_FAILED}:url=${url}:status=${res.status}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/html")) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`${ERR_LP_CONTENT_TYPE}:url=${url}:got=${contentType}`);
    }

    const body = res.body;
    let rawBuf: Uint8Array;
    if (body === null) {
      rawBuf = new Uint8Array(0);
    } else {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      let oversize = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            oversize = true;
            break;
          }
          chunks.push(value);
        }
      } catch (error) {
        if (timedOut || controller.signal.aborted) throw timedOutError(error);
        throw error;
      } finally {
        if (oversize) {
          // Best-effort: an unbounded cancel() must not defeat the cap/deadline.
          void reader.cancel().catch(() => {});
        }
        try {
          reader.releaseLock();
        } catch {
          // ignore: the stream is already cancelling; the lock releases when cancel settles
        }
      }
      if (oversize) {
        throw new RangeError(`${ERR_LP_OVERSIZE}:url=${url}:bytes>${maxBytes}`);
      }
      rawBuf = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        rawBuf.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }

    const html = canonicalizeDocsHtml(new TextDecoder("utf-8").decode(rawBuf));
    if (/<form[^>]+action=["'][^"']*\/login["']/i.test(html)) {
      throw new Error(`${ERR_LP_AUTH_REDIRECT}:url=${url}`);
    }

    const sha256 = new Bun.CryptoHasher("sha256").update(html).digest("hex");
    return { html, sha256 };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Discovers `/books/<slug>.html` single-page exports linked from `https://docs.linepros.com/`.
 */
export function discoverLibraryBookExports(
  libraryRootUrl: string,
  libraryHtml: string,
  maxBooks: number,
): LineProsBookSourceToml[] {
  const baseOrigin = new URL(libraryRootUrl).origin;
  const linkRegex = /<a\b[^>]*\bhref=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const discovered = new Map<string, LineProsBookSourceToml>();

  for (const m of libraryHtml.matchAll(linkRegex)) {
    if (discovered.size >= maxBooks) break;
    const rawHref = m[1]!.trim();
    let resolvedUrl: URL;
    try {
      resolvedUrl = new URL(rawHref, libraryRootUrl);
    } catch {
      // ignore: a malformed href is skipped during library discovery
      continue;
    }
    if (resolvedUrl.origin !== baseOrigin) continue;

    const bookMatch = resolvedUrl.pathname.match(
      /^\/books\/([a-z0-9-]+)(?:\.html)?$/i,
    );
    if (!bookMatch) continue;

    const slug = bookMatch[1]!.toLowerCase();
    if (discovered.has(slug)) continue;

    const cleanTitle =
      decodeHtmlEntitiesBounded(m[2]!.replace(/<[^>]+>/g, "")).trim() || slug;

    discovered.set(slug, {
      slug,
      title: cleanTitle,
      url: `${baseOrigin}/books/${slug}.html`,
      domain: slug === "create-an-issue" ? "OPS" : "GSLIVE",
      required: false,
    });
  }

  return [...discovered.values()];
}

export function parseBookStackSinglePageHtml(
  book: LineProsBookSourceToml,
  html: string,
  sourceSha256: string,
  anchorLookup: ReadonlyMap<string, LineProsAnchorRuleToml>,
): LineProsDocSection[] {
  const anchorRegex =
    /<(?:div|section|h[1-4])[^>]*\bid=["']((chapter|page)-(\d+))["'][^>]*>/gi;
  const matches = [...html.matchAll(anchorRegex)];

  if (matches.length === 0) {
    throw new Error(`${ERR_LP_PARSE_EMPTY}:book=${book.slug}:url=${book.url}`);
  }

  const encoder = new TextEncoder();
  const sections: LineProsDocSection[] = [];

  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]!;
    const next = matches[i + 1];
    // The anchor regex above guarantees the `(chapter|page)-N` shape.
    const anchorId = current[1]! as LineProsAnchorId;
    const kind = current[2]!.toLowerCase() as "chapter" | "page";
    const numericId = Number.parseInt(current[3]!, 10);
    const startIdx = current.index ?? 0;
    const endIdx = next?.index ?? html.length;

    const sliceHtml = html.slice(startIdx, endIdx);
    const headingMatch = sliceHtml.match(/<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/i);
    const rule = anchorLookup.get(`${book.slug}:${anchorId}`);
    const title = headingMatch
      ? decodeHtmlEntitiesBounded(
          headingMatch[1]!.replace(/<[^>]+>/g, ""),
        ).trim()
      : (rule?.label ?? anchorId);

    const mdBody = htmlFragmentToMarkdown(sliceHtml);
    const fullMd = [
      "---",
      `book: ${book.slug}`,
      `anchor: ${anchorId}`,
      `role: ${rule?.role ?? "unmapped"}`,
      `subsystem: ${rule?.subsystem ?? "unmapped"}`,
      `title: ${JSON.stringify(title)}`,
      `source_url: "${book.url}#${anchorId}"`,
      `source_sha256: ${sourceSha256}`,
      "---",
      "",
      mdBody,
      "",
    ].join("\n");

    const mdBytes = encoder.encode(fullMd);
    const markdownSha256 = new Bun.CryptoHasher("sha256")
      .update(mdBytes)
      .digest("hex");

    const entityIds = [
      ...new Set(
        [
          ...mdBody.matchAll(
            /\(ID:\s*(\d+)\)|\b(?:marketId|sportId|leagueId|profileId|eventId)["']?\s*[:=]\s*(\d+)/gi,
          ),
        ]
          .map((m) => Number.parseInt(m[1] ?? m[2] ?? "0", 10))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    ].sort((a, b) => a - b);

    const zcacheKeys = [
      ...new Set(
        [...mdBody.matchAll(/\bzcached-[a-zA-Z0-9_-]+/g)].map((m) => m[0]!),
      ),
    ].sort();

    sections.push({
      bookSlug: book.slug,
      anchorId,
      kind,
      numericId,
      profileDomainRole: rule?.role ?? null,
      subsystem: rule?.subsystem ?? null,
      title,
      sourceUrl: `${book.url}#${anchorId}`,
      markdownSha256,
      markdownBytes: mdBytes.byteLength,
      entityIds,
      zcacheKeys,
      markdown: fullMd,
    });
  }

  return sections;
}

/**
 * Ingests the complete LinePros documentation library (`docs.linepros.com/` +
 * `manager-tools-users-guide.html` + `pam-manual-v2.html` + `create-an-issue.html`),
 * validates all 11 required Manager Tools anchors, uploads 64 KiB R2 chunks,
 * and CAS-promotes `manifests/linepros-docs/latest`.
 */
export async function ingestLineProsLibraryToR2(opts: {
  readonly transport: R2CasTransport;
  readonly clock: WallClock;
  readonly versionTuple: readonly [string, string, string];
  readonly bunLockSha256: string;
  readonly actor: string;
  readonly manifestConfig?: LineProsSourcesManifestToml;
  readonly rawManifestText?: string;
  readonly fetchImpl?: typeof fetch;
  /** Minimum discovered book links; defaults to MIN_DISCOVERED_BOOKS (set 0 in small fixtures). */
  readonly minDiscoveredBooks?: number;
  /** If the payload hash equals the published manifest's, return it without writing anything. */
  readonly skipIfUnchanged?: boolean;
  /** Continue with the explicit books when root discovery fails or lands below the floor. */
  readonly allowDiscoveryFailure?: boolean;
}): Promise<LineProsDocsManifest> {
  const rawToml = opts.rawManifestText ?? rawSourcesTomlText;
  const injected = opts.manifestConfig;
  let source: LineProsSourcesManifestToml;
  if (injected !== undefined && opts.rawManifestText === undefined) {
    // Test/consumer override is authoritative when no raw text accompanies it.
    source = injected;
  } else {
    // Independent parse of the raw text must match the TOML-loader object (provenance parity).
    const parsedFromText = Bun.TOML.parse(rawToml) as unknown;
    const candidate = injected ?? sourcesToml;
    if (!Bun.deepEquals(candidate, parsedFromText)) {
      throw new Error(ERR_LP_TOML_DRIFT);
    }
    source = candidate;
  }
  const cfg = validateManifestToml(source);
  const sourcesTomlSha256 = new Bun.CryptoHasher("sha256")
    .update(rawToml)
    .digest("hex");

  const anchorLookup = new Map<string, LineProsAnchorRuleToml>();
  for (let i = 0; i < cfg.anchor.length; i++) {
    const a = cfg.anchor[i]!;
    anchorLookup.set(`${a.book_slug}:${a.anchor_id}`, a);
  }

  const booksBySlug = new Map<
    string,
    { spec: LineProsBookSourceToml; discovered: boolean }
  >();
  for (let i = 0; i < cfg.book.length; i++) {
    const b = cfg.book[i]!;
    booksBySlug.set(b.slug, { spec: b, discovered: false });
  }

  const minDiscoveredBooks = opts.minDiscoveredBooks ?? MIN_DISCOVERED_BOOKS;
  let libraryRootSha256: string | null = null;
  if (cfg.meta.discover_additional_books) {
    let discoveredBooks: LineProsBookSourceToml[] = [];
    try {
      // The index fetch gets the same transient retry as a book: a single network blip on the
      // root must not fail the whole scheduled run.
      let rootRes: { html: string; sha256: string } | null = null;
      let rootError: unknown = null;
      for (let attempt = 1; attempt <= MAX_BOOK_ATTEMPTS; attempt += 1) {
        try {
          rootRes = await fetchBookStackHtmlBounded(
            cfg.meta.library_root_url,
            opts.fetchImpl,
          );
          break;
        } catch (error) {
          rootError = error;
          if (attempt < MAX_BOOK_ATTEMPTS && isTransientBookError(error)) {
            await Bun.sleep(BOOK_RETRY_DELAY_MS);
            continue;
          }
          break;
        }
      }
      if (rootRes === null) throw rootError;
      libraryRootSha256 = rootRes.sha256;
      discoveredBooks = discoverLibraryBookExports(
        cfg.meta.library_root_url,
        rootRes.html,
        cfg.meta.max_discovered_books,
      );
      if (discoveredBooks.length < minDiscoveredBooks) {
        // A reduced/partial index page must not silently shrink the registry: retry once, then fail.
        await Bun.sleep(BOOK_RETRY_DELAY_MS);
        const retryRes = await fetchBookStackHtmlBounded(
          cfg.meta.library_root_url,
          opts.fetchImpl,
        );
        libraryRootSha256 = retryRes.sha256;
        discoveredBooks = discoverLibraryBookExports(
          cfg.meta.library_root_url,
          retryRes.html,
          cfg.meta.max_discovered_books,
        );
        if (discoveredBooks.length < minDiscoveredBooks) {
          throw new Error(
            `${ERR_LP_DISCOVERY_DEGRADED}:discovered=${discoveredBooks.length}:min=${minDiscoveredBooks}`,
          );
        }
      }
    } catch (error) {
      // Explicit opt-in: keep the explicit books when discovery fails or is degraded.
      // libraryRootSha256 stays null so the manifest records that discovery was not used.
      if (opts.allowDiscoveryFailure !== true) throw error;
      libraryRootSha256 = null;
      discoveredBooks = [];
    }
    for (let i = 0; i < discoveredBooks.length; i++) {
      const d = discoveredBooks[i]!;
      if (
        !booksBySlug.has(d.slug) &&
        booksBySlug.size < cfg.meta.max_discovered_books
      ) {
        booksBySlug.set(d.slug, { spec: d, discovered: true });
      }
    }
  }

  const bookSummaries: LineProsBookSummary[] = [];
  const allSections: LineProsDocSection[] = [];
  const seenAnchorKeys = new Set<string>();
  const globalIds = new Set<number>();
  const globalZCache = new Set<string>();
  const unavailableBooks: { slug: string; url: string; error: string }[] = [];

  for (const { spec, discovered } of booksBySlug.values()) {
    let lastError: unknown;
    let ingested = false;
    for (
      let attempt = 1;
      attempt <= MAX_BOOK_ATTEMPTS && !ingested;
      attempt += 1
    ) {
      try {
        const { html, sha256 } = await fetchBookStackHtmlBounded(
          spec.url,
          opts.fetchImpl,
        );
        const parsed = parseBookStackSinglePageHtml(
          spec,
          html,
          sha256,
          anchorLookup,
        );

        bookSummaries.push({
          slug: spec.slug,
          title: spec.title,
          url: spec.url,
          domain: spec.domain,
          discoveredFromLibrary: discovered,
          sourceSha256: sha256,
          sectionCount: parsed.length,
        });

        for (let j = 0; j < parsed.length; j++) {
          const sec = parsed[j]!;
          allSections.push(sec);
          seenAnchorKeys.add(`${sec.bookSlug}:${sec.anchorId}`);
          for (const id of sec.entityIds) globalIds.add(id);
          for (const k of sec.zcacheKeys) globalZCache.add(k);
        }
        ingested = true;
      } catch (error) {
        lastError = error;
        // One retry for transient failures (challenge pages, 5xx, timeouts, network blips);
        // this covers optional discovered books too. Required books throw if it still fails.
        if (attempt < MAX_BOOK_ATTEMPTS && isTransientBookError(error)) {
          await Bun.sleep(BOOK_RETRY_DELAY_MS);
          continue;
        }
        break;
      }
    }
    if (!ingested) {
      if (spec.required) throw lastError;
      unavailableBooks.push({
        slug: spec.slug,
        url: spec.url,
        error:
          lastError instanceof Error ? lastError.message : String(lastError),
      });
    }
  }

  // Assert all 11 configured Manager Tools anchors were resolved
  for (const requiredKey of anchorLookup.keys()) {
    if (!seenAnchorKeys.has(requiredKey)) {
      throw new Error(`${ERR_LP_MISSING_REQUIRED_ANCHOR}:${requiredKey}`);
    }
  }

  const encoder = new TextEncoder();
  const payloadBytes = encoder.encode(JSON.stringify(allSections));
  const payloadSha256 = new Bun.CryptoHasher("sha256")
    .update(payloadBytes)
    .digest("hex");

  const chunkSlices: { key: string; bytes: Uint8Array }[] = [];
  for (
    let offset = 0;
    offset < payloadBytes.byteLength;
    offset += R2_CHUNK_BYTES
  ) {
    const slice = payloadBytes.subarray(
      offset,
      Math.min(offset + R2_CHUNK_BYTES, payloadBytes.byteLength),
    );
    const chunkSha = new Bun.CryptoHasher("sha256").update(slice).digest("hex");
    chunkSlices.push({ key: `chunks/${chunkSha}.bin`, bytes: slice });
  }
  const chunkKeys = chunkSlices.map((chunk) => chunk.key);

  const candidateContent: LineProsDocsManifestContent = {
    schemaVersion: 2,
    versionTuple: opts.versionTuple,
    bunVersion: Bun.version,
    bunRevision: Bun.revision,
    bunLockSha256: opts.bunLockSha256,
    sourcesTomlSha256,
    libraryRootSha256,
    actor: opts.actor,
    totalBooks: bookSummaries.length,
    totalSections: allSections.length,
    books: bookSummaries,
    zcacheKeys: [...globalZCache].sort(),
    entityIds: [...globalIds].sort((a, b) => a - b),
    chunkKeys,
    payloadSha256,
    sections: allSections.map(({ markdown: _omit, ...meta }) => meta),
    unavailableBooks,
  };

  let existingManifest: LineProsDocsManifest | null = null;
  if (
    opts.skipIfUnchanged === true &&
    opts.transport.readManifest !== undefined
  ) {
    try {
      const existingText = await opts.transport.readManifest(
        LINEPROS_MANIFEST_KEY,
      );
      if (existingText !== null) {
        const parsed: unknown = JSON.parse(existingText);
        if (typeof parsed === "object" && parsed !== null) {
          const existing = parsed as LineProsDocsManifest;
          // Comparing the whole identity (not just payloadSha256) proves the existing manifest
          // is both current and well-formed before returning it as unchanged.
          if (
            Bun.deepEquals(
              manifestIdentity(existing),
              manifestContentIdentity(candidateContent),
            )
          ) {
            return { ...existing, unchanged: true };
          }
          existingManifest = existing;
        }
      }
    } catch {
      // ignore: unreadable/older/corrupt manifest falls through to a normal publish
    }
  }

  // The payload bytes may already be published even when manifest metadata changed (TOML hash,
  // commit, library root page, ...): reuse their content-addressed chunk keys and skip uploads.
  const reuseChunks =
    existingManifest !== null &&
    existingManifest.payloadSha256 === payloadSha256 &&
    Array.isArray(existingManifest.chunkKeys) &&
    Bun.deepEquals(existingManifest.chunkKeys, chunkKeys);
  const writeId = generateWriteIdHex();
  if (!reuseChunks) {
    for (const chunk of chunkSlices) {
      await opts.transport.putChunk(chunk.key, chunk.bytes, writeId);
    }
  }

  for (let attempt = 0; attempt <= MAX_CAS_RETRIES; attempt++) {
    const head = await opts.transport.headManifest(LINEPROS_MANIFEST_KEY);
    const nextGen = (head.generationU32 + 1) >>> 0;
    const publishedAtMs = opts.clock.nowMs();

    const manifest: LineProsDocsManifest = {
      ...candidateContent,
      generationU32: nextGen,
      publishedAtMs,
    };

    const manifestBytes = encoder.encode(JSON.stringify(manifest));
    const idempotencyKey = `linepros-docs:${payloadSha256}:gen-${nextGen}`;

    try {
      await opts.transport.putManifestCas(
        LINEPROS_MANIFEST_KEY,
        manifestBytes,
        head.etag,
        idempotencyKey,
        writeId,
      );
      return manifest;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isCasConflict =
        new RegExp(`\\b${HTTP_PRECONDITION_FAILED}\\b`).test(msg) ||
        /precondition/i.test(msg);
      if (!isCasConflict) {
        // A network/auth/validation failure on the manifest write is not a lost CAS race;
        // keep the original error instead of retrying or relabeling it.
        throw err;
      }
      if (attempt === MAX_CAS_RETRIES) {
        throw new Error(`${ERR_CF_CAS_CONFLICT}:attempts=${attempt + 1}`, {
          cause: err,
        });
      }
      const jitterMs = computeFullJitterBackoffMs(attempt);
      if (jitterMs > 0) {
        await new Promise((r) => setTimeout(r, jitterMs));
      }
    }
  }

  throw new Error(ERR_CF_CAS_CONFLICT);
}
