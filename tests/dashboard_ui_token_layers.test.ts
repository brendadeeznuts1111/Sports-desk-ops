/**
 * @file tests/dashboard_ui_token_layers.test.ts
 * Guards the two dashboard token layers that ship in one CSS bundle:
 *   1. src/dashboard/tokens.generated.css  (design/tokens.toml SSOT, `--sd-*` + aliases)
 *   2. packages/ui/src/styles/tokens.css   (hand-written primitives + semantic roles)
 * Layer 2 loads after layer 1, so any same-named custom property silently overrides
 * the generated value (this previously happened to --border-strong and --focus-ring).
 */
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const read = (rel: string): Promise<string> =>
  Bun.file(resolve(root, rel)).text();

const generatedCss = await read("src/dashboard/tokens.generated.css");
const uiTokensCss = await read("packages/ui/src/styles/tokens.css");
const resetCss = await read("packages/ui/src/styles/reset.css");
const deskCss = await read("packages/ui/src/desk.css");
const dashboardCss = await read("src/dashboard/dashboard.css");
const indexHtml = await read("src/dashboard/index.html");

const stripComments = (css: string): string =>
  css.replace(/\/\*[\s\S]*?\*\//gu, "");

function declared(css: string): Set<string> {
  return new Set(
    [...stripComments(css).matchAll(/(--[\w-]+)\s*:/gu)].map((m) => m[1]!),
  );
}

function referenced(css: string): Set<string> {
  return new Set(
    [...stripComments(css).matchAll(/var\(\s*(--[\w-]+)/gu)].map((m) => m[1]!),
  );
}

describe("dashboard token layers", () => {
  test("packages/ui tokens.css never redefines a generated token or alias", () => {
    const generated = declared(generatedCss);
    const collisions = [...declared(uiTokensCss)].filter((name) =>
      generated.has(name),
    );
    expect(collisions).toEqual([]);
  });

  test("component and reset stylesheets carry no raw hex colours", () => {
    for (const css of [deskCss, resetCss]) {
      expect(stripComments(css).match(/#[0-9a-f]{3,8}\b/giu)).toBeNull();
    }
  });

  test("every var() in dashboard stylesheets resolves to a declared property", () => {
    const known = new Set([
      ...declared(generatedCss),
      ...declared(uiTokensCss),
      ...declared(deskCss),
    ]);
    for (const css of [deskCss, resetCss, dashboardCss]) {
      const missing = [...referenced(css)].filter((name) => !known.has(name));
      expect(missing).toEqual([]);
    }
  });

  test("font stacks are tokenised and system-only (no web-font requests, no swap CLS)", () => {
    for (const css of [deskCss, resetCss, dashboardCss, uiTokensCss]) {
      expect(css).not.toMatch(/@font-face|fonts\.(googleapis|gstatic)\.com/u);
    }
    expect(indexHtml).not.toMatch(/fonts\.(googleapis|gstatic)\.com|\.woff2?/u);
    for (const css of [deskCss, resetCss, dashboardCss]) {
      for (const m of stripComments(css).matchAll(
        /font-family:\s*([^;]+);/gu,
      )) {
        expect(m[1]!.trim()).toMatch(/^var\(--font-(sans|mono)\)$/u);
      }
    }
  });

  test("reset honours prefers-reduced-motion", () => {
    expect(resetCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(resetCss).toContain("animation-iteration-count: 1 !important");
  });
});
