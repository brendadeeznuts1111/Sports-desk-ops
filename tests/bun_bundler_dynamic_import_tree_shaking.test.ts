/**
 * @file tests/bun_bundler_dynamic_import_tree_shaking.test.ts
 * @description Conformance for Bun's documented dynamic-import/require tree-shaking.
 *
 * Pinned upstream docs: `docs/bundler/index.mdx` at a7733435cf40429e3b35c36072769df2052b80f1,
 * section "Tree-shaking `import()` and `require()` results":
 * https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/bundler/index.mdx
 * The deployed bun.com page and `https://bun.sh/llms-full.txt` still omit the section
 * (fetched 2026-12-07), so the pinned commit's docs are the contract here.
 *
 * Measured 2026-12-07 on 1.4.5+a7733435c: the pin matches the documented four shapes, the
 * documented "keeps every export" boundaries, the CommonJS-module boundary, and applies the same
 * shake with and without `splitting`. The tests assert observed bundle bytes, not API shape.
 */

// @bun-behavior: bundler-dynamic-import-tree-shaking

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MARKERS = {
  render: "RENDER_KEPT",
  renderUnused: "MARKDOWN_UNUSED_EXPORT_SHOULD_BE_DROPPED",
  init: "INIT_KEPT",
  telemetryUnused: "TELEMETRY_UNUSED_EXPORT_SHOULD_BE_DROPPED",
  parse: "PARSE_KEPT",
  stringify: "YAML_UNUSED_EXPORT_SHOULD_BE_DROPPED",
  polyfillEffect: "POLYFILL_SIDE_EFFECT_KEPT",
  polyfillUnused: "POLYFILL_UNUSED_EXPORT_SHOULD_BE_DROPPED",
  parseCjs: "PARSE_CJS_KEPT",
  stringifyCjs: "YAML_CJS_UNUSED_SHOULD_BE_KEPT",
} as const;

const SOURCES: Readonly<Record<string, string>> = {
  "markdown.ts": [
    'export function render(): string { return "RENDER_KEPT"; }',
    'export function renderUnused(): string { return "MARKDOWN_UNUSED_EXPORT_SHOULD_BE_DROPPED"; }',
  ].join("\n"),
  "telemetry.ts": [
    'export function init(): string { return "INIT_KEPT"; }',
    'export function telemetryUnused(): string { return "TELEMETRY_UNUSED_EXPORT_SHOULD_BE_DROPPED"; }',
  ].join("\n"),
  "yaml.ts": [
    'export function parse(): string { return "PARSE_KEPT"; }',
    'export function stringify(): string { return "YAML_UNUSED_EXPORT_SHOULD_BE_DROPPED"; }',
  ].join("\n"),
  "polyfill.ts": [
    '(globalThis as Record<string, unknown>).__polyfill = "POLYFILL_SIDE_EFFECT_KEPT";',
    'export function polyfillUnused(): string { return "POLYFILL_UNUSED_EXPORT_SHOULD_BE_DROPPED"; }',
  ].join("\n"),
  "yaml-cjs.cjs": [
    'exports.parse = function parse() { return "PARSE_CJS_KEPT"; };',
    'exports.stringify = function stringify() { return "YAML_CJS_UNUSED_SHOULD_BE_KEPT"; };',
  ].join("\n"),
  // The exact four shapes from the docs' code block.
  "headline.ts": [
    'const { render } = await import("./markdown");',
    'import("./telemetry").then((t) => t.init());',
    'const { parse } = require("./yaml");',
    'await import("./polyfill");',
    "console.log(render(), parse());",
  ].join("\n"),
};

/** One project directory with shared fixture modules plus the entry under test. */
function project(entry: string, entrySource: string): string {
  const root = mkdtempSync(join(tmpdir(), "bun-dynamic-import-tree-shaking-"));
  for (const [name, source] of Object.entries(SOURCES)) {
    writeFileSync(join(root, name), source);
  }
  writeFileSync(join(root, entry), entrySource);
  return root;
}

/** Build one entry and return the concatenated emitted JavaScript. */
async function bundle(
  root: string,
  entry: string,
  options: Partial<Bun.BuildConfig> = {},
  outName = "default",
): Promise<string> {
  const outdir = join(root, `out-${entry}-${outName}`);
  mkdirSync(outdir, { recursive: true });
  const result = await Bun.build({
    entrypoints: [join(root, entry)],
    outdir,
    target: "bun",
    format: "esm",
    minify: true,
    ...options,
  });
  if (!result.success) {
    throw new Error(result.logs.map((log) => log.message).join("\n"));
  }
  const chunks: string[] = [];
  for (const output of result.outputs) chunks.push(await output.text());
  return chunks.join("\n");
}

function expectKept(bundleText: string, marker: string): void {
  expect(bundleText, marker).toContain(marker);
}

function expectDropped(bundleText: string, marker: string): void {
  expect(bundleText, marker).not.toContain(marker);
}

describe("Bun bundler dynamic-import tree-shaking (pinned docs contract)", () => {
  test("the docs' four shapes keep only the observed export and side effects", async () => {
    const root = project("headline.ts", SOURCES["headline.ts"] ?? "");
    try {
      const text = await bundle(root, "headline.ts");
      expectKept(text, MARKERS.render);
      expectKept(text, MARKERS.init);
      expectKept(text, MARKERS.parse);
      expectKept(text, MARKERS.polyfillEffect);
      expectDropped(text, MARKERS.renderUnused);
      expectDropped(text, MARKERS.telemetryUnused);
      expectDropped(text, MARKERS.stringify);
      expectDropped(text, MARKERS.polyfillUnused);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("applies the same shake with splitting enabled", async () => {
    const root = project("headline.ts", SOURCES["headline.ts"] ?? "");
    try {
      const text = await bundle(
        root,
        "headline.ts",
        { splitting: true },
        "split",
      );
      expectKept(text, MARKERS.render);
      expectKept(text, MARKERS.init);
      expectKept(text, MARKERS.parse);
      expectKept(text, MARKERS.polyfillEffect);
      expectDropped(text, MARKERS.renderUnused);
      expectDropped(text, MARKERS.telemetryUnused);
      expectDropped(text, MARKERS.stringify);
      expectDropped(text, MARKERS.polyfillUnused);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps every export when the namespace escapes", async () => {
    const root = project(
      "escape.ts",
      [
        'const ns = await import("./markdown");',
        "declare function consume(value: unknown): void;",
        "consume(ns);",
      ].join("\n"),
    );
    try {
      const text = await bundle(root, "escape.ts");
      expectKept(text, MARKERS.render);
      expectKept(text, MARKERS.renderUnused);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps every export for a non-arrow .then callback", async () => {
    const root = project(
      "non-arrow.ts",
      [
        "const callback = (value: { init(): string }): void => { value.init(); };",
        'import("./telemetry").then(callback);',
      ].join("\n"),
    );
    try {
      const text = await bundle(root, "non-arrow.ts");
      expectKept(text, MARKERS.init);
      expectKept(text, MARKERS.telemetryUnused);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps every export when an import * as alias reaches the module", async () => {
    const root = project(
      "star.ts",
      [
        'import * as telemetryNs from "./telemetry";',
        'const { init } = await import("./telemetry");',
        "console.log(typeof telemetryNs, init());",
      ].join("\n"),
    );
    try {
      const text = await bundle(root, "star.ts");
      expectKept(text, MARKERS.init);
      expectKept(text, MARKERS.telemetryUnused);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps every export when treeShaking is disabled", async () => {
    const root = project("headline.ts", SOURCES["headline.ts"] ?? "");
    try {
      const text = await bundle(
        root,
        "headline.ts",
        { treeShaking: false },
        "no-shake",
      );
      expectKept(text, MARKERS.render);
      expectKept(text, MARKERS.init);
      expectKept(text, MARKERS.parse);
      expectKept(text, MARKERS.polyfillEffect);
      expectKept(text, MARKERS.renderUnused);
      expectKept(text, MARKERS.telemetryUnused);
      expectKept(text, MARKERS.stringify);
      expectKept(text, MARKERS.polyfillUnused);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("requires a CommonJS module without tree-shaking its exports", async () => {
    const root = project(
      "cjs.ts",
      [
        'const { parse } = require("./yaml-cjs.cjs");',
        "console.log(parse());",
      ].join("\n"),
    );
    try {
      const text = await bundle(root, "cjs.ts");
      expectKept(text, MARKERS.parseCjs);
      expectKept(text, MARKERS.stringifyCjs);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
