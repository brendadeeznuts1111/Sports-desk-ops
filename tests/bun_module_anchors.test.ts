/**
 * `Bun.*` global and `"bun"` module parity for the repo's scanners, plus Bun reference `#anchor`
 * reading across the module (`/reference/bun/...`) and global (`/reference/globals/bun/...`)
 * spellings. Deterministic and offline on Bun 1.4.5.
 */
import { describe, expect, test } from "bun:test";
import * as bunNs from "bun";
import BunDefault, { markdown, YAML, secrets } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BunModuleBindings } from "../lib/bun_module_bindings.ts";
import {
  assertCanonicalReferencePathname,
  CatalogUrlError,
} from "../lib/bun_catalog_url.ts";
import {
  BunMarkdownCallbacks,
  BunReferenceAnchors,
} from "../lib/bun_reference_anchors.ts";
import { canonicalBunUrl } from "../lib/bun_urls.ts";
import { scanBunShapeSource } from "../lib/bun_shapes.ts";
import { scanEnvReads } from "../lib/secret_audit.ts";

const ROOT = path.join(import.meta.dir, "..");
/** Reference scopes that must spell a canonical `/reference/...` pathname. */
const REFERENCE_SCOPES: ReadonlySet<string> = new Set([
  "module",
  "global",
  "submodule",
  "node",
]);

describe('Bun 1.4.5: the "bun" module mirrors the Bun global', () => {
  test("named, default and namespace imports are the global's own objects", async () => {
    expect(markdown).toBe(Bun.markdown);
    expect(YAML).toBe(Bun.YAML);
    expect(secrets).toBe(Bun.secrets);
    expect(BunDefault).toBe(Bun);
    expect(bunNs.markdown).toBe(Bun.markdown);
    const dynamic = await import("bun");
    expect(dynamic.markdown).toBe(Bun.markdown);
  });

  test("YAML &anchor / *alias resolve identically through either path", () => {
    const source = "base: &base {retries: 3}\ncopy: *base\n";
    expect(YAML.parse(source)).toEqual(Bun.YAML.parse(source));
    expect(YAML.parse(source)).toEqual({
      base: { retries: 3 },
      copy: { retries: 3 },
    });
  });
});

describe("BunModuleBindings", () => {
  test("static imports: named, aliased, namespace, default", () => {
    const set = BunModuleBindings.collect(
      [
        'import B, { markdown, env as e, type BunFile } from "bun";',
        'import * as ns from "bun";',
      ].join("\n"),
    );
    expect([...set.namespaces].sort()).toEqual(["B", "Bun", "ns"]);
    expect(set.members.get("markdown")).toBe("markdown");
    expect(set.members.get("e")).toBe("env");
    expect(set.members.get("BunFile")).toBe("BunFile");
    expect(BunModuleBindings.aliasesFor(set, "env")).toEqual(["e"]);
  });

  test("dynamic import, require, globalThis.Bun and alias chains", () => {
    const set = BunModuleBindings.collect(
      [
        "async function f() {",
        '  const dyn = await import("bun");',
        '  const { markdown: md } = await import("bun");',
        "}",
        'const req = require("bun");',
        'const { env } = require("bun");',
        "const g = globalThis.Bun;",
        "const chained = g;",
        "const { YAML: Y } = chained;",
      ].join("\n"),
    );
    expect([...set.namespaces].sort()).toEqual([
      "Bun",
      "chained",
      "dyn",
      "g",
      "req",
    ]);
    expect(set.members.get("md")).toBe("markdown");
    expect(set.members.get("env")).toBe("env");
    expect(set.members.get("Y")).toBe("YAML");
  });

  test("negatives: other modules, comments, strings, rest elements", () => {
    const set = BunModuleBindings.collect(
      [
        'import { markdown } from "bun-types";',
        'import * as fs from "node:fs";',
        '// import { env } from "bun";',
        "const s = 'import * as fake from \"bun\"';",
        'const notBun = await import("bunx");',
        "const { ...rest } = Bun;",
        "const { env } = process;",
      ].join("\n"),
    );
    expect([...set.namespaces]).toEqual(["Bun"]);
    expect(set.members.size).toBe(0);
  });
});

describe("scanBunShapeSource: global and module paths count the same member", () => {
  const hits = (text: string): string[] =>
    [...scanBunShapeSource("probe.ts", text).hits.keys()].sort();

  test("every spelling of `file` is one hit name", () => {
    for (const text of [
      'Bun.file("a");',
      'globalThis.Bun.file("a");',
      'import { file } from "bun"; file("a");',
      'import { file as f } from "bun"; f("a");',
      'import * as b from "bun"; b.file("a");',
      'import B from "bun"; B.file("a");',
      'const b = await import("bun"); b.file("a");',
      'const { file } = await import("bun"); file("a");',
      'const { file: f } = require("bun"); f("a");',
      'const b = require("bun"); b.file("a");',
      '(await import("bun")).file("a");',
      'const b = Bun; b.file("a");',
    ]) {
      expect({ text, hits: hits(text) }).toEqual({ text, hits: ["file"] });
    }
  });

  test("other specifiers and string mentions stay uncounted", () => {
    expect(hits('const b = await import("bun:sqlite"); b.file("a");')).toEqual(
      [],
    );
    expect(hits('const s = "Bun.file"; const t = `import("bun")`;')).toEqual(
      [],
    );
  });
});

describe("scanEnvReads: Bun.env through the global and the module", () => {
  const names = (text: string): string[] =>
    scanEnvReads(text)
      .map((read) => read.name)
      .sort();

  test("existing global and static-import forms still match", () => {
    expect(names("Bun.env.A_TOKEN; globalThis.Bun.env.B_TOKEN;")).toEqual([
      "A_TOKEN",
      "B_TOKEN",
    ]);
    expect(names('import { env } from "bun";\nenv.C_TOKEN;')).toEqual([
      "C_TOKEN",
    ]);
    expect(names('import * as b from "bun";\nb.env["D_TOKEN"];')).toEqual([
      "D_TOKEN",
    ]);
  });

  test("default+named import, dynamic import and require are now read", () => {
    expect(
      names('import B, { env as e } from "bun";\nB.env.E_TOKEN;\ne.F_TOKEN;'),
    ).toEqual(["E_TOKEN", "F_TOKEN"]);
    expect(
      names('const { env } = await import("bun");\nenv.G_SECRET;'),
    ).toEqual(["G_SECRET"]);
    expect(names('const b = require("bun");\nb.env.H_PASSWORD;')).toEqual([
      "H_PASSWORD",
    ]);
  });
});

describe('check-innerhtml: markdown sinks through the "bun" module', () => {
  async function run(body: string): Promise<number> {
    const root = await mkdtemp(path.join(tmpdir(), "bun-module-anchors-"));
    try {
      await Bun.write(path.join(root, "lib/sink.ts"), `${body}\n`);
      const proc = Bun.spawnSync(
        [process.execPath, path.join(ROOT, "bin/check-innerhtml.ts"), root],
        { env: { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "" } },
      );
      return proc.exitCode;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  test.each([
    ['import { markdown } from "bun";\nexport const h = markdown.html("x");'],
    [
      'import { markdown as md } from "bun";\nexport const h = md.render("x", {});',
    ],
    ['import B, { file } from "bun";\nexport const h = B.markdown.html("x");'],
    [
      'const { markdown } = await import("bun");\nexport const h = markdown.html("x");',
    ],
    ['const b = require("bun");\nexport const h = b.markdown.html("x");'],
  ])("unannotated sink fails: %s", async (body) => {
    expect(await run(body)).toBe(1);
  });

  test("annotated module sink passes", async () => {
    expect(
      await run(
        'import { markdown as md } from "bun";\n// trusted-markdown: fixture\nexport const h = md.html("x");',
      ),
    ).toBe(0);
  });
});

describe("BunReferenceAnchors", () => {
  test("module and global spellings share one member key", () => {
    const urls = [
      "https://bun.com/reference/bun/markdown/AnsiTheme",
      "https://bun.com/reference/globals/bun/markdown/AnsiTheme",
      "bun.sh/reference/bun/markdown/AnsiTheme",
      "https://bun.com/reference/bun#bun.markdown.AnsiTheme",
      "https://bun.com/reference/bun#globals.bun.markdown.AnsiTheme",
      "https://bun.com/reference/globals/bun#Bun.markdown.AnsiTheme",
    ];
    const keys = urls.map((url) => {
      const ref = BunReferenceAnchors.parse(url);
      return ref === null ? null : BunReferenceAnchors.memberKey(ref);
    });
    expect(keys).toEqual(urls.map(() => "markdown.AnsiTheme"));
    expect(BunReferenceAnchors.parse(urls[1]!)?.scope).toBe("global");
    expect(BunReferenceAnchors.parse(urls[0]!)?.scope).toBe("module");
  });

  test("in-page anchors stay anchors; member anchors name the member", () => {
    const page = BunReferenceAnchors.parse(
      "https://bun.com/reference/bun/Image#errorcode",
    );
    expect(page?.member).toEqual(["Image"]);
    expect(page?.anchor).toBe("errorcode");
    const anchored = BunReferenceAnchors.parse(
      "bun.com/reference/bun#bun.allocUnsafe",
    );
    expect(anchored?.member).toEqual(["allocUnsafe"]);
    const heading = BunReferenceAnchors.parse(
      "https://bun.com/reference/bun#overview",
    );
    expect(heading?.member).toEqual([]);
    expect(heading?.anchor).toBe("overview");
  });

  test("submodules, node, docs, index and props.json", () => {
    const sqlite = BunReferenceAnchors.parse(
      "https://bun.com/reference/bun/sqlite",
    );
    expect([sqlite?.scope, sqlite?.module]).toEqual([
      "submodule",
      "bun:sqlite",
    ]);
    expect(BunReferenceAnchors.memberKey(sqlite!)).toBeNull();
    const node = BunReferenceAnchors.parse(
      "https://bun.sh/reference/node/fs.props.json",
    );
    expect([node?.scope, node?.module]).toEqual(["node", "node:fs"]);
    const docs = BunReferenceAnchors.parse(
      "bun.com/docs/runtime/s3#error-codes",
    );
    expect([docs?.scope, docs?.page, docs?.anchor]).toEqual([
      "docs",
      "runtime/s3",
      "error-codes",
    ]);
    const props = BunReferenceAnchors.parse(
      "https://bun.sh/reference/bun.props.json",
    );
    expect([props?.scope, props?.module, props?.member]).toEqual([
      "module",
      "bun",
      [],
    ]);
    expect(BunReferenceAnchors.parse("https://bun.sh/reference")?.scope).toBe(
      "index",
    );
  });

  test("negatives: other hosts, non-reference paths, trailing punctuation", () => {
    expect(
      BunReferenceAnchors.parse("https://example.com/reference/bun/file"),
    ).toBeNull();
    expect(
      BunReferenceAnchors.parse("https://bun.com/blog/bun-v1.4"),
    ).toBeNull();
    expect(
      BunReferenceAnchors.parse("bun.com/reference/bun/escapeHTML:")?.member,
    ).toEqual(["escapeHTML"]);
    expect(
      BunReferenceAnchors.extract(
        "see https://bun.com/reference/bun/file, and (bun.sh/reference/globals/bun/serve).",
      ).map((ref) => BunReferenceAnchors.memberKey(ref)),
    ).toEqual(["file", "serve"]);
  });

  test("memberPath strips global/module spellings", () => {
    expect(BunReferenceAnchors.memberPath("Bun.markdown()")).toEqual([
      "markdown",
    ]);
    expect(BunReferenceAnchors.memberPath("globals.bun.$")).toEqual(["$"]);
    expect(BunReferenceAnchors.memberPath("globalThis.Bun.YAML.parse")).toEqual(
      ["YAML", "parse"],
    );
  });

  test("heading and link #anchors match through Bun.markdown, the named and namespace import", () => {
    const source = [
      "# Hello World",
      "## Bun.markdown `x`",
      "## Hello World",
      "See [top](#hello-world), [dup](#hello-world-1), [gone](#missing),",
      "[ext](https://bun.com/reference/bun/markdown/render#meta) and [rel](./a.md).",
      "",
    ].join("\n");
    const expected = {
      headings: ["hello-world", "bunmarkdown-x", "hello-world-1"],
      hrefs: [
        "#hello-world",
        "#hello-world-1",
        "#missing",
        "https://bun.com/reference/bun/markdown/render#meta",
        "./a.md",
      ],
      fragments: ["hello-world", "hello-world-1", "missing"],
      dangling: ["missing"],
    };
    for (const renderer of [Bun.markdown, markdown, bunNs.markdown]) {
      expect(BunReferenceAnchors.markdownAnchors(source, renderer)).toEqual(
        expected,
      );
      expect(BunReferenceAnchors.headingAnchors(source, renderer)).toEqual(
        expected.headings,
      );
    }
    expect(BunReferenceAnchors.markdownAnchors(source)).toEqual(expected);
  });

  test("negatives: no headings, no links, bare #", () => {
    expect(BunReferenceAnchors.markdownAnchors("plain [x](#) text\n")).toEqual({
      headings: [],
      hrefs: ["#"],
      fragments: [],
      dangling: [],
    });
  });

  test("contract: every tracked Bun reference link resolves to a documented member", async () => {
    const listed = Bun.spawnSync(["git", "ls-files", "*.ts", "*.tsx", "*.md"], {
      cwd: ROOT,
    });
    expect(listed.exitCode).toBe(0);
    const files = listed.stdout
      .toString()
      .trim()
      .split("\n")
      .filter((file) => file !== "" && !file.startsWith("packages/ui/"));
    const rows = (await Bun.file(
      path.join(ROOT, "docs/bun-globals-map.json"),
    ).json()) as {
      readonly name: string;
    }[];
    const known = new Set(rows.map((row) => row.name));
    const scopes = new Set<string>();
    const unresolved: string[] = [];
    const nonCanonical: string[] = [];
    for (const file of files) {
      const text = await Bun.file(path.join(ROOT, file)).text();
      for (const ref of BunReferenceAnchors.extract(text)) {
        scopes.add(ref.scope);
        if (!BunReferenceAnchors.resolves(ref, known)) {
          unresolved.push(`${file}: ${ref.url}`);
        }
        if (!REFERENCE_SCOPES.has(ref.scope)) continue;
        // `extract` keeps trailing prose punctuation; strip it before canonicalizing the link.
        const canonical = canonicalBunUrl(ref.url.replace(/[.:]+$/u, ""));
        // A page-data URL is not a human reference link; a non-Bun URL is not ours to police.
        if (canonical === null || canonical.endsWith(".props.json")) continue;
        try {
          assertCanonicalReferencePathname(new URL(canonical).pathname);
        } catch (error) {
          nonCanonical.push(
            `${file}: ${ref.url} (${
              error instanceof CatalogUrlError ? error.code : String(error)
            })`,
          );
        }
      }
    }
    expect(unresolved).toEqual([]);
    expect(nonCanonical).toEqual([]);
    expect(scopes.has("module")).toBe(true);
    expect(scopes.has("global")).toBe(true);
  });

  test("the canonical pathname guard is not vacuous", () => {
    // A tracked link with the legacy uppercase spelling must fail the validator the contract runs.
    // Build it at runtime so this file does not itself carry an unresolved tracked URL.
    const badUrl = [
      "https://bun.com",
      "reference",
      "globals",
      "Bun",
      "WhichOptions",
      "PATH",
    ].join("/");
    const canonical = canonicalBunUrl(badUrl);
    expect(canonical).not.toBeNull();
    expect(() =>
      assertCanonicalReferencePathname(new URL(canonical!).pathname),
    ).toThrow(CatalogUrlError);
    // And a clean canonical link passes the same guard.
    const clean = canonicalBunUrl(
      "https://bun.com/reference/bun/Image/ErrorCode",
    );
    expect(clean).not.toBeNull();
    expect(assertCanonicalReferencePathname(new URL(clean!).pathname)).toBe(
      "/reference/bun/Image/ErrorCode",
    );
  });
});

describe("Bun 1.4.5 Bun.markdown.render() callback meta contract (21 callbacks)", () => {
  const SOURCE = [
    "# Title",
    "",
    '## Sub [x](#title "T")',
    "",
    "```ts",
    "const a = 1;",
    "```",
    "",
    "```",
    "plain",
    "```",
    "",
    '![alt](/i.png "IT") ![b](/j.png)',
    "",
    "3. a",
    "4. b",
    "   - [x] c",
    "   - [ ] d",
    "",
    "| L | C | R | N |",
    "|:--|:-:|--:|---|",
    "| 1 | 2 | 3 | 4 |",
    "",
    "> **s** *e* ~~k~~ `c` <b>h</b>",
    "",
    "---",
    "",
    "<div>block</div>",
    "",
  ].join("\n");

  type Calls = Record<string, unknown[][]>;
  function record(renderer: typeof Bun.markdown): Calls {
    const calls: Calls = {};
    const callbacks: Record<
      string,
      (children: string, ...meta: unknown[]) => string
    > = {};
    for (const name of BunMarkdownCallbacks.all()) {
      callbacks[name] = (children, ...meta) => {
        (calls[name] ??= []).push(meta);
        return children;
      };
    }
    renderer.render(SOURCE, callbacks as Bun.markdown.RenderCallbacks, {
      headings: { ids: true },
      tables: true,
      tasklists: true,
      strikethrough: true,
    });
    return calls;
  }

  test("split is 5 always-meta + 3 optional-meta + 13 no-meta = 21, matching RenderCallbacks", () => {
    type Keys = keyof Bun.markdown.RenderCallbacks;
    const typed: Record<Keys, true> = {
      heading: true,
      paragraph: true,
      blockquote: true,
      code: true,
      list: true,
      listItem: true,
      hr: true,
      table: true,
      thead: true,
      tbody: true,
      tr: true,
      th: true,
      td: true,
      html: true,
      strong: true,
      emphasis: true,
      link: true,
      image: true,
      codespan: true,
      strikethrough: true,
      text: true,
    };
    expect(BunMarkdownCallbacks.ALWAYS_META.length).toBe(5);
    expect(BunMarkdownCallbacks.OPTIONAL_META.length).toBe(3);
    expect(BunMarkdownCallbacks.NO_META.length).toBe(13);
    expect(BunMarkdownCallbacks.all()).toEqual(Object.keys(typed).sort());
    expect(BunMarkdownCallbacks.all()).not.toContain("softbreak");
    expect(BunMarkdownCallbacks.all()).not.toContain("hardbreak");
    expect(BunMarkdownCallbacks.NO_META).toContain("table");
  });

  for (const [label, renderer] of [
    ["Bun.markdown", Bun.markdown],
    ['import { markdown } from "bun"', markdown],
  ] as const) {
    describe(label, () => {
      const calls = record(renderer);

      test("heading: HeadingMeta { level: number, id?: string } with ids", () => {
        expect(calls.heading).toEqual([
          [{ level: 1, id: "title" }],
          [{ level: 2, id: "sub-x" }],
        ]);
        const levels = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
        for (const [meta] of calls.heading!) {
          const level = (meta as Bun.markdown.HeadingMeta).level;
          expect(level >= 1 && level <= 6).toBe(true);
          expect(levels[level - 1]).toBeDefined();
        }
      });

      test("code: CodeBlockMeta { language } only for a fenced block with a language", () => {
        expect(calls.code).toEqual([[{ language: "ts" }], []]);
      });

      test("link: LinkMeta { href, title? }", () => {
        expect(calls.link).toEqual([[{ href: "#title", title: "T" }]]);
      });

      test("image: ImageMeta { src, title? }", () => {
        expect(calls.image).toEqual([
          [{ src: "/i.png", title: "IT" }],
          [{ src: "/j.png" }],
        ]);
      });

      test("list: ListMeta { ordered, depth, start? }", () => {
        expect(calls.list).toEqual([
          [{ ordered: false, depth: 1 }],
          [{ ordered: true, start: 3, depth: 0 }],
        ]);
      });

      test("listItem: ListItemMeta { index, depth, ordered, start?, checked? }", () => {
        expect(calls.listItem).toEqual([
          [{ index: 0, depth: 0, ordered: true, start: 3 }],
          [{ index: 0, depth: 1, ordered: false, checked: true }],
          [{ index: 1, depth: 1, ordered: false, checked: false }],
          [{ index: 1, depth: 0, ordered: true, start: 3 }],
        ]);
      });

      test("th / td: optional CellMeta, read through meta?.align", () => {
        for (const name of ["th", "td"] as const) {
          const aligns = calls[name]!.map(
            ([meta]) => (meta as Bun.markdown.CellMeta | undefined)?.align,
          );
          expect(aligns).toEqual(["left", "center", "right", undefined]);
        }
      });

      test("the 13 no-meta callbacks receive children only", () => {
        for (const name of BunMarkdownCallbacks.NO_META) {
          const seen = calls[name] ?? [];
          expect({ name, called: seen.length > 0 }).toEqual({
            name,
            called: true,
          });
          expect({
            name,
            metas: seen.filter((meta) => meta.length > 0),
          }).toEqual({
            name,
            metas: [],
          });
        }
      });
    });
  }
});
