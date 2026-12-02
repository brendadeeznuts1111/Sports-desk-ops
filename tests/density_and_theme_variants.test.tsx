/**
 * @file tests/density_and_theme_variants.test.tsx
 * @description `sd.primitive.density-preference` (packages/ui/src/density.ts) and the
 * high-contrast theme variant in `sd.primitive.theme-preference`:
 * - density: parse, guarded persistence, `data-density` sync, default-unset no-op,
 *   restored by the `initTheme()` boot hook, and CSS token coverage in desk.css;
 * - theme: high-contrast parses, persists, applies and toggles back to dark; the
 *   dark/light toggle pair and the unset default stay exactly as before;
 * - ThemeToggle default (dark, comfortable) SSR markup is byte-identical to main.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_DENSITY,
  DENSITIES,
  DENSITY_ATTRIBUTE,
  DENSITY_STORAGE_KEY,
  type DensityRoot,
  type DensityStorage,
  applyDensity,
  initDensity,
  nextDensity,
  parseDensity,
  readStoredDensity,
  renderedDensity,
  setDensity,
  toggleDensity,
  writeStoredDensity,
} from "../packages/ui/src/density.ts";
import { COMPACT_DENSITY_SELECTOR } from "../packages/ui/src/design_variants.generated.ts";
import * as uiBarrel from "../packages/ui/src/index.ts";
import { ThemeToggle } from "../packages/ui/src/panels/ThemeToggle.tsx";
import {
  HIGH_CONTRAST_THEME_SELECTOR,
  SD_THEMES,
  SD_THEME_VARIANTS,
  THEME_ATTRIBUTE,
  THEME_STORAGE_KEY,
  initTheme,
  nextTheme,
  parseTheme,
  readStoredTheme,
  setTheme,
  toggleTheme,
} from "../packages/ui/src/theme.ts";

const DESK = readFileSync(
  resolve(import.meta.dir, "../packages/ui/src/desk.css"),
  "utf8",
);

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: DensityStorage = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, String(v)),
  };
  return { storage, data };
}
const throwingStorage: DensityStorage = {
  getItem: () => {
    throw new DOMException("denied", "SecurityError");
  },
  setItem: () => {
    throw new DOMException("quota", "QuotaExceededError");
  },
};
const fakeRoot = (
  init: Record<string, string> = {},
): DensityRoot & { dataset: DOMStringMap } => ({
  dataset: { ...init } as DOMStringMap,
});

describe("density contract", () => {
  test("comfortable is the default; the two densities are comfortable/compact", () => {
    expect(DEFAULT_DENSITY).toBe("comfortable");
    expect([...DENSITIES]).toEqual(["comfortable", "compact"]);
    expect(DENSITY_STORAGE_KEY).toBe("sd-density");
    expect(DENSITY_ATTRIBUTE).toBe("data-density");
    expect(COMPACT_DENSITY_SELECTOR).toBe(
      `:root[${DENSITY_ATTRIBUTE}="compact"]`,
    );
  });

  test("parseDensity accepts only comfortable/compact", () => {
    expect(parseDensity("comfortable")).toBe("comfortable");
    expect(parseDensity("compact")).toBe("compact");
    for (const bad of ["", "Compact", "dense", "cozy", null, undefined, 0])
      expect(parseDensity(bad)).toBeNull();
  });

  test("nextDensity flips", () => {
    expect(nextDensity("comfortable")).toBe("compact");
    expect(nextDensity("compact")).toBe("comfortable");
  });
});

describe("density persistence and DOM sync", () => {
  test("unset default is a no-op: nothing read back, DOM untouched", () => {
    const root = fakeRoot();
    expect(initDensity(memoryStorage().storage, root)).toBe("comfortable");
    expect(root.dataset).toEqual({});
    expect(initDensity(null, root)).toBe("comfortable");
    expect(root.dataset).toEqual({});
    expect(initDensity(null, null)).toBe("comfortable");
  });

  test("a stored compact preference is applied before first paint", () => {
    const root = fakeRoot();
    const { storage } = memoryStorage({ [DENSITY_STORAGE_KEY]: "compact" });
    expect(initDensity(storage, root)).toBe("compact");
    expect(root.dataset.density).toBe("compact");
  });

  test("invalid stored values are ignored and leave the DOM alone", () => {
    for (const bad of ["dense", "", "COMPACT"]) {
      const root = fakeRoot();
      const { storage } = memoryStorage({ [DENSITY_STORAGE_KEY]: bad });
      expect(readStoredDensity(storage)).toBeNull();
      expect(initDensity(storage, root)).toBe("comfortable");
      expect(root.dataset).toEqual({});
    }
  });

  test("throwing or missing storage never breaks: reads null, writes report false", () => {
    expect(readStoredDensity(throwingStorage)).toBeNull();
    expect(writeStoredDensity("compact", throwingStorage)).toBe(false);
    expect(writeStoredDensity("compact", null)).toBe(false);
    const root = fakeRoot();
    expect(setDensity("compact", throwingStorage, root)).toBe(false);
    expect(root.dataset.density).toBe("compact");
  });

  test("set/toggle apply and persist; applyDensity(null) restores the default", () => {
    const { storage, data } = memoryStorage();
    const root = fakeRoot();
    expect(setDensity("compact", storage, root)).toBe(true);
    expect(data.get(DENSITY_STORAGE_KEY)).toBe("compact");
    expect(renderedDensity(root)).toBe("compact");
    expect(toggleDensity("compact", storage, root)).toEqual({
      density: "comfortable",
      persisted: true,
    });
    expect(root.dataset.density).toBe("comfortable");
    applyDensity(null, root);
    expect(root.dataset).toEqual({});
    expect(renderedDensity(root)).toBe("comfortable");
    applyDensity("compact", null);
  });

  test("initTheme (the boot hook) restores density alongside the theme", () => {
    const root = fakeRoot();
    const { storage } = memoryStorage({
      [DENSITY_STORAGE_KEY]: "compact",
      [THEME_STORAGE_KEY]: "high-contrast",
    });
    expect(initTheme(storage, root)).toBe("high-contrast");
    expect(root.dataset).toEqual({
      density: "compact",
      theme: "high-contrast",
    });
  });

  test("initTheme with nothing stored still leaves the DOM untouched", () => {
    const root = fakeRoot();
    expect(initTheme(memoryStorage().storage, root)).toBe("dark");
    expect(root.dataset).toEqual({});
    expect(initTheme(throwingStorage, root)).toBe("dark");
    expect(root.dataset).toEqual({});
  });
});

describe("density CSS token coverage (desk.css)", () => {
  const compactBlock = (() => {
    const i = DESK.indexOf(`${COMPACT_DENSITY_SELECTOR} {`);
    return DESK.slice(i, DESK.indexOf("\n}", i));
  })();
  const declared = new Set(
    [...compactBlock.matchAll(/(--sd-density-[\w-]+):/gu)].map((m) => m[1]!),
  );

  test("compact declares every --sd-density-* property desk.css uses", () => {
    const used = new Set(
      [...DESK.matchAll(/var\((--sd-density-[\w-]+)\)/gu)].map((m) => m[1]!),
    );
    expect([...used].sort()).toEqual([...declared].sort());
    expect(declared.size).toBe(10);
  });

  test("density properties are only declared and used under the compact selector", () => {
    const outside = DESK.split("\n").filter(
      (l) => l.includes("--sd-density-") && !l.startsWith("  "),
    );
    expect(outside).toEqual([]);
    const rules = [...DESK.matchAll(/^(.+)\{$/gmu)]
      .map((m) => m[1]!.trim())
      .filter((sel) => sel.includes("data-density"));
    expect(rules.length).toBe(5);
    for (const sel of rules) expect(sel).toStartWith(COMPACT_DENSITY_SELECTOR);
  });

  test("compact targets the toolbar, KPI strip, chips and framed table rows", () => {
    for (const target of [
      ".sd-ops-toolbar",
      ".kpi-strip",
      ".chip",
      ".profiles-wrap tbody tr",
    ])
      expect(DESK).toContain(`${COMPACT_DENSITY_SELECTOR} ${target} {`);
  });
});

describe("high-contrast theme variant", () => {
  test("the toggle pair is unchanged; high-contrast is an extra selectable variant", () => {
    expect([...SD_THEMES]).toEqual(["dark", "light"]);
    expect([...SD_THEME_VARIANTS]).toEqual(["dark", "light", "high-contrast"]);
    expect(HIGH_CONTRAST_THEME_SELECTOR).toBe(
      `:root[${THEME_ATTRIBUTE}="high-contrast"]`,
    );
    expect(DESK).toContain(`${HIGH_CONTRAST_THEME_SELECTOR} {`);
  });

  test("parses, persists, applies and toggles back to dark", () => {
    expect(parseTheme("high-contrast")).toBe("high-contrast");
    expect(parseTheme("High-Contrast")).toBeNull();
    expect(parseTheme("contrast")).toBeNull();
    const { storage, data } = memoryStorage();
    const root = fakeRoot();
    expect(setTheme("high-contrast", storage, root)).toBe(true);
    expect(data.get(THEME_STORAGE_KEY)).toBe("high-contrast");
    expect(readStoredTheme(storage)).toBe("high-contrast");
    expect(root.dataset.theme).toBe("high-contrast");
    expect(nextTheme("high-contrast")).toBe("dark");
    expect(toggleTheme("high-contrast", storage, root).theme).toBe("dark");
    expect(root.dataset.theme).toBe("dark");
  });

  test("the barrel exports the density and variant helpers", () => {
    for (const name of [
      "initDensity",
      "setDensity",
      "toggleDensity",
      "parseDensity",
      "surfaceVariant",
      "chipBox",
      "statusChip",
      "densityBox",
    ])
      expect(typeof (uiBarrel as Record<string, unknown>)[name]).toBe(
        "function",
      );
  });
});

describe("ThemeToggle SSR parity (default dark / comfortable)", () => {
  const render = (props: React.ComponentProps<typeof ThemeToggle>) =>
    renderToStaticMarkup(React.createElement(ThemeToggle, props));
  /** Captured from upstream main 6da4e0f5 before chipBox() adoption. */
  const MAIN_DARK =
    '<button type="button" data-theme-toggle="dark" aria-pressed="false" aria-label="Switch to light theme" title="Dark theme (click for light)" style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;font-family:var(--sd-font-sans);line-height:1.4;cursor:pointer;background-color:var(--sd-surface-backdrop);color:var(--sd-text-muted);border:1px solid var(--sd-border-subtle)"><span aria-hidden="true">☾</span>Dark</button>';

  test("default markup is byte-identical to main", () => {
    expect(render({ storage: memoryStorage().storage, root: fakeRoot() })).toBe(
      MAIN_DARK,
    );
    expect(render({ storage: null, root: null })).toBe(MAIN_DARK);
  });

  test("a stored density does not change the toggle markup", () => {
    const { storage } = memoryStorage({ [DENSITY_STORAGE_KEY]: "compact" });
    expect(render({ storage, root: fakeRoot() })).toBe(MAIN_DARK);
  });

  test("a stored high-contrast theme shows its label and offers dark", () => {
    const html = render({
      storage: memoryStorage({ [THEME_STORAGE_KEY]: "high-contrast" }).storage,
      root: fakeRoot(),
    });
    expect(html).toContain('data-theme-toggle="high-contrast"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="Switch to dark theme"');
    expect(html).toContain(">High contrast</button>");
  });
});
