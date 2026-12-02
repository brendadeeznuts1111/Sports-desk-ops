/**
 * @file tests/dashboard_ui_token_layers.test.ts
 * One token vocabulary for the dashboard: design/tokens.toml -> gen:tokens ->
 * src/dashboard/tokens.generated.css (+ packages/ui/src/tokens.registry.generated.ts).
 *
 * Guards:
 *  - no hand-written token layer (the old packages/ui/src/styles/tokens.css shadowed
 *    generated aliases such as --border-strong and --focus-ring);
 *  - no stylesheet other than the generated one declares :root custom properties;
 *  - zero raw #rrggbb in dashboard stylesheets and in packages/ui TS/TSX code;
 *  - every var(--*) used by dashboard CSS and UI code resolves to a generated token,
 *    alias, scale, or a component-local property declared in the same stylesheet;
 *  - font stacks are tokenised and system-only (no web-font request, no swap CLS).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dir, "..");
const read = (rel: string): Promise<string> =>
  Bun.file(resolve(root, rel)).text();

const STYLESHEETS = [
  "packages/ui/src/desk.css",
  "packages/ui/src/styles/reset.css",
  "src/dashboard/dashboard.css",
] as const;

const generatedCss = await read("src/dashboard/tokens.generated.css");
const indexHtml = await read("src/dashboard/index.html");
const sheets = new Map(
  await Promise.all(
    STYLESHEETS.map(async (rel) => [rel, await read(rel)] as const),
  ),
);

const uiSourceFiles = [
  ...new Bun.Glob("**/*.{ts,tsx}").scanSync(resolve(root, "packages/ui/src")),
]
  .filter((rel) => !/\.generated\.|\.test\.|\.d\.ts$/u.test(rel))
  .sort();
/**
 * TS/TSX with comments removed by the TypeScript printer, so a string or JSX text that
 * merely contains a comment opener (e.g. the `/static/*` route label) cannot hide the
 * rest of the file from the raw-hex and var() guards the way a regex stripper does.
 */
const stripTsComments = (rel: string, src: string): string =>
  ts
    .createPrinter({ removeComments: true })
    .printFile(
      ts.createSourceFile(
        rel,
        src,
        ts.ScriptTarget.Latest,
        false,
        rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      ),
    );
const uiSources = new Map(
  await Promise.all(
    uiSourceFiles.map(
      async (rel) =>
        [
          rel,
          stripTsComments(rel, await read(`packages/ui/src/${rel}`)),
        ] as const,
    ),
  ),
);

/** Strips block and line comments (line comments only when not part of a URL). */
const stripComments = (src: string): string =>
  src
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gmu, "$1");

const declared = (css: string): Set<string> =>
  new Set(
    [...stripComments(css).matchAll(/(--[\w-]+)\s*:/gu)].map((m) => m[1]!),
  );

const referenced = (src: string): Set<string> =>
  new Set(
    [...stripComments(src).matchAll(/var\(\s*(--[\w-]+)/gu)].map((m) => m[1]!),
  );

const RAW_HEX = /#[0-9a-f]{6}(?:[0-9a-f]{2})?(?![\w-])/giu;
const generated = declared(generatedCss);

describe("dashboard design tokens: single generated vocabulary", () => {
  test("the hand-written token layer is gone and nothing imports it", () => {
    expect(existsSync(resolve(root, "packages/ui/src/styles/tokens.css"))).toBe(
      false,
    );
    const pkg = JSON.parse(
      readFileSync(resolve(root, "packages/ui/package.json"), "utf8"),
    ) as { exports: Record<string, string> };
    expect(Object.keys(pkg.exports)).not.toContain("./styles/tokens.css");
  });

  test("only tokens.generated.css declares :root custom properties", () => {
    for (const [rel, css] of sheets) {
      expect({ rel, root: /:root\s*\{/u.test(stripComments(css)) }).toEqual({
        rel,
        root: false,
      });
    }
  });

  test("dashboard stylesheets carry zero raw hex colours", () => {
    for (const [rel, css] of sheets) {
      expect({ rel, hex: stripComments(css).match(RAW_HEX) }).toEqual({
        rel,
        hex: null,
      });
    }
  });

  test("every custom property declared in dashboard stylesheets uses the --sd- prefix", () => {
    const unprefixed: string[] = [];
    for (const [rel, css] of sheets) {
      for (const name of declared(css)) {
        if (!name.startsWith("--sd-")) unprefixed.push(`${rel}: ${name}`);
      }
    }
    expect(unprefixed).toEqual([]);
  });

  test("packages/ui TS/TSX code carries zero raw hex colours", () => {
    const offenders = [...uiSources]
      .map(
        ([rel, src]) => [rel, stripComments(src).match(RAW_HEX) ?? []] as const,
      )
      .filter(([, hits]) => hits.length > 0)
      .map(([rel, hits]) => `${rel}: ${hits.join(", ")}`);
    expect(uiSources.size).toBeGreaterThan(20);
    expect(offenders).toEqual([]);
  });

  test("every var() in dashboard CSS and UI code resolves to a generated or component-local property", () => {
    const missing: string[] = [];
    for (const [rel, css] of sheets) {
      const local = declared(css);
      for (const name of referenced(css)) {
        if (!generated.has(name) && !local.has(name))
          missing.push(`${rel}: ${name}`);
      }
    }
    for (const [rel, src] of uiSources) {
      for (const name of referenced(src)) {
        if (!generated.has(name))
          missing.push(`packages/ui/src/${rel}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("font stacks are tokenised and system-only (no web-font requests, no swap CLS)", () => {
    expect(generated.has("--sd-font-sans")).toBe(true);
    expect(generated.has("--sd-font-mono")).toBe(true);
    expect(generatedCss).not.toMatch(/@font-face|url\(/u);
    expect(indexHtml).not.toMatch(
      /fonts\.(googleapis|gstatic)\.com|\.woff2?|\.ttf|rel="preload"/u,
    );
    for (const [rel, css] of sheets) {
      expect({ rel, fontFace: /@font-face/u.test(css) }).toEqual({
        rel,
        fontFace: false,
      });
      for (const m of stripComments(css).matchAll(
        /font-family:\s*([^;]+);/gu,
      )) {
        expect(m[1]!.trim()).toMatch(/^var\(--sd-font-(sans|mono)\)$/u);
      }
    }
    for (const [rel, src] of uiSources) {
      for (const m of stripComments(src).matchAll(
        /fontFamily:\s*("[^"]*"|'[^']*'|`[^`]*`)/gu,
      )) {
        expect({ rel, value: m[1] }).toEqual({
          rel,
          value: expect.stringMatching(
            /^["'`]var\(--sd-font-(sans|mono)\)["'`]$/u,
          ),
        });
      }
    }
  });

  test("reset honours prefers-reduced-motion", () => {
    const reset = sheets.get("packages/ui/src/styles/reset.css")!;
    expect(reset).toContain("@media (prefers-reduced-motion: reduce)");
    expect(reset).toContain("animation-iteration-count: 1 !important");
  });
});
