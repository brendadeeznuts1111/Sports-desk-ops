import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkCacheControl,
  checkCssCascade,
  checkFrontmatter,
  checkHeaderLiterals,
  checkHtmlHead,
  checkJsonc,
  checkMcpSchemas,
  checkPackageJson,
  checkVary,
  checkWrangler,
  diffEngine,
  diffEvidence,
  scanLiteral,
  sortMetadataDeep,
  validateStylesheetManifest,
  POLICY_PATH,
  VARIANT_ORDER,
  runMetadataGate,
  type MetadataPolicy,
} from "../scripts/check-metadata.ts";
import {
  checkDesignRegistry,
  checkStylesheetsManifest,
} from "../scripts/check_design_registry.ts";
import {
  lvhaStatus,
  renderDiffChanges,
  type BunDiffChange,
} from "../lib/metadata_gate.ts";
import {
  stylesheetFacts,
  type StylesheetManifest,
} from "../lib/stylesheets_manifest.ts";

const root = resolve(import.meta.dir, "..");
const read = (p: string): string => readFileSync(resolve(root, p), "utf8");
const rules = (fs: { rule: string }[]): string[] => fs.map((f) => f.rule);

describe("sortMetadataDeep", () => {
  test("sorts object keys recursively by UTF-16 code unit and keeps array order", () => {
    const input = { b: 1, a: { z: [3, 1, 2], Y: true, y: null }, $s: "x" };
    const { value } = sortMetadataDeep(input);
    expect(Object.keys(value)).toEqual(["$s", "a", "b"]);
    expect(Object.keys(value.a)).toEqual(["Y", "y", "z"]);
    expect(value.a.z).toEqual([3, 1, 2]);
  });

  test("never sorts semantic arrays unless named as a set", () => {
    const input = {
      cascade: { layers: ["tokens", "base", "components"] },
      required: ["b", "a"],
    };
    expect(sortMetadataDeep(input).value.cascade.layers).toEqual([
      "tokens",
      "base",
      "components",
    ]);
    expect(
      sortMetadataDeep(input, { sortArrays: ["/**/required"] }).value.required,
    ).toEqual(["a", "b"]);
  });

  test("is pure, idempotent, honours preserveKeyOrder and reports hoisted integer keys", () => {
    const input = { b: { d: 1, c: 2 }, a: { "10": 1, "2": 2 } };
    const snapshot = JSON.stringify(input);
    const once = sortMetadataDeep(input);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(JSON.stringify(sortMetadataDeep(once.value).value)).toBe(
      JSON.stringify(once.value),
    );
    expect(once.hoisted).toEqual(["/a/10", "/a/2"]);
    const kept = sortMetadataDeep(input, { preserveKeyOrder: ["/b"] }).value;
    expect(Object.keys(kept.b)).toEqual(["d", "c"]);
  });
});

describe("JSONC duplicate keys and validity", () => {
  test("Bun.JSONC accepts comments + trailing commas; the scanner finds duplicates with lines", () => {
    const text =
      '{\n  // c\n  "a": 1,\n  "b": { "x": 1, "x": 2 },\n  "a": 3,\n}\n';
    const r = checkJsonc(text, "f.jsonc");
    expect(rules(r.findings)).toEqual([
      "jsonc/duplicate-key",
      "jsonc/duplicate-key",
    ]);
    expect(r.findings.map((f) => [f.pointer, f.line])).toEqual([
      ["/b", 4],
      ["/", 5],
    ]);
  });

  test("invalid JSONC is a hard finding and source key order survives integer keys", () => {
    expect(rules(checkJsonc('{"a": }', "bad.json").findings)).toEqual([
      "jsonc/invalid",
    ]);
    const scan = scanLiteral('{"b": 1, "10": 2, "a": 3}');
    expect(scan.objects[0]!.keys).toEqual(["b", "10", "a"]);
  });

  test("wrangler needs a top-level name; vars order is soft", () => {
    expect(
      rules(checkWrangler('{ "main": "x.ts" }', "wrangler.jsonc")),
    ).toEqual(["wrangler/missing-name"]);
    expect(
      rules(
        checkWrangler('{ "name": "w", "vars": { "B": "1", "A": "2" } }', "w"),
      ),
    ).toEqual(["wrangler/vars-order"]);
  });

  test("package.json: deps, exports subpaths (not conditions) and script families", () => {
    const pkg = JSON.stringify({
      name: "p",
      exports: { ".": { types: "t", import: "i" }, "./b": "b", "./a": "a" },
      scripts: { "test:a": "", build: "", "test:b": "" },
      dependencies: { b: "1", a: "1" },
    });
    expect(rules(checkPackageJson(pkg, "package.json")).sort()).toEqual([
      "package/deps-order",
      "package/exports-order",
      "package/scripts-order",
    ]);
    const ok = JSON.stringify({
      exports: { ".": { types: "t", import: "i" }, "./a": "a" },
      scripts: { build: "", "test:a": "", "test:b": "" },
      dependencies: { a: "1", b: "1" },
    });
    expect(checkPackageJson(ok, "package.json")).toEqual([]);
  });
});

describe("checkHtmlHead (HTMLRewriter)", () => {
  const head = (inner: string): string =>
    `<!doctype html><html><head>${inner}</head><body></body></html>`;

  test("a canonical head has no findings", async () => {
    const html = head(
      '<meta charset="utf-8"><meta name="viewport" content="w"><title>t</title>' +
        '<meta name="description" content="d"><meta name="robots" content="r">' +
        '<meta property="og:image" content="i"><meta property="og:image:width" content="1">' +
        '<meta property="og:title" content="t"><link rel="canonical" href="/">' +
        '<script type="application/ld+json">{"@type":"WebSite"}</script>',
    );
    expect(await checkHtmlHead(html, "a.html")).toEqual([]);
  });

  test("og:image without width, invalid JSON-LD, order, meta sort and canonical count", async () => {
    const html = head(
      '<title>t</title><meta charset="utf-8"><meta name="robots" content="r">' +
        '<meta name="description" content="d"><meta property="og:image" content="i">' +
        '<link rel="canonical" href="/a"><link rel="canonical" href="/b">' +
        '<script type="application/ld+json">{bad</script>',
    );
    expect(rules(await checkHtmlHead(html, "b.html")).sort()).toEqual([
      "html/canonical-count",
      "html/head-order",
      "html/ld-json-invalid",
      "html/meta-order",
      "html/og-image-width",
    ]);
  });
});

describe("checkCssCascade (LVHA)", () => {
  test(":active before :hover fails; LVHA order passes", () => {
    expect(rules(checkCssCascade("a:active{}a:hover{}", "x.css"))).toEqual([
      "css/lvha",
    ]);
    expect(
      checkCssCascade("a:link{}a:visited{}a:hover{}a:active{}", "x.css"),
    ).toEqual([]);
  });

  test("nested &:active before @media (hover: hover) { &:hover } fails (CSS-module case)", () => {
    const css =
      ".btn {\n  &:active { opacity: .8 }\n  @media (hover: hover) {\n    &:hover { opacity: .9 }\n  }\n}";
    expect(rules(checkCssCascade(css, "IconButton.module.css"))).toEqual([
      "css/lvha",
    ]);
    const fixed =
      ".btn {\n  @media (hover: hover) {\n    &:hover { opacity: .9 }\n  }\n  &:active { opacity: .8 }\n}";
    expect(checkCssCascade(fixed, "IconButton.module.css")).toEqual([]);
  });

  test("different selectors and @layer contexts are independent; comments ignored", () => {
    expect(checkCssCascade(".a:active{} .b:hover{}", "x.css")).toEqual([]);
    expect(
      checkCssCascade("@layer x{a:active{}} @layer y{a:hover{}}", "x.css"),
    ).toEqual([]);
    expect(checkCssCascade("/* a:active{} */ a:hover{}", "x.css")).toEqual([]);
    expect(lvhaStatus("a:hover{}a:active{}")).toBe("pass");
    expect(lvhaStatus("a:active{}a:hover{}")).toBe("fail");
    expect(lvhaStatus(":root{--sd-x:1}")).toBe("n/a");
  });

  test("every registered SDO stylesheet passes", () => {
    for (const p of [
      "packages/ui/src/desk.css",
      "packages/ui/src/styles/reset.css",
      "src/dashboard/dashboard.css",
      "src/dashboard/tokens.generated.css",
    ])
      expect(checkCssCascade(read(p), p)).toEqual([]);
  });
});

describe("checkCacheControl / checkVary / header literals", () => {
  test("no-store with max-age > 0 is rejected; max-age=0 is allowed", () => {
    expect(checkCacheControl("no-store, max-age=60")).toContain("max-age=60");
    expect(checkCacheControl("private, no-store, s-maxage=5")).toContain(
      "s-maxage=5",
    );
    expect(checkCacheControl("no-store, max-age=0")).toBeNull();
    expect(
      checkCacheControl("public, max-age=300, must-revalidate"),
    ).toBeNull();
    expect(checkCacheControl("private, no-store")).toBeNull();
  });

  test("Vary fields sorted, unique, * alone", () => {
    expect(checkVary("Authorization, Origin")).toBeNull();
    expect(checkVary("*")).toBeNull();
    expect(checkVary("Origin, Authorization")).toContain("first-drift");
    expect(checkVary("Origin, origin")).toBe("duplicate field");
    expect(checkVary("*, Origin")).toContain("alone");
  });

  test("static scan of code literals and _headers lines; dynamic values skipped", () => {
    const code =
      'const h = { "Cache-Control": "no-store, max-age=30", Vary: "Origin, Accept" };\n' +
      'headers.set("Cache-Control", `max-age=${n}, no-store`);\n';
    expect(rules(checkHeaderLiterals(code, "x.ts")).sort()).toEqual([
      "http/cache-control-no-store-max-age",
      "http/vary-order",
    ]);
    const hdr =
      "/*\n  Cache-Control: no-store, max-age=0\n  Vary: Accept-Encoding\n";
    expect(checkHeaderLiterals(hdr, "infra/pages/_headers")).toEqual([]);
    expect(
      rules(
        checkHeaderLiterals(
          "/x\n  Cache-Control: no-store, max-age=9\n",
          "_headers",
        ),
      ),
    ).toEqual(["http/cache-control-no-store-max-age"]);
  });
});

describe("checkMcpSchemas (static, no import)", () => {
  test("JSON Schema properties and required must be sorted", () => {
    const src =
      'tool({ inputSchema: { type: "object", properties: { b: { type: "string" }, a: { type: "number" } }, required: ["b", "a"] } })';
    expect(rules(checkMcpSchemas(src, "x.ts")).sort()).toEqual([
      "mcp/properties-order",
      "mcp/required-order",
    ]);
  });

  test("same-file const Zod raw shapes are resolved textually; enum order is untouched", () => {
    const src =
      'export const IN = {\n  zeta: z.string(),\n  alpha: z.enum(["b", "a"]),\n};\nreg({ inputSchema: IN, outputSchema: OUT });\n';
    const f = checkMcpSchemas(src, "x.ts");
    expect(rules(f)).toEqual(["mcp/properties-order"]);
    expect(f[0]!.pointer).toBe("inputSchema (zod raw shape)");
    const sorted =
      'export const IN = { alpha: z.enum(["b", "a"]), zeta: z.string() };\nreg({ inputSchema: IN });';
    expect(checkMcpSchemas(sorted, "x.ts")).toEqual([]);
  });
});

describe("checkFrontmatter (Bun.YAML)", () => {
  test("invalid YAML and duplicate keys are hard; order and tags are soft", () => {
    expect(rules(checkFrontmatter("---\na: [1\n---\n", "a.md"))).toEqual([
      "markdown/frontmatter-invalid",
    ]);
    expect(
      rules(
        checkFrontmatter(
          "---\nzeta: 1\nname: n\ntags: [b, a]\n---\nbody",
          "b.md",
        ),
      ).sort(),
    ).toEqual(["markdown/frontmatter-order", "markdown/tags-order"]);
    expect(
      checkFrontmatter(
        "---\nname: n\ndescription: d\ntags: [a, b]\n---\n",
        "c.md",
      ),
    ).toEqual([]);
    expect(checkFrontmatter("# no frontmatter\n", "d.md")).toEqual([]);
  });
});

describe("diff evidence (Bun.diff feature detection)", () => {
  test("theme variant order comes from the generated selectors", () => {
    expect(VARIANT_ORDER.theme).toEqual(["dark", "light", "high-contrast"]);
    const themeTs = read("packages/ui/src/theme.ts");
    expect(themeTs).toContain('SD_THEMES = ["dark", "light"]');
    expect(themeTs).toContain('[...SD_THEMES, "high-contrast"]');
  });

  test("engine matches the runtime; fallback is deterministic", () => {
    const hasDiff =
      typeof (Bun as unknown as { diff?: { arrays?: unknown } }).diff
        ?.arrays === "function";
    expect(diffEngine()).toBe(hasDiff ? "Bun.diff.arrays" : "lcs-fallback");
    const a = diffEvidence(
      ["tokens", "desk", "variants"],
      ["desk", "tokens", "variants"],
    );
    const b = diffEvidence(
      ["tokens", "desk", "variants"],
      ["desk", "tokens", "variants"],
    );
    expect(a).toEqual(b);
    for (const line of a.text.split("\n"))
      expect(line).toMatch(/^ {2}|^[-+] /u);
    if (!hasDiff) expect(a.text).toBe("+ desk\n  tokens\n- desk\n  variants");
  });

  test("renders documented Bun.diff runs as the deterministic line format", () => {
    const changes: readonly BunDiffChange[] = [
      { value: ["tokens"], added: false, removed: false, count: 1 },
      { value: ["desk", "variants"], added: false, removed: true, count: 2 },
      { value: ["shards"], added: true, removed: false, count: 1 },
    ];
    expect(renderDiffChanges(changes)).toBe(
      "  tokens\n- desk\n- variants\n+ shards",
    );
    expect(renderDiffChanges([])).toBe("");
  });

  test("native runs, over-budget results and malformed runs keep the evidence shape", () => {
    const bun = Bun as unknown as { diff?: unknown };
    const original = bun.diff;
    try {
      bun.diff = {
        arrays: () => [
          { value: ["desk"], added: true, removed: false, count: 1 },
        ],
      };
      expect(diffEvidence(["tokens", "desk"], ["desk"])).toEqual({
        engine: "Bun.diff.arrays",
        text: "+ desk",
      });
      bun.diff = { arrays: () => undefined };
      expect(diffEvidence(["tokens", "desk"], ["desk"])).toEqual({
        engine: "lcs-fallback",
        text: "- tokens\n  desk",
      });
      bun.diff = { arrays: () => "not a documented Change[]" };
      expect(diffEvidence(["tokens", "desk"], ["desk"])).toEqual({
        engine: "lcs-fallback",
        text: "- tokens\n  desk",
      });
    } finally {
      if (original === undefined) delete bun.diff;
      else bun.diff = original;
    }
  });
});

describe("design/stylesheets.manifest.json", () => {
  const manifestText = read("design/stylesheets.manifest.json");
  const schema = JSON.parse(read("design/stylesheets.manifest.schema.json"));
  const tracked = [
    "packages/ui/src/desk.css",
    "packages/ui/src/styles/reset.css",
    "src/dashboard/dashboard.css",
    "src/dashboard/tokens.generated.css",
  ];
  const ctx = (
    over: Partial<Parameters<typeof validateStylesheetManifest>[1]> = {},
  ): Parameters<typeof validateStylesheetManifest>[1] => ({
    file: "design/stylesheets.manifest.json",
    read: (p) => {
      try {
        return readFileSync(resolve(root, p));
      } catch {
        return undefined;
      }
    },
    schema,
    trackedCss: tracked,
    variants: VARIANT_ORDER,
    ...over,
  });
  const mutate = (fn: (m: StylesheetManifest) => void): string => {
    const m = JSON.parse(manifestText) as StylesheetManifest;
    fn(m);
    return JSON.stringify(sortMetadataDeep(m).value, null, 2);
  };

  test("the committed manifest matches live files exactly", async () => {
    expect(await validateStylesheetManifest(manifestText, ctx())).toEqual([]);
    const m = JSON.parse(manifestText) as StylesheetManifest;
    for (const s of m.stylesheets) {
      const f = stylesheetFacts(readFileSync(resolve(root, s.path)));
      expect([s.bytes, s.sha256, s.lvhaStatus, s.tokenPrefixes]).toEqual([
        f.bytes,
        f.sha256,
        f.lvhaStatus,
        f.tokenPrefixes,
      ]);
    }
    expect(m.brandScope).toBe("unified");
  });

  test("sha256/bytes drift on a generated sheet says regenerate, never hand-edit", async () => {
    const changed = (p: string) =>
      p === "src/dashboard/tokens.generated.css"
        ? new TextEncoder().encode(`${read(p)}\n`)
        : readFileSync(resolve(root, p));
    const f = await validateStylesheetManifest(
      manifestText,
      ctx({ read: changed }),
    );
    expect(rules(f)).toEqual(["stylesheets/drift"]);
    expect(f[0]!.detail).toContain(
      "never hand-edit or reorder generated token CSS",
    );
  });

  test("a reordered <link> or import is a hard load-order finding with diff evidence", async () => {
    const swapped = (p: string) =>
      p === "src/dashboard/index.html"
        ? new TextEncoder().encode(
            read(p).replace(
              '<link rel="stylesheet" href="./tokens.generated.css" />\n    <link rel="stylesheet" href="./dashboard.css" />',
              '<link rel="stylesheet" href="./dashboard.css" />\n    <link rel="stylesheet" href="./tokens.generated.css" />',
            ),
          )
        : readFileSync(resolve(root, p));
    const f = await validateStylesheetManifest(
      manifestText,
      ctx({ read: swapped }),
    );
    expect(rules(f)).toEqual(["stylesheets/load-order"]);
    expect(f[0]!.detail).toContain(`[${diffEngine()}]`);
  });

  test("unsorted keys, unsorted entries, missing and unregistered sheets", async () => {
    const { version, ...rest } = JSON.parse(manifestText) as StylesheetManifest;
    const unsorted = JSON.stringify({ version, ...rest }, null, 2);
    expect(rules(await validateStylesheetManifest(unsorted, ctx()))).toContain(
      "stylesheets/key-order",
    );
    const reversed = mutate((m) => m.stylesheets.reverse());
    expect(rules(await validateStylesheetManifest(reversed, ctx()))).toEqual([
      "stylesheets/entry-order",
    ]);
    const missing = mutate((m) => {
      m.stylesheets[0]!.path = "packages/ui/src/nope.css";
    });
    expect(
      rules(await validateStylesheetManifest(missing, ctx())).sort(),
    ).toEqual([
      "stylesheets/missing",
      "stylesheets/surface-ids",
      "stylesheets/surface-ids",
      "stylesheets/unregistered",
    ]);
    expect(
      rules(
        await validateStylesheetManifest(
          manifestText,
          ctx({ trackedCss: [...tracked, "src/new.css"] }),
        ),
      ),
    ).toEqual(["stylesheets/unregistered"]);
  });

  test("variants keep the generated semantic order (never alphabetical)", async () => {
    const alpha = mutate((m) => {
      m.variants!.theme = ["dark", "high-contrast", "light"];
    });
    expect(rules(await validateStylesheetManifest(alpha, ctx()))).toEqual([
      "stylesheets/variants-order",
    ]);
  });

  test("brand scope: a unified sheet may not carry --pph-* tokens", async () => {
    const pph = (p: string) =>
      p === "packages/ui/src/desk.css"
        ? new TextEncoder().encode(`${read(p)}\n:root{--pph-x:1}\n`)
        : readFileSync(resolve(root, p));
    const f = rules(
      await validateStylesheetManifest(manifestText, ctx({ read: pph })),
    );
    expect(f).toContain("stylesheets/brand-scope");
  });
});

describe("registry pointer + policy + full gate", () => {
  test("registry points at the manifest and check:design-registry validates it", async () => {
    const reg = JSON.parse(read("design/registry.json"));
    expect(reg.source_of_truth.stylesheets_manifest).toBe(
      "design/stylesheets.manifest.json",
    );
    expect(checkDesignRegistry()).toEqual([]);
    expect(await checkStylesheetsManifest()).toEqual([]);
  });

  test("policy is key-sorted, every ratchet rule is soft, hard set covers the Phase 0 list", () => {
    const text = read(POLICY_PATH);
    const r = checkJsonc(text, POLICY_PATH);
    expect(r.findings).toEqual([]);
    expect(JSON.stringify(sortMetadataDeep(JSON.parse(text)).value)).toBe(
      JSON.stringify(JSON.parse(text)),
    );
    const policy = JSON.parse(text) as MetadataPolicy;
    for (const k of Object.keys(policy.ratchet))
      expect(policy.rules[k]).toBe("soft");
    for (const k of [
      "css/lvha",
      "html/ld-json-invalid",
      "html/og-image-width",
      "http/cache-control-no-store-max-age",
      "jsonc/duplicate-key",
      "jsonc/invalid",
      "markdown/frontmatter-invalid",
      "stylesheets/drift",
      "stylesheets/layer-order",
      "stylesheets/load-order",
      "stylesheets/missing",
      "wrangler/missing-name",
    ])
      expect(policy.rules[k]).toBe("hard");
    expect(package_script()).toBe(
      "bun --no-env-file scripts/check-metadata.ts --check",
    );
  });

  test("main has 0 hard findings and two runs are byte-identical", async () => {
    const policy = JSON.parse(read(POLICY_PATH)) as MetadataPolicy;
    const a = await runMetadataGate(root, policy);
    const b = await runMetadataGate(root, policy);
    expect(a.hard).toEqual([]);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  }, 30_000);
});

function package_script(): string {
  return (
    JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  ).scripts["check:metadata"]!;
}
