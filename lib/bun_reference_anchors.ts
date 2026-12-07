/**
 * @file lib/bun_reference_anchors.ts
 * @description Reads Bun documentation `#anchors` and reference links the same way whether they
 * name the `Bun` global or the `"bun"` module. bun.sh/bun.com publish one surface under several
 * spellings, and a reader that only knows one of them silently drops the rest:
 *
 *  - module page:   `https://bun.com/reference/bun/markdown/AnsiTheme`
 *  - global page:   `https://bun.com/reference/globals/bun/markdown/AnsiTheme`
 *  - module anchor: `https://bun.com/reference/bun#bun.allocUnsafe` (also `#Bun.x`,
 *    `#globals.bun.x`, the sidebar's `data-symbol` spelling)
 *  - submodules:    `https://bun.com/reference/bun/sqlite` is `bun:sqlite`, not a `Bun` member
 *  - docs pages:    `https://bun.com/docs/runtime/s3#error-codes` (page + heading anchor)
 *
 * Heading and link anchors in Markdown come from `Bun.markdown.render()` with
 * `headings: { ids: true }` (`heading` meta `id`, `link` meta `href`); `import { markdown } from
 * "bun"` is the same object, and `markdownAnchors` takes either.
 * Heading levels and positions are `int32` (`import type { int32 } from "bun"`).
 * Pure: no network, no filesystem.
 */
import type { int32 } from "bun";
import { Int32 } from "./int32.ts";

/** Where a reference link points. */
export type BunReferenceScope =
  "module" | "global" | "submodule" | "node" | "index" | "docs";

/** One parsed bun.sh / bun.com reference or docs link. */
export interface BunReferenceRef {
  /** The link as written (scheme optional). */
  readonly url: string;
  readonly scope: BunReferenceScope;
  /** `bun` for both the module and the global surface, `bun:sqlite`, `node:fs`, `globals`. */
  readonly module: string | null;
  /** Member path under the module, e.g. `["markdown", "AnsiTheme"]`; empty for a module index. */
  readonly member: readonly string[];
  /** Raw `#fragment` without the `#`, or null. */
  readonly anchor: string | null;
  /** Docs page path (`runtime/s3`) for `docs` links, else null. */
  readonly page: string | null;
}

/** `Bun.markdown` and `import { markdown } from "bun"` are the same object on Bun 1.4.5. */
export type MarkdownRenderer = Pick<typeof Bun.markdown, "render">;

/** Heading and link `#anchors` read from one Markdown document. */
export interface MarkdownAnchors {
  /** Heading `id`s in document order, from `heading(children, meta)` `meta.id`. */
  readonly headings: readonly string[];
  /** Every link `href` in document order, from `link(children, meta)` `meta.href`. */
  readonly hrefs: readonly string[];
  /** In-document fragments (`[x](#id)`), without the `#`. */
  readonly fragments: readonly string[];
  /** In-document fragments with no heading of that `id`. */
  readonly dangling: readonly string[];
}

/** One heading in document order, from the `heading` render callback's `meta`. */
export interface MarkdownHeading {
  /** `meta.id`, the anchor the native renderer assigned (`headings: { ids: true }`). */
  readonly id: string;
  /** `meta.level`, 1..6 (typed `number` by Bun; narrowed and range-checked here). */
  readonly level: int32;
  /** Position among the headings that carry an `id`, from 0. */
  readonly index: int32;
}

/**
 * The Bun 1.4.5 `Bun.markdown.render()` callback contract (21 callbacks), split by the meta each
 * receives. Mirrors `Bun.markdown.RenderCallbacks`; `softbreak`/`hardbreak` are not callbacks
 * (the `hardSoftBreaks` parser option controls them).
 */
export class BunMarkdownCallbacks {
  /** Always called with `meta`: `HeadingMeta`, `LinkMeta`, `ImageMeta`, `ListMeta`, `ListItemMeta`. */
  static readonly ALWAYS_META = [
    "heading",
    "link",
    "image",
    "list",
    "listItem",
  ] as const;
  /** Optional `meta?`: `code` (`CodeBlockMeta`, fenced with a language only), `th`/`td` (`CellMeta`). */
  static readonly OPTIONAL_META = ["code", "th", "td"] as const;
  /** Children only. */
  static readonly NO_META = [
    "blockquote",
    "codespan",
    "emphasis",
    "hr",
    "html",
    "paragraph",
    "strikethrough",
    "strong",
    "table",
    "tbody",
    "text",
    "thead",
    "tr",
  ] as const;

  /** All 21 callback names, sorted. */
  static all(): string[] {
    return [
      ...BunMarkdownCallbacks.ALWAYS_META,
      ...BunMarkdownCallbacks.OPTIONAL_META,
      ...BunMarkdownCallbacks.NO_META,
    ].sort();
  }
}

/** Parser and resolver for Bun reference links and heading anchors. */
export class BunReferenceAnchors {
  static readonly HOSTS: ReadonlySet<string> = new Set([
    "bun.sh",
    "bun.com",
    "www.bun.sh",
    "www.bun.com",
  ]);

  /** `/reference/bun/<name>` segments that are `bun:<name>` modules rather than `Bun` members. */
  static readonly SUBMODULES: ReadonlySet<string> = new Set([
    "bundle",
    "ffi",
    "jsc",
    "sqlite",
    "test",
  ]);

  /** Prefixes that spell the `Bun` surface inside an anchor or a display name. */
  static readonly MEMBER_PREFIXES: readonly string[] = [
    "globalThis.Bun.",
    "globals.bun.",
    "globals.Bun.",
    "Bun.",
    "bun.",
  ];

  static readonly #LINK =
    /(?:https?:\/\/)?(?:www\.)?bun\.(?:sh|com)\/(?:reference|docs)(?:[/.#][^\s"'`()<>[\]{},;]*)?/g;

  /** `Bun.markdown()` / `bun.allocUnsafe` / `globals.bun.$` → member path. */
  static memberPath(name: string): string[] {
    let rest = name.trim();
    for (const prefix of BunReferenceAnchors.MEMBER_PREFIXES) {
      if (rest.startsWith(prefix)) {
        rest = rest.slice(prefix.length);
        break;
      }
    }
    rest = rest.replace(/\(\)$/, "");
    return rest === "" ? [] : rest.split(".").filter((part) => part !== "");
  }

  /** True when an anchor spells a `Bun` member rather than an in-page heading. */
  static isMemberAnchor(anchor: string): boolean {
    return BunReferenceAnchors.MEMBER_PREFIXES.some((prefix) =>
      anchor.startsWith(prefix),
    );
  }

  /** Parse one link; null when it is not a bun.sh / bun.com reference or docs link. */
  static parse(raw: string): BunReferenceRef | null {
    const trimmed = raw.replace(/[.:]+$/, "");
    let url: URL;
    try {
      url = new URL(
        /^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`,
      );
    } catch {
      // ignore: malformed URL candidate returns null
      return null;
    }
    if (!BunReferenceAnchors.HOSTS.has(url.hostname)) return null;
    const anchor =
      url.hash === "" ? null : decodeURIComponent(url.hash.slice(1));
    const segments = url.pathname
      .split("/")
      .filter((part) => part !== "")
      .map((part) => decodeURIComponent(part));
    const last = segments.length - 1;
    if (last >= 0)
      segments[last] = segments[last]!.replace(/\.props\.json$/, "");
    const base = { url: raw, anchor };
    const [root, ...rest] = segments;

    if (root === "docs") {
      return {
        ...base,
        scope: "docs",
        module: null,
        member: [],
        page: rest.join("/"),
      };
    }
    if (root !== "reference" && root !== "reference.props.json") return null;
    if (rest.length === 0) {
      return { ...base, scope: "index", module: null, member: [], page: null };
    }
    const [head, ...tail] = rest;
    if (head === "globals") {
      const first = tail[0];
      if (first === "bun" || first === "Bun") {
        return BunReferenceAnchors.#bunMember(base, "global", tail.slice(1));
      }
      return {
        ...base,
        scope: "global",
        module: "globals",
        member: tail,
        page: null,
      };
    }
    if (head === "bun") {
      const sub = tail[0];
      if (sub !== undefined && BunReferenceAnchors.SUBMODULES.has(sub)) {
        return {
          ...base,
          scope: "submodule",
          module: `bun:${sub}`,
          member: tail.slice(1),
          page: null,
        };
      }
      return BunReferenceAnchors.#bunMember(base, "module", tail);
    }
    if (head === "node") {
      const [mod, ...member] = tail;
      return {
        ...base,
        scope: "node",
        module: mod === undefined ? null : `node:${mod}`,
        member,
        page: null,
      };
    }
    return {
      ...base,
      scope: "module",
      module: head ?? null,
      member: tail,
      page: null,
    };
  }

  /** A `Bun` surface link: the path names the member, else a member-spelling anchor does. */
  static #bunMember(
    base: { readonly url: string; readonly anchor: string | null },
    scope: "module" | "global",
    path: readonly string[],
  ): BunReferenceRef {
    const member =
      path.length === 0 &&
      base.anchor !== null &&
      BunReferenceAnchors.isMemberAnchor(base.anchor)
        ? BunReferenceAnchors.memberPath(base.anchor)
        : [...path];
    return { ...base, scope, module: "bun", member, page: null };
  }

  /** Every bun.sh / bun.com reference or docs link in `text`, in order. */
  static extract(text: string): BunReferenceRef[] {
    const refs: BunReferenceRef[] = [];
    for (const match of text.matchAll(BunReferenceAnchors.#LINK)) {
      const ref = BunReferenceAnchors.parse(match[0]);
      if (ref !== null) refs.push(ref);
    }
    return refs;
  }

  /**
   * Canonical key for a `Bun` surface member, identical for the module and global spellings
   * (`markdown.AnsiTheme`); null for submodule, node, docs and index links.
   */
  static memberKey(ref: BunReferenceRef): string | null {
    if (ref.module !== "bun" || ref.member.length === 0) return null;
    return ref.member.join(".");
  }

  /**
   * Whether a `Bun` surface link names a known top-level member. Links that are not about a
   * `Bun` member (index, submodule, node, docs) resolve trivially: there is no member to miss.
   */
  static resolves(ref: BunReferenceRef, known: ReadonlySet<string>): boolean {
    if (ref.module !== "bun" || ref.member.length === 0) return true;
    return known.has(ref.member[0]!);
  }

  /**
   * Heading `id`s and link `href` `#anchors` for `markdown`, read through the `heading` and `link`
   * render callbacks with `headings: { ids: true }` so the ids are the ones the native renderer
   * assigns (duplicates get `-1`, `-2`, ...). Pass `Bun.markdown` or the `"bun"` module's `markdown`.
   */
  static markdownAnchors(
    markdown: string,
    renderer: MarkdownRenderer = Bun.markdown,
  ): MarkdownAnchors {
    const headings: string[] = [];
    const hrefs: string[] = [];
    renderer.render(
      markdown,
      {
        heading: (children, meta) => {
          if (meta.id !== undefined) headings.push(meta.id);
          return children;
        },
        link: (children, meta) => {
          hrefs.push(meta.href);
          return children;
        },
      },
      { headings: { ids: true } },
    );
    const fragments = hrefs
      .filter((href) => href.startsWith("#") && href.length > 1)
      .map((href) => decodeURIComponent(href.slice(1)));
    const known = new Set(headings);
    return {
      headings,
      hrefs,
      fragments,
      dangling: fragments.filter((fragment) => !known.has(fragment)),
    };
  }

  /**
   * Heading outline for `markdown`: each heading's `id`, `level` (1..6) and `index`, read through
   * the `heading` callback. A `level` outside 1..6 is a broken renderer contract and throws.
   */
  static headingOutline(
    markdown: string,
    renderer: MarkdownRenderer = Bun.markdown,
  ): MarkdownHeading[] {
    const outline: MarkdownHeading[] = [];
    renderer.render(
      markdown,
      {
        heading: (children, meta) => {
          const level = Int32.checked(meta.level, "heading level");
          if (level < 1 || level > 6) {
            throw new RangeError(`heading level ${level} is outside 1..6`);
          }
          if (meta.id !== undefined) {
            outline.push({
              id: meta.id,
              level,
              index: Int32.of(outline.length),
            });
          }
          return children;
        },
      },
      { headings: { ids: true } },
    );
    return outline;
  }

  /** Heading `id` anchors for `markdown`, in document order. */
  static headingAnchors(
    markdown: string,
    renderer: MarkdownRenderer = Bun.markdown,
  ): string[] {
    return [
      ...BunReferenceAnchors.markdownAnchors(markdown, renderer).headings,
    ];
  }
}
