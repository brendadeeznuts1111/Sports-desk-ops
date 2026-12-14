/**
 * @file packages/sportsdesk-ops/src/catalog/linepros_docs_r2_ingest.ts
 * @description Fetch LinePros book HTML, split `chapter-N` / `page-N` anchors
 * into markdown, and publish 64 KiB content-addressed chunks plus a
 * compare-and-swap manifest through an injected transport.
 *
 * The body cap is enforced while the stream is read. `AbortSignal.timeout`
 * covers headers and the rest of the body. Library discovery is off unless
 * a caller opts in, and discovered books are recorded, never fetched.
 * Only HTTP 412 / precondition failures are retried.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import sourcesToml from "../../../../design/linepros.sources.toml" with { type: "toml" };
import {
  errorMessage,
  isRecord,
  isTimeoutOrAbortError,
  sha256Hex,
} from "../../../../lib/shared_primitives.ts";
import {
  decodeEntities,
  stripNonContent,
} from "../../../../lib/ticket_html.ts";

const SOURCE_TOML_URL = new URL(
  "../../../../design/linepros.sources.toml",
  import.meta.url,
);
const REPO_ROOT_URL = new URL("../../../../", import.meta.url);

const UINT32_MAX = 4_294_967_295;
const HTML_CAP_FLOOR = 12 * 1024 * 1024;
const HTML_CAP_CEILING = 32 * 1024 * 1024;
const ANCHOR_ID = /^(?:chapter|page)-\d+$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ROLE = /^[a-z][a-z0-9_]*$/;
const GROUP = /^[A-Z][A-Z0-9_]{0,31}$/;
const DOCS_ORIGIN = "https://docs.linepros.com";
const LOGIN_LOCATION = /(?:^|\/)(?:login|sign-in|signin|auth)(?:\/|$|\?|#)/i;

export const ERR_LP_FETCH_FAILED = "ERR_LP_FETCH_FAILED";
export const ERR_LP_CONTENT_TYPE = "ERR_LP_CONTENT_TYPE";
export const ERR_LP_AUTH_REDIRECT = "ERR_LP_AUTH_REDIRECT";
export const ERR_LP_OVERSIZE = "ERR_LP_OVERSIZE";
export const ERR_LP_PARSE_EMPTY = "ERR_LP_PARSE_EMPTY";
export const ERR_LP_MISSING_REQUIRED_ANCHOR = "ERR_LP_MISSING_REQUIRED_ANCHOR";
export const ERR_CF_CAS_CONFLICT = "ERR_CF_CAS_CONFLICT";
export const ERR_LP_TIMEOUT = "ERR_LP_TIMEOUT";
export const ERR_LP_TOML_INVALID = "ERR_LP_TOML_INVALID";
export const ERR_LP_DUPLICATE_ANCHOR = "ERR_LP_DUPLICATE_ANCHOR";
export const ERR_LP_EMPTY_TITLE = "ERR_LP_EMPTY_TITLE";
export const ERR_LP_HTML_STRUCTURE = "ERR_LP_HTML_STRUCTURE";
export const ERR_LP_EMPTY_PAYLOAD = "ERR_LP_EMPTY_PAYLOAD";
export const ERR_LP_GENERATION_RANGE = "ERR_LP_GENERATION_RANGE";
export const ERR_LP_MANIFEST_CORRUPT = "ERR_LP_MANIFEST_CORRUPT";
export const ERR_LP_WEAK_ETAG = "ERR_LP_WEAK_ETAG";
export const ERR_LP_CHARSET = "ERR_LP_CHARSET";
export const ERR_LP_OPTION_INVALID = "ERR_LP_OPTION_INVALID";

export interface LineprosDocsErrorContext {
  readonly url?: string;
  readonly book?: string;
  readonly anchor?: string;
  readonly status?: number;
  readonly bytes?: number;
  readonly cause?: unknown;
}

export class LineprosDocsIngestError extends Error {
  readonly code: string;
  readonly url?: string;
  readonly book?: string;
  readonly anchor?: string;
  readonly status?: number;
  readonly bytes?: number;

  constructor(
    code: string,
    message: string,
    context: LineprosDocsErrorContext = {},
  ) {
    super(
      message,
      context.cause === undefined ? undefined : { cause: context.cause },
    );
    this.name = "LineprosDocsIngestError";
    this.code = code;
    if (context.url !== undefined) this.url = context.url;
    if (context.book !== undefined) this.book = context.book;
    if (context.anchor !== undefined) this.anchor = context.anchor;
    if (context.status !== undefined) this.status = context.status;
    if (context.bytes !== undefined) this.bytes = context.bytes;
  }
}

export interface LineprosAnchorSpec {
  readonly id: string;
  readonly role: string;
  readonly subsystem?: string;
}

export interface LineprosBookSpec {
  readonly slug: string;
  readonly group: string;
  readonly url: string;
  readonly anchors: readonly LineprosAnchorSpec[];
}

export interface LineprosSources {
  readonly libraryUrl: string;
  readonly discoverLibrary: boolean;
  readonly fetch: {
    readonly maxHtmlBytes: number;
    readonly timeoutMs: number;
  };
  readonly publish: {
    readonly manifestKey: string;
    readonly chunkBytes: number;
    readonly casMaxRetries: number;
  };
  readonly books: readonly LineprosBookSpec[];
  readonly sourceManifestSha256: string;
}

export interface LineprosDiscoveredBook {
  readonly slug: string;
  readonly url: string;
}

export interface LineprosDocsManifestHead {
  readonly etag: string | null;
  readonly body: Uint8Array | null;
}

/**
 * Injected R2 compare-and-swap transport. Chunks are immutable and
 * content-addressed. There is no delete.
 */
export interface LineprosDocsR2Transport {
  headManifest(key: string): Promise<LineprosDocsManifestHead>;
  putChunk(key: string, bytes: Uint8Array, writeId: string): Promise<void>;
  putManifestCas(
    key: string,
    body: Uint8Array,
    ifMatchEtag: string | null,
    idempotencyKey: string,
    writeId: string,
  ): Promise<{ readonly etag: string }>;
}

export interface LineprosPublishedSection {
  readonly key: string;
  readonly book: string;
  readonly anchor: string;
  readonly role?: string;
  readonly subsystem?: string;
  readonly title: string;
  readonly sourceUrl: string;
  readonly sourceSha256: string;
  readonly markdown: string;
}

export interface LineprosDocsPublishResult {
  readonly manifestKey: string;
  readonly generationU32: number;
  readonly etag: string;
  readonly sourceManifestSha256: string;
  readonly payloadSha256: string;
  readonly chunkKeys: readonly string[];
  readonly sections: readonly LineprosPublishedSection[];
  readonly discoveredBooks: readonly LineprosDiscoveredBook[];
  readonly casWrite: string;
}

export type LineprosDocsFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

interface HtmlByteRead {
  readonly done: boolean;
  readonly value?: Uint8Array;
}

interface HtmlByteReader {
  read(): Promise<HtmlByteRead>;
  cancel(): Promise<void>;
  releaseLock(): void;
}

export interface LineprosDocsPublishOptions {
  readonly transport: LineprosDocsR2Transport;
  readonly fetchImpl?: LineprosDocsFetch;
  readonly sources?: LineprosSources;
  readonly discoverLibrary?: boolean;
  readonly maxHtmlBytes?: number;
  readonly timeoutMs?: number;
  readonly chunkBytes?: number;
  readonly casMaxRetries?: number;
  readonly nowMs?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly randomUnit?: () => number;
  readonly casWrite?: string;
}

export interface LineprosExtractedSection {
  readonly anchor: string;
  readonly title: string;
  readonly html: string;
  readonly role?: string;
  readonly subsystem?: string;
}

function invalid(message: string): LineprosDocsIngestError {
  return new LineprosDocsIngestError(
    ERR_LP_TOML_INVALID,
    `${ERR_LP_TOML_INVALID}: ${message}`,
  );
}

function assertOnlyKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw invalid(`${what} has unknown key ${key}`);
    }
  }
}

function expectRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(`${what} must be a table`);
  return value;
}

function expectString(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalid(`${what} must be a non-empty string`);
  }
  return value.trim();
}

function expectInt(
  value: unknown,
  what: string,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw invalid(`${what} must be an integer`);
  }
  if (value < min || value > max) {
    throw invalid(`${what} must be between ${min} and ${max}`);
  }
  return value;
}

function yamlQuote(value: string): string {
  return `"${value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")}"`;
}

export class LineprosSourceManifest {
  static repoRoot(): string {
    return fileURLToPath(REPO_ROOT_URL);
  }

  static parse(raw: unknown): Omit<LineprosSources, "sourceManifestSha256"> {
    const root = expectRecord(raw, "sources");
    assertOnlyKeys(
      root,
      ["library_url", "discover_library", "fetch", "publish", "books"],
      "sources",
    );
    const libraryUrl = expectString(root.library_url, "library_url");
    let library: URL;
    try {
      library = new URL(libraryUrl);
    } catch (cause) {
      throw invalid(`library_url is not a URL (${errorMessage(cause)})`);
    }
    if (library.origin !== DOCS_ORIGIN) {
      throw invalid("library_url must use https://docs.linepros.com");
    }
    if (root.discover_library !== false) {
      throw invalid("discover_library must be false in the source manifest");
    }

    const fetchTable = expectRecord(root.fetch, "fetch");
    assertOnlyKeys(fetchTable, ["max_html_bytes", "timeout_ms"], "fetch");
    const maxHtmlBytes = expectInt(
      fetchTable.max_html_bytes,
      "fetch.max_html_bytes",
      HTML_CAP_FLOOR,
      HTML_CAP_CEILING,
    );
    const timeoutMs = expectInt(
      fetchTable.timeout_ms,
      "fetch.timeout_ms",
      10_000,
      120_000,
    );

    const publish = expectRecord(root.publish, "publish");
    assertOnlyKeys(
      publish,
      ["manifest_key", "chunk_bytes", "cas_max_retries"],
      "publish",
    );
    const manifestKey = expectString(
      publish.manifest_key,
      "publish.manifest_key",
    );
    if (manifestKey !== "manifests/linepros-docs/latest") {
      throw invalid(
        "publish.manifest_key must be manifests/linepros-docs/latest",
      );
    }
    const chunkBytes = expectInt(
      publish.chunk_bytes,
      "publish.chunk_bytes",
      65_536,
      65_536,
    );
    const casMaxRetries = expectInt(
      publish.cas_max_retries,
      "publish.cas_max_retries",
      0,
      8,
    );

    if (!Array.isArray(root.books) || root.books.length === 0) {
      throw invalid("books must be a non-empty array");
    }
    const seen = new Set<string>();
    const books: LineprosBookSpec[] = [];
    for (const entry of root.books) {
      books.push(LineprosSourceManifest.parseBook(entry, seen));
    }
    return {
      libraryUrl,
      discoverLibrary: false,
      fetch: { maxHtmlBytes, timeoutMs },
      publish: { manifestKey, chunkBytes, casMaxRetries },
      books,
    };
  }

  private static parseBook(
    entry: unknown,
    seen: Set<string>,
  ): LineprosBookSpec {
    const book = expectRecord(entry, "book");
    assertOnlyKeys(book, ["slug", "group", "url", "anchors"], "book");
    const slug = expectString(book.slug, "book.slug");
    if (!SLUG.test(slug)) throw invalid(`book.slug is not a slug: ${slug}`);
    if (seen.has(slug)) throw invalid(`duplicate book slug ${slug}`);
    seen.add(slug);
    const group = expectString(book.group, "book.group");
    if (!GROUP.test(group))
      throw invalid(`book.group is not a label: ${group}`);
    const url = expectString(book.url, "book.url");
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (cause) {
      throw invalid(`book.url is not a URL (${errorMessage(cause)})`);
    }
    if (parsed.origin !== DOCS_ORIGIN) {
      throw invalid(`book.url must use ${DOCS_ORIGIN}`);
    }
    if (parsed.pathname !== `/books/${slug}.html`) {
      throw invalid(`book.url path must be /books/${slug}.html`);
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw invalid("book.url must not carry credentials");
    }
    const anchors =
      book.anchors === undefined
        ? []
        : LineprosSourceManifest.parseAnchors(book.anchors, slug);
    return { slug, group, url, anchors };
  }

  private static parseAnchors(
    raw: unknown,
    slug: string,
  ): LineprosAnchorSpec[] {
    if (!Array.isArray(raw)) throw invalid(`${slug} anchors must be an array`);
    const seen = new Set<string>();
    const anchors: LineprosAnchorSpec[] = [];
    for (const entry of raw) {
      const anchor = expectRecord(entry, `${slug} anchor`);
      assertOnlyKeys(anchor, ["id", "role", "subsystem"], `${slug} anchor`);
      const id = expectString(anchor.id, `${slug} anchor.id`);
      if (!ANCHOR_ID.test(id)) {
        throw invalid(`${slug} anchor id is not chapter-N or page-N: ${id}`);
      }
      if (seen.has(id)) throw invalid(`${slug} duplicate anchor ${id}`);
      seen.add(id);
      const role = expectString(anchor.role, `${slug} ${id} role`);
      if (!ROLE.test(role)) {
        throw invalid(`${slug} ${id} role is not snake_case: ${role}`);
      }
      if (anchor.subsystem === undefined) {
        anchors.push({ id, role });
        continue;
      }
      const subsystem = expectString(
        anchor.subsystem,
        `${slug} ${id} subsystem`,
      );
      LineprosSourceManifest.assertSubsystemFile(subsystem);
      anchors.push({ id, role, subsystem });
    }
    return anchors;
  }

  /** A subsystem binding must name a file that already exists in this repo. */
  static assertSubsystemFile(subsystem: string): void {
    if (
      isAbsolute(subsystem) ||
      subsystem.includes("\\") ||
      subsystem.split("/").includes("..")
    ) {
      throw invalid(`subsystem is not a repo-relative file: ${subsystem}`);
    }
    const root = resolve(LineprosSourceManifest.repoRoot());
    const resolved = resolve(root, subsystem);
    const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
    if (!resolved.startsWith(rootPrefix)) {
      throw invalid(`subsystem escapes the repo: ${subsystem}`);
    }
    if (relative(root, resolved).startsWith("..")) {
      throw invalid(`subsystem escapes the repo: ${subsystem}`);
    }
    if (!existsSync(resolved) || !statSync(resolved).isFile()) {
      throw invalid(`subsystem is not a file in this repo: ${subsystem}`);
    }
  }
}

const SOURCE_MANIFEST_SHA256 = sha256Hex(
  readFileSync(fileURLToPath(SOURCE_TOML_URL)),
);
const PARSED_SOURCES = LineprosSourceManifest.parse(sourcesToml);

export const LINEPROS_SOURCES: LineprosSources = {
  ...PARSED_SOURCES,
  sourceManifestSha256: SOURCE_MANIFEST_SHA256,
};

export const LINEPROS_DOCS_MANIFEST_KEY = LINEPROS_SOURCES.publish.manifestKey;
export const LINEPROS_DOCS_CHUNK_BYTES = LINEPROS_SOURCES.publish.chunkBytes;
export const LINEPROS_DOCS_CAS_MAX_RETRIES =
  LINEPROS_SOURCES.publish.casMaxRetries;
export const LINEPROS_DOCS_MAX_HTML_BYTES = LINEPROS_SOURCES.fetch.maxHtmlBytes;
export const LINEPROS_DOCS_FETCH_TIMEOUT_MS = LINEPROS_SOURCES.fetch.timeoutMs;

export class LineprosHtmlSections {
  /** A login form or refresh, and no chapter/page heading, is not a docs book. */
  static isAuthDocument(html: string): boolean {
    if (/<h1\b[^>]*\bid\s*=\s*["'](?:chapter|page)-\d+["']/i.test(html)) {
      return false;
    }
    if (/<input\b[^>]*\btype\s*=\s*["']password["']/i.test(html)) return true;
    if (
      /<form\b[^>]*\baction\s*=\s*["'][^"']*(?:login|sign-in|signin|auth)/i.test(
        html,
      )
    ) {
      return true;
    }
    return /http-equiv\s*=\s*["']refresh["'][^>]*login/i.test(html);
  }

  static compareAnchor(left: string, right: string): number {
    return left.localeCompare(right, "en", { numeric: true });
  }

  static extract(
    html: string,
    book: LineprosBookSpec,
  ): LineprosExtractedSection[] {
    const found = LineprosHtmlSections.anchorSections(html);
    if (found.length === 0) {
      throw new LineprosDocsIngestError(
        ERR_LP_PARSE_EMPTY,
        `${ERR_LP_PARSE_EMPTY}: ${book.slug} has no chapter or page anchors`,
        {
          book: book.slug,
          url: book.url,
          bytes: new TextEncoder().encode(html).byteLength,
        },
      );
    }

    const seen = new Set<string>();
    for (const section of found) {
      if (seen.has(section.anchor)) {
        throw new LineprosDocsIngestError(
          ERR_LP_DUPLICATE_ANCHOR,
          `${ERR_LP_DUPLICATE_ANCHOR}: ${book.slug}:${section.anchor}`,
          { book: book.slug, url: book.url, anchor: section.anchor },
        );
      }
      seen.add(section.anchor);
    }

    const missing = book.anchors
      .map((anchor) => anchor.id)
      .filter((id) => !seen.has(id))
      .sort(LineprosHtmlSections.compareAnchor);
    if (missing.length > 0) {
      throw new LineprosDocsIngestError(
        ERR_LP_MISSING_REQUIRED_ANCHOR,
        `${ERR_LP_MISSING_REQUIRED_ANCHOR}: ${book.slug} missing ${missing.join(",")}`,
        {
          book: book.slug,
          url: book.url,
          anchor: missing.join(","),
        },
      );
    }

    const specById = new Map(book.anchors.map((anchor) => [anchor.id, anchor]));
    return found.map((section) => {
      if (section.title.length === 0) {
        throw new LineprosDocsIngestError(
          ERR_LP_EMPTY_TITLE,
          `${ERR_LP_EMPTY_TITLE}: ${book.slug}:${section.anchor}`,
          { book: book.slug, url: book.url, anchor: section.anchor },
        );
      }
      const spec = specById.get(section.anchor);
      const extracted: LineprosExtractedSection = {
        anchor: section.anchor,
        title: section.title,
        html: section.html,
      };
      if (spec === undefined) return extracted;
      if (spec.subsystem === undefined) {
        return { ...extracted, role: spec.role };
      }
      return { ...extracted, role: spec.role, subsystem: spec.subsystem };
    });
  }

  static toDocument(
    book: LineprosBookSpec,
    section: LineprosExtractedSection,
  ): {
    readonly sourceUrl: string;
    readonly sourceSha256: string;
    readonly markdown: string;
  } {
    const sourceUrl =
      section.anchor === "document"
        ? book.url
        : `${book.url}#${section.anchor}`;
    const sourceSha256 = sha256Hex(section.html);
    const lines = [
      "---",
      `book: ${yamlQuote(book.slug)}`,
      `anchor: ${yamlQuote(section.anchor)}`,
    ];
    if (section.role !== undefined)
      lines.push(`role: ${yamlQuote(section.role)}`);
    if (section.subsystem !== undefined) {
      lines.push(`subsystem: ${yamlQuote(section.subsystem)}`);
    }
    lines.push(
      `title: ${yamlQuote(section.title)}`,
      `source_url: ${yamlQuote(sourceUrl)}`,
      `source_sha256: ${yamlQuote(sourceSha256)}`,
      "---",
      "",
    );
    const body = LineprosHtmlSections.toMarkdown(section.html);
    return {
      sourceUrl,
      sourceSha256,
      markdown: `${lines.join("\n")}${body}`,
    };
  }

  static discover(
    html: string,
    libraryUrl: string,
    knownSlugs: ReadonlySet<string>,
  ): LineprosDiscoveredBook[] {
    const found = new Map<string, string>();
    const rewriter = new HTMLRewriter().on("a", {
      element(element) {
        const className = element.getAttribute("class") ?? "";
        if (!className.split(/\s+/).includes("grid-card")) return;
        const href = element.getAttribute("href");
        if (href === null || href.length === 0 || href.startsWith("#")) return;
        let absolute: URL;
        try {
          absolute = new URL(href, libraryUrl);
        } catch (cause) {
          // ignore: unparseable library card href is not a book link
          void cause;
          return;
        }
        if (absolute.protocol !== "https:" && absolute.protocol !== "http:") {
          return;
        }
        const slug = LineprosHtmlSections.slugFromPath(absolute.pathname);
        if (slug === null || knownSlugs.has(slug) || found.has(slug)) return;
        found.set(slug, absolute.toString());
      },
    });
    rewriter.transform(html);
    return [...found.entries()]
      .sort((left, right) => left[0].localeCompare(right[0], "en"))
      .map(([slug, url]) => ({ slug, url }));
  }

  static toMarkdown(html: string): string {
    const chunks: string[] = [];
    const listStack: number[] = [];
    let preDepth = 0;
    const rewriter = new HTMLRewriter()
      .on("script, style, noscript, template, svg, img, input", {
        element(element) {
          element.remove();
        },
      })
      .on("h1, h2, h3, h4, h5, h6", {
        element(element) {
          const level = Number(element.tagName.slice(1));
          const marks =
            Number.isInteger(level) && level >= 1 && level <= 6
              ? "#".repeat(level)
              : "#";
          chunks.push(`\n${marks} `);
          if (element.canHaveContent !== false) {
            element.onEndTag(() => {
              chunks.push("\n\n");
            });
          }
        },
      })
      .on("p", {
        element(element) {
          if (element.canHaveContent === false) return;
          element.onEndTag(() => {
            chunks.push(listStack.length > 0 ? "\n" : "\n\n");
          });
        },
      })
      .on("div, article, section, blockquote", {
        element(element) {
          if (element.canHaveContent === false) return;
          element.onEndTag(() => {
            chunks.push("\n");
          });
        },
      })
      .on("br", {
        element() {
          chunks.push("\n");
        },
      })
      .on("hr", {
        element() {
          chunks.push("\n\n---\n\n");
        },
      })
      .on("ol", {
        element(element) {
          const startRaw = element.getAttribute("start");
          const start = startRaw === null ? 1 : Number(startRaw);
          listStack.push(Number.isInteger(start) && start > 0 ? start - 1 : 0);
          if (element.canHaveContent !== false) {
            element.onEndTag(() => {
              listStack.pop();
              chunks.push("\n");
            });
          }
        },
      })
      .on("ul", {
        element(element) {
          listStack.push(-1);
          if (element.canHaveContent !== false) {
            element.onEndTag(() => {
              listStack.pop();
              chunks.push("\n");
            });
          }
        },
      })
      .on("li", {
        element(element) {
          const top = listStack[listStack.length - 1];
          if (top === undefined || top < 0) {
            chunks.push("\n- ");
          } else {
            const next = top + 1;
            listStack[listStack.length - 1] = next;
            chunks.push(`\n${String(next)}. `);
          }
          if (element.canHaveContent !== false) {
            element.onEndTag(() => {
              chunks.push("\n");
            });
          }
        },
      })
      .on("strong, b", {
        element(element) {
          chunks.push("**");
          if (element.canHaveContent !== false) {
            element.onEndTag(() => {
              chunks.push("**");
            });
          }
        },
      })
      .on("em, i", {
        element(element) {
          chunks.push("*");
          if (element.canHaveContent !== false) {
            element.onEndTag(() => {
              chunks.push("*");
            });
          }
        },
      })
      .on("pre", {
        element(element) {
          preDepth += 1;
          chunks.push("\n```\n");
          if (element.canHaveContent !== false) {
            element.onEndTag(() => {
              preDepth -= 1;
              chunks.push("\n```\n");
            });
          }
        },
      })
      .on("code", {
        element(element) {
          if (preDepth > 0) return;
          chunks.push("`");
          if (element.canHaveContent !== false) {
            element.onEndTag(() => {
              chunks.push("`");
            });
          }
        },
      })
      .on("a", {
        element(element) {
          const href = element.getAttribute("href") ?? "";
          const usable =
            href.startsWith("https://") ||
            href.startsWith("http://") ||
            href.startsWith("/") ||
            href.startsWith("#");
          if (!usable || element.canHaveContent === false) return;
          chunks.push("[");
          element.onEndTag(() => {
            chunks.push(`](${href})`);
          });
        },
      })
      .onDocument({
        text(text) {
          if (!text.removed) chunks.push(text.text);
        },
      });
    rewriter.transform(stripNonContent(html));
    return LineprosHtmlSections.tidy(chunks.join(""));
  }

  private static tidy(raw: string): string {
    const decoded = decodeEntities(raw)
      .replaceAll("\u00a0", " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\*\*\s*\*\*/g, "")
      .replace(/\[\s*\]\([^)]*\)/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return `${decoded}\n`;
  }

  private static slugFromPath(pathname: string): string | null {
    const parts = pathname.split("/").filter((part) => part.length > 0);
    const last = parts[parts.length - 1];
    if (last === undefined) return null;
    const slug = last.toLowerCase().replace(/\.html$/, "");
    return SLUG.test(slug) ? slug : null;
  }

  private static attr(attrs: string, name: string): string | null {
    const match = new RegExp(
      `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
      "i",
    ).exec(attrs);
    if (match === null) return null;
    return match[1] ?? match[2] ?? null;
  }

  private static anchorSections(
    html: string,
  ): { anchor: string; title: string; html: string }[] {
    const open = /<h1\b([^>]*)>/gi;
    const starts: { anchor: string; openAt: number; innerAt: number }[] = [];
    let match: RegExpExecArray | null;
    while ((match = open.exec(html)) !== null) {
      const id = LineprosHtmlSections.attr(match[1] ?? "", "id");
      if (id === null || !ANCHOR_ID.test(id)) continue;
      starts.push({
        anchor: id,
        openAt: match.index,
        innerAt: match.index + match[0].length,
      });
    }
    const sections: { anchor: string; title: string; html: string }[] = [];
    for (let index = 0; index < starts.length; index += 1) {
      const start = starts[index];
      if (start === undefined) continue;
      const next = starts[index + 1];
      const end = next === undefined ? html.length : next.openAt;
      const close = html.toLowerCase().indexOf("</h1>", start.innerAt);
      if (close < 0 || close > end) {
        throw new LineprosDocsIngestError(
          ERR_LP_HTML_STRUCTURE,
          `${ERR_LP_HTML_STRUCTURE}: unclosed h1 ${start.anchor}`,
          { anchor: start.anchor },
        );
      }
      const title = decodeEntities(
        html.slice(start.innerAt, close).replace(/<[^>]+>/g, " "),
      )
        .replace(/\s+/g, " ")
        .trim();
      sections.push({
        anchor: start.anchor,
        title,
        html: html.slice(start.openAt, end),
      });
    }
    return sections;
  }
}

interface PayloadSection extends LineprosPublishedSection {
  readonly bookGroup: string;
  readonly bookUrl: string;
  readonly bookSha256: string;
}

export class LineprosDocsIngest {
  static readonly CAS_BACKOFF_BASE_MS = 50;
  static readonly CAS_BACKOFF_CAP_MS = 1_000;

  /** Full jitter: uniform draw in `[0, min(cap, base * 2^attempt))`. */
  static fullJitterDelayMs(
    attempt: number,
    unit: number,
    baseMs: number = LineprosDocsIngest.CAS_BACKOFF_BASE_MS,
    capMs: number = LineprosDocsIngest.CAS_BACKOFF_CAP_MS,
  ): number {
    const safeAttempt = Math.max(0, Math.min(16, Math.trunc(attempt)));
    const safeUnit = Math.min(0.999999, Math.max(0, unit));
    const ceiling = Math.min(capMs, baseMs * 2 ** safeAttempt);
    return Math.floor(safeUnit * ceiling);
  }

  static randomUnit(): number {
    const buffer = new Uint32Array(1);
    crypto.getRandomValues(buffer);
    const value = buffer[0];
    return value === undefined ? 0 : value / 0x1_0000_0000;
  }

  static isManifestPreconditionFailure(error: unknown): boolean {
    if (!isRecord(error)) return false;
    if (error.status === 412) return true;
    if (error.name === "R2PreconditionFailedError") return true;
    return false;
  }

  static async publish(
    options: LineprosDocsPublishOptions,
  ): Promise<LineprosDocsPublishResult> {
    const sources = options.sources ?? LINEPROS_SOURCES;
    const fetchImpl = options.fetchImpl ?? fetch;
    const sleep = options.sleep ?? Bun.sleep;
    const randomUnit = options.randomUnit ?? LineprosDocsIngest.randomUnit;
    const nowMs = options.nowMs ?? Date.now;
    const discover = options.discoverLibrary ?? sources.discoverLibrary;
    const maxHtmlBytes = LineprosDocsIngest.optionInt(
      options.maxHtmlBytes,
      sources.fetch.maxHtmlBytes,
      "maxHtmlBytes",
      1,
      HTML_CAP_CEILING,
    );
    const timeoutMs = LineprosDocsIngest.optionInt(
      options.timeoutMs,
      sources.fetch.timeoutMs,
      "timeoutMs",
      1,
      120_000,
    );
    const chunkBytes = LineprosDocsIngest.optionInt(
      options.chunkBytes,
      sources.publish.chunkBytes,
      "chunkBytes",
      1,
      sources.publish.chunkBytes,
    );
    const casMaxRetries = LineprosDocsIngest.optionInt(
      options.casMaxRetries,
      sources.publish.casMaxRetries,
      "casMaxRetries",
      0,
      8,
    );
    const writeId =
      options.casWrite === undefined
        ? crypto.randomUUID()
        : LineprosDocsIngest.requireCasWrite(options.casWrite);
    const writtenAt = new Date(nowMs()).toISOString();

    const payloadSections: PayloadSection[] = [];
    for (const book of sources.books) {
      const bytes = await LineprosDocsIngest.fetchHtml(
        book.url,
        fetchImpl,
        maxHtmlBytes,
        timeoutMs,
        book.slug,
      );
      const html = LineprosDocsIngest.decodeUtf8(bytes, book.url, book.slug);
      if (LineprosHtmlSections.isAuthDocument(html)) {
        throw new LineprosDocsIngestError(
          ERR_LP_AUTH_REDIRECT,
          `${ERR_LP_AUTH_REDIRECT}: ${book.url} returned a login page instead of docs`,
          {
            url: book.url,
            book: book.slug,
            status: 200,
            bytes: bytes.byteLength,
          },
        );
      }
      const bookSha256 = sha256Hex(bytes);
      const extracted = LineprosHtmlSections.extract(html, book);
      const sorted = [...extracted].sort((left, right) =>
        LineprosHtmlSections.compareAnchor(left.anchor, right.anchor),
      );
      for (const section of sorted) {
        const document = LineprosHtmlSections.toDocument(book, section);
        payloadSections.push({
          key: `${book.slug}:${section.anchor}`,
          book: book.slug,
          anchor: section.anchor,
          title: section.title,
          sourceUrl: document.sourceUrl,
          sourceSha256: document.sourceSha256,
          markdown: document.markdown,
          bookGroup: book.group,
          bookUrl: book.url,
          bookSha256,
          ...(section.role === undefined ? {} : { role: section.role }),
          ...(section.subsystem === undefined
            ? {}
            : { subsystem: section.subsystem }),
        });
      }
    }

    const knownSlugs = new Set(sources.books.map((book) => book.slug));
    let discoveredBooks: LineprosDiscoveredBook[] = [];
    if (discover) {
      const libraryBytes = await LineprosDocsIngest.fetchHtml(
        sources.libraryUrl,
        fetchImpl,
        maxHtmlBytes,
        timeoutMs,
      );
      const libraryHtml = LineprosDocsIngest.decodeUtf8(
        libraryBytes,
        sources.libraryUrl,
      );
      if (LineprosHtmlSections.isAuthDocument(libraryHtml)) {
        throw new LineprosDocsIngestError(
          ERR_LP_AUTH_REDIRECT,
          `${ERR_LP_AUTH_REDIRECT}: ${sources.libraryUrl} returned a login page instead of the library`,
          {
            url: sources.libraryUrl,
            status: 200,
            bytes: libraryBytes.byteLength,
          },
        );
      }
      discoveredBooks = LineprosHtmlSections.discover(
        libraryHtml,
        sources.libraryUrl,
        knownSlugs,
      );
    }

    const encoder = new TextEncoder();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (const section of payloadSections) {
      const encoded = encoder.encode(section.markdown);
      parts.push(encoded);
      total += encoded.byteLength;
    }
    if (total === 0) {
      throw new LineprosDocsIngestError(
        ERR_LP_EMPTY_PAYLOAD,
        `${ERR_LP_EMPTY_PAYLOAD}: no section bytes to publish`,
      );
    }
    const payload = LineprosDocsIngest.concat(parts, total);
    const payloadSha256 = sha256Hex(payload);
    const slices = LineprosDocsIngest.splitPayload(payload, chunkBytes);
    const chunkKeys: string[] = [];
    const written = new Set<string>();
    for (const slice of slices) {
      const key = `chunks/${sha256Hex(slice)}.bin`;
      chunkKeys.push(key);
      if (written.has(key)) continue;
      written.add(key);
      await options.transport.putChunk(key, slice, writeId);
    }

    const committed = await LineprosDocsIngest.putManifestWithRetry({
      transport: options.transport,
      manifestKey: sources.publish.manifestKey,
      casMaxRetries,
      sleep,
      randomUnit,
      casWrite: writeId,
      buildBody: (generationU32) =>
        LineprosDocsIngest.encodeManifest({
          sections: payloadSections,
          discoveredBooks,
          generationU32,
          writtenAt,
          sourceManifestSha256: sources.sourceManifestSha256,
          manifestKey: sources.publish.manifestKey,
          chunkBytes,
          payloadSha256,
          chunkKeys,
        }),
    });

    return {
      manifestKey: sources.publish.manifestKey,
      generationU32: committed.generationU32,
      etag: committed.etag,
      sourceManifestSha256: sources.sourceManifestSha256,
      payloadSha256,
      chunkKeys,
      sections: payloadSections.map((section) => ({
        key: section.key,
        book: section.book,
        anchor: section.anchor,
        title: section.title,
        sourceUrl: section.sourceUrl,
        sourceSha256: section.sourceSha256,
        markdown: section.markdown,
        ...(section.role === undefined ? {} : { role: section.role }),
        ...(section.subsystem === undefined
          ? {}
          : { subsystem: section.subsystem }),
      })),
      discoveredBooks,
      casWrite: writeId,
    };
  }

  private static async putManifestWithRetry(input: {
    readonly transport: LineprosDocsR2Transport;
    readonly manifestKey: string;
    readonly casMaxRetries: number;
    readonly sleep: (milliseconds: number) => Promise<void>;
    readonly randomUnit: () => number;
    readonly casWrite: string;
    readonly buildBody: (generationU32: number) => Uint8Array;
  }): Promise<{ readonly etag: string; readonly generationU32: number }> {
    let retry = 0;
    for (;;) {
      const head = await input.transport.headManifest(input.manifestKey);
      const etag = LineprosDocsIngest.normalizeEtag(head.etag);
      const current =
        etag === null ? 0 : LineprosDocsIngest.readGeneration(head.body);
      if (current >= UINT32_MAX) {
        throw new LineprosDocsIngestError(
          ERR_LP_GENERATION_RANGE,
          `${ERR_LP_GENERATION_RANGE}: generation_u32 ${current} cannot increment`,
          { bytes: current },
        );
      }
      const generationU32 = current + 1;
      const body = input.buildBody(generationU32);
      const idempotencyKey = sha256Hex(body);
      try {
        const written = await input.transport.putManifestCas(
          input.manifestKey,
          body,
          etag,
          idempotencyKey,
          input.casWrite,
        );
        return { etag: written.etag, generationU32 };
      } catch (error) {
        if (!LineprosDocsIngest.isManifestPreconditionFailure(error)) {
          throw error;
        }
        if (retry >= input.casMaxRetries) {
          throw new LineprosDocsIngestError(
            ERR_CF_CAS_CONFLICT,
            `${ERR_CF_CAS_CONFLICT}: ${input.manifestKey} after ${input.casMaxRetries} retries`,
            { status: 412, cause: error },
          );
        }
        const delay = LineprosDocsIngest.fullJitterDelayMs(
          retry,
          input.randomUnit(),
        );
        await input.sleep(delay);
        retry += 1;
      }
    }
  }

  private static encodeManifest(input: {
    readonly sections: readonly PayloadSection[];
    readonly discoveredBooks: readonly LineprosDiscoveredBook[];
    readonly generationU32: number;
    readonly writtenAt: string;
    readonly sourceManifestSha256: string;
    readonly manifestKey: string;
    readonly chunkBytes: number;
    readonly payloadSha256: string;
    readonly chunkKeys: readonly string[];
  }): Uint8Array {
    const books: {
      slug: string;
      group: string;
      source_url: string;
      source_sha256: string;
      sections: Record<string, unknown>[];
    }[] = [];
    const encoder = new TextEncoder();
    let byteOffset = 0;
    for (const section of input.sections) {
      let book = books[books.length - 1];
      if (book === undefined || book.slug !== section.book) {
        book = {
          slug: section.book,
          group: section.bookGroup,
          source_url: section.bookUrl,
          source_sha256: section.bookSha256,
          sections: [],
        };
        books.push(book);
      }
      const byteLength = encoder.encode(section.markdown).byteLength;
      const record: Record<string, unknown> = {
        key: section.key,
        anchor: section.anchor,
        title: section.title,
        source_url: section.sourceUrl,
        source_sha256: section.sourceSha256,
        byte_offset: byteOffset,
        byte_length: byteLength,
      };
      if (section.role !== undefined) record.role = section.role;
      if (section.subsystem !== undefined) record.subsystem = section.subsystem;
      book.sections.push(record);
      byteOffset += byteLength;
    }
    const manifest = {
      schema: "linepros-docs/v1",
      generation_u32: input.generationU32,
      source_manifest_sha256: input.sourceManifestSha256,
      written_at: input.writtenAt,
      manifest_key: input.manifestKey,
      chunk_bytes: input.chunkBytes,
      payload_sha256: input.payloadSha256,
      chunk_keys: input.chunkKeys,
      books,
      discovered_books: input.discoveredBooks,
    };
    return encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`);
  }

  private static readGeneration(body: Uint8Array | null): number {
    if (body === null || body.byteLength === 0) {
      throw new LineprosDocsIngestError(
        ERR_LP_MANIFEST_CORRUPT,
        `${ERR_LP_MANIFEST_CORRUPT}: manifest etag without a body`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(LineprosDocsIngest.decodeUtf8(body, "manifest"));
    } catch (cause) {
      if (cause instanceof LineprosDocsIngestError) throw cause;
      throw new LineprosDocsIngestError(
        ERR_LP_MANIFEST_CORRUPT,
        `${ERR_LP_MANIFEST_CORRUPT}: manifest body is not JSON`,
        { cause },
      );
    }
    if (!isRecord(parsed) || typeof parsed.generation_u32 !== "number") {
      throw new LineprosDocsIngestError(
        ERR_LP_MANIFEST_CORRUPT,
        `${ERR_LP_MANIFEST_CORRUPT}: generation_u32 missing`,
      );
    }
    return LineprosDocsIngest.assertUint32(parsed.generation_u32);
  }

  private static assertUint32(value: number): number {
    if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
      throw new LineprosDocsIngestError(
        ERR_LP_GENERATION_RANGE,
        `${ERR_LP_GENERATION_RANGE}: ${String(value)} is not a u32`,
      );
    }
    return value;
  }

  private static normalizeEtag(etag: string | null): string | null {
    if (etag === null) return null;
    const trimmed = etag.trim();
    if (trimmed.length === 0) return null;
    if (/^W\//i.test(trimmed)) {
      throw new LineprosDocsIngestError(
        ERR_LP_WEAK_ETAG,
        `${ERR_LP_WEAK_ETAG}: ${trimmed}`,
      );
    }
    return trimmed;
  }

  static async fetchHtml(
    url: string,
    fetchImpl: LineprosDocsFetch,
    maxBytes: number,
    timeoutMs: number,
    book?: string,
  ): Promise<Uint8Array> {
    const signal = AbortSignal.timeout(timeoutMs);
    const where = book === undefined ? { url } : { url, book };
    let response: Response;
    try {
      response = await fetchImpl(url, { redirect: "manual", signal });
    } catch (error) {
      if (isTimeoutOrAbortError(error) || signal.aborted) {
        throw new LineprosDocsIngestError(
          ERR_LP_TIMEOUT,
          `${ERR_LP_TIMEOUT}: ${url}`,
          { ...where, cause: error },
        );
      }
      throw error;
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location") ?? "";
      await response.body?.cancel();
      if (LOGIN_LOCATION.test(location)) {
        throw new LineprosDocsIngestError(
          ERR_LP_AUTH_REDIRECT,
          `${ERR_LP_AUTH_REDIRECT}: ${url} redirected to ${location}`,
          { ...where, status: response.status },
        );
      }
      throw new LineprosDocsIngestError(
        ERR_LP_FETCH_FAILED,
        `${ERR_LP_FETCH_FAILED}: ${url} status ${response.status}`,
        { ...where, status: response.status },
      );
    }
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel();
      throw new LineprosDocsIngestError(
        ERR_LP_FETCH_FAILED,
        `${ERR_LP_FETCH_FAILED}: ${url} status ${response.status}`,
        { ...where, status: response.status },
      );
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/html")) {
      await response.body?.cancel();
      throw new LineprosDocsIngestError(
        ERR_LP_CONTENT_TYPE,
        `${ERR_LP_CONTENT_TYPE}: ${url} ${contentType}`,
        { ...where, status: response.status },
      );
    }
    try {
      return await LineprosDocsIngest.readCapped(
        response,
        maxBytes,
        signal,
        where,
      );
    } catch (error) {
      if (error instanceof LineprosDocsIngestError) throw error;
      if (isTimeoutOrAbortError(error) || signal.aborted) {
        throw new LineprosDocsIngestError(
          ERR_LP_TIMEOUT,
          `${ERR_LP_TIMEOUT}: ${url}`,
          { ...where, cause: error },
        );
      }
      throw error;
    }
  }

  private static async readCapped(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
    where: { readonly url: string; readonly book?: string },
  ): Promise<Uint8Array> {
    const declared = response.headers.get("content-length");
    if (
      declared !== null &&
      /^\d+$/.test(declared) &&
      Number(declared) > maxBytes
    ) {
      await response.body?.cancel();
      const bytes = Number(declared);
      throw new LineprosDocsIngestError(
        ERR_LP_OVERSIZE,
        `${ERR_LP_OVERSIZE}: content-length ${declared} exceeds ${maxBytes}`,
        { ...where, bytes, status: response.status },
      );
    }
    const stream = response.body;
    if (stream === null) {
      const buffered = new Uint8Array(await response.arrayBuffer());
      if (buffered.byteLength > maxBytes) {
        throw new LineprosDocsIngestError(
          ERR_LP_OVERSIZE,
          `${ERR_LP_OVERSIZE}: body exceeded ${maxBytes} bytes`,
          { ...where, bytes: buffered.byteLength, status: response.status },
        );
      }
      return buffered;
    }
    const reader: HtmlByteReader = stream.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      let next: HtmlByteRead;
      try {
        next = await LineprosDocsIngest.readChunk(reader, signal);
      } catch (error) {
        try {
          await reader.cancel();
        } catch (cancelError) {
          // ignore: cancelling an already closed body reader during abort
          void cancelError;
        }
        throw error;
      }
      if (next.done) {
        reader.releaseLock();
        return LineprosDocsIngest.concat(parts, total);
      }
      const chunk = next.value;
      if (chunk === undefined) {
        reader.releaseLock();
        throw new LineprosDocsIngestError(
          ERR_LP_HTML_STRUCTURE,
          `${ERR_LP_HTML_STRUCTURE}: stream chunk was empty`,
          { ...where, bytes: total, status: response.status },
        );
      }
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new LineprosDocsIngestError(
          ERR_LP_OVERSIZE,
          `${ERR_LP_OVERSIZE}: body exceeded ${maxBytes} bytes`,
          { ...where, bytes: total, status: response.status },
        );
      }
      parts.push(chunk);
    }
  }

  private static readChunk(
    reader: HtmlByteReader,
    signal: AbortSignal,
  ): Promise<HtmlByteRead> {
    if (signal.aborted) {
      return Promise.reject(LineprosDocsIngest.abortError(signal));
    }
    return new Promise((resolveRead, rejectRead) => {
      let settled = false;
      const settle = (error: Error | null, result: HtmlByteRead | null) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (error !== null) rejectRead(error);
        else if (result !== null) resolveRead(result);
      };
      const onAbort = () => {
        settle(LineprosDocsIngest.abortError(signal), null);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (result) => {
          settle(null, result);
        },
        (error: unknown) => {
          settle(
            error instanceof Error ? error : new Error(errorMessage(error)),
            null,
          );
        },
      );
    });
  }

  private static abortError(signal: AbortSignal): Error {
    const reason = signal.reason;
    if (reason instanceof Error && isTimeoutOrAbortError(reason)) return reason;
    const error = new Error("The operation was aborted");
    error.name = "TimeoutError";
    return error;
  }

  private static decodeUtf8(
    bytes: Uint8Array,
    url: string,
    book?: string,
  ): string {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (cause) {
      throw new LineprosDocsIngestError(
        ERR_LP_CHARSET,
        `${ERR_LP_CHARSET}: ${url} is not utf-8`,
        {
          url,
          bytes: bytes.byteLength,
          cause,
          ...(book === undefined ? {} : { book }),
        },
      );
    }
  }

  private static concat(
    parts: readonly Uint8Array[],
    total: number,
  ): Uint8Array {
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out;
  }

  private static splitPayload(
    payload: Uint8Array,
    chunkBytes: number,
  ): Uint8Array[] {
    const slices: Uint8Array[] = [];
    for (let offset = 0; offset < payload.byteLength; offset += chunkBytes) {
      slices.push(payload.slice(offset, offset + chunkBytes));
    }
    return slices;
  }

  private static optionInt(
    override: number | undefined,
    fallback: number,
    what: string,
    min: number,
    max: number,
  ): number {
    if (override === undefined) return fallback;
    if (
      typeof override !== "number" ||
      !Number.isInteger(override) ||
      override < min ||
      override > max
    ) {
      throw new LineprosDocsIngestError(
        ERR_LP_OPTION_INVALID,
        `${ERR_LP_OPTION_INVALID}: ${what}`,
      );
    }
    return override;
  }

  private static requireCasWrite(casWrite: string): string {
    if (casWrite.trim() === "") {
      throw new LineprosDocsIngestError(
        ERR_LP_OPTION_INVALID,
        `${ERR_LP_OPTION_INVALID}: casWrite`,
      );
    }
    return casWrite;
  }
}
